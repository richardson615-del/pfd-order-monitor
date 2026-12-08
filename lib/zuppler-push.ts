/**
 * ZA8: push, first-class. Zuppler's Order Workflow NotifyChannel webhook is
 * the push path; the API poller (ZA2) is the pull path. Whichever lands first
 * wins and the (source, external_id) dedupe makes the other a no-op.
 *
 * Receiver hardening (claude/ARCHITECTURE.md §2.4): in ASYNC mode a signed
 * delivery is verified -> persisted to zuppler_push_queue -> answered 200 at
 * once, with NO Zuppler call inside the request; the push worker
 * (/api/zuppler/push-worker) ingests it. SYNC mode (default, migration 073)
 * is today's behaviour: ingest inside the request. If the queue insert fails
 * the receiver falls back to sync - a delivery is never dropped.
 *
 * Pure decision + worker logic here, with injected stores, so it's tested
 * without a database or the network.
 */
import { supabaseAdmin } from "./supabase-server";
import type { ReceiptStatus } from "./webhook-receipts";
import type { ZupplerIngestResult } from "./zuppler-ingest";

export type PushMode = "sync" | "async";
export const parsePushMode = (v: unknown): PushMode => (String(v ?? "").trim().toLowerCase() === "async" ? "async" : "sync");

export const PUSH_MAX_ATTEMPTS = 5;
export const PUSH_CLAIM_BATCH = 10;
export const PUSH_LEASE_SECONDS = 60;
/** Worker loop inside one cron call: drain, wait, drain again, until the budget is spent. */
export const PUSH_WORKER_BUDGET_MS = 50_000;
export const PUSH_WORKER_IDLE_MS = 3_000;
/** A pending delivery older than this is a stuck worker (ZA4-style issue). */
export const PUSH_QUEUE_STUCK_MINUTES = 3;

export const retryDelayMs = (attempts: number) => Math.min(5 * 60_000, 15_000 * 2 ** Math.max(0, attempts - 1));

export async function readPushMode(admin: any = supabaseAdmin()): Promise<PushMode> {
  try {
    const { data, error } = await admin.from("bridge_settings").select("value").eq("key", "zuppler_push_mode").maybeSingle();
    return error ? "sync" : parsePushMode(data?.value);
  } catch {
    return "sync";
  }
}

// ---------------------------------------------------------------- receiver

export interface PushDelivery {
  orderUuid: string;
  rawBody: string;
  userAgent: string | null;
}

/**
 * What the receiver does with a verified, signed delivery. "queued": persisted,
 * answer 200 now. "sync": ingest inside the request (sync mode, or the queue
 * insert failed). Never calls Zuppler.
 */
export async function receivePush(
  d: PushDelivery,
  deps: { mode: PushMode; enqueue: (d: PushDelivery) => Promise<number | null> }
): Promise<{ action: "queued"; queueId: number } | { action: "sync"; reason: "mode" | "enqueue_failed" }> {
  if (deps.mode !== "async") return { action: "sync", reason: "mode" };
  let id: number | null = null;
  try {
    id = await deps.enqueue(d);
  } catch {
    id = null;
  }
  return id === null ? { action: "sync", reason: "enqueue_failed" } : { action: "queued", queueId: id };
}

export async function enqueuePush(d: PushDelivery, admin: any = supabaseAdmin()): Promise<number | null> {
  const { data, error } = await admin
    .from("zuppler_push_queue")
    .insert({ order_uuid: d.orderUuid.toLowerCase(), raw_body: d.rawBody.slice(0, 4000), user_agent: d.userAgent?.slice(0, 200) ?? null })
    .select("id")
    .single();
  if (error || !data) {
    console.error("Zuppler push: queue insert failed, ingesting in the request instead", error?.message);
    return null;
  }
  return Number(data.id);
}

// ------------------------------------------------------------------ worker

export interface QueueRow {
  id: number;
  received_at: string;
  order_uuid: string;
  raw_body: string | null;
  user_agent: string | null;
  attempts: number; // already incremented by the claim
}

export interface PushStore {
  claim(owner: string, limit: number, leaseSeconds: number): Promise<QueueRow[]>;
  finish(id: number, patch: { status: "pending" | "done" | "failed"; result?: string | null; error?: string | null; notBefore?: string | null }): Promise<void>;
  receipt(r: { status: ReceiptStatus; httpStatus: number; orderUuid: string; orderId?: string | null; detail?: string | null; rawBody?: string | null; userAgent?: string | null; receivedAt: string }): Promise<void>;
}

/** The webhook_receipts status a worker outcome is recorded as (same mapping as the sync route). */
export function receiptFor(r: ZupplerIngestResult): { status: ReceiptStatus; httpStatus: number; detail?: string } {
  switch (r.status) {
    case "error":
      return { status: "ingest_error", httpStatus: 500, detail: (r as any).error };
    case "not_found":
      return { status: "not_found", httpStatus: 422 };
    case "unmapped":
      return { status: "unmapped", httpStatus: 200, detail: `zuppler_restaurant_id ${(r as any).zupplerRestaurantId}` };
    case "cancelled":
      return { status: "cancelled", httpStatus: 200 };
    default:
      return { status: (r.status as string) === "updated" ? "updated" : (r.status as string) === "duplicate" ? "duplicate" : "created", httpStatus: 200 };
  }
}

