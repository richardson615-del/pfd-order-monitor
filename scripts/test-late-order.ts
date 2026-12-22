/**
 * ZP3: an order the poller finds long after it was placed is stored and
 * flagged, never printed or rung (lib/late-order.ts). The real ingest, release
 * sweep, Send to kitchen and Resend run against a small in-memory PostgREST
 * behind fetch - no network, no database.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { REVIEW_HOLD_UNTIL, heldForReview, isLateFirstSeen, parseLateOrderMinutes } from "../lib/late-order";
import { heldFromKitchen } from "../lib/advance-order";
import { ingestOrder, type CanonicalOrderInput } from "../lib/canonical";
import { releaseAdvanceOrders, sendOrderToKitchen } from "../lib/advance-hold";
import { resendOrder } from "../lib/order-resend";
import { runPoll, type PollStore, type SeenRow } from "../lib/zuppler-poll";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const M = 60_000;
const H = 60 * M;
const NOW = Date.now();
const at = (min: number) => new Date(NOW + min * M).toISOString();

// ---------- the rule ----------
const late = (placedMin: number, dueMin: number | null, over: Partial<Parameters<typeof isLateFirstSeen>[0]> = {}) =>
  isLateFirstSeen({ guard: { maxAgeMinutes: 90 }, now: NOW, placedAt: at(placedMin), dueTime: dueMin == null ? null : at(dueMin), windowMinutes: 60, ...over });

t("placed over 90 min ago is late; up to 90 is not", () => {
  assert.equal(late(-90, 10), false);
  assert.equal(late(-91, 10), true);
  assert.equal(late(-91, null), true, "ASAP");
  assert.equal(late(-600, -400), true);
  assert.equal(late(-1, 20), false);
});

t("a future order whose kitchen time is still ahead is not late, however old: 60 / 90 / 120 min before due", () => {
  assert.equal(late(-5 * 24 * 60, 24 * 60), false);
  assert.equal(late(-5 * 24 * 60, 61), false);
  assert.equal(late(-5 * 24 * 60, 60), true, "its kitchen time has passed: a person decides");
  assert.equal(late(-300, 100, { customerTotal: 180 }), false);
  assert.equal(late(-300, 100, { customerTotal: 300 }), true, "a $250+ order was due in the kitchen 2 h ahead");
  assert.equal(late(-300, 180, { windowMinutes: 0 }), false, "with the advance hold switched off a future order still prints");
});

t("an order that was unpaid when last seen counts from then; doubt about the placed time sends it", () => {
  assert.equal(late(-300, 10, { guard: { maxAgeMinutes: 90, notReadyAt: at(-5) } }), false);
  assert.equal(late(-300, 10, { guard: { maxAgeMinutes: 90, notReadyAt: at(-200) } }), true);
  assert.equal(late(0, 10, { placedAt: null }), false);
  assert.equal(late(0, 10, { placedAt: "not a time" }), false);
});

t("the limit is a setting: missing or junk is 90, 0 switches it off", () => {
  assert.deepEqual([undefined, null, "", "x", "-1", "0", "45", " 120 "].map(parseLateOrderMinutes), [90, 90, 90, 90, 90, 0, 45, 120]);
  assert.equal(late(-600, -400, { guard: { maxAgeMinutes: 0 } }), false);
  assert.equal(late(-60, 10, { guard: { maxAgeMinutes: 45 } }), true);
});

t("the mark reads as held on the tablet and is never taken for a real release time", () => {
  assert.equal(heldForReview({ kitchen_hold_until: REVIEW_HOLD_UNTIL }), true);
  assert.equal(heldForReview({ kitchen_hold_until: "9999-12-31T00:00:00+00:00" }), true, "as PostgREST returns it");
  assert.equal(heldFromKitchen({ kitchen_hold_until: REVIEW_HOLD_UNTIL }, NOW), true);
  for (const v of [null, undefined, at(300), "junk"]) assert.equal(heldForReview({ kitchen_hold_until: v }), false);
});

// ---------- a small PostgREST behind fetch ----------
process.env.NEXT_PUBLIC_SUPABASE_URL = "http://fake.localhost";
process.env.SUPABASE_SERVICE_ROLE_KEY = "placeholder";
let db: Record<string, any[]> = {};
let ids = 0;
const matches = (row: any, key: string, cond: string): boolean => {
  if (cond.startsWith("not.")) return !matches(row, key, cond.slice(4));
  const dot = cond.indexOf(".");
  const op = cond.slice(0, dot);
  const want = cond.slice(dot + 1);
  const have = row[key] ?? null;
  if (op === "eq") return String(have) === want;
  if (op === "neq") return have !== null && String(have) !== want;
  if (op === "is") return want === "null" ? have === null : String(have) === want;
  if (op === "in") return want.slice(1, -1).split(",").map((v) => v.replace(/"/g, "")).includes(String(have));
  if (op === "gte") return have !== null && Date.parse(have) >= Date.parse(want);
  if (op === "lte") return have !== null && Date.parse(have) <= Date.parse(want);
  throw new Error(`fake PostgREST: ${op} not supported`);
};
const NOT_FILTERS = new Set(["select", "order", "limit", "offset", "columns", "on_conflict"]);
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input));
  if (url.hostname !== "fake.localhost") throw new Error(`no other host may be called: ${url.hostname}`);
  const rows = (db[url.pathname.split("/").pop()!] ??= []);
  const method = init.method ?? "GET";
  let hit = rows.filter((r) => [...url.searchParams].every(([k, v]) => NOT_FILTERS.has(k) || matches(r, k, v)));
  if (method === "POST") {
    const body = JSON.parse(init.body);
    hit = (Array.isArray(body) ? body : [body]).map((r) => ({ id: `id-${++ids}`, created_at: new Date().toISOString(), ...r }));
    rows.push(...hit);
  } else if (method === "PATCH") hit.forEach((r) => Object.assign(r, JSON.parse(init.body)));
  const one = (new Headers(init.headers).get("accept") ?? "").includes("vnd.pgrst.object");
  if (one && hit.length !== 1) return new Response(JSON.stringify({ code: "PGRST116", message: "not one row", details: `The result contains ${hit.length} rows` }), { status: 406 });
  return new Response(JSON.stringify(one ? hit[0] : hit), { status: method === "POST" ? 201 : 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

/** One restaurant with a printer, a tablet and a POS that takes Zuppler orders. */
function reset() {
  db = {
    restaurants: [{ id: "r1", name: "Depot", print_method: "printer", app_expected: true }],
    print_devices: [{ id: "d1", name: "Epson", restaurant_id: "r1", is_active: true }],
    pos_connections: [{ id: "p1", restaurant_id: "r1", status: "connected", skip_zuppler_orders: false }],
  };
}
const order = (placedMin: number, dueMin: number | null, over: Partial<CanonicalOrderInput> = {}): CanonicalOrderInput => ({
  source: "zuppler",
  externalId: `u-${++ids}`,
  restaurantId: "r1",
  orderNumber: `N${ids}`,
  receivedAt: at(placedMin),
  dueTime: dueMin == null ? null : at(dueMin),
  items: [{ name: "Burger", price: "$9.00", modifiers: [] }],
  customerTotal: 20,
  firstSeenVia: "api",
  lateGuard: { maxAgeMinutes: 90 },
  ...over,
});
const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
  const real = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => undefined;
  try {
    return await fn();
  } finally {
    Object.assign(console, real);
  }
};
const paper = () => (db.print_jobs ?? []).filter((j) => j.device_id === "d1").length;
const rung = () => (db.print_jobs ?? []).filter((j) => j.delivery === "app").length;
const pos = () => (db.pos_pushes ?? []).length;
const sent = () => [paper(), rung(), pos()];

