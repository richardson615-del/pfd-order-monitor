/**
 * Zuppler order poller (ZA2): the primary path. Webhook and email stay as
 * backups (ZA3); all three end in ingestZupplerOrderByUuid, and dedupe on
 * (source, external_id) makes the second arrival a no-op.
 *
 * Brief docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA2, with one
 * correction from ZA0 (docs/reports/2026-12-zuppler-api-probe.md): search
 * filters on `order_at`, which is the DUE time (60-200 min after placing on
 * delivery orders, days for scheduled ones), not the placed time. So the live
 * window starts at the last success minus 10 min (an order placed after that
 * is due after it) and runs 48 h FORWARD; the 15-minute reconcile covers the
 * last 24 h plus the next 7 days.
 *
 * Modes (bridge_settings.zuppler_poll_mode, default shadow):
 *   off     do nothing
 *   shadow  search, compare, record "would ingest at" - write NOTHING to orders
 *   live    ingest new, cancelled and changed orders
 *
 * Fail closed: a search that throws records a failed run and processes no
 * hit from it. One order's ingest error is counted, not fatal to the run.
 */
import type { FirstSeenVia } from "./canonical";
import type { DetectedVia } from "./order-revisions";
import type { ZupplerIngestResult } from "./zuppler-ingest";
import type { ZupplerOrderSource } from "./zuppler-api";
import type { QuietDecision } from "./zuppler-quiet";
import { cooldownAfter429, searchBlocked, searchRamping, type SearchCooldown } from "./zuppler-cooldown";
import { DEFAULT_LATE_ORDER_MINUTES, type LateGuard } from "./late-order";
import { ZupplerAuthError, ZupplerHttpError, ZupplerShapeError, redact, type ZupplerSearchHit } from "./zuppler-api";

export type PollMode = "off" | "shadow" | "live";
export type SweepKind = "live" | "reconcile";

export const LIVE_OVERLAP_MS = 10 * 60_000;
export const LIVE_MAX_LOOKBACK_MS = 24 * 3600_000;
export const LIVE_AHEAD_MS = 48 * 3600_000;
export const RECONCILE_EVERY_MS = 15 * 60_000;
/**
 * ZP2: a failed reconcile is retried after this long, not on the very next
 * run. A failed reconcile used to stay "due", so every minute added a full
 * multi-page search on top of the live sweeps while Zuppler was answering 429.
 */
export const RECONCILE_RETRY_MS = 5 * 60_000;

/** ZP2: a sweep that failed because Zuppler rate-limited the search. */
export const isRateLimited = (s: { ok: boolean; error: string | null }) => !s.ok && (s.error ?? "").startsWith("http 429");
export const RECONCILE_BACK_MS = 24 * 3600_000;
export const RECONCILE_AHEAD_MS = 7 * 24 * 3600_000;
export const SWEEPS_PER_RUN = 3;
export const SWEEP_GAP_MS = 20_000;
/** Don't start another sweep past this point of the 60 s function. */
export const RUN_BUDGET_MS = 40_000;
export const LEASE_MS = 75_000;
/**
 * ZA5: the reconcile re-reads known open orders, because a search hit has no
 * updated_at and an edit that keeps the total (address, time, notes, items
 * swapped at the same price) is otherwise invisible. Bounded per reconcile;
 * each order at most once per reconcile interval; only orders due from 2 h
 * ago onwards (an edit to a finished order changes nothing in the kitchen).
 */
export const REREAD_MAX_PER_RECONCILE = 25;
export const REREAD_FROM_MS = 2 * 3600_000;

/**
 * ZS1: the hot re-read. A Zuppler order the kitchen is working on right now
 * (we have it, not cancelled, not completed, no driver has picked it up, due
 * within the next 3 h or overdue by under 1 h) is re-read from Zuppler so an
 * edit lands within 2 minutes instead of the reconcile's 15. Read from the
 * DATABASE, not from search hits: the live search window starts ~10 min
 * back, so an order overdue by more than that is never in it.
 *
 * Every HOT_EVERY_MS (100 s) at most per order. Sweeps run ~20 s apart, so
 * the worst case between an edit and its re-read is 100 + 20 = 120 s.
 *
 * Cap: LOADS_PER_RUN_CAP LoadOrder calls per cron run (one run per minute,
 * one poller at a time under the lease) = 60 a minute. New orders,
 * cancellations and total changes are never deferred by the cap - they count
 * toward it, and the re-reads (ZA5's and the hot ones) get what's left.
 * Capped re-reads are logged and counted; the soonest-due go first.
 */
