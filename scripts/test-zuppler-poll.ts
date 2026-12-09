/**
 * ZA2 + ZA3 (docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA2-ZA3): the
 * Zuppler API poller and the webhook fast path. In-memory store, fake search,
 * fake ingest - no network, no database.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classifyHit,
  liveWindow,
  parseMode,
  isRateLimited,
  reconcileDue,
  reconcileWindow,
  RECONCILE_EVERY_MS,
  RECONCILE_RETRY_MS,
  runPoll,
  shadowComparison,
  LIVE_AHEAD_MS,
  type ExistingOrder,
  type PollMode,
  type PollRunRecord,
  type PollStore,
  type SeenRow,
} from "../lib/zuppler-poll";
import { fastDuplicateDecision } from "../lib/zuppler-webhook-fastpath";
import { orderArrival } from "../lib/order-arrival";
import { ZupplerAuthError, ZupplerHttpError, ZupplerShapeError, type ZupplerSearchHit } from "../lib/zuppler-api";
import type { ZupplerIngestResult } from "../lib/zuppler-ingest";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const M = 60_000;
const H = 60 * M;
const T0 = Date.parse("2026-12-01T18:00:00Z");
const U = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

const hit = (i: number, over: Partial<ZupplerSearchHit> = {}): ZupplerSearchHit => ({
  uuid: U(i),
  state: "confirmed",
  restaurantId: 29924,
  orderAt: new Date(T0 + H).toISOString(),
  createdAt: new Date(T0 - 5 * M).toISOString(),
  workflowId: 7256,
  workflowNodeId: "delivery",
  orderType: "DELIVERY",
  total: 4200,
  channelId: 3924,
  paymentType: "BRAINTREEINLINE2",
  ...over,
});

function memStore(opts: { mode?: PollMode; mapped?: number[]; existing?: [string, ExistingOrder][]; highWater?: number | null; lastReconcile?: number | null } = {}) {
  const s = {
    mode: opts.mode ?? "shadow",
    lockOwner: null as string | null,
    lockUntil: 0,
    highWater: opts.highWater ?? null,
    lastReconcile: opts.lastReconcile ?? null,
    mapped: opts.mapped ?? [29908, 29924],
    existing: new Map(opts.existing ?? []),
    seen: new Map<string, SeenRow>(),
    runs: [] as PollRunRecord[],
  };
  const store: PollStore = {
    getMode: async () => s.mode,
    async tryLease(owner, now, until) {
      if (s.lockOwner && s.lockUntil >= now) return false;
      s.lockOwner = owner;
      s.lockUntil = until;
      return true;
    },
    async releaseLease(owner) {
      if (s.lockOwner === owner) s.lockOwner = null;
    },
    getState: async () => ({ liveHighWater: s.highWater, lastReconcileAt: s.lastReconcile }),
    setHighWater: async (ms) => void (s.highWater = ms),
    setReconciled: async (ms) => void (s.lastReconcile = ms),
    mappedZupplerIds: async () => s.mapped,
    existingOrders: async (uuids) => new Map(uuids.filter((u) => s.existing.has(u)).map((u) => [u, s.existing.get(u)!])),
    getSeen: async (uuids) => new Map(uuids.filter((u) => s.seen.has(u)).map((u) => [u, { ...s.seen.get(u)! }])),
    upsertSeen: async (rows) => rows.forEach((r) => s.seen.set(r.order_uuid, { ...r })),
    recordRun: async (r) => void s.runs.push({ ...r }),
  };
  return { s, store };
}

/** A fake ZupplerOrderSource whose search answers from `byWindow(from, to)`. */
function fakeSource(byWindow: (from: Date, to: Date) => ZupplerSearchHit[] | Error, configured = true) {
  const searches: { from: Date; to: Date; ids: readonly number[] }[] = [];
  return {
    searches,
    source: {
      configured: () => configured,
      async search(p: { restaurantIds: readonly number[]; from: Date; to: Date }) {
        searches.push({ from: p.from, to: p.to, ids: p.restaurantIds });
        const r = byWindow(p.from, p.to);
        if (r instanceof Error) throw r;
        return { hits: r, calls: 1 };
      },
      load: async () => ({}),
    },
  };
}

