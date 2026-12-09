/**
 * ZX1 (lib/zuppler-api/status.ts): order status back to Zuppler, built off.
 * The call shape from docs/reports/2026-12-zuppler-status-actions.md,
 * idempotency per (order, action), never cancel/miss, the mode gate (off makes
 * no outbound call), the retry classifier and the two alarms.
 * Fakes only - no network, no database.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertStatusWritable,
  findActionLink,
  parsePilotList,
  parseStatusBody,
  parseStatusMode,
  runStatusWrite,
  statusBody,
  StatusWriteRefused,
  summarizeStatusRows,
  zupplerStatusIssues,
  zupplerStatusWriter,
  PENDING_LEASE_MS,
  STATUS_SENDER,
  type ParsedStatus,
  type StatusAction,
  type StatusMode,
  type StatusOrder,
  type StatusStore,
  type StatusWriteRow,
  type ZupplerStatusWriter,
} from "../lib/zuppler-api/status";
import { ZupplerAuth, type StoredTokens, type TokenStore } from "../lib/zuppler-api/auth";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const UUID = "3c437f87-1111-4222-8333-444455556666";
const ORDER_ID = "0b0b0b0b-0000-4000-8000-000000000001";
const WM_BRIDGE = "940bf644-0000-4000-8000-000000000001";
const WM_CRM = "45bef1a1-0000-4000-8000-000000000002";
const V4 = `https://orders-api.zuppler.com/v4/orders/${UUID}`;

const st = (body: Record<string, unknown>): ParsedStatus => {
  const p = parseStatusBody(body);
  assert.ok(p.ok, JSON.stringify(p));
  return (p as any).status;
};

// ---------------------------------------------------------------- pure parts

t("mode: only pilot and live turn it on; anything else is off", () => {
  assert.equal(parseStatusMode("pilot"), "pilot");
  assert.equal(parseStatusMode("live"), "live");
  for (const v of [null, undefined, "", "on", "LIVE", "true", 1]) assert.equal(parseStatusMode(v), "off");
});

t("pilot list: comma/space separated, lower-cased, empty = nobody", () => {
  assert.deepEqual(parsePilotList(`${WM_BRIDGE}, ${WM_CRM.toUpperCase()}`), [WM_BRIDGE, WM_CRM]);
  assert.deepEqual(parsePilotList(""), []);
  assert.deepEqual(parsePilotList(null), []);
});

t("body: the four actions only; picup reads as pickup; cancel and miss are refused", () => {
  for (const a of ["confirm", "prepare", "pickup", "delivery"]) assert.equal(st({ action: a }).action, a);
  assert.equal(st({ action: "picup" }).action, "pickup");
  assert.equal(st({ action: " Confirm " }).action, "confirm");
  for (const a of ["cancel", "miss", "CANCEL", "touch", "execute", "open", "close", "", null]) {
    assert.equal(parseStatusBody({ action: a }).ok, false, String(a));
  }
  assert.match((parseStatusBody({ action: "cancel" }) as any).error, /never sent/);
  assert.equal(st({ action: "confirm", duration_min: 15 }).durationMin, 15);
  assert.equal(parseStatusBody({ action: "prepare", duration_min: 15 }).ok, false);
  assert.equal(parseStatusBody({ action: "confirm", duration_min: 0 }).ok, false);
  assert.equal(parseStatusBody({ action: "confirm", duration_min: 2.5 }).ok, false);
  assert.equal(parseStatusBody({ action: "confirm", duration_min: 241 }).ok, false);
  assert.equal(st({ action: "delivery", actor: "  ops@pfd  " }).actor, "ops@pfd");
});

t("shape (report): body is { sender } (+ duration for confirm)", () => {
  assert.deepEqual(statusBody({ action: "prepare", durationMin: null }), { sender: STATUS_SENDER });
  assert.deepEqual(statusBody({ action: "confirm", durationMin: 20 }), { sender: STATUS_SENDER, duration: 20 });
  assert.equal(STATUS_SENDER, "PFD CRM"); // no person's name or email goes to Zuppler
});

t("guard: PUT, orders-api v4, this order, an allowed action, exact body keys", () => {
  const b = JSON.stringify({ sender: STATUS_SENDER });
  for (const seg of ["confirm", "prepare", "pickup", "picup", "delivery"]) assertStatusWritable("PUT", `${V4}/${seg}.json`, UUID, b);
  assertStatusWritable("PUT", `${V4}/confirm.json`, UUID, JSON.stringify({ sender: STATUS_SENDER, duration: 10 }));
  const refused = (m: string, u: string, body = b, uuid = UUID) => assert.throws(() => assertStatusWritable(m, u, uuid, body), StatusWriteRefused, `${m} ${u} ${body}`);
  refused("PUT", `${V4}/cancel.json`);
  refused("PUT", `${V4}/miss.json`);
  refused("PUT", `${V4}/adjustments.json`);
  refused("POST", `${V4}/confirm.json`);
  refused("GET", `${V4}/confirm.json`);
  refused("PUT", `http://orders-api.zuppler.com/v4/orders/${UUID}/confirm.json`);
  refused("PUT", `https://orders-api.zuppler.com.evil.test/v4/orders/${UUID}/confirm.json`);
  refused("PUT", `${V4}/confirm.json`, b, "aaaaaaaa-1111-4222-8333-444455556666"); // another order's link
  refused("PUT", `${V4}/prepare.json`, JSON.stringify({ sender: STATUS_SENDER, duration: 10 })); // duration only on confirm
  refused("PUT", `${V4}/confirm.json`, JSON.stringify({ sender: "someone else" }));
  refused("PUT", `${V4}/confirm.json`, JSON.stringify({ sender: STATUS_SENDER, reason: "x" }));
  refused("PUT", `${V4}/confirm.json`, "not json");
});

t("links: the action's own link (array or object form), PUT allowed, http -> https; missing = null", () => {
  const order = {
    links: [
      { name: "self", methods: ["get", "put"], url: `${V4}.json` },
      { name: "confirm", methods: ["put"], url: `http://orders-api.zuppler.com/v4/orders/${UUID}/confirm.json` },
      { name: "pickup", url: `${V4}/pickup.json` },
      { name: "prepare", methods: ["get"], url: `${V4}/prepare.json` },
      { name: "cancel", methods: ["put"], url: `${V4}/cancel.json` },
    ],
  };
  assert.equal(findActionLink(order, "confirm"), `${V4}/confirm.json`);
  assert.equal(findActionLink(order, "pickup"), `${V4}/pickup.json`);
  assert.equal(findActionLink(order, "prepare"), null); // GET only
  assert.equal(findActionLink(order, "delivery"), null);
  assert.equal(findActionLink({ links: { picup: { url: `${V4}/picup.json` } } }, "pickup"), `${V4}/picup.json`);
  assert.equal(findActionLink({ links: { delivery: `${V4}/delivery.json` } }, "delivery"), `${V4}/delivery.json`);
  assert.equal(findActionLink({}, "confirm"), null);
});

// ---------------------------------------------------------------- the real writer, faked network

function memAuth(fetchImpl: any) {
  let stored: StoredTokens = { accessToken: null, refreshToken: null, expiresAt: null, refreshExpiresAt: null, refreshedAt: null, consecutiveFailures: 0 };
  const store: TokenStore = {
    read: async () => stored,
    save: async (n) => { stored = { ...stored, accessToken: n.accessToken, expiresAt: n.expiresAt, refreshedAt: n.refreshedAt }; },
    recordFailure: async () => 1,
    tryLock: async () => true,
    unlock: async () => {},
  };
  return new ZupplerAuth({ fetch: fetchImpl, store, user: "bridge@example.test", password: "pw-secret" });
}

const TOKEN = () => new Response(JSON.stringify({ oauth_token: "tok_abcdefghijklmnopqrstuvwxyz", token_expires_at: Date.now() / 1000 + 86400 }));
const ORDER_JSON = (links: any[] = [
  { name: "confirm", methods: ["put"], url: `${V4}/confirm.json` },
  { name: "prepare", methods: ["put"], url: `${V4}/prepare.json` },
  { name: "pickup", methods: ["put"], url: `${V4}/pickup.json` },
  { name: "delivery", methods: ["put"], url: `${V4}/delivery.json` },
  { name: "cancel", methods: ["put"], url: `${V4}/cancel.json` },
]) => new Response(JSON.stringify({ order: { id: UUID, links } }));

/** A fake network: answers the token, the v4 read, and each PUT from `puts` in turn. */
function net(puts: (() => Response | Promise<Response>)[], order: () => Response = () => ORDER_JSON()) {
  const calls: { url: string; init: RequestInit }[] = [];
  let i = 0;
  const f = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    if (url.includes("users-api5")) return TOKEN();
    if ((init.method ?? "GET") === "GET") return order();
    const next = puts[Math.min(i++, puts.length - 1)];
    return next();
  };
  const writer = zupplerStatusWriter({ fetch: f, auth: memAuth(f), sleep: async () => {}, random: () => 0 });
  const zupplerCalls = () => calls.filter((c) => c.url.includes("zuppler.com") && !c.url.includes("users-api5"));
  const puts_ = () => calls.filter((c) => c.init.method === "PUT");
  return { calls, writer, zupplerCalls, puts: puts_ };
}