export const HOT_EVERY_MS = 100_000;
export const HOT_AHEAD_MS = 3 * 3600_000;
export const HOT_OVERDUE_MS = 3600_000;
export const HOT_CANDIDATES_MAX = 200;
export const LOADS_PER_RUN_CAP = 60;
/** No hot re-read starts past this point of the 60 s function. */
export const HOT_DEADLINE_MS = 48_000;

/**
 * ZE1: the late re-read. Staff also edit an order hours or days after it was
 * delivered, and the restaurant is paid from the order as it stands when its
 * week closes. The hot re-read stops 1 h after the due time and the
 * reconcile's re-read 2 h after it; past that only the "Order Updated" email
 * was left. So once per reconcile (15 min) the orders due from LATE_BACK_MS
 * ago up to the hot window are re-read, longest-unread first: every 2 h on
 * the first day, then once a day until the week has closed.
 *
 * It runs last and takes what is left of the run's LoadOrder cap.
 */
export const LATE_BACK_MS = 9 * 24 * 3600_000;
export const LATE_FIRST_DAY_MS = 24 * 3600_000;
export const LATE_FIRST_DAY_EVERY_MS = 2 * 3600_000;
export const LATE_EVERY_MS = 24 * 3600_000;
export const LATE_MAX_PER_PASS = 40;
export const LATE_STOP_AFTER_ERRORS = 3;
/**
 * ZE1: while Zuppler rate-limits the SEARCH (no search has
 * worked since Dec 9 2026), orders we already hold are still re-read by uuid, which needs no
 * search. Gently: this many a run in all, stopping at the first failed read,
 * because the webhook loads new orders from the same host.
 */
export const LIMITED_LOADS_PER_RUN = 10;
/** The late pass normally follows a good reconcile; with no search it runs on every 5th minute. */
export const LIMITED_LATE_EVERY_MIN = 5;
/**
 * Only orders placed from Tue Dec 8 2026 (Chicago) on. The CRM pays a revision
 * on a closed week by itself, so re-reading older weeks would move money that
 * Nick approves by hand (#b295085a was already paid that way).
 */
export const LATE_PLACED_FROM_MS = Date.parse("2026-12-08T06:00:00Z");

/**
 * "Paid - the restaurant should make this." ZA0 saw only `confirmed` (130 of
 * 130); Zuppler's own list also shows ACCEPTED. Anything else is NOT ingested:
 * known-unpaid states are skipped, unknown ones are skipped and counted so the
 * shadow report names them (U3 is still open).
 */
export const PAID_STATES: ReadonlySet<string> = new Set(["confirmed", "accepted"]);
export const UNPAID_STATES: ReadonlySet<string> = new Set(["pending", "placed", "new", "failed", "payment_failed", "unpaid", "draft", "abandoned", "missed", "rejected"]);
export const isCancelState = (s: string) => /cancel/.test(s);

export function parseMode(v: unknown): PollMode {
  return v === "off" || v === "live" || v === "shadow" ? v : "shadow";
}

export function liveWindow(now: number, highWater: number | null): { from: Date; to: Date } {
  const floor = now - LIVE_MAX_LOOKBACK_MS;
  const from = highWater == null ? floor : Math.max(floor, Math.min(highWater, now) - LIVE_OVERLAP_MS);
  return { from: new Date(from), to: new Date(now + LIVE_AHEAD_MS) };
}

export function reconcileDue(now: number, lastReconcileAt: number | null): boolean {
  return lastReconcileAt == null || now - lastReconcileAt >= RECONCILE_EVERY_MS;
}

export function reconcileWindow(now: number): { from: Date; to: Date } {
  return { from: new Date(now - RECONCILE_BACK_MS), to: new Date(now + RECONCILE_AHEAD_MS) };
}

export type HitAction =
  | "ingest"
  | "update"
  | "cancel"
  | "skip_known"
  | "skip_unpaid"
  | "skip_unknown_state"
  | "skip_cancelled_unknown"
  | "unmatched"
  | "reread";

export interface ExistingOrder {
  id: string;
  cancelled: boolean;
}

/** ZS1: an open Zuppler order as the hot re-read sees it (from the orders table; no customer columns). */
export interface HotOrder {
  uuid: string;
  dueAt: string | null;
  rereadAt: string | null;
  status: string | null;
  driverStatus: string | null;
  cancelled: boolean;
}

