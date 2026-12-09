/**
 * ZA4: the Zuppler API path watches itself. Issues go through the existing
 * monitor (evaluateHealth -> monitor_alerts -> GET /api/crm/issues -> CRM
 * tickets), so a broken token, a stalled poller, a changed search shape, an
 * order only a backup caught, or a restaurant whose push went quiet becomes a
 * ticket within the hour.
 *
 *   zuppler_api_auth_failing        critical  sign-in/refresh failed 3 runs in a row
 *   zuppler_poll_stale              critical  live, and no successful sweep for 5 min
 *                                             (ZQ1: everyMin x 3 = 15 min in quiet hours)
 *   zuppler_search_shape_changed    critical  the latest sweep failed closed on a shape surprise
 *   order_missed_by_api:<uuid>      warning   webhook/email created it; a successful
 *                                             reconcile ran after and never saw it
 *   zuppler_push_queue_stuck        critical  ZA8: a queued webhook delivery waited > 3 min
 *   zuppler_push_silent:<restaurant> warning  the API shows its orders, the webhook
 *                                             delivered none of them (2 h); restaurants
 *                                             with >= 20 Zuppler orders in 28 days.
 *                                             (ZA8 renamed the brief's zuppler_channel_silent.)
 *
 * Pure evaluation (zupplerApiIssues) is separate from collection so it is
 * tested without a database. Collection never throws: a failed read is null,
 * and null raises nothing.
 */
import type { HealthIssue } from "./health";
import { supabaseAdmin } from "./supabase-server";
import type { PollMode } from "./zuppler-poll";
import { readPollMode } from "./zuppler-poll-store";
import { PUSH_QUEUE_STUCK_MINUTES } from "./zuppler-push";
import { recentAutoEvents } from "./zuppler-auto-promote";
import { hasHotZupplerOrders, isQuietNow, pollStaleLimitMinutes, readQuietSettings } from "./zuppler-quiet";

export const AUTH_FAILURE_RUNS = 3;
export const POLL_STALE_MINUTES = 5;
export const MISSED_LOOKBACK_MS = 2 * 3600_000;
/** Give the poller this long to have seen a fresh order before calling it missed. */
export const MISSED_GRACE_MS = 3 * 60_000;
export const MISSED_MAX_ISSUES = 10;
export const PUSH_SILENT_WINDOW_MS = 2 * 3600_000;
/** The webhook fires late (after Shipday accepts, ~25 min on #7be85faf): only judge orders older than this. */
export const PUSH_SILENT_MIN_AGE_MS = 45 * 60_000;
export const PUSH_SILENT_MIN_ORDERS = 2;
export const PUSH_SILENT_VOLUME_28D = 20;

export interface ZupplerApiHealth {
  mode: PollMode;
  configured: boolean;
  authFailures: number;
  tokenExpiresAt: string | null;
  lastAuthError: string | null;
  lastSuccessAt: string | null;
  lastReconcileOkAt: string | null;
  /** The newest failed sweep, when newer than the newest success. */
  lastFailure: { at: string; error: string } | null;
  missed: { uuid: string; restaurant_id: string | null; restaurant_name: string | null; created_at: string; via: string }[];
  pushSilent: { restaurant_id: string; restaurant_name: string | null; api_orders: number }[];
  /** ZA9: latest automatic mode change / verdict per kind in the last 24 h. */
  autoEvents?: { kind: string; at: string; detail: string }[];
  /** ZA8: async webhook queue. Optional; absent raises nothing. */
  pushQueue?: { pending: number; oldestAt: string | null; failed24h: number } | null;
  /**
   * ZQ1: quiet-hours settings as stored (null = default) and whether this
   * minute is quiet with no live Zuppler orders. Absent = daytime rules.
   */
  quiet?: { hours: string | null; everyMin: string | null; active: boolean };
}

const minutesSince = (iso: string | null, now: Date) => (iso ? (now.getTime() - Date.parse(iso)) / 60_000 : null);

