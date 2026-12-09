/**
 * ZX1: order status back to Zuppler (ZA6). Built OFF.
 *
 * Brief docs/briefs/2026-12-08-zx-zuppler-to-crm-cutover.md §ZX1. The call
 * comes from the portal's own code and zuppler-ruby (report
 * docs/reports/2026-12-zuppler-status-actions.md):
 *
 *   PUT <the order's own link for the action>     e.g. orders-api /v4/orders/{uuid}/confirm.json
 *       { sender: "PFD CRM" }                       (+ duration for confirm, when given)
 *       Authorization: Bearer <the bridge user's token>
 *   sent = HTTP 2xx and the body's `success` is not false
 *
 * The URL is never built here: the bridge reads the order (GET /v4/orders/
 * {uuid}.json, no token needed) and PUTs the URL of the link named after the
 * action, as the portal does. That settles zuppler-ruby's `picup.json` against
 * the live link named `pickup`. If Zuppler doesn't offer the action right now,
 * the link is missing: recorded `not_offered`, nothing sent.
 *
 * Safety:
 *  - Only confirm, prepare, pickup, delivery. Never cancel or miss: not
 *    parseable, and assertStatusWritable() refuses any other URL.
 *  - bridge_settings.zuppler_status_mode: off (default) | pilot (only the
 *    restaurants in zuppler_status_pilot_restaurants) | live. Unreadable or
 *    unknown = off. Off (and pilot for another restaurant) makes NO outbound
 *    call: it records the write as `would_send` and answers sent:false, so the
 *    CRM can be built and tested end to end.
 *  - Idempotent per (order, action): one zuppler_status_writes row each. Once
 *    `sent`, a repeat answers from the row and never calls Zuppler again. A
 *    `failed` one is tried again on the next request (status moves are safe
 *    to repeat; Zuppler refuses a move the order already made).
 *  - 10 s per call; 429 / 5xx / network / body status.code >= 500 retried with
 *    backoff, at most 3 tries per request.
 *  - A failure never blocks anything: the endpoint answers 200 with sent:false.
 *  - Alarms (health monitor): zuppler_status_failing:<uuid> after 3 failed
 *    tries on one order; zuppler_status_down when every write has failed for
 *    15 min while the mode isn't off.
 */
import type { HealthIssue } from "../health";
import { withAuthRetry, type ZupplerAuth } from "./auth";
import { backoffMs, fetchWithTimeout, isRetryable, MAX_TRIES, redact, sleep, type FetchLike } from "./http";

