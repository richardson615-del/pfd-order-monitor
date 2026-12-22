/**
 * ZP3 (docs/briefs/2026-12-09-zp-poller-flapping.md §9): after a 429 the
 * poller leaves Zuppler's search alone. In-memory store, fake search - no
 * network, no database.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { COOLDOWN_CAP_MS, RAMP_MS, RETRY_AFTER_CAP_MS, cooldownAfter429, cooldownBackoffMs, searchBlocked, searchRamping, type SearchCooldown } from "../lib/zuppler-cooldown";
import { parseRetryAfter, rateLimitHeaders } from "../lib/zuppler-api/http";
import { searchOrders, ZupplerHttpError } from "../lib/zuppler-api";
import { LIMITED_LOADS_PER_RUN, runPoll, type PollMode, type PollRunRecord, type PollStore } from "../lib/zuppler-poll";
import { supabasePollStore } from "../lib/zuppler-poll-store";

let passed = 0;
const queue: [string, () => Promise<void> | void][] = [];
const t = (name: string, fn: () => Promise<void> | void) => queue.push([name, fn]);
const M = 60_000;
const H = 60 * M;
const T0 = Date.parse("2026-12-21T18:01:00Z"); // not a 5th minute: no late pass
const NONE: SearchCooldown = { blockedUntil: null, streak: 0, recoveredAt: null };

/** Runs `fn` with the console captured. */
async function captured<T>(fn: () => Promise<T>): Promise<{ r: T; log: string }> {
  const real = { log: console.log, warn: console.warn, error: console.error };
  const lines: string[] = [];
  console.log = console.warn = console.error = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    return { r: await fn(), log: lines.join("\n") };
  } finally {
    Object.assign(console, real);
  }
}

// ---------- Retry-After ----------
t("Retry-After: seconds", () => {
  assert.equal(parseRetryAfter("120", T0), 120_000);
  assert.equal(parseRetryAfter(" 0 ", T0), 0);
});

t("Retry-After: an HTTP date is counted from now; a past one is 0", () => {
  assert.equal(parseRetryAfter("Mon, 21 Dec 2026 18:31:00 GMT", T0), 30 * M);
  assert.equal(parseRetryAfter("Mon, 21 Dec 2026 17:00:00 GMT", T0), 0);
});

t("Retry-After: missing or unreadable is null, never a guess", () => {
  for (const v of [null, undefined, "", "soon", "-5", "1.5", "Mon, 99 Foo"]) assert.equal(parseRetryAfter(v, T0), null, String(v));
});

t("a 429 carries Retry-After on the error and logs the rate-limit headers only, redacted", async () => {
  const longValue = "x".repeat(36);
  const headers = { "Retry-After": "600", "X-RateLimit-Limit": "100", "X-RateLimit-Remaining": "0", "RateLimit-Policy": longValue, "Set-Cookie": "session=private", "X-Request-Id": "req-1" };
  const run = (h: Record<string, string>) =>
    captured(() =>
      searchOrders(
        { restaurantIds: [1], from: new Date(T0 - H), to: new Date(T0) },
        { fetch: async () => new Response("{}", { status: 429, headers: h }), auth: { getToken: async () => "tok" } as any, now: () => T0 }
      ).then(() => null, (e) => e)
    );
  const { r, log } = await run(headers);
  assert.ok(r instanceof ZupplerHttpError && r.status === 429 && r.retryAfterMs === 600_000);
  assert.ok(log.includes('"retry-after":"600"') && log.includes('"x-ratelimit-limit":"100"') && log.includes('"x-ratelimit-remaining":"0"'), log);
  assert.ok(!log.includes("private") && !log.includes("req-1") && !log.includes(longValue), log);
  const dated = await run({ "Retry-After": "Mon, 21 Dec 2026 18:11:00 GMT" });
  assert.equal((dated.r as ZupplerHttpError).retryAfterMs, 10 * M);
  assert.equal(((await run({})).r as ZupplerHttpError).retryAfterMs, null);
  assert.deepEqual(rateLimitHeaders(new Headers({ "x-rate-limit-reset": "9", "x-other": "x" })), { "x-rate-limit-reset": "9" });
});