/** ZA4 issues from a collected ZupplerApiHealth. Pure. */
export function zupplerApiIssues(z: ZupplerApiHealth | null | undefined, now: Date): HealthIssue[] {
  if (!z) return [];
  const out: HealthIssue[] = [];

  // ZA8: the push queue is independent of the poll mode.
  const qMins = minutesSince(z.pushQueue?.oldestAt ?? null, now);
  if (z.pushQueue && qMins !== null && qMins >= PUSH_QUEUE_STUCK_MINUTES) {
    out.push({
      key: "zuppler_push_queue_stuck",
      severity: "critical",
      title: "Zuppler webhook orders waiting in the push queue",
      detail: `${z.pushQueue.pending} webhook deliver${z.pushQueue.pending === 1 ? "y has" : "ies have"} been queued, the oldest for ${Math.floor(qMins)} min, and the push worker hasn't ingested them. The API poller and the order email still deliver. Check cron_runs (zuppler_push_worker) and zuppler_push_queue; set bridge_settings.zuppler_push_mode back to 'sync' to ingest in the request again.`,
      restaurant_id: null,
    });
  }
  // ZA9: automatic mode changes, each an issue for 24 h so a person sees it
  // (the feed has critical/warning only; these are notices, so warning).
  const AUTO_TITLES: Record<string, string> = {
    poll_live: "Zuppler API poller went live automatically",
    push_async: "Zuppler webhook switched to async automatically",
    push_rollback: "Zuppler webhook switched back to sync automatically",
  };
  for (const e of z.autoEvents ?? []) {
    if (e.kind === "poll_not_clean") {
      if (z.mode !== "shadow") continue;
      out.push({ key: "zuppler_shadow_not_clean", severity: "warning", title: "Zuppler API shadow test not clean; poller stays in shadow", detail: e.detail, restaurant_id: null });
    } else if (AUTO_TITLES[e.kind]) {
      out.push({ key: `zuppler_auto_${e.kind}`, severity: "warning", title: AUTO_TITLES[e.kind], detail: `${e.detail} (at ${e.at}; set by auto-za9; zuppler_auto_promote = 'off' disables ZA9)`, restaurant_id: null });
    }
  }
  if (z.mode === "off") return out;

  if (z.authFailures >= AUTH_FAILURE_RUNS) {
    out.push({
      key: "zuppler_api_auth_failing",
      severity: "critical",
      title: "Zuppler API login broken; orders falling back to webhook/email",
      detail: `The bridge's Zuppler sign-in or token refresh has failed ${z.authFailures} times in a row${z.lastAuthError ? ` (last: ${z.lastAuthError})` : ""}. Orders still arrive by webhook and email. Check ZUPPLER_API_USER / ZUPPLER_API_PASSWORD in Vercel and that the bridge user can still sign in at customer-service.zuppler.com.`,
      restaurant_id: null,
    });
  }

  if (z.mode === "live") {
    const mins = minutesSince(z.lastSuccessAt, now);
    // ZQ1: the poller searches every 5th minute overnight; still critical when it trips.
    const limit = z.quiet ? pollStaleLimitMinutes(now.getTime(), z.quiet.hours, z.quiet.everyMin, POLL_STALE_MINUTES) : POLL_STALE_MINUTES;
    if (mins === null || mins >= limit) {
      out.push({
        key: "zuppler_poll_stale",
        severity: "critical",
        title: "Zuppler API poller stalled",
        detail: `${mins === null ? "No successful Zuppler search has been recorded" : `No successful Zuppler search for ${Math.floor(mins)} min`} while the poller is live${z.configured ? "" : " - ZUPPLER_API_USER / ZUPPLER_API_PASSWORD are not set"}${z.lastFailure ? `; last failure: ${z.lastFailure.error}` : ""}. Orders still arrive by webhook and email. See zuppler_poll_runs and cron_runs (zuppler_poll).`,
        restaurant_id: null,
      });
    }
  }

  if (z.lastFailure && z.lastFailure.error.startsWith("shape:")) {
    out.push({
      key: "zuppler_search_shape_changed",
      severity: "critical",
      title: "Zuppler order search changed shape; poller is failing closed",
      detail: `The latest search response did not match what the bridge expects (${z.lastFailure.error}), so nothing was ingested from it. Orders still arrive by webhook and email. Zuppler changed /v6/search; lib/zuppler-api/search.ts needs updating against a fresh probe (scripts/probe-zuppler-search.mjs).`,
      restaurant_id: null,
    });
  }

  for (const m of z.missed.slice(0, MISSED_MAX_ISSUES)) {
    out.push({
      key: `order_missed_by_api:${m.uuid}`,
      severity: "warning",
      title: `Zuppler API poller missed an order${m.restaurant_name ? `: ${m.restaurant_name}` : ""}`,
      detail: `Order ${m.uuid.slice(0, 8)} reached the bridge by ${m.via} at ${m.created_at}, and a successful full reconcile ran after that without ever seeing it. The order is fine (the backup caught it); the poller has a gap - a restaurant missing from the bridge user's Zuppler access, a state the poller doesn't treat as paid, or a window bug.`,
      restaurant_id: m.restaurant_id,
    });
  }

  for (const r of z.pushSilent) {
    out.push({
      key: `zuppler_push_silent:${r.restaurant_id}`,
      severity: "warning",
      title: `Zuppler webhook silent${r.restaurant_name ? ` for ${r.restaurant_name}` : ""}`,
      detail: `Zuppler's API shows ${r.api_orders} order(s) for this restaurant in the last 2 hours, and Zuppler's webhook delivered none of them. The poller${z.mode === "live" ? " is" : " is not yet"} ingesting them. Check the restaurant's Order Workflow / NotifyChannel in Zuppler.`,
      restaurant_id: r.restaurant_id,
    });
  }
  return out;
}

