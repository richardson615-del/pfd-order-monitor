/**
 * ZA5 (docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA5): edits by API.
 * The reconcile re-reads known open orders (the search hit has no updated_at,
 * so a same-total edit is otherwise invisible), bounded and at most once per
 * interval. ZE1 (docs/briefs/2026-12-15-ze-zuppler-edits-missing-from-payouts.md):
 * every "Order Updated" email gets one re-read, and orders past the hot window
 * are still re-read until their pay week has closed. Fakes only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  lateDue,
  rereadDue,
  runPoll,
  LATE_MAX_PER_PASS,
  LATE_PLACED_FROM_MS,
  REREAD_MAX_PER_RECONCILE,
  type ExistingOrder,
  type PollMode,
  type PollRunRecord,
  type PollStore,
  type SeenRow,
} from "../lib/zuppler-poll";
import { recordUpdateEmail, updateEmailSettled, updatedOrderNumber, zupplerUuidByNumber } from "../lib/zuppler-update-email";
import { fetchZupplerOrder, mapZupplerGraphqlOrder, LOAD_ORDER_QUERY, LOAD_ORDER_QUERY_BASE } from "../lib/zuppler-mapper";
import { ZupplerHttpError, type ZupplerSearchHit } from "../lib/zuppler-api";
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

// --- ZE1: every "Order Updated" email gets one re-read -------------------------

/** Just enough of the Supabase client: rows per table, filters applied, upserts kept. */
function fakeDb(tables: Record<string, any[]>) {
  const from = (name: string) => {
    let rows = [...(tables[name] ?? [])];
    const q: any = {
      select: () => q,
      eq: (k: string, v: unknown) => ((rows = rows.filter((r) => r[k] === v)), q),
      gte: (k: string, v: string) => ((rows = rows.filter((r) => Date.parse(r[k]) >= Date.parse(v))), q),
      limit: (n: number) => ((rows = rows.slice(0, n)), q),
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      upsert: async (r: any) => ((tables[name] ??= []).push(r), { error: null }),
      then: (ok: any, no: any) => Promise.resolve({ data: rows, error: null }).then(ok, no),
    };
    return q;
  };
  return { from };
}
const EMAIL_AT = "2026-12-14T19:53:00.000Z";
const held = { id: "o1", source: "zuppler", external_id: U(1), order_number: "b295085a" };

t("an Order Updated subject names its order; other emails don't", () => {
  assert.equal(updatedOrderNumber("Attention: Order Updated for Pat Example (#B295085A)"), "b295085a");
  assert.equal(updatedOrderNumber("b295085a:Delivery order received for Pat Example"), null);
  assert.equal(updatedOrderNumber("Attention: Order Updated for Pat Example"), null);
});

t("no receipt link: the order we hold under that number is found; none or two is a no", async () => {
  assert.equal(await zupplerUuidByNumber("b295085a", fakeDb({ orders: [held] })), U(1));
  assert.equal(await zupplerUuidByNumber("b295085a", fakeDb({ orders: [] })), null);
  assert.equal(await zupplerUuidByNumber("b295085a", fakeDb({ orders: [held, { ...held, id: "o2", external_id: U(2) }] })), null);
});

t("the email re-reads once: a poller load that stored nothing no longer skips it, a stored revision does", async () => {
  const tables: Record<string, any[]> = { orders: [held], order_revisions: [], zuppler_update_emails: [] };
  const db = fakeDb(tables);
  assert.equal(await updateEmailSettled("m1", U(1), EMAIL_AT, db), false, "nothing stored: re-read");
  await recordUpdateEmail("m1", U(1), EMAIL_AT, "error", db);
  assert.equal(await updateEmailSettled("m1", U(1), EMAIL_AT, db), false, "a failed read is tried again");
  await recordUpdateEmail("m1", U(1), EMAIL_AT, "duplicate", db, Date.parse(EMAIL_AT) + 2 * M);
  assert.equal(await updateEmailSettled("m1", U(1), EMAIL_AT, db), false, "no change after 2 min: the charge may still be pending");
  await recordUpdateEmail("m1", U(1), EMAIL_AT, "duplicate", db, Date.parse(EMAIL_AT) + 10 * M);
  assert.equal(await updateEmailSettled("m1", U(1), EMAIL_AT, db), true, "one re-read, not one a minute");
  assert.equal(await updateEmailSettled("m2", U(1), EMAIL_AT, db), false, "a second edit email is its own re-read");
  tables.order_revisions!.push({ id: 1, order_id: "o1", source: "zuppler", detected_at: "2026-12-14T19:40:00Z" });
  assert.equal(await updateEmailSettled("m2", U(1), EMAIL_AT, db), false, "a revision from before the email proves nothing");
  tables.order_revisions!.push({ id: 2, order_id: "o1", source: "zuppler", detected_at: "2026-12-14T19:54:00Z" });
  assert.equal(await updateEmailSettled("m2", U(1), EMAIL_AT, db), true);
});