export interface DrainSummary {
  claimed: number;
  done: number;
  retried: number;
  failed: number;
}

/** One drain: claim a batch, ingest each, record its receipt (at the delivery's real arrival time), finish the row. */
export async function drainPushQueue(deps: {
  store: PushStore;
  ingest: (uuid: string, opts: { firstSeenVia: "webhook" }) => Promise<ZupplerIngestResult>;
  owner: string;
  now?: () => number;
}): Promise<DrainSummary> {
  const now = deps.now ?? Date.now;
  const rows = await deps.store.claim(deps.owner, PUSH_CLAIM_BATCH, PUSH_LEASE_SECONDS);
  const s: DrainSummary = { claimed: rows.length, done: 0, retried: 0, failed: 0 };
  for (const row of rows) {
    let result: ZupplerIngestResult;
    try {
      result = await deps.ingest(row.order_uuid, { firstSeenVia: "webhook" });
    } catch (e) {
      result = { status: "error", error: e instanceof Error ? e.message : String(e) } as ZupplerIngestResult;
    }
    const rc = receiptFor(result);
    const lagS = Math.max(0, Math.round((now() - Date.parse(row.received_at)) / 1000));
    if (result.status === "error" && row.attempts < PUSH_MAX_ATTEMPTS) {
      // Transient (Zuppler LoadOrder down, DB blip): retry later; no receipt yet so the feed shows one outcome per delivery.
      await deps.store.finish(row.id, { status: "pending", error: rc.detail ?? "error", notBefore: new Date(now() + retryDelayMs(row.attempts)).toISOString() });
      s.retried++;
      continue;
    }
    await deps.store.receipt({
      status: rc.status,
      httpStatus: rc.httpStatus,
      orderUuid: row.order_uuid,
      orderId: (result as any).orderId ?? null,
      detail: [rc.detail, `async: ingested ${lagS}s after delivery, attempt ${row.attempts}`].filter(Boolean).join(" | "),
      rawBody: row.raw_body,
      userAgent: row.user_agent,
      receivedAt: row.received_at,
    });
    const terminal = result.status === "error" ? "failed" : "done";
    await deps.store.finish(row.id, { status: terminal, result: rc.status, error: result.status === "error" ? rc.detail ?? "error" : null });
    if (terminal === "failed") s.failed++;
    else s.done++;
  }
  return s;
}

/**
 * Drain repeatedly inside one cron call so a queued delivery waits seconds, not a minute.
 *
 * ZQ1 quiet hours (opts.quiet): one drain. Nothing claimed -> return at once
 * (a delivery queued overnight then waits about a minute, under the 3-minute
 * zuppler_push_queue_stuck limit). Something claimed -> keep draining until a
 * drain claims nothing or the budget runs out.
 */
export async function runPushWorker(
  deps: Parameters<typeof drainPushQueue>[0] & { sleep?: (ms: number) => Promise<void> },
  opts: { budgetMs?: number; idleMs?: number; quiet?: boolean } = {}
): Promise<DrainSummary & { drains: number; quiet: boolean }> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const budget = opts.budgetMs ?? PUSH_WORKER_BUDGET_MS;
  const idle = opts.idleMs ?? PUSH_WORKER_IDLE_MS;
  const start = now();
  const quiet = opts.quiet === true;
  const total = { claimed: 0, done: 0, retried: 0, failed: 0, drains: 0, quiet };
  for (;;) {
    const d = await drainPushQueue(deps);
    total.drains++;
    total.claimed += d.claimed;
    total.done += d.done;
    total.retried += d.retried;
    total.failed += d.failed;
    if (quiet) {
      if (d.claimed === 0 || now() - start >= budget) break;
      continue;
    }
    if (now() - start + idle >= budget) break;
    if (d.claimed < PUSH_CLAIM_BATCH) await sleep(idle);
  }
  return total;
}

/**
 * ZQ1 + ZA9: what this worker run counts as in zuppler_worker_runs. A quiet
 * run that found an empty queue is neither an ok run nor a failure (null =
 * don't record), so quiet hours can't count for or against promotion.
 */
export function workerRunVerdict(s: Pick<DrainSummary, "claimed" | "failed"> & { quiet: boolean }): boolean | null {
  if (s.quiet && s.claimed === 0) return null;
  return s.failed === 0;
}