/** ZS1: is this order hot and due for a re-read? Pure. */
export function hotDue(o: HotOrder, now: number): boolean {
  if (o.cancelled || o.status === "completed" || o.status === "cancelled") return false;
  if (o.driverStatus === "picked_up") return false;
  const due = o.dueAt ? Date.parse(o.dueAt) : NaN;
  if (!Number.isFinite(due) || due < now - HOT_OVERDUE_MS || due > now + HOT_AHEAD_MS) return false;
  const last = o.rereadAt ? Date.parse(o.rereadAt) : NaN;
  return !Number.isFinite(last) || now - last >= HOT_EVERY_MS;
}

/** ZE1: an order past the hot window (no customer columns). */
export interface LateOrder {
  uuid: string;
  dueAt: string;
  rereadAt: string | null;
}

/** ZE1: is this order due a late re-read? Pure. */
export function lateDue(o: LateOrder, now: number): boolean {
  const age = now - Date.parse(o.dueAt);
  if (!(age > HOT_OVERDUE_MS && age <= LATE_BACK_MS)) return false;
  const last = o.rereadAt ? Date.parse(o.rereadAt) : NaN;
  return !Number.isFinite(last) || now - last >= (age <= LATE_FIRST_DAY_MS ? LATE_FIRST_DAY_EVERY_MS : LATE_EVERY_MS);
}

/** ZS1: LoadOrder calls made in this cron run, against the per-minute cap. */
export interface LoadBudget {
  cap: number;
  loads: number;
  /** Re-reads that were due but not made because the cap was reached. */
  capped: number;
}
export const newBudget = (cap = LOADS_PER_RUN_CAP): LoadBudget => ({ cap, loads: 0, capped: 0 });
export const budgetLeft = (b: LoadBudget) => Math.max(0, b.cap - b.loads);

export interface SeenRow {
  order_uuid: string;
  zuppler_restaurant_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
  first_state: string | null;
  last_state: string | null;
  last_total: number | null;
  last_workflow_node: string | null;
  order_at: string | null;
  zuppler_created_at: string | null;
  would_ingest_at: string | null;
  last_action: string | null;
  last_action_at: string | null;
  mode_first_seen: string | null;
}

/**
 * ZA5: should the reconcile re-read this known order? Pure. Only a paid,
 * not-cancelled order we already have, due from 2 h ago on, not re-read (or
 * otherwise acted on) within the last reconcile interval.
 */
export function rereadDue(
  hit: Pick<ZupplerSearchHit, "state" | "orderAt">,
  existing: ExistingOrder | null,
  prev: Pick<SeenRow, "last_action_at"> | null,
  now: number
): boolean {
  if (!existing || existing.cancelled || !PAID_STATES.has(hit.state)) return false;
  if (Date.parse(hit.orderAt) < now - REREAD_FROM_MS) return false;
  const last = prev?.last_action_at ? Date.parse(prev.last_action_at) : NaN;
  return !Number.isFinite(last) || now - last >= RECONCILE_EVERY_MS;
}

/** What the poller should do with one hit. Pure. */
export function classifyHit(
  hit: Pick<ZupplerSearchHit, "state" | "total">,
  ctx: { mapped: boolean; existing: ExistingOrder | null; prevSeen: Pick<SeenRow, "last_total"> | null }
): HitAction {
  if (!ctx.mapped) return "unmatched";
  if (isCancelState(hit.state)) {
    if (!ctx.existing) return "skip_cancelled_unknown";
    return ctx.existing.cancelled ? "skip_known" : "cancel";
  }
  if (PAID_STATES.has(hit.state)) {
    if (!ctx.existing) return "ingest";
    if (ctx.existing.cancelled) return "skip_known"; // never resurrect a cancelled order from a search row
    const prev = ctx.prevSeen?.last_total;
    if (prev != null && hit.total != null && Number(prev) !== hit.total) return "update";
    return "skip_known";
  }
  return UNPAID_STATES.has(hit.state) ? "skip_unpaid" : "skip_unknown_state";
}

export interface PollRunRecord {
  kind: SweepKind;
  mode: PollMode;
  started_at: string;
  finished_at: string;
  window_from: string;
  window_to: string;
  restaurants: number;
  hits: number;
  ingested: number;
  cancelled: number;
  updated: number;
  skipped: number;
  errors: number;
  ok: boolean;
  error: string | null;
  duration_ms: number;
}