/** Like the real ingest, a "created" result leaves a row behind (in `rows`, when given). */
function fakeIngest(result: (uuid: string) => ZupplerIngestResult["status"] = () => "created", rows?: Map<string, ExistingOrder>) {
  const calls: { uuid: string; via: string }[] = [];
  return {
    calls,
    ingest: async (uuid: string, o: { firstSeenVia: string }) => {
      calls.push({ uuid, via: o.firstSeenVia });
      const status = result(uuid);
      if (status === "created") rows?.set(uuid, { id: `row-${uuid.slice(-4)}`, cancelled: false });
      if (status === "cancelled" && rows?.has(uuid)) rows.set(uuid, { ...rows.get(uuid)!, cancelled: true });
      return { status, orderId: `row-${uuid.slice(-4)}` } as ZupplerIngestResult;
    },
  };
}

const once = { maxSweeps: 1 };

// ---------- windows ----------
t("live window: first run looks back 24 h; after a success it starts 10 min before it; runs 48 h forward", () => {
  const first = liveWindow(T0, null);
  assert.equal(first.from.getTime(), T0 - 24 * H);
  assert.equal(first.to.getTime(), T0 + LIVE_AHEAD_MS);
  const next = liveWindow(T0, T0 - 2 * M);
  assert.equal(next.from.getTime(), T0 - 12 * M, "2 min ago minus the 10-min overlap");
});

t("downtime: a 3 h outage starts the window at the last success; a 3-day outage is capped at 24 h", () => {
  assert.equal(liveWindow(T0, T0 - 3 * H).from.getTime(), T0 - 3 * H - 10 * M);
  assert.equal(liveWindow(T0, T0 - 72 * H).from.getTime(), T0 - 24 * H);
  assert.equal(liveWindow(T0, T0 + 5 * M).from.getTime(), T0 - 10 * M, "a high-water in the future (clock skew) is clamped to now");
});

t("reconcile: due every 15 min; covers the last 24 h and the next 7 days", () => {
  assert.equal(reconcileDue(T0, null), true);
  assert.equal(reconcileDue(T0, T0 - 14 * M), false);
  assert.equal(reconcileDue(T0, T0 - 15 * M), true);
  const w = reconcileWindow(T0);
  assert.equal(w.from.getTime(), T0 - 24 * H);
  assert.equal(w.to.getTime(), T0 + 7 * 24 * H);
});

t("mode parsing: unknown or missing -> shadow (the mode that writes nothing)", () => {
  assert.equal(parseMode("live"), "live");
  assert.equal(parseMode("off"), "off");
  assert.equal(parseMode(undefined), "shadow");
  assert.equal(parseMode("LIVE"), "shadow");
});

// ---------- classification ----------
t("classify: new paid -> ingest; unpaid -> skip; unknown state -> skip_unknown_state; unmapped -> unmatched", () => {
  const ctx = { mapped: true, existing: null, prevSeen: null };
  assert.equal(classifyHit({ state: "confirmed", total: 1 }, ctx), "ingest");
  assert.equal(classifyHit({ state: "accepted", total: 1 }, ctx), "ingest");
  assert.equal(classifyHit({ state: "pending", total: 1 }, ctx), "skip_unpaid");
  assert.equal(classifyHit({ state: "payment_failed", total: 1 }, ctx), "skip_unpaid");
  assert.equal(classifyHit({ state: "teleported", total: 1 }, ctx), "skip_unknown_state");
  assert.equal(classifyHit({ state: "confirmed", total: 1 }, { ...ctx, mapped: false }), "unmatched");
});

