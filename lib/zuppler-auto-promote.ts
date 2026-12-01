/**
 * ZA9: the bridge promotes itself, because nobody who works the queue can
 * reach the production DB (brief §ZA9, Nick 2026-12-01 13:58).
 *
 *   Pull  zuppler_poll_mode shadow -> live, once, after zuppler_shadow_hours
 *         of shadow since the first ok shadow run, when the shadow numbers
 *         (lib/zuppler-shadow.ts, the same path as the report script) show
 *         orders > 0 and 0 missed by API. No orders: keep waiting. Not clean:
 *         stay shadow, record poll_not_clean, re-check hourly over a sliding
 *         window of the same length.
 *   Push  zuppler_push_mode sync -> async, once, when the push worker has run
 *         >= 10 times in 30 min with no failure and the queue is empty. Back
 *         to sync (and never auto-promoted again) if the queue sticks > 3 min.
 *
 * Every change is one conditional row update (value = expected old value)
 * with updated_by = 'auto-za9', plus a zuppler_auto_events row that ZA4
 * turns into an issue. zuppler_auto_promote = 'off' disables all of it.
 * Nothing is demoted from live here; only the push rollback goes backwards.
 */
import { supabaseAdmin } from "./supabase-server";
import type { ShadowReport } from "./zuppler-poll";
import { collectShadowReport } from "./zuppler-shadow";
import { PUSH_QUEUE_STUCK_MINUTES } from "./zuppler-push";

export const AUTO_BY = "auto-za9";
export const NOT_CLEAN_RECHECK_MS = 3600_000;
export const PUSH_HEALTHY_WINDOW_MS = 30 * 60_000;
export const PUSH_HEALTHY_MIN_RUNS = 10;
export const NOT_CLEAN_MAX_UUIDS = 8;

export type AutoEventKind = "poll_live" | "poll_not_clean" | "push_async" | "push_rollback";

export interface AutoStore {
  getSetting(key: string): Promise<string | null>;
  /** Earliest ok zuppler_poll_runs row with mode = 'shadow' (ms), or null. */
  shadowStartMs(): Promise<number | null>;
  latestEventMs(kind: AutoEventKind): Promise<number | null>;
  shadowReport(sinceIso: string): Promise<ShadowReport>;
  /** Conditional flip: true only when this call changed from -> to. */
  setIf(key: string, from: string, to: string): Promise<boolean>;
  addEvent(kind: AutoEventKind, detail: string, data?: Record<string, unknown>): Promise<void>;
  workerRuns(sinceIso: string): Promise<{ ok: number; failed: number }>;
  pushQueue(): Promise<{ pending: number; oldestAt: string | null }>;
}

const autoOn = async (s: AutoStore) => (await s.getSetting("zuppler_auto_promote"))?.trim().toLowerCase() !== "off";
const fmtMin = (m: number | null) => (m === null ? "n/a" : `${m} min`);

export type PollOutcome =
  | { action: "none"; reason: "auto_off" | "not_shadow" | "already_promoted" | "no_shadow_run" | "window_open" | "recheck_later" | "no_orders" }
  | { action: "live"; report: ShadowReport; line: string }
  | { action: "not_clean"; report: ShadowReport }
  | { action: "lost_race" };

