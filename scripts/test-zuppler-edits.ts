/**
 * ZA5 (docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA5): edits by API.
 * The reconcile re-reads known open orders (the search hit has no updated_at,
 * so a same-total edit is otherwise invisible), bounded and at most once per
 * interval; the "Order Updated" email stays a backup and never causes a
 * second re-read. Fakes only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  rereadDue,
  runPoll,
  REREAD_MAX_PER_RECONCILE,
  type ExistingOrder,
  type PollMode,
  type PollRunRecord,
  type PollStore,
  type SeenRow,
} from "../lib/zuppler-poll";
import { pollerActedSince } from "../lib/zuppler-poll-store";
import type { ZupplerSearchHit } from "../lib/zuppler-api";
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
  uuid: U(i), state: "confirmed", restaurantId: 29924, orderAt: new Date(T0 + H).toISOString(), createdAt: null,
  workflowId: 7256, workflowNodeId: "delivery", orderType: "DELIVERY", total: 4200, channelId: 3924, paymentType: "X", ...over,
});
const live: ExistingOrder = { id: "row", cancelled: false };

function memStore(mode: PollMode, existing: string[], lastReconcile: number | null = null) {
  const s = { seen: new Map<string, SeenRow>(), runs: [] as PollRunRecord[], lastReconcile, lock: null as string | null };
  const ex = new Map(existing.map((u) => [u, live]));
  const store: PollStore = {
    getMode: async () => mode,
    tryLease: async (o) => (s.lock ? false : ((s.lock = o), true)),
    releaseLease: async () => void (s.lock = null),
    getState: async () => ({ liveHighWater: null, lastReconcileAt: s.lastReconcile }),
    setHighWater: async () => {},
    setReconciled: async (ms) => void (s.lastReconcile = ms),
    mappedZupplerIds: async () => [29924],
    existingOrders: async (uuids) => new Map(uuids.filter((u) => ex.has(u)).map((u) => [u, ex.get(u)!])),
    getSeen: async (uuids) => new Map(uuids.filter((u) => s.seen.has(u)).map((u) => [u, { ...s.seen.get(u)! }])),
    upsertSeen: async (rows) => rows.forEach((r) => s.seen.set(r.order_uuid, { ...r })),
    recordRun: async (r) => void s.runs.push(r),
  };
  return { s, store };
}
const source = (hits: ZupplerSearchHit[], reconcileOnly = true) => ({
  configured: () => true,
  // The live window (to = now + 48 h) returns nothing so only the reconcile acts.
  search: async (p: { from: Date; to: Date }) => ({ hits: reconcileOnly && p.to.getTime() - T0 < 3 * 24 * H ? [] : hits, calls: 1 }),
  load: async () => ({}),
});
const ingestSpy = (status: ZupplerIngestResult["status"] = "updated") => {
  const calls: string[] = [];
  return { calls, ingest: async (u: string) => (calls.push(u), { status } as ZupplerIngestResult) };
};

t("rereadDue: known, paid, open, due from 2 h ago on, not acted on in 15 min", () => {
  const h = hit(1);
  assert.equal(rereadDue(h, live, null, T0), true);
  assert.equal(rereadDue(h, null, null, T0), false, "unknown order: that's an ingest, not a re-read");
  assert.equal(rereadDue(h, { id: "r", cancelled: true }, null, T0), false);
  assert.equal(rereadDue({ ...h, state: "pending" }, live, null, T0), false);
  assert.equal(rereadDue({ ...h, orderAt: new Date(T0 - 3 * H).toISOString() }, live, null, T0), false, "finished");
  assert.equal(rereadDue(h, live, { last_action_at: new Date(T0 - 10 * M).toISOString() }, T0), false);
  assert.equal(rereadDue(h, live, { last_action_at: new Date(T0 - 15 * M).toISOString() }, T0), true);
});

t("live reconcile re-reads a known open order (a same-total edit becomes UPDATED); the live sweep doesn't", async () => {
  const { s, store } = memStore("live", [U(1)]);
  const ing = ingestSpy("updated");
  await runPoll({ store, source: source([hit(1)]), ingest: ing.ingest, now: () => T0 }, { maxSweeps: 1 });
  assert.deepEqual(ing.calls, [U(1)]);
  assert.equal(s.seen.get(U(1))!.last_action, "reread:updated");
  assert.equal(s.runs.find((r) => r.kind === "reconcile")!.updated, 1);
});

t("at most once per reconcile interval: the next reconcile 15 min later re-reads again, one 5 min later doesn't run", async () => {
  const { s, store } = memStore("live", [U(1)]);
  const ing = ingestSpy("duplicate");
  await runPoll({ store, source: source([hit(1)]), ingest: ing.ingest, now: () => T0 }, { maxSweeps: 1 });
  await runPoll({ store, source: source([hit(1)]), ingest: ing.ingest, now: () => T0 + 5 * M }, { maxSweeps: 1 });
  assert.equal(ing.calls.length, 1, "reconcile not due at +5 min");
  await runPoll({ store, source: source([hit(1)]), ingest: ing.ingest, now: () => T0 + 15 * M }, { maxSweeps: 1 });
  assert.equal(ing.calls.length, 2);
  assert.equal(s.seen.get(U(1))!.last_action, "reread:duplicate");
});

t("bounded: 40 known orders -> 25 re-reads, soonest due first", async () => {
  const uuids = Array.from({ length: 40 }, (_, i) => U(i));
  const hits = uuids.map((u, i) => hit(i, { orderAt: new Date(T0 + (40 - i) * M).toISOString() })); // U(39) is due soonest
  const { store } = memStore("live", uuids);
  const ing = ingestSpy("duplicate");
  await runPoll({ store, source: source(hits), ingest: ing.ingest, now: () => T0 }, { maxSweeps: 1 });
  assert.equal(ing.calls.length, REREAD_MAX_PER_RECONCILE);
  assert.equal(ing.calls[0], U(39));
  assert.ok(!ing.calls.includes(U(0)), "the latest-due ones wait for the next reconcile");
});

t("shadow never re-reads (nothing touches orders)", async () => {
  const { store } = memStore("shadow", [U(1)]);
  const ing = ingestSpy();
  await runPoll({ store, source: source([hit(1)]), ingest: ing.ingest, now: () => T0 }, { maxSweeps: 1 });
  assert.equal(ing.calls.length, 0);
});

t("Order Updated email: skipped only when the live poller acted on the order at/after the email", () => {
  const email = "2026-12-01T17:50:00.000Z";
  const acted = (a: string, at: string) => ({ last_action: a, last_action_at: at });
  assert.equal(pollerActedSince(acted("reread:updated", "2026-12-01T17:55:00Z"), "live", email), true);
  assert.equal(pollerActedSince(acted("reread:duplicate", "2026-12-01T17:50:00Z"), "live", email), true);
  assert.equal(pollerActedSince(acted("reread:updated", "2026-12-01T17:40:00Z"), "live", email), false, "re-read before the edit email");
  assert.equal(pollerActedSince(acted("reread:error", "2026-12-01T17:55:00Z"), "live", email), false, "a failed re-read proves nothing");
  assert.equal(pollerActedSince(acted("reread:updated", "2026-12-01T17:55:00Z"), "shadow", email), false);
  assert.equal(pollerActedSince(null, "live", email), false);
  assert.equal(pollerActedSince(acted("reread:updated", "2026-12-01T17:55:00Z"), "live", null), false);
});

t("gmail poll: the Order Updated skip sits before the ingest call and only for that subject", () => {
  const route = src("app/api/gmail/poll/route.ts");
  const skip = route.indexOf('/order updated/i.test(subject) && (await pollerAlreadyReread(zupplerUuid, internalDate))');
  const ingest = route.indexOf("const z = await ingestZupplerOrderByUuid(");
  assert.ok(skip > 0 && ingest > skip);
  assert.ok(route.includes('note("zuppler_update_already_reread")'));
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`\n${passed} assertions passed (zuppler edits).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