t("classify: cancel of a known live order -> cancel; already cancelled or never seen -> skip; never resurrect", () => {
  const live = { id: "a", cancelled: false };
  const dead = { id: "a", cancelled: true };
  assert.equal(classifyHit({ state: "cancelled", total: 1 }, { mapped: true, existing: live, prevSeen: null }), "cancel");
  assert.equal(classifyHit({ state: "canceled", total: 1 }, { mapped: true, existing: dead, prevSeen: null }), "skip_known");
  assert.equal(classifyHit({ state: "cancelled", total: 1 }, { mapped: true, existing: null, prevSeen: null }), "skip_cancelled_unknown");
  assert.equal(classifyHit({ state: "confirmed", total: 1 }, { mapped: true, existing: dead, prevSeen: { last_total: 1 } }), "skip_known");
});

t("classify: known order whose total changed -> update; unchanged or first sighting -> skip_known", () => {
  const ex = { id: "a", cancelled: false };
  assert.equal(classifyHit({ state: "confirmed", total: 5000 }, { mapped: true, existing: ex, prevSeen: { last_total: 4200 } }), "update");
  assert.equal(classifyHit({ state: "confirmed", total: 4200 }, { mapped: true, existing: ex, prevSeen: { last_total: 4200 } }), "skip_known");
  assert.equal(classifyHit({ state: "confirmed", total: 4200 }, { mapped: true, existing: ex, prevSeen: null }), "skip_known");
});

// ---------- runPoll ----------
t("shadow writes nothing to orders: ingest never called, would_ingest_at recorded once, run ok", async () => {
  const { s, store } = memStore({ mode: "shadow" });
  const { source } = fakeSource(() => [hit(1), hit(2)]);
  const ing = fakeIngest();
  let now = T0;
  await runPoll({ store, source, ingest: ing.ingest, now: () => now }, once);
  assert.equal(ing.calls.length, 0);
  assert.equal(s.seen.get(U(1))!.would_ingest_at, new Date(T0).toISOString());
  assert.equal(s.seen.get(U(1))!.mode_first_seen, "shadow");
  now = T0 + 20 * 1000;
  await runPoll({ store, source, ingest: ing.ingest, now: () => now }, once);
  assert.equal(s.seen.get(U(1))!.would_ingest_at, new Date(T0).toISOString(), "set once");
  assert.equal(s.seen.get(U(1))!.first_seen_at, new Date(T0).toISOString());
  assert.ok(s.runs.every((r) => r.ok && r.ingested === 0 && r.mode === "shadow"));
});

t("live: new paid order ingested with first_seen_via 'api'; a known one is not re-ingested", async () => {
  const { s, store } = memStore({ mode: "live", existing: [[U(2), { id: "r2", cancelled: false }]], lastReconcile: T0 - M }); // reconcile not due: live sweep only (ZA5 re-reads are tested in test-zuppler-edits)
  const { source } = fakeSource(() => [hit(1), hit(2)]);
  const ing = fakeIngest(undefined, s.existing);
  await runPoll({ store, source, ingest: ing.ingest, now: () => T0 }, once);
  assert.deepEqual(ing.calls, [{ uuid: U(1), via: "api" }], "the live sweep ingests only the new one");
  assert.equal(s.runs.find((r) => r.kind === "live")!.ingested, 1);
  assert.equal(s.seen.get(U(1))!.last_action, "ingest:created");
});

t("live: cancel after print goes through the same ingest (its guards print nothing new); a second sighting does nothing", async () => {
  const { s, store } = memStore({ mode: "live", existing: [[U(3), { id: "r3", cancelled: false }]] });
  const { source } = fakeSource(() => [hit(3, { state: "cancelled" })]);
  const ing = fakeIngest(() => "cancelled", s.existing);
  await runPoll({ store, source, ingest: ing.ingest, now: () => T0 }, once);
  assert.deepEqual(ing.calls.map((c) => c.uuid), [U(3)]);
  await runPoll({ store, source, ingest: ing.ingest, now: () => T0 + M }, once);
  assert.equal(ing.calls.length, 1, "no second call once cancelled");
});