export const ORDERS_V4 = "https://orders-api.zuppler.com/v4/orders";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the bridge sends as `sender` (Zuppler shows it on the order's events). No person's name or email. */
export const STATUS_SENDER = "PFD CRM";
export const STATUS_TIMEOUT_MS = 10_000;
export const STATUS_MAX_TRIES = MAX_TRIES; // 3
/** A `pending` claim older than this was abandoned (function killed): it may be taken over. */
export const PENDING_LEASE_MS = 90_000;
export const FAILING_TRIES = 3;
export const DOWN_MINUTES = 15;
export const MAX_DURATION_MIN = 240;

export const STATUS_ACTIONS = ["confirm", "prepare", "pickup", "delivery"] as const;
export type StatusAction = (typeof STATUS_ACTIONS)[number];
/** Link names Zuppler may use for each action (zuppler-ruby spells pickup's path `picup`). */
const LINK_NAMES: Record<StatusAction, readonly string[]> = {
  confirm: ["confirm"],
  prepare: ["prepare"],
  pickup: ["pickup", "picup"],
  delivery: ["delivery"],
};
/** URL path segments the guard accepts. cancel / miss / anything else are refused. */
const ALLOWED_SEGMENTS = new Set(["confirm", "prepare", "pickup", "picup", "delivery"]);

export type StatusMode = "off" | "pilot" | "live";
export function parseStatusMode(v: unknown): StatusMode {
  return v === "pilot" || v === "live" ? v : "off";
}

/** Comma / whitespace separated bridge restaurant ids or CRM account ids. */
export function parsePilotList(v: unknown): string[] {
  if (typeof v !== "string") return [];
  return v
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

export interface ParsedStatus {
  action: StatusAction;
  actor: string | null;
  durationMin: number | null;
}

/** CRM body: { action, actor?, duration_min? }. `picup` is read as `pickup`. cancel / miss are refused. */
export function parseStatusBody(body: any): { ok: true; status: ParsedStatus } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be a JSON object" };
  const raw = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  const action = (raw === "picup" ? "pickup" : raw) as StatusAction;
  if (raw === "cancel" || raw === "miss") return { ok: false, error: `${raw} is never sent to Zuppler by the bridge` };
  if (!STATUS_ACTIONS.includes(action)) return { ok: false, error: `action must be one of ${STATUS_ACTIONS.join(", ")}` };
  const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim().slice(0, 80) : null;
  let durationMin: number | null = null;
  if (body.duration_min != null) {
    if (action !== "confirm") return { ok: false, error: "duration_min is only for confirm" };
    const n = Number(body.duration_min);
    if (!Number.isInteger(n) || n < 1 || n > MAX_DURATION_MIN) return { ok: false, error: `duration_min must be a whole number of minutes, 1-${MAX_DURATION_MIN}` };
    durationMin = n;
  }
  return { ok: true, status: { action, actor, durationMin } };
}

/** The exact body the bridge sends (or would send). */
export function statusBody(s: Pick<ParsedStatus, "action" | "durationMin">): Record<string, unknown> {
  return s.action === "confirm" && s.durationMin != null ? { sender: STATUS_SENDER, duration: s.durationMin } : { sender: STATUS_SENDER };
}

export class StatusWriteRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusWriteRefused";
  }
}

/**
 * The only write this module may send. Pure; unit-tested: PUT, orders-api v4,
 * this order's uuid, an allowed action segment, exactly the body keys.
 */
export function assertStatusWritable(method: string, url: string, orderUuid: string, body: string): void {
  if (method.toUpperCase() !== "PUT") throw new StatusWriteRefused(`${method} is not allowed`);
  const m = /^https:\/\/orders-api\.zuppler\.com\/v4\/orders\/([0-9a-f-]{36})\/([a-z_]+)\.json$/.exec(url);
  if (!m || !UUID.test(m[1])) throw new StatusWriteRefused("not an orders-api v4 order action URL");
  if (m[1].toLowerCase() !== orderUuid.toLowerCase()) throw new StatusWriteRefused("the link is for another order");
  if (!ALLOWED_SEGMENTS.has(m[2])) throw new StatusWriteRefused(`${m[2]} is not an allowed status action`);
  let b: any;
  try {
    b = JSON.parse(body);
  } catch {
    throw new StatusWriteRefused("body is not JSON");
  }
  const keys = Object.keys(b ?? {}).sort().join(",");
  const ok =
    b?.sender === STATUS_SENDER &&
    (keys === "sender" || (keys === "duration,sender" && m[2] === "confirm" && Number.isInteger(b.duration) && b.duration >= 1 && b.duration <= MAX_DURATION_MIN));
  if (!ok) throw new StatusWriteRefused("body is not { sender } (or { sender, duration } for confirm)");
}

/**
 * From a v4 order's `links` ([{name, methods, url}] or {name: {url, methods}}),
 * the URL of the link for this action that allows PUT, http -> https. null when
 * Zuppler doesn't offer it.
 */
