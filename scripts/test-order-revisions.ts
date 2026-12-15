/**
 * ZS1 (docs/briefs/2026-12-01-zuppler-order-change-sync.md §ZS1): keep every
 * version of an order, detect changes to live Zuppler orders fast, tell the
 * CRM and the kitchen. Fakes only - no database, no network.
 *
 *  - the dedupe read selects every compared column, so a no-op re-read is a
 *    duplicate (and writes nothing, so updated_at doesn't move);
 *  - a real change = one revision (one apply_order_revision call); an item /
 *    modifier / due-time change on an open order = one UPDATED fan-out and
 *    the tablet bar; money-only = a revision and nothing else;
 *  - nothing in a revision row is customer PII;
 *  - the hot re-read picks up a change within 2 minutes (fake clock) and the
 *    60-a-minute LoadOrder cap holds;
 *  - the change feed, the tablet bar and its grant.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  COMPARED_FIELDS,
  DEDUPE_SELECT,
  applyZupplerRevision,
  orderUpdateFields,
  stableJson,
  revisableColumns,
  type CanonicalOrderInput,
} from "../lib/canonical";
import {
  FEED_MAX_LIMIT,
  buildRevision,
  cents,
  isKitchenChange,
  kitchenSummary,
  parseCursor,
  parseLimit,
  scrubPii,
  shapeChange,
} from "../lib/order-revisions";
import { revisionFields } from "../lib/crm-orders";
import { detectedViaOf } from "../lib/zuppler-ingest";
import { addedChargeLines, mapZupplerGraphqlOrder } from "../lib/zuppler-mapper";
import {
  HOT_EVERY_MS,
  LOADS_PER_RUN_CAP,
  hotDue,
  runPoll,
  type HotOrder,
  type PollMode,
  type PollStore,
} from "../lib/zuppler-poll";
import type { ZupplerIngestResult } from "../lib/zuppler-ingest";
import { orderChangeBanner, unseenChanges } from "../lib/order-change-banner";
import { parseOrderPatch } from "../lib/ready-timer";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const M = 60_000;
const H = 60 * M;
const T0 = Date.parse("2026-12-02T23:00:00Z"); // 5 pm Chicago
const NAME = "Pat Example";
const PHONE = "6155550142";
const EMAIL = "pat@example.com";
const ADDRESS = "12 Elm St, Springfield, TN | gate 4471";

/** A Zuppler order as the mapper produces it - money zeros are 0, not null. */
function mapped(over: Partial<CanonicalOrderInput> = {}): CanonicalOrderInput {
  return {
    source: "zuppler",
    externalId: "00000000-0000-4000-8000-000000000001",
    restaurantId: "r1",
    orderNumber: "1184",
    orderType: "delivery",
    dueTime: new Date(T0 + H).toISOString(),
    customerName: NAME,
    customerPhone: PHONE,
    customerEmail: EMAIL,
    customerAddress: ADDRESS,
    items: [
      // The mapper adds `note` when the item has a comment (TK2); the input type does not name it.
      { name: "Cheeseburger", price: "$9.00", modifiers: ["No onion", "extra pickles"], note: "extra pickles" } as { name: string; price: string; modifiers: string[] },
      { name: "Fries", price: "$3.00", modifiers: [] },
    ],
    lineItems: [
      { name: "Cheeseburger", quantity: 1, item_total: 9, category: "Burgers", menu_id: "m", item_id: "i1" },
      { name: "Fries", quantity: 1, item_total: 3, category: "Sides", menu_id: "m", item_id: "i2" },
    ],
    discounts: [{ discount_id: "d1", title: "Welcome", promocode: "HELLO", amount: null }],
    itemsTotal: 12,
    tax: 1.17,
    serviceFee: 0,
    deliveryFee: 3.99,
    tip: 2,
    discount: 0,
    surcharge: null,
    includedTax: 0,
    hiddenFee: 0,
    customerTotal: 19.16,
    paymentType: "credit_card",
    notes: "Call on arrival",
    rawPayload: { data: { order: { uuid: "x" } } },
    ...over,
  };
}

/**
 * What Postgres jsonb does to object keys: shorter keys first, then bytewise.
 * `{name, quantity, item_total, ...}` reads back as `{name, item_id, menu_id, ...}`.
 */
function jsonbOrder(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(jsonbOrder);
  if (v && typeof v === "object") {
    const keys = Object.keys(v).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(keys.map((k) => [k, jsonbOrder((v as any)[k])]));
  }
  return v;
}

