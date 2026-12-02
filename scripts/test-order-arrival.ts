/**
 * AR1 (prs-crm QUEUE row 502, brief prs-crm docs/briefs/2026-11-28-order-arrival-record.md):
 * how and when every order reached the bridge - the fields the CRM's order drawer, Orders
 * list "+Nm" marker and board arrival timeline already read. Fake data only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { arrivalMinutes, LATE_ARRIVAL_MINUTES, orderArrival } from "../lib/order-arrival";
import { shapeOrderRow } from "../lib/crm-orders";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`  ok ${name}`);
};
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

t("the late threshold is the CRM's 10 minutes", () => assert.equal(LATE_ARRIVAL_MINUTES, 10));

t("the 7be85faf shape: placed 17:41:23, webhook 18:05:19, created 18:05:20 -> webhook, 23 min, late", () => {
  const a = orderArrival(
    { source: "zuppler", received_at: "2026-11-28T17:41:23Z", created_at: "2026-11-28T18:05:20Z", ingested_via: null },
    [{ received_at: "2026-11-28T18:05:19Z", status: "created" }]
  );
  assert.equal(a.via, "webhook");
  assert.equal(a.minutes_late, 23);
  assert.equal(a.late, true);
  assert.equal(a.webhook_at, "2026-11-28T18:05:19Z");
  assert.equal(a.webhook_status, "created");
  assert.equal(a.placed_at, "2026-11-28T17:41:23Z");
  assert.equal(a.reached_us_at, "2026-11-28T18:05:20Z");
});

t("a Zuppler order the email path made (no created receipt with the row) reads as email", () => {
  const z = { source: "zuppler", received_at: "2026-11-28T17:41:23Z", created_at: "2026-11-28T18:05:20Z" };
  assert.equal(orderArrival(z, []).via, "email");
  // A webhook that came on time and was refused, then the email made it: email, and the refusal shows.
  const refused = orderArrival(z, [{ received_at: "2026-11-28T17:41:30Z", status: "unmapped" }]);
  assert.equal(refused.via, "email");
  assert.equal(refused.webhook_at, "2026-11-28T17:41:30Z");
  assert.equal(refused.webhook_status, "unmapped");
  assert.equal(refused.minutes_late, 23, "a Zuppler order's received_at is Zuppler's placed time, whichever path");
  // A created receipt long after the row is not how it came.
  assert.equal(orderArrival(z, [{ received_at: "2026-11-28T18:20:00Z", status: "created" }]).via, "email");
});

t("an email-path order with an unmapped webhook at 17:41:30: via email, webhook shown, minutes null until AR2", () => {
  const a = orderArrival(
    { source: "email", received_at: "2026-11-28T18:05:00Z", created_at: "2026-11-28T18:05:01Z" },
    [{ received_at: "2026-11-28T17:41:30Z", status: "unmapped" }]
  );
  assert.equal(a.via, "email");
  assert.equal(a.webhook_at, "2026-11-28T17:41:30Z");
  assert.equal(a.webhook_status, "unmapped");
  assert.equal(a.minutes_late, null);
  assert.equal(a.late, false);
});

t("webhook_at is the earliest receipt, any status, whatever order they come in", () => {
  const a = orderArrival({ source: "zuppler", received_at: "2026-11-28T17:00:00Z", created_at: "2026-11-28T17:00:05Z" }, [
    { received_at: "2026-11-28T17:00:04Z", status: "created" },
    { received_at: "2026-11-28T16:59:59Z", status: "not_found" },
  ]);
  assert.equal(a.webhook_at, "2026-11-28T16:59:59Z");
  assert.equal(a.webhook_status, "not_found");
  assert.equal(a.via, "webhook");
  assert.equal(a.minutes_late, 0, "right away");
});

t("backfilled -> backfill, no minutes; phone and test -> crm; ezcater and ubereats keep their names", () => {
  const b = orderArrival({ source: "zuppler", received_at: "2026-09-01T17:00:00Z", created_at: "2026-09-20T10:00:00Z", ingested_via: "replay_backfill" }, []);
  assert.equal(b.via, "backfill");
  assert.equal(b.minutes_late, null);
  const at = { received_at: "2026-11-28T17:00:00Z", created_at: "2026-11-28T17:00:01Z" };
  assert.equal(orderArrival({ source: "phone", ...at }).via, "crm");
  assert.equal(orderArrival({ source: "test", ...at }).via, "crm");
  assert.equal(orderArrival({ source: "ezcater", ...at }).via, "ezcater");
  assert.equal(orderArrival({ source: "ubereats", ...at }).via, "ubereats");
});

t("minutes: floored, small skew is 0, beyond 2 min negative or over 24 h is null, unknown is null", () => {
  assert.equal(arrivalMinutes("2026-11-28T17:00:00Z", "2026-11-28T17:09:59Z"), 9);
  assert.equal(arrivalMinutes("2026-11-28T17:00:00Z", "2026-11-28T16:59:00Z"), 0);
  assert.equal(arrivalMinutes("2026-11-28T17:00:00Z", "2026-11-28T16:57:00Z"), null);
  assert.equal(arrivalMinutes("2026-11-28T17:00:00Z", "2026-11-29T17:00:01Z"), null);
  assert.equal(arrivalMinutes("2026-11-28T17:00:00Z", null), null);
  assert.equal(orderArrival({ source: "zuppler", received_at: "2026-11-28T17:00:00Z", created_at: "2026-11-28T16:50:00Z" }).minutes_late, null);
});

t("list rows carry reached_us_at and arrival_minutes; null minutes for an email-path order", () => {
  const base = {
    id: "00000000-0000-4000-8000-000000000001", order_number: "7BE85FAF", source: "zuppler", status: "printed",
    restaurant_id: "r1", received_at: "2026-11-28T17:41:23Z", opened_at: null, accepted_at: null, completed_at: null,
    cancelled_at: null, printed_at: "2026-11-28T18:05:27Z", updated_at: "2026-11-28T18:05:27Z", due_time: null,
    order_type: "delivery", payment_type: null, channel_id: null, customer_name: "Test", customer_phone: null, items: [],
    customer_total: 10, created_at: "2026-11-28T18:05:20Z", ingested_via: null,
  } as any;
  const r = { id: "r1", crm_restaurant_id: null, name: "Fake Pizza" } as any;
  const now = Date.parse("2026-11-28T18:10:00Z");
  const z = shapeOrderRow(base, r, [], now);
  assert.equal(z.reached_us_at, "2026-11-28T18:05:20Z");
  assert.equal(z.arrival_minutes, 23);
  const e = shapeOrderRow({ ...base, source: "email" }, r, [], now);
  assert.equal(e.reached_us_at, "2026-11-28T18:05:20Z");
  assert.equal(e.arrival_minutes, null);
  const b = shapeOrderRow({ ...base, ingested_via: "replay_backfill" }, r, [], now);
  assert.equal(b.arrival_minutes, null);
});

t("wiring: the list reads created_at and ingested_via; the detail reads receipts for one order only", () => {
  assert.match(src("lib/crm-orders-data.ts"), /customer_total, created_at, ingested_via, /);
  const detail = src("app/api/crm/orders/[id]/route.ts");
  assert.match(detail, /arrival: orderArrival\(row, receipts\)/);
  assert.match(detail, /from\("webhook_receipts"\)/);
  assert.doesNotMatch(src("app/api/crm/orders/route.ts"), /webhook_receipts/, "the list never reads receipts");
  assert.doesNotMatch(src("lib/order-arrival.ts"), /from "@supabase|supabase-server/, "the helper is pure");
  assert.match(src("docs/crm-bridge-contract.md"), /### Order arrival \(AR1/);
});

t("AR2: an email order uses the placed time it carries, else the inbox time; email_at is the inbox time", () => {
  // internalDate 17:42, parsed placed 17:41, row written 17:50:01 (the poll) -> placed 17:41, 9 min.
  const withPlaced = orderArrival({ source: "email", received_at: "2026-11-28T17:50:00Z", created_at: "2026-11-28T17:50:01Z", email_received_at: "2026-11-28T17:42:00Z", placed_at_source: "2026-11-28T17:41:00Z" });
  assert.equal(withPlaced.placed_at, "2026-11-28T17:41:00Z");
  assert.equal(withPlaced.email_at, "2026-11-28T17:42:00Z");
  assert.equal(withPlaced.minutes_late, 9);
  const inboxOnly = orderArrival({ source: "email", received_at: "2026-11-28T17:50:00Z", created_at: "2026-11-28T17:50:01Z", email_received_at: "2026-11-28T17:42:00Z" });
  assert.equal(inboxOnly.placed_at, "2026-11-28T17:42:00Z");
  assert.equal(inboxOnly.minutes_late, 8);
  // A Zuppler order the email path recovered keeps Zuppler's placed time, and shows when the email came.
  const zEmail = orderArrival({ source: "zuppler", received_at: "2026-11-28T17:41:23Z", created_at: "2026-11-28T18:05:20Z", email_received_at: "2026-11-28T18:04:10Z" }, []);
  assert.equal(zEmail.via, "email");
  assert.equal(zEmail.placed_at, "2026-11-28T17:41:23Z");
  assert.equal(zEmail.email_at, "2026-11-28T18:04:10Z");
  assert.equal(zEmail.minutes_late, 23);
});

t("AR2 wiring: migration 070 is additive; the poll passes the inbox time on both email paths; received_at untouched", () => {
  const sql = src("db/migrations/070_order_arrival.sql");
  assert.match(sql, /add column if not exists email_received_at timestamptz/);
  assert.match(sql, /add column if not exists placed_at_source timestamptz/);
  assert.match(sql, /create index if not exists webhook_receipts_order_uuid_idx on webhook_receipts \(order_uuid\)/);
  const code = sql
    .split("\n")
    .filter((l) => !l.trim().startsWith("--") && !l.trim().startsWith("'"))
    .join("\n");
  assert.doesNotMatch(code, /\breceived_at\b|not null|drop /i, "never touches received_at; additive only");
  assert.match(src("lib/expected-migrations.ts"), /070_order_arrival\.sql/);
  const poll = src("app/api/gmail/poll/route.ts");
  assert.match(poll, /ingestZupplerOrderByUuid\(zupplerUuid, \{ emailReceivedAt: internalDate(, firstSeenVia: "email")? \}\)/);
  assert.match(poll, /emailReceivedAt: internalDate,/);
  assert.match(src("lib/gmail.ts"), /res\.data\.internalDate/);
  const canonical = src("lib/canonical.ts");
  assert.match(canonical, /email_received_at: input\.emailReceivedAt/);
  assert.match(src("lib/crm-orders-data.ts"), /email_received_at, placed_at_source(, first_seen_via)?(, revision, last_change)?"/);
});

console.log(`order arrival: ${passed} passed`);
