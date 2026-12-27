/**
 * An order must never sit without a ticket, or an alert without a reader, in
 * silence (2026-12-21). Runs the real ingest, sweep, snapshot and monitor
 * route against a fake PostgREST behind global fetch: no network, no database.
 */
import assert from "node:assert/strict";
import { ingestOrder, queueIngestTickets } from "@/lib/canonical";
import { releaseAdvanceOrders } from "@/lib/advance-hold";
import { ADVANCE_RELEASE_STALE_MS, releaseStillWanted } from "@/lib/advance-order";
import { collectSnapshot, evaluateHealth, missingTicketOrders, readPages, type HealthIssue } from "@/lib/health";
import { kitchenAlerts } from "@/lib/kitchen-alerts";
import { composeWebhookAlert, deliveredIssues } from "@/lib/alerts";

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}

const M = 60_000;
const H = 60 * M;

// --- the fake PostgREST ------------------------------------------------------
interface Call { method: string; table: string; q: URLSearchParams; body: any; prefer: string }
type Reply = { status?: number; body?: any } | undefined;
const HOOK = "https://hooks.test/alerts";
let calls: Call[] = [];
let posts: string[] = [];
let hookStatus = 200;
let handler: (c: Call) => Reply = () => undefined;
let uninvited: string[] = [];