t("a database that can't answer means re-read", async () => {
  assert.equal(await updateEmailSettled("m1", U(1), EMAIL_AT, { from: () => { throw new Error("down"); } }), false);
});

t("gmail poll: the settled check sits before the ingest call, the record after it", () => {
  const route = src("app/api/gmail/poll/route.ts");
  const skip = route.indexOf("if (updated && (await updateEmailSettled(");
  const ingest = route.indexOf("const z = await ingestZupplerOrderByUuid(");
  const record = route.indexOf("if (updated) await recordUpdateEmail(");
  assert.ok(skip > 0 && ingest > skip && record > ingest);
});

t("LoadOrder: a refused adjustments field falls back to the old query; an outage does not", async () => {
  const real = globalThis.fetch;
  const sent: string[] = [];
  const answer = (first: () => Response) => {
    sent.length = 0;
    globalThis.fetch = (async (_u: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).query);
      return sent.length === 1 ? first() : new Response(JSON.stringify({ data: { order: { uuid: U(1) } } }));
    }) as typeof fetch;
  };
  try {
    const refused = JSON.stringify({ errors: [{ message: 'Cannot query field "adjustments" on type "Order".' }] });
    for (const status of [200, 400]) {
      answer(() => new Response(refused, { status }));
      const got = await fetchZupplerOrder(U(1));
      assert.equal(got.data.order.uuid, U(1));
      assert.equal(mapZupplerGraphqlOrder(got).canonical.linesPartial, true, "its lines are not compared with the stored ones");
      assert.deepEqual(sent, [LOAD_ORDER_QUERY, LOAD_ORDER_QUERY_BASE]);
    }
    answer(() => new Response("bad gateway", { status: 502 }));
    await assert.rejects(fetchZupplerOrder(U(1)), /502/);
    assert.equal(sent.length, 1);
  } finally {
    globalThis.fetch = real;
  }
  assert.match(LOAD_ORDER_QUERY, /adjustments \{ id state comments subtotal tax tip total [^}]*failReason \} carts/);
  assert.doesNotMatch(LOAD_ORDER_QUERY, /userName|userEmail|userId/);
  assert.doesNotMatch(LOAD_ORDER_QUERY_BASE, /adjustments/);
});

// --- ZE1: edits after the hot window -------------------------------------------

