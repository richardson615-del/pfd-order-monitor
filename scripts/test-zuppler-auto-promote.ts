/**
 * ZA9 (docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA9): the bridge
 * promotes itself shadow -> live and sync -> async. Fakes only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { autoPromotePoll, autoPromotePush, type AutoEventKind, type AutoStore } from "../lib/zuppler-auto-promote";
import { collectShadowReport } from "../lib/zuppler-shadow";
import { shadowComparison, type ShadowReport } from "../lib/zuppler-poll";
import { zupplerApiIssues, type ZupplerApiHealth } from "../lib/zuppler-health";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const M = 60_000;
const H = 60 * M;
const START = Date.parse("2026-12-01T19:30:00Z");
const report = (orders: number, missed: string[] = [], median: number | null = 12): ShadowReport => ({ orders, missedByApi: missed, earlierByMinutes: [], medianEarlierBy: median });

function fake(over: { settings?: Record<string, string>; start?: number | null; report?: ShadowReport; runs?: { ok: number; failed: number }; queue?: { pending: number; oldestAt: string | null } } = {}) {
  const settings: Record<string, string> = { zuppler_auto_promote: "on", zuppler_shadow_hours: "2", zuppler_poll_mode: "shadow", zuppler_push_mode: "sync", ...over.settings };
  const events: { kind: AutoEventKind; at: number; detail: string }[] = [];
  const reportSince: string[] = [];
  const updates: string[] = [];
  let clock = 0;
  const store: AutoStore = {
    getSetting: async (k) => settings[k] ?? null,
    shadowStartMs: async () => (over.start === undefined ? START : over.start),
    latestEventMs: async (k) => events.filter((e) => e.kind === k).map((e) => e.at).sort().pop() ?? null,
    shadowReport: async (since) => (reportSince.push(since), over.report ?? report(5)),
    setIf: async (k, from, to) => (settings[k] === from ? ((settings[k] = to), updates.push(`${k}:${from}->${to}`), true) : false),
    addEvent: async (kind, detail) => void events.push({ kind, at: clock, detail }),
    workerRuns: async () => over.runs ?? { ok: 30, failed: 0 },
    pushQueue: async () => over.queue ?? { pending: 0, oldestAt: null },
  };
  const at = (ms: number) => ((clock = ms), ms);
  return { settings, events, updates, reportSince, store, at };
}

t("before the window ends: no change, no report read", async () => {
  const f = fake();
  assert.deepEqual(await autoPromotePoll(f.store, f.at(START + 2 * H - M)), { action: "none", reason: "window_open" });
  assert.equal(f.settings.zuppler_poll_mode, "shadow");
  assert.equal(f.reportSince.length, 0);
});

t("window passed and clean: live once, updated by auto-za9, one event with the brief's line", async () => {
  const f = fake({ report: report(14, [], 11.5) });
  const r = await autoPromotePoll(f.store, f.at(START + 2 * H));
  assert.equal(r.action, "live");
  assert.equal(f.settings.zuppler_poll_mode, "live");
  assert.deepEqual(f.updates, ["zuppler_poll_mode:shadow->live"]);
  assert.equal(f.reportSince[0], new Date(START).toISOString(), "covers everything since shadow began");
  assert.deepEqual(f.events.map((e) => e.detail), ["Zuppler API poller went live automatically: 14 orders, 0 missed, median earlier by 11.5 min."]);
  // once: Nick (or anyone) setting it back to shadow is respected
  f.settings.zuppler_poll_mode = "shadow";
  assert.deepEqual(await autoPromotePoll(f.store, f.at(START + 3 * H)), { action: "none", reason: "already_promoted" });
  assert.equal(f.updates.length, 1);
});

t("window passed, not clean: stays shadow, one event with <= 8 short uuids, re-checks hourly over a sliding window", async () => {
  const missed = Array.from({ length: 10 }, (_, i) => `${String(i).repeat(8)}-0000-4000-8000-000000000000`);
  const f = fake({ report: report(20, missed) });
  assert.equal((await autoPromotePoll(f.store, f.at(START + 2 * H))).action, "not_clean");
  assert.equal(f.settings.zuppler_poll_mode, "shadow");
  assert.equal(f.events.length, 1);
  assert.match(f.events[0].detail, /10 of 20 orders missed by the API \(00000000, 11111111, .*77777777\)\. Staying in shadow/);
  assert.ok(!f.events[0].detail.includes("88888888"));
  assert.deepEqual(await autoPromotePoll(f.store, f.at(START + 2 * H + 30 * M)), { action: "none", reason: "recheck_later" });
  assert.equal(f.events.length, 1, "raised once, not every minute");
  await autoPromotePoll(f.store, f.at(START + 3 * H));
  assert.equal(f.reportSince[1], new Date(START + H).toISOString(), "sliding window of the same 2 h");
});

t("no orders yet: keeps waiting and re-checks every run", async () => {
  const f = fake({ report: report(0) });
  assert.deepEqual(await autoPromotePoll(f.store, f.at(START + 2 * H)), { action: "none", reason: "no_orders" });
  assert.deepEqual(await autoPromotePoll(f.store, f.at(START + 2 * H + M)), { action: "none", reason: "no_orders" });
  assert.equal(f.reportSince.length, 2);
  assert.equal(f.events.length, 0);
  assert.equal(f.settings.zuppler_poll_mode, "shadow");
});

t("auto-promote off: nothing, for pull and push", async () => {
  const f = fake({ settings: { zuppler_auto_promote: "off" } });
  assert.deepEqual(await autoPromotePoll(f.store, START + 5 * H), { action: "none", reason: "auto_off" });
  assert.deepEqual(await autoPromotePush(f.store, START + 5 * H), { action: "none", reason: "auto_off" });
  assert.equal(f.updates.length, 0);
});

t("pull: only from shadow; no shadow run yet waits; zuppler_shadow_hours is honoured", async () => {
  assert.deepEqual(await autoPromotePoll(fake({ settings: { zuppler_poll_mode: "live" } }).store, START + 5 * H), { action: "none", reason: "not_shadow" });
  assert.deepEqual(await autoPromotePoll(fake({ settings: { zuppler_poll_mode: "off" } }).store, START + 5 * H), { action: "none", reason: "not_shadow" });
  assert.deepEqual(await autoPromotePoll(fake({ start: null }).store, START + 5 * H), { action: "none", reason: "no_shadow_run" });
  assert.deepEqual(await autoPromotePoll(fake({ settings: { zuppler_shadow_hours: "4" } }).store, START + 3 * H), { action: "none", reason: "window_open" });
});

t("push healthy (>= 10 ok runs in 30 min, none failed, queue empty): async once", async () => {
  const f = fake();
  assert.deepEqual(await autoPromotePush(f.store, f.at(START)), { action: "async" });
  assert.equal(f.settings.zuppler_push_mode, "async");
  assert.deepEqual(f.updates, ["zuppler_push_mode:sync->async"]);
  f.settings.zuppler_push_mode = "sync";
  assert.deepEqual(await autoPromotePush(f.store, f.at(START + M)), { action: "none", reason: "already_promoted" });
});

t("push not healthy or queue busy: stays sync", async () => {
  assert.deepEqual(await autoPromotePush(fake({ runs: { ok: 9, failed: 0 } }).store, START), { action: "none", reason: "not_healthy" });
  assert.deepEqual(await autoPromotePush(fake({ runs: { ok: 30, failed: 1 } }).store, START), { action: "none", reason: "not_healthy" });
  assert.deepEqual(await autoPromotePush(fake({ queue: { pending: 1, oldestAt: new Date(START).toISOString() } }).store, START), { action: "none", reason: "queue_not_empty" });
});

t("push alarm (a delivery pending 3 min) while async: back to sync, warning event, never auto-promoted again", async () => {
  const f = fake({ settings: { zuppler_push_mode: "async" }, queue: { pending: 2, oldestAt: new Date(START - 3 * M).toISOString() } });
  assert.deepEqual(await autoPromotePush(f.store, f.at(START)), { action: "rollback" });
  assert.equal(f.settings.zuppler_push_mode, "sync");
  assert.equal(f.events[0].kind, "push_rollback");
  const healthy = fake({ settings: { zuppler_push_mode: "sync" } });
  healthy.events.push({ kind: "push_rollback", at: START, detail: "" });
  assert.deepEqual(await autoPromotePush(healthy.store, START + H), { action: "none", reason: "rolled_back_before" });
  assert.deepEqual(await autoPromotePush(fake({ settings: { zuppler_push_mode: "async" }, queue: { pending: 1, oldestAt: new Date(START - 2 * M).toISOString() } }).store, START), { action: "none", reason: "queue_ok" });
});

t("report script and cron share one path and give the same numbers for the same data", async () => {
  const orders = [
    { external_id: "AAAA0000-1", created_at: "2026-12-01T20:00:00Z", first_seen_via: "webhook" },
    { external_id: "bbbb0000-2", created_at: "2026-12-01T20:10:00Z", first_seen_via: "email" },
  ];
  const seen = [{ order_uuid: "aaaa0000-1", first_seen_at: "2026-12-01T19:50:00Z", would_ingest_at: "2026-12-01T19:50:00Z" }];
  const q = (data: any[]) => {
    const b: any = { select: () => b, eq: () => b, gte: () => b, is: () => b, limit: () => Promise.resolve({ data, error: null }), in: () => Promise.resolve({ data, error: null }) };
    return b;
  };
  const db = { from: (t: string) => (t === "orders" ? q(orders) : q(seen)) };
  const viaLib = (await collectShadowReport(db, "2026-12-01T19:30:00Z")).report;
  const direct = shadowComparison(orders.map((o) => ({ ...o, external_id: o.external_id.toLowerCase() })), new Map(seen.map((s) => [s.order_uuid, s])));
  assert.deepEqual(viaLib, direct);
  assert.deepEqual(viaLib.missedByApi, ["bbbb0000-2"]);
  assert.ok(src("scripts/zuppler-shadow-report.ts").includes("await collectShadowReport(db, since)"));
  assert.ok(!src("scripts/zuppler-shadow-report.ts").includes("shadowComparison("));
});

t("issues: each automatic change shows for 24 h; not-clean only while still in shadow", () => {
  const z = (mode: ZupplerApiHealth["mode"], kinds: string[]): ZupplerApiHealth => ({
    mode, configured: true, authFailures: 0, tokenExpiresAt: null, lastAuthError: null, lastSuccessAt: new Date(START).toISOString(),
    lastReconcileOkAt: null, lastFailure: null, missed: [], pushSilent: [],
    autoEvents: kinds.map((kind) => ({ kind, at: new Date(START).toISOString(), detail: `${kind} detail` })),
  });
  const keys = (x: ZupplerApiHealth) => zupplerApiIssues(x, new Date(START + M)).map((i) => `${i.severity}:${i.key}`);
  assert.deepEqual(keys(z("live", ["poll_live", "push_async"])), ["warning:zuppler_auto_poll_live", "warning:zuppler_auto_push_async"]);
  assert.deepEqual(keys(z("shadow", ["poll_not_clean"])), ["warning:zuppler_shadow_not_clean"]);
  assert.deepEqual(keys(z("live", ["poll_not_clean"])), []);
  assert.deepEqual(keys(z("shadow", ["push_rollback"])), ["warning:zuppler_auto_push_rollback"]);
});

t("wiring: poll cron promotes after a successful shadow run; push worker counts runs then promotes; migration seeds on + 2 h", () => {
  const poll = src("app/api/zuppler/poll/route.ts");
  assert.ok(poll.includes('summary.mode === "shadow" && summary.sweeps.some((s) => s.ok)'));
  assert.ok(poll.includes('safely("poll", () => autoPromotePoll(supabaseAutoStore()))'));
  const w = src("app/api/zuppler/push-worker/route.ts");
  assert.ok(w.indexOf("await recordWorkerRun(") < w.indexOf("autoPromotePush("));
  const mig = src("db/migrations/074_zuppler_auto_promote.sql");
  assert.ok(mig.includes("('zuppler_auto_promote', 'on', 'migration 074')"));
  assert.ok(mig.includes("('zuppler_shadow_hours', '2', 'migration 074')"));
  assert.ok(src("lib/expected-migrations.ts").includes("074_zuppler_auto_promote.sql"));
  assert.ok(src("lib/zuppler-auto-promote.ts").includes('export const AUTO_BY = "auto-za9"'));
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`\n${passed} assertions passed (zuppler auto-promote).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