/** The stored row, as Postgres returns numerics (strings) and jsonb (keys reordered), reduced to the columns a select reads. */
function storedRow(input: CanonicalOrderInput, select: string, extra: Record<string, unknown> = {}): Record<string, any> {
  const cols = revisableColumns(input) as Record<string, any>;
  const full: Record<string, any> = {
    id: "o1",
    restaurant_id: "r1",
    order_number: "1184",
    ticket_no: 7,
    status: "accepted",
    received_at: new Date(T0 - 10 * M).toISOString(),
    ...Object.fromEntries(Object.entries(cols).map(([k, v]) => [k, typeof v === "number" ? v.toFixed(2) : v && typeof v === "object" ? jsonbOrder(v) : v])),
    ...extra,
  };
  const out: Record<string, any> = {};
  for (const c of select.split(",").map((x) => x.trim())) if (c in full) out[c] = full[c];
  return out;
}

// --------------------------------------------------------------------------
// 1. The dedupe-select bug
// --------------------------------------------------------------------------

t("the dedupe read selects every column the revision diff compares", () => {
  const selected = new Set(DEDUPE_SELECT.split(",").map((c) => c.trim()));
  for (const c of COMPARED_FIELDS) assert.ok(selected.has(c), `DEDUPE_SELECT reads ${c}`);
  for (const c of ["discount", "surcharge", "included_tax", "hidden_fee"]) assert.ok(selected.has(c), `${c} (the four that were missing)`);
  assert.match(src("lib/canonical.ts"), /\.select\(DEDUPE_SELECT\)/);
});

t("re-reading an unchanged Zuppler order is a duplicate: no change, nothing written", () => {
  const input = mapped();
  assert.equal(orderUpdateFields(storedRow(input, DEDUPE_SELECT), revisableColumns(input)), null);
});

t("jsonb key order is not a change (the 12-15 revisions a day on ordinary orders, 2026-12-02)", () => {
  const input = mapped();
  const row = storedRow(input, DEDUPE_SELECT);
  // The stored copy really is reordered, as Postgres returns it...
  assert.notEqual(JSON.stringify(row.line_items), JSON.stringify(input.lineItems));
  assert.notEqual(JSON.stringify(row.discounts), JSON.stringify(input.discounts));
  assert.notEqual(JSON.stringify(row.items), JSON.stringify(input.items));
  // ...and it still compares equal.
  assert.equal(orderUpdateFields(row, revisableColumns(input)), null);
  assert.equal(stableJson({ b: 1, a: [{ d: 2, c: null }] }), stableJson({ a: [{ c: null, d: 2 }], b: 1 }));
});

t("a real line change is still a change; so is a reorder of the lines", () => {
  const input = mapped();
  const row = storedRow(input, DEDUPE_SELECT);
  const priced = { ...revisableColumns(input), line_items: [{ ...input.lineItems![0], item_total: 10 }, input.lineItems![1]] };
  assert.deepEqual(Object.keys(orderUpdateFields(row, priced) ?? {}), ["line_items"]);
  const added = { ...revisableColumns(input), items: [...input.items, { name: "Shake", price: "$4.00", modifiers: [] }] };
  assert.deepEqual(Object.keys(orderUpdateFields(row, added) ?? {}), ["items"]);
  const swapped = { ...revisableColumns(input), line_items: [input.lineItems![1], input.lineItems![0]] };
  assert.deepEqual(Object.keys(orderUpdateFields(row, swapped) ?? {}), ["line_items"]);
});

t("the old select made every re-read an 'update' (the bug, for the record)", () => {
  const OLD = "id, order_type, due_time, customer_name, customer_phone, customer_email, customer_address, items, line_items, discounts, items_total, tax, service_fee, delivery_fee, tip, customer_total, payment_type, notes";
  const diff = orderUpdateFields(storedRow(mapped(), OLD), revisableColumns(mapped()));
  assert.ok(diff && "discount" in diff && "hidden_fee" in diff);
});

t("money compares cents to cents", () => {
  const input = mapped();
  const row = storedRow(input, DEDUPE_SELECT);
  assert.equal(orderUpdateFields(row, { ...revisableColumns(input), tip: 2.004 }), null);
  assert.deepEqual(orderUpdateFields(row, { ...revisableColumns(input), tip: 2.01 }), { tip: 2.01 });
  assert.equal(cents("19.16"), 1916);
  assert.equal(cents(null), null);
});