t("live: an edit (total change) -> exactly one UPDATED re-read", async () => {
  const { s, store } = memStore({ mode: "live", existing: [[U(4), { id: "r4", cancelled: false }]], lastReconcile: T0 }); // live sweeps only
  let total = 4200;
  const { source } = fakeSource(() => [hit(4, { total })]);
  const ing = fakeIngest(() => "updated");
  await runPoll({ store, source, ingest: ing.ingest, now: () => T0 }, once); // first sighting: skip_known
  total = 5100;
  await runPoll({ store, source, ingest: ing.ingest, now: () => T0 + M }, once);
  await runPoll({ store, source, ingest: ing.ingest, now: () => T0 + 2 * M }, once);
  assert.equal(ing.calls.length, 1);
  assert.equal(s.seen.get(U(4))!.last_total, 5100);
});

t("reconcile picks up a scheduled order 5 days out that the live window (48 h) can't see", async () => {
  const { s, store } = memStore({ mode: "live" });
  const due = T0 + 5 * 24 * H;
  const { source, searches } = fakeSource((from, to) => (from.getTime() <= due && due <= to.getTime() ? [hit(9, { orderAt: new Date(due).toISOString() })] : []));
  const ing = fakeIngest(undefined, s.existing);
  const summary = await runPoll({ store, source, ingest: ing.ingest, now: () => T0 }, once);
  assert.deepEqual(summary.sweeps.map((x) => x.kind), ["live", "reconcile"]);
  assert.equal(searches.length, 2);
  assert.deepEqual(ing.calls.map((c) => c.uuid), [U(9)]);
});

t("the lease keeps a second poller out ('skipped: running') and is released afterwards", async () => {
  const { s, store } = memStore({ mode: "live" });
  s.lockOwner = "other";
  s.lockUntil = T0 + 30_000;
  const { source, searches } = fakeSource(() => [hit(1)]);
  const r = await runPoll({ store, source, ingest: fakeIngest().ingest, now: () => T0 }, once);
  assert.equal(r.skipped, "running");
  assert.equal(searches.length, 0);
  s.lockOwner = null;
  await runPoll({ store, source, ingest: fakeIngest().ingest, now: () => T0 }, once);
  assert.equal(s.lockOwner, null, "released");
});

t("off and not-configured do nothing (no search, no run row)", async () => {
  for (const [mode, configured, why] of [["off", true, "off"], ["live", false, "not_configured"]] as const) {
    const { s, store } = memStore({ mode });
    const { source, searches } = fakeSource(() => [hit(1)], configured);
    const r = await runPoll({ store, source, ingest: fakeIngest().ingest, now: () => T0 }, once);
    assert.equal(r.skipped, why);
    assert.equal(searches.length, 0);
    assert.equal(s.runs.length, 0);
  }
});

t("fail closed: a search error records a failed run, ingests nothing, keeps the high-water", async () => {
  for (const [err, prefix] of [[new ZupplerAuthError("401 after refresh"), "auth:"], [new ZupplerShapeError("no results array"), "shape:"]] as const) {
    const { s, store } = memStore({ mode: "live", highWater: T0 - 2 * M, lastReconcile: T0 - M });
    const { source } = fakeSource(() => err);
    const ing = fakeIngest();
    const r = await runPoll({ store, source, ingest: ing.ingest, now: () => T0 }, once);
    assert.equal(ing.calls.length, 0);
    assert.equal(s.seen.size, 0);
    assert.equal(s.highWater, T0 - 2 * M, "not advanced past a failed read");
    assert.equal(s.runs[0].ok, false);
    assert.ok(s.runs[0].error!.startsWith(prefix), s.runs[0].error!);
    assert.equal(r.sweeps[0].ok, false);
  }
});