// ---------- backoff ----------
t("backoff grows 5, 10, 20, 40, 60 minutes and stays there; jitter never leaves 5-60", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 50].map((n) => cooldownBackoffMs(n, () => 0) / M), [5, 10, 20, 40, 60, 60, 60]);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 50].map((n) => cooldownBackoffMs(n, () => 1) / M), [6, 12, 24, 48, 48, 48, 48]);
  for (let n = 1; n < 12; n++) {
    for (let i = 0; i < 50; i++) {
      const v = cooldownBackoffMs(n);
      assert.ok(v >= 5 * M && v <= COOLDOWN_CAP_MS, `${n}: ${v}`);
    }
  }
});

t("the longer of Retry-After and the backoff wins; Retry-After is capped at a day", () => {
  const until = (retry: number | null, streak = 0) => cooldownAfter429({ ...NONE, streak }, retry, T0, () => 0).blockedUntil! - T0;
  assert.equal(until(30 * M), 30 * M);
  assert.equal(until(30_000), 5 * M);
  assert.equal(until(null, 2), 20 * M);
  assert.equal(until(30 * M, 3), 40 * M);
  assert.equal(until(90 * M, 9), 90 * M, "past our own 60-minute cap when Zuppler asks");
  assert.equal(until(400 * 24 * H), RETRY_AFTER_CAP_MS);
});

t("blocked / ramping", () => {
  assert.equal(searchBlocked({ ...NONE, blockedUntil: T0 + 1 }, T0), true);
  assert.equal(searchBlocked({ ...NONE, blockedUntil: T0 }, T0), false);
  assert.equal(searchBlocked(null, T0), false);
  assert.equal(searchRamping({ ...NONE, streak: 1 }, T0), true);
  assert.equal(searchRamping({ ...NONE, recoveredAt: T0 - RAMP_MS + 1 }, T0), true);
  assert.equal(searchRamping({ ...NONE, recoveredAt: T0 - RAMP_MS }, T0), false);
  assert.equal(searchRamping(NONE, T0), false);
});

// ---------- runPoll ----------
interface HarnessOpts {
  cooldown?: SearchCooldown | null;
  mode?: PollMode;
  hot?: number;
  answer?: (kind: "live" | "reconcile") => Error | null;
  saveFails?: boolean;
}
function harness(opts: HarnessOpts = {}) {
  const s = {
    cooldown: opts.cooldown === undefined ? { ...NONE } : opts.cooldown,
    saved: [] as SearchCooldown[],
    highWater: (T0 - H) as number | null,
    lastReconcile: null as number | null,
    runs: [] as PollRunRecord[],
    searches: [] as string[],
    reads: [] as string[],
    now: T0,
    leased: false,
  };
  const store: PollStore = {
    getMode: async () => opts.mode ?? "live",
    tryLease: async () => (s.leased = true),
    releaseLease: async () => void (s.leased = false),
    getState: async () => ({ liveHighWater: s.highWater, lastReconcileAt: s.lastReconcile, cooldown: s.cooldown }),
    setCooldown: async (c) => {
      if (opts.saveFails) throw new Error("db down");
      s.cooldown = c;
      s.saved.push(c);
    },
    setHighWater: async (v) => void (s.highWater = v),
    setReconciled: async (v) => void (s.lastReconcile = v),
    mappedZupplerIds: async () => [1],
    existingOrders: async () => new Map(),
    getSeen: async () => new Map(),
    upsertSeen: async () => undefined,
    recordRun: async (r) => void s.runs.push(r),
    hotOrders: async (n) => Array.from({ length: opts.hot ?? 0 }, (_, i) => ({ uuid: `h${i}`, dueAt: new Date(n + M).toISOString(), rereadAt: null, status: "new", driverStatus: null, cancelled: false })),
  };
  const poll = () =>
    captured(() =>
      runPoll({
        store,
        source: {
          configured: () => true,
          load: async () => ({}),
          search: async (p) => {
            const kind = p.to.getTime() - s.now > 3 * 24 * H ? "reconcile" : "live";
            s.searches.push(kind);
            const e = opts.answer?.(kind);
            if (e) throw e;
            return { hits: [], calls: 1 };
          },
        },
        ingest: async (u) => (s.reads.push(u), { status: "duplicate" }),
        now: () => s.now,
        sleep: async (ms) => void (s.now += ms),
        random: () => 0,
      })
    );
  return { s, poll };
}
const http429 = (retryAfterMs: number | null = null) => new ZupplerHttpError("search answered 429", 429, retryAfterMs);