const okBody = () => new Response(JSON.stringify({ success: true, status: { code: 200, message: "Order confirmed" } }));

t("writer: reads the order, PUTs that link with { sender } and the bridge's Bearer token", async () => {
  const n = net([okBody]);
  const r = await n.writer.send(UUID, "confirm", { sender: STATUS_SENDER });
  assert.equal(r.sent, true);
  assert.equal(r.tries, 1);
  assert.equal(r.message, "Order confirmed");
  const get = n.zupplerCalls()[0];
  assert.equal(get.url, `${V4}.json`);
  assert.equal(get.init.method, "GET");
  assert.equal((get.init.headers as any).Authorization, undefined); // the read needs no token
  const put = n.puts();
  assert.equal(put.length, 1);
  assert.equal(put[0].url, `${V4}/confirm.json`);
  assert.equal(put[0].init.body, JSON.stringify({ sender: STATUS_SENDER }));
  assert.match(String((put[0].init.headers as any).Authorization), /^Bearer tok_/);
});

t("writer: pickup follows the order's link name (pickup or picup), never a guessed path", async () => {
  const a = net([okBody]);
  await a.writer.send(UUID, "pickup", { sender: STATUS_SENDER });
  assert.equal(a.puts()[0].url, `${V4}/pickup.json`);
  const b = net([okBody], () => ORDER_JSON([{ name: "picup", methods: ["put"], url: `${V4}/picup.json` }]));
  await b.writer.send(UUID, "pickup", { sender: STATUS_SENDER });
  assert.equal(b.puts()[0].url, `${V4}/picup.json`);
});

