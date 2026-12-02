/**
 * ZS4 bridge half: write a CRM edit back to a Zuppler order. OFF by default.
 *
 * Brief docs/briefs/2026-12-01-zuppler-order-change-sync.md §ZS4; the calls
 * come from customer-service.zuppler.com's own code (report
 * docs/reports/2026-12-zuppler-zs0-probe-result.md "Run 2"):
 *
 *   tip     POST orders-api /v4/orders/{uuid}/adjustments.json
 *           { name: "tip", amount: <cents> }       (portal "Modify tip")
 *   adjust  same URL
 *           { name: "total", delta: <cents>, type: "recharge" | "refund", reason }
 *                                                  (portal "Modify order")
 *
 * Only these two. Items and due time were not confirmed by ZS0 and are refused.
 * Each one charges or refunds the customer's card through Zuppler.
 *
 * NOT YET VERIFIED by a real write (the pilot is held - Nick 2026-12-02):
 *  - whether the tip `amount` is the new tip or an increment. This module sends
 *    the NEW tip, as the portal's form reads ("custom tip" next to the current
 *    one). The pilot must confirm it before `live`.
 *  - whether recharge / refund move card money at once.
 *
 * Safety:
 *  - bridge_settings.zuppler_writeback_mode: off (default; nothing is sent) |
 *    pilot (only the restaurant in zuppler_writeback_pilot_restaurant) | live.
 *    Unreadable or unknown = off.
 *  - Idempotent per (order, CRM edit id): the claim row is inserted BEFORE the
 *    call; a repeat answers from the row and never calls Zuppler again. A
 *    claim whose call didn't finish (pending) is never retried automatically:
 *    a timeout may still have charged the card.
 *  - Every write goes through assertWritable(): POST, exactly that URL, exactly
 *    those body keys.
 *  - After a 2xx the order is re-read (revision source = 'crm') and Zuppler's
 *    newest adjustment is stored, so the record says what Zuppler applied.
 */
import { fetchWithTimeout, redact, type FetchLike } from "./http";
import { withAuthRetry, type ZupplerAuth } from "./auth";

export const ORDERS_V4 = "https://orders-api.zuppler.com/v4/orders";
export const ORDERS_GRAPHQL = "https://orders-api5.zuppler.com/graphql";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Sanity ceilings in cents: a CRM typo should never reach a card. */
export const MAX_TIP_CENTS = 200_00;
export const MAX_RECHARGE_CENTS = 300_00;

export type WritebackMode = "off" | "pilot" | "live";
export function parseMode(v: unknown): WritebackMode {
  return v === "pilot" || v === "live" ? v : "off";
}

export type EditRequest =
  | { kind: "tip"; tipCents: number }
  | { kind: "adjust"; deltaCents: number; type: "recharge" | "refund"; reason: string };

export interface ParsedEdit {
  editId: string;
  actor: string | null;
  req: EditRequest;
}

const dollarsToCents = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  if (!Number.isFinite(n)) return null;
  const c = Math.round(n * 100);
  return Math.abs(n * 100 - c) < 1e-6 ? c : null; // no fractions of a cent
};

/**
 * The CRM body: { edit_id, actor?, kind: "tip", tip } (dollars, the NEW tip)
 * or { edit_id, actor?, kind: "adjust", amount, type: "recharge"|"refund", reason } (dollars, > 0).
 * Anything else (items, due_time, ...) -> unsupported.
 */