t("a 429 blocks the search; the next runs skip it until the time is up", async () => {
  const { s, poll } = harness({ answer: () => http429(7 * M) });
  const first = await poll();
  assert.equal(s.searches.length, 1);
  assert.deepEqual(s.cooldown, { blockedUntil: T0 + 7 * M, streak: 1, recoveredAt: null });
  assert.equal(first.r.search!.state, "cooling_down");
  for (let i = 1; i < 7; i++) {
    s.now = T0 + i * M;
    const { r, log } = await poll();
    assert.equal(s.searches.length, 1, `minute ${i}: no search`);
    assert.deepEqual(r.sweeps, []);
    assert.equal(r.search!.blockedUntil, new Date(T0 + 7 * M).toISOString());
    assert.ok(log.includes(`cooling down until ${new Date(T0 + 7 * M).toISOString()}`));
  }
  assert.equal(s.runs.length, 1, "a skipped search is not recorded as a run, so 'stale' still counts from the last success");
  assert.equal(s.highWater, T0 - H);
  assert.equal(s.leased, false);
  s.now = T0 + 7 * M;
  await poll();
  assert.equal(s.searches.length, 2, "asks again once the time is up");
  assert.deepEqual(s.cooldown, { blockedUntil: T0 + 17 * M, streak: 2, recoveredAt: null });
});

t("re-reads of orders we hold go on while the search is blocked, at the limited rate", async () => {
  const cooldown = { blockedUntil: T0 + H, streak: 4, recoveredAt: null };
  const { s, poll } = harness({ cooldown, hot: 30 });
  await poll();
  assert.equal(s.searches.length, 0);
  assert.equal(s.reads.length, LIMITED_LOADS_PER_RUN);
  const shadow = harness({ cooldown, hot: 30, mode: "shadow" });
  await shadow.poll();
  assert.equal(shadow.s.reads.length, 0, "shadow still touches no order");
});

t("success resets the streak; one sweep a run for an hour, then the configured three", async () => {
  const { s, poll } = harness({ cooldown: { blockedUntil: T0 - 1, streak: 4, recoveredAt: null } });
  const first = await poll();
  assert.deepEqual(s.searches, ["live", "reconcile"], "one sweep on the first try");
  assert.deepEqual(s.cooldown, { blockedUntil: null, streak: 0, recoveredAt: T0 });
  assert.equal(first.r.search!.state, "ramping");
  s.now = T0 + 59 * M;
  s.lastReconcile = s.now;
  s.searches.length = 0;
  await poll();
  assert.deepEqual(s.searches, ["live"]);
  s.now = T0 + 60 * M;
  s.lastReconcile = s.now;
  s.searches.length = 0;
  const after = await poll();
  assert.deepEqual(s.searches, ["live", "live", "live"]);
  assert.equal(after.r.search!.state, "ok");
  assert.equal(s.saved.length, 1, "written on a change only");
});