t("writer: no link for the action = not_offered, nothing PUT", async () => {
  const n = net([okBody], () => ORDER_JSON([{ name: "cancel", methods: ["put"], url: `${V4}/cancel.json` }]));
  const r = await n.writer.send(UUID, "delivery", { sender: STATUS_SENDER });
  assert.equal(r.sent, false);
  assert.equal(r.error_kind, "not_offered");
  assert.equal(n.puts().length, 0);
});

t("writer: a link pointing at another order or a refused path is not followed", async () => {
  const other = "aaaaaaaa-1111-4222-8333-444455556666";
  const n = net([okBody], () => ORDER_JSON([{ name: "confirm", methods: ["put"], url: `https://orders-api.zuppler.com/v4/orders/${other}/confirm.json` }]));
  const r = await n.writer.send(UUID, "confirm", { sender: STATUS_SENDER });
  assert.equal(r.error_kind, "shape");
  assert.equal(n.puts().length, 0);
});

t("retry classifier: 5xx / 429 / network / body code >= 500 retried up to 3 tries; 4xx and success:false once", async () => {
  const five = net([() => new Response("{}", { status: 503 })]);
  let r = await five.writer.send(UUID, "prepare", { sender: STATUS_SENDER });
  assert.equal(five.puts().length, 3);
  assert.equal(r.tries, 3);
  assert.equal(r.error_kind, "server");

  const recover = net([() => new Response("{}", { status: 502 }), () => new Response("{}", { status: 429 }), okBody]);
  r = await recover.writer.send(UUID, "prepare", { sender: STATUS_SENDER });
  assert.equal(r.sent, true);
  assert.equal(r.tries, 3);

  const rate = net([() => new Response("{}", { status: 429 })]);
  r = await rate.writer.send(UUID, "prepare", { sender: STATUS_SENDER });
  assert.equal(rate.puts().length, 3);
  assert.equal(r.error_kind, "rate_limited");

  const broken = net([() => { throw new TypeError("socket hang up"); }]);
  r = await broken.writer.send(UUID, "prepare", { sender: STATUS_SENDER });
  assert.equal(broken.puts().length, 3);
  assert.equal(r.error_kind, "network");

  const bodyCode = net([() => new Response(JSON.stringify({ success: false, status: { code: 500, message: "boom" } }))]);
  r = await bodyCode.writer.send(UUID, "prepare", { sender: STATUS_SENDER });
  assert.equal(bodyCode.puts().length, 3);
  assert.equal(r.error_kind, "server");

  const refused = net([() => new Response(JSON.stringify({ success: false, status: { code: 422, message: "Invalid transition" } }), { status: 422 })]);
  r = await refused.writer.send(UUID, "prepare", { sender: STATUS_SENDER });
  assert.equal(refused.puts().length, 1);
  assert.equal(r.error_kind, "refused");
  assert.equal(r.message, "Invalid transition");

  const soft = net([() => new Response(JSON.stringify({ success: false, status: { code: 400, message: "Order already confirmed" } }))]);
  r = await soft.writer.send(UUID, "confirm", { sender: STATUS_SENDER });
  assert.equal(soft.puts().length, 1);
  assert.equal(r.sent, false);
  assert.equal(r.error_kind, "refused");
});

