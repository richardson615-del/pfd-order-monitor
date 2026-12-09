/**
 * ZX6a (lib/zds.ts): the ZDS capture endpoint. Catch-all on every method and
 * path, the Location Key search (header / query / body), redaction (the key,
 * credentials, phones, emails), wrong key -> 401 and still stored, the reply
 * switch, and that nothing here can reach order ingest.
 * Fakes only - no network, no database.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  captureZdsRequest,
  findLocationKey,
  parseBody,
  parseCaptureReply,
  redact,
  zdsPath,
  zdsReply,
  REDACTED,
  RETENTION_DAYS,
  ZDS_METHODS,
  type CaptureReply,
  type ZdsRequestRow,
  type ZdsStore,
} from "../lib/zds";
import { parseListLimit } from "../lib/zds-store";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const KEY = "zds-test-location-key-8f2c1a9e";
const BASE = "https://pfd-order-monitor.vercel.app/api/zds";

function fakeStore(mode: CaptureReply = "ok", opts: { failInsert?: boolean; failMode?: boolean } = {}) {
  const rows: ZdsRequestRow[] = [];
  const pruned: Date[] = [];
  const store: ZdsStore = {
    async captureReply() {
      if (opts.failMode) throw new Error("db down");
      return mode;
    },
    async insert(row) {
      if (opts.failInsert) throw new Error("db down");
      rows.push(row);
    },
    async prune(d) {
      pruned.push(d);
    },
  };
  return { store, rows, pruned };
}

const json = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${BASE}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

// ------------------------------------------------------------------ ZP log line

t("ZP: each request logs one line of names and outcome - never the key, a header value or a body value", async () => {
  const { store } = fakeStore();
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await captureZdsRequest(
      json("POST", "/orders?store=99", { order_id: "A123", customer: { name: "Pat", phone: "615-555-0100" }, location_key: KEY }, { "x-api-key": "not-our-key-value" }),
      ["orders"],
      { store, locationKey: KEY },
    );
  } finally {
    console.log = orig;
  }
  const line = lines.find((l) => l.startsWith("zds request "));
  assert.ok(line, lines.join("\n"));
  const o = JSON.parse(line!.slice("zds request ".length));
  assert.equal(o.path, "/orders");
  assert.deepEqual(o.body_keys, ["customer", "location_key", "order_id"]);
  assert.deepEqual(o.query_keys, ["store"]);
  assert.ok(o.header_names.includes("x-api-key"));
  assert.equal(o.key_location, "body");
  assert.equal(o.status, 200);
  for (const secret of [KEY, "not-our-key-value", "A123", "Pat", "615-555-0100", "99"]) {
    assert.ok(!line!.includes(secret), `log line leaks ${secret}`);
  }
});

// ------------------------------------------------------------------ catch-all

t("route: optional catch-all exports every method and never imports ingest", () => {
  const route = src("app/api/zds/[[...path]]/route.ts");
  for (const m of ZDS_METHODS) assert.match(route, new RegExp(`export const ${m} = handle;`), m);
  const code = (f: string) => f.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const f of [route, src("lib/zds.ts"), src("lib/zds-store.ts")]) {
    assert.doesNotMatch(code(f), /ingest|canonical|insertOrder|from\("orders"\)|print-queue|push"/i);
  }
});

t("every method on every path is captured and answered", async () => {
  const { store, rows } = fakeStore();
  const paths: [string[] | undefined, string][] = [
    [undefined, "/"],
    [["orders"], "/orders"],
    [["api", "v1", "vendors", "42", "availability"], "/api/v1/vendors/42/availability"],
  ];
  for (const m of ZDS_METHODS) {
    for (const [segs, expected] of paths) {
      const hasBody = m !== "GET" && m !== "HEAD";
      const req = new Request(`${BASE}${expected === "/" ? "" : expected}?location_key=${KEY}`, {
        method: m,
        ...(hasBody ? { body: "{}", headers: { "content-type": "application/json" } } : {}),
      });
      const reply = await captureZdsRequest(req, segs, { store, locationKey: KEY });
      assert.equal(reply.status, 200, `${m} ${expected}`);
      if (m === "HEAD") assert.equal(reply.body, null);
      else assert.deepEqual(reply.body, { success: true });
      const row = rows[rows.length - 1];
      assert.equal(row.method, m);
      assert.equal(row.path, expected);
      assert.equal(row.key_location, "query");
    }
  }
  assert.equal(rows.length, ZDS_METHODS.length * paths.length);
});

t("zdsPath: always starts with /", () => {
  assert.equal(zdsPath(undefined), "/");
  assert.equal(zdsPath([]), "/");
  assert.equal(zdsPath(["a", "b"]), "/a/b");
});

// ------------------------------------------------------------------ key search

t("key found in a header: whole value, Bearer, Token, name=value, Basic user or password", () => {
  const q = new URLSearchParams();
  const body = parseBody("", null);
  const at = (h: Record<string, string>) => findLocationKey({ headers: new Headers(h), query: q, body }, KEY);
  assert.equal(at({ "x-location-key": KEY }), "header");
  assert.equal(at({ authorization: `Bearer ${KEY}` }), "header");
  assert.equal(at({ authorization: `Token token="${KEY}"` }), "header");
  assert.equal(at({ authorization: `Basic ${Buffer.from(`${KEY}:`).toString("base64")}` }), "header");
  assert.equal(at({ authorization: `Basic ${Buffer.from(`pfd:${KEY}`).toString("base64")}` }), "header");
  assert.equal(at({ authorization: `Bearer ${KEY}x` }), "none");
  assert.equal(at({ "x-location-key": KEY.slice(0, -1) }), "none");
});

t("key found in the query, then the body (JSON deep, form, text)", () => {
  const h = new Headers();
  assert.equal(findLocationKey({ headers: h, query: new URLSearchParams({ k: KEY }), body: parseBody("", null) }, KEY), "query");
  assert.equal(findLocationKey({ headers: h, query: new URLSearchParams(), body: parseBody(JSON.stringify({ auth: { location: KEY } }), "application/json") }, KEY), "body");
  assert.equal(findLocationKey({ headers: h, query: new URLSearchParams(), body: parseBody(`location_key=${KEY}&a=1`, "application/x-www-form-urlencoded") }, KEY), "body");
  assert.equal(findLocationKey({ headers: h, query: new URLSearchParams(), body: parseBody(`<key>${KEY}</key>`, "text/xml") }, KEY), "body");
  assert.equal(findLocationKey({ headers: h, query: new URLSearchParams(), body: parseBody(JSON.stringify({ a: 1 }), "application/json") }, KEY), "none");
});

t("header wins over query and body", () => {
  const loc = findLocationKey(
    { headers: new Headers({ "x-key": KEY }), query: new URLSearchParams({ k: KEY }), body: parseBody(JSON.stringify({ k: KEY }), "application/json") },
    KEY,
  );
  assert.equal(loc, "header");
});

t("no key configured: nothing matches, not even an empty value", () => {
  for (const key of [null, undefined, ""]) {
    assert.equal(findLocationKey({ headers: new Headers({ a: "" }), query: new URLSearchParams({ k: "" }), body: parseBody("", null) }, key as any), "none");
  }
});

// ------------------------------------------------------------------- redaction

t("redaction: the key anywhere, credential-named fields, phones and emails; names and addresses kept", () => {
  const out = redact(
    {
      location_key: KEY,
      api_token: "abc",
      client_secret: "s",
      Authorization: "Bearer x",
      password: "p",
      vendor: { id: 42, note: `key is ${KEY} ok` },
      raw: KEY,
      customer: {
        name: "Ann Smith",
        phone: "5045551234",
        mobilePhone: "+1 504 555 1234",
        email: "ann@example.com",
        address: { street: "2401 St Ann St", city: "New Orleans", zip: "70119" },
      },
      notes: "call (504) 555-1234 or ann@example.com",
      order_number: "1702100000",
      cancellation_reason: "customer asked",
      items: [{ name: "Fried chicken", qty: 2 }],
      empty_token: "",
    },
    KEY,
  ) as any;
  assert.equal(out.location_key, REDACTED);
  assert.equal(out.api_token, REDACTED);
  assert.equal(out.client_secret, REDACTED);
  assert.equal(out.Authorization, REDACTED);
  assert.equal(out.password, REDACTED);
  assert.equal(out.raw, REDACTED);
  assert.equal(out.vendor.note, `key is ${REDACTED} ok`);
  assert.equal(out.vendor.id, 42);
  assert.equal(out.customer.name, "Ann Smith");
  assert.equal(out.customer.phone, REDACTED);
  assert.equal(out.customer.mobilePhone, REDACTED);
  assert.equal(out.customer.email, REDACTED);
  assert.deepEqual(out.customer.address, { street: "2401 St Ann St", city: "New Orleans", zip: "70119" });
  assert.equal(out.notes, `call ${REDACTED} or ${REDACTED}`);
  assert.equal(out.order_number, "1702100000");
  assert.equal(out.cancellation_reason, "customer asked");
  assert.deepEqual(out.items, [{ name: "Fried chicken", qty: 2 }]);
  assert.equal(out.empty_token, "");
});

t("stored row: header and query values never stored, body redacted, text bodies redacted", async () => {
  const { store, rows } = fakeStore();
  await captureZdsRequest(
    json("POST", "/orders?vendor_id=42&key=" + KEY, { customer: { name: "Ann", phone: "504-555-1234", email: "a@b.co" }, k: KEY }, { "x-location-key": KEY }),
    ["orders"],
    { store, locationKey: KEY },
  );
  const row = rows[0];
  const dump = JSON.stringify(row);
  assert.ok(!dump.includes(KEY), "the key never reaches the row");
  assert.ok(!dump.includes("504-555-1234") && !dump.includes("a@b.co"));
  assert.deepEqual(row.query_keys, ["key", "vendor_id"]);
  assert.ok(row.header_names.includes("x-location-key") && row.header_names.includes("content-type"));
  assert.equal(row.body_format, "json");
  assert.equal((row.body_json as any).customer.name, "Ann");
  assert.equal(row.key_location, "header");

  await captureZdsRequest(
    new Request(`${BASE}/x`, { method: "POST", headers: { "content-type": "text/plain" }, body: `key=${KEY} phone +15045551234 mail z@y.org` }),
    ["x"],
    { store, locationKey: KEY },
  );
  assert.equal(rows[1].body_format, "text");
  assert.equal(rows[1].body_text, `key=${REDACTED} phone ${REDACTED} mail ${REDACTED}`);
  assert.equal(rows[1].body_json, null);
});

// -------------------------------------------------------------- auth & replies

t("wrong or missing key: 401 and still stored with auth_ok=false", async () => {
  const { store, rows } = fakeStore();
  const r1 = await captureZdsRequest(json("POST", "/orders", { a: 1 }, { authorization: "Bearer nope" }), ["orders"], { store, locationKey: KEY });
  const r2 = await captureZdsRequest(new Request(`${BASE}/orders`), ["orders"], { store, locationKey: KEY });
  assert.equal(r1.status, 401);
  assert.equal(r2.status, 401);
  assert.deepEqual(r1.body, { success: false, error: "unauthorized" });
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.auth_ok === false && r.key_location === "none" && r.response_status === 401));
});

t("ZDS_LOCATION_KEY unset: 503 zds_not_configured, stored", async () => {
  const { store, rows } = fakeStore();
  const r = await captureZdsRequest(json("POST", "/orders", { k: KEY }), ["orders"], { store, locationKey: undefined });
  assert.equal(r.status, 503);
  assert.equal((r.body as any).error, "zds_not_configured");
  assert.equal(rows[0].auth_ok, false);
  assert.equal(rows[0].response_status, 503);
});

t("reply switch: ok -> 200 success; unavailable -> 422 available:false; anything else is ok", async () => {
  assert.equal(parseCaptureReply("unavailable"), "unavailable");
  assert.equal(parseCaptureReply(" Unavailable "), "unavailable");
  for (const v of [null, undefined, "", "ok", "off", 1]) assert.equal(parseCaptureReply(v), "ok");

  const un = fakeStore("unavailable");
  const r = await captureZdsRequest(json("POST", "/quote", {}, { "x-key": KEY }), ["quote"], { store: un.store, locationKey: KEY });
  assert.equal(r.status, 422);
  assert.deepEqual(r.body, { success: false, available: false, error: "delivery_unavailable" });
  assert.equal(un.rows[0].reply_mode, "unavailable");
  assert.equal(un.rows[0].response_status, 422);

  // unavailable never turns a bad key into a 422
  assert.equal(zdsReply({ method: "POST", configured: true, authOk: false, mode: "unavailable" }).status, 401);
});

t("setting unreadable: reply is ok; insert failing: reply still goes out", async () => {
  const a = fakeStore("unavailable", { failMode: true });
  assert.equal((await captureZdsRequest(json("POST", "/o", {}, { "x-key": KEY }), ["o"], { store: a.store, locationKey: KEY })).status, 200);
  const b = fakeStore("ok", { failInsert: true });
  const orig = console.error;
  console.error = () => {};
  try {
    assert.equal((await captureZdsRequest(json("POST", "/o", {}, { "x-key": KEY }), ["o"], { store: b.store, locationKey: KEY })).status, 200);
  } finally {
    console.error = orig;
  }
});

t("retention: prunes rows older than 14 days on each capture", async () => {
  const { store, pruned } = fakeStore();
  const now = new Date("2026-12-09T20:00:00Z");
  await captureZdsRequest(new Request(`${BASE}/`), [], { store, locationKey: KEY, now: () => now });
  assert.equal(RETENTION_DAYS, 14);
  assert.equal(pruned[0].toISOString(), "2026-11-25T20:00:00.000Z");
});

t("oversized body is cut and flagged; size is the real size", async () => {
  const { store, rows } = fakeStore();
  const big = "x".repeat(300 * 1024);
  await captureZdsRequest(new Request(`${BASE}/b`, { method: "POST", headers: { "content-type": "text/plain", "x-key": KEY }, body: big }), ["b"], { store, locationKey: KEY });
  assert.equal(rows[0].size_bytes, 300 * 1024);
  assert.equal(rows[0].truncated, true);
  assert.ok((rows[0].body_text ?? "").length <= 64 * 1024);
});

// -------------------------------------------------------------- wiring & docs

t("admin list limit: default 50, max 200", () => {
  assert.equal(parseListLimit(null), 50);
  assert.equal(parseListLimit("abc"), 50);
  assert.equal(parseListLimit("0"), 50);
  assert.equal(parseListLimit("10"), 10);
  assert.equal(parseListLimit("9999"), 200);
});

t("migration 080, CRM read route, health block and contract are wired", () => {
  const sql = src("db/migrations/080_zds_inbound_requests.sql");
  assert.match(sql, /\('zds_capture_reply', 'ok', 'migration 080'\)/);
  assert.match(sql, /create table if not exists zds_inbound_requests/);
  assert.match(sql, /enable row level security/);
  assert.match(src("lib/expected-migrations.ts"), /"080_zds_inbound_requests\.sql"/);
  const list = src("app/api/crm/zds/requests/route.ts");
  assert.match(list, /authorizeCrmWrite\(req\)/);
  assert.match(src("app/api/health/route.ts"), /body\.zds = await collectZdsHealth\(\)/);
  const c = src("docs/crm-bridge-contract.md");
  assert.match(c, /## ZDS receiver \(capture\) \(ZX6a/);
  assert.match(c, /GET \/api\/crm\/zds\/requests/);
  assert.ok(c.includes("2026-12-09.1 was ZX1"));
  // the middleware session gate must not swallow Zuppler's calls
  assert.doesNotMatch(src("middleware.ts"), /\/api\/zds/);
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
  console.log(`\nzds capture (ZX6a): ${passed} passed`);
})();