// --------------------------------------------------------------------------
// 2. A real change: one revision, the kitchen only for the food
// --------------------------------------------------------------------------

function fakeAdmin(opts: { rpcError?: string } = {}) {
  const calls = { rpc: [] as any[], updates: [] as any[] };
  const admin = {
    rpc: async (name: string, args: any) => {
      calls.rpc.push({ name, args });
      return opts.rpcError ? { data: null, error: { message: opts.rpcError } } : { data: 3, error: null };
    },
    from: (_table: string) => ({
      update: (patch: any) => ({ eq: async () => (calls.updates.push(patch), { error: null }) }),
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
    }),
  };
  return { admin, calls };
}

async function revise(before: CanonicalOrderInput, after: CanonicalOrderInput, extra: Record<string, unknown> = {}, adminOpts = {}) {
  const existing = storedRow(before, DEDUPE_SELECT, extra);
  const changes = orderUpdateFields(existing, revisableColumns(after));
  assert.ok(changes, "the fixture really changed something");
  const { admin, calls } = fakeAdmin(adminOpts);
  const resent: { summary: string[] }[] = [];
  const r = await applyZupplerRevision(existing, changes!, { ...after, detectedVia: "poll" }, {
    admin,
    now: T0,
    resend: async (_o, summary) => (resent.push({ summary }), { channels: [{ channel: "printer", ok: true }] }),
  });
  return { r, calls, resent, changes: changes! };
}

t("an added modifier on an open order: one revision, one UPDATED slip, the tablet bar", async () => {
  const after = mapped({
    items: [
      { name: "Cheeseburger", price: "$9.30", modifiers: ["No onion", "Sauce +$0.30"] },
      { name: "Fries", price: "$3.00", modifiers: [] },
    ],
    itemsTotal: 12.3,
    customerTotal: 19.49,
  });
  const { r, calls, resent } = await revise(mapped(), after);
  assert.equal(r.status, "updated");
  assert.equal(calls.rpc.length, 1, "one apply_order_revision call = one revision row, same transaction as the overwrite");
  const { name, args } = calls.rpc[0];
  assert.equal(name, "apply_order_revision");
  assert.equal(args.p_revision.kitchen, true);
  assert.equal(args.p_revision.source, "zuppler");
  assert.equal(args.p_revision.detected_via, "poll");
  assert.deepEqual(args.p_revision.money_delta, { items_total: 30, customer_total: 33 });
  assert.ok(args.p_patch.order_changed_at, "the tablet bar is raised");
  assert.ok(args.p_patch.order_change_summary.some((l: string) => l.startsWith("+ Cheeseburger (No onion, Sauce")), "the slip leads with the change");
  assert.deepEqual(args.p_patch.raw_payload.last_update.summary, args.p_patch.order_change_summary, "the Epson reads raw_payload.last_update.summary");
  assert.equal(resent.length, 1, "one UPDATED fan-out");
  assert.equal(calls.updates.length, 0, "nothing written outside the function");
});

t("a due-time change on an open order goes to the kitchen with the new time first", async () => {
  const after = mapped({ dueTime: new Date(T0 + H + 30 * M).toISOString() });
  const { calls, resent } = await revise(mapped(), after);
  assert.equal(calls.rpc[0].args.p_revision.kitchen, true);
  assert.match(calls.rpc[0].args.p_patch.order_change_summary[0], /^NEW TIME: 6:30 PM \(was 6:00 PM\)$/);
  assert.equal(resent.length, 1);
});

t("money-only (tip): a revision, no slip, no bar, no ring", async () => {
  const { calls, resent } = await revise(mapped(), mapped({ tip: 4.5, customerTotal: 21.66 }));
  assert.equal(calls.rpc.length, 1);
  const { p_patch, p_revision } = calls.rpc[0].args;
  assert.equal(p_revision.kitchen, false);
  assert.deepEqual(p_revision.money_delta, { tip: 250, customer_total: 250 });
  assert.equal("order_changed_at" in p_patch, false);
  assert.equal(resent.length, 0);
});

t("a price-only change to the same lines is money-only", () => {
  const before = { items: [{ name: "Fries", price: "$3.00", modifiers: [] }] };
  assert.equal(isKitchenChange(before, { items: [{ name: "Fries", price: "$3.50", modifiers: [] }] }), false);
  assert.equal(isKitchenChange(before, { items: [{ name: "2x Fries", price: "$6.00", modifiers: [] }] }), true);
});