t("writer: a refused token after refresh is auth, not retried, and no token reaches the message", async () => {
  const n = net([() => new Response("{}", { status: 401 })]);
  const r = await n.writer.send(UUID, "confirm", { sender: STATUS_SENDER });
  assert.equal(r.sent, false);
  assert.equal(r.error_kind, "auth");
  assert.equal(n.puts().length, 2); // the first try + the one permitted retry with a fresh token
  assert.ok(!String(r.message).includes("tok_"));
});

// ---------------------------------------------------------------- the flow, in-memory store

const ORDER: StatusOrder = { id: ORDER_ID, restaurant_id: WM_BRIDGE, crm_restaurant_id: WM_CRM, source: "zuppler", external_id: UUID, status: "accepted" };

function memStore(opts: { mode?: StatusMode; pilots?: string[]; order?: StatusOrder | null; modeThrows?: boolean } = {}) {
  const rows: StatusWriteRow[] = [];
  let seq = 0;
  const store: StatusStore & { rows: StatusWriteRow[]; mode_: StatusMode } = {
    rows,
    mode_: opts.mode ?? "off",
    async mode() {
      if (opts.modeThrows) throw new Error("bridge_settings unreadable");
      return store.mode_;
    },
    pilotRestaurants: async () => opts.pilots ?? [WM_BRIDGE],
    loadOrder: async (id) => (opts.order === undefined ? (id === ORDER_ID ? ORDER : null) : opts.order),
    get: async (o, a) => rows.find((r) => r.order_id === o && r.action === a) ?? null,
    async recordWouldSend(row) {
      const ex = rows.find((r) => r.order_id === row.order_id && r.action === row.action);
      if (ex) return ex;
      const r: StatusWriteRow = { id: ++seq, order_id: row.order_id, action: row.action, state: "would_send", mode: row.mode, request: row.request, attempts: 0, http_status: null, last_error: null, last_error_kind: null, response_message: null, sent_at: null, updated_at: new Date().toISOString() };
      rows.push(r);
      return r;
    },
    async claim(row, existing, nowMs) {
      const at = new Date(nowMs).toISOString();
      const ex = rows.find((r) => r.order_id === row.order_id && r.action === row.action);
      if (!existing) {
        if (ex) return { claimed: false };
        const r: StatusWriteRow = { id: ++seq, order_id: row.order_id, action: row.action, state: "pending", mode: row.mode, request: row.request, attempts: 0, http_status: null, last_error: null, last_error_kind: null, response_message: null, sent_at: null, updated_at: at };
        rows.push(r);
        return { claimed: true, id: r.id, attempts: 0 };
      }
      if (!ex || ex.state !== existing.state || ex.updated_at !== existing.updated_at) return { claimed: false };
      if (ex.state === "sent") return { claimed: false };
      if (ex.state === "pending" && nowMs - Date.parse(ex.updated_at) < PENDING_LEASE_MS) return { claimed: false };
      Object.assign(ex, { state: "pending", mode: row.mode, request: row.request, updated_at: at });
      return { claimed: true, id: ex.id, attempts: ex.attempts };
    },
    async finish(id, patch) {
      const r = rows.find((x) => x.id === id)!;
      const { sent, ...cols } = patch;
      Object.assign(r, cols, { updated_at: new Date().toISOString() }, sent ? { sent_at: new Date().toISOString() } : {});
    },
  };
  return store;
}

