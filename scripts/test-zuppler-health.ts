/**
 * ZA4 (docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA4): the Zuppler
 * API path watching itself - issue keys, severities, thresholds, the
 * /api/health block. Pure evaluation only; fake data.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { zupplerApiHealthBlock, zupplerApiIssues, type ZupplerApiHealth } from "../lib/zuppler-health";
import { evaluateHealth } from "../lib/health";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`  ok ${name}`);
};
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const NOW = new Date("2026-12-01T18:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const healthy = (over: Partial<ZupplerApiHealth> = {}): ZupplerApiHealth => ({
  mode: "live",
  configured: true,
  authFailures: 0,
  tokenExpiresAt: new Date(NOW.getTime() + 20 * 3600_000).toISOString(),
  lastAuthError: null,
  lastSuccessAt: ago(0.3),
  lastReconcileOkAt: ago(4),
  lastFailure: null,
  missed: [],
  pushSilent: [],
  ...over,
});
const keys = (z: ZupplerApiHealth | null) => zupplerApiIssues(z, NOW).map((i) => `${i.severity}:${i.key}`);

t("healthy live poller, off mode, or nothing collected -> no issues", () => {
  assert.deepEqual(keys(healthy()), []);
  assert.deepEqual(keys(healthy({ mode: "off", authFailures: 9, lastSuccessAt: null })), []);
  assert.deepEqual(keys(null), []);
});

t("auth: 2 failures in a row is quiet, 3 is critical with the brief's title; no secret in it", () => {
  assert.deepEqual(keys(healthy({ authFailures: 2 })), []);
  const [i] = zupplerApiIssues(healthy({ authFailures: 3, lastAuthError: "Zuppler sign-in failed: /get_auth_token answered 401" }), NOW);
  assert.equal(i.key, "zuppler_api_auth_failing");
  assert.equal(i.severity, "critical");
  assert.equal(i.title, "Zuppler API login broken; orders falling back to webhook/email");
  assert.equal(i.restaurant_id, null);
});

t("stale: live with no success for 5 min (or ever) is critical; shadow never goes stale", () => {
  assert.deepEqual(keys(healthy({ lastSuccessAt: ago(4.9) })), []);
  assert.deepEqual(keys(healthy({ lastSuccessAt: ago(5) })), ["critical:zuppler_poll_stale"]);
  assert.deepEqual(keys(healthy({ lastSuccessAt: null })), ["critical:zuppler_poll_stale"]);
  assert.deepEqual(keys(healthy({ mode: "shadow", lastSuccessAt: ago(120) })), []);
  const [i] = zupplerApiIssues(healthy({ lastSuccessAt: null, configured: false }), NOW);
  assert.match(i.detail, /ZUPPLER_API_USER \/ ZUPPLER_API_PASSWORD are not set/);
});

t("shape: the newest failure being a fail-closed shape surprise is critical (shadow too)", () => {
  const z = healthy({ mode: "shadow", lastFailure: { at: ago(1), error: "shape: search response has no results array" } });
  assert.deepEqual(keys(z), ["critical:zuppler_search_shape_changed"]);
  assert.deepEqual(keys(healthy({ lastFailure: { at: ago(0.1), error: "http 503: search answered 503" } })), []);
});

t("missed by API: one warning per order, on its restaurant, capped at 10", () => {
  const missed = Array.from({ length: 12 }, (_, n) => ({ uuid: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, restaurant_id: "r1", restaurant_name: "Bellas", created_at: ago(30), via: "webhook" }));
  const issues = zupplerApiIssues(healthy({ missed }), NOW);
  assert.equal(issues.length, 10);
  assert.equal(issues[0].key, `order_missed_by_api:${missed[0].uuid}`);
  assert.equal(issues[0].severity, "warning");
  assert.equal(issues[0].restaurant_id, "r1");
});

t("push silent: warning keyed per restaurant (ZA8's name replaces zuppler_channel_silent)", () => {
  const [i] = zupplerApiIssues(healthy({ pushSilent: [{ restaurant_id: "r9", restaurant_name: "Larry's", api_orders: 4 }] }), NOW);
  assert.equal(i.key, "zuppler_push_silent:r9");
  assert.equal(i.severity, "warning");
  assert.equal(i.restaurant_id, "r9");
  assert.ok(!src("lib/zuppler-health.ts").includes("key: `zuppler_channel_silent"));
});

t("/api/health block: mode, configured, last success, lag and token expiry as numbers, ZQ1 quiet flag", () => {
  const b = zupplerApiHealthBlock(healthy({ lastSuccessAt: ago(1), tokenExpiresAt: new Date(NOW.getTime() + 3600_000).toISOString() }), NOW)!;
  assert.deepEqual(b, { mode: "live", configured: true, last_success_at: ago(1), lag_seconds: 60, token_expires_in_s: 3600, quiet: false, last_failure_at: null, last_failure_error: null, search_state: null, search_blocked_until: null, search_429_streak: null, late_orders_waiting: 0 });
  assert.equal(zupplerApiHealthBlock(null, NOW), null);
  assert.deepEqual(Object.keys(b).sort(), ["configured", "lag_seconds", "last_failure_at", "last_failure_error", "last_success_at", "late_orders_waiting", "mode", "quiet", "search_429_streak", "search_blocked_until", "search_state", "token_expires_in_s"]);
});

t("ZP: /api/health block carries the latest failed sweep's redacted reason, capped at 200 chars", () => {
  const b = zupplerApiHealthBlock(healthy({ lastSuccessAt: ago(4), lastFailure: { at: ago(1), error: "http 429: rate limited" } }), NOW)!;
  assert.equal(b.last_failure_at, ago(1));
  assert.equal(b.last_failure_error, "http 429: rate limited");
  const long = zupplerApiHealthBlock(healthy({ lastFailure: { at: ago(1), error: "x".repeat(500) } }), NOW)!;
  assert.equal(long.last_failure_error!.length, 200);
  const c = src("docs/crm-bridge-contract.md");
  assert.ok(c.includes("last_failure_error"), "contract documents last_failure_error");
});

t("ZP3: cooling down reads 'cooling down until X' in the health block and the stale issue, which still fires", () => {
  const until = new Date(NOW.getTime() + 20 * 60_000).toISOString();
  const z = healthy({ lastSuccessAt: ago(30), lastFailure: { at: ago(10), error: "http 429: search answered 429" }, cooldown: { blockedUntil: until, streak: 3 } });
  const b = zupplerApiHealthBlock(z, NOW)!;
  assert.equal(b.search_state, `cooling down until ${until}`);
  assert.equal(b.search_blocked_until, until);
  assert.equal(b.search_429_streak, 3);
  const stale = zupplerApiIssues(z, NOW).find((i) => i.key === "zuppler_poll_stale")!;
  assert.equal(stale.severity, "critical");
  assert.ok(stale.detail.includes(`search cooling down until ${until} (3 rate-limited run(s) in a row)`), stale.detail);
  // The block is over (or never was): "ok", and nothing about cooling down.
  const over = healthy({ lastSuccessAt: ago(30), cooldown: { blockedUntil: ago(1), streak: 3 } });
  assert.equal(zupplerApiHealthBlock(over, NOW)!.search_state, "ok");
  assert.equal(zupplerApiHealthBlock(over, NOW)!.search_blocked_until, null);
  assert.ok(!zupplerApiIssues(over, NOW).find((i) => i.key === "zuppler_poll_stale")!.detail.includes("cooling down"));
});

t("ZP3: a late order still worth making is one critical issue on the CRM's order key; older ones share one warning; any mode", () => {
  const o = (id: string, due: string | null, placed = ago(200)) => ({ id, order_number: id.toUpperCase(), restaurant_id: "r1", restaurant_name: "Depot", placed_at: placed, due_time: due });
  const lateOrders = [o("a1", ago(-20)), o("a2", ago(60)), o("a3", ago(121)), o("a4", null), o("a5", null, ago(100))];
  for (const mode of ["live", "off"] as const) {
    const issues = zupplerApiIssues(healthy({ mode, lateOrders }), NOW);
    assert.deepEqual(issues.map((i) => `${i.severity} ${i.key}`), ["critical order_unaccepted:a1", "critical order_unaccepted:a2", "critical order_unaccepted:a5", "warning zuppler_late_orders"]);
    assert.ok(issues[0].title.includes("NOT sent to the kitchen: #A1 at Depot") && issues[0].restaurant_id === "r1");
    assert.ok(issues[3].title.startsWith("2 late") && issues[3].detail.includes("#A3 at Depot, #A4 at Depot"));
  }
  const many = zupplerApiIssues(healthy({ lateOrders: Array.from({ length: 25 }, (_, i) => o(`x${i}`, ago(5))) }), NOW);
  assert.equal(many.filter((i) => i.severity === "critical").length, 10);
  assert.ok(many.at(-1)!.title.startsWith("15 late") && many.at(-1)!.detail.includes("and 5 more"));
});

t("evaluateHealth carries the ZA4 issues (so monitor_alerts and the CRM issues feed get them)", () => {
  const snap: any = {
    devices: [], inboxes: [], restaurantsWithoutDevice: [], pendingJobs: [], failedJobs: [], unsentEmailJobs: [],
    undeliveredAppAlerts: [], restaurantsWithoutAppDevice: [], unacceptedOrders: [], tabletsNotWatching: [], unreconciledOrders: [],
    webhook: { lastReceiptAt: ago(1), lastAcceptedAt: ago(1), recentTotal: 0, recentRejected: 0, recentWindowHours: 1, recentRejectedSources: [] },
    cronRuns: [], restaurantVolumes: [],
    zupplerApi: healthy({ authFailures: 3 }),
  };
  assert.ok(evaluateHealth(snap, NOW).some((i) => i.key === "zuppler_api_auth_failing"));
  delete snap.zupplerApi;
  assert.ok(!evaluateHealth(snap, NOW).some((i) => i.key.startsWith("zuppler_")), "absent block raises nothing");
});

t("wiring: snapshot collects it, /api/health shows it outside the 503 checks, contract lists the keys", () => {
  assert.ok(src("lib/health.ts").includes("const zupplerApi = await collectZupplerApiHealth(admin);"));
  const route = src("app/api/health/route.ts");
  assert.ok(route.includes("body.zuppler_api = zupplerApiHealthBlock("));
  assert.ok(!/checks = \{[^}]*zuppler_api:/.test(route), "not a 503 check");
  const c = src("docs/crm-bridge-contract.md");
  for (const k of ["zuppler_api_auth_failing", "zuppler_poll_stale", "order_missed_by_api:<uuid>", "zuppler_push_silent:<restaurant id>", "zuppler_search_shape_changed", "`zuppler_api`", "zuppler_late_orders", "search_state", "zuppler_late_order_minutes", "held_for_review"]) {
    assert.ok(c.includes(k), `contract mentions ${k}`);
  }
});

console.log(`\n${passed} assertions passed (zuppler health).`);