// ZE1: J & L Liquors #b295085a (Nov 27): $23.99 + $2.34 tax, then a $16.00 + $1.56 charge added by staff.
// Service / delivery / tip are made up to reach the order's real $39.18 and $56.74 totals.
const jl = (state: string | null) => {
  const on = state === "success";
  return mapZupplerGraphqlOrder({ data: { order: {
    uuid: "b295085a-0000-4000-8000-000000000000", shortUuid: "b295085a", state: "confirmed", dueTime: new Date(T0 + H).toISOString(),
    totals: { subtotal: on ? 3999 : 2399, tax: on ? 390 : 234, service: 486, delivery: 799, tip: 0, discount: 0, hidden: 0, includedTax: 0, total: on ? 5674 : 3918 },
    adjustments: state ? [{ id: 91, state, comments: "J&L Charge for 1.75L Bottle", subtotal: 1600, tax: 156, tip: 0, total: 1756 }] : [],
    carts: [{ restaurantId: 1, items: [{ id: "i1", name: "Stoli 750ml", quantity: 1, itemTotal: 2399 }], customer: {}, settings: { service: { id: "DELIVERY" } } }],
  } } });
};
const jlInput = (state: string | null): CanonicalOrderInput => ({ source: "zuppler", externalId: "b295085a", restaurantId: "r1", ...jl(state).canonical });

t("ZE1: one successful adjustment = one revision with its deltas and its line; the replay = none", async () => {
  const { calls, resent } = await revise(jlInput(null), jlInput("success"));
  assert.equal(calls.rpc.length, 1);
  const { p_patch, p_revision } = calls.rpc[0].args;
  assert.deepEqual(p_revision.money_delta, { items_total: 1600, tax: 156, customer_total: 1756 });
  assert.equal(p_patch.items_total, 39.99);
  assert.equal(p_patch.tax, 3.9);
  assert.equal(p_patch.customer_total, 56.74);
  assert.deepEqual(p_patch.line_items[1], { name: "J&L Charge for 1.75L Bottle", quantity: 1, item_total: 16, category: null, menu_id: null, item_id: "adjustment:91" });
  assert.deepEqual(p_revision.diff.items, { added: ["J&L Charge for 1.75L Bottle"], removed: [] });
  assert.equal(resent.length, 1, "the kitchen still has it: one UPDATED slip");
  assert.equal(orderUpdateFields(storedRow(jlInput("success"), DEDUPE_SELECT), revisableColumns(jlInput("success"))), null);
});

t("ZE1: a failed or pending adjustment changes nothing", () => {
  for (const state of ["failed", "pending"]) assert.equal(orderUpdateFields(storedRow(jlInput(null), DEDUPE_SELECT), revisableColumns(jlInput(state))), null);
});

t("ZE1: no second line when Zuppler also put the charge in the cart, and none for a credit or an unexplained gap", () => {
  const adj = [{ id: 1, state: "success", comments: "Bigger bottle", subtotal: 1600 }];
  assert.equal(addedChargeLines(adj, [{ itemTotal: 2399 }], 3999).length, 1);
  assert.equal(addedChargeLines(adj, [{ itemTotal: 2399 }, { itemTotal: 1600 }], 3999).length, 0);
  assert.equal(addedChargeLines(adj, [{ itemTotal: 2399 }], 4100).length, 0);
  // A later edit that Zuppler put in the cart doesn't hide the charge that isn't there.
  const two = [...adj, { id: 3, state: "success", comments: "Swap", subtotal: 500 }];
  assert.deepEqual(addedChargeLines(two, [{ itemTotal: 2899 }], 4499).map((l) => l.name), ["Bigger bottle"]);
  assert.equal(addedChargeLines([{ id: 2, state: "success", subtotal: -404 }], [{ itemTotal: 5236 }], 4832).length, 0);
  assert.equal(addedChargeLines([{ ...adj[0], comments: null }], [{ itemTotal: 2399 }], 3999)[0]!.name, "Added charge");
  assert.doesNotMatch(addedChargeLines([{ ...adj[0], comments: "Call 615-555-0142" }], [{ itemTotal: 2399 }], 3999)[0]!.name, /0142/);
});

