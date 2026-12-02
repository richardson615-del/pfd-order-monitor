/**
 * ZS4 bridge half (lib/zuppler-api/edit.ts): Zuppler write-back, off by
 * default, idempotent per (order, edit id), never retried when in doubt.
 * Fakes only - no network, no database.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  adjustmentBody,
  assertWritable,
  parseEditBody,
  parseMode,
  runWriteback,
  WriteRefused,
  zupplerEditor,
  type ParsedEdit,
  type WritebackOrder,
  type WritebackRow,
  type WritebackStore,
  type ZupplerAdjustmentState,
  type ZupplerEditor,
} from "../lib/zuppler-api/edit";
import { ZupplerAuth, type StoredTokens, type TokenStore } from "../lib/zuppler-api/auth";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const UUID = "3c437f87-1111-4222-8333-444455556666";
const ORDER_ID = "0b0b0b0b-0000-4000-8000-000000000001";
const URL_ = `https://orders-api.zuppler.com/v4/orders/${UUID}/adjustments.json`;

const edit = (body: Record<string, unknown>): ParsedEdit => {
  const p = parseEditBody({ edit_id: "e1", actor: "ops@pfd", ...body });
  assert.ok(p.ok, JSON.stringify(p));
  return (p as any).edit;
};

// ---------------------------------------------------------------- pure parts

t("mode: only pilot and live turn it on; anything else is off", () => {
  assert.equal(parseMode("pilot"), "pilot");
  assert.equal(parseMode("live"), "live");
  for (const v of [null, undefined, "", "on", "LIVE", "true", 1]) assert.equal(parseMode(v), "off");
});

t("body: tip and adjust only, in dollars, validated", () => {
  assert.deepEqual(edit({ kind: "tip", tip: 5.5 }).req, { kind: "tip", tipCents: 550 });
  assert.deepEqual(edit({ kind: "tip", tip: "1.00" }).req, { kind: "tip", tipCents: 100 });
  assert.deepEqual(edit({ kind: "adjust", amount: 4.44, type: "refund", reason: "wrong side" }).req, { kind: "adjust", deltaCents: 444, type: "refund", reason: "wrong side" });
  const bad = (b: Record<string, unknown>) => assert.equal(parseEditBody({ edit_id: "e1", ...b }).ok, false, JSON.stringify(b));
  bad({ kind: "tip", tip: 0 });
  bad({ kind: "tip", tip: -1 });
  bad({ kind: "tip", tip: 1.005 });
  bad({ kind: "tip", tip: 250 });
  bad({ kind: "adjust", amount: 2, type: "refund" }); // no reason
  bad({ kind: "adjust", amount: 2, type: "credit", reason: "x" });
  bad({ kind: "adjust", amount: 0, type: "recharge", reason: "x" });
  bad({ kind: "adjust", amount: 301, type: "recharge", reason: "x" });
  bad({ kind: "items", items: [] });
  bad({ kind: "due_time", due: "2026-12-02T18:00:00Z" });
  assert.equal(parseEditBody({ kind: "tip", tip: 1 }).ok, false, "edit_id required");
  assert.equal(parseEditBody({ edit_id: "has space", kind: "tip", tip: 1 }).ok, false);
});

t("Zuppler body is the portal's exactly; a refund can't exceed Zuppler's total", () => {
  assert.deepEqual(adjustmentBody({ kind: "tip", tipCents: 100 }, 6909), { ok: true, body: { name: "tip", amount: 100 } });
  assert.deepEqual(adjustmentBody({ kind: "adjust", deltaCents: 444, type: "refund", reason: "r" }, 6909), { ok: true, body: { name: "total", delta: 444, type: "refund", reason: "r" } });
  assert.equal(adjustmentBody({ kind: "adjust", deltaCents: 7000, type: "refund", reason: "r" }, 6909).ok, false);
  assert.equal(adjustmentBody({ kind: "adjust", deltaCents: 100, type: "refund", reason: "r" }, null).ok, false);
});

t("the write guard allows only POST of a tip or total body to the adjustments URL", () => {
  assertWritable("POST", URL_, JSON.stringify({ name: "tip", amount: 100 }));
  assertWritable("POST", URL_, JSON.stringify({ name: "total", delta: 100, type: "refund", reason: "x" }));
  const no = (m: string, u: string, b: unknown) => assert.throws(() => assertWritable(m, u, typeof b === "string" ? b : JSON.stringify(b)), WriteRefused, `${m} ${u} ${JSON.stringify(b)}`);
  no("PUT", URL_, { name: "tip", amount: 100 });
  no("POST", `https://orders-api.zuppler.com/v4/orders/${UUID}/cancel.json`, { name: "tip", amount: 100 });
  no("POST", `https://orders-api5.zuppler.com/v5/orders/${UUID}/edit`, { name: "tip", amount: 100 });
  no("POST", "https://payments-api.zuppler.com/v5/create_transaction", { name: "tip", amount: 100 });
  no("POST", URL_, { name: "tip", amount: 0 });
  no("POST", URL_, { name: "tip", amount: 1.5 });
  no("POST", URL_, { name: "tip", amount: 100, note: "x" });
  no("POST", URL_, { name: "total", delta: 100, type: "refund" });
  no("POST", URL_, { name: "total", delta: 30001, type: "recharge", reason: "x" });
  no("POST", URL_, { name: "items", items: [] });
  no("POST", URL_, "not json");
});

// ---------------------------------------------------------------- the flow

const ORDER: WritebackOrder = { id: ORDER_ID, restaurant_id: "rest-bridge", crm_restaurant_id: "crm-wm", source: "zuppler", external_id: UUID, status: "accepted" };

function fakes(opts: { mode?: string; pilot?: string | null; order?: WritebackOrder | null; post?: { status: number | null; error: string | null }; readFails?: boolean } = {}) {
  const rows: (WritebackRow & { order_id: string })[] = [];
  const log: string[] = [];
  let total = 6909;
  let tip = 524;
  let adjustments = 1;
  const store: WritebackStore = {
    mode: async () => parseMode(opts.mode ?? "live"),
    pilotRestaurant: async () => opts.pilot ?? null,
    loadOrder: async () => (opts.order === undefined ? ORDER : opts.order),
    claim: async (row) => {
      const ex = rows.find((r) => r.order_id === row.order_id && r.edit_id === row.edit_id);
      if (ex) return { claimed: false, existing: ex };
      const id = rows.length + 1;
      rows.push({ id, order_id: row.order_id, edit_id: row.edit_id, kind: row.kind, request: row.request, status: "pending", http_status: null, error: null, applied: null, revision: null });
      log.push("claim");
      return { claimed: true, id };
    },
    finish: async (id, patch) => {
      Object.assign(rows.find((r) => r.id === id)!, patch);
      log.push(`finish:${patch.status ?? "pending"}`);
    },
  };
  const zuppler: ZupplerEditor = {
    read: async (): Promise<ZupplerAdjustmentState> => {
      log.push("read");
      if (opts.readFails) throw new Error("LoadOrder adjustments 500");
      return { totalCents: total, tipCents: tip, latest: adjustments ? { id: adjustments, state: "success", failReason: null, tip: 0, total: -444, subtotal: -404 } : null, count: adjustments };
    },
    post: async (_uuid, body) => {
      log.push(`post:${JSON.stringify(body)}`);
      const r = opts.post ?? { status: 201, error: null };
      if (r.status && r.status < 300 && body.name === "tip") {
        total += (body.amount as number) - tip;
        tip = body.amount as number;
        adjustments++;
      }
      return r;
    },
  };
  const reread = async (_uuid: string, meta: { changedBy: string | null; reason: string }) => {
    log.push(`reread:${meta.changedBy}:${meta.reason}`);
    return 3;
  };
  return { rows, log, deps: { store, zuppler, reread } };
}

t("off (the default) sends nothing, claims nothing", async () => {
  for (const mode of ["off", "", "garbage"]) {
    const f = fakes({ mode });
    const r = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps);
    assert.equal(r.status, 409);
    assert.equal((r.body as any).error, "writeback_off");
    assert.deepEqual(f.log, []);
  }
  // A mode read that throws is off too.
  const f = fakes();
  f.deps.store.mode = async () => { throw new Error("table missing"); };
  assert.equal((await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps)).status, 409);
  assert.deepEqual(f.log, []);
});

t("pilot writes only for the pilot restaurant (bridge id or CRM id)", async () => {
  for (const pilot of [null, "", "someone-else"]) {
    const f = fakes({ mode: "pilot", pilot });
    const r = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps);
    assert.equal((r.body as any).error, "not_pilot_restaurant");
    assert.deepEqual(f.log, []);
  }
  for (const pilot of ["crm-wm", "rest-bridge"]) {
    const f = fakes({ mode: "pilot", pilot });
    assert.equal((await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps)).status, 200);
  }
});

t("non-Zuppler, cancelled or unknown orders are refused before any call", async () => {
  for (const [order, code] of [
    [null, "order_not_found"],
    [{ ...ORDER, source: "phone" }, "not_a_zuppler_order"],
    [{ ...ORDER, external_id: null }, "not_a_zuppler_order"],
    [{ ...ORDER, status: "cancelled" }, "order_cancelled"],
  ] as const) {
    const f = fakes({ order: order as any });
    const r = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps);
    assert.equal((r.body as any).error, code);
    assert.deepEqual(f.log, []);
  }
});

t("live tip: read, claim, one POST, read back, re-read as the CRM's revision, recorded applied", async () => {
  const f = fakes();
  const r = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps);
  assert.equal(r.status, 200);
  assert.deepEqual(f.log, ["read", "claim", 'post:{"name":"tip","amount":600}', "read", "reread:crm:ops@pfd:tip set to $6.00", "finish:applied"]);
  const row = f.rows[0];
  assert.equal(row.status, "applied");
  assert.equal(row.http_status, 201);
  assert.equal(row.revision, 3);
  assert.deepEqual({ before: (row.applied as any).tip_before, after: (row.applied as any).tip_after, adj: (row.applied as any).adjustments_after }, { before: 524, after: 600, adj: 2 });
});

t("the same edit_id again is a replay: nothing sent", async () => {
  const f = fakes();
  await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps);
  const posts = () => f.log.filter((l) => l.startsWith("post")).length;
  const r = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps);
  assert.equal(r.status, 200);
  assert.equal((r.body as any).replay, true);
  assert.equal(posts(), 1);
  const reused = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 7 }), f.deps);
  assert.equal((reused.body as any).error, "edit_id_reused");
  assert.equal(posts(), 1);
});

t("a broken call stays pending (in doubt) and is never retried", async () => {
  const f = fakes({ post: { status: null, error: "timeout after 20000 ms" } });
  const r = await runWriteback(ORDER_ID, edit({ kind: "adjust", amount: 2, type: "recharge", reason: "added fries" }), f.deps);
  assert.equal(r.status, 502);
  assert.equal((r.body as any).error, "in_doubt");
  assert.equal(f.rows[0].status, "pending");
  const again = await runWriteback(ORDER_ID, edit({ kind: "adjust", amount: 2, type: "recharge", reason: "added fries" }), f.deps);
  assert.equal((again.body as any).error, "in_doubt");
  assert.equal(f.log.filter((l) => l.startsWith("post")).length, 1);
});

t("Zuppler refusing is recorded failed; the same edit_id isn't sent again", async () => {
  const f = fakes({ post: { status: 422, error: "Invalid Amount" } });
  const r = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps);
  assert.equal((r.body as any).error, "zuppler_refused");
  assert.equal(f.rows[0].status, "failed");
  assert.equal(f.rows[0].http_status, 422);
  const again = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), f.deps);
  assert.equal((again.body as any).error, "zuppler_refused");
  assert.equal(f.log.filter((l) => l.startsWith("post")).length, 1);
});

t("a refund over Zuppler's total, or an unreadable order, sends and claims nothing", async () => {
  const over = fakes();
  const r = await runWriteback(ORDER_ID, edit({ kind: "adjust", amount: 70, type: "refund", reason: "x" }), over.deps);
  assert.equal(r.status, 400);
  assert.deepEqual(over.log, ["read"]);
  const unreadable = fakes({ readFails: true });
  const r2 = await runWriteback(ORDER_ID, edit({ kind: "tip", tip: 6 }), unreadable.deps);
  assert.equal((r2.body as any).error, "zuppler_read_failed");
  assert.deepEqual(unreadable.log, ["read"]);
});

// ---------------------------------------------------------------- the real editor, faked network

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

t("zupplerEditor.post sends exactly one POST with the bridge token; a refused token is a 401, not 'in doubt'", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const ok = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    if (url.includes("users-api5")) return new Response(JSON.stringify({ oauth_token: "tok_abcdefghijklmnopqrstuvwxyz", token_expires_at: Date.now() / 1000 + 86400 }));
    return new Response("{}", { status: 201 });
  };
  const ed = zupplerEditor({ fetch: ok, auth: memAuth(ok) });
  assert.deepEqual(await ed.post(UUID, { name: "tip", amount: 100 }), { status: 201, error: null });
  const w = calls.filter((c) => c.url.includes("orders-api"));
  assert.equal(w.length, 1);
  assert.equal(w[0].url, URL_);
  assert.equal(w[0].init.method, "POST");
  assert.equal(w[0].init.body, JSON.stringify({ name: "tip", amount: 100 }));
  assert.match(String((w[0].init.headers as any).Authorization), /^Bearer tok_/);

  const refused = async (url: string) =>
    url.includes("users-api5")
      ? new Response(JSON.stringify({ oauth_token: "tok_abcdefghijklmnopqrstuvwxyz", token_expires_at: Date.now() / 1000 + 86400 }))
      : new Response("{}", { status: 401 });
  const r = await zupplerEditor({ fetch: refused, auth: memAuth(refused) }).post(UUID, { name: "tip", amount: 100 });
  assert.equal(r.status, 401);
  assert.ok(!String(r.error).includes("tok_"));

  await assert.rejects(() => ed.post(UUID, { name: "items", items: [] } as any), WriteRefused);
});

t("migration 076 starts off; the route answers from runWriteback behind the CRM write key", () => {
  const sql = src("db/migrations/076_zuppler_writeback.sql");
  assert.match(sql, /\('zuppler_writeback_mode', 'off', 'migration 076'\)/);
  assert.match(sql, /unique \(order_id, edit_id\)/);
  const route = src("app/api/crm/orders/[id]/zuppler-edit/route.ts");
  assert.match(route, /authorizeCrmWrite\(req\)/);
  assert.match(route, /revisionSource: "crm"/);
  assert.match(src("lib/canonical.ts"), /source: input\.revisionSource === "crm" \? "crm" : "zuppler"/);
  assert.match(src("docs/crm-bridge-contract.md"), /Zuppler write-back/);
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
  console.log(`\nzuppler write-back: ${passed} passed`);
})();