export function findActionLink(order: any, action: StatusAction): string | null {
  const raw = order?.links;
  const links: any[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? Object.entries(raw).map(([name, v]: [string, any]) => ({ name, ...(typeof v === "string" ? { url: v } : v) }))
      : [];
  for (const name of LINK_NAMES[action]) {
    const l = links.find((x) => x?.name === name && typeof x?.url === "string");
    if (!l) continue;
    const methods: string[] = Array.isArray(l.methods) ? l.methods.map((m: unknown) => String(m).toLowerCase()) : [];
    // ZS0 saw links without `methods`; the portal PUTs actions, so no list = allowed.
    if (methods.length > 0 && !methods.includes("put")) continue;
    return String(l.url).replace(/^http:/, "https:");
  }
  return null;
}

// ---------------------------------------------------------------- Zuppler side

export type StatusErrorKind = "network" | "server" | "rate_limited" | "auth" | "refused" | "not_offered" | "shape";

/** Kinds that mean "Zuppler (or the way to it) is not working" - the ones zuppler_status_down counts. */
export const OUTAGE_KINDS: readonly StatusErrorKind[] = ["network", "server", "rate_limited", "auth"];

export interface StatusSendResult {
  sent: boolean;
  tries: number;
  http_status: number | null;
  message: string | null;
  error_kind: StatusErrorKind | null;
}

export interface ZupplerStatusWriter {
  send(orderUuid: string, action: StatusAction, body: Record<string, unknown>): Promise<StatusSendResult>;
}

const kindOf = (status: number | null, bodyCode: number | null): StatusErrorKind =>
  status === null ? "network" : status === 401 ? "auth" : status === 429 ? "rate_limited" : status >= 500 || (bodyCode ?? 0) >= 500 ? "server" : "refused";

const clean = (s: unknown) => redact(String(s ?? "")).replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]").slice(0, 200);

export function zupplerStatusWriter(deps: { fetch: FetchLike; auth: ZupplerAuth; sleep?: (ms: number) => Promise<void>; random?: () => number }): ZupplerStatusWriter {
  const pause = deps.sleep ?? sleep;
  return {
    async send(orderUuid, action, body) {
      if (!UUID.test(orderUuid)) return { sent: false, tries: 0, http_status: null, message: "not a Zuppler order uuid", error_kind: "shape" };

      // 1. Read the order for its links (no token; the same read ZS0 used).
      let link: string | null;
      try {
        const res = await fetchWithTimeout(deps.fetch, `${ORDERS_V4}/${orderUuid.toLowerCase()}.json`, { method: "GET", headers: { Accept: "application/json" } }, STATUS_TIMEOUT_MS);
        if (!res.ok) return { sent: false, tries: 0, http_status: res.status, message: `order read ${res.status}`, error_kind: kindOf(res.status, null) };
        const json: any = await res.json().catch(() => null);
        const order = json?.order ?? json;
        if (!order || typeof order !== "object") return { sent: false, tries: 0, http_status: res.status, message: "order read: no order in the answer", error_kind: "shape" };
        link = findActionLink(order, action);
      } catch (err: any) {
        return { sent: false, tries: 0, http_status: err?.status ?? null, message: clean(err?.message ?? err), error_kind: "network" };
      }
      if (!link) return { sent: false, tries: 0, http_status: null, message: `Zuppler doesn't offer ${action} on this order now (no link)`, error_kind: "not_offered" };

      const text = JSON.stringify(body);
      try {
        assertStatusWritable("PUT", link, orderUuid, text);
      } catch (err: any) {
        return { sent: false, tries: 0, http_status: null, message: clean(err?.message), error_kind: "shape" };
      }

      // 2. PUT it, retrying what is worth retrying.
      let last: StatusSendResult = { sent: false, tries: 0, http_status: null, message: null, error_kind: null };
      for (let attempt = 1; attempt <= STATUS_MAX_TRIES; attempt++) {
        let status: number | null = null;
        let bodyCode: number | null = null;
        let message: string | null = null;
        let success = false;
        try {
          const res = await withAuthRetry(deps.auth, (token) =>
            fetchWithTimeout(deps.fetch, link!, {
              method: "PUT",
              headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
              body: text,
            }, STATUS_TIMEOUT_MS)
          );
          status = res.status;
          const answer: any = await res.json().catch(() => null);
          bodyCode = Number.isFinite(Number(answer?.status?.code)) ? Number(answer.status.code) : null;
          message = answer?.status?.message != null ? clean(answer.status.message) : null;
          success = res.ok && answer?.success !== false;
        } catch (err: any) {
          status = err?.name === "ZupplerAuthError" ? 401 : (err?.status ?? null);
          message = clean(err?.message ?? err);
        }
        if (success) return { sent: true, tries: attempt, http_status: status, message, error_kind: null };
        const kind = kindOf(status, bodyCode);
        last = { sent: false, tries: attempt, http_status: status, message: message ?? (status != null ? `Zuppler answered ${status}` : null), error_kind: kind };
        const retry = kind !== "auth" && (isRetryable(status) || (bodyCode ?? 0) >= 500);
        if (!retry || attempt === STATUS_MAX_TRIES) break;
        await pause(backoffMs(attempt, deps.random));
      }
      return last;
    },
  };
}

