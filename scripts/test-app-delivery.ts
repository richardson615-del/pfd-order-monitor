/**
 * Assertions for the tablet app as a delivery destination.
 *
 * Two things are being protected here, and they pull in opposite directions.
 *
 * One: an order that never reached the tablet must be visible. That is the
 * whole reason the destination got a row of its own - a mute tablet used to
 * look exactly like a quiet service.
 *
 * Two: it must not shout. Most restaurants in this database will never use
 * the app, and a check that flagged all of them would bury the printer alerts
 * that already work. The same judgement printer_expected makes, made again.
 */
import assert from "node:assert/strict";
import { DEFAULT_THRESHOLDS, evaluateHealth, isLiveAlert, type HealthSnapshot } from "@/lib/health";
import { STILL_ACTIONABLE_MS } from "@/lib/kiosk";
import { appDeliveryOutcome, combinePushResults, orderDestinations } from "@/lib/canonical";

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

const NOW = new Date("2026-09-10T12:00:00Z");
const NOW_ISO = NOW.toISOString();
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

const alert = (over: Partial<HealthSnapshot["undeliveredAppAlerts"][number]> = {}) => ({
  id: "j1",
  order_number: "1159",
  restaurant_name: "China One",
  queued_at: minsAgo(30),
  send_error: null,
  ...over,
});

console.log("the three configurations actually in use:");

test("printer only", () =>
  assert.deepEqual(
    orderDestinations({ print_method: "printer", app_expected: false, hasActivePrinter: true }),
    ["printer"]
  ));

test("printer and tablet together", () =>
  assert.deepEqual(
    orderDestinations({ print_method: "printer", app_expected: true, hasActivePrinter: true }),
    ["printer", "app"],
    "both is a real configuration, not a choice between them"
  ));

test("tablet only", () => {
  // print_method is NOT NULL default 'printer', so a tablet-only site still
  // reads 'printer' in that column. What makes it tablet-only is having no
  // device - the column is about WHICH paper route, not whether there is one.
  assert.deepEqual(
    orderDestinations({ print_method: "printer", app_expected: true, hasActivePrinter: false }),
    ["app"]
  );
});

test("email (AEM) and tablet together", () =>
  assert.deepEqual(
    orderDestinations({ print_method: "email", app_expected: true, hasActivePrinter: false }),
    ["email", "app"]
  ));

test("the list is enablement, never a ranking", () => {
  // Nothing may read this as "printer, with the tablet as backup". Each entry
  // is an independent channel that succeeds or fails on its own terms, and the
  // presence of one is never grounds for excusing another. The helper that
  // used to collapse this into "does paper cover it" has been deleted for
  // exactly that reason.
  const both = orderDestinations({ print_method: "printer", app_expected: true, hasActivePrinter: true });
  assert.equal(both.length, 2, "two channels, both real");
  assert.ok(both.includes("app") && both.includes("printer"));
});

test("an email restaurant never also queues an Epson job", () => {
  assert.deepEqual(
    orderDestinations({ print_method: "email", app_expected: false, hasActivePrinter: true }),
    ["email"],
    "paper is an either/or; a stale device row must not double the ticket"
  );
});

test("a restaurant with nowhere to send an order returns an empty list", () => {
  assert.deepEqual(
    orderDestinations({ print_method: "printer", app_expected: false, hasActivePrinter: false }),
    [],
    "the normal state mid-onboarding, and worth saying out loud"
  );
});

test("an active printer counts, printer_expected does not", () => {
  // printer_expected has never been written by any code path - only migration
  // 014's one-off backfill - so a CRM-onboarded restaurant has a working
  // printer and that flag still false. Reasoning about paper from it would
  // call a covered restaurant blind.
  assert.deepEqual(
    orderDestinations({ print_method: "printer", app_expected: true, hasActivePrinter: true } as any),
    ["printer", "app"]
  );
});

console.log("\nrecording what happened to a push:");

test("reaching one device is a delivery", () => {
  const o = appDeliveryOutcome({ subscriptions: 2, sent: 1, failed: 1 }, NOW_ISO);
  assert.equal(o.status, "printed");
  assert.equal(o.delivered_count, 1);
  assert.equal(o.sent_at, NOW_ISO, "sent_at is what makes 'never arrived' findable");
  assert.equal(o.send_error, null);
});