for (const k of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER", "ALERT_SMS_TO", "ALERT_SMS_ENABLED", "ALERT_WEBHOOK_URL", "ADVANCE_HOLD_MINUTES"]) delete process.env[k];
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.test";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-test";
process.env.CRON_SECRET = "cron-test";

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  if (url.href === HOOK) {
    posts.push(JSON.parse(init.body).text);
    return new Response("", { status: hookStatus });
  }
  if (url.host !== "db.test") {
    uninvited.push(url.host);
    throw new Error(`test reached ${url.host}`);
  }
  const headers = new Headers(init.headers);
  const c: Call = {
    method: init.method ?? "GET",
    table: url.pathname.replace("/rest/v1/", ""),
    q: url.searchParams,
    body: init.body ? JSON.parse(init.body) : null,
    prefer: headers.get("prefer") ?? "",
  };
  calls.push(c);
  const r = handler(c) ?? {};
  // .single() / .maybeSingle() on a write asks for one object.
  const one = (headers.get("accept") ?? "").includes("vnd.pgrst.object");
  const body = r.body !== undefined ? r.body : one ? null : [];
  return new Response(JSON.stringify(body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const reset = (h: typeof handler = () => undefined) => { calls = []; posts = []; hookStatus = 200; handler = h; };
// Not 503: supabase-js retries that one by itself on a read.
const down = { status: 500, body: { message: "database is restarting", code: "57P03" } };
const quiet = async <T>(fn: () => Promise<T>): Promise<{ value: T; errors: string[] }> => {
  const { error, log } = console;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  console.log = () => {};
  try { return { value: await fn(), errors }; } finally { console.error = error; console.log = log; }
};

// --- fixtures ------------------------------------------------------------------
const NOW = Date.parse("2026-12-21T18:00:00Z");
const at = (ms: number) => new Date(ms).toISOString();
const R = { id: "r1", name: "Test Diner", print_method: "printer" };
const D = { restaurant_id: "r1", is_active: true, created_at: at(NOW - 90 * 24 * H) };
const order = (over: Record<string, unknown> = {}) => ({
  id: "o1", order_number: "1200", source: "zuppler", status: "new", restaurant_id: "r1",
  received_at: at(NOW - 5 * M), created_at: at(NOW - 5 * M), updated_at: at(NOW - 5 * M),
  due_time: null, kitchen_hold_until: null, printed_at: null, cancelled_at: null, completed_at: null,
  customer_name: "Ann", customer_total: 20, print_jobs: [], ...over,
});
const missing = (o: Record<string, unknown> = {}, r: any = R, d: any[] = [D]) => missingTicketOrders([order(o)], [r], d, NOW, 60).map((x) => x.id);
const emptySnapshot = async () => { reset(); return (await quiet(collectSnapshot)).value; };

async function main() {
  console.log("queueing the ticket at ingest:");

  const phone = { source: "phone" as const, externalId: "x1", restaurantId: "r1", orderNumber: "P-1", items: [] };
  const world = (over: (c: Call) => Reply) => (c: Call): Reply => {
    const special = over(c);
    if (special) return special;
    if (c.table === "orders" && c.method === "POST") return { status: 201, body: { id: "o1", order_number: "P-1", restaurant_id: "r1" } };
    if (c.table === "restaurants") return { body: [{ ...R, app_expected: false }] };
    if (c.table === "print_devices") return { body: [{ id: "d1" }, { id: "d2" }] };
    return undefined;
  };
  const jobWrites = () => calls.filter((c) => c.table === "print_jobs" && c.method === "POST");

  await test("a normal order queues one job per printer, once, and never overwrites one that is there", async () => {
    reset(world(() => undefined));
    const { value, errors } = await quiet(() => ingestOrder(phone));
    assert.equal(value.status, "created");
    assert.equal(jobWrites().length, 1);
    assert.deepEqual(jobWrites()[0]!.body, [
      { order_id: "o1", device_id: "d1", queued_by: "ingest" },
      { order_id: "o1", device_id: "d2", queued_by: "ingest" },
    ]);
    assert.match(jobWrites()[0]!.prefer, /resolution=ignore-duplicates/);
    assert.equal(jobWrites()[0]!.q.get("on_conflict"), "order_id,device_id");
    assert.deepEqual(errors.filter((e) => /ticket delivery/.test(e)), []);
  });

  await test("a printer lookup or a job insert that fails once is retried and the ticket goes out", async () => {
    for (const table of ["print_devices", "print_jobs"]) {
      let failed = false;
      reset(world((c) => (c.table === table && !failed ? ((failed = true), down) : undefined)));
      const { value, errors } = await quiet(() => ingestOrder(phone));
      assert.equal(value.status, "created");
      assert.ok(failed);
      assert.equal(jobWrites().length, table === "print_jobs" ? 2 : 1, table);
      assert.deepEqual(errors.filter((e) => /ticket delivery/.test(e)), [], table);
    }
  });

  await test("failing twice is an error naming the order, never a silent success - and the order still ingests", async () => {
    for (const [table, what] of [["print_devices", "printer lookup"], ["print_jobs", "print job insert"]] as const) {
      reset(world((c) => (c.table === table ? down : undefined)));
      const { value, errors } = await quiet(() => ingestOrder(phone));
      assert.equal(value.status, "created");
      const line = errors.find((e) => /ticket delivery FAILED/.test(e));
      assert.ok(line, `${table} must be loud`);
      assert.match(line!, /o1/);
      assert.match(line!, new RegExp(`${what} failed twice`));
      assert.equal(calls.filter((c) => c.table === table).length, 2, "one retry, not a loop");
    }
  });

  await test("a client that throws is treated the same, and no printer is not an error", async () => {
    const throwing = { from: () => { throw new Error("socket hang up"); } };
    await assert.rejects(queueIngestTickets(throwing, "o1", "r1", 0), /printer lookup failed twice: socket hang up/);
    reset(world((c) => (c.table === "print_devices" ? { body: [] } : undefined)));
    await quiet(() => ingestOrder(phone));
    assert.equal(jobWrites().length, 0);
  });

  console.log("\nthe monitor's check for an order with no ticket:");

  await test("a live order at a printer restaurant with no job is found after two minutes", () => {
    assert.deepEqual(missing(), ["o1"]);
    assert.deepEqual(missing({ received_at: at(NOW - 1 * M), created_at: at(NOW - 1 * M) }), [], "still being ingested");
    assert.deepEqual(missing({ print_jobs: [{ device_id: null, delivery: "app" }] }), ["o1"], "a tablet alert is not a ticket");
  });

  await test("quiet when a ticket exists in any state, or was emailed or printed", () => {
    assert.deepEqual(missing({ print_jobs: [{ device_id: "d1", delivery: "epson" }] }), []);
    assert.deepEqual(missing({ print_jobs: [{ device_id: null, delivery: "email" }] }), []);
    assert.deepEqual(missing({ printed_at: at(NOW - 4 * M) }), [], "its printer was deleted since, and its job with it");
  });

  await test("quiet for email-only, tablet-only and unknown restaurants", () => {
    assert.deepEqual(missing({}, { ...R, print_method: "email" }), []);
    assert.deepEqual(missing({}, R, []), []);
    assert.deepEqual(missing({}, R, [{ ...D, is_active: false }]), []);
    assert.deepEqual(missing({}, { ...R, id: "other" }), [], "restaurants could not be read");
  });

  await test("quiet for cancelled, completed and test orders", () => {
    for (const o of [{ status: "cancelled" }, { status: "completed" }, { cancelled_at: at(NOW) }, { completed_at: at(NOW) }, { source: "test" }, { order_number: "TEST-ABC" }]) {
      assert.deepEqual(missing(o), [], JSON.stringify(o));
    }
  });

  await test("an advance order is quiet while held, and found if its release queued nothing", () => {
    const placed = { received_at: at(NOW - 5 * H), created_at: at(NOW - 5 * H) };
    assert.deepEqual(missing({ ...placed, due_time: at(NOW + 3 * H), kitchen_hold_until: at(NOW + 2 * H) }), [], "held");
    assert.deepEqual(missing({ ...placed, due_time: at(NOW + 3 * H), kitchen_hold_until: at(NOW - 30 * M) }), [], "due moved later: the paper follows the due time");
    assert.deepEqual(missing({ ...placed, due_time: at(NOW + 59 * M) }), [], "released a minute ago");
    assert.deepEqual(missing({ ...placed, due_time: at(NOW + 50 * M) }), ["o1"], "released ten minutes ago, no job");
    // Sent early by dispatch: the clock starts at the press.
    assert.deepEqual(missing({ ...placed, due_time: at(NOW + 5 * H), updated_at: at(NOW - 10_000) }), []);
    assert.deepEqual(missing({ ...placed, due_time: at(NOW + 5 * H), updated_at: at(NOW - 4 * M) }), ["o1"]);
  });

  await test("an order written late (ezCater, recovery) counts from when it was written", () => {
    const o = { source: "ezcater", received_at: at(NOW - 3 * 24 * H), due_time: at(NOW + 20 * H) };
    assert.deepEqual(missing({ ...o, created_at: at(NOW - 1 * M) }), []);
    assert.deepEqual(missing({ ...o, created_at: at(NOW - 6 * M) }), ["o1"]);
  });

  await test("no storm: older orders, and orders from before the printer was registered, stay quiet", () => {
    assert.deepEqual(missing({ received_at: at(NOW - 2 * H - M), created_at: at(NOW - 2 * H - M) }), []);
    assert.deepEqual(missing({}, R, [{ ...D, created_at: at(NOW - 3 * M) }]), []);
    assert.deepEqual(missing({}, R, [{ ...D, created_at: at(NOW - 3 * M) }, D]), ["o1"], "a second printer changes nothing");
  });

  await test("it reads as job_failed to the CRM and the tablet, and nothing can reprint it by itself", async () => {
    const snap = await emptySnapshot();
    const raise = (n: number) => evaluateHealth({ ...snap, ordersWithoutTicket: missingTicketOrders([order()], [R], [D], n, 60) }, new Date(n)).filter((i) => i.key.startsWith("job_failed:"));
    const [i] = raise(NOW);
    assert.equal(i!.key, "job_failed:no-ticket-o1");
    assert.equal(raise(NOW + 10 * M)[0]!.key, i!.key, "one alert however long it lasts");
    assert.equal(i!.severity, "critical");
    assert.equal(i!.restaurant_id, "r1");
    assert.equal(i!.order!.id, null, "the CRM auto-reprints a job_failed order it has the id of");
    assert.equal(i!.order!.order_number, "1200");
    assert.match(kitchenAlerts([i!], "r1")[0]!.detail, /Order 1200 did not print/);
  });

  console.log("\nwhat the snapshot reads:");

  await test("print jobs and unsent emails: 48 hours, newest first, by page; the check itself writes nothing", async () => {
    reset();
    const before = Date.now();
    await quiet(collectSnapshot);
    const jobReads = calls.filter((c) => c.table === "print_jobs");
    const open = jobReads.find((c) => (c.q.get("status") ?? "").startsWith("in."))!;
    const emails = jobReads.find((c) => c.q.get("delivery") === "eq.email")!;
    for (const c of [open, emails]) {
      const since = c.q.getAll("queued_at").find((v) => v.startsWith("gte."))!.slice(4);
      assert.ok(Math.abs(before - 48 * H - Date.parse(since)) < 5_000, "48 hours");
      assert.match(c.q.get("order")!, /^queued_at\.desc/);
      assert.equal(c.q.get("limit"), "1000");
    }
    assert.deepEqual(calls.filter((c) => !["GET", "HEAD"].includes(c.method) && !c.table.startsWith("rpc/")), []);
  });

  await test("a missing job travels from the database to an issue", async () => {
    const now = Date.now();
    const fresh = order({ received_at: at(now - 5 * M), created_at: at(now - 5 * M), updated_at: at(now - 5 * M) });
    reset((c) => {
      if (c.table === "orders" && (c.q.get("select") ?? "").includes("print_jobs(")) return { body: [fresh] };
      if (c.table === "restaurants") return { body: [{ ...R, is_active: true }] };
      if (c.table === "print_devices") return { body: [{ ...D, id: "d1", name: "P", last_seen_at: at(now) }] };
      return undefined;
    });
    const { value } = await quiet(collectSnapshot);
    assert.deepEqual(evaluateHealth(value, new Date(now)).map((i) => i.key).filter((k) => k.startsWith("job_failed")), ["job_failed:no-ticket-o1"]);
  });

  await test("readPages reads past the row cap, stops at its limit, and survives an error", async () => {
    const source = (total: number) => async (from: number, to: number) => ({ data: Array.from({ length: Math.max(0, Math.min(to + 1, total) - from) }, (_, i) => from + i), error: null });
    assert.equal((await readPages("rows", source(1500))).length, 1500);
    const { value, errors } = await quiet(() => readPages("rows", source(9000)));
    assert.equal(value.length, 5000);
    assert.match(errors[0]!, /more than 5000 rows/);
    const bad = await quiet(() => readPages("rows", async (from) => (from ? { data: null, error: { message: "boom" } } : { data: Array(1000).fill(1), error: null })));
    assert.equal(bad.value.length, 1000);
    assert.match(bad.errors[0]!, /boom/);
  });

  console.log("\nreleased advance orders waiting for a printer:");

  await test("the sweep keeps both its own jobs and dispatch's alive, and leaves long-finished meals alone", async () => {
    reset((c) =>
      c.table === "print_jobs" && c.method === "GET" && c.q.get("queued_by")
        ? { body: [{ id: "sweep", orders: { due_time: at(NOW + 30 * M) } }, { id: "crm", orders: { due_time: at(NOW + 9 * H) } }, { id: "nodue", orders: null }, { id: "last-week", orders: { due_time: at(NOW - 7 * 24 * H) } }] }
        : undefined
    );
    const { value } = await quiet(() => releaseAdvanceOrders(NOW, 60));
    const read = calls.find((c) => c.table === "print_jobs" && c.method === "GET")!;
    const pattern = read.q.get("queued_by")!;
    assert.equal(pattern, "like.advance_release%");
    const like = new RegExp(`^${pattern.slice(5).replace(/_/g, ".").replace("%", ".*")}$`);
    assert.ok(like.test("advance_release") && like.test("advance_release:crm:someone@example.com"));
    assert.ok(!like.test("ingest") && !like.test("reprint:crm:someone@example.com"));
    const stamp = calls.find((c) => c.table === "print_jobs" && c.method === "PATCH")!;
    assert.equal(stamp.q.get("id"), "in.(sweep,crm,nodue)");
    assert.deepEqual(stamp.body, { manual_reprint_at: at(NOW) });
    assert.equal(value.restamped, 3);
  });

  await test("a released ticket is wanted until two hours past its due time", () => {
    assert.equal(releaseStillWanted(at(NOW - ADVANCE_RELEASE_STALE_MS), NOW), true);
    assert.equal(releaseStillWanted(at(NOW - ADVANCE_RELEASE_STALE_MS - 1), NOW), false);
    assert.equal(releaseStillWanted(null, NOW), true);
  });

  console.log("\nan alert is delivered only when it was:");

  const issue = (n: number, severity: "critical" | "warning" = "critical", detail = "d"): HealthIssue => ({ key: `k${n}`, severity, title: `T${n}`, detail });
  const keys = (l: HealthIssue[]) => l.map((i) => i.key);
  const off = { configured: false, sent: 0 };

  await test("webhook result, texts and no channel at all", () => {
    const l = [issue(1), issue(2, "warning")];
    const hook = (ok: boolean, included = l) => ({ configured: true, ok, included });
    const none = { configured: false, ok: false, included: l };
    assert.deepEqual(keys(deliveredIssues(l, hook(true), off)), ["k1", "k2"]);
    assert.deepEqual(keys(deliveredIssues(l, hook(false), off)), [], "a failed post is not a delivery");
    assert.deepEqual(keys(deliveredIssues(l, hook(true, [l[0]!]), off)), ["k1"], "only what the message named");
    assert.deepEqual(keys(deliveredIssues(l, none, off)), ["k1", "k2"], "nothing to retry towards");
    assert.deepEqual(keys(deliveredIssues(l, hook(false), { configured: true, sent: 1 })), ["k1"], "a text carries criticals only");
    assert.deepEqual(keys(deliveredIssues(l, none, { configured: true, sent: 0 })), ["k2"], "a warning has no text to wait for");
  });

  await test("a big batch goes out in messages small enough to be accepted, and says what is left", () => {
    const l = Array.from({ length: 60 }, (_, n) => issue(n, "critical", "x".repeat(200)));
    const first = composeWebhookAlert(l);
    assert.ok(first.text.length <= 1900 && first.included.length > 1 && first.included.length < 60);
    assert.match(first.text, new RegExp(`\\+${60 - first.included.length} more to follow`));
    const huge = composeWebhookAlert([issue(1, "critical", "y".repeat(9000))]);
    assert.ok(huge.text.length <= 1900 && huge.included.length === 1, "one long issue still goes");
  });

  await test("the monitor route: a failed webhook leaves the alert unstamped and the next run tries again; texts stay off", async () => {
    const { GET } = await import("@/app/api/monitor/check/route");
    const { NextRequest } = await import("next/server");
    process.env.ALERT_WEBHOOK_URL = HOOK;
    // Fully configured texts, still paused: nothing may reach Twilio.
    Object.assign(process.env, { TWILIO_ACCOUNT_SID: "ACx", TWILIO_AUTH_TOKEN: "t", TWILIO_FROM_NUMBER: "+15550000000", ALERT_SMS_TO: "+15551234567" });
    const store = new Map<string, any>();
    const db = (c: Call): Reply => {
      if (c.table === "restaurants") return { body: [{ ...R, is_active: true, printer_expected: true }] };
      if (c.table !== "monitor_alerts") return undefined;
      if (c.method === "POST") for (const r of c.body) store.set(r.key, { ...store.get(r.key), ...r });
      else if (c.method === "PATCH") {
        for (const k of c.q.get("key")!.slice(4, -1).split(",").map((x) => x.replace(/"/g, ""))) store.set(k, { ...store.get(k), ...c.body });
      } else return { body: [...store.values()].filter((r) => !r.resolved_at) };
      return undefined;
    };
    const run = async (status: number) => {
      reset(db);
      hookStatus = status;
      const { value } = await quiet(() => GET(new NextRequest("https://app.test/api/monitor/check", { headers: { authorization: "Bearer cron-test" } })));
      return value.json();
    };
    const key = "restaurant_no_device:r1";
    const one = await run(500);
    assert.equal(one.channels.webhook_ok, false);
    assert.equal(store.get(key).notified_at, null, "not stamped");
    const two = await run(200);
    assert.equal(posts.length, 1, "tried again");
    assert.match(posts[0]!, /No printer: Test Diner/);
    assert.equal(two.channels.webhook_ok, true);
    assert.ok(store.get(key).notified_at);
    const three = await run(200);
    assert.equal(three.new, 0);
    assert.equal(posts.length, 0, "told once");
    assert.equal(three.channels.sms, false);
    assert.deepEqual(uninvited, [], "nothing outside the fake was contacted");
  });

  console.log(process.exitCode ? "\nSOME TESTS FAILED" : `\nAll assertions passed (${passed} checks).`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