// ---------------------------------------------------------------- the flow

export interface StatusOrder {
  id: string;
  restaurant_id: string;
  crm_restaurant_id: string | null;
  source: string | null;
  external_id: string | null;
  status: string | null;
}

export type StatusWriteState = "would_send" | "pending" | "sent" | "failed";

export interface StatusWriteRow {
  id: number;
  order_id: string;
  action: StatusAction;
  state: StatusWriteState;
  mode: StatusMode;
  request: Record<string, unknown>;
  attempts: number;
  http_status: number | null;
  last_error: string | null;
  last_error_kind: StatusErrorKind | null;
  response_message: string | null;
  sent_at: string | null;
  updated_at: string;
}

export interface StatusStore {
  mode(): Promise<StatusMode>;
  pilotRestaurants(): Promise<string[]>;
  loadOrder(orderId: string): Promise<StatusOrder | null>;
  /** The row for (order, action), or null. */
  get(orderId: string, action: StatusAction): Promise<StatusWriteRow | null>;
  /** Insert a would_send row; on conflict returns the existing row unchanged. */
  recordWouldSend(row: { order_id: string; action: StatusAction; mode: StatusMode; request: Record<string, unknown>; actor: string | null }): Promise<StatusWriteRow>;
  /**
   * Take the (order, action) for sending: insert it pending, or move an
   * existing would_send / failed / abandoned-pending row to pending. Atomic:
   * false when someone else holds it or it's already sent.
   */
  claim(row: { order_id: string; action: StatusAction; mode: "pilot" | "live"; request: Record<string, unknown>; actor: string | null }, existing: StatusWriteRow | null, nowMs: number): Promise<{ claimed: true; id: number; attempts: number } | { claimed: false }>;
  finish(id: number, patch: { state: "sent" | "failed"; attempts: number; http_status: number | null; last_error: string | null; last_error_kind: StatusErrorKind | null; response_message: string | null; sent: boolean }): Promise<void>;
}

export interface StatusResponse {
  ok: true;
  sent: boolean;
  mode: StatusMode;
  action: StatusAction;
  state: StatusWriteState;
  replay?: boolean;
  reason?: "mode_off" | "not_pilot_restaurant" | "in_progress";
  would_send?: Record<string, unknown>;
  attempts?: number;
  http_status?: number | null;
  error?: string | null;
  error_kind?: StatusErrorKind | null;
}

export type StatusResult =
  | { status: 200; body: StatusResponse }
  | { status: 404 | 409; body: { ok: false; error: string; detail?: string } };