t("ZE1: an edit found 2 h after the due time is a revision, with no slip and no ring", async () => {
  const late = { ...jlInput(null), dueTime: new Date(T0 - 3 * H).toISOString() };
  const { calls, resent } = await revise(late, { ...jlInput("success"), dueTime: late.dueTime });
  assert.equal(calls.rpc[0].args.p_revision.kitchen, false);
  assert.equal(calls.rpc[0].args.p_revision.money_delta.items_total, 1600);
  assert.equal(resent.length, 0);
});

t("an item change on a completed order changes the record quietly", async () => {
  const after = mapped({ items: [{ name: "Cheeseburger", price: "$9.00", modifiers: [] }] });
  const { calls, resent } = await revise(mapped(), after, { status: "completed" });
  assert.equal(calls.rpc[0].args.p_revision.kitchen, false);
  assert.equal(resent.length, 0);
});

t("a held advance order (not in the kitchen yet) gets no UPDATED slip - its release prints the new version", async () => {
  const after = mapped({ items: [{ name: "Cheeseburger", price: "$9.00", modifiers: [] }] });
  const { calls, resent } = await revise(mapped(), after, { kitchen_hold_until: new Date(T0 + 20 * M).toISOString() });
  assert.equal(calls.rpc[0].args.p_revision.kitchen, false);
  assert.equal(resent.length, 0);
});

t("if the revision can't be recorded, the corrected order is still written", async () => {
  const { r, calls, resent } = await revise(mapped(), mapped({ tip: 5, customerTotal: 22.16 }), {}, { rpcError: "function missing" });
  assert.equal(r.status, "updated");
  assert.equal(calls.rpc.length, 2, "tried twice before giving up on the record");
  assert.equal(calls.updates.length, 1);
  assert.equal(calls.updates[0].tip, 5);
  assert.equal(resent.length, 0);
});

// --------------------------------------------------------------------------
// 3. No customer PII in a revision
// --------------------------------------------------------------------------

t("nothing in a revision row is customer PII", () => {
  const before = storedRow(mapped(), DEDUPE_SELECT);
  const changes = {
    customer_name: "Jordan Other",
    customer_phone: "6155559999",
    customer_email: "jordan@example.org",
    customer_address: "99 Oak Ave, Springfield, TN | buzz 12",
    notes: "Leave with Jordan, 615-555-9999",
    items: [{ name: "Cheeseburger", price: "$9.00", modifiers: ["No onion", "call me 615 555 0142 or pat@example.com"] }],
  };
  const rev = buildRevision(before, changes, { source: "zuppler", detectedVia: "email", changedBy: "Kate (kate@zuppler.com)", reason: "customer called 6155550142", kitchen: true });
  const json = JSON.stringify(rev);
  for (const pii of [NAME, PHONE, EMAIL, "Elm St", "4471", "Jordan", "6155559999", "555-9999", "jordan@example.org", "Oak Ave", "buzz", "Call on arrival", "Leave with", "615 555 0142", "kate@zuppler.com"]) {
    assert.equal(json.includes(pii), false, `revision must not contain ${pii}`);
  }
  for (const f of ["customer_name", "customer_phone", "customer_email", "customer_address", "notes"]) assert.ok(rev.diff.fields.includes(f), `${f} is named as changed`);
  assert.deepEqual(Object.keys(rev.before).sort(), [...Object.keys(rev.after)].sort());
  assert.deepEqual(Object.keys(rev.before).filter((k) => /customer_(name|phone|email|address)|notes/.test(k)), []);
});

t("scrubPii takes out phones and emails, keeps short numbers", () => {
  assert.equal(scrubPii("2x Fries +$4.50 #12"), "2x Fries +$4.50 #12");
  assert.equal(scrubPii("text (615) 555-0142 please"), "text [removed] please");
  assert.equal(scrubPii("mail a.b@c.co"), "mail [removed]");
});

t("the migration's table has no customer columns, and the function is service role only", () => {
  const sql = src("db/migrations/075_order_revisions.sql");
  const table = sql.slice(sql.indexOf("create table if not exists order_revisions"), sql.indexOf(");", sql.indexOf("create table if not exists order_revisions")));
  const columns = table.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !l.startsWith("--") && !l.startsWith("unique")).map((l) => l.split(/\s+/)[0]!);
  assert.ok(columns.includes("money_delta") && columns.includes("before"), `columns read: ${columns.join(", ")}`);
  for (const c of columns) assert.doesNotMatch(c, /customer|notes|address|phone|email|name/, `order_revisions.${c} is not a customer column`);
  assert.match(sql, /unique \(order_id, rev\)/);
  assert.match(sql, /select \* into cur from orders where id = p_order_id for update;/);
  assert.match(sql, /revoke all on function apply_order_revision\(uuid, jsonb, jsonb\) from public, anon, authenticated;/);
  assert.match(sql, /alter table order_revisions enable row level security;/);
});