/** /api/health's zuppler_api block. Numbers, booleans, the mode and one timestamp - never a token or an order. */
export function zupplerApiHealthBlock(z: ZupplerApiHealth | null, now: Date) {
  if (!z) return null;
  const lag = z.lastSuccessAt ? Math.max(0, Math.round((now.getTime() - Date.parse(z.lastSuccessAt)) / 1000)) : null;
  const exp = z.tokenExpiresAt ? Math.round((Date.parse(z.tokenExpiresAt) - now.getTime()) / 1000) : null;
  // ZP (2026-12-09): the latest failed sweep newer than the last success - its
  // redacted reason (failureReason: "http 429: ...", "auth: ...") so a person
  // can see why the poller is behind without database access. Null when the
  // last sweep succeeded.
  return {
    mode: z.mode,
    configured: z.configured,
    last_success_at: z.lastSuccessAt,
    lag_seconds: lag,
    token_expires_in_s: exp,
    quiet: Boolean(z.quiet?.active),
    last_failure_at: z.lastFailure?.at ?? null,
    last_failure_error: z.lastFailure ? z.lastFailure.error.slice(0, 200) : null,
  };
}

const chunks = <T,>(xs: T[], n = 200) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** Everything zupplerApiIssues needs. Never throws; null when the ZA tables can't be read. */
export async function collectZupplerApiHealth(admin: any = supabaseAdmin(), now: Date = new Date()): Promise<ZupplerApiHealth | null> {
  try {
    const mode = await readPollMode(admin);
    const configured = Boolean(process.env.ZUPPLER_API_USER && process.env.ZUPPLER_API_PASSWORD);
    const [tokRes, okRes, recRes, failRes] = await Promise.all([
      admin.from("zuppler_api_tokens").select("consecutive_failures, expires_at, last_error").eq("id", 1).maybeSingle(),
      admin.from("zuppler_poll_runs").select("finished_at").eq("ok", true).order("finished_at", { ascending: false }).limit(1),
      admin.from("zuppler_poll_runs").select("started_at").eq("ok", true).eq("kind", "reconcile").order("started_at", { ascending: false }).limit(1),
      admin.from("zuppler_poll_runs").select("finished_at, error").eq("ok", false).order("finished_at", { ascending: false }).limit(1),
    ]);
    if (tokRes.error || okRes.error) return null;
    const lastSuccessAt: string | null = okRes.data?.[0]?.finished_at ?? null;
    const lastReconcileOkAt: string | null = recRes.data?.[0]?.started_at ?? null;
    const f = failRes.data?.[0];
    const lastFailure = f && (!lastSuccessAt || Date.parse(f.finished_at) > Date.parse(lastSuccessAt)) ? { at: f.finished_at, error: String(f.error ?? "error") } : null;

    const z: ZupplerApiHealth = {
      mode,
      configured,
      authFailures: Number(tokRes.data?.consecutive_failures ?? 0),
      tokenExpiresAt: tokRes.data?.expires_at ?? null,
      lastAuthError: tokRes.data?.last_error ?? null,
      lastSuccessAt,
      lastReconcileOkAt,
      lastFailure,
      missed: [],
      pushSilent: [],
    };
    z.pushQueue = await collectPushQueue(admin, now).catch(() => null);
    z.autoEvents = await recentAutoEvents(admin, now.getTime()).catch(() => []);
    const qs = await readQuietSettings(admin);
    const inQuiet = isQuietNow(now.getTime(), qs.hours);
    z.quiet = { ...qs, active: inQuiet && !(await hasHotZupplerOrders(admin, now.getTime())) };
    if (mode === "off" || !lastReconcileOkAt) return z;

    const nowMs = now.getTime();
    const [missed, silent] = await Promise.all([
      collectMissed(admin, nowMs, lastReconcileOkAt).catch(() => []),
      collectPushSilent(admin, nowMs).catch(() => []),
    ]);
    z.missed = missed;
    z.pushSilent = silent;
    return z;
  } catch {
    return null;
  }
}