export interface PollStore {
  getMode(): Promise<PollMode>;
  tryLease(owner: string, nowMs: number, untilMs: number): Promise<boolean>;
  releaseLease(owner: string): Promise<void>;
  /** ZP3: `cooldown` is absent when it can't be read (before migration 083): the poller then searches as it did before. */
  getState(): Promise<{ liveHighWater: number | null; lastReconcileAt: number | null; cooldown?: SearchCooldown | null }>;
  setCooldown?(c: SearchCooldown): Promise<void>;
  /** ZP3: minutes after placing past which a newly found order waits for a person. Absent = the default. */
  lateOrderMinutes?(): Promise<number>;
  setHighWater(ms: number): Promise<void>;
  setReconciled(ms: number): Promise<void>;
  /** Every Zuppler restaurant id a bridge restaurant owns (restaurant_zuppler_ids + legacy column). */
  mappedZupplerIds(): Promise<number[]>;
  existingOrders(uuids: string[]): Promise<Map<string, ExistingOrder>>;
  getSeen(uuids: string[]): Promise<Map<string, SeenRow>>;
  upsertSeen(rows: SeenRow[]): Promise<void>;
  recordRun(run: PollRunRecord): Promise<void>;
  /** ZS1: open Zuppler orders due from 1 h ago to 3 h ahead, soonest first. Optional: no hot re-read without it. */
  hotOrders?(nowMs: number): Promise<HotOrder[]>;
  /** ZE1: Zuppler orders past the hot window, not cancelled. Optional: no late re-read without it. */
  lateOrders?(nowMs: number): Promise<LateOrder[]>;
  /** ZS1: record (zuppler_hot_reads) that these orders were just loaded from Zuppler. */
  markReread?(uuids: string[], atMs: number): Promise<void>;
}

export type IngestFn = (uuid: string, opts: { firstSeenVia: FirstSeenVia; detectedVia?: DetectedVia; lateGuard?: LateGuard }) => Promise<ZupplerIngestResult>;

export interface PollDeps {
  store: PollStore;
  source: ZupplerOrderSource;
  ingest: IngestFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  owner?: string;
  /** ZQ1: this run's quiet-hours decision (lib/zuppler-quiet.ts). Absent = always full. */
  quiet?: (nowMs: number) => Promise<QuietDecision>;
}

export interface SweepSummary {
  kind: SweepKind;
  ok: boolean;
  error: string | null;
  hits: number;
  actions: Partial<Record<HitAction, number>>;
  unknownStates: string[];
  ingestResults: Partial<Record<string, number>>;
  /** ZP3: what a 429 asked us to wait, when it said. */
  retryAfterMs?: number | null;
  /** ZP3: orders stored but kept from the kitchen for a person (lib/late-order.ts). */
  heldForReview?: number;
}

export interface HotSummary {
  /** Hot orders due a re-read across the run's passes (an order counts once per pass). */
  due: number;
  read: number;
  capped: number;
  results: Partial<Record<string, number>>;
}

export interface PollSummary {
  mode: PollMode;
  skipped?: "off" | "not_configured" | "running" | "quiet";
  /** ZQ1: full, slow_run (one sweep, no hot pass) or slow_skip (no Zuppler call). */
  quiet?: QuietDecision;
  sweeps: SweepSummary[];
  /** ZS1: the hot re-read (live mode only). */
  hot?: HotSummary;
  /** ZE1: the late re-read, on the runs that made one. */
  late?: HotSummary;
  /** ZS1: LoadOrder calls this run made, against the cap. */
  loads?: { made: number; cap: number; capped: number };
  /** ZP3: the search cooldown as this run left it. Absent before migration 083. */
  search?: { state: "ok" | "cooling_down" | "ramping"; blockedUntil: string | null; streak: number };
}

/** A short, redacted reason for zuppler_poll_runs.error. ZA4 keys alarms off the prefix. */
export function failureReason(err: unknown): string {
  if (err instanceof ZupplerAuthError) return `auth: ${redact(err.message)}`;
  if (err instanceof ZupplerShapeError) return `shape: ${redact(err.message)}`;
  if (err instanceof ZupplerHttpError) return `http ${err.status ?? "network"}: ${redact(err.message)}`;
  return `error: ${redact((err as any)?.message ?? String(err))}`;
}