test("no subscriptions is named as a setup gap, not a failure to send", () => {
  const o = appDeliveryOutcome({ subscriptions: 0, sent: 0, failed: 0 }, NOW_ISO);
  assert.equal(o.status, "failed");
  assert.equal(o.sent_at, null);
  assert.match(
    o.send_error ?? "",
    /notifications/i,
    "the fix is someone tapping Enable notifications - the message should say so"
  );
});

test("subscriptions that all failed say so, with the count", () => {
  const o = appDeliveryOutcome({ subscriptions: 3, sent: 0, failed: 3 }, NOW_ISO);
  assert.equal(o.status, "failed");
  assert.equal(o.delivered_count, 0);
  assert.match(o.send_error ?? "", /3 push attempt/);
});

test("a send that could not be attempted carries its own reason", () => {
  const o = appDeliveryOutcome(
    { subscriptions: 0, sent: 0, failed: 0, error: "No key set vapidDetails.publicKey" },
    NOW_ISO
  );
  assert.equal(o.status, "failed");
  assert.match(o.send_error ?? "", /vapidDetails/, "the real cause must survive to the row");
});

test("a partial delivery is still a delivery", () => {
  // Four tablets, one flat battery. The order reached the restaurant.
  const o = appDeliveryOutcome({ subscriptions: 4, sent: 3, failed: 1 }, NOW_ISO);
  assert.equal(o.status, "printed");
  assert.equal(o.delivered_count, 3);
});

console.log("\nalerting on a tablet that did not get the order:");

test("a quiet system produces no issues", () =>
  assert.deepEqual(evaluateHealth(quiet, NOW), []));

test("an undelivered alert under the threshold is not flagged", () => {
  const s = {
    ...quiet,
    undeliveredAppAlerts: [alert({ queued_at: minsAgo(DEFAULT_THRESHOLDS.appUndeliveredMinutes - 1) })],
  };
  assert.equal(evaluateHealth(s, NOW).length, 0, "the push is seconds old - do not cry wolf");
});

test("an order that never reached the tablet is critical", () => {
  const issues = evaluateHealth({ ...quiet, undeliveredAppAlerts: [alert()] }, NOW);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].key, "app_alert_failed");
  assert.equal(issues[0].severity, "critical");
  assert.match(issues[0].detail, /no tablet and no PFD Partner phone/i);
  assert.match(issues[0].detail, /nobody at the restaurant has been told/i);
});

test("the printer does not answer for the tablet", () => {
  // This used to drop to a warning when a paper ticket also went out. The
  // tablet and the printer are independent ways for a restaurant to receive an
  // order, not two halves of one: a restaurant set up on the tablet is relying
  // on the tablet, and the tablet failing is the tablet failing. Judging one
  // channel by the other also meant a site running BOTH got a quieter alert
  // than a tablet-only site - backwards, since it has more to go wrong.
  //
  // The snapshot no longer carries any printer state for this check at all,
  // which is the real fix: there is nothing left to soften it with.
  const issues = evaluateHealth({ ...quiet, undeliveredAppAlerts: [alert()] }, NOW);
  assert.equal(issues[0].severity, "critical");
  assert.doesNotMatch(issues[0].detail, /print/i, "the paper channel is not this alert's business");
});