export function parseEditBody(body: any): { ok: true; edit: ParsedEdit } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be a JSON object" };
  const editId = typeof body.edit_id === "string" ? body.edit_id.trim() : "";
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(editId)) return { ok: false, error: "edit_id required (1-80 chars: letters, digits, . _ : -)" };
  const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim().slice(0, 80) : null;
  if (body.kind === "tip") {
    const tipCents = dollarsToCents(body.tip);
    if (tipCents == null) return { ok: false, error: "tip must be dollars with at most 2 decimals" };
    // The portal refuses a tip <= 0; so do we (a $0 tip can't be written this way).
    if (tipCents <= 0) return { ok: false, error: "tip must be more than $0.00 (Zuppler's tip call refuses 0)" };
    if (tipCents > MAX_TIP_CENTS) return { ok: false, error: `tip over $${MAX_TIP_CENTS / 100}` };
    return { ok: true, edit: { editId, actor, req: { kind: "tip", tipCents } } };
  }
  if (body.kind === "adjust") {
    const deltaCents = dollarsToCents(body.amount);
    if (deltaCents == null || deltaCents <= 0) return { ok: false, error: "amount must be dollars > 0 with at most 2 decimals" };
    if (body.type !== "recharge" && body.type !== "refund") return { ok: false, error: "type must be recharge or refund" };
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason) return { ok: false, error: "reason required (Zuppler requires one)" };
    if (body.type === "recharge" && deltaCents > MAX_RECHARGE_CENTS) return { ok: false, error: `recharge over $${MAX_RECHARGE_CENTS / 100}` };
    return { ok: true, edit: { editId, actor, req: { kind: "adjust", deltaCents, type: body.type, reason: reason.slice(0, 200) } } };
  }
  return { ok: false, error: "unsupported kind: only tip and adjust can be written to Zuppler (items and due time are not confirmed)" };
}

/** The exact body Zuppler's portal sends. `totalCents` = Zuppler's current order total, for the refund cap. */
export function adjustmentBody(req: EditRequest, totalCents: number | null): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (req.kind === "tip") return { ok: true, body: { name: "tip", amount: req.tipCents } };
  if (req.type === "refund") {
    if (totalCents == null) return { ok: false, error: "Zuppler's current total is unknown, so the refund can't be checked" };
    if (req.deltaCents > totalCents) return { ok: false, error: `refund $${(req.deltaCents / 100).toFixed(2)} is more than the order total $${(totalCents / 100).toFixed(2)}` };
  }
  return { ok: true, body: { name: "total", delta: req.deltaCents, type: req.type, reason: req.reason } };
}

export function adjustmentUrl(orderUuid: string): string {
  if (!UUID.test(orderUuid)) throw new Error("not a Zuppler order uuid");
  return `${ORDERS_V4}/${orderUuid.toLowerCase()}/adjustments.json`;
}

export class WriteRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteRefused";
  }
}

/** The only write this module may send. Pure; unit-tested. */
export function assertWritable(method: string, url: string, body: string): void {
  if (method.toUpperCase() !== "POST") throw new WriteRefused(`${method} is not allowed`);
  const m = /^https:\/\/orders-api\.zuppler\.com\/v4\/orders\/([0-9a-f-]{36})\/adjustments\.json$/.exec(url);
  if (!m || !UUID.test(m[1])) throw new WriteRefused(`not the adjustments URL`);
  let b: any;
  try {
    b = JSON.parse(body);
  } catch {
    throw new WriteRefused("body is not JSON");
  }
  const keys = Object.keys(b ?? {}).sort().join(",");
  const tipOk = b?.name === "tip" && keys === "amount,name" && Number.isInteger(b.amount) && b.amount > 0 && b.amount <= MAX_TIP_CENTS;
  const adjOk =
    b?.name === "total" && keys === "delta,name,reason,type" && Number.isInteger(b.delta) && b.delta > 0 &&
    (b.type === "refund" || (b.type === "recharge" && b.delta <= MAX_RECHARGE_CENTS)) && typeof b.reason === "string" && b.reason.length > 0;
  if (!tipOk && !adjOk) throw new WriteRefused("body is not a tip or total adjustment");
}

// ---------------------------------------------------------------- Zuppler side

export interface ZupplerAdjustmentState {
  totalCents: number | null;
  tipCents: number | null;
  /** newest adjustment by id: state + signed cents (no user* / comments) */
  latest: { id: number | null; state: string | null; failReason: string | null; tip: number | null; total: number | null; subtotal: number | null } | null;
  count: number;
}

const ADJUSTMENTS_QUERY = `query WritebackAdjustments($order_uuid: ID!) { order(id: $order_uuid) { uuid totals { tip total } adjustments { id state failReason subtotal tip total } } }`;

export interface ZupplerEditor {
  read(orderUuid: string): Promise<ZupplerAdjustmentState>;
  /** One POST. status null = the call broke (timeout / network): the outcome is unknown. */
  post(orderUuid: string, body: Record<string, unknown>): Promise<{ status: number | null; error: string | null }>;
}