/** Run after each poll call. Reads only, unless it promotes or records a verdict. */
export async function autoPromotePoll(store: AutoStore, now: number = Date.now()): Promise<PollOutcome> {
  if (!(await autoOn(store))) return { action: "none", reason: "auto_off" };
  if ((await store.getSetting("zuppler_poll_mode"))?.trim().toLowerCase() !== "shadow") return { action: "none", reason: "not_shadow" };
  if ((await store.latestEventMs("poll_live")) !== null) return { action: "none", reason: "already_promoted" };
  const start = await store.shadowStartMs();
  if (start === null) return { action: "none", reason: "no_shadow_run" };
  const hoursRaw = Number(await store.getSetting("zuppler_shadow_hours"));
  const windowMs = (Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 2) * 3600_000;
  if (now - start < windowMs) return { action: "none", reason: "window_open" };

  const lastNotClean = await store.latestEventMs("poll_not_clean");
  if (lastNotClean !== null && now - lastNotClean < NOT_CLEAN_RECHECK_MS) return { action: "none", reason: "recheck_later" };
  // First verdict covers everything since shadow began; after a not-clean verdict, a sliding window of the same length.
  const since = lastNotClean === null ? start : Math.max(start, now - windowMs);
  const report = await store.shadowReport(new Date(since).toISOString());

  if (report.orders === 0) return { action: "none", reason: "no_orders" };
  if (report.missedByApi.length > 0) {
    const short = report.missedByApi.slice(0, NOT_CLEAN_MAX_UUIDS).map((u) => u.slice(0, 8));
    await store.addEvent(
      "poll_not_clean",
      `Zuppler API shadow not clean: ${report.missedByApi.length} of ${report.orders} orders missed by the API (${short.join(", ")}). Staying in shadow; re-checking hourly.`,
      { orders: report.orders, missed: report.missedByApi.length, uuids: short, since: new Date(since).toISOString() }
    );
    return { action: "not_clean", report };
  }
  if (!(await store.setIf("zuppler_poll_mode", "shadow", "live"))) return { action: "lost_race" };
  const line = `Zuppler API poller went live automatically: ${report.orders} orders, 0 missed, median earlier by ${fmtMin(report.medianEarlierBy)}.`;
  await store.addEvent("poll_live", line, { orders: report.orders, median_earlier_by_min: report.medianEarlierBy, since: new Date(since).toISOString() });
  return { action: "live", report, line };
}

export type PushOutcome =
  | { action: "none"; reason: "auto_off" | "not_sync" | "rolled_back_before" | "already_promoted" | "not_healthy" | "queue_not_empty" | "queue_ok" }
  | { action: "async" }
  | { action: "rollback" }
  | { action: "lost_race" };

/** Run at the end of each push-worker call. */
export async function autoPromotePush(store: AutoStore, now: number = Date.now()): Promise<PushOutcome> {
  if (!(await autoOn(store))) return { action: "none", reason: "auto_off" };
  const mode = (await store.getSetting("zuppler_push_mode"))?.trim().toLowerCase() === "async" ? "async" : "sync";
  const q = await store.pushQueue();

  if (mode === "async") {
    // ZA4's alarm condition: a delivery pending > 3 min. Sync is always safe.
    const stuck = q.oldestAt !== null && now - Date.parse(q.oldestAt) >= PUSH_QUEUE_STUCK_MINUTES * 60_000;
    if (!stuck) return { action: "none", reason: "queue_ok" };
    if (!(await store.setIf("zuppler_push_mode", "async", "sync"))) return { action: "lost_race" };
    await store.addEvent(
      "push_rollback",
      `Zuppler webhook switched back to sync automatically: ${q.pending} queued deliver${q.pending === 1 ? "y" : "ies"}, oldest waiting over ${PUSH_QUEUE_STUCK_MINUTES} min. The worker still drains the queue; auto-async stays off until someone sets it again.`,
      { pending: q.pending, oldest_at: q.oldestAt }
    );
    return { action: "rollback" };
  }

  if ((await store.latestEventMs("push_rollback")) !== null) return { action: "none", reason: "rolled_back_before" };
  if ((await store.latestEventMs("push_async")) !== null) return { action: "none", reason: "already_promoted" };
  const runs = await store.workerRuns(new Date(now - PUSH_HEALTHY_WINDOW_MS).toISOString());
  if (runs.failed > 0 || runs.ok < PUSH_HEALTHY_MIN_RUNS) return { action: "none", reason: "not_healthy" };
  if (q.pending > 0) return { action: "none", reason: "queue_not_empty" };
  if (!(await store.setIf("zuppler_push_mode", "sync", "async"))) return { action: "lost_race" };
  await store.addEvent("push_async", `Zuppler webhook switched to async automatically: push worker healthy (${runs.ok} ok runs in 30 min, none failed), queue empty.`, { ok_runs: runs.ok });
  return { action: "async" };
}

