/**
 * EA1 (docs/briefs/2026-12-04-equipment-accuracy.md): the bridge counts a
 * signed-in PFD Partner phone as an alert device, lists it as a destination,
 * and records where an order was acknowledged (accepted_via, migration 078).
 *
 * The health-check wording is tested in test-heartbeat.ts and
 * test-app-delivery.ts; this file covers the pure helpers and the shapes the
 * CRM reads.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { acceptedElsewhereAt, countByRestaurant } from "@/lib/health";
import { rosterDestinations } from "@/lib/crm-roster";
import { ACCEPTED_VIA, acceptedViaOf, shapeOrderRow, type OrderRowInput } from "@/lib/crm-orders";

let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL ${name}\n       ${(e as Error).message}`);
  }
}
const src = (p: string) => readFileSync(p, "utf8");

console.log("phones per restaurant:");

test("counts app_push_tokens rows per restaurant, and skips rows with none", () => {
  const m = countByRestaurant([{ restaurant_id: "a" }, { restaurant_id: "b" }, { restaurant_id: "b" }, { restaurant_id: null }]);
  assert.equal(m.get("a"), 1);
  assert.equal(m.get("b"), 2);
  assert.equal(m.has("c"), false, "a restaurant with no phone is absent, so has() reads as 'no phone'");
  assert.equal(m.size, 2);
});

console.log("\nacknowledged somewhere other than the tablet:");

const SINCE = "2026-12-04T10:00:00.000Z";
test("an acknowledgement in PFD Partner or on a box inside the window counts; the newest wins", () => {
  assert.equal(
    acceptedElsewhereAt(
      [
        { accepted_at: "2026-12-04T10:05:00.000Z", accepted_via: "box" },
        { accepted_at: "2026-12-04T10:20:00.000Z", accepted_via: "partner_app" },
        { accepted_at: "2026-12-04T10:30:00.000Z", accepted_via: "tablet" },
      ],
      SINCE
    ),
    "2026-12-04T10:20:00.000Z"
  );
});

test("tablet, Eatabit, unknown and pre-078 (null) acknowledgements do not count", () => {
  assert.equal(
    acceptedElsewhereAt(
      [
        { accepted_at: "2026-12-04T10:30:00.000Z", accepted_via: "tablet" },
        { accepted_at: "2026-12-04T10:30:00.000Z", accepted_via: "printer" },
        { accepted_at: "2026-12-04T10:30:00.000Z", accepted_via: null },
        { accepted_at: "2026-12-04T10:30:00.000Z" },
        { accepted_at: null, accepted_via: "partner_app" },
      ],
      SINCE
    ),
    null
  );
});

test("one from before the window does not count", () => {
  assert.equal(acceptedElsewhereAt([{ accepted_at: "2026-12-04T09:59:00.000Z", accepted_via: "partner_app" }], SINCE), null);
});

console.log("\nroster destinations:");

test("a signed-in phone adds partner_app after the existing destinations", () => {
  assert.deepEqual(rosterDestinations(["app"], 2), ["app", "partner_app"]);
  assert.deepEqual(rosterDestinations(["printer", "app"], 1), ["printer", "app", "partner_app"]);
});

test("a restaurant with only a phone is no longer 'nowhere to receive'", () => {
  assert.deepEqual(rosterDestinations([], 1), ["partner_app"]);
});

test("no phone: unchanged, and the input is not mutated", () => {
  const base = ["printer"];
  const out = rosterDestinations(base, 0);
  assert.deepEqual(out, ["printer"]);
  out.push("x");
  assert.deepEqual(base, ["printer"]);
});

test("the roster uses it with the phone count", () => {
  assert.match(src("lib/crm-roster.ts"), /destinations:\s*rosterDestinations\(/);
});

console.log("\naccepted_via (migration 078):");

test("the migration's CHECK and the feed's set agree", () => {
  const sql = src("db/migrations/078_order_accepted_via.sql");
  const m = sql.match(/check\s*\(\s*accepted_via\s+in\s*\(([^)]*)\)\s*\)/i);
  assert.ok(m, "078 has a CHECK on accepted_via");
  const fromSql = m![1]!.split(",").map((s) => s.trim().replace(/'/g, ""));
  assert.deepEqual([...fromSql].sort(), [...ACCEPTED_VIA].sort());
});

test("acceptedViaOf passes the known values and nulls anything else", () => {
  for (const v of ACCEPTED_VIA) assert.equal(acceptedViaOf(v), v);
  assert.equal(acceptedViaOf(null), null);
  assert.equal(acceptedViaOf(undefined), null);
  assert.equal(acceptedViaOf("kiosk"), null);
  assert.equal(acceptedViaOf(3), null);
});

const order = (over: Partial<OrderRowInput> = {}): OrderRowInput =>
  ({
    id: "o1",
    order_number: "1001",
    source: "zuppler",
    status: "new",
    restaurant_id: "r1",
    received_at: "2026-12-04T10:00:00.000Z",
    opened_at: null,
    accepted_at: "2026-12-04T10:02:00.000Z",
    customer_name: "Test",
    items: [],
    customer_total: 10,
    ...over,
  }) as OrderRowInput;
const R1 = { id: "r1", crm_restaurant_id: "acct-1", name: "Willie Mae's", prep_minutes: 25, print_method: "printer", app_expected: true, has_active_printer: true };
const NOW = Date.parse("2026-12-04T10:10:00.000Z");

test("the CRM orders feed carries accepted_via", () => {
  assert.equal(shapeOrderRow(order({ accepted_via: "partner_app" }), R1 as any, [], NOW).accepted_via, "partner_app");
  assert.equal(shapeOrderRow(order({ accepted_via: "box" }), R1 as any, [], NOW).accepted_via, "box");
});

test("a row read before 078 (no column) or not yet acknowledged reads null", () => {
  assert.equal(shapeOrderRow(order(), R1 as any, [], NOW).accepted_via, null);
  assert.equal(shapeOrderRow(order({ accepted_at: null, accepted_via: null }), R1 as any, [], NOW).accepted_via, null);
});

test("the feed selects the column", () => {
  assert.match(src("lib/crm-orders-data.ts"), /accepted_at, accepted_via,/);
});

console.log("\nwriters stamp it once, where the acknowledgement happened:");

test("the accept route stamps partner_app for a Bearer session, tablet for a cookie", () => {
  const route = src("app/api/orders/[id]/route.ts");
  assert.match(route, /bearerToken\(req\.headers\.get\("authorization"\)\)\s*\?\s*"partner_app"\s*:\s*"tablet"/);
  assert.match(route, /accepted_at: now, accepted_via: via/);
  assert.match(route, /update\.accepted_via = via/);
});

test("GOT IT on a box stamps box; Eatabit PRINT stamps printer only on first acknowledgement", () => {
  assert.match(src("lib/orderbox-server.ts"), /accepted_at: now, accepted_via: "box"/);
  assert.match(src("app/api/print/epson/route.ts"), /order\.accepted_at \? \{\} : \{ accepted_via: "printer" \}/);
});

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall EA1 tests passed");
