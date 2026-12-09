/**
 * ZA1 (docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA1): the Zuppler API
 * client - token refresh timing, single flight, 401 -> refresh once -> fail,
 * redaction, paging to the last page, id batching, fail-closed, timeout and
 * backoff. Shapes from docs/reports/2026-12-zuppler-api-probe.md. Mocks only:
 * no network, no database, fake tokens.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseTokenResponse,
  refreshDue,
  toEpochMs,
  withAuthRetry,
  ZupplerAuth,
  type NewTokens,
  type StoredTokens,
  type TokenStore,
} from "../lib/zuppler-api/auth";
import { decryptToken, encryptToken } from "../lib/zuppler-api/crypto";
import {
  backoffMs,
  fetchWithTimeout,
  isRetryable,
  redact,
  ZupplerAuthError,
  ZupplerHttpError,
  ZupplerShapeError,
} from "../lib/zuppler-api/http";
import { batches, parseHit, searchBody, searchOrders, utcNoOffset, PER_PAGE } from "../lib/zuppler-api/search";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const H = 3600_000;
const T0 = Date.parse("2026-12-01T12:00:00Z");
const FAKE_ACCESS = "AAAAfakeAccessToken0000000000000000000000z"; // 43 chars like ZA0's, not real
const FAKE_ACCESS_2 = "BBBBfakeAccessToken0000000000000000000000z";
const FAKE_REFRESH = "RRRRfakeRefreshToken000000000000000000000z";
const FAKE_PASSWORD = "hunter2-fake-pw";

// ---------- helpers ----------
function memStore(init: Partial<StoredTokens> = {}) {
  const s = {
    tokens: { accessToken: null, refreshToken: null, expiresAt: null, refreshExpiresAt: null, refreshedAt: null, consecutiveFailures: 0, ...init } as StoredTokens,
    lockOwner: null as string | null,
    lockUntil: 0,
    failures: [] as string[],
    saves: 0,
  };
  const store: TokenStore = {
    async read() {
      return { ...s.tokens };
    },
    async save(n: NewTokens) {
      s.saves++;
      s.tokens = { accessToken: n.accessToken, refreshToken: n.refreshToken, expiresAt: n.expiresAt, refreshExpiresAt: n.refreshExpiresAt, refreshedAt: n.refreshedAt, consecutiveFailures: 0 };
      s.lockOwner = null;
      s.lockUntil = 0;
    },
    async recordFailure(reason) {
      s.failures.push(reason);
      s.tokens.consecutiveFailures++;
      s.lockOwner = null;
      s.lockUntil = 0;
      return s.tokens.consecutiveFailures;
    },
    async tryLock(owner, now, until) {
      if (s.lockOwner && s.lockUntil >= now) return false;
      s.lockOwner = owner;
      s.lockUntil = until;
      return true;
    },
    async unlock(owner) {
      if (s.lockOwner === owner) {
        s.lockOwner = null;
        s.lockUntil = 0;
      }
    },
  };
  return { s, store };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;
function fakeFetch(route: Route) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return route(url, init);
  };
  return { f, calls };
}

const tokenBody = (access = FAKE_ACCESS, now = T0) => ({
  oauth_token: access,
  refresh_token: FAKE_REFRESH,
  token_expires_at: Math.floor((now + 24 * H) / 1000),
  refresh_token_expires_at: Math.floor((now + 30 * 24 * H) / 1000),
});

const hit = (i: number, extra: Record<string, unknown> = {}) => ({
  total: 4200 + i,
  state: "confirmed",
  uuid: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  channel_id: 3924,
  created_at: "2026-12-01T17:34:07",
  workflow_id: 7256,
  restaurant_id: 29924,
  workflow_node_id: "delivery",
  short_uuid: "abc",
  payment_type: "BRAINTREEINLINE2",
  order_type: "DELIVERY",
  order_at: "2026-12-01T18:36:07Z",
  ivr_code: "1",
  customer_name: "Fake Person",
  card_type: "visa",
  order_atom: "x",
  ...extra,
});
const page = (n: number, offset = 0) => ({ results: Array.from({ length: n }, (_, i) => hit(offset + i)), pagination: { page: 1, per_page: PER_PAGE, total: 0 } });
const noSleep = async () => {};

function auth(store: TokenStore, f: any, opts: Partial<ConstructorParameters<typeof ZupplerAuth>[0]> = {}) {
  return new ZupplerAuth({ fetch: f, store, now: () => T0, sleep: noSleep, user: "bridge@example.test", password: FAKE_PASSWORD, ...opts });
}

// ---------- refresh timing ----------
t("refreshDue: no token, no expiry, past 80% of lifetime, last minute -> due; fresh -> not due", () => {
  assert.equal(refreshDue({ accessToken: null, expiresAt: T0 + 24 * H, refreshedAt: T0 }, T0), true);
  assert.equal(refreshDue({ accessToken: "x", expiresAt: null, refreshedAt: T0 }, T0), true);
  const tok = { accessToken: "x", expiresAt: T0 + 24 * H, refreshedAt: T0 };
  assert.equal(refreshDue(tok, T0 + 19 * H), false, "79% of 24 h");
  assert.equal(refreshDue(tok, T0 + 19.2 * H), true, "80% of 24 h");
  assert.equal(refreshDue({ accessToken: "x", expiresAt: T0 + 30_000, refreshedAt: T0 - 10 * H }, T0), true, "inside the last minute");
});

t("toEpochMs reads epoch seconds (ZA0), epoch ms and ISO", () => {
  assert.equal(toEpochMs(1796233296), 1796233296000);
  assert.equal(toEpochMs(1796233296000), 1796233296000);
  assert.equal(toEpochMs("1796233296"), 1796233296000);
  assert.equal(toEpochMs("2026-12-02T12:00:00Z"), Date.parse("2026-12-02T12:00:00Z"));
  assert.equal(toEpochMs("nope"), null);
});

t("parseTokenResponse: ZA0 field names, nested under user, expires_in, and no-token = shape error", () => {
  const a = parseTokenResponse(tokenBody(), T0, "password");
  assert.equal(a.accessToken, FAKE_ACCESS);
  assert.equal(a.refreshToken, FAKE_REFRESH);
  assert.equal(a.expiresAt, T0 + 24 * H);
  assert.equal(a.refreshExpiresAt, T0 + 30 * 24 * H);
  const b = parseTokenResponse({ user: { oauth_token: FAKE_ACCESS, expires_in: 3600 } }, T0, "refresh");
  assert.equal(b.expiresAt, T0 + H);
  assert.equal(b.refreshToken, null);
  assert.throws(() => parseTokenResponse({ message: "ok" }, T0, "password"), ZupplerShapeError);
});

// ---------- sign-in / refresh ----------
t("cached fresh token: no Zuppler call at all", async () => {
  const { store } = memStore({ accessToken: FAKE_ACCESS, expiresAt: T0 + 20 * H, refreshedAt: T0 - 4 * H });
  const { f, calls } = fakeFetch(() => json({}, 500));
  assert.equal(await auth(store, f).getToken(), FAKE_ACCESS);
  assert.equal(calls.length, 0);
});

t("due + valid refresh token -> /refresh_token, not the password", async () => {
  const { s, store } = memStore({ accessToken: FAKE_ACCESS, refreshToken: FAKE_REFRESH, expiresAt: T0 + 2 * H, refreshedAt: T0 - 22 * H, refreshExpiresAt: T0 + 10 * 24 * H });
  const { f, calls } = fakeFetch((url) => (url.endsWith("/refresh_token") ? json(tokenBody(FAKE_ACCESS_2)) : json({}, 500)));
  assert.equal(await auth(store, f).getToken(), FAKE_ACCESS_2);
  assert.deepEqual(calls.map((c) => c.url), ["https://users-api5.zuppler.com/v5/refresh_token"]);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { refresh_token: FAKE_REFRESH });
  assert.equal(s.saves, 1);
  assert.equal(s.lockOwner, null, "lease released");
});

t("refresh refused -> falls back to email + password sign-in", async () => {
  const { store } = memStore({ refreshToken: FAKE_REFRESH, refreshExpiresAt: T0 + 24 * H });
  const { f, calls } = fakeFetch((url) => (url.endsWith("/refresh_token") ? json({ error: "x" }, 401) : json(tokenBody())));
  assert.equal(await auth(store, f).getToken(), FAKE_ACCESS);
  assert.deepEqual(calls.map((c) => c.url.split("/v5")[1]), ["/refresh_token", "/get_auth_token"]);
  assert.deepEqual(Object.keys(JSON.parse(String(calls[1].init.body))), ["email", "password"]);
});

t("single flight: 5 parallel getToken() calls on one instance -> one sign-in", async () => {
  const { store } = memStore();
  let resolve!: () => void;
  const gate = new Promise<void>((r) => (resolve = r));
  const { f, calls } = fakeFetch(async () => {
    await gate;
    return json(tokenBody());
  });
  const a = auth(store, f);
  const all = Promise.all(Array.from({ length: 5 }, () => a.getToken()));
  await new Promise((r) => setTimeout(r, 5));
  resolve();
  assert.deepEqual(await all, Array(5).fill(FAKE_ACCESS));
  assert.equal(calls.length, 1);
});

t("single flight across runs: lease held elsewhere -> wait for the winner's token, never sign in", async () => {
  const { s, store } = memStore();
  s.lockOwner = "other-run";
  s.lockUntil = T0 + 30_000;
  const { f, calls } = fakeFetch(() => json(tokenBody()));
  let slept = 0;
  const a = auth(store, f, {
    sleep: async () => {
      slept++;
      if (slept === 2) s.tokens = { ...s.tokens, accessToken: FAKE_ACCESS_2, expiresAt: T0 + 24 * H, refreshedAt: T0 };
    },
  });
  assert.equal(await a.getToken(), FAKE_ACCESS_2);
  assert.equal(calls.length, 0);
});

t("lease held and no token ever appears -> ZupplerAuthError, no sign-in", async () => {
  const { s, store } = memStore();
  s.lockOwner = "other-run";
  s.lockUntil = T0 + 30_000;
  const { f, calls } = fakeFetch(() => json(tokenBody()));
  await assert.rejects(auth(store, f).getToken(), ZupplerAuthError);
  assert.equal(calls.length, 0);
});

t("not configured -> ZupplerAuthError naming the env vars (names only), failure recorded", async () => {
  const { s, store } = memStore();
  const { f } = fakeFetch(() => json(tokenBody()));
  await assert.rejects(auth(store, f, { user: null, password: null }).getToken(), /ZUPPLER_API_USER/);
  assert.equal(s.tokens.consecutiveFailures, 1);
});

t("sign-in failures count up (ZA4's 3-in-a-row input) and reset on success", async () => {
  const { s, store } = memStore();
  let ok = false;
  const { f } = fakeFetch(() => (ok ? json(tokenBody()) : json({ error: "bad" }, 403)));
  const a = auth(store, f);
  for (let i = 0; i < 3; i++) await assert.rejects(a.getToken(), ZupplerAuthError);
  assert.equal(s.tokens.consecutiveFailures, 3);
  ok = true;
  await a.getToken();
  assert.equal(s.tokens.consecutiveFailures, 0);
});

// ---------- 401 handling ----------
t("401 -> refresh once -> retry succeeds with the new token", async () => {
  const { store } = memStore({ accessToken: FAKE_ACCESS, refreshToken: FAKE_REFRESH, expiresAt: T0 + 20 * H, refreshedAt: T0, refreshExpiresAt: T0 + 20 * 24 * H });
  const { f } = fakeFetch(() => json(tokenBody(FAKE_ACCESS_2)));
  const a = auth(store, f);
  const seen: string[] = [];
  const res = await withAuthRetry(a, async (tok) => {
    seen.push(tok);
    return tok === FAKE_ACCESS ? new Response("Unauthorized", { status: 401 }) : json({ ok: true });
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [FAKE_ACCESS, FAKE_ACCESS_2]);
});

t("401 twice -> ZupplerAuthError, exactly one refresh", async () => {
  const { store } = memStore({ accessToken: FAKE_ACCESS, expiresAt: T0 + 20 * H, refreshedAt: T0 });
  const { f, calls } = fakeFetch(() => json(tokenBody(FAKE_ACCESS_2)));
  let n = 0;
  await assert.rejects(
    withAuthRetry(auth(store, f), async () => {
      n++;
      return new Response("Unauthorized", { status: 401 });
    }),
    ZupplerAuthError
  );
  assert.equal(n, 2);
  assert.equal(calls.length, 1, "one sign-in");
});

// ---------- redaction ----------
t("redact: known secrets and anything token-shaped are removed; uuids survive", () => {
  const out = redact(`bad ${FAKE_PASSWORD} Bearer ${FAKE_ACCESS} order 5a06d750-3cd8-4c09-913d-8000f676a445`, [FAKE_PASSWORD]);
  assert.ok(!out.includes(FAKE_PASSWORD));
  assert.ok(!out.includes(FAKE_ACCESS));
  assert.ok(out.includes("5a06d750-3cd8-4c09-913d-8000f676a445"));
});

t("a sign-in error that echoes the password or a token never surfaces either (thrown or recorded)", async () => {
  const { s, store } = memStore();
  const { f } = fakeFetch(() => {
    throw new Error(`boom ${FAKE_PASSWORD} ${FAKE_ACCESS}`);
  });
  const err = await auth(store, f).getToken().catch((e) => e);
  assert.ok(err instanceof ZupplerAuthError);
  for (const text of [err.message, ...s.failures]) {
    assert.ok(!text.includes(FAKE_PASSWORD), "password leaked");
    assert.ok(!text.includes(FAKE_ACCESS), "token leaked");
  }
});

t("no console.* in lib/zuppler-api prints a token variable", () => {
  for (const f of ["auth.ts", "search.ts", "token-store.ts", "crypto.ts", "http.ts", "index.ts"]) {
    const code = src(`lib/zuppler-api/${f}`);
    assert.ok(!/console\.(log|error|warn|info)\([^)]*(token|password|Bearer)/i.test(code), `${f} logs a secret-looking value`);
  }
});

// ---------- crypto ----------
t("tokens encrypt at rest: round trip, random IV, wrong key or garbage -> null", () => {
  const a = encryptToken(FAKE_ACCESS, "key-material-one");
  const b = encryptToken(FAKE_ACCESS, "key-material-one");
  assert.notEqual(a, b);
  assert.ok(!a.includes(FAKE_ACCESS));
  assert.equal(decryptToken(a, "key-material-one"), FAKE_ACCESS);
  assert.equal(decryptToken(a, "key-material-two"), null);
  assert.equal(decryptToken("v1.x.y.z", "key-material-one"), null);
  assert.equal(decryptToken(null, "key-material-one"), null);
  assert.throws(() => encryptToken(FAKE_ACCESS, null), /ZUPPLER_API_PASSWORD/);
});

// ---------- search ----------
t("search body matches ZA0: UTC no offset, any_of ids, in_ranges, per_page 100", () => {
  const b = searchBody([29908, 29924], new Date("2026-12-01T00:00:00Z"), new Date("2026-12-02T00:00:00.500Z"), 2);
  assert.deepEqual(b.conditions[0], { field: "restaurant_id", op: "any_of", value: [29908, 29924] });
  assert.deepEqual(b.conditions[1], { field: "order_at", op: "in_ranges", value: [["2026-12-01T00:00:00", "2026-12-02T00:00:00"]] });
  assert.equal(b.page, 2);
  assert.equal(b.per_page, 100);
  assert.equal(utcNoOffset(new Date("2026-12-01T05:06:07.890Z")), "2026-12-01T05:06:07");
});

t("parseHit: ZA0 shape -> typed hit, created_at read as UTC, customer_name dropped", () => {
  const h = parseHit(hit(1), 0);
  assert.equal(h.createdAt, "2026-12-01T17:34:07.000Z");
  assert.equal(h.orderAt, "2026-12-01T18:36:07.000Z");
  assert.equal(h.restaurantId, 29924);
  assert.equal(h.workflowNodeId, "delivery");
  assert.ok(!("customer_name" in h) && !JSON.stringify(h).includes("Fake Person"));
  assert.throws(() => parseHit({ ...hit(1), uuid: "nope" }, 3), /results\[3\]\.uuid/);
  assert.throws(() => parseHit({ ...hit(1), state: null }, 0), ZupplerShapeError);
});

t("id batching: 25 restaurants -> batches of 10, 10, 5", () => {
  assert.deepEqual(batches(Array.from({ length: 25 }, (_, i) => i)).map((b) => b.length), [10, 10, 5]);
});

t("paging: follows pages until the first short page (pagination.total is always 0)", async () => {
  const { store } = memStore({ accessToken: FAKE_ACCESS, expiresAt: T0 + 20 * H, refreshedAt: T0 });
  const pages = [page(100, 0), page(100, 100), page(7, 200)];
  const { f, calls } = fakeFetch((url, init) => {
    assert.equal(url, "https://orders-api5.zuppler.com/v6/search");
    assert.equal((init.headers as any).Authorization, `Bearer ${FAKE_ACCESS}`);
    return json(pages[JSON.parse(String(init.body)).page - 1]);
  });
  const r = await searchOrders({ restaurantIds: [29908, 29924], from: new Date(T0 - H), to: new Date(T0) }, { fetch: f, auth: auth(store, f), sleep: noSleep });
  assert.equal(r.hits.length, 207);
  assert.equal(calls.length, 3);
});

t("batching in the request: 12 ids -> two calls with 10 and 2 ids; hits deduped by uuid", async () => {
  const { store } = memStore({ accessToken: FAKE_ACCESS, expiresAt: T0 + 20 * H, refreshedAt: T0 });
  const sizes: number[] = [];
  const { f } = fakeFetch((_, init) => {
    sizes.push(JSON.parse(String(init.body)).conditions[0].value.length);
    return json(page(3, 0)); // same 3 uuids both times
  });
  const r = await searchOrders({ restaurantIds: Array.from({ length: 12 }, (_, i) => 30000 + i), from: new Date(T0 - H), to: new Date(T0) }, { fetch: f, auth: auth(store, f), sleep: noSleep });
  assert.deepEqual(sizes, [10, 2]);
  assert.equal(r.hits.length, 3);
});

t("fail closed: page 2 keeps failing 503 -> throws, no partial hits returned", async () => {
  const { store } = memStore({ accessToken: FAKE_ACCESS, expiresAt: T0 + 20 * H, refreshedAt: T0 });
  let n = 0;
  const { f } = fakeFetch((_, init) => {
    n++;
    return JSON.parse(String(init.body)).page === 1 ? json(page(100)) : json({ error: "x" }, 503);
  });
  await assert.rejects(
    searchOrders({ restaurantIds: [1], from: new Date(T0 - H), to: new Date(T0) }, { fetch: f, auth: auth(store, f), sleep: noSleep }),
    (e: any) => e instanceof ZupplerHttpError && e.status === 503
  );
  assert.equal(n, 1 + 3, "page 1 once, page 2 three tries");
});

t("fail closed: a schema surprise on any page throws ZupplerShapeError", async () => {
  const { store } = memStore({ accessToken: FAKE_ACCESS, expiresAt: T0 + 20 * H, refreshedAt: T0 });
  for (const body of [{ orders: [] }, { results: [], nopagination: true }, { results: [{ ...hit(1), restaurant_id: "abc" }], pagination: {} }, ["x"]]) {
    const { f } = fakeFetch(() => json(body));
    await assert.rejects(
      searchOrders({ restaurantIds: [1], from: new Date(T0 - H), to: new Date(T0) }, { fetch: f, auth: auth(store, f), sleep: noSleep }),
      ZupplerShapeError
    );
  }
});

t("400 is final (no retry); 503 then 200 succeeds after a backoff; ZP2: 429 is final (no retry)", async () => {
  const { store } = memStore({ accessToken: FAKE_ACCESS, expiresAt: T0 + 20 * H, refreshedAt: T0 });
  let n = 0;
  const { f } = fakeFetch(() => (n++, json({}, 400)));
  await assert.rejects(searchOrders({ restaurantIds: [1], from: new Date(T0 - H), to: new Date(T0) }, { fetch: f, auth: auth(store, f), sleep: noSleep }), ZupplerHttpError);
  assert.equal(n, 1);
  let m = 0;
  const waits: number[] = [];
  const { f: g } = fakeFetch(() => (m++ === 0 ? json({}, 503) : json(page(2))));
  const r = await searchOrders(
    { restaurantIds: [1], from: new Date(T0 - H), to: new Date(T0) },
    { fetch: g, auth: auth(store, g), sleep: async (ms) => void waits.push(ms), random: () => 0.5 }
  );
  assert.equal(r.hits.length, 2);
  assert.deepEqual(waits, [250]);
  // ZP2: Zuppler's 429 is not retried - one call, no wait, a ZupplerHttpError with status 429.
  let k = 0;
  const w429: number[] = [];
  const { f: h } = fakeFetch(() => (k++, json({}, 429)));
  await assert.rejects(
    searchOrders({ restaurantIds: [1], from: new Date(T0 - H), to: new Date(T0) }, { fetch: h, auth: auth(store, h), sleep: async (ms) => void w429.push(ms) }),
    (e: any) => e instanceof ZupplerHttpError && e.status === 429
  );
  assert.equal(k, 1);
  assert.deepEqual(w429, []);
});

t("classifier + backoff + timeout", async () => {
  assert.equal(isRetryable(null), true);
  assert.equal(isRetryable(429), true);
  assert.equal(isRetryable(503), true);
  assert.equal(isRetryable(400), false);
  assert.equal(isRetryable(401), false);
  assert.equal(backoffMs(1, () => 0.999), 499);
  assert.equal(backoffMs(2, () => 0.5), 500);
  assert.equal(backoffMs(10, () => 0.999), 3996, "capped at 4 s");
  const hang = (_: string, init?: RequestInit) =>
    new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const e = await fetchWithTimeout(hang, "https://x.test", {}, 20).catch((x) => x);
  assert.ok(e instanceof ZupplerHttpError && e.status === null && /timeout/.test(e.message));
});

// ---------- schema + first_seen_via ----------
t("migration 071 adds the token table, poll runs and orders.first_seen_via; RLS on", () => {
  const sql = src("db/migrations/071_zuppler_api.sql");
  for (const want of ["create table if not exists zuppler_api_tokens", "create table if not exists zuppler_poll_runs", "add column if not exists first_seen_via", "zuppler_api_tokens enable row level security", "zuppler_poll_runs enable row level security"]) {
    assert.ok(sql.includes(want), want);
  }
  assert.ok(src("lib/expected-migrations.ts").includes('"071_zuppler_api.sql"'));
});

t("first_seen_via is written on insert only, and every Zuppler path names itself", () => {
  const canonical = src("lib/canonical.ts");
  const insertAt = canonical.indexOf('.from("orders")\n    .insert({');
  const updateAt = canonical.indexOf('.from("orders")\n      .update({');
  assert.ok(insertAt > 0 && updateAt > 0);
  const firstSeen = canonical.indexOf("first_seen_via: input.firstSeenVia");
  assert.ok(firstSeen > insertAt, "set in the insert");
  assert.equal(canonical.split("first_seen_via").length - 1, 1, "only the insert field: never in the update");
  assert.ok(src("app/api/ingest/zuppler/route.ts").includes('firstSeenVia: "webhook"'));
  assert.ok(src("app/api/gmail/poll/route.ts").includes('firstSeenVia: "email"'));
  assert.equal(src("lib/zuppler-recover.ts").split('firstSeenVia: "sweep"').length - 1, 2);
  assert.ok(src("scripts/backfill-zuppler-orders.ts").includes('first_seen_via: "backfill"'));
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`\n${passed} assertions passed (zuppler api).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