async function sweep(deps: PollDeps, mode: PollMode, kind: SweepKind, window: { from: Date; to: Date }, mapped: number[], budget: LoadBudget = newBudget(), loaded: string[] = [], lateMinutes = DEFAULT_LATE_ORDER_MINUTES): Promise<SweepSummary> {
  const now = deps.now ?? Date.now;
  const started = now();
  const summary: SweepSummary = { kind, ok: false, error: null, hits: 0, actions: {}, unknownStates: [], ingestResults: {} };
  const run: PollRunRecord = {
    kind,
    mode,
    started_at: new Date(started).toISOString(),
    finished_at: "",
    window_from: window.from.toISOString(),
    window_to: window.to.toISOString(),
    restaurants: mapped.length,
    hits: 0,
    ingested: 0,
    cancelled: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
    ok: false,
    error: null,
    duration_ms: 0,
  };
  const finish = async () => {
    run.finished_at = new Date(now()).toISOString();
    run.duration_ms = now() - started;
    await deps.store.recordRun(run);
  };

  let hits: ZupplerSearchHit[] = [];
  if (mapped.length) {
    try {
      hits = (await deps.source.search({ restaurantIds: mapped, from: window.from, to: window.to })).hits;
    } catch (err) {
      run.error = summary.error = failureReason(err);
      if (err instanceof ZupplerHttpError) summary.retryAfterMs = err.retryAfterMs;
      // ZP: failed sweeps used to reach only zuppler_poll_runs; log the redacted reason so they show in Vercel logs.
      console.error("zuppler poll: sweep failed", JSON.stringify({ kind, error: run.error }));
      await finish();
      return summary;
    }
  }

  const mappedSet = new Set(mapped);
  const uuids = hits.map((h) => h.uuid);
  const [existing, seen] = await Promise.all([deps.store.existingOrders(uuids), deps.store.getSeen(uuids)]);
  const nowIso = new Date(now()).toISOString();
  const rows: SeenRow[] = [];
  const unknown = new Set<string>();
  // ZA5: soonest-due first, so the cap never starves the orders the kitchen is about to make.
  if (kind === "reconcile") hits = [...hits].sort((a, b) => Date.parse(a.orderAt) - Date.parse(b.orderAt));
  let rereads = 0;

  for (const h of hits) {
    const prev = seen.get(h.uuid) ?? null;
    let action = classifyHit(h, { mapped: mappedSet.has(h.restaurantId), existing: existing.get(h.uuid) ?? null, prevSeen: prev });
    if (
      kind === "reconcile" &&
      action === "skip_known" &&
      rereads < REREAD_MAX_PER_RECONCILE &&
      rereadDue(h, existing.get(h.uuid) ?? null, prev, now())
    ) {
      // ZS1: a re-read waits for the next reconcile once this run's LoadOrder budget is spent.
      if (mode === "live" && budgetLeft(budget) === 0) budget.capped++;
      else {
        action = "reread";
        rereads++;
      }
    }
    summary.actions[action] = (summary.actions[action] ?? 0) + 1;
    if (action === "unmatched") continue; // recorded as a count only (200, metric, no alert)
    if (action === "skip_unknown_state") unknown.add(h.state);

    let lastAction = prev?.last_action ?? null;
    let lastActionAt = prev?.last_action_at ?? null;
    let wouldIngestAt = prev?.would_ingest_at ?? null;
    let failed = false;
    const acts = action === "ingest" || action === "update" || action === "cancel" || action === "reread";
    if (acts && mode === "shadow") {
      if (action === "ingest") wouldIngestAt ??= nowIso;
      run.skipped++;
    } else if (acts && mode === "live") {
      const r = await deps.ingest(h.uuid, {
        firstSeenVia: "api",
        detectedVia: kind === "reconcile" ? "reconcile" : "poll",
        // ZP3: an order found long after it was placed is stored but not sent. Last seen unpaid = not the kitchen's until then.
        ...(action === "ingest"
          ? { lateGuard: { maxAgeMinutes: lateMinutes, notReadyAt: prev?.last_state && !PAID_STATES.has(prev.last_state) && !isCancelState(prev.last_state) ? prev.last_seen_at : null } }
          : {}),
      });
      if (r.heldForReview) summary.heldForReview = (summary.heldForReview ?? 0) + 1;
      budget.loads++;
      loaded.push(h.uuid);
      summary.ingestResults[r.status] = (summary.ingestResults[r.status] ?? 0) + 1;
      lastAction = `${action}:${r.status}`;
      lastActionAt = nowIso;
      failed = r.status === "error";
      if (failed) run.errors++;
      else if (r.status === "created") run.ingested++;
      else if (r.status === "cancelled") run.cancelled++;
      else if (r.status === "updated") run.updated++;
      else run.skipped++;
      if (action === "ingest") wouldIngestAt ??= nowIso;
    } else {
      run.skipped++;
    }

    rows.push({
      order_uuid: h.uuid,
      zuppler_restaurant_id: String(h.restaurantId),
      first_seen_at: prev?.first_seen_at ?? nowIso,
      last_seen_at: nowIso,
      first_state: prev?.first_state ?? h.state,
      last_state: h.state,
      // ZE1: a failed load keeps the old total, so the next sweep still sees the change and tries again.
      last_total: failed ? prev?.last_total ?? null : h.total,
      last_workflow_node: h.workflowNodeId,
      order_at: h.orderAt,
      zuppler_created_at: h.createdAt,
      would_ingest_at: wouldIngestAt,
      last_action: lastAction,
      last_action_at: lastActionAt,
      mode_first_seen: prev?.mode_first_seen ?? mode,
    });
  }

  if (rows.length) await deps.store.upsertSeen(rows);
  run.hits = summary.hits = hits.length;
  run.ok = summary.ok = true;
  summary.unknownStates = [...unknown];
  await finish();
  return summary;
}