t("ZP: a failed sweep logs one line with the redacted reason only; the poll route logs one line per run", async () => {
  const { store } = memStore({ mode: "live", highWater: T0 - 2 * M, lastReconcile: T0 - M });
  const { source } = fakeSource(() => new ZupplerAuthError("401 after refresh"));
  const ing = fakeIngest();
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await runPoll({ store, source, ingest: ing.ingest, now: () => T0 }, once);
  } finally {
    console.error = orig;
  }
  const failed = lines.filter((l) => l.startsWith("zuppler poll: sweep failed"));
  assert.equal(failed.length, 1, lines.join("\n"));
  assert.ok(failed[0].includes('"kind":"live"') && failed[0].includes('"error":"auth:'), failed[0]);
  const route = readFileSync(new URL("../app/api/zuppler/poll/route.ts", import.meta.url), "utf8");
  assert.ok(route.includes("console.log(`zuppler poll run: ${detail}`);"));
});

t("ZP2: a 429 on the live sweep ends the run - no reconcile, no more sweeps, high-water kept", async () => {
  const { s, store } = memStore({ mode: "live", highWater: T0 - 2 * M, lastReconcile: null });
  const { source, searches } = fakeSource(() => new ZupplerHttpError("search answered 429", 429));
  let now = T0;
  const quiet = console.error;
  console.error = () => {};
  try {
    const r = await runPoll({ store, source, ingest: fakeIngest().ingest, now: () => now, sleep: async (ms) => void (now += ms) });
    assert.deepEqual(r.sweeps.map((x) => x.kind), ["live"]);
    assert.equal(searches.length, 1);
    assert.ok(isRateLimited(r.sweeps[0]));
  } finally {
    console.error = quiet;
  }
  assert.equal(s.highWater, T0 - 2 * M);
});

t("ZP2: a failed reconcile is due again in 5 min, not on the next run; a good one waits the full 15", async () => {
  // reconcile fails (500), live sweeps fine
  const { s, store } = memStore({ mode: "shadow", lastReconcile: null });
  const { source } = fakeSource((from, to) => (to.getTime() - from.getTime() > 3 * 24 * 60 * M ? new ZupplerHttpError("search answered 500", 500) : []));
  const quiet = console.error;
  console.error = () => {};
  try {
    await runPoll({ store, source, ingest: fakeIngest().ingest, now: () => T0 }, once);
  } finally {
    console.error = quiet;
  }
  assert.equal(s.lastReconcile, T0 - RECONCILE_EVERY_MS + RECONCILE_RETRY_MS);
  assert.equal(reconcileDue(T0 + M, s.lastReconcile), false, "not on the next run");
  assert.equal(reconcileDue(T0 + RECONCILE_RETRY_MS, s.lastReconcile), true, "due after 5 min");
  const { s: ok, store: okStore } = memStore({ mode: "shadow", lastReconcile: null });
  await runPoll({ store: okStore, source: fakeSource(() => []).source, ingest: fakeIngest().ingest, now: () => T0 }, once);
  assert.equal(ok.lastReconcile, T0);
});

t("one order's ingest error is counted, not fatal; the run still succeeds and advances", async () => {
  const { s, store } = memStore({ mode: "live" });
  const { source } = fakeSource(() => [hit(1), hit(2)]);
  const ing = fakeIngest((u) => (u === U(1) ? "error" : "created"), s.existing);
  await runPoll({ store, source, ingest: ing.ingest, now: () => T0 }, once);
  const live = s.runs.find((r) => r.kind === "live")!;
  assert.equal(live.ok, true);
  assert.equal(live.errors, 1);
  assert.equal(live.ingested, 1);
  assert.equal(s.highWater, T0);
});