// --------------------------------------------------------------------------
// 4. The CRM change feed + the order row fields
// --------------------------------------------------------------------------

t("feed cursor and limit", () => {
  assert.equal(parseCursor(null), 0);
  assert.equal(parseCursor("42"), 42);
  assert.equal(parseCursor("-1"), null);
  assert.equal(parseCursor("abc"), null);
  assert.equal(parseLimit("9999"), FEED_MAX_LIMIT);
  assert.equal(parseLimit("0"), 200);
});

t("a feed entry carries ids, the change and money_delta - no customer", () => {
  const rev = buildRevision(storedRow(mapped(), DEDUPE_SELECT), { tip: 4.5, customer_total: 21.66, customer_phone: "6155559999" }, { source: "zuppler", detectedVia: "poll", kitchen: false });
  const entry = shapeChange(
    { id: "17", order_id: "o1", rev: 2, source: "zuppler", detected_via: "poll", diff: rev.diff, money_delta: rev.money_delta, changed_by: null, reason: null, kitchen: false, detected_at: "2026-12-02T23:00:00Z" },
    { id: "o1", external_id: "uuid-1", source: "zuppler", order_number: "1184", ticket_no: 7, restaurant_id: "r1" },
    "crm-1"
  );
  assert.equal(entry.cursor, 17);
  assert.deepEqual(entry.money_delta, { tip: 250, customer_total: 250 });
  assert.deepEqual(entry.restaurant, { id: "r1", crm_restaurant_id: "crm-1" });
  assert.ok(entry.summary.includes("TIP $2.00 -> $4.50"));
  assert.ok(entry.changed.includes("customer_phone"));
  assert.equal(JSON.stringify(entry).includes("6155559999"), false);
});

t("the feed route: CRM key, cursor by id, held back a few seconds", () => {
  const route = src("app/api/crm/order-changes/route.ts");
  assert.match(route, /authorizeCrmWrite\(req\)/);
  assert.match(route, /\.gt\("id", since\)/);
  assert.match(route, /\.order\("id", \{ ascending: true \}\)/);
  assert.match(route, /FEED_SETTLE_MS/);
  assert.doesNotMatch(route, /customer_/);
});

