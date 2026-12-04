/**
 * "Is anybody actually watching that tablet?"
 *
 * The last failure the other checks were blind to. A push subscription
 * belongs to the browser's service worker, not to the session, so it outlives
 * being signed out: a tablet sits on a login screen, push keeps reporting
 * delivered, and every check reads green while nobody sees a single order.
 *
 * The hard part is not detecting it. It is detecting it without firing at
 * four in the morning, every morning, at a restaurant that simply closed and
 * switched its tablet off - which is how a channel gets muted before the
 * night it matters.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_THRESHOLDS,
  evaluateHealth,
  type HealthSnapshot,
} from "@/lib/health";
import { HEARTBEAT_EVERY_MS } from "@/lib/kiosk";

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}

const NOW = new Date("2026-09-11T19:00:00Z");
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60000).toISOString();

const quiet: HealthSnapshot = {
  devices: [],
  inboxes: [],
  restaurantsWithoutDevice: [],
  restaurantsWithoutAppDevice: [],
  tabletsNotWatching: [], unacceptedOrders: [],
  pendingJobs: [],
  failedJobs: [],
  unreconciledOrders: [],
  unsentEmailJobs: [],
  undeliveredAppAlerts: [],
  webhook: { lastReceiptAt: null, lastAcceptedAt: null, recentTotal: 0, recentRejected: 0, recentWindowHours: 6, recentRejectedSources: [] },
  cronRuns: [],
  restaurantVolumes: [],
};

const tablet = (over: Partial<HealthSnapshot["tabletsNotWatching"][number]> = {}) => ({
  id: "r1",
  name: "China One",
  lastSeenAt: minsAgo(40),
  lastOrderAt: minsAgo(5),
  ...over,
});

console.log("catching it:");

test("orders arriving with no screen open is critical", () => {
  const issues = evaluateHealth({ ...quiet, tabletsNotWatching: [tablet()] }, NOW);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].key, "tablet_not_watching:r1");
  assert.equal(issues[0].severity, "critical");
});

test("it explains why nothing else caught it", () => {
  const issues = evaluateHealth({ ...quiet, tabletsNotWatching: [tablet()] }, NOW);
  assert.match(issues[0].detail, /push still reports delivered/i);
});

test("a screen that has NEVER checked in reads as never, not as a duration", () => {
  const issues = evaluateHealth({ ...quiet, tabletsNotWatching: [tablet({ lastSeenAt: null })] }, NOW);
  assert.equal(issues.length, 1);
  assert.match(issues[0].detail, /at any point/);
});

test("each restaurant is its own issue, so two do not hide each other", () => {
  const issues = evaluateHealth(
    {
      ...quiet,
      tabletsNotWatching: [tablet(), tablet({ id: "r2", name: "Swezey's Pub" })],
    },
    NOW
  );
  assert.equal(issues.length, 2);
  assert.deepEqual(
    issues.map((i) => i.key).sort(),
    ["tablet_not_watching:r1", "tablet_not_watching:r2"]
  );
});

console.log("\nEA1 - a PFD Partner phone is someone watching:");

test("a closed tablet with a phone signed in drops to a warning that names the phone", () => {
  const issues = evaluateHealth({ ...quiet, tabletsNotWatching: [tablet({ name: "Swezey's Pub", phones: 1 })] }, NOW);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].key, "tablet_not_watching:r1", "same key, so the CRM ticket follows it");
  assert.equal(issues[0].severity, "warning");
  assert.equal(issues[0].title, "Tablet closed - PFD Partner phone still ringing (1): Swezey's Pub");
  assert.match(issues[0].detail, /1 PFD Partner phone\(s\) are signed in/);
});

test("an order acknowledged in PFD Partner inside the window means someone is watching", () =>
  assert.deepEqual(
    evaluateHealth({ ...quiet, tabletsNotWatching: [tablet({ phones: 1, acceptedElsewhereAt: minsAgo(10) })] }, NOW),
    []
  ));

test("GOT IT on a box counts too, even with no phone", () =>
  assert.deepEqual(
    evaluateHealth({ ...quiet, tabletsNotWatching: [tablet({ phones: 0, acceptedElsewhereAt: minsAgo(10) })] }, NOW),
    []
  ));

test("no phone and nothing acknowledged elsewhere is still critical", () => {
  const issues = evaluateHealth({ ...quiet, tabletsNotWatching: [tablet({ phones: 0, acceptedElsewhereAt: null })] }, NOW);
  assert.equal(issues[0].severity, "critical");
  assert.match(issues[0].title, /^Nobody watching the tablet/);
});

console.log("\nstaying quiet when it should:");

test("a screen that checked in recently is fine", () =>
  assert.deepEqual(
    evaluateHealth({ ...quiet, tabletsNotWatching: [tablet({ lastSeenAt: minsAgo(3) })] }, NOW),
    []
  ));

test("ordinary timer throttling cannot trip it", () => {
  // Beats every 2 minutes against a 15 minute threshold, so a browser
  // throttling a backgrounded tab has to miss seven in a row.
  assert.deepEqual(
    evaluateHealth(
      {
        ...quiet,
        tabletsNotWatching: [
          tablet({ lastSeenAt: minsAgo(DEFAULT_THRESHOLDS.tabletSilentMinutes - 1) }),
        ],
      },
      NOW
    ),
    []
  );
  assert.ok(
    HEARTBEAT_EVERY_MS * 7 <= DEFAULT_THRESHOLDS.tabletSilentMinutes * 60_000,
    "seven missed beats must still be inside the threshold"
  );
});

test("a closed restaurant is never reported", () => {
  // The gate that makes this liveable. No recent order means the collector
  // never includes the restaurant, so a tablet switched off overnight raises
  // nothing. Without it this fires every morning, and then gets muted.
  assert.deepEqual(evaluateHealth({ ...quiet, tabletsNotWatching: [] }, NOW), []);
});

console.log("\nthe collector's own gate:");

const health = readFileSync(new URL("../lib/health.ts", import.meta.url), "utf8");

test("only restaurants on the app are considered", () =>
  assert.match(health, /r\.is_active && r\.app_expected/));

test("a restaurant with no recent order is skipped entirely", () => {
  assert.match(health, /if \(!orderAt\) continue/);
  assert.match(health, /tabletOrderWindowMinutes/);
});

test("the newest order wins, since the query is newest-first", () =>
  assert.match(health, /if \(!lastOrder\.has\(o\.restaurant_id\)\)/));

test("an unreadable heartbeat table skips the check rather than accusing everyone", () => {
  // Without this, a failed read makes every restaurant look like it has never
  // checked in - a critical apiece, all at once. "We could not tell" is not
  // "nobody is watching", and a check that cries wolf when its own table is
  // unreachable is one people mute.
  assert.match(health, /if \(beatsError\)/);
  assert.match(health, /skipping the not-watching check/);
});

console.log("\nthe table:");

const migration = readFileSync(
  new URL("../db/migrations/024_dashboard_heartbeat.sql", import.meta.url),
  "utf8"
);

test("row level security is on, with no policies", () => {
  // Nothing legitimate touches this with an anon or authenticated key - both
  // the write and the read go through the service role, which bypasses RLS.
  // So no policy is missing; the absence of one IS the rule, and it denies
  // every client. Without the line the table is readable by anyone holding
  // the anon key, which for rows saying which restaurants are open and what
  // device is on their wall is more than nothing.
  assert.match(migration, /enable row level security/);
  assert.doesNotMatch(migration, /create policy/i);
});

console.log("\nthe endpoint:");

const route = readFileSync(
  new URL("../app/api/dashboard/heartbeat/route.ts", import.meta.url),
  "utf8"
);

test("the restaurant comes from the session, never the request body", () => {
  // A heartbeat a client could address to any restaurant would let one
  // signed-in device vouch for a tablet on the other side of the state -
  // exactly the lie this exists to detect.
  // That it never READS one, not that the word is absent - the comment above
  // the handler explains the rule, and a test tripping over its own
  // explanation is pushing back on documentation rather than behaviour.
  assert.match(route, /getCurrentUserRestaurantIds\(\)/);
  assert.match(route, /restaurantIds\.map\(\(restaurant_id\) =>/);

  // This used to assert the route never called req.json() at all, which was a
  // proxy for the rule rather than the rule. Migration 030 gave the beat one
  // self-reported field - whether THIS screen holds a push subscription - and
  // the blanket ban caught it.
  //
  // The property is unchanged and is now asserted directly: the body may only
  // ever produce facts about THIS screen - `pushSubscribed` (migration 030),
  // `shellVersion` (migration 033) and `alertState` (migration 037) - and
  // restaurant_id comes from the session. A client reporting on its own push
  // state, its own Android shell or its own alert gate cannot vouch for
  // anywhere else, and it could already lie about being alive by not
  // beating at all.
  const body = route.slice(route.indexOf("req.json()"));
  const readsFromBody = [...body.matchAll(/body\?\.(\w+)/g)].map((m) => m[1]);
  // Migration 047 (Workstream AG) adds why the gate went up and when -
  // still only this screen's own story.
  // deviceRef (2026-10-23) is this screen's own Android reference, used only
  // to READ whether the office moved it - it writes nothing and the reply
  // carries a yes/no, never another restaurant.
  // remote (2026-10-24, partner portal A2) is this screen saying it is NOT the
  // kitchen - it can only make the route write LESS (nothing), never another
  // restaurant's row.
  // soundOk (HP1, migration 068) is whether THIS screen's order sound can
  // play - one more fact about itself.
  assert.deepEqual(
    [...new Set(readsFromBody)],
    ["deviceRef", "remote", "pushSubscribed", "shellVersion", "alertState", "alertReason", "alertRaisedAt", "alertRaisedReason", "soundOk"]
  );
  assert.doesNotMatch(route, /body\?\.restaurant|restaurant_id: body/);
});

test("the alert state is one of the gate's four words or nothing - never free text", () => {
  // The office reads this to decide whether to open the Hexnode console.
  // A client that sent "Blocked" or "true" is recorded as "has not said",
  // and the column's CHECK (migration 037) is the same four words, so a
  // route bug cannot write a fifth.
  assert.match(route, /ALERT_STATES\.has\(body\?\.alertState\)/);
  assert.match(route, /new Set\(\["hidden", "ask", "blocked", "unsupported"\]\)/);
  assert.match(route, /alert_state: alertState/);
  const m037 = readFileSync(new URL("../db/migrations/037_heartbeat_alert_state.sql", import.meta.url), "utf8");
  assert.match(m037, /check \(alert_state in \('hidden', 'ask', 'blocked', 'unsupported'\)\)/);
  // Nullable and undefaulted, like 030: judged on the SQL, not on the
  // comment that explains why.
  const sql = m037.split(/\r?\n/).filter((l) => !l.trimStart().startsWith("--")).join("\n");
  assert.doesNotMatch(sql, /not null|default/i);
});

test("the reason is one of the gate's codes or nothing, and a missing raise never erases the last one (047)", () => {
  assert.match(route, /REASONS\.has\(body\?\.alertReason\)/);
  assert.match(route, /new Set\(ALERT_REASONS\)/);
  assert.match(route, /alert_reason: alertReason/);
  // Spread in only when the beat carries a sane time: an omitted key leaves
  // the column as it was, an explicit null would wipe it.
  assert.match(route, /\.\.\.alertRaised,/);
  assert.match(route, /: \{\};/);
  assert.match(route, /RAISED_AT_PAST_MS = 7 \* 24 \* 60 \* 60_000/);
  const m047 = readFileSync(new URL("../db/migrations/047_heartbeat_alert_reason.sql", import.meta.url), "utf8");
  for (const col of ["alert_reason", "alert_raised_reason"]) {
    assert.ok(
      m047.includes(
        `check (${col} in ('perm_default', 'perm_denied', 'sub_absent', 'sub_read_failed', 'record_failed', 'unsupported'))`
      ),
      col
    );
  }
  assert.match(m047, /add column if not exists alert_raised_at timestamptz/);
  const sql = m047.split(/\r?\n/).filter((l) => !l.trimStart().startsWith("--")).join("\n");
  // \s-bounded: the reason code perm_default is not a DEFAULT clause.
  assert.doesNotMatch(sql, /not null|\sdefault\s/i);
});

test("HP1: whether the order sound can play is its own yes/no, never a fifth alert_state (068)", () => {
  // The CRM on main matches alert_state by exact value and the column's
  // CHECK is the four gate words, so "sound is off" travels beside it.
  assert.match(route, /const soundOk = typeof body\?\.soundOk === "boolean" \? body\.soundOk : null;/, "only an explicit boolean; anything else is 'has not said'");
  assert.match(route, /\{ sound_ok: soundOk \}/);
  assert.match(route, /new Set\(\["hidden", "ask", "blocked", "unsupported"\]\)/, "alert_state keeps exactly its four values");
  // If the column is somehow missing, the beat is still recorded without it.
  assert.match(route, /if \(error && \/sound_ok\/\.test\(error\.message \?\? ""\)\) \{[\s\S]*?upsert\(rows\(false\)/);
  const m068 = readFileSync(new URL("../db/migrations/068_heartbeat_sound_ok.sql", import.meta.url), "utf8");
  assert.match(m068, /alter table dashboard_heartbeats\s+add column if not exists sound_ok boolean;/);
  const sql = m068.split(/\r?\n/).filter((l) => !l.trimStart().startsWith("--")).join("\n");
  assert.doesNotMatch(sql, /not null|\sdefault\s|alert_state/i, "nullable, no default, and alert_state's CHECK is untouched");
  assert.match(readFileSync(new URL("../lib/expected-migrations.ts", import.meta.url), "utf8"), /"068_heartbeat_sound_ok\.sql"/);
  // The screen sends what it saw, and null until it has looked.
  const dash = readFileSync(new URL("../components/OrderDashboard.tsx", import.meta.url), "utf8");
  assert.match(dash, /const soundOk = soundChecked \? soundArmed : null;/);
  assert.match(dash, /alertRaisedReason: alertRaise\?\.reason \?\? null,\s*soundOk,/);
  assert.match(dash, /\[pushSubscribed, shellVersion, alertState, alertReason, alertRaise, role, soundArmed, soundChecked\]/, "a change is beaten, not held for the life of the tab");
});

test("it refuses an unauthenticated caller", () =>
  assert.match(route, /status: 401/));

test("a failed write never fails the caller", () => {
  assert.match(route, /heartbeat not recorded/);
  assert.doesNotMatch(route, /status: 500/);
});

console.log(`\n${passed} assertions passed.`);