t("ingest: a late order is stored and goes nowhere - no paper, no tablet or app alert, no POS", async () => {
  reset();
  const r = await quietly(() => ingestOrder(order(-200, -80)));
  assert.equal(r.status, "created");
  assert.equal(r.heldForReview, true);
  assert.equal(db.orders.length, 1);
  assert.equal(db.orders[0].kitchen_hold_until, REVIEW_HOLD_UNTIL);
  assert.deepEqual(sent(), [0, 0, 0]);
});

t("ingest: the same order from the webhook (no guard), or one found in time, goes out exactly as before", async () => {
  for (const o of [order(-200, -80, { lateGuard: null, firstSeenVia: "webhook" }), order(-20, 30)]) {
    reset();
    const r = await quietly(() => ingestOrder(o));
    assert.equal(r.heldForReview, undefined);
    assert.equal(db.orders[0].kitchen_hold_until, null);
    assert.deepEqual(sent(), [1, 1, 1]);
  }
});

t("ingest: a future order placed yesterday is held to its normal time, then prints and rings by itself", async () => {
  reset();
  const r = await quietly(() => ingestOrder(order(-24 * 60, 5 * 60)));
  assert.equal(r.heldForReview, undefined);
  assert.equal(db.orders[0].kitchen_hold_until, at(4 * 60));
  assert.deepEqual(sent(), [0, 0, 1], "the POS gets a scheduled order at once, as before");
  await quietly(() => releaseAdvanceOrders(NOW + 4 * H - M, 60));
  assert.deepEqual(sent(), [0, 0, 1]);
  await quietly(() => releaseAdvanceOrders(NOW + 4 * H + M, 60));
  assert.deepEqual(sent(), [1, 1, 1]);
});