t("order list and detail rows carry revision and last_change", () => {
  assert.deepEqual(revisionFields({}), { revision: 0, last_change: null });
  const r = revisionFields({ revision: 2, last_change: { rev: 2, at: "2026-12-02T23:00:00Z", source: "zuppler", detected_via: "poll", money_delta: { tip: 250 } } });
  assert.deepEqual(r, { revision: 2, last_change: { rev: 2, at: "2026-12-02T23:00:00Z", source: "zuppler", detected_via: "poll", money_delta: { tip: 250 } } });
  assert.match(src("lib/crm-orders-data.ts"), /revision, last_change"/);
  assert.match(src("lib/crm-orders.ts"), /\.\.\.revisionFields\(o\)/);
});

t("detected_via follows the path that read the order", () => {
  assert.equal(detectedViaOf("api"), "poll");
  assert.equal(detectedViaOf("webhook"), "webhook");
  assert.equal(detectedViaOf("email"), "email");
  assert.equal(detectedViaOf("sweep"), "reconcile");
  assert.equal(detectedViaOf(null), "unknown");
});

// --------------------------------------------------------------------------
// 5. The hot re-read
// --------------------------------------------------------------------------

const hot = (i: number, over: Partial<HotOrder> = {}): HotOrder => ({
  uuid: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  dueAt: new Date(T0 + 30 * M).toISOString(),
  rereadAt: null,
  status: "accepted",
  driverStatus: null,
  cancelled: false,
  ...over,
});

t("which orders are hot", () => {
  assert.equal(hotDue(hot(1), T0), true);
  assert.equal(hotDue(hot(1, { dueAt: new Date(T0 + 3 * H + M).toISOString() }), T0), false, "due beyond 3 h");
  assert.equal(hotDue(hot(1, { dueAt: new Date(T0 - 59 * M).toISOString() }), T0), true, "overdue under 1 h");
  assert.equal(hotDue(hot(1, { dueAt: new Date(T0 - 61 * M).toISOString() }), T0), false, "overdue over 1 h");
  assert.equal(hotDue(hot(1, { status: "completed" }), T0), false);
  assert.equal(hotDue(hot(1, { cancelled: true }), T0), false);
  assert.equal(hotDue(hot(1, { driverStatus: "picked_up" }), T0), false);
  assert.equal(hotDue(hot(1, { rereadAt: new Date(T0 - HOT_EVERY_MS + 1000).toISOString() }), T0), false, "read too recently");
  assert.equal(hotDue(hot(1, { rereadAt: new Date(T0 - HOT_EVERY_MS).toISOString() }), T0), true);
});

function hotStore(mode: PollMode, orders: HotOrder[]) {
  const reads = new Map<string, number>();
  let lock: string | null = null;
  const store: PollStore = {
    getMode: async () => mode,
    tryLease: async (o) => (lock ? false : ((lock = o), true)),
    releaseLease: async () => void (lock = null),
    getState: async () => ({ liveHighWater: null, lastReconcileAt: Number.MAX_SAFE_INTEGER / 2 }),
    setHighWater: async () => {},
    setReconciled: async () => {},
    mappedZupplerIds: async () => [29924],
    existingOrders: async () => new Map(),
    getSeen: async () => new Map(),
    upsertSeen: async () => {},
    recordRun: async () => {},
    hotOrders: async () => orders.map((o) => ({ ...o, rereadAt: reads.has(o.uuid) ? new Date(reads.get(o.uuid)!).toISOString() : null })),
    markReread: async (uuids, at) => uuids.forEach((u) => reads.set(u, at)),
  };
  return store;
}
const noHits = { configured: () => true, search: async () => ({ hits: [], calls: 1 }) } as any;

t("a change to a live order is picked up within 2 minutes (fake clock, real cron rhythm)", async () => {
  let clock = T0;
  const order = hot(1, { dueAt: new Date(T0 + 40 * M).toISOString() });
  const store = hotStore("live", [order]);
  const editedAt = T0 + 7_000; // just after the first read
  const loadsAt: number[] = [];
  const ingest = async (): Promise<ZupplerIngestResult> => {
    loadsAt.push(clock);
    return { status: clock >= editedAt ? "updated" : "duplicate" };
  };
  const deps = { store, source: noHits, ingest, now: () => clock, sleep: async (ms: number) => void (clock += ms) };
  for (let minute = 0; minute < 4; minute++) {
    clock = T0 + minute * M;
    await runPoll(deps);
  }
  const firstAfterEdit = loadsAt.find((at) => at >= editedAt)!;
  assert.ok(firstAfterEdit !== undefined, "re-read after the edit");
  assert.ok(firstAfterEdit - editedAt <= 2 * M, `picked up ${(firstAfterEdit - editedAt) / 1000}s after the edit`);
  for (let i = 1; i < loadsAt.length; i++) assert.ok(loadsAt[i]! - loadsAt[i - 1]! >= HOT_EVERY_MS, "never more often than every 100 s");
});

t("the 60-a-minute LoadOrder cap holds, soonest due first, and the overflow is counted", async () => {
  const clock = T0;
  const orders = Array.from({ length: 100 }, (_, i) => hot(i + 1, { dueAt: new Date(T0 + (100 - i) * M).toISOString() }));
  const store = hotStore("live", orders);
  const read: string[] = [];
  const ingest = async (uuid: string): Promise<ZupplerIngestResult> => (read.push(uuid), { status: "duplicate" });
  const summary = await runPoll({ store, source: noHits, ingest, now: () => clock, sleep: async () => {} }, { maxSweeps: 3 });
  assert.equal(read.length, LOADS_PER_RUN_CAP, "never more than 60 LoadOrder calls in a run");
  assert.equal(read[0], orders[99]!.uuid, "the soonest-due order first");
  assert.equal(summary.loads?.made, LOADS_PER_RUN_CAP);
  assert.ok((summary.hot?.capped ?? 0) >= 40, "the 40 left over are counted as capped");
  assert.match(src("lib/zuppler-poll.ts"), /console\.log\("zuppler poll: hot re-read capped"/);
});

t("new orders are never held back by the cap", async () => {
  const store = hotStore("live", [hot(1)]);
  const calls: string[] = [];
  const hits = [{ uuid: "new-1", state: "confirmed", restaurantId: 29924, orderAt: new Date(T0 + H).toISOString(), createdAt: null, workflowId: 1, workflowNodeId: null, orderType: "DELIVERY", total: 100, channelId: 1, paymentType: null }];
  const source = { configured: () => true, search: async () => ({ hits, calls: 1 }) } as any;
  await runPoll({ store, source, ingest: async (u) => (calls.push(u), { status: "created" }), now: () => T0, sleep: async () => {} }, { maxSweeps: 1, loadCap: 0 });
  assert.deepEqual(calls, ["new-1"], "the new order is ingested; the hot re-read waits");
});

t("shadow mode makes no hot re-reads", async () => {
  const calls: string[] = [];
  await runPoll({ store: hotStore("shadow", [hot(1)]), source: noHits, ingest: async (u) => (calls.push(u), { status: "duplicate" }), now: () => T0, sleep: async () => {} });
  assert.deepEqual(calls, []);
});

t("the hot read stamp lives in its own table, so updated_at doesn't move every 100 s", () => {
  const store = src("lib/zuppler-poll-store.ts");
  assert.match(store, /from\("zuppler_hot_reads"\)\.upsert/);
  assert.doesNotMatch(store, /from\("orders"\)\.update/);
});

// --------------------------------------------------------------------------
// 6. The tablet
// --------------------------------------------------------------------------

t("the Order changed bar shows until tapped, and only on an open order", () => {
  const at = "2026-12-02T23:00:00Z";
  const row = { order_changed_at: at, order_change_summary: ["+ Cheeseburger (Sauce)", "TOTAL $19.16 -> $19.49"], status: "accepted" };
  assert.deepEqual(orderChangeBanner(row), { at, lines: row.order_change_summary });
  assert.equal(orderChangeBanner({ ...row, order_change_seen_at: "2026-12-02T23:01:00Z" }), null);
  assert.ok(orderChangeBanner({ ...row, order_change_seen_at: "2026-12-02T22:59:00Z" }), "a newer change raises it again");
  assert.equal(orderChangeBanner({ ...row, status: "completed" }), null);
  assert.equal(orderChangeBanner({ status: "accepted" }), null);
  assert.equal(unseenChanges([row, { status: "accepted" }]).length, 1);
});

t("the tablet rings while a change is unseen, and the tap is its own PATCH", () => {
  const dash = src("components/OrderDashboard.tsx");
  assert.match(dash, /const hasNewOrders = waiting\.length > 0 \|\| changedUnseen\.length > 0;/);
  assert.deepEqual(parseOrderPatch({ change_seen: true }), { ok: true, patch: { kind: "change_seen" } });
  assert.equal(parseOrderPatch({ change_seen: true, accepted: true }).ok, false);
  assert.match(src("app/api/orders/[id]/route.ts"), /update\(\{ order_change_seen_at: now \}\)/);
});

t("075 grants the tablet exactly one column: order_change_seen_at", () => {
  const sql = src("db/migrations/075_order_revisions.sql").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  const grants = [...sql.matchAll(/grant\s+update\s*\(([^)]*)\)\s*on\s+table\s+orders\s+to\s+authenticated/gi)];
  assert.equal(grants.length, 1);
  assert.equal(grants[0]![1]!.trim(), "order_change_seen_at");
  assert.doesNotMatch(sql, /to\s+anon/i);
});

t("the kitchen lines leave the order notes off the slip (the ticket has them)", () => {
  const lines = kitchenSummary({ items: [], notes: "a" }, { items: [{ name: "Fries", modifiers: [] }], notes: "b" });
  assert.deepEqual(lines, ["+ Fries"]);
});

t("the contract documents the feed and the new order fields", () => {
  const c = src("docs/crm-bridge-contract.md");
  // ZS1 is 2026-12-02.1; later changes bump the version and keep ZS1 in the history.
  assert.match(c, /Contract version: \*\*\d{4}-\d{2}-\d{2}\.\d+\*\*[^\n]*(?:\(|was )ZS1: "Order changes"/);
  assert.match(c, /GET \/api\/crm\/order-changes/);
  assert.match(c, /### Order changes/);
  assert.match(c, /last_change/);
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`order revisions: ${passed} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