export function zupplerEditor(deps: { fetch: FetchLike; auth: ZupplerAuth }): ZupplerEditor {
  return {
    async read(orderUuid) {
      const res = await fetchWithTimeout(deps.fetch, ORDERS_GRAPHQL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query: ADJUSTMENTS_QUERY, variables: { order_uuid: orderUuid } }),
      });
      if (!res.ok) throw new Error(`LoadOrder adjustments ${res.status}`);
      const json: any = await res.json();
      const o = json?.data?.order;
      if (!o) throw new Error("LoadOrder adjustments: no order");
      const adj: any[] = Array.isArray(o.adjustments) ? o.adjustments : [];
      const newest = adj.reduce((a: any, b: any) => (a == null || Number(b?.id ?? 0) > Number(a?.id ?? 0) ? b : a), null);
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
      return {
        totalCents: n(o.totals?.total),
        tipCents: n(o.totals?.tip),
        latest: newest
          ? { id: n(newest.id), state: typeof newest.state === "string" ? newest.state : null, failReason: typeof newest.failReason === "string" ? redact(newest.failReason).slice(0, 200) : null, tip: n(newest.tip), total: n(newest.total), subtotal: n(newest.subtotal) }
          : null,
        count: adj.length,
      };
    },
    async post(orderUuid, body) {
      const url = adjustmentUrl(orderUuid);
      const text = JSON.stringify(body);
      assertWritable("POST", url, text);
      try {
        const res = await withAuthRetry(deps.auth, (token) =>
          fetchWithTimeout(deps.fetch, url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
            body: text,
          }, 20_000)
        );
        if (res.ok) return { status: res.status, error: null };
        const answer = await res.text().catch(() => "");
        return { status: res.status, error: redact(answer).replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]").slice(0, 200) || null };
      } catch (err: any) {
        // A 401 after refresh never reached Zuppler as a write; everything else may have.
        const msg = redact(err?.message ?? String(err));
        if (err?.name === "ZupplerAuthError") return { status: 401, error: msg };
        return { status: null, error: msg };
      }
    },
  };
}

// ---------------------------------------------------------------- the flow

export interface WritebackOrder {
  id: string;
  restaurant_id: string;
  crm_restaurant_id: string | null;
  source: string | null;
  external_id: string | null;
  status: string | null;
}

export interface WritebackRow {
  id: number;
  edit_id: string;
  kind: string;
  request: Record<string, unknown>;
  status: "pending" | "applied" | "failed";
  http_status: number | null;
  error: string | null;
  applied: Record<string, unknown> | null;
  revision: number | null;
}

export interface WritebackStore {
  mode(): Promise<WritebackMode>;
  pilotRestaurant(): Promise<string | null>;
  loadOrder(orderId: string): Promise<WritebackOrder | null>;
  /** Inserts the claim; on (order_id, edit_id) conflict returns the existing row instead. */
  claim(row: { order_id: string; edit_id: string; kind: string; request: Record<string, unknown>; mode: "pilot" | "live"; actor: string | null; reason: string | null }): Promise<{ claimed: true; id: number } | { claimed: false; existing: WritebackRow }>;
  finish(id: number, patch: Partial<Pick<WritebackRow, "status" | "http_status" | "error" | "applied" | "revision">>): Promise<void>;
}

export interface WritebackDeps {
  store: WritebackStore;
  zuppler: ZupplerEditor;
  /** Re-reads and ingests the order (revision source 'crm'); returns the order's revision afterwards. */
  reread: (orderUuid: string, meta: { changedBy: string | null; reason: string }) => Promise<number | null>;
}

export type WritebackResult =
  | { status: 200; body: { ok: true; replay: boolean; write: WritebackRow | Record<string, unknown> } }
  | { status: 400 | 404 | 409 | 502; body: { ok: false; error: string; detail?: string; write?: Record<string, unknown> } };

const describe = (req: EditRequest) =>
  req.kind === "tip" ? `tip set to $${(req.tipCents / 100).toFixed(2)}` : `${req.type} $${(req.deltaCents / 100).toFixed(2)}: ${req.reason}`;

