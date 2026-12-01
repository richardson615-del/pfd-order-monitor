/**
 * ZA8 (docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA8): push,
 * first-class. Receiver answers with no outbound call; the async worker
 * ingests once; push + pull of one uuid stay one row with first_seen_via set
 * once; the scoreboard; the queue-stuck and push-silent issues. Fakes only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  drainPushQueue,
  parsePushMode,
  receivePush,
  runPushWorker,
  scoreboard,
  PUSH_MAX_ATTEMPTS,
  type PushStore,
  type QueueRow,
} from "../lib/zuppler-push";
import { zupplerApiIssues, type ZupplerApiHealth } from "../lib/zuppler-health";
import type { ZupplerIngestResult } from "../lib/zuppler-ingest";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const T0 = Date.parse("2026-12-01T18:00:00Z");
const U = "7be85faf-0000-4000-8000-000000000001";
const iso = (ms: number) => new Date(ms).toISOString();

function memQueue() {
  const rows: (QueueRow & { status: string; not_before: number; result?: string | null; error?: string | null })[] = [];
  const receipts: any[] = [];
  let next = 1;
  const store: PushStore = {
    async claim(_o, limit) {
      const due = rows.filter((r) => r.status === "pending" && r.not_before <= T0 + 10 ** 9).slice(0, limit);
      due.forEach((r) => r.attempts++);
      return due.map((r) => ({ ...r }));
    },
    async finish(id, p) {
      const r = rows.find((x) => x.id === id)!;
      r.status = p.status;
      if (p.result !== undefined) r.result = p.result;
      r.error = p.error ?? null;
      if (p.notBefore) r.not_before = Date.parse(p.notBefore) + 10 ** 10; // park retries beyond this test's claims
    },
    async receipt(r) {
      receipts.push(r);
    },
  };
  const enqueue = async (d: { orderUuid: string; rawBody: string; userAgent: string | null }) => {
    rows.push({ id: next, received_at: iso(T0), order_uuid: d.orderUuid, raw_body: d.rawBody, user_agent: d.userAgent, attempts: 0, status: "pending", not_before: T0 });
    return next++;
  };
  return { rows, receipts, store, enqueue };
}

/** A fake ingest with the real dedupe: one row per uuid, first_seen_via set once. */
function fakeOrders() {
  const orders = new Map<string, { id: string; first_seen_via: string }>();
  const calls: string[] = [];
  const ingest = async (uuid: string, opts: { firstSeenVia?: string } = {}): Promise<ZupplerIngestResult> => {
    calls.push(uuid);
    const had = orders.get(uuid);
    if (had) return { status: "duplicate", orderId: had.id } as ZupplerIngestResult;
    orders.set(uuid, { id: `row-${orders.size + 1}`, first_seen_via: opts.firstSeenVia ?? "?" });
    return { status: "created", orderId: `row-${orders.size}` } as ZupplerIngestResult;
  };
  return { orders, calls, ingest };
}

t("push mode: only 'async' turns async on; anything else is sync (today's behaviour)", () => {
  assert.equal(parsePushMode("async"), "async");
  assert.equal(parsePushMode(" ASYNC "), "async");
  for (const v of [undefined, null, "", "live", "sync"]) assert.equal(parsePushMode(v), "sync");
});