/** A writer that must never be called (off / not pilot). */
const forbidden: ZupplerStatusWriter = { send: async () => { throw new Error("Zuppler was called"); } };
const fakeWriter = (results: { sent: boolean; tries?: number; error_kind?: any; message?: string; http_status?: number | null }[]) => {
  const calls: { uuid: string; action: StatusAction; body: Record<string, unknown> }[] = [];
  let i = 0;
  const w: ZupplerStatusWriter = {
    async send(uuid, action, body) {
      calls.push({ uuid, action, body });
      const r = results[Math.min(i++, results.length - 1)];
      return { sent: r.sent, tries: r.tries ?? 1, http_status: r.http_status ?? (r.sent ? 200 : 503), message: r.message ?? null, error_kind: r.sent ? null : (r.error_kind ?? "server") };
    },
  };
  return { w, calls };
};

t("mode gate: off records would_send, answers 200 sent:false, and makes NO outbound call (fetch asserts 0)", async () => {
  const store = memStore({ mode: "off" });
  const n = net([okBody]);
  const r = await runStatusWrite(ORDER_ID, st({ action: "confirm" }), { store, zuppler: n.writer });
  assert.equal(r.status, 200);
  assert.deepEqual(
    { sent: (r.body as any).sent, mode: (r.body as any).mode, state: (r.body as any).state, reason: (r.body as any).reason },
    { sent: false, mode: "off", state: "would_send", reason: "mode_off" }
  );
  assert.deepEqual((r.body as any).would_send, { method: "PUT", action: "confirm", body: { sender: STATUS_SENDER } });
  assert.equal(n.calls.length, 0); // not even the token or the order read
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].state, "would_send");
  // Asked again while off: still one row, still no call.
  await runStatusWrite(ORDER_ID, st({ action: "confirm" }), { store, zuppler: n.writer });
  assert.equal(store.rows.length, 1);
  assert.equal(n.calls.length, 0);
});

t("mode gate: an unreadable mode is off", async () => {
  const r = await runStatusWrite(ORDER_ID, st({ action: "prepare" }), { store: memStore({ modeThrows: true }), zuppler: forbidden });
  assert.equal((r.body as any).mode, "off");
  assert.equal((r.body as any).sent, false);
});

