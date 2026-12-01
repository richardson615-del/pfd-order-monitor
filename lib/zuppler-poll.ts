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
import type { ZupplerIngestResult } from "./zuppler-ingest";
import type { ZupplerOrderSource } from "./zuppler-api";
import { ZupplerAuthError, ZupplerHttpError, ZupplerShapeError, redact, type ZupplerSearchHit } from "./zuppler-api";

export type PollMode = "off" | "shadow" | "live";
export type SweepKind = "live" | "reconcile";

export const LIVE_OVERLAP_MS = 10 * 60_000;
export const LIVE_MAX_LOOKBACK_MS = 24 * 3600_000;
export const LIVE_AHEAD_MS = 48 * 3600_000;
export const RECONCILE_EVERY_MS = 15 * 60_000;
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
  getState(): Promise<{ liveHighWater: number | null; lastReconcileAt: number | null }>;
  setHighWater(ms: number): Promise<void>;
  setReconciled(ms: number): Promise<void>;
  /** Every Zuppler restaurant id a bridge restaurant owns (restaurant_zuppler_ids + legacy column). */
  mappedZupplerIds(): Promise<number[]>;
  existingOrders(uuids: string[]): Promise<Map<string, ExistingOrder>>;
  getSeen(uuids: string[]): Promise<Map<string, SeenRow>>;
  upsertSeen(rows: SeenRow[]): Promise<void>;
  recordRun(run: PollRunRecord): Promise<void>;
}

export type IngestFn = (uuid: string, opts: { firstSeenVia: FirstSeenVia }) => Promise<ZupplerIngestResult>;

export interface PollDeps {
  store: PollStore;
  source: ZupplerOrderSource;
  ingest: IngestFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  owner?: string;
}

export interface SweepSummary {
  kind: SweepKind;
  ok: boolean;
  error: string | null;
  hits: number;
  actions: Partial<Record<HitAction, number>>;
  unknownStates: string[];
  ingestResults: Partial<Record<string, number>>;
}

export interface PollSummary {
  mode: PollMode;
  skipped?: "off" | "not_configured" | "running";
  sweeps: SweepSummary[];
}

/** A short, redacted reason for zuppler_poll_runs.error. ZA4 keys alarms off the prefix. */
export function failureReason(err: unknown): string {
  if (err instanceof ZupplerAuthError) return `auth: ${redact(err.message)}`;
  if (err instanceof ZupplerShapeError) return `shape: ${redact(err.message)}`;
  if (err instanceof ZupplerHttpError) return `http ${err.status ?? "network"}: ${redact(err.message)}`;
  return `error: ${redact((err as any)?.message ?? String(err))}`;
}

async function sweep(deps: PollDeps, mode: PollMode, kind: SweepKind, window: { from: Date; to: Date }, mapped: number[]): Promise<SweepSummary> {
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
      action = "reread";
      rereads++;
    }
    summary.actions[action] = (summary.actions[action] ?? 0) + 1;
    if (action === "unmatched") continue; // recorded as a count only (200, metric, no alert)
    if (action === "skip_unknown_state") unknown.add(h.state);

    let lastAction = prev?.last_action ?? null;
    let lastActionAt = prev?.last_action_at ?? null;
    let wouldIngestAt = prev?.would_ingest_at ?? null;
    const acts = action === "ingest" || action === "update" || action === "cancel" || action === "reread";
    if (acts && mode === "shadow") {
      if (action === "ingest") wouldIngestAt ??= nowIso;
      run.skipped++;
    } else if (acts && mode === "live") {
      const r = await deps.ingest(h.uuid, { firstSeenVia: "api" });
      summary.ingestResults[r.status] = (summary.ingestResults[r.status] ?? 0) + 1;
      lastAction = `${action}:${r.status}`;
      lastActionAt = nowIso;
      if (r.status === "error") run.errors++;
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
      last_total: h.total,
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

/** One cron invocation: up to 3 sweeps ~20 s apart under one lease. */
export async function runPoll(deps: PollDeps, opts: { maxSweeps?: number; budgetMs?: number; gapMs?: number } = {}): Promise<PollSummary> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const owner = deps.owner ?? `poll-${Math.random().toString(36).slice(2, 10)}`;
  const maxSweeps = opts.maxSweeps ?? SWEEPS_PER_RUN;
  const budget = opts.budgetMs ?? RUN_BUDGET_MS;
  const gap = opts.gapMs ?? SWEEP_GAP_MS;

  const mode = await deps.store.getMode();
  if (mode === "off") return { mode, skipped: "off", sweeps: [] };
  if (!deps.source.configured()) return { mode, skipped: "not_configured", sweeps: [] };

  const t0 = now();
  if (!(await deps.store.tryLease(owner, t0, t0 + LEASE_MS))) {
    console.log("zuppler poll: skipped: running");
    return { mode, skipped: "running", sweeps: [] };
  }

  const sweeps: SweepSummary[] = [];
  try {
    const mapped = await deps.store.mappedZupplerIds();
    let reconciled = false;
    for (let i = 0; i < maxSweeps; i++) {
      if (i > 0) {
        if (now() - t0 + gap > budget) break;
        await sleep(gap);
      }
      const state = await deps.store.getState();
      const startedLive = now();
      const live = await sweep(deps, mode, "live", liveWindow(startedLive, state.liveHighWater), mapped);
      sweeps.push(live);
      if (live.ok) await deps.store.setHighWater(startedLive);

      if (!reconciled && reconcileDue(now(), state.lastReconcileAt)) {
        reconciled = true;
        const startedRec = now();
        const rec = await sweep(deps, mode, "reconcile", reconcileWindow(startedRec), mapped);
        sweeps.push(rec);
        if (rec.ok) await deps.store.setReconciled(startedRec);
      }
    }
  } finally {
    await deps.store.releaseLease(owner).catch(() => undefined);
  }
  return { mode, sweeps };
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