async function collectMissed(admin: any, nowMs: number, lastReconcileOkAt: string): Promise<ZupplerApiHealth["missed"]> {
  const { data: orders, error } = await admin
    .from("orders")
    .select("external_id, restaurant_id, created_at, first_seen_via, restaurants(name)")
    .eq("source", "zuppler")
    .in("first_seen_via", ["webhook", "email"])
    .is("ingested_via", null)
    .gte("created_at", new Date(nowMs - MISSED_LOOKBACK_MS).toISOString())
    .lte("created_at", new Date(Math.min(nowMs - MISSED_GRACE_MS, Date.parse(lastReconcileOkAt))).toISOString())
    .limit(500);
  if (error || !orders?.length) return [];
  const seen = new Set<string>();
  for (const part of chunks(orders.map((o: any) => String(o.external_id).toLowerCase()))) {
    const { data } = await admin.from("zuppler_poll_seen").select("order_uuid").in("order_uuid", part);
    for (const r of data ?? []) seen.add(r.order_uuid);
  }
  return orders
    .filter((o: any) => !seen.has(String(o.external_id).toLowerCase()))
    .map((o: any) => ({ uuid: String(o.external_id).toLowerCase(), restaurant_id: o.restaurant_id ?? null, restaurant_name: o.restaurants?.name ?? null, created_at: o.created_at, via: o.first_seen_via }));
}

async function collectPushSilent(admin: any, nowMs: number): Promise<ZupplerApiHealth["pushSilent"]> {
  const { data: seen, error } = await admin
    .from("zuppler_poll_seen")
    .select("order_uuid, zuppler_restaurant_id, zuppler_created_at, last_state")
    .gte("zuppler_created_at", new Date(nowMs - PUSH_SILENT_WINDOW_MS).toISOString())
    .lte("zuppler_created_at", new Date(nowMs - PUSH_SILENT_MIN_AGE_MS).toISOString())
    .limit(2000);
  if (error || !seen?.length) return [];
  const paid = seen.filter((s: any) => s.last_state && !/cancel/.test(s.last_state));
  if (!paid.length) return [];

  const pushed = new Set<string>();
  for (const part of chunks(paid.map((s: any) => s.order_uuid))) {
    const { data } = await admin.from("webhook_receipts").select("order_uuid").in("order_uuid", part);
    for (const r of data ?? []) if (r.order_uuid) pushed.add(String(r.order_uuid).toLowerCase());
  }

  const [links, legacy] = await Promise.all([
    admin.from("restaurant_zuppler_ids").select("zuppler_restaurant_id, restaurant_id"),
    admin.from("restaurants").select("id, name, zuppler_restaurant_id"),
  ]);
  const byZid = new Map<string, string>();
  for (const r of legacy.data ?? []) if (r.zuppler_restaurant_id) byZid.set(String(r.zuppler_restaurant_id), r.id);
  for (const r of links.data ?? []) byZid.set(String(r.zuppler_restaurant_id), r.restaurant_id);
  const names = new Map<string, string>((legacy.data ?? []).map((r: any) => [r.id, r.name]));

  const perRestaurant = new Map<string, { api: number; pushed: number }>();
  for (const s of paid) {
    const rid = byZid.get(String(s.zuppler_restaurant_id));
    if (!rid) continue;
    const c = perRestaurant.get(rid) ?? { api: 0, pushed: 0 };
    c.api++;
    if (pushed.has(s.order_uuid)) c.pushed++;
    perRestaurant.set(rid, c);
  }

  const out: ZupplerApiHealth["pushSilent"] = [];
  const since28 = new Date(nowMs - 28 * 24 * 3600_000).toISOString();
  for (const [rid, c] of perRestaurant) {
    if (c.pushed > 0 || c.api < PUSH_SILENT_MIN_ORDERS) continue;
    const { count } = await admin.from("orders").select("id", { count: "exact", head: true }).eq("source", "zuppler").eq("restaurant_id", rid).gte("created_at", since28);
    if ((count ?? 0) >= PUSH_SILENT_VOLUME_28D) out.push({ restaurant_id: rid, restaurant_name: names.get(rid) ?? null, api_orders: c.api });
  }
  return out;
}

async function collectPushQueue(admin: any, now: Date): Promise<ZupplerApiHealth["pushQueue"]> {
  const [pend, oldest, failed] = await Promise.all([
    admin.from("zuppler_push_queue").select("id", { count: "exact", head: true }).eq("status", "pending"),
    admin.from("zuppler_push_queue").select("received_at").eq("status", "pending").order("received_at", { ascending: true }).limit(1),
    admin.from("zuppler_push_queue").select("id", { count: "exact", head: true }).eq("status", "failed").gte("processed_at", new Date(now.getTime() - 24 * 3600_000).toISOString()),
  ]);
  if (pend.error) return null;
  return { pending: pend.count ?? 0, oldestAt: oldest.data?.[0]?.received_at ?? null, failed24h: failed.count ?? 0 };
}