export async function runStatusWrite(orderId: string, s: ParsedStatus, deps: { store: StatusStore; zuppler: ZupplerStatusWriter; now?: () => number }): Promise<StatusResult> {
  const now = deps.now ?? Date.now;
  const order = await deps.store.loadOrder(orderId);
  if (!order) return { status: 404, body: { ok: false, error: "order_not_found" } };
  if (order.source !== "zuppler" || !order.external_id || !UUID.test(order.external_id)) return { status: 409, body: { ok: false, error: "not_a_zuppler_order" } };
  if (order.status === "cancelled") return { status: 409, body: { ok: false, error: "order_cancelled", detail: "The order is cancelled; no status is sent." } };

  const request = statusBody(s);
  const mode = await deps.store.mode().catch(() => "off" as const);
  const existing = await deps.store.get(order.id, s.action);

  // Already sent: never again, whatever the mode is now.
  if (existing?.state === "sent") {
    return { status: 200, body: { ok: true, sent: true, replay: true, mode, action: s.action, state: "sent", attempts: existing.attempts, http_status: existing.http_status } };
  }

  let gate: "mode_off" | "not_pilot_restaurant" | null = mode === "off" ? "mode_off" : null;
  if (mode === "pilot") {
    const pilots = await deps.store.pilotRestaurants().catch(() => [] as string[]);
    const ids = [order.restaurant_id, order.crm_restaurant_id].filter(Boolean).map((x) => String(x).toLowerCase());
    if (!ids.some((id) => pilots.includes(id))) gate = "not_pilot_restaurant";
  }
  if (gate) {
    // No outbound call. Record what would go, so the CRM can be tested end to end.
    const row = existing ?? (await deps.store.recordWouldSend({ order_id: order.id, action: s.action, mode, request, actor: s.actor }));
    return { status: 200, body: { ok: true, sent: false, mode, action: s.action, state: row.state, reason: gate, would_send: { method: "PUT", action: s.action, body: request } } };
  }

  const claim = await deps.store.claim({ order_id: order.id, action: s.action, mode: mode as "pilot" | "live", request, actor: s.actor }, existing, now());
  if (!claim.claimed) {
    const again = await deps.store.get(order.id, s.action);
    if (again?.state === "sent") return { status: 200, body: { ok: true, sent: true, replay: true, mode, action: s.action, state: "sent", attempts: again.attempts, http_status: again.http_status } };
    return { status: 200, body: { ok: true, sent: false, mode, action: s.action, state: again?.state ?? "pending", reason: "in_progress" } };
  }

  let r: StatusSendResult;
  try {
    r = await deps.zuppler.send(order.external_id, s.action, request);
  } catch (err: any) {
    r = { sent: false, tries: 1, http_status: null, message: clean(err?.message ?? err), error_kind: "network" };
  }
  // not_offered / shape count as one failed try so a stuck order still reaches the 3-try alarm.
  const attempts = claim.attempts + Math.max(1, r.tries);
  await deps.store.finish(claim.id, {
    state: r.sent ? "sent" : "failed",
    attempts,
    http_status: r.http_status,
    last_error: r.sent ? null : r.message,
    last_error_kind: r.sent ? null : r.error_kind,
    response_message: r.sent ? r.message : null,
    sent: r.sent,
  });
  return {
    status: 200,
    body: { ok: true, sent: r.sent, replay: false, mode, action: s.action, state: r.sent ? "sent" : "failed", attempts, http_status: r.http_status, error: r.sent ? null : r.message, error_kind: r.sent ? null : r.error_kind },
  };
}

// ---------------------------------------------------------------- alarms

export interface ZupplerStatusHealth {
  mode: StatusMode;
  /** Orders with >= FAILING_TRIES failed tries (still not sent), newest first. */
  failing: { uuid: string; order_id: string; restaurant_id: string | null; actions: string[]; tries: number; last_error: string | null }[];
  /** Newest successful write. */
  lastSentAt: string | null;
  /** Outage-kind failures (OUTAGE_KINDS) newer than lastSentAt: the first try and the newest one. */
  outage: { firstAt: string; lastAt: string; count: number } | null;
}