t("mode gate: pilot sends only for a listed restaurant (bridge or CRM id); others record would_send", async () => {
  const other = memStore({ mode: "pilot", pilots: ["aaaaaaaa-0000-4000-8000-000000000009"] });
  const r = await runStatusWrite(ORDER_ID, st({ action: "prepare" }), { store: other, zuppler: forbidden });
  assert.equal((r.body as any).reason, "not_pilot_restaurant");
  assert.equal(other.rows[0].state, "would_send");

  const empty = memStore({ mode: "pilot", pilots: [] });
  assert.equal(((await runStatusWrite(ORDER_ID, st({ action: "prepare" }), { store: empty, zuppler: forbidden })).body as any).reason, "not_pilot_restaurant");

  for (const pilots of [[WM_BRIDGE], [WM_CRM]]) {
    const f = fakeWriter([{ sent: true }]);
    const res = await runStatusWrite(ORDER_ID, st({ action: "prepare" }), { store: memStore({ mode: "pilot", pilots }), zuppler: f.w });
    assert.equal((res.body as any).sent, true, JSON.stringify(pilots));
    assert.equal(f.calls.length, 1);
  }
});

t("idempotency: the same action twice -> one call; the second is a replay", async () => {
  const store = memStore({ mode: "live" });
  const f = fakeWriter([{ sent: true }]);
  const a = await runStatusWrite(ORDER_ID, st({ action: "pickup" }), { store, zuppler: f.w });
  const b = await runStatusWrite(ORDER_ID, st({ action: "picup" }), { store, zuppler: f.w });
  assert.equal((a.body as any).sent, true);
  assert.equal((a.body as any).replay, false);
  assert.equal((b.body as any).sent, true);
  assert.equal((b.body as any).replay, true);
  assert.equal(f.calls.length, 1);
  assert.equal(store.rows.length, 1);
  assert.ok(store.rows[0].sent_at);
  // Even if the mode goes back to off, a sent row is reported as sent and never re-sent.
  store.mode_ = "off";
  const c = await runStatusWrite(ORDER_ID, st({ action: "pickup" }), { store, zuppler: forbidden });
  assert.equal((c.body as any).sent, true);
  assert.equal((c.body as any).replay, true);
});

t("idempotency: each action is its own row; a would_send row is sent once the mode turns on", async () => {
  const store = memStore({ mode: "off" });
  await runStatusWrite(ORDER_ID, st({ action: "confirm" }), { store, zuppler: forbidden });
  store.mode_ = "live";
  const f = fakeWriter([{ sent: true }]);
  await runStatusWrite(ORDER_ID, st({ action: "confirm" }), { store, zuppler: f.w });
  await runStatusWrite(ORDER_ID, st({ action: "delivery" }), { store, zuppler: f.w });
  assert.deepEqual(f.calls.map((c) => c.action), ["confirm", "delivery"]);
  assert.deepEqual(store.rows.map((r) => [r.action, r.state]), [["confirm", "sent"], ["delivery", "sent"]]);
});

t("a failure never blocks: 200 sent:false state failed; the next request retries and counts tries", async () => {
  const store = memStore({ mode: "live" });
  const f = fakeWriter([{ sent: false, tries: 3, error_kind: "server", message: "Zuppler answered 503" }, { sent: true, tries: 1 }]);
  const a = await runStatusWrite(ORDER_ID, st({ action: "delivery" }), { store, zuppler: f.w });
  assert.equal(a.status, 200);
  assert.deepEqual([(a.body as any).sent, (a.body as any).state, (a.body as any).attempts, (a.body as any).error_kind], [false, "failed", 3, "server"]);
  const b = await runStatusWrite(ORDER_ID, st({ action: "delivery" }), { store, zuppler: f.w });
  assert.deepEqual([(b.body as any).sent, (b.body as any).attempts], [true, 4]);
  assert.equal(f.calls.length, 2);
});