/**
 * ZS1: one hot pass - re-read the open orders whose last read is over
 * HOT_EVERY_MS old, soonest due first, within what's left of the budget and
 * before the deadline. Live mode only (the caller checks).
 */
export async function hotPass(deps: PollDeps, budget: LoadBudget, summary: HotSummary, deadline: number, stopOnError = false): Promise<void> {
  if (!deps.store.hotOrders) return;
  const now = deps.now ?? Date.now;
  const t = now();
  const due = (await deps.store.hotOrders(t))
    .filter((o) => hotDue(o, t))
    .sort((a, b) => Date.parse(a.dueAt ?? "") - Date.parse(b.dueAt ?? ""));
  summary.due += due.length;
  const take = due.slice(0, budgetLeft(budget));
  if (take.length < due.length) {
    budget.capped += due.length - take.length;
    summary.capped += due.length - take.length;
    console.log("zuppler poll: hot re-read capped", JSON.stringify({ due: due.length, reading: take.length, cap: budget.cap, loads: budget.loads }));
  }
  const done: string[] = [];
  for (const o of take) {
    if (now() > deadline) {
      summary.capped += take.length - done.length;
      console.log("zuppler poll: hot re-read stopped at the run deadline", JSON.stringify({ left: take.length - done.length }));
      break;
    }
    const r = await deps.ingest(o.uuid, { firstSeenVia: "api", detectedVia: "poll" });
    budget.loads++;
    done.push(o.uuid);
    summary.read++;
    summary.results[r.status] = (summary.results[r.status] ?? 0) + 1;
    if (stopOnError && r.status === "error") break;
  }
  // Stamped even when the read failed, so one broken order is retried on the
  // same 100 s rhythm rather than on every sweep.
  if (done.length && deps.store.markReread) await deps.store.markReread(done, now());
}

/** ZE1: one late pass, longest-unread first, within what's left of the cap and before the deadline. Live mode only. */
export async function latePass(deps: PollDeps, budget: LoadBudget, summary: HotSummary, deadline: number, stopAfter = LATE_STOP_AFTER_ERRORS): Promise<void> {
  if (!deps.store.lateOrders) return;
  const now = deps.now ?? Date.now;
  const t = now();
  const at = (o: LateOrder) => (o.rereadAt ? Date.parse(o.rereadAt) : 0);
  const due = (await deps.store.lateOrders(t)).filter((o) => lateDue(o, t)).sort((a, b) => at(a) - at(b));
  summary.due += due.length;
  const done: string[] = [];
  let failures = 0;
  for (const o of due.slice(0, Math.min(LATE_MAX_PER_PASS, budgetLeft(budget)))) {
    if (now() > deadline) break;
    const r = await deps.ingest(o.uuid, { firstSeenVia: "api", detectedVia: "reconcile" });
    budget.loads++;
    done.push(o.uuid);
    summary.read++;
    summary.results[r.status] = (summary.results[r.status] ?? 0) + 1;
    // Zuppler is down: leave the rest unread and unstamped for the next pass.
    failures = r.status === "error" ? failures + 1 : 0;
    if (failures >= stopAfter) break;
  }
  summary.capped += due.length - done.length;
  if (done.length < due.length) console.log("zuppler poll: late re-read capped", JSON.stringify({ due: due.length, read: done.length }));
  if (done.length && deps.store.markReread) await deps.store.markReread(done, now());
}

/**
 * One cron invocation: up to 3 sweeps ~20 s apart under one lease.
 *
 * ZQ1 quiet hours: slow_skip returns before the lease with no Zuppler call;
 * slow_run does one sweep (live window from the last success minus the
 * overlap, so nothing placed during a skip is lost; reconcile on its usual
 * 15-min rule) and no hot pass - there are no hot orders by definition.
 *
 * ZP3: while the search is cooling down after a 429 there are no sweeps, only
 * ZE1's limited re-reads; then one sweep per run until an hour after it works.
 */