t("the minute release sweep never sends an order held for review", async () => {
  reset();
  await quietly(() => ingestOrder(order(-200, 30))); // due - received > 60 min: the sweep would take it for an advance order
  for (const m of [0, 1, 30, 100]) await quietly(() => releaseAdvanceOrders(NOW + m * M, 60));
  assert.deepEqual(sent(), [0, 0, 0]);
  assert.equal(db.orders[0].kitchen_hold_until, REVIEW_HOLD_UNTIL);
});

t("Send to kitchen by a person sends it everywhere, once", async () => {
  reset();
  await quietly(() => ingestOrder(order(-200, 30)));
  const id = db.orders[0].id;
  assert.equal((await quietly(() => sendOrderToKitchen(id, "advance_release:crm:x"))).sent, true);
  assert.deepEqual(sent(), [1, 1, 1]);
  assert.equal(db.orders[0].kitchen_hold_until, null);
  assert.equal((await quietly(() => sendOrderToKitchen(id, "advance_release:crm:x"))).sent, false);
  assert.deepEqual(sent(), [1, 1, 1]);
});

t("Resend by a person prints it and puts it on the tablet", async () => {
  reset();
  await quietly(() => ingestOrder(order(-200, 30)));
  await quietly(() => resendOrder({ ...db.orders[0] }, "dispatcher"));
  assert.equal(paper(), 1);
  assert.equal(pos(), 1);
  assert.equal(heldFromKitchen(db.orders[0], Date.now()), false);
});

// ---------- the poller ----------
t("the poller guards new orders only, with the configured minutes and when it last saw one unpaid", async () => {
  const seenAt = at(-3);
  const seen = (state: string) => ({ last_state: state, last_seen_at: seenAt, last_total: 1 }) as SeenRow;
  const hit = (uuid: string, total = 1) => ({ uuid, state: "confirmed", restaurantId: 1, orderAt: at(60), createdAt: at(-1), workflowId: null, workflowNodeId: null, orderType: null, total, channelId: null, paymentType: null });
  const guards = async (minutes?: number) => {
    const got: Record<string, unknown> = {};
    const store = {
      getMode: async () => "live",
      tryLease: async () => true,
      releaseLease: async () => undefined,
      getState: async () => ({ liveHighWater: NOW, lastReconcileAt: NOW }),
      setHighWater: async () => undefined,
      setReconciled: async () => undefined,
      mappedZupplerIds: async () => [1],
      existingOrders: async () => new Map([["known", { id: "k", cancelled: false }]]),
      getSeen: async () => new Map([["was-pending", seen("pending")], ["was-paid", seen("confirmed")], ["known", seen("confirmed")]]),
      upsertSeen: async () => undefined,
      recordRun: async () => undefined,
      ...(minutes == null ? {} : { lateOrderMinutes: async () => minutes }),
    } as unknown as PollStore;
    const source = { configured: () => true, load: async () => ({}), search: async () => ({ hits: [hit("new"), hit("was-pending"), hit("was-paid"), hit("known", 2)], calls: 1 }) };
    const r = await runPoll({ store, source, now: () => NOW, ingest: async (u, o) => ((got[u] = o.lateGuard), { status: "created", heldForReview: u === "new" }) }, { maxSweeps: 1 });
    assert.equal(r.sweeps[0].heldForReview, 1);
    return got;
  };
  assert.deepEqual(await guards(30), {
    new: { maxAgeMinutes: 30, notReadyAt: null },
    "was-pending": { maxAgeMinutes: 30, notReadyAt: seenAt },
    "was-paid": { maxAgeMinutes: 30, notReadyAt: null },
    known: undefined,
  });
  assert.deepEqual((await guards()).new, { maxAgeMinutes: 90, notReadyAt: null });
});

t("wiring: ingest passes the guard on; the webhook and email never set one; resend_app refuses a held order", () => {
  assert.ok(readFileSync("lib/zuppler-ingest.ts", "utf8").includes("lateGuard: opts.lateGuard ?? null"));
  for (const f of ["app/api/ingest/zuppler/route.ts", "app/api/gmail/poll/route.ts", "lib/zuppler-push.ts", "lib/zuppler-recover.ts"]) assert.ok(!readFileSync(f, "utf8").includes("lateGuard"), f);
  const route = readFileSync("app/api/crm/orders/[id]/actions/route.ts", "utf8");
  const refusal = route.indexOf('code: "held_for_review"');
  assert.ok(refusal > route.indexOf('if (action === "reprint")') && refusal < route.indexOf("await notifyRestaurant("));
  assert.ok(readFileSync("lib/health.ts", "utf8").includes("if (heldForReview(o)) continue;"), "one issue per order, not two");
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`\n${passed} assertions passed (late order).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