export function supabaseAutoStore(admin: any = supabaseAdmin()): AutoStore {
  return {
    async getSetting(key) {
      const { data, error } = await admin.from("bridge_settings").select("value").eq("key", key).maybeSingle();
      if (error) throw new Error(`bridge_settings ${key}: ${error.message}`);
      return data?.value ?? null;
    },
    async shadowStartMs() {
      const { data, error } = await admin.from("zuppler_poll_runs").select("started_at").eq("ok", true).eq("mode", "shadow").order("started_at", { ascending: true }).limit(1);
      if (error) throw new Error(error.message);
      return data?.[0]?.started_at ? Date.parse(data[0].started_at) : null;
    },
    async latestEventMs(kind) {
      const { data, error } = await admin.from("zuppler_auto_events").select("at").eq("kind", kind).order("at", { ascending: false }).limit(1);
      if (error) throw new Error(error.message);
      return data?.[0]?.at ? Date.parse(data[0].at) : null;
    },
    async shadowReport(sinceIso) {
      return (await collectShadowReport(admin, sinceIso)).report;
    },
    async setIf(key, from, to) {
      const { data, error } = await admin
        .from("bridge_settings")
        .update({ value: to, updated_at: new Date().toISOString(), updated_by: AUTO_BY })
        .eq("key", key)
        .eq("value", from)
        .select("key");
      if (error) throw new Error(error.message);
      return (data ?? []).length === 1;
    },
    async addEvent(kind, detail, data) {
      const { error } = await admin.from("zuppler_auto_events").insert({ kind, detail, data: data ?? null });
      if (error) console.error("zuppler auto-promote: event not recorded", kind, error.message);
      console.log(`zuppler auto-promote: ${kind}: ${detail}`);
    },
    async workerRuns(sinceIso) {
      const { data, error } = await admin.from("zuppler_worker_runs").select("ok").gte("ran_at", sinceIso).limit(1000);
      if (error) throw new Error(error.message);
      const rows = data ?? [];
      return { ok: rows.filter((r: any) => r.ok).length, failed: rows.filter((r: any) => !r.ok).length };
    },
    async pushQueue() {
      const [pend, oldest] = await Promise.all([
        admin.from("zuppler_push_queue").select("id", { count: "exact", head: true }).eq("status", "pending"),
        admin.from("zuppler_push_queue").select("received_at").eq("status", "pending").order("received_at", { ascending: true }).limit(1),
      ]);
      if (pend.error) throw new Error(pend.error.message);
      return { pending: pend.count ?? 0, oldestAt: oldest.data?.[0]?.received_at ?? null };
    },
  };
}

export async function recordWorkerRun(ok: boolean, admin: any = supabaseAdmin()): Promise<void> {
  const { error } = await admin.from("zuppler_worker_runs").insert({ ok });
  if (error) console.error("zuppler_worker_runs not recorded", error.message);
}

/** Never let auto-promote break the cron it rides on. */
export async function safely<T>(label: string, fn: () => Promise<T>): Promise<T | { action: "error"; error: string }> {
  try {
    return await fn();
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(`zuppler auto-promote (${label}) failed:`, error);
    return { action: "error", error };
  }
}

/** Latest event per kind in the last 24 h, for ZA4 issues and the scoreboard. */
export async function recentAutoEvents(admin: any = supabaseAdmin(), now = Date.now()): Promise<{ kind: AutoEventKind; at: string; detail: string }[]> {
  const { data, error } = await admin.from("zuppler_auto_events").select("kind, at, detail").gte("at", new Date(now - 24 * 3600_000).toISOString()).order("at", { ascending: false }).limit(200);
  if (error) return [];
  const seen = new Set<string>();
  return (data ?? []).filter((e: any) => (seen.has(e.kind) ? false : (seen.add(e.kind), true)));
}
