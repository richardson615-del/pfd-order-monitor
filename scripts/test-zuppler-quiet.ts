/**
 * ZQ1 (docs/briefs/2026-12-08-zuppler-quiet-hours.md): Zuppler jobs slow down
 * overnight. The quiet decision table (incl. both DST nights), the poller's
 * slow_skip / slow_run / busy override, the push worker in quiet mode, the
 * zuppler_poll_stale limit, ZA9 ignoring quiet skips, /api/health's flag.
 * In-memory fakes - no network, no database.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  chicagoMinuteOfDay,
  isQuietNow,
  parseQuietHours,
  pollStaleLimitMinutes,
  quietDecision,
  resolveEveryMin,
} from "../lib/zuppler-quiet";
import { runPoll, type PollRunRecord, type PollStore, type HotOrder } from "../lib/zuppler-poll";
import { runPushWorker, workerRunVerdict, type PushStore, type QueueRow } from "../lib/zuppler-push";
import { zupplerApiHealthBlock, zupplerApiIssues, type ZupplerApiHealth } from "../lib/zuppler-health";
import type { ZupplerIngestResult } from "../lib/zuppler-ingest";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const Z = (iso: string) => Date.parse(iso);
const M = 60_000;
const DEF = null; // missing row = default 23:00-06:00

// ------------------------------------------------------------ decision table

t("23:00-06:00 Chicago in winter (CST, UTC-6): 22:59 vs 23:00, 05:59 vs 06:00", () => {
  assert.equal(isQuietNow(Z("2026-12-08T04:59:00Z"), DEF), false); // 22:59 CST
  assert.equal(isQuietNow(Z("2026-12-08T05:00:00Z"), DEF), true); // 23:00
  assert.equal(isQuietNow(Z("2026-12-08T11:59:00Z"), DEF), true); // 05:59
  assert.equal(isQuietNow(Z("2026-12-08T12:00:00Z"), DEF), false); // 06:00
  assert.equal(isQuietNow(Z("2026-12-08T18:00:00Z"), DEF), false); // noon
});

t("summer (CDT, UTC-5): computed in the zone, not a fixed UTC offset", () => {
  assert.equal(isQuietNow(Z("2026-07-15T03:59:00Z"), DEF), false); // 22:59 CDT
  assert.equal(isQuietNow(Z("2026-07-15T04:00:00Z"), DEF), true); // 23:00 CDT
  assert.equal(isQuietNow(Z("2026-07-15T10:59:00Z"), DEF), true); // 05:59 CDT
  assert.equal(isQuietNow(Z("2026-07-15T11:00:00Z"), DEF), false); // 06:00 CDT
  assert.equal(isQuietNow(Z("2026-12-15T04:00:00Z"), DEF), false, "04:00Z is 22:00 CST in winter");
});

t("DST ends (2026-11-01, 02:00 CDT -> 01:00 CST): both 01:30s are quiet; 06:00 CST ends it", () => {
  assert.equal(isQuietNow(Z("2026-11-01T03:59:00Z"), DEF), false); // 22:59 CDT Oct 31
  assert.equal(isQuietNow(Z("2026-11-01T04:00:00Z"), DEF), true); // 23:00 CDT
  assert.equal(chicagoMinuteOfDay(Z("2026-11-01T06:30:00Z")), 90); // 01:30 CDT
  assert.equal(chicagoMinuteOfDay(Z("2026-11-01T07:30:00Z")), 90); // 01:30 CST
  assert.equal(isQuietNow(Z("2026-11-01T06:30:00Z"), DEF), true);
  assert.equal(isQuietNow(Z("2026-11-01T07:30:00Z"), DEF), true);
  assert.equal(isQuietNow(Z("2026-11-01T11:59:00Z"), DEF), true); // 05:59 CST
  assert.equal(isQuietNow(Z("2026-11-01T12:00:00Z"), DEF), false); // 06:00 CST
});

t("DST starts (2026-03-08, 02:00 CST -> 03:00 CDT): 23:00 CST to 06:00 CDT", () => {
  assert.equal(isQuietNow(Z("2026-03-08T04:59:00Z"), DEF), false); // 22:59 CST Mar 7
  assert.equal(isQuietNow(Z("2026-03-08T05:00:00Z"), DEF), true); // 23:00 CST
  assert.equal(chicagoMinuteOfDay(Z("2026-03-08T08:00:00Z")), 3 * 60); // 03:00 CDT (02:xx skipped)
  assert.equal(isQuietNow(Z("2026-03-08T10:59:00Z"), DEF), true); // 05:59 CDT
  assert.equal(isQuietNow(Z("2026-03-08T11:00:00Z"), DEF), false); // 06:00 CDT
});

t("off, a same-day window, and malformed settings (-> off, logged once, never throws)", () => {
  const night = Z("2026-12-08T07:00:00Z"); // 01:00 CST
  assert.equal(isQuietNow(night, "off"), false);
  assert.equal(isQuietNow(night, " OFF "), false);
  assert.equal(isQuietNow(night, ""), true, "empty = default");
  assert.equal(isQuietNow(night, "00:30-02:00"), true);
  assert.equal(isQuietNow(Z("2026-12-08T09:00:00Z"), "00:30-02:00"), false); // 03:00
  const warn = console.warn;
  const lines: string[] = [];
  console.warn = (m: string) => void lines.push(m);
  try {
    for (const bad of ["11pm-6am", "25:00-06:00", "23:00-23:00", "23:00", "garbage"]) {
      assert.equal(parseQuietHours(bad), null, bad);
      assert.equal(isQuietNow(night, bad), false, bad);
      assert.equal(quietDecision({ now: night, setting: bad, hasHotOrders: false }), "full", bad);
    }
    isQuietNow(night, "garbage");
    isQuietNow(night, "garbage");
  } finally {
    console.warn = warn;
  }
  assert.equal(lines.length, 5, "one line per distinct bad value, not per run");
  assert.ok(lines.every((l) => l.includes("treating it as off")));
  assert.equal(resolveEveryMin(null), 5);
  assert.equal(resolveEveryMin("10"), 10);
  assert.equal(resolveEveryMin("0"), 5);
  assert.equal(resolveEveryMin("abc"), 5);
});

t("quietDecision: slow_run on minutes divisible by everyMin, slow_skip otherwise, busy override = full", () => {
  const at = (iso: string, hot = false, everyMin: string | null = null) => quietDecision({ now: Z(iso), setting: DEF, everyMin, hasHotOrders: hot });
  assert.equal(at("2026-12-08T07:00:10Z"), "slow_run"); // 01:00
  assert.equal(at("2026-12-08T07:01:00Z"), "slow_skip");
  assert.equal(at("2026-12-08T07:04:59Z"), "slow_skip");
  assert.equal(at("2026-12-08T07:05:00Z"), "slow_run");
  assert.equal(at("2026-12-08T07:10:00Z", false, "10"), "slow_run");
  assert.equal(at("2026-12-08T07:05:00Z", false, "10"), "slow_skip");
  assert.equal(at("2026-12-08T07:01:00Z", true), "full", "busy override at 01:00");
  assert.equal(at("2026-12-08T18:01:00Z"), "full", "daytime");
  assert.equal(quietDecision({ now: Z("2026-12-08T07:01:00Z"), setting: "off", hasHotOrders: false }), "full");
});

// ------------------------------------------------------------------- poller

function memStore(hot: HotOrder[] = []) {
  const s = { leases: 0, runs: [] as PollRunRecord[], hotReads: 0, highWater: Z("2026-12-08T06:55:00Z") as number | null, lastReconcile: Date.now() as number | null };
  const store: PollStore = {
    getMode: async () => "live",
    async tryLease() {
      s.leases++;
      return true;
    },
    releaseLease: async () => undefined,
    getState: async () => ({ liveHighWater: s.highWater, lastReconcileAt: s.lastReconcile }),
    setHighWater: async (ms) => void (s.highWater = ms),
    setReconciled: async (ms) => void (s.lastReconcile = ms),
    mappedZupplerIds: async () => [29924],
    existingOrders: async () => new Map(),
    getSeen: async () => new Map(),
    upsertSeen: async () => undefined,
    recordRun: async (r) => void s.runs.push({ ...r }),
    async hotOrders() {
      s.hotReads++;
      return hot;
    },
    markReread: async () => undefined,
  };
  return { s, store };
}

function fakeSource() {
  const searches: { from: Date; to: Date }[] = [];
  return {
    searches,
    source: {
      configured: () => true,
      async search(p: { restaurantIds: readonly number[]; from: Date; to: Date }) {
        searches.push({ from: p.from, to: p.to });
        return { hits: [], calls: 1 };
      },
      load: async () => ({}),
    },
  };
}

const ingest = async () => ({ status: "duplicate" }) as unknown as ZupplerIngestResult;

async function poll(decision: "full" | "slow_run" | "slow_skip", nowIso: string, hot: HotOrder[] = []) {
  const { s, store } = memStore(hot);
  const src = fakeSource();
  let clock = Z(nowIso);
  s.lastReconcile = clock - 5 * M; // reconcile not due
  const logs: string[] = [];
  const log = console.log;
  console.log = (m: string) => void logs.push(String(m));
  try {
    const r = await runPoll(
      { store, source: src.source as any, ingest, now: () => clock, sleep: async (ms) => void (clock += ms), owner: "t", quiet: async () => decision },
      { gapMs: 20_000 }
    );
    return { r, s, searches: src.searches, logs };
  } finally {
    console.log = log;
  }
}

t("slow_skip: returns at once, no lease, zero Zuppler calls, one log line", async () => {
  const { r, s, searches, logs } = await poll("slow_skip", "2026-12-08T07:01:00Z");
  assert.equal(r.skipped, "quiet");
  assert.equal(r.quiet, "slow_skip");
  assert.equal(searches.length, 0, "no Zuppler search");
  assert.equal(s.leases, 0, "no lease");
  assert.equal(s.runs.length, 0, "no zuppler_poll_runs row");
  assert.deepEqual(logs, ["zuppler poll: quiet - skipped"]);
});

t("slow_run: one sweep from the last success minus the overlap, no hot pass", async () => {
  const { r, s, searches, logs } = await poll("slow_run", "2026-12-08T07:05:00Z");
  assert.equal(r.skipped, undefined);
  assert.equal(r.quiet, "slow_run");
  assert.equal(searches.length, 1, "one sweep");
  assert.equal(searches[0].from.toISOString(), "2026-12-08T06:45:00.000Z", "high water 06:55 - 10 min overlap");
  assert.equal(searches[0].to.toISOString(), "2026-12-10T07:05:00.000Z", "+48 h");
  assert.equal(s.hotReads, 0, "no hot pass");
  assert.deepEqual(logs, ["zuppler poll: quiet - 1 sweep, 0 hits"]);
});

t("slow_run: the reconcile still runs on its own 15-min rule", async () => {
  const { s, store } = memStore();
  const src = fakeSource();
  const clock = Z("2026-12-08T07:05:00Z");
  s.lastReconcile = clock - 16 * M;
  const log = console.log;
  console.log = () => undefined;
  try {
    await runPoll({ store, source: src.source as any, ingest, now: () => clock, sleep: async () => undefined, owner: "t", quiet: async () => "slow_run" });
  } finally {
    console.log = log;
  }
  assert.deepEqual(s.runs.map((x) => x.kind), ["live", "reconcile"]);
});

t("full (busy override at 01:00): today's 3 sweeps and the hot pass", async () => {
  const now = Z("2026-12-08T07:01:00Z");
  const hot: HotOrder[] = [{ uuid: "u1", dueAt: new Date(now + 30 * M).toISOString(), rereadAt: null, status: "accepted", driverStatus: null, cancelled: false }];
  // The route's decision: busy override -> full.
  const decision = quietDecision({ now, setting: DEF, hasHotOrders: hot.length > 0 });
  assert.equal(decision, "full");
  const { r, s, searches } = await poll(decision, "2026-12-08T07:01:00Z", hot);
  assert.equal(r.quiet, "full");
  assert.equal(searches.length, 3);
  assert.ok(s.hotReads >= 1, "hot pass ran");
});

t("no quiet dep (older callers): always full", async () => {
  const { s, store } = memStore();
  const src = fakeSource();
  let clock = Z("2026-12-08T07:01:00Z");
  s.lastReconcile = clock;
  const r = await runPoll({ store, source: src.source as any, ingest, now: () => clock, sleep: async (ms) => void (clock += ms), owner: "t" });
  assert.equal(r.quiet, "full");
  assert.equal(src.searches.length, 3);
});

// -------------------------------------------------------------- push worker

function pushStore(rows: number) {
  let pending: QueueRow[] = Array.from({ length: rows }, (_, i) => ({ id: i + 1, received_at: new Date(Z("2026-12-08T07:00:00Z")).toISOString(), order_uuid: `u${i}`, raw_body: null, user_agent: null, attempts: 1 }));
  const s = { claims: 0, done: [] as number[] };
  const store: PushStore = {
    async claim(_o, limit) {
      s.claims++;
      const take = pending.slice(0, limit);
      pending = pending.slice(limit);
      return take;
    },
    finish: async (id, p) => void (p.status === "done" && s.done.push(id)),
    receipt: async () => undefined,
  };
  return { s, store };
}

t("push worker, quiet, empty queue: one drain and return (no idle wait)", async () => {
  const { s, store } = pushStore(0);
  let slept = 0;
  const r = await runPushWorker({ store, ingest: async () => ({ status: "created" }) as any, owner: "w", sleep: async () => void slept++ }, { quiet: true });
  assert.equal(r.drains, 1);
  assert.equal(s.claims, 1);
  assert.equal(slept, 0);
  assert.equal(r.quiet, true);
});

t("push worker, quiet, 2 queued: drains both, then stops on an empty drain", async () => {
  const { s, store } = pushStore(2);
  const r = await runPushWorker({ store, ingest: async () => ({ status: "created" }) as any, owner: "w", sleep: async () => undefined }, { quiet: true });
  assert.equal(r.claimed, 2);
  assert.deepEqual(s.done, [1, 2]);
  assert.equal(r.drains, 2);
});

t("push worker, daytime: unchanged (drains until the budget)", async () => {
  const { s, store } = pushStore(0);
  let clock = 0;
  const r = await runPushWorker({ store, ingest: async () => ({ status: "created" }) as any, owner: "w", now: () => clock, sleep: async (ms) => void (clock += ms) });
  assert.equal(r.quiet, false);
  assert.ok(s.claims > 10, `drained ${s.claims} times`);
});

t("ZA9: a quiet run on an empty queue is neither ok nor failed; other runs count as before", () => {
  assert.equal(workerRunVerdict({ quiet: true, claimed: 0, failed: 0 }), null);
  assert.equal(workerRunVerdict({ quiet: true, claimed: 2, failed: 0 }), true);
  assert.equal(workerRunVerdict({ quiet: true, claimed: 2, failed: 1 }), false);
  assert.equal(workerRunVerdict({ quiet: false, claimed: 0, failed: 0 }), true);
  const route = src("app/api/zuppler/push-worker/route.ts");
  assert.ok(route.includes("const verdict = workerRunVerdict(summary);"));
  assert.ok(route.includes("if (verdict !== null) await recordWorkerRun(verdict);"));
  assert.ok(!route.includes("await recordWorkerRun(summary.failed === 0)"));
});

// ------------------------------------------------------------------- alarms

const health = (now: number, lastSuccessMinAgo: number, quiet: ZupplerApiHealth["quiet"] | undefined): ZupplerApiHealth => ({
  mode: "live",
  configured: true,
  authFailures: 0,
  tokenExpiresAt: null,
  lastAuthError: null,
  lastSuccessAt: new Date(now - lastSuccessMinAgo * M).toISOString(),
  lastReconcileOkAt: new Date(now - M).toISOString(),
  lastFailure: null,
  missed: [],
  pushSilent: [],
  quiet,
});
const stale = (z: ZupplerApiHealth, now: number) => zupplerApiIssues(z, new Date(now)).some((i) => i.key === "zuppler_poll_stale" && i.severity === "critical");
const Q = { hours: null, everyMin: null, active: true };

t("zuppler_poll_stale: quiet 12 min = no issue, 16 min = issue, daytime 6 min = issue", () => {
  const night = Z("2026-12-08T07:00:00Z");
  const day = Z("2026-12-08T18:00:00Z");
  assert.equal(stale(health(night, 12, Q), night), false);
  assert.equal(stale(health(night, 16, Q), night), true);
  assert.equal(stale(health(day, 6, Q), day), true);
  assert.equal(stale(health(day, 4, Q), day), false);
  assert.equal(stale(health(night, 6, undefined), night), true, "no quiet info = daytime rule");
  assert.equal(stale(health(night, 6, { hours: "off", everyMin: null, active: false }), night), true, "off = daytime rule");
});

t("zuppler_poll_stale: the first minutes after 06:00 keep the quiet limit, then 5 min again", () => {
  const at0602 = Z("2026-12-08T12:02:00Z");
  assert.equal(stale(health(at0602, 7, Q), at0602), false, "05:55 success, 06:02 check");
  const at0607 = Z("2026-12-08T12:07:00Z");
  assert.equal(stale(health(at0607, 6, Q), at0607), true);
  assert.equal(pollStaleLimitMinutes(Z("2026-12-08T07:00:00Z"), DEF, "10", 5), 30);
});

t("/api/health zuppler_api.quiet: boolean, false when absent", () => {
  const now = Z("2026-12-08T07:00:00Z");
  assert.equal(zupplerApiHealthBlock(health(now, 1, Q), new Date(now))!.quiet, true);
  assert.equal(zupplerApiHealthBlock(health(now, 1, { ...Q, active: false }), new Date(now))!.quiet, false);
  assert.equal(zupplerApiHealthBlock(health(now, 1, undefined), new Date(now))!.quiet, false);
});

t("wiring: poll route passes the decision; contract bumped and documents quiet", () => {
  const route = src("app/api/zuppler/poll/route.ts");
  assert.ok(route.includes("quiet: (t) => readQuietDecision(supabaseAdmin(), t),"));
  const c = src("docs/crm-bridge-contract.md");
  // ZX1 (2026-12-09.1) bumped the version; ZQ1 stays recorded in the history.
  assert.ok(/^# CRM bridge contract\n\nContract version: \*\*2026-12-\d\d\.\d\*\* \(/.test(c) && c.includes("2026-12-08.1 was ZQ1"));
  // ZP (2026-12-09.3) appended last_failure_at / last_failure_error after quiet.
  assert.ok(c.includes("token_expires_in_s, quiet, last_failure_at, last_failure_error }"));
  assert.ok(!src("vercel.json").includes("zuppler_quiet"), "crons unchanged");
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`\n${passed} assertions passed (zuppler quiet hours).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