t("a pending claim is in progress (no second call) until its lease runs out", async () => {
  const store = memStore({ mode: "live" });
  let release: () => void = () => {};
  const slow: ZupplerStatusWriter = { send: () => new Promise((r) => { release = () => r({ sent: true, tries: 1, http_status: 200, message: null, error_kind: null }); }) };
  const first = runStatusWrite(ORDER_ID, st({ action: "confirm" }), { store, zuppler: slow });
  await new Promise((r) => setTimeout(r, 0));
  const second = await runStatusWrite(ORDER_ID, st({ action: "confirm" }), { store, zuppler: forbidden });
  assert.deepEqual([(second.body as any).sent, (second.body as any).reason], [false, "in_progress"]);
  release();
  assert.equal(((await first).body as any).sent, true);

  // An abandoned pending row (function killed) is taken over after the lease.
  const s2 = memStore({ mode: "live" });
  s2.rows.push({ id: 99, order_id: ORDER_ID, action: "prepare", state: "pending", mode: "live", request: { sender: STATUS_SENDER }, attempts: 1, http_status: null, last_error: null, last_error_kind: null, response_message: null, sent_at: null, updated_at: new Date(Date.now() - PENDING_LEASE_MS - 1000).toISOString() });
  const f = fakeWriter([{ sent: true }]);
  const r = await runStatusWrite(ORDER_ID, st({ action: "prepare" }), { store: s2, zuppler: f.w });
  assert.equal((r.body as any).sent, true);
  assert.equal(f.calls.length, 1);
});

t("orders: unknown 404, non-Zuppler / non-uuid 409, cancelled 409 - nothing recorded or sent", async () => {
  assert.equal((await runStatusWrite(ORDER_ID, st({ action: "confirm" }), { store: memStore({ mode: "live", order: null }), zuppler: forbidden })).status, 404);
  for (const o of [{ ...ORDER, source: "phone" }, { ...ORDER, external_id: "12345" }, { ...ORDER, external_id: null }]) {
    const s = memStore({ mode: "live", order: o });
    const r = await runStatusWrite(ORDER_ID, st({ action: "confirm" }), { store: s, zuppler: forbidden });
    assert.equal(r.status, 409);
    assert.equal((r.body as any).error, "not_a_zuppler_order");
    assert.equal(s.rows.length, 0);
  }
  const c = memStore({ mode: "live", order: { ...ORDER, status: "cancelled" } });
  assert.equal(((await runStatusWrite(ORDER_ID, st({ action: "delivery" }), { store: c, zuppler: forbidden })).body as any).error, "order_cancelled");
});

t("end to end in live with the real writer: one GET + one PUT; cancel is never reachable", async () => {
  const store = memStore({ mode: "live" });
  const n = net([okBody]);
  const r = await runStatusWrite(ORDER_ID, st({ action: "confirm", duration_min: 10 }), { store, zuppler: n.writer });
  assert.equal((r.body as any).sent, true);
  assert.equal(n.puts().length, 1);
  assert.equal(n.puts()[0].init.body, JSON.stringify({ sender: STATUS_SENDER, duration: 10 }));
  assert.ok(n.calls.every((c) => !c.url.includes("/cancel") && !c.url.includes("/miss")));
});

// ---------------------------------------------------------------- alarms

const NOW = new Date("2026-12-09T18:00:00.000Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const row = (o: Partial<Parameters<typeof summarizeStatusRows>[1][number]>) => ({
  order_id: ORDER_ID, uuid: UUID, restaurant_id: WM_BRIDGE, action: "confirm", state: "failed", attempts: 1, last_error: "Zuppler answered 503", last_error_kind: "server",
  first_attempt_at: ago(1), last_attempt_at: ago(1), sent_at: null, ...o,
});

t("alarm: zuppler_status_failing:<uuid> after 3 failed tries on one order (warning, on its restaurant)", () => {
  let z = summarizeStatusRows("live", [row({ attempts: 2 })]);
  assert.equal(zupplerStatusIssues(z, NOW).filter((i) => i.key.startsWith("zuppler_status_failing")).length, 0);
  z = summarizeStatusRows("live", [row({ attempts: 2 }), row({ action: "prepare", attempts: 1, last_error_kind: "refused", last_error: "Invalid transition" })]);
  const issues = zupplerStatusIssues(z, NOW).filter((i) => i.key.startsWith("zuppler_status_failing"));
  assert.equal(issues.length, 1);
  assert.equal(issues[0].key, `zuppler_status_failing:${UUID}`);
  assert.equal(issues[0].severity, "warning");
  assert.equal(issues[0].restaurant_id, WM_BRIDGE);
  assert.match(issues[0].detail, /3 time\(s\)/);
  // A sent row is not a failure.
  z = summarizeStatusRows("live", [row({ state: "sent", attempts: 5, sent_at: ago(1) })]);
  assert.equal(z.failing.length, 0);
});