t("a live search that works but a reconcile that gets a 429 is not a recovery: the backoff keeps growing", async () => {
  const { s, poll } = harness({ cooldown: { blockedUntil: T0 - 1, streak: 2, recoveredAt: null }, answer: (k) => (k === "reconcile" ? http429() : null) });
  await poll();
  assert.deepEqual(s.cooldown, { blockedUntil: T0 + 20 * M, streak: 3, recoveredAt: null });
  assert.equal(s.highWater, T0, "what the live search did read still counts");
});

t("another failure (500) neither blocks nor resets", async () => {
  const c = { blockedUntil: T0 - 1, streak: 2, recoveredAt: null };
  const { s, poll } = harness({ cooldown: c, answer: () => new ZupplerHttpError("search answered 500", 500) });
  await poll();
  assert.deepEqual(s.cooldown, c);
});

t("before migration 083 (no cooldown in the state): as before, three sweeps, and a 429 writes nothing", async () => {
  const ok = harness({ cooldown: null });
  ok.s.lastReconcile = T0;
  const { r } = await ok.poll();
  assert.deepEqual(ok.s.searches, ["live", "live", "live"]);
  assert.equal(r.search, undefined);
  const limited = harness({ cooldown: null, answer: () => http429(H) });
  await limited.poll();
  limited.s.now += M;
  await limited.poll();
  assert.equal(limited.s.searches.length, 2);
  assert.equal(limited.s.saved.length, 0);
});

t("a cooldown that can't be saved doesn't break the run", async () => {
  const { s, poll } = harness({ answer: () => http429(), hot: 2, saveFails: true });
  const { log } = await poll();
  assert.ok(log.includes("cooldown not saved"));
  assert.equal(s.reads.length, 2);
  assert.equal(s.leased, false);
});

// ---------- store ----------
t("store: reads and writes the 083 columns; without them the windows are still read and the cooldown is null", async () => {
  const row = { live_high_water: "2026-12-21T17:00:00Z", last_reconcile_at: "2026-12-21T16:00:00Z", search_blocked_until: "2026-12-21T18:30:00Z", search_429_streak: 2, search_recovered_at: null };
  const writes: any[] = [];
  const admin = (migrated: boolean) => ({
    from: () => ({
      select: (cols: string) => ({
        eq: () => ({
          maybeSingle: async () => (!migrated && cols.includes("search_") ? { data: null, error: { code: "42703", message: "column does not exist" } } : { data: row, error: null }),
        }),
      }),
      update: (v: any) => ({ eq: async () => (writes.push(v), { error: null }) }),
    }),
  });
  const windows = { liveHighWater: Date.parse(row.live_high_water), lastReconcileAt: Date.parse(row.last_reconcile_at) };
  assert.deepEqual(await supabasePollStore(admin(true)).getState(), { ...windows, cooldown: { blockedUntil: Date.parse(row.search_blocked_until), streak: 2, recoveredAt: null } });
  assert.deepEqual(await supabasePollStore(admin(false)).getState(), { ...windows, cooldown: null });
  await supabasePollStore(admin(true)).setCooldown!({ blockedUntil: T0, streak: 3, recoveredAt: null });
  assert.equal(writes[0].search_blocked_until, new Date(T0).toISOString());
  assert.equal(writes[0].search_429_streak, 3);
  assert.equal(writes[0].search_recovered_at, null);
});

t("migration 083 only adds columns, and the build expects it", () => {
  const sql = readFileSync("db/migrations/083_zuppler_search_cooldown.sql", "utf8").replace(/--.*$/gm, "");
  assert.equal((sql.match(/add column if not exists/g) ?? []).length, 3);
  assert.doesNotMatch(sql, /\b(drop|delete|update|truncate|rename)\b/i);
  assert.ok(readFileSync("lib/expected-migrations.ts", "utf8").includes('"083_zuppler_search_cooldown.sql"'));
});

(async () => {
  for (const [name, fn] of queue) {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  }
  console.log(`\n${passed} assertions passed (zuppler cooldown).`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