t("receiver in async mode queues and answers with zero outbound calls", async () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches++;
    throw new Error("no network in the receiver");
  }) as any;
  try {
    const q = memQueue();
    const r = await receivePush({ orderUuid: U, rawBody: `{"order_uuid":"${U}"}`, userAgent: "Zuppler" }, { mode: "async", enqueue: q.enqueue });
    assert.deepEqual(r, { action: "queued", queueId: 1 });
    assert.equal(q.rows.length, 1);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

t("receiver: sync mode, or a failed queue insert, falls back to the in-request ingest (never drops)", async () => {
  assert.deepEqual(await receivePush({ orderUuid: U, rawBody: "{}", userAgent: null }, { mode: "sync", enqueue: async () => 1 }), { action: "sync", reason: "mode" });
  assert.deepEqual(await receivePush({ orderUuid: U, rawBody: "{}", userAgent: null }, { mode: "async", enqueue: async () => null }), { action: "sync", reason: "enqueue_failed" });
  assert.deepEqual(
    await receivePush({ orderUuid: U, rawBody: "{}", userAgent: null }, { mode: "async", enqueue: async () => { throw new Error("db down"); } }),
    { action: "sync", reason: "enqueue_failed" }
  );
});

t("worker ingests a queued delivery once, records one receipt at the delivery's arrival time", async () => {
  const q = memQueue();
  const o = fakeOrders();
  await q.enqueue({ orderUuid: U, rawBody: "{}", userAgent: "Zuppler" });
  const s1 = await drainPushQueue({ store: q.store, ingest: o.ingest, owner: "w1", now: () => T0 + 4000 });
  const s2 = await drainPushQueue({ store: q.store, ingest: o.ingest, owner: "w2", now: () => T0 + 8000 });
  assert.deepEqual(s1, { claimed: 1, done: 1, retried: 0, failed: 0 });
  assert.equal(s2.claimed, 0, "a done row is never claimed again");
  assert.deepEqual(o.calls, [U]);
  assert.equal(q.receipts.length, 1);
  assert.equal(q.receipts[0].status, "created");
  assert.equal(q.receipts[0].receivedAt, iso(T0));
  assert.match(q.receipts[0].detail, /async: ingested 4s after delivery, attempt 1/);
  assert.equal(o.orders.get(U)!.first_seen_via, "webhook");
});

t("push + pull of the same uuid: one row, first_seen_via set once by whoever was first", async () => {
  const o = fakeOrders();
  await o.ingest(U, { firstSeenVia: "api" }); // the poller got there first
  const q = memQueue();
  await q.enqueue({ orderUuid: U, rawBody: "{}", userAgent: null });
  await drainPushQueue({ store: q.store, ingest: o.ingest, owner: "w", now: () => T0 });
  assert.equal(o.orders.size, 1);
  assert.equal(o.orders.get(U)!.first_seen_via, "api");
  assert.equal(q.receipts[0].status, "duplicate");
});

t("worker: a transient error retries with no receipt; the last attempt fails with one ingest_error receipt", async () => {
  const q = memQueue();
  await q.enqueue({ orderUuid: U, rawBody: "{}", userAgent: null });
  const failing = async () => ({ status: "error", error: "LoadOrder answered 503" }) as ZupplerIngestResult;
  const s = await drainPushQueue({ store: q.store, ingest: failing, owner: "w", now: () => T0 });
  assert.deepEqual(s, { claimed: 1, done: 0, retried: 1, failed: 0 });
  assert.equal(q.receipts.length, 0);
  assert.equal(q.rows[0].status, "pending");
  q.rows[0].not_before = T0;
  q.rows[0].attempts = PUSH_MAX_ATTEMPTS - 1;
  const s2 = await drainPushQueue({ store: q.store, ingest: failing, owner: "w", now: () => T0 });
  assert.equal(s2.failed, 1);
  assert.equal(q.rows[0].status, "failed");
  assert.equal(q.receipts.length, 1);
  assert.equal(q.receipts[0].status, "ingest_error");
});

t("worker loop drains repeatedly inside its budget and stops", async () => {
  const q = memQueue();
  const o = fakeOrders();
  let clock = T0;
  let sleeps = 0;
  const r = await runPushWorker(
    { store: q.store, ingest: o.ingest, owner: "w", now: () => clock, sleep: async (ms) => { sleeps++; clock += ms; if (sleeps === 2) await q.enqueue({ orderUuid: U, rawBody: "{}", userAgent: null }); } },
    { budgetMs: 20_000, idleMs: 3_000 }
  );
  assert.ok(r.drains >= 3 && r.drains <= 7, `drains ${r.drains}`);
  assert.equal(r.done, 1, "a delivery queued mid-loop is picked up in the same call");
});

t("scoreboard: winner per order by timestamp, median signed gap, a Daily-brief line", () => {
  const rows = [
    { uuid: "a", firstSeenVia: "webhook", pushAt: iso(T0 + 600_000), pullAt: iso(T0) }, // pull 10 min earlier
    { uuid: "b", firstSeenVia: "api", pushAt: iso(T0 + 1_200_000), pullAt: iso(T0) }, // pull 20 min earlier
    { uuid: "c", firstSeenVia: "webhook", pushAt: iso(T0), pullAt: iso(T0 + 30_000) }, // push 30 s earlier
    { uuid: "d", firstSeenVia: "api", pushAt: null, pullAt: iso(T0) },
    { uuid: "e", firstSeenVia: "email", pushAt: null, pullAt: null },
  ];
  const s = scoreboard(rows, 24);
  assert.equal(s.orders, 5);
  assert.equal(s.pushFirst, 1);
  assert.equal(s.pullFirst, 3);
  assert.equal(s.otherFirst, 1);
  assert.equal(s.bothSeen, 3);
  assert.equal(s.medianGapS, 600);
  assert.equal(s.line, "Zuppler push vs pull (24 h): 5 orders - push first 20%, pull first 60%, email/other 20%; median gap 10 min (pull earlier).");
  assert.equal(scoreboard([], 24).line, "Zuppler push vs pull (24 h): no Zuppler orders.");
});

const zBase = (over: Partial<ZupplerApiHealth> = {}): ZupplerApiHealth => ({
  mode: "shadow", configured: true, authFailures: 0, tokenExpiresAt: null, lastAuthError: null,
  lastSuccessAt: iso(T0), lastReconcileOkAt: iso(T0), lastFailure: null, missed: [], pushSilent: [], ...over,
});

t("queue stuck: a delivery pending 3 min is critical, in any poll mode (even off)", () => {
  const now = new Date(T0);
  const k = (z: ZupplerApiHealth) => zupplerApiIssues(z, now).map((i) => `${i.severity}:${i.key}`);
  assert.deepEqual(k(zBase({ pushQueue: { pending: 2, oldestAt: iso(T0 - 2.9 * 60_000), failed24h: 0 } })), []);
  assert.deepEqual(k(zBase({ pushQueue: { pending: 2, oldestAt: iso(T0 - 3 * 60_000), failed24h: 0 } })), ["critical:zuppler_push_queue_stuck"]);
  assert.deepEqual(k(zBase({ mode: "off", pushQueue: { pending: 1, oldestAt: iso(T0 - 10 * 60_000), failed24h: 0 } })), ["critical:zuppler_push_queue_stuck"]);
  assert.deepEqual(k(zBase({ pushQueue: { pending: 0, oldestAt: null, failed24h: 3 } })), []);
});

t("push silent: one deterministic key per restaurant, so the monitor opens one ticket and re-alerts at most daily", () => {
  const z = zBase({ pushSilent: [{ restaurant_id: "r1", restaurant_name: "Bellas", api_orders: 3 }] });
  const a = zupplerApiIssues(z, new Date(T0)).map((i) => i.key);
  const b = zupplerApiIssues(z, new Date(T0 + 3600_000)).map((i) => i.key);
  assert.deepEqual(a, ["zuppler_push_silent:r1"]);
  assert.deepEqual(a, b);
});

t("wiring: route queues before the in-request ingest; worker cron registered; migration seeds sync; contract + spec", () => {
  const route = src("app/api/ingest/zuppler/route.ts");
  const q = route.indexOf("const push = await receivePush(");
  const ingest = route.indexOf('await ingestZupplerOrderByUuid(orderUuid, { firstSeenVia: "webhook" })');
  assert.ok(q > 0 && ingest > q);
  assert.ok(route.indexOf("if (!unsigned) {") < q, "unsigned deliveries (verified by fetching) stay synchronous");
  assert.ok(src("vercel.json").includes('"/api/zuppler/push-worker"'));
  assert.ok(src("lib/cron-liveness.ts").includes('job: "zuppler_push_worker"'));
  const mig = src("db/migrations/073_zuppler_push_queue.sql");
  assert.ok(mig.includes("('zuppler_push_mode', 'sync', 'migration 073')"));
  assert.ok(mig.includes("for update skip locked"));
  const c = src("docs/crm-bridge-contract.md");
  for (const k of ["GET /api/crm/zuppler-scoreboard", "zuppler_push_queue_stuck", "zuppler_push_mode = 'async'"]) assert.ok(c.includes(k), k);
  assert.ok(src("docs/reference/zuppler-order-workflow.md").includes("placed → hold"));
  assert.ok(src("lib/expected-migrations.ts").includes("073_zuppler_push_queue.sql"));
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`\n${passed} assertions passed (zuppler push).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