t("unmatched restaurant in a response: counted, not stored, not ingested; unknown states are named", async () => {
  const { s, store } = memStore({ mode: "live", mapped: [29924] });
  const { source } = fakeSource(() => [hit(1, { restaurantId: 11111 }), hit(2, { state: "on_hold_weird" })]);
  const ing = fakeIngest();
  const r = await runPoll({ store, source, ingest: ing.ingest, now: () => T0 }, once);
  assert.equal(ing.calls.length, 0);
  assert.equal(r.sweeps[0].actions.unmatched, 1);
  assert.deepEqual(r.sweeps[0].unknownStates, ["on_hold_weird"]);
  assert.ok(!s.seen.has(U(1)));
});

t("3 sweeps ~20 s apart under one lease; stops early when the budget would be exceeded; one reconcile", async () => {
  const { store } = memStore({ mode: "shadow" });
  const { source, searches } = fakeSource(() => []);
  let now = T0;
  const sleeps: number[] = [];
  const r = await runPoll({ store, source, ingest: fakeIngest().ingest, now: () => now, sleep: async (ms) => void (sleeps.push(ms), (now += ms)) });
  assert.deepEqual(r.sweeps.map((x) => x.kind), ["live", "reconcile", "live", "live"]);
  assert.deepEqual(sleeps, [20_000, 20_000]);
  assert.equal(searches.length, 4);
  const { store: s2 } = memStore({ mode: "shadow", lastReconcile: T0 });
  let n2 = T0;
  const r2 = await runPoll({ store: s2, source, ingest: fakeIngest().ingest, now: () => n2, sleep: async (ms) => void (n2 += ms) }, { budgetMs: 25_000 });
  assert.deepEqual(r2.sweeps.map((x) => x.kind), ["live", "live"], "budget allows one more sweep, not two");
});

// ---------- shadow acceptance ----------
t("shadow comparison: missed = no sighting; earlier-by = row created minus API sighting; median", () => {
  const seen = new Map([
    [U(1), { first_seen_at: "2026-12-01T17:00:00Z", would_ingest_at: "2026-12-01T17:00:00Z" }],
    [U(2), { first_seen_at: "2026-12-01T17:00:00Z", would_ingest_at: null }],
  ]);
  const r = shadowComparison(
    [
      { external_id: U(1), created_at: "2026-12-01T17:24:00Z", first_seen_via: "webhook" },
      { external_id: U(2), created_at: "2026-12-01T17:01:00Z", first_seen_via: "email" },
      { external_id: U(3), created_at: "2026-12-01T17:05:00Z", first_seen_via: "webhook" },
    ],
    seen
  );
  assert.deepEqual(r.missedByApi, [U(3)]);
  assert.deepEqual(r.earlierByMinutes, [24, 1]);
  assert.equal(r.medianEarlierBy, 12.5);
});

// ---------- ZA3: webhook fast path ----------
t("webhook fast path: only live mode, no cancel in the body, row exists, poller saw it paid in the last 60 s", () => {
  const base = {
    mode: "live" as PollMode,
    rawBody: '{"order_uuid":"x"}',
    existing: { id: "row1", cancelled: false },
    seen: { last_seen_at: new Date(T0 - 30_000).toISOString(), last_state: "confirmed" },
    now: T0,
  };
  assert.equal(fastDuplicateDecision(base), "row1");
  assert.equal(fastDuplicateDecision({ ...base, mode: "shadow" }), null);
  assert.equal(fastDuplicateDecision({ ...base, rawBody: '{"order_uuid":"x","event":"order_cancelled"}' }), null);
  assert.equal(fastDuplicateDecision({ ...base, existing: null }), null);
  assert.equal(fastDuplicateDecision({ ...base, existing: { id: "row1", cancelled: true } }), null);
  assert.equal(fastDuplicateDecision({ ...base, seen: { ...base.seen, last_seen_at: new Date(T0 - 61_000).toISOString() } }), null);
  assert.equal(fastDuplicateDecision({ ...base, seen: { ...base.seen, last_state: "cancelled" } }), null);
  assert.equal(fastDuplicateDecision({ ...base, seen: null }), null);
});