export function zupplerStatusIssues(z: ZupplerStatusHealth | null | undefined, now: Date): HealthIssue[] {
  if (!z || z.mode === "off") return [];
  const out: HealthIssue[] = [];
  const nowMs = now.getTime();
  if (z.outage) {
    const firstMs = Date.parse(z.outage.firstAt);
    const lastMs = Date.parse(z.outage.lastAt);
    const sentRecently = z.lastSentAt != null && nowMs - Date.parse(z.lastSentAt) < DOWN_MINUTES * 60_000;
    // Failing since >= 15 min ago, still failing in the last 15 min, and nothing got through meanwhile.
    if (!sentRecently && nowMs - firstMs >= DOWN_MINUTES * 60_000 && nowMs - lastMs < DOWN_MINUTES * 60_000) {
      out.push({
        key: "zuppler_status_down",
        severity: "critical",
        title: "Order status to Zuppler failing",
        detail: `Every order status the bridge sent to Zuppler since ${z.outage.firstAt} failed (${z.outage.count} order/action pair(s), mode ${z.mode}). Orders and the CRM board are not affected; Zuppler's order screen and customer emails stop moving. Check the bridge's Zuppler sign-in (zuppler_api_auth_failing) and orders-api.zuppler.com; zuppler_status_mode = 'off' stops the writes.`,
        restaurant_id: null,
      });
    }
  }
  for (const f of z.failing.slice(0, 10)) {
    out.push({
      key: `zuppler_status_failing:${f.uuid}`,
      severity: "warning",
      title: `Zuppler status not updating for order ${f.uuid.slice(0, 8)}`,
      detail: `The bridge tried ${f.tries} time(s) to send ${f.actions.join(", ")} to Zuppler for this order and it did not go through${f.last_error ? ` (${f.last_error})` : ""}. The order itself is fine. Update it in Zuppler's customer-service portal if the customer needs to see it.`,
      restaurant_id: f.restaurant_id,
    });
  }
  return out;
}

/** Pure: rows (failed / sent, last 24 h) -> the health shape. */
export function summarizeStatusRows(
  mode: StatusMode,
  rows: { order_id: string; uuid: string | null; restaurant_id: string | null; action: string; state: string; attempts: number; last_error: string | null; last_error_kind: string | null; first_attempt_at: string | null; last_attempt_at: string | null; sent_at: string | null }[]
): ZupplerStatusHealth {
  const sentTimes = rows.map((r) => r.sent_at).filter((x): x is string => Boolean(x)).sort();
  const lastSentAt = sentTimes.length ? sentTimes[sentTimes.length - 1] : null;
  const failed = rows.filter((r) => r.state === "failed");

  const byOrder = new Map<string, { uuid: string; order_id: string; restaurant_id: string | null; actions: string[]; tries: number; last_error: string | null; lastAt: string }>();
  for (const r of failed) {
    if (!r.uuid) continue;
    const e = byOrder.get(r.order_id) ?? { uuid: r.uuid, order_id: r.order_id, restaurant_id: r.restaurant_id, actions: [], tries: 0, last_error: null, lastAt: "" };
    e.actions.push(r.action);
    e.tries += Number(r.attempts ?? 0);
    const at = r.last_attempt_at ?? "";
    if (at >= e.lastAt) {
      e.lastAt = at;
      e.last_error = r.last_error;
    }
    byOrder.set(r.order_id, e);
  }
  const failing = [...byOrder.values()]
    .filter((e) => e.tries >= FAILING_TRIES)
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1))
    .map(({ lastAt: _l, ...e }) => e);

  const outageRows = failed.filter(
    (r) => OUTAGE_KINDS.includes(r.last_error_kind as StatusErrorKind) && r.last_attempt_at && (!lastSentAt || r.last_attempt_at > lastSentAt)
  );
  let outage: ZupplerStatusHealth["outage"] = null;
  if (outageRows.length) {
    const firsts = outageRows.map((r) => (r.first_attempt_at && (!lastSentAt || r.first_attempt_at > lastSentAt) ? r.first_attempt_at : r.last_attempt_at!)).sort();
    const lasts = outageRows.map((r) => r.last_attempt_at!).sort();
    outage = { firstAt: firsts[0], lastAt: lasts[lasts.length - 1], count: outageRows.length };
  }
  return { mode, failing, lastSentAt, outage };
}