export async function runWriteback(orderId: string, edit: ParsedEdit, deps: WritebackDeps): Promise<WritebackResult> {
  const mode = await deps.store.mode().catch(() => "off" as const);
  if (mode === "off") return { status: 409, body: { ok: false, error: "writeback_off", detail: "Zuppler write-back is off (bridge_settings.zuppler_writeback_mode). Edit the order in Zuppler." } };

  const order = await deps.store.loadOrder(orderId);
  if (!order) return { status: 404, body: { ok: false, error: "order_not_found" } };
  if (order.source !== "zuppler" || !order.external_id || !UUID.test(order.external_id)) return { status: 409, body: { ok: false, error: "not_a_zuppler_order" } };
  if (order.status === "cancelled") return { status: 409, body: { ok: false, error: "order_cancelled" } };
  if (mode === "pilot") {
    const pilot = ((await deps.store.pilotRestaurant().catch(() => null)) ?? "").trim();
    if (!pilot || (pilot !== order.restaurant_id && pilot !== order.crm_restaurant_id)) {
      return { status: 409, body: { ok: false, error: "not_pilot_restaurant", detail: "Write-back is in pilot mode for one restaurant only." } };
    }
  }

  // Zuppler's own current total caps a refund. Read before claiming: a failed read sends nothing.
  let before: ZupplerAdjustmentState;
  try {
    before = await deps.zuppler.read(order.external_id);
  } catch (err: any) {
    return { status: 502, body: { ok: false, error: "zuppler_read_failed", detail: redact(err?.message ?? String(err)) } };
  }
  const built = adjustmentBody(edit.req, before.totalCents);
  if ("error" in built) return { status: 400, body: { ok: false, error: "invalid_edit", detail: built.error } };

  const reason = describe(edit.req);
  const claim = await deps.store.claim({
    order_id: order.id,
    edit_id: edit.editId,
    kind: edit.req.kind,
    request: built.body,
    mode,
    actor: edit.actor,
    reason: edit.req.kind === "adjust" ? edit.req.reason : null,
  });
  if ("existing" in claim) {
    const ex = claim.existing;
    if (JSON.stringify(ex.request) !== JSON.stringify(built.body)) {
      return { status: 409, body: { ok: false, error: "edit_id_reused", detail: "This edit_id was already used for a different change.", write: ex as any } };
    }
    if (ex.status === "pending") {
      return { status: 409, body: { ok: false, error: "in_doubt", detail: "This edit was sent and its outcome is unknown. Check the order in Zuppler before trying again with a new edit_id.", write: ex as any } };
    }
    if (ex.status === "failed") {
      return { status: 502, body: { ok: false, error: "zuppler_refused", detail: `Already sent once and Zuppler refused it (${ex.http_status ?? "?"}). Use a new edit_id to try again.`, write: ex as any } };
    }
    return { status: 200, body: { ok: true, replay: true, write: ex } };
  }

  const sent = await deps.zuppler.post(order.external_id, built.body);
  if (sent.status == null) {
    // Leave it pending: the card may or may not have been charged.
    await deps.store.finish(claim.id, { error: sent.error });
    return { status: 502, body: { ok: false, error: "in_doubt", detail: `The call to Zuppler broke (${sent.error ?? "unknown"}); it may have applied. Check the order in Zuppler.` } };
  }
  if (sent.status < 200 || sent.status >= 300) {
    await deps.store.finish(claim.id, { status: "failed", http_status: sent.status, error: sent.error });
    return { status: 502, body: { ok: false, error: "zuppler_refused", detail: `Zuppler answered ${sent.status}${sent.error ? `: ${sent.error}` : ""}` } };
  }

  // Applied. Record what Zuppler now says, then re-read the order so the revision is the CRM's.
  let applied: Record<string, unknown> | null = null;
  try {
    const after = await deps.zuppler.read(order.external_id);
    applied = { total_before: before.totalCents, total_after: after.totalCents, tip_before: before.tipCents, tip_after: after.tipCents, adjustments_before: before.count, adjustments_after: after.count, latest: after.latest };
  } catch (err: any) {
    applied = { read_back_failed: redact(err?.message ?? String(err)) };
  }
  let revision: number | null = null;
  try {
    revision = await deps.reread(order.external_id, { changedBy: edit.actor ? `crm:${edit.actor}` : "crm", reason });
  } catch {
    revision = null;
  }
  await deps.store.finish(claim.id, { status: "applied", http_status: sent.status, error: null, applied, revision });
  return {
    status: 200,
    body: { ok: true, replay: false, write: { edit_id: edit.editId, kind: edit.req.kind, request: built.body, status: "applied", http_status: sent.status, applied, revision } },
  };
}