t("the webhook route keeps its full path: fast path only for signed calls, then the same ingest", () => {
  const route = src("app/api/ingest/zuppler/route.ts");
  assert.ok(route.includes("if (!unsigned) {"));
  assert.ok(route.indexOf("webhookFastDuplicate(orderUuid, rawBody)") < route.indexOf('ingestZupplerOrderByUuid(orderUuid, { firstSeenVia: "webhook" })'));
  assert.ok(route.includes('status: "duplicate", httpStatus: 200'));
});

// ---------- wiring ----------
t("arrival via 'api' when the poller created the row; webhook/email logic unchanged otherwise", () => {
  const at = { source: "zuppler", received_at: "2026-12-01T17:00:00Z", created_at: "2026-12-01T17:01:00Z" };
  assert.equal(orderArrival({ ...at, first_seen_via: "api" }, [{ received_at: "2026-12-01T17:01:00Z", status: "created" }]).via, "api");
  assert.equal(orderArrival({ ...at, first_seen_via: "webhook" }, [{ received_at: "2026-12-01T17:01:00Z", status: "created" }]).via, "webhook");
  assert.equal(orderArrival({ ...at, first_seen_via: "api", ingested_via: "replay_backfill" }).via, "backfill");
  assert.ok(src("lib/crm-orders-data.ts").includes("first_seen_via"));
});

t("cron every minute, liveness entry, CRON_SECRET guard, migration 072 defaults to shadow, contract bumped", () => {
  const v = JSON.parse(src("vercel.json"));
  assert.ok(v.crons.some((c: any) => c.path === "/api/zuppler/poll" && c.schedule === "* * * * *"));
  assert.ok(src("lib/cron-liveness.ts").includes('job: "zuppler_poll"'));
  const route = src("app/api/zuppler/poll/route.ts");
  assert.ok(route.includes("constantTimeEquals(presented, expected)") && route.includes("CRON_SECRET is not set"));
  const sql = src("db/migrations/072_zuppler_poller.sql");
  assert.ok(sql.includes("values ('zuppler_poll_mode', 'shadow'"));
  assert.ok(src("lib/expected-migrations.ts").includes('"072_zuppler_poller.sql"'));
  const contract = src("docs/crm-bridge-contract.md");
  assert.match(contract, /Contract version: \*\*\d{4}-\d{2}-\d{2}\.\d+\*\*/);
  assert.ok(contract.includes("`api` - a Zuppler order the Zuppler API poller created"));
});

t("never print twice: a revision never queues a new-order ticket; only a kitchen change sends an UPDATED slip (ZS1)", () => {
  const c = src("lib/canonical.ts");
  // The dedupe branch of ingestOrder: from finding the row to Dedupe 2.
  const dedupe = c.slice(c.indexOf("  if (existing) {"), c.indexOf("// --- Dedupe 2"));
  assert.ok(dedupe.includes("applyZupplerRevision("), "a real change goes through applyZupplerRevision");
  assert.ok(!dedupe.includes('from("print_jobs")'), "the dedupe branch must not touch print_jobs");
  const start = c.indexOf("export async function applyZupplerRevision(");
  const body = c.slice(start, c.indexOf("\n}\n", start));
  assert.ok(start > 0 && body.length > 0);
  assert.ok(!body.includes('from("print_jobs")'), "the revision path writes no print job itself");
  // Its one print path: the OE2 UPDATED fan-out, only for an item/modifier/due-time change on an open order.
  assert.ok(body.includes('{ kind: "update", summary }'));
  assert.ok(body.indexOf("if (kitchen) {") > 0 && body.indexOf("if (kitchen) {") < body.indexOf("resendOrder("));
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`\n${passed} assertions passed (zuppler poll).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