export function supabasePushStore(admin: any = supabaseAdmin()): PushStore {
  return {
    async claim(owner, limit, leaseSeconds) {
      const { data, error } = await admin.rpc("claim_zuppler_push", { p_owner: owner, p_limit: limit, p_lease_seconds: leaseSeconds });
      if (error) {
        console.error("Zuppler push worker: claim failed", error.message);
        return [];
      }
      return (data ?? []) as QueueRow[];
    },
    async finish(id, patch) {
      const row: Record<string, unknown> = { status: patch.status, claimed_by: null, claimed_until: null, error: patch.error ?? null };
      if (patch.result !== undefined) row.result = patch.result;
      if (patch.notBefore) row.not_before = patch.notBefore;
      if (patch.status !== "pending") row.processed_at = new Date().toISOString();
      const { error } = await admin.from("zuppler_push_queue").update(row).eq("id", id);
      if (error) console.error("Zuppler push worker: finish failed", id, error.message);
    },
    async receipt(r) {
      const { recordWebhookReceipt } = await import("./webhook-receipts");
      await recordWebhookReceipt({ ...r });
    },
  };
}

// -------------------------------------------------------------- scoreboard

export interface ScoreRow {
  uuid: string;
  firstSeenVia: string | null;
  /** Earliest webhook delivery we accepted (receipt received_at). */
  pushAt: string | null;
  /** First time the API poller saw it (zuppler_poll_seen.first_seen_at). */
  pullAt: string | null;
}

export interface Scoreboard {
  orders: number;
  pushFirst: number;
  pullFirst: number;
  otherFirst: number;
  bothSeen: number;
  /** Median of (push - pull) seconds over orders both saw: positive = pull earlier. null when none. */
  medianGapS: number | null;
  line: string;
}

const pct = (n: number, d: number) => (d ? Math.round((100 * n) / d) : 0);
const fmtGap = (s: number) => (Math.abs(s) < 90 ? `${Math.round(Math.abs(s))} s` : `${Math.round(Math.abs(s) / 60)} min`);

/** Push vs pull, per order: which arrived first and by how much. Pure. */
export function scoreboard(rows: ScoreRow[], hours: number): Scoreboard {
  let pushFirst = 0;
  let pullFirst = 0;
  let otherFirst = 0;
  const gaps: number[] = [];
  for (const r of rows) {
    const push = r.pushAt ? Date.parse(r.pushAt) : NaN;
    const pull = r.pullAt ? Date.parse(r.pullAt) : NaN;
    if (Number.isFinite(push) && Number.isFinite(pull)) {
      gaps.push((push - pull) / 1000);
      if (push <= pull) pushFirst++;
      else pullFirst++;
    } else if (Number.isFinite(push)) pushFirst++;
    else if (Number.isFinite(pull)) pullFirst++;
    else otherFirst++;
  }
  gaps.sort((a, b) => a - b);
  const medianGapS = gaps.length ? (gaps.length % 2 ? gaps[(gaps.length - 1) / 2] : (gaps[gaps.length / 2 - 1] + gaps[gaps.length / 2]) / 2) : null;
  const n = rows.length;
  const gapText = medianGapS === null ? "no order seen by both" : medianGapS === 0 ? "median gap 0 s" : `median gap ${fmtGap(medianGapS)} (${medianGapS > 0 ? "pull" : "push"} earlier)`;
  const line = n
    ? `Zuppler push vs pull (${hours} h): ${n} orders - push first ${pct(pushFirst, n)}%, pull first ${pct(pullFirst, n)}%, email/other ${pct(otherFirst, n)}%; ${gapText}.`
    : `Zuppler push vs pull (${hours} h): no Zuppler orders.`;
  return { orders: n, pushFirst, pullFirst, otherFirst, bothSeen: gaps.length, medianGapS, line };
}

const chunks = <T,>(xs: T[], n = 200) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export async function collectScoreRows(hours: number, admin: any = supabaseAdmin(), now = Date.now()): Promise<ScoreRow[]> {
  const since = new Date(now - hours * 3600_000).toISOString();
  const { data: orders, error } = await admin
    .from("orders")
    .select("external_id, first_seen_via")
    .eq("source", "zuppler")
    .gte("created_at", since)
    .limit(5000);
  if (error) throw new Error(error.message);
  const rows = new Map<string, ScoreRow>();
  for (const o of orders ?? []) {
    const uuid = String(o.external_id).toLowerCase();
    rows.set(uuid, { uuid, firstSeenVia: o.first_seen_via ?? null, pushAt: null, pullAt: null });
  }
  const uuids = [...rows.keys()];
  for (const part of chunks(uuids)) {
    const [rec, seen] = await Promise.all([
      admin.from("webhook_receipts").select("order_uuid, received_at").in("order_uuid", part).in("status", ["created", "duplicate", "updated", "cancelled"]),
      admin.from("zuppler_poll_seen").select("order_uuid, first_seen_at").in("order_uuid", part),
    ]);
    for (const r of rec.data ?? []) {
      const row = rows.get(String(r.order_uuid).toLowerCase());
      if (row && (!row.pushAt || r.received_at < row.pushAt)) row.pushAt = r.received_at;
    }
    for (const s of seen.data ?? []) {
      const row = rows.get(String(s.order_uuid).toLowerCase());
      if (row) row.pullAt = s.first_seen_at;
    }
  }
  return [...rows.values()];
}