t("alarm: zuppler_status_down when every write failed for 15 min (critical); not before, not after a success", () => {
  // Failing for 20 min, still failing now, nothing sent since.
  let z = summarizeStatusRows("live", [row({ first_attempt_at: ago(20), last_attempt_at: ago(1) })]);
  let down = zupplerStatusIssues(z, NOW).find((i) => i.key === "zuppler_status_down");
  assert.ok(down);
  assert.equal(down!.severity, "critical");
  assert.equal(down!.restaurant_id, null);
  // Only 10 min so far.
  z = summarizeStatusRows("live", [row({ first_attempt_at: ago(10), last_attempt_at: ago(1) })]);
  assert.equal(zupplerStatusIssues(z, NOW).some((i) => i.key === "zuppler_status_down"), false);
  // A write got through 5 min ago.
  z = summarizeStatusRows("live", [row({ first_attempt_at: ago(30), last_attempt_at: ago(2) }), row({ order_id: "x", uuid: "aaaaaaaa-1111-4222-8333-444455556666", state: "sent", sent_at: ago(5) })]);
  assert.equal(zupplerStatusIssues(z, NOW).some((i) => i.key === "zuppler_status_down"), false);
  // Nothing tried in the last 15 min: not "down now".
  z = summarizeStatusRows("live", [row({ first_attempt_at: ago(60), last_attempt_at: ago(40) })]);
  assert.equal(zupplerStatusIssues(z, NOW).some((i) => i.key === "zuppler_status_down"), false);
  // Zuppler refusing a move (4xx) or not offering it is not an outage.
  z = summarizeStatusRows("live", [row({ first_attempt_at: ago(30), last_attempt_at: ago(1), last_error_kind: "refused" }), row({ action: "prepare", first_attempt_at: ago(30), last_attempt_at: ago(1), last_error_kind: "not_offered" })]);
  assert.equal(zupplerStatusIssues(z, NOW).some((i) => i.key === "zuppler_status_down"), false);
});

t("alarms: mode off or no data raises nothing", () => {
  const z = summarizeStatusRows("off", [row({ attempts: 9, first_attempt_at: ago(60), last_attempt_at: ago(1) })]);
  assert.deepEqual(zupplerStatusIssues(z, NOW), []);
  assert.deepEqual(zupplerStatusIssues(null, NOW), []);
  assert.deepEqual(zupplerStatusIssues(undefined, NOW), []);
});

// ---------------------------------------------------------------- wiring

t("migration 079 starts off with Willie Mae's as the pilot; the route and health monitor are wired", () => {
  const sql = src("db/migrations/079_zuppler_status_writes.sql");
  assert.match(sql, /\('zuppler_status_mode', 'off', 'migration 079'\)/);
  assert.match(sql, /'zuppler_status_pilot_restaurants',[\s\S]*name ilike 'willie mae%'/);
  assert.match(sql, /unique \(order_id, action\)/);
  assert.match(sql, /check \(action in \('confirm', 'prepare', 'pickup', 'delivery'\)\)/);
  assert.match(src("lib/expected-migrations.ts"), /"079_zuppler_status_writes\.sql"/);
  const route = src("app/api/crm/orders/[id]/zuppler-status/route.ts");
  assert.match(route, /authorizeCrmWrite\(req\)/);
  assert.match(route, /runStatusWrite\(/);
  const health = src("lib/health.ts");
  assert.match(health, /zupplerStatusIssues\(snap\.zupplerStatus, now\)/);
  assert.match(health, /collectZupplerStatusHealth\(admin\)/);
  assert.match(src("docs/crm-bridge-contract.md"), /### Zuppler status \(ZX1/);
  assert.match(src("docs/reports/2026-12-zuppler-status-actions.md"), /No live calls/);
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
  console.log(`\nzuppler status (ZX1): ${passed} passed`);
})();
