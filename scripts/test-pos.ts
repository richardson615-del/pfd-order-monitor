/**
 * W1/W2 (prs-crm docs/briefs/2026-09-25-pos-square-clover.md): PFD orders into
 * the restaurant's Square. Fan-out chooser, lines and money, ASAP vs scheduled,
 * retry classifier and backoff, OAuth state sign/verify/expiry, token
 * encryption, redaction, and the Square calls against a fake fetch. No network.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backoffMs, isRetryable, posLines, POS_MAX_ATTEMPTS, redact, shouldPushToPos, squareOutsideFeeCents, toPosOrder, type PosOrderRow } from "../lib/pos/order";
import { decryptPosToken, encryptPosToken, posKeyMaterial, signState, verifyState } from "../lib/pos/token-crypto";
import { needsRefresh, PosHttpError, squareApi, squareAuthorizeUrl, squareConfig, SQUARE_SCOPES } from "../lib/pos/square";
import { publicStatus } from "../lib/pos/connections";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const KEY = "k".repeat(40);

const conn = (status = "connected", skip = true) => ({ status, skip_zuppler_orders: skip });

t("fan-out: phone orders go; Zuppler only when skip_zuppler_orders is off", () => {
  assert.equal(shouldPushToPos({ source: "phone" }, conn()).push, true);
  assert.equal(shouldPushToPos({ source: "zuppler" }, conn()).push, false);
  assert.equal(shouldPushToPos({ source: "zuppler" }, conn("connected", false)).push, true);
  assert.equal(shouldPushToPos({ source: "ezcater" }, conn()).push, true);
  assert.equal(shouldPushToPos({ source: "doordash" }, conn()).push, true);
});

t("fan-out: nothing without a connected POS, never test orders or cancelled ones", () => {
  assert.equal(shouldPushToPos({ source: "phone" }, null).push, false);
  assert.equal(shouldPushToPos({ source: "phone" }, conn("needs_location")).push, false);
  assert.equal(shouldPushToPos({ source: "phone" }, conn("reauth_required")).push, false);
  assert.equal(shouldPushToPos({ source: "test" }, conn()).push, false);
  assert.equal(shouldPushToPos({ source: "phone", status: "cancelled" }, conn()).push, false);
});

const row = (over: Partial<PosOrderRow> = {}): PosOrderRow => ({
  id: "11111111-2222-3333-4444-555555555555",
  order_number: "A123",
  ticket_no: 42,
  source: "phone",
  order_type: "delivery",
  due_time: null,
  received_at: null,
  customer_name: "Pat",
  customer_phone: "6155550100",
  items: [
    { name: "Wings", price: "$12.00", modifiers: ["Hot", "Ranch"] },
    { name: "Fries", price: "$3.50", modifiers: [] },
  ],
  line_items: [
    { name: "Wings", quantity: 2, item_total: 24 },
    { name: "Fries", quantity: 3, item_total: 10 },
  ],
  items_total: 34,
  tax: 3.06,
  notes: "No napkins",
  ...over,
});

t("lines: line_items win; uneven totals go as one '3x' line so money is exact", () => {
  const lines = posLines(row());
  assert.deepEqual(lines[0], { name: "Wings", quantity: 2, unitCents: 1200, modifiers: ["Hot", "Ranch"] });
  assert.deepEqual(lines[1], { name: "3x Fries", quantity: 1, unitCents: 1000, modifiers: [] });
  const sum = lines.reduce((s, l) => s + l.quantity * l.unitCents, 0);
  assert.equal(sum, 3400);
});

t("lines: without line_items, items' prices; a missing price is $0 with a warning", () => {
  const w: string[] = [];
  const lines = posLines(row({ line_items: null, items: [{ name: "Soup", price: null, modifiers: [] }] }), w);
  assert.equal(lines[0].unitCents, 0);
  assert.equal(w.length, 1);
});

t("order: PICKUP for delivery orders too, PFD driver named, paid note, tax carried", () => {
  const now = new Date("2026-12-17T16:00:00Z");
  const o = toPosOrder(row(), now);
  assert.equal(o.asap, true);
  assert.match(o.recipientName, /^PFD driver - Pat/);
  assert.equal(o.recipientPhone, null);
  assert.match(o.note, /PFD order #42/);
  assert.match(o.note, /do not charge/);
  assert.match(o.note, /No napkins/);
  assert.equal(o.taxCents, 306);
  assert.equal(o.pickupAt, "2026-12-17T16:15:00.000Z");
});

t("order: a due time over 20 minutes out is a scheduled pickup at that time", () => {
  const now = new Date("2026-12-17T16:00:00Z");
  const o = toPosOrder(row({ due_time: "2026-12-17T18:30:00Z", order_type: "pickup" }), now);
  assert.equal(o.asap, false);
  assert.equal(o.pickupAt, "2026-12-17T18:30:00.000Z");
  assert.equal(o.recipientPhone, "6155550100");
});

t("retry: network, 429 and 5xx retry; other 4xx do not; five tries; 1-2-4-8 min", () => {
  assert.equal(isRetryable(null), true);
  assert.equal(isRetryable(429), true);
  assert.equal(isRetryable(503), true);
  assert.equal(isRetryable(400), false);
  assert.equal(isRetryable(401), false);
  assert.equal(POS_MAX_ATTEMPTS, 5);
  assert.deepEqual([1, 2, 3, 4, 5].map(backoffMs), [60000, 120000, 240000, 480000, 480000]);
});

t("fee: Square's 1% on outside payments is recorded, rounded to the cent", () => {
  assert.equal(squareOutsideFeeCents(3706), 37);
  assert.equal(squareOutsideFeeCents(0), 0);
});

t("state: signed, verified, refused when forged or older than ten minutes", () => {
  const now = 1_800_000_000_000;
  const s = signState({ restaurantId: "r1", kind: "square", actor: "matt" }, now, KEY);
  const v = verifyState(s, now + 60_000, KEY);
  assert.equal(v?.restaurantId, "r1");
  assert.equal(verifyState(s, now + 11 * 60_000, KEY), null);
  assert.equal(verifyState(s, now, "x".repeat(40)), null);
  const [body, sig] = s.split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), restaurantId: "r2" })).toString("base64url");
  assert.equal(verifyState(`${forged}.${sig}`, now, KEY), null);
  assert.equal(verifyState(null, now, KEY), null);
});

t("tokens: encrypted round trip; another key or junk gives null; short key means off", () => {
  const enc = encryptPosToken("EAAAsecret", KEY);
  assert.notEqual(enc.includes("EAAAsecret"), true);
  assert.equal(decryptPosToken(enc, KEY), "EAAAsecret");
  assert.equal(decryptPosToken(enc, "y".repeat(40)), null);
  assert.equal(decryptPosToken("junk", KEY), null);
  assert.equal(posKeyMaterial({ POS_TOKEN_KEY: "short" } as unknown as NodeJS.ProcessEnv), null);
});

t("redaction: no token survives in an error or log line", () => {
  const s = redact('Bearer EAAAabc.def {"access_token":"EAAAxyz","refresh_token":"EQAAq","client_secret":"sq0csp-1"} EAAAl3MbIcO9ZtZRKwm2qgq4ZWdGZKvoRxN');
  for (const bad of ["EAAAabc", "EAAAxyz", "EQAAq", "sq0csp-1", "EAAAl3Mb"]) assert.equal(s.includes(bad), false, bad);
});

t("publicStatus never carries tokens", () => {
  const out = JSON.stringify(
    publicStatus({
      id: "c", restaurant_id: "r", kind: "square", merchant_id: "M", location_id: "L", location_name: "Main",
      access_token_enc: "v1.a.b.c", refresh_token_enc: "v1.d.e.f", expires_at: null, status: "connected",
      skip_zuppler_orders: true, environment: "sandbox", connected_by: null, connected_at: null, last_push_at: null, last_error: null,
    })
  );
  assert.equal(out.includes("v1.a.b.c") || out.includes("v1.d.e.f") || out.includes("token"), false);
});

t("config: sandbox app ids and SQUARE_ENVIRONMENT pick the sandbox host; scopes cover orders, payments, locations", () => {
  assert.equal(squareConfig({} as unknown as NodeJS.ProcessEnv), null);
  assert.equal(squareConfig({ SQUARE_APPLICATION_ID: "sandbox-sq0idb-x", SQUARE_APPLICATION_SECRET: "s" } as unknown as NodeJS.ProcessEnv)?.base, "https://connect.squareupsandbox.com");
  assert.equal(squareConfig({ SQUARE_APPLICATION_ID: "sq0idp-x", SQUARE_APPLICATION_SECRET: "s" } as unknown as NodeJS.ProcessEnv)?.base, "https://connect.squareup.com");
  assert.deepEqual([...SQUARE_SCOPES].sort(), ["MERCHANT_PROFILE_READ", "ORDERS_READ", "ORDERS_WRITE", "PAYMENTS_WRITE"]);
  const cfg = squareConfig({ SQUARE_APPLICATION_ID: "sq0idp-x", SQUARE_APPLICATION_SECRET: "s" } as unknown as NodeJS.ProcessEnv)!;
  const u = new URL(squareAuthorizeUrl(cfg, "ST", "https://b/api/pos/square/callback"));
  assert.equal(u.pathname, "/oauth2/authorize");
  assert.equal(u.searchParams.get("state"), "ST");
  assert.equal(u.searchParams.get("client_secret"), null);
});

t("refresh: under 7 days left, or no expiry, refreshes", () => {
  const now = Date.parse("2026-12-17T00:00:00Z");
  assert.equal(needsRefresh(null, now), true);
  assert.equal(needsRefresh("2026-12-20T00:00:00Z", now), true);
  assert.equal(needsRefresh("2027-01-10T00:00:00Z", now), false);
});

t("pushOrder: CreateOrder (PICKUP, ad-hoc lines, tax charge) then EXTERNAL payment for Square's total, keyed by the PFD order id", async () => {
  const calls: { url: string; body: any; auth: string | null }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body, auth: (init.headers as Record<string, string>).Authorization ?? null });
    if (url.endsWith("/v2/orders")) return new Response(JSON.stringify({ order: { id: "SQ-ORDER", total_money: { amount: 3706 } } }), { status: 200 });
    return new Response(JSON.stringify({ payment: { id: "SQ-PAY" } }), { status: 200 });
  }) as unknown as typeof fetch;
  const api = squareApi({ appId: "a", secret: "s", base: "https://sq", environment: "sandbox" }, fake);
  const o = toPosOrder(row(), new Date("2026-12-17T16:00:00Z"));
  const out = await api.pushOrder("TOKEN", "LOC", o, row().id);
  assert.equal(out.posOrderId, "SQ-ORDER");
  assert.equal(out.posPaymentId, "SQ-PAY");
  assert.equal(out.feeCents, 37);
  const [create, pay] = calls;
  assert.equal(create.body.idempotency_key, `pfd-order-${row().id}`);
  assert.equal(create.body.order.location_id, "LOC");
  assert.equal(create.body.order.fulfillments[0].type, "PICKUP");
  assert.equal(create.body.order.line_items[0].quantity, "2");
  assert.equal(create.body.order.line_items[0].base_price_money.amount, 1200);
  assert.equal(create.body.order.service_charges[0].amount_money.amount, 306);
  assert.equal(pay.body.source_id, "EXTERNAL");
  assert.equal(pay.body.amount_money.amount, 3706);
  assert.equal(pay.body.order_id, "SQ-ORDER");
  assert.equal(pay.body.external_details.source, "Premium Food Delivery");
  assert.ok(pay.body.idempotency_key.length <= 45);
  assert.equal(create.auth, "Bearer TOKEN");
});

t("Square errors carry the status and never the token", async () => {
  const fake = (async () => new Response(JSON.stringify({ errors: [{ code: "UNAUTHORIZED", detail: "Bearer EAAAsecret is bad" }] }), { status: 401 })) as unknown as typeof fetch;
  const api = squareApi({ appId: "a", secret: "s", base: "https://sq", environment: "sandbox" }, fake);
  await assert.rejects(api.listLocations("EAAAsecret"), (e: unknown) => e instanceof PosHttpError && e.status === 401 && !e.message.includes("EAAAsecret"));
});

t("ingest queues the POS step beside the print step and leaves orderDestinations() alone", () => {
  const c = src("lib/canonical.ts");
  assert.match(c, /attempt\("pos queue"/);
  const dest = c.slice(c.indexOf("export function orderDestinations"), c.indexOf("export function appDeliveryOutcome"));
  assert.equal(dest.includes("pos"), false);
});

t("no POS route returns a token column", () => {
  for (const p of ["app/api/crm/restaurants/[id]/pos/route.ts", "app/api/pos/square/callback/route.ts", "app/api/pos/square/location/route.ts", "app/api/pos/push-worker/route.ts"]) {
    const s = src(p);
    assert.equal(/NextResponse\.json\([^)]*token_enc/.test(s), false, p);
  }
});

(async () => {
  for (const [name, fn] of queue) {
    try {
      await fn();
      passed++;
    } catch (err) {
      console.error(`FAIL ${name}`);
      throw err;
    }
  }
  console.log(`test-pos: ${passed} passed`);
})();
