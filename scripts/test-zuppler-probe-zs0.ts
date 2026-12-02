/**
 * ZS0 follow-up probe (lib/zuppler-api/probe-zs0.ts): read-only, and nothing
 * customer-shaped survives into the log. Fakes only - no network.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertReadOnly,
  cleanUrl,
  ORDERS_GRAPHQL,
  ProbeRefused,
  runZs0Probe,
  sanitize,
  summarizeV4,
} from "../lib/zuppler-api/probe-zs0";
import { ZupplerAuth, type StoredTokens, type TokenStore } from "../lib/zuppler-api/auth";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const UUID = "3c437f87-1111-4222-8333-444455556666";

t("GETs are allowed; every write-looking path is refused before the network", () => {
  assertReadOnly("GET", `https://payments-api.zuppler.com/v5/transactions?billable_id=${UUID}&billable_type=order`);
  assertReadOnly("GET", `https://orders-api.zuppler.com/v4/orders/${UUID}`);
  assertReadOnly("GET", `https://payments-api.zuppler.com/graphql?query=${encodeURIComponent("query { __schema { mutationType { fields { name } } } }")}`);
  for (const [m, u] of [
    ["POST", "https://payments-api.zuppler.com/v5/create_transaction"],
    ["POST", `https://payments-api.zuppler.com/v5/payments/9/adjustments`],
    ["POST", `https://payments-api.zuppler.com/v5/orders/${UUID}/refund`],
    ["POST", "https://payments-api.zuppler.com/v5/transactions/9"],
    ["GET", `https://orders-api5.zuppler.com/v5/orders/${UUID}/edit`],
    ["GET", `https://orders-api.zuppler.com/v4/orders/${UUID}/adjustments.json`],
    ["GET", `https://payments-api.zuppler.com/v5/orders/${UUID}/refund`],
    ["GET", "https://payments-api.zuppler.com/v5/create_transaction"],
    ["GET", `https://orders-api5.zuppler.com/v5/orders/${UUID}/update_time`],
    ["GET", `https://orders-api.zuppler.com/v4/orders/${UUID}/cancel`],
    ["PUT", `https://orders-api.zuppler.com/v4/orders/${UUID}`],
    ["DELETE", `https://orders-api.zuppler.com/v4/orders/${UUID}`],
    ["GET", "https://payments-api.zuppler.com/graphql?query=mutation%20%7Bx%7D"],
  ]) {
    assert.throws(() => assertReadOnly(m, u), ProbeRefused, `${m} ${u}`);
  }
});

t("POST to payments only for the two reads, with only the read keys", () => {
  const tx = "https://payments-api.zuppler.com/v5/transactions";
  const bal = "https://payments-api.zuppler.com/v5/transactions/balance";
  assertReadOnly("POST", tx, JSON.stringify({ billable_id: UUID, billable_type: "order", page: 1, per_page: 100 }));
  assertReadOnly("POST", bal, JSON.stringify({ billable_id: UUID, billable_type: "order" }));
  assert.throws(() => assertReadOnly("POST", tx, JSON.stringify({ transaction: { amount: 100 } })), ProbeRefused);
  assert.throws(() => assertReadOnly("POST", bal, JSON.stringify({ billable_id: UUID, billable_type: "order", amount: 5 })), ProbeRefused);
  assert.throws(() => assertReadOnly("POST", tx, JSON.stringify({ billable_id: UUID, billable_type: "account" })), ProbeRefused);
  assert.throws(() => assertReadOnly("POST", tx, "not json"), ProbeRefused);
});

t("POST only to the orders GraphQL, and only a query", () => {
  assertReadOnly("POST", ORDERS_GRAPHQL, JSON.stringify({ query: "query { __type(name: \"Order\") { name } }" }));
  assert.throws(() => assertReadOnly("POST", ORDERS_GRAPHQL, JSON.stringify({ query: "mutation { editOrder(id: 1) { id } }" })), ProbeRefused);
  assert.throws(() => assertReadOnly("POST", ORDERS_GRAPHQL, JSON.stringify({ query: "query { a } mutation { b }" })), ProbeRefused);
  assert.throws(() => assertReadOnly("POST", "https://payments-api.zuppler.com/graphql", JSON.stringify({ query: "query { a }" })), ProbeRefused);
});

t("sanitize keeps names, statuses and money, drops customer data", () => {
  const out = JSON.stringify(
    sanitize({
      transactions: [
        { id: 991, status: "captured", type: "auth", amount: 4210, customer_name: "Jane Doe", email: "jane@x.com", card_last4: "4242", description: "Order for Jane" },
        { id: 992, status: "refunded", type: "refund", amount: -500, phone: "+1 504 555 1234" },
      ],
      balance: 3710,
      status: "jane@x.com",
      token: "abcdefghijklmnopqrstuvwxyz0123456789",
    })
  );
  for (const bad of ["Jane", "jane@x.com", "4242", "555", "abcdefghijklmnop", "991"]) assert.ok(!out.includes(bad), `leaked ${bad}: ${out}`);
  for (const good of ["captured", "refunded", "auth", "refund", "4210", "3710", "customer_name", "card_last4"]) assert.ok(out.includes(good), `missing ${good}: ${out}`);
});

t("v4 summary keeps only action name/url/method and form field names", () => {
  const s = summarizeV4({
    order: {
      uuid: UUID,
      customer: { name: "Jane Doe", email: "jane@x.com" },
      actions: [
        { name: "modify_tip", method: "post", url: `https://orders-api.zuppler.com/v4/orders/${UUID}/adjustments.json?auth=abcdefghijklmnopqrstuvwxyz0123`, interactive: true, fields: [{ name: "tip", value: 700, label: "Jane's tip" }, { name: "note", value: "for Jane" }] },
        { name: "cancel", method: "put", url: `/v4/orders/${UUID}/cancel`, form: { reason: "Jane asked" } },
      ],
      links: { self: { href: `https://orders-api.zuppler.com/v4/orders/${UUID}`, method: "get" } },
    },
  });
  const out = JSON.stringify(s);
  for (const bad of ["Jane", "jane@x.com", "700", "abcdefghijklmnop", UUID]) assert.ok(!out.includes(bad), `leaked ${bad}: ${out}`);
  assert.deepEqual(s.actions[0].fieldNames, ["tip", "note"]);
  assert.deepEqual(s.actions[1].fieldNames, ["reason"]);
  assert.equal(s.actions[0].method, "POST");
  assert.equal(s.actions[0].url, "orders-api.zuppler.com/v4/orders/{uuid}/adjustments.json (+query: auth)");
  assert.equal(s.links[0].rel, "self");
  assert.equal(cleanUrl("https://x.zuppler.com/v5/accounts/12345"), "x.zuppler.com/v5/accounts/{id}");
});

t("runZs0Probe makes only the approved reads, and logs no customer data", async () => {
  const calls: { method: string; url: string; auth: boolean; body: string | null }[] = [];
  const fakeFetch = async (url: string, init: RequestInit = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    const auth = Boolean((init.headers as any)?.Authorization);
    calls.push({ method, url, auth, body: typeof init.body === "string" ? init.body : null });
    if (url.includes("users-api5")) return new Response(JSON.stringify({ oauth_token: "tok_abcdefghijklmnopqrstuvwxyz", token_expires_at: Date.now() / 1000 + 86400 }));
    if (url.endsWith("/v5/transactions/balance")) return new Response(JSON.stringify({ balance: 3710, currency: "USD" }));
    if (url.endsWith("/v5/transactions")) return new Response(JSON.stringify({ transactions: [{ status: "captured", type: "capture", amount: 4210, email: "jane@x.com", card: { last4: "4242", holder: "Jane Doe" } }] }));
    const body = JSON.parse(String(init.body));
    if (body.variables) return new Response(JSON.stringify({ data: { order: { uuid: UUID, state: "confirmed", totals: { total: 4710, tip: 700 }, adjustments: [{ id: 5, state: "completed", tip: 200, total: 4710, deliveryCharge: 0, insertedAt: "2026-11-14T19:00:00Z", failReason: null }] } } }));
    return new Response(JSON.stringify({ data: { __type: { fields: [{ name: "tip", type: { kind: "SCALAR", name: "Int" } }] } } }));
  };
  let stored: StoredTokens = { accessToken: null, refreshToken: null, expiresAt: null, refreshExpiresAt: null, refreshedAt: null, consecutiveFailures: 0 };
  const store: TokenStore = {
    read: async () => stored,
    save: async (n) => { stored = { ...stored, accessToken: n.accessToken, expiresAt: n.expiresAt, refreshedAt: n.refreshedAt }; },
    recordFailure: async () => 1,
    tryLock: async () => true,
    unlock: async () => {},
  };
  const auth = new ZupplerAuth({ fetch: fakeFetch, store, user: "bridge@example.test", password: "pw-secret" });
  const out = await runZs0Probe({ fetch: fakeFetch, auth, orders: [{ uuid: UUID, short: "3c437f87", bridgeTotal: 47.1, revision: 1, why: "test" }] });
  const text = JSON.stringify(out);
  for (const bad of ["Jane", "jane@x.com", "4242", "tok_abc", "pw-secret", "bridge@example.test", UUID]) assert.ok(!text.includes(bad), `leaked ${bad}`);
  assert.ok(text.includes("captured") && text.includes("3710") && text.includes("4210"));
  assert.equal(out.adjustments[0].adjustments[0].tip, 200);
  assert.equal(out.adjustments[0].adjustments[0].state, "completed");
  assert.deepEqual(out.adjustment_type.fields, ["tip: Int"]);
  for (const c of calls.filter((c) => !c.url.includes("users-api5"))) {
    if (c.url.includes("payments-api")) {
      assert.equal(c.method, "POST");
      assert.ok(c.auth, "payments calls carry the bridge token");
      assert.ok(Object.keys(JSON.parse(c.body!)).every((k) => ["billable_id", "billable_type", "page", "per_page"].includes(k)));
    } else {
      assert.equal(c.url, ORDERS_GRAPHQL);
      assert.ok(!c.auth && !/mutation/.test(c.body ?? ""));
      assert.ok(!/userEmail|userName|userId|comments/.test(c.body ?? ""), "no staff/customer fields asked for");
    }
  }
});

t("route: cron-secret guarded, runs once, expires, cron registered", () => {
  const r = src("app/api/zuppler/probe-zs0/route.ts");
  assert.match(r, /constantTimeEquals\(/);
  assert.match(r, /PROBE_EXPIRES_AT/);
  assert.match(r, /insert\(\{ key: CLAIM_KEY/);
  assert.ok(src("vercel.json").includes('"/api/zuppler/probe-zs0"'));
  const lib = src("lib/zuppler-api/probe-zs0.ts");
  assert.ok(!/\.(update|insert|upsert|delete)\(/.test(lib), "the probe lib never writes to the bridge DB");
});

(async () => {
  for (const [name, fn] of queue) {
    try {
      await fn();
      passed++;
      console.log(`  ok  ${name}`);
    } catch (err) {
      console.error(`  FAIL ${name}\n`, err);
      process.exit(1);
    }
  }
  console.log(`\nzuppler probe zs0: ${passed} passed`);
})();