test("it names the oldest one, and counts them all", () => {
  const issues = evaluateHealth(
    {
      ...quiet,
      undeliveredAppAlerts: [
        alert({ id: "j1", queued_at: minsAgo(20) }),
        alert({ id: "j2", queued_at: minsAgo(45), restaurant_name: "Swezey's Pub" }),
      ],
    },
    NOW
  );
  assert.match(issues[0].title, /2 order/);
  assert.match(issues[0].detail, /Swezey's Pub/, "the oldest is the one that has waited longest");
  // EA1: the title names the same oldest order as the detail, so they agree.
  assert.match(issues[0].title, /oldest #\S+ at Swezey's Pub/);
});

console.log("\nEF1c - only live orders are owed an alert:");

test("a completed order's unsent alert no longer raises it", () =>
  assert.deepEqual(evaluateHealth({ ...quiet, undeliveredAppAlerts: [alert({ order_status: "completed" })] }, NOW), []));

test("a cancelled order's unsent alert no longer raises it", () =>
  assert.deepEqual(evaluateHealth({ ...quiet, undeliveredAppAlerts: [alert({ order_status: "cancelled" })] }, NOW), []));

test("an order past the tablet's 6 hour window no longer raises it (Douglas & Company, 22 h)", () =>
  assert.deepEqual(
    evaluateHealth({ ...quiet, undeliveredAppAlerts: [alert({ order_status: "new", received_at: minsAgo(22 * 60), queued_at: minsAgo(22 * 60) })] }, NOW),
    []
  ));

test("a live order still raises it, and the count leaves the dead ones out", () => {
  const issues = evaluateHealth(
    {
      ...quiet,
      undeliveredAppAlerts: [
        alert({ id: "dead1", order_status: "completed", queued_at: minsAgo(300), restaurant_name: "Douglas & Company" }),
        alert({ id: "dead2", order_status: "new", received_at: minsAgo(7 * 60), queued_at: minsAgo(7 * 60), restaurant_name: "Douglas & Company" }),
        alert({ id: "live", order_status: "new", received_at: minsAgo(30), queued_at: minsAgo(30), restaurant_name: "Ichiban" }),
      ],
    },
    NOW
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].key, "app_alert_failed");
  assert.equal(issues[0].severity, "critical");
  assert.match(issues[0].title, /^1 order\(s\) never alerted - oldest #\S+ at Ichiban$/);
});

test("no status or arrival time recorded counts as live (unknown is not done)", () => {
  const issues = evaluateHealth({ ...quiet, undeliveredAppAlerts: [alert({ order_status: null, received_at: null })] }, NOW);
  assert.equal(issues.length, 1);
});

test("isLiveAlert uses the tablet's own window", () => {
  assert.equal(isLiveAlert({ queued_at: minsAgo(10), received_at: minsAgo(STILL_ACTIONABLE_MS / 60000 - 1) }, NOW), true);
  assert.equal(isLiveAlert({ queued_at: minsAgo(10), received_at: minsAgo(STILL_ACTIONABLE_MS / 60000 + 1) }, NOW), false);
});

test("the send_error is carried into the alert", () => {
  const issues = evaluateHealth(
    { ...quiet, undeliveredAppAlerts: [alert({ send_error: "no device has notifications enabled" })] },
    NOW
  );
  assert.match(issues[0].detail, /notifications enabled/);
});

test("a restaurant on the app with no subscriptions is a warning, not a page", () => {
  const issues = evaluateHealth(
    { ...quiet, restaurantsWithoutAppDevice: [{ id: "r1", name: "China One" }] },
    NOW
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].key, "restaurant_no_app_device:r1");
  assert.equal(issues[0].severity, "warning");
  assert.match(issues[0].detail, /Enable notifications/);
  // EA1: it names both alert devices, the tablet and the PFD Partner phone.
  assert.match(issues[0].detail, /no tablet has notifications on and no PFD Partner phone is signed in/);
});

test("alert keys are stable, so a standing problem is not re-announced", () => {
  const s = { ...quiet, undeliveredAppAlerts: [alert()] };
  assert.deepEqual(
    evaluateHealth(s, NOW).map((i) => i.key),
    evaluateHealth(s, new Date(NOW.getTime() + 3600_000)).map((i) => i.key)
  );
});

// 2026-10-28: a new order also rings every phone signed in to the PFD Partner app.
test("an owner's phone alone counts as the order being heard", () => {
  const r = combinePushResults({ subscriptions: 0, sent: 0, failed: 0 }, { phones: 2, sent: 2 });
  assert.deepEqual(r, { subscriptions: 2, sent: 2, failed: 0 });
  assert.equal(appDeliveryOutcome(r, NOW.toISOString()).status, "printed");
});

test("a broken tablet key does not hide a phone that rang, and is kept when nothing did", () => {
  assert.equal(combinePushResults({ subscriptions: 0, sent: 0, failed: 0, error: "bad VAPID" }, { phones: 1, sent: 1 }).error, undefined);
  assert.equal(combinePushResults({ subscriptions: 0, sent: 0, failed: 0, error: "bad VAPID" }, { phones: 0, sent: 0 }).error, "bad VAPID");
});

test("a phone Expo refused counts as a failure, alongside the tablet's", () => {
  assert.deepEqual(combinePushResults({ subscriptions: 1, sent: 1, failed: 0 }, { phones: 2, sent: 1 }), { subscriptions: 3, sent: 2, failed: 1 });
});

console.log(`\n${passed} assertions passed.`);