export async function runPoll(deps: PollDeps, opts: { maxSweeps?: number; budgetMs?: number; gapMs?: number; loadCap?: number; hotDeadlineMs?: number } = {}): Promise<PollSummary> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const owner = deps.owner ?? `poll-${Math.random().toString(36).slice(2, 10)}`;
  const maxSweeps = opts.maxSweeps ?? SWEEPS_PER_RUN;
  const budget = opts.budgetMs ?? RUN_BUDGET_MS;
  const gap = opts.gapMs ?? SWEEP_GAP_MS;

  const mode = await deps.store.getMode();
  if (mode === "off") return { mode, skipped: "off", sweeps: [] };
  if (!deps.source.configured()) return { mode, skipped: "not_configured", sweeps: [] };

  let quiet: QuietDecision = "full";
  if (deps.quiet) {
    try {
      quiet = await deps.quiet(now());
    } catch (err) {
      console.error("zuppler poll: quiet decision failed, running full -", failureReason(err));
    }
  }
  if (quiet === "slow_skip") {
    console.log("zuppler poll: quiet - skipped");
    return { mode, skipped: "quiet", quiet, sweeps: [] };
  }
  const slow = quiet === "slow_run";

  const t0 = now();
  if (!(await deps.store.tryLease(owner, t0, t0 + LEASE_MS))) {
    console.log("zuppler poll: skipped: running");
    return { mode, skipped: "running", sweeps: [] };
  }

  const sweeps: SweepSummary[] = [];
  const loads = newBudget(opts.loadCap ?? LOADS_PER_RUN_CAP);
  const hot: HotSummary = { due: 0, read: 0, capped: 0, results: {} };
  let lateWanted = false;
  let limited = false;
  let lateRan = false;
  const late: HotSummary = { due: 0, read: 0, capped: 0, results: {} };
  const deadline = t0 + (opts.hotDeadlineMs ?? HOT_DEADLINE_MS);
  let cooldown: SearchCooldown | null = null;
  const saveCooldown = async (next: SearchCooldown) => {
    cooldown = next;
    try {
      await deps.store.setCooldown?.(next);
    } catch (err) {
      console.error("zuppler poll: cooldown not saved -", failureReason(err));
    }
  };
  try {
    // ZP3: a 429 on an earlier run may still be keeping the search off (lib/zuppler-cooldown.ts).
    cooldown = (await deps.store.getState()).cooldown ?? null;
    const blocked = searchBlocked(cooldown, t0);
    if (blocked) {
      limited = true;
      console.log(`zuppler poll: search cooling down until ${new Date(cooldown!.blockedUntil!).toISOString()} (${cooldown!.streak} rate-limited run(s) in a row)`);
    }
    const mapped = blocked ? [] : await deps.store.mappedZupplerIds();
    const lateMinutes = blocked ? DEFAULT_LATE_ORDER_MINUTES : (await deps.store.lateOrderMinutes?.()) ?? DEFAULT_LATE_ORDER_MINUTES;
    const sweepsAllowed = blocked ? 0 : slow || searchRamping(cooldown, t0) ? 1 : maxSweeps;
    let reconciled = false;
    for (let i = 0; i < sweepsAllowed; i++) {
      if (i > 0) {
        if (now() - t0 + gap > budget) break;
        await sleep(gap);
      }
      const state = await deps.store.getState();
      const startedLive = now();
      const loaded: string[] = [];
      const live = await sweep(deps, mode, "live", liveWindow(startedLive, state.liveHighWater), mapped, loads, loaded, lateMinutes);
      sweeps.push(live);
      if (live.ok) await deps.store.setHighWater(startedLive);
      // ZP2: rate-limited - no reconcile, no more sweeps this run. The next
      // run's live window still starts from the last success, so nothing is lost.
      if (isRateLimited(live)) {
        lateWanted = false;
        limited = true;
        break;
      }

      if (!reconciled && reconcileDue(now(), state.lastReconcileAt)) {
        reconciled = true;
        const startedRec = now();
        const rec = await sweep(deps, mode, "reconcile", reconcileWindow(startedRec), mapped, loads, loaded, lateMinutes);
        sweeps.push(rec);
        // ZP2: on failure, due again in RECONCILE_RETRY_MS instead of every run.
        lateWanted = rec.ok;
        if (rec.ok) await deps.store.setReconciled(startedRec);
        else await deps.store.setReconciled(startedRec - RECONCILE_EVERY_MS + RECONCILE_RETRY_MS);
        if (isRateLimited(rec)) {
          limited = true;
          break;
        }
      }

      // ZS1: orders the sweeps just loaded count as read; then the hot pass (not on a ZQ1 slow run).
      if (mode === "live") {
        if (loaded.length && deps.store.markReread) await deps.store.markReread(loaded, now());
      }
      if (mode === "live" && !slow) {
        try {
          await hotPass(deps, loads, hot, deadline);
        } catch (err) {
          console.error("zuppler poll: hot re-read failed -", failureReason(err));
        }
      }
    }
    // ZP3: saved before the re-reads, so a run that is cut short still leaves the next one waiting.
    // A run with any 429 in it isn't a recovery, even if its first search worked.
    if (cooldown) {
      const hit = sweeps.find(isRateLimited);
      if (hit) {
        await saveCooldown(cooldownAfter429(cooldown, hit.retryAfterMs, now(), deps.random));
        console.warn("zuppler poll: search blocked", JSON.stringify({ until: new Date(cooldown.blockedUntil!).toISOString(), streak: cooldown.streak, retry_after_s: hit.retryAfterMs == null ? null : Math.round(hit.retryAfterMs / 1000) }));
      } else if ((cooldown.streak > 0 || cooldown.blockedUntil != null) && sweeps.some((s) => s.kind === "live" && s.ok)) {
        await saveCooldown({ blockedUntil: null, streak: 0, recoveredAt: now() });
        console.log("zuppler poll: search recovered; one sweep per run for the next hour");
      }
    }
    // ZE1: no search, so re-read what we hold (LIMITED_LOADS_PER_RUN). The kitchen's orders first.
    if (mode === "live" && !slow && limited) {
      loads.cap = Math.min(loads.cap, loads.loads + LIMITED_LOADS_PER_RUN);
      try {
        await hotPass(deps, loads, hot, deadline, true);
        if (!hot.results.error && Math.floor(t0 / 60_000) % LIMITED_LATE_EVERY_MIN === 0) {
          lateRan = true;
          await latePass(deps, loads, late, deadline, 1);
        }
      } catch (err) {
        console.error("zuppler poll: re-read without search failed -", failureReason(err));
      }
    }
    // ZE1: after the last sweep, so it only ever uses what the kitchen's orders left.
    if (mode === "live" && !slow && lateWanted && !limited) {
      lateRan = true;
      try {
        await latePass(deps, loads, late, deadline);
      } catch (err) {
        console.error("zuppler poll: late re-read failed -", failureReason(err));
      }
    }
  } finally {
    await deps.store.releaseLease(owner).catch(() => undefined);
  }
  if (slow) console.log(`zuppler poll: quiet - ${sweeps.filter((s) => s.kind === "live").length} sweep, ${sweeps.reduce((n, s) => n + s.hits, 0)} hits`);
  return {
    mode,
    quiet,
    sweeps,
    ...(cooldown ? { search: { state: searchBlocked(cooldown, now()) ? "cooling_down" : searchRamping(cooldown, now()) ? "ramping" : "ok", blockedUntil: cooldown.blockedUntil == null ? null : new Date(cooldown.blockedUntil).toISOString(), streak: cooldown.streak } } : {}),
    ...(mode === "live" ? { hot, ...(lateRan ? { late } : {}), loads: { made: loads.loads, cap: loads.cap, capped: loads.capped } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Shadow comparison (the 48 h acceptance numbers)
// ---------------------------------------------------------------------------

export interface ShadowOrder {
  external_id: string;
  created_at: string;
  first_seen_via: string | null;
}

export interface ShadowReport {
  orders: number;
  /** Orders that reached us (webhook / email / sweep) but the API never showed before they did. */
  missedByApi: string[];
  /** Orders the API saw, with minutes the API was earlier (positive) or later (negative) than the row. */
  earlierByMinutes: number[];
  medianEarlierBy: number | null;
}

/**
 * Compares rows the webhook/email made with what the poller saw. An order is
 * "missed by the API" when no sighting exists at all. Pure.
 */
export function shadowComparison(orders: readonly ShadowOrder[], seen: ReadonlyMap<string, Pick<SeenRow, "first_seen_at" | "would_ingest_at">>): ShadowReport {
  const missed: string[] = [];
  const earlier: number[] = [];
  for (const o of orders) {
    const s = seen.get(o.external_id);
    if (!s) {
      missed.push(o.external_id);
      continue;
    }
    const apiAt = Date.parse(s.would_ingest_at ?? s.first_seen_at);
    const rowAt = Date.parse(o.created_at);
    if (Number.isFinite(apiAt) && Number.isFinite(rowAt)) earlier.push(Math.round((rowAt - apiAt) / 6000) / 10);
  }
  const sorted = [...earlier].sort((a, b) => a - b);
  const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
  return { orders: orders.length, missedByApi: missed, earlierByMinutes: earlier, medianEarlierBy: median };
}