const NOW = Date.parse("2026-12-20T18:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

t("lateDue: every 2 h on the first day, daily after, not inside the hot window, not past 9 days", () => {
  const o = (due: number, read: number | null) => ({ uuid: U(1), dueAt: ago(due), rereadAt: read == null ? null : ago(read) });
  assert.equal(lateDue(o(30 * M, null), NOW), false, "still hot");
  assert.equal(lateDue(o(2 * H, null), NOW), true);
  assert.equal(lateDue(o(5 * H, H), NOW), false);
  assert.equal(lateDue(o(5 * H, 2 * H), NOW), true);
  assert.equal(lateDue(o(50 * H, 5 * H), NOW), false);
  assert.equal(lateDue(o(50 * H, 24 * H), NOW), true);
  assert.equal(lateDue(o(10 * 24 * H, null), NOW), false);
  assert.equal(new Date(LATE_PLACED_FROM_MS).toISOString(), "2026-12-08T06:00:00.000Z", "weeks closed before ZE1 are Nick's decision");
});

t("an edit made the day after delivery is read: once per reconcile, longest-unread first, stamped, capped", async () => {
  const run = async (mode: PollMode, n: number, quiet?: "slow_run") => {
    const { store } = memStore(mode, []);
    const stamped: string[] = [];
    store.lateOrders = async () => Array.from({ length: n }, (_, i) => ({ uuid: U(i), dueAt: ago(30 * H), rereadAt: ago(25 * H + i * M) }));
    store.markReread = async (u) => void stamped.push(...u);
    const ing = ingestSpy("updated");
    const sum = await runPoll({ store, source: source([]), ingest: ing.ingest, now: () => NOW, ...(quiet ? { quiet: async () => quiet } : {}) }, { maxSweeps: 1 });
    return { ing, stamped, sum };
  };
  const one = await run("live", 2);
  assert.deepEqual(one.ing.calls, [U(1), U(0)]);
  assert.deepEqual(one.stamped, [U(1), U(0)]);
  assert.deepEqual(one.sum.late, { due: 2, read: 2, capped: 0, results: { updated: 2 } });
  const many = await run("live", LATE_MAX_PER_PASS + 10);
  assert.equal(many.ing.calls.length, LATE_MAX_PER_PASS);
  assert.equal(many.sum.late!.capped, 10);
  assert.equal((await run("shadow", 2)).ing.calls.length, 0);
  assert.equal((await run("live", 2, "slow_run")).ing.calls.length, 0, "quiet hours");
});

t("the late pass stops after 3 failed reads in a row, and shrinks once Zuppler rate-limits", async () => {
  const { store } = memStore("live", []);
  store.lateOrders = async () => Array.from({ length: 20 }, (_, i) => ({ uuid: U(i), dueAt: ago(30 * H), rereadAt: null }));
  const down = ingestSpy("error");
  await runPoll({ store, source: source([]), ingest: down.ingest, now: () => NOW }, { maxSweeps: 1 });
  assert.equal(down.calls.length, 3);

  const again = memStore("live", []);
  again.store.lateOrders = store.lateOrders;
  let searches = 0;
  const limited = { ...source([]), search: async () => { if (++searches > 2) throw new ZupplerHttpError("slow down", 429); return { hits: [], calls: 1 }; } };
  const ing = ingestSpy("updated");
  await runPoll({ store: again.store, source: limited as any, ingest: ing.ingest, now: () => NOW, sleep: async () => {} }, { maxSweeps: 2 });
  assert.equal(searches, 3);
  assert.equal(ing.calls.length, 10, "only the gentle pass, not the full 40");
});

t("search answering 429: orders we hold are still re-read - 10 a run, hot first, late every 5th minute, stop on a failure", async () => {
  const limited = { ...source([]), search: async () => { throw new ZupplerHttpError("search answered 429", 429); } } as any;
  const run = async (status: ZupplerIngestResult["status"], at: number, hotN = 4, mode: PollMode = "live", quiet?: "slow_run") => {
    const { store } = memStore(mode, []);
    store.hotOrders = async (n) => Array.from({ length: hotN }, (_, i) => ({ uuid: U(i), dueAt: new Date(n + M).toISOString(), rereadAt: null, status: "accepted", driverStatus: null, cancelled: false }));
    store.lateOrders = async (n) => Array.from({ length: 20 }, (_, i) => ({ uuid: U(100 + i), dueAt: new Date(n - 30 * H).toISOString(), rereadAt: null }));
    const ing = ingestSpy(status);
    const sum = await runPoll({ store, source: limited, ingest: ing.ingest, now: () => at, ...(quiet ? { quiet: async () => quiet } : {}) }, { maxSweeps: 3 });
    return { calls: ing.calls, sum };
  };
  const five = await run("duplicate", NOW);
  assert.equal(five.sum.sweeps.length, 1, "still one search a run");
  assert.deepEqual(five.calls.slice(0, 5), [U(0), U(1), U(2), U(3), U(100)]);
  assert.equal(five.calls.length, 10);
  assert.equal((await run("duplicate", NOW + M)).calls.length, 4, "hot only between");
  assert.equal((await run("duplicate", NOW, 30)).calls.length, 10);
  assert.equal((await run("error", NOW)).calls.length, 1, "orders can't be read either: leave the host alone");
  assert.equal((await run("duplicate", NOW, 4, "shadow")).calls.length, 0);
  assert.equal((await run("duplicate", NOW, 4, "live", "slow_run")).calls.length, 0);
});

t("a total change whose load fails is tried again on the next sweep", async () => {
  const { s, store } = memStore("live", [U(1)], T0);
  const run = (status: ZupplerIngestResult["status"], total: number) => {
    const ing = ingestSpy(status);
    return runPoll({ store, source: source([hit(1, { total })], false), ingest: ing.ingest, now: () => T0 }, { maxSweeps: 1 }).then(() => ing.calls.length);
  };
  assert.equal(await run("duplicate", 3918), 0, "first sight");
  assert.equal(await run("error", 5674), 1);
  assert.equal(s.seen.get(U(1))!.last_total, 3918);
  assert.equal(await run("updated", 5674), 1);
  assert.equal(await run("updated", 5674), 0);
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
