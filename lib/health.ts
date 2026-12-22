/**
 * Health checks for the order pipeline.
 *
 * Every failure this system has produced has been silent: an order reaching
 * the dashboard and never printing, a Gmail token dying, a poll window
 * quietly dropping a message, a printer that stopped checking in. The
 * dashboard shows all of it - but only to someone who happens to look.
 *
 * evaluateHealth() is deliberately pure: it takes a snapshot and a clock and
 * returns issues. That means the alerting rules can be tested exhaustively
 * without a database, which matters because an alerting system that is wrong
 * is worse than none - it either cries wolf until people mute it, or stays
 * quiet during the outage it existed to catch.
 */

import { cronIssues, staleCronJobs, type CronRunRow } from "@/lib/cron-liveness";
import { collectZupplerApiHealth, zupplerApiIssues, type ZupplerApiHealth } from "./zuppler-health";
import { zupplerStatusIssues, type ZupplerStatusHealth } from "./zuppler-api/status";
import { collectZupplerStatusHealth } from "./zuppler-api/status-store";
import { collectRestaurantVolumes, volumeIssues, type RestaurantVolume } from "@/lib/volume-baseline";
import { dueLabel, isScheduled } from "@/lib/order-display";
import { STILL_ACTIONABLE_MS } from "@/lib/kiosk";
import { advanceHoldMinutes, advanceReleaseAt } from "@/lib/advance-order";

export type IssueSeverity = "critical" | "warning";

export interface IssueOrder {
  /**
   * The bridge's orders.id (2026-09-25): what POST /api/crm/orders/:id/actions
   * takes, so the CRM's ticket agent can reprint the order a failed job was
   * for without matching on order_number. Additive; null if the join came
   * back without one, or when a person must decide (no-ticket orders).
   */
  id: string | null;
  order_number: string | null;
  received_at: string | null;
  /** Whole minutes since received_at at evaluation time; null when received_at is unknown. */
  age_minutes: number | null;
  customer_name: string | null;
  /** customer_total as stored, in dollars. */
  total: number | null;
  /** print_jobs.queued_by: ingest | test | login_print | reprint:<actor> | null (before migration 038). */
  queued_by: string | null;
}

export interface HealthIssue {
  /** Stable identity for this problem, so repeats are not re-alerted. */
  key: string;
  severity: IssueSeverity;
  title: string;
  detail: string;
  /**
   * Which restaurant and which device this is about, when it is about one
   * (E2). The CRM turns these into trouble tickets on the right account;
   * a fleet-wide issue (webhook, cron) carries neither.
   */
  restaurant_id?: string | null;
  device_id?: string | null;
  /**
   * For a ticket that did not print (E2): enough for a tech to tell a
   * live dinner order from a dead one at a glance, without opening the
   * bridge. null fields are "not known", never invented.
   */
  order?: IssueOrder | null;
}

export interface HealthSnapshot {
  devices: {
    id: string;
    name: string;
    restaurant_id: string | null;
    restaurant_name: string | null;
    is_active: boolean;
    last_seen_at: string | null;
    /** 066: what an order box last said about its printer; absent for other devices. */
    printer_status?: string | null;
    printer_status_at?: string | null;
  }[];
  inboxes: {
    id: string;
    email_address: string;
    restaurant_id: string | null;
    restaurant_name: string | null;
    is_active: boolean;
    has_token: boolean;
    last_poll_at: string | null;
  }[];
  /** Restaurants that can receive orders but have no active printer. */
  restaurantsWithoutDevice: { id: string; name: string }[];
  /** Print jobs queued, claimed or held (waiting for a person) but not finished. */
  pendingJobs: {
    id: string;
    order_number: string | null;
    restaurant_id?: string | null;
    restaurant_name: string | null;
    queued_at: string;
    status: string;
    attempts: number;
    /** The printer's last word on it, in plain English (lib/print-policy.ts); null when it has said nothing. */
    error?: string | null;
    order?: Omit<IssueOrder, "age_minutes"> | null;
  }[];
  /** Jobs parked as failed after exhausting retries, or held past the hour. */
  failedJobs: {
    id: string;
    order_number: string | null;
    restaurant_id?: string | null;
    restaurant_name: string | null;
    error: string | null;
    attempts?: number;
    order?: Omit<IssueOrder, "age_minutes"> | null;
  }[];
  /**
   * The inbound order webhook. Nothing watched this until 2026-08-27, when
   * two receipts arrived, were rejected, and produced no orders - and no
   * check anywhere could tell that from a quiet morning.
   */
  /** Email-delivery tickets that were never actually sent. */
  unsentEmailJobs: {
    id: string;
    order_number: string | null;
    restaurant_id?: string | null;
    restaurant_name: string | null;
    queued_at: string;
    send_error: string | null;
    order_status?: string | null;
    order?: Omit<IssueOrder, "age_minutes"> | null;
  }[];
  /**
   * Live orders at a restaurant with an active printer that have no ticket at
   * all: no print job, not even a failed one. Already decided by
   * missingTicketOrders(). Optional: absent raises nothing.
   */
  ordersWithoutTicket?: MissingTicketOrder[];
  /** App alerts owed to a tablet that never reached one. */
  undeliveredAppAlerts: {
    id: string;
    order_number: string | null;
    restaurant_name: string | null;
    queued_at: string;
    send_error: string | null;
    /** EF1c: the order's status; a completed or cancelled order is not owed an alert any more. */
    order_status?: string | null;
    /** EF1c: when the order arrived; past STILL_ACTIONABLE_MS nobody can act on it. */
    received_at?: string | null;
  }[];
  /**
   * Restaurants onboarded onto the app with nowhere to send an alert - the
   * app-path equivalent of a registered printer that has never checked in.
   */
  restaurantsWithoutAppDevice: { id: string; name: string }[];
  /**
   * Restaurants where orders are arriving but no dashboard has said it is
   * open. A push subscription survives being signed out, so this is the only
   * thing that tells a screen somebody is watching from a dead one.
   */
  /**
   * Orders on tablet restaurants that nobody has accepted yet (E2 follow-up,
   * Nick 2026-09-15: "10 minutes before it sends a notification if the
   * restaurant didn't accept the order"). Customer orders only - a test
   * order has no customer waiting - and only within the chime window, past
   * which the order is dead however it got there.
   */
  unacceptedOrders: {
    id: string;
    order_number: string | null;
    restaurant_id: string;
    restaurant_name: string | null;
    received_at: string;
    /** SC1: an order due more than two hours out is scheduled - acknowledged ahead, not a customer waiting now. */
    due_time?: string | null;
    /** 066: the restaurant acknowledges on an order box (GOT IT), not a tablet. */
    on_box?: boolean;
  }[];
  tabletsNotWatching: {
    id: string;
    name: string;
    /** Null when a dashboard has never checked in at all. */
    lastSeenAt: string | null;
    /** When the most recent order arrived. Only a live restaurant qualifies. */
    lastOrderAt: string;
    /** EA1: PFD Partner phones signed in with alerts on (app_push_tokens). Every new order rings them. */
    phones?: number;
    /** EA1: newest order in the window acknowledged in PFD Partner or on an order box - someone IS watching. */
    acceptedElsewhereAt?: string | null;
  }[];
  /** Orders whose captured money fields do not sum to the charged total. */
  unreconciledOrders: {
    id: string;
    order_number: string | null;
    restaurant_name: string | null;
    variance: number;
  }[];
  webhook: {
    /** Newest receipt of any kind, accepted or rejected. */
    lastReceiptAt: string | null;
    /** Newest receipt that actually became an order. */
    lastAcceptedAt: string | null;
    /** Receipts inside the recent window, and how many were turned away. */
    recentTotal: number;
    recentRejected: number;
    /** How wide that window is, so a finding can state it accurately. */
    recentWindowHours: number;
    /**
     * Who is being turned away, worst first. `webhook_receipts.detail`
     * already records the reason ("zuppler_restaurant_id 32770"), and
     * carrying it here is the difference between an alert somebody can act
     * on and one that just sends them to the SQL editor.
     */
    recentRejectedSources: { label: string; count: number }[];
    /**
     * (2026-11-02) Of the refusals, how many named an order that is in the
     * system anyway - another delivery of the same order was accepted, or it
     * came in by email. Zuppler has been sending some orders twice, once with
     * our token and once with none, so a refusal is not by itself a lost
     * order. Absent: unknown, and every refusal is treated as lost.
     */
    recentRejectedArrived?: number;
    /**
     * Refusals that named an order which is NOT in the system: the ones that
     * may really be lost. Short order ids (first 8 of the uuid), oldest first.
     * Refusals that named no order at all (scanners, probes) are in neither.
     */
    recentRejectedMissing?: string[];
    /** Refusals whose body named no order at all (scanners, probes). */
    recentRejectedUnnamed?: number;
  };
  /** Last run per scheduled job (migration 031). */
  cronRuns: CronRunRow[];
  /** Per-restaurant order counts, recent window against its own baseline. */
  restaurantVolumes: RestaurantVolume[];
  /** ZA4: the Zuppler API poller's own state. Optional: absent / null raises nothing. */
  zupplerApi?: ZupplerApiHealth | null;
  /** ZX1: order status back to Zuppler. Optional: absent / null / mode off raises nothing. */
  zupplerStatus?: ZupplerStatusHealth | null;
}

export interface HealthThresholds {
  /** A device polls every few seconds; this much silence means it is down. */
  deviceSilentMinutes: number;
  /** Gmail is polled every minute; this much silence means polling stopped. */
  inboxSilentMinutes: number;
  /** A ticket should print within seconds. This long means it never will. */
  jobPendingMinutes: number;
  /** A ticket for an order this old is no longer something anyone can act on: the food is long gone. */
  jobStaleHours: number;
  /** No accepted webhook order for this long means the pipe may be dead. */
  webhookSilentHours: number;
  /** Fewer refusals than this in the window is noise, not a misconfiguration. */
  webhookRejectedMinCount: number;
  /** This share of arrivals refused, while others succeed, is a fault. */
  webhookRejectedShare: number;
  /** An email ticket unsent this long has not been delayed, it has failed. */
  emailUnsentMinutes: number;
  /** An app alert undelivered this long never went. Same reasoning as email. */
  appUndeliveredMinutes: number;
  /** An order nobody at the restaurant has accepted after this long is one somebody in the office needs to chase. */
  orderUnacceptedMinutes: number;
  /** No dashboard heartbeat for this long, while orders are arriving. */
  tabletSilentMinutes: number;
  /** Only count a restaurant as live if an order arrived this recently. */
  tabletOrderWindowMinutes: number;
}

export const DEFAULT_THRESHOLDS: HealthThresholds = {
  // Generous relative to the real cadence (seconds), because a brief network
  // blip is not an outage and an alert that fires on those gets muted.
  deviceSilentMinutes: 15,
  inboxSilentMinutes: 15,
  jobPendingMinutes: 10,
  // A day. On 2026-11-09 the CRM's Devices page showed 27 "critical" alerts and
  // 20 of them were old news: test prints from weeks back, tickets pulled when
  // an order was cancelled, a printer retired on purpose. The two that mattered
  // that morning were buried under them.
  jobStaleHours: 24,
  // Long on purpose. Restaurants close, and a quiet night is not an outage -
  // an alert that fires every morning at 4am is one nobody reads.
  webhookSilentHours: 24,
  // Small numbers are ordinary: a late cancellation for an order we never
  // saw, a probe, a listing retired mid-week. A sustained share is not.
  webhookRejectedMinCount: 5,
  // A quarter of arrivals refused WHILE THE REST SUCCEED is a configuration
  // gap rather than an outage - precisely what webhook_all_rejected cannot
  // see, because it only fires when NOTHING is accepted.
  webhookRejectedShare: 0.25,
  // The send is synchronous with ingest, so anything still unsent after this
  // is not slow - it never went.
  emailUnsentMinutes: 5,
  // Same: the push goes out during ingest. Nothing about it is queued for
  // later, so an alert with no sent_at after this did not arrive late.
  appUndeliveredMinutes: 5,
  // Three minutes (Nick, 2026-09-15, revised from ten the same day): "if
  // they don't accept an order within 3 minutes an alert needs to be sent to
  // our dispatchers that are live so they can contact the restaurant
  // immediately". Earlier than the card going red (ten) on purpose - the
  // dispatcher's call is what stops it going red.
  orderUnacceptedMinutes: 3,
  // Seven missed beats. Generous on purpose: a browser throttles timers on a
  // backgrounded tab, and an alert that fires on ordinary throttling is one
  // people stop reading.
  tabletSilentMinutes: 15,
  // The part that stops this firing every night. A closed restaurant has its
  // tablet off and that is not a fault - so staleness only counts while
  // orders are actually arriving.
  tabletOrderWindowMinutes: 30,
};

const minutesSince = (iso: string | null, now: Date): number | null => {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.floor((now.getTime() - t) / 60000);
};

const ago = (mins: number | null): string =>
  mins === null ? "never"
  : mins < 60 ? `${mins} min ago`
  : mins < 1440 ? `${Math.floor(mins / 60)}h ago`
  : `${Math.floor(mins / 1440)}d ago`;

/** Pure: snapshot + clock -> the problems worth waking someone for. */
export function evaluateHealth(
  snap: HealthSnapshot,
  now: Date,
  thresholds: HealthThresholds = DEFAULT_THRESHOLDS
): HealthIssue[] {
  const issues: HealthIssue[] = [];
  const where = (name: string | null) => name ?? "unknown restaurant";

  // --- did the scheduled jobs run at all? ---
  // First, because it is the question every check below assumes the answer
  // to: a job that stopped produces no orders, no receipts and no errors,
  // and every other check reads that as a quiet night.
  issues.push(...cronIssues(staleCronJobs(snap.cronRuns, now)));

  // --- revenue that should be here and is not ---
  // Last, because it is the only check that reports a business problem
  // rather than a broken component - and the only one that can be true while
  // every piece of the system is working perfectly.
  issues.push(...volumeIssues(snap.restaurantVolumes));

  // --- ZA4: the Zuppler API path watching itself ---
  issues.push(...zupplerApiIssues(snap.zupplerApi, now));
  // --- ZX1: order status back to Zuppler ---
  issues.push(...zupplerStatusIssues(snap.zupplerStatus, now));

  // --- printers that stopped checking in ---
  for (const d of snap.devices) {
    if (!d.is_active) continue;
    const mins = minutesSince(d.last_seen_at, now);
    if (mins === null) {
      issues.push({
        key: `device_never_seen:${d.id}`,
        restaurant_id: d.restaurant_id,
        device_id: d.id,
        severity: "warning",
        title: `Printer never checked in: ${d.name}`,
        detail: `${where(d.restaurant_name)} - registered but has never contacted the server. Finish the printer's Direct Print setup, or deactivate the device.`,
      });
    } else if (mins >= thresholds.deviceSilentMinutes) {
      issues.push({
        key: `device_silent:${d.id}`,
        restaurant_id: d.restaurant_id,
        device_id: d.id,
        severity: "critical",
        title: `Printer offline: ${d.name}`,
        detail: `${where(d.restaurant_name)} - last checked in ${ago(mins)}. Orders will not print. Check power, network and paper.`,
      });
    } else if (d.printer_status && d.printer_status !== "ok") {
      // 066: the order box (and Eatabit 2.10+) reads its printer's paper sensor and says so before
      // a ticket fails. Low paper warns; out of paper / cover open is a
      // printer that will not print the next order.
      const low = d.printer_status === "paper_low";
      const words: Record<string, string> = { paper_low: "paper is running low", paper_out: "out of paper", cover_open: "cover is open", offline: "not answering" };
      issues.push({
        key: `printer_paper:${d.id}`,
        restaurant_id: d.restaurant_id,
        device_id: d.id,
        severity: low ? "warning" : "critical",
        title: `Printer ${words[d.printer_status] ?? d.printer_status}: ${d.name}`,
        detail: `${where(d.restaurant_name)} - ${low ? "the roll is near its end. Ask the kitchen to have a new roll ready." : "the next order will not print until someone fixes it. Call the kitchen."}`,
      });
    }
  }

  // --- email tickets that never sent ---
  // CRITICAL, and the only check here that pages. For an AEM restaurant the
  // email IS the ticket: no queued job waits on a printer that might come
  // back, and nobody at the restaurant sees anything at all. It is the exact
  // equivalent of a printer being offline mid-service.
  //
  // One finding per order. They used to share one key, so a single old unsent
  // email kept that alert open and every later failure joined it unannounced.
  // Judged like a paper ticket: a finished or cancelled order, or one queued
  // more than jobStaleHours ago, is history. That is also what keeps rows from
  // before this change from all being announced at once.
  for (const j of snap.unsentEmailJobs) {
    if (j.order_status === "completed" || j.order_status === "cancelled") continue;
    const mins = minutesSince(j.queued_at, now);
    if (mins === null || mins < thresholds.emailUnsentMinutes || mins > thresholds.jobStaleHours * 60) continue;
    issues.push({
      key: `email_send_failed:${j.order?.id ?? j.id}`,
      restaurant_id: j.restaurant_id ?? null,
      severity: "critical",
      title: `Ticket not emailed to the restaurant: order ${j.order_number ?? "?"} at ${where(j.restaurant_name)}`,
      detail:
        `Order ${j.order_number ?? j.id} for ${where(j.restaurant_name)} was queued ${ago(mins)} and never sent. ` +
        `This restaurant prints by email - nobody there has seen this order.` +
        (j.send_error ? ` Last error: ${j.send_error}` : ""),
      order: issueOrder(j.order, now),
    });
  }

  // --- app alerts that never reached a tablet ---
  //
  // Always critical, and never softened by what the printer did.
  //
  // This used to drop to a warning when a paper ticket also went out, on the
  // reasoning that the kitchen had the order anyway. That was wrong: the
  // tablet and the printer are two independent ways for a restaurant to
  // receive an order, not two halves of one. A restaurant that is set up on
  // the tablet is relying on the tablet, and the tablet failing is the tablet
  // failing whatever else happened to work. Judging one channel by another
  // also meant a site that had BOTH got a quieter alert than a site with only
  // the tablet - exactly backwards, since the first one has more to go wrong.
  //
  // The paper channel raises its own alerts, on its own terms, and they are
  // just as loud.
  const undelivered = snap.undeliveredAppAlerts.filter((a) => {
    const mins = minutesSince(a.queued_at, now);
    return mins !== null && mins >= thresholds.appUndeliveredMinutes && isLiveAlert(a, now);
  });
  if (undelivered.length) {
    const oldest = undelivered.reduce((a, b) =>
      new Date(a.queued_at) <= new Date(b.queued_at) ? a : b
    );
    const reason = undelivered.find((a) => a.send_error)?.send_error;
    issues.push({
      key: "app_alert_failed",
      severity: "critical",
      // EA1: the title names the oldest order, so title and detail agree when
      // several are counted. "Reached" already includes PFD Partner phones
      // (canonical combinePushResults), so this fires only when no tablet AND
      // no phone heard it.
      title: `${undelivered.length} order(s) never alerted - oldest #${oldest.order_number ?? oldest.id.slice(0, 8)} at ${oldest.restaurant_name ?? "unknown restaurant"}`,
      detail:
        `Order ${oldest.order_number ?? oldest.id} for ${where(oldest.restaurant_name)} was queued ${ago(minutesSince(oldest.queued_at, now))} and no device was reached - no tablet and no PFD Partner phone. ` +
        `Nobody at the restaurant has been told this order exists.` +
        (reason ? ` Last reason: ${reason}` : ""),
    });
  }

  // --- a tablet nobody is watching ---
  //
  // The failure every other check was blind to. A push subscription belongs
  // to the browser's service worker, not to the session, so it outlives being
  // signed out: the tablet sits on a login screen, push keeps reporting
  // delivered, and everything reads green.
  //
  // Gated on orders actually arriving, which is what keeps it quiet. A closed
  // restaurant has its tablet off and that is not a fault - without the gate
  // this would fire at four in the morning, every morning, which is how a
  // channel gets muted before the night it matters.
  // --- orders sitting unopened on a tablet ---
  // One finding per order, keyed on the order, so it clears the moment
  // somebody opens the ticket (which stamps accepted_at - there is no
  // Accept step since 2026-09-16, opening is the acknowledgement) and never
  // re-fires for the same order. Critical: this is a customer waiting, and
  // the only fix is a phone call to the kitchen right now.
  for (const o of snap.unacceptedOrders) {
    const mins = minutesSince(o.received_at, now);
    if (mins === null || mins < thresholds.orderUnacceptedMinutes) continue;
    // SC1: a catering order sent a day ahead is not a customer waiting - it
    // still wants acknowledging, so it is a warning that says when it is for.
    if (isScheduled({ status: "new", due_time: o.due_time ?? null }, now.getTime())) {
      issues.push({
        key: `order_unaccepted:${o.id}`,
        restaurant_id: o.restaurant_id,
        severity: "warning",
        title: `Scheduled order not acknowledged: #${o.order_number ?? o.id.slice(0, 8)} at ${o.restaurant_name ?? "unknown restaurant"}`,
        // Central (the default zone): the restaurant's own zone setting must never reach alerting (scripts/test-clock.ts).
        detail: `Catering order for ${dueLabel(o.due_time, now.getTime(), null)} not acknowledged on the tablet at ${where(o.restaurant_name)} (arrived ${ago(mins)}).`,
      });
      continue;
    }
    issues.push({
      key: `order_unaccepted:${o.id}`,
      restaurant_id: o.restaurant_id,
      severity: "critical",
      title: `Order not opened: #${o.order_number ?? o.id.slice(0, 8)} at ${o.restaurant_name ?? "unknown restaurant"}`,
      detail: o.on_box
        ? `Arrived ${ago(mins)} and nobody at ${where(o.restaurant_name)} has acknowledged it on the printer (GOT IT on the order box, PRINT on an Eatabit). Call the kitchen - the customer is waiting.`
        : `Arrived ${ago(mins)} and nobody at ${where(o.restaurant_name)} has opened it on the tablet. Call the kitchen - the customer is waiting.`,
    });
  }

  for (const t of snap.tabletsNotWatching) {
    const silent = minutesSince(t.lastSeenAt, now);
    if (silent !== null && silent < thresholds.tabletSilentMinutes) continue;
    // EA1: an order acknowledged in PFD Partner or on an order box inside the
    // window is someone watching - the tablet is just not where they look.
    if (t.acceptedElsewhereAt) continue;
    // EA1: the phone app has no heartbeat, so a closed tablet is not "nobody
    // watching" while a PFD Partner phone is signed in - every order rings it.
    // Still worth knowing, so a warning that names the phone.
    if ((t.phones ?? 0) > 0) {
      issues.push({
        key: `tablet_not_watching:${t.id}`,
        restaurant_id: t.id,
        severity: "warning",
        title: `Tablet closed - PFD Partner phone still ringing (${t.phones}): ${t.name}`,
        detail:
          `Orders are arriving - the most recent ${ago(minutesSince(t.lastOrderAt, now))} - and no signed-in dashboard has been open ` +
          (t.lastSeenAt ? `for ${ago(silent)}.` : "at any point.") +
          ` ${t.phones} PFD Partner phone(s) are signed in with alerts on, so new orders still ring there.`,
      });
      continue;
    }
    issues.push({
      key: `tablet_not_watching:${t.id}`,
      restaurant_id: t.id,
      severity: "critical",
      title: `Nobody watching the tablet: ${t.name}`,
      detail:
        `Orders are arriving - the most recent ${ago(minutesSince(t.lastOrderAt, now))} - but no signed-in dashboard has been open ` +
        (t.lastSeenAt ? `for ${ago(silent)}.` : "at any point.") +
        ` The tablet is probably signed out or closed: push still reports delivered, so nothing else will catch this.`,
    });
  }

  // --- restaurants on the app with nothing to alert ---
  for (const r of snap.restaurantsWithoutAppDevice) {
    issues.push({
      key: `restaurant_no_app_device:${r.id}`,
      restaurant_id: r.id,
      severity: "warning",
      title: `No tablet notifications: ${r.name}`,
      detail: `${r.name} is set up to take orders on the app, but no tablet has notifications on and no PFD Partner phone is signed in - so nothing will alert when an order arrives. Open the dashboard on their tablet and tap "Enable notifications", or sign in to PFD Partner on the owner's phone.`,
    });
  }

  // --- money that does not add up ---
  // A warning, never a page: nothing is broken for the kitchen, and the
  // customer was charged what Zuppler says. What it means is that a money
  // field is arriving that we are not capturing - which stays invisible
  // until someone disputes a statement months later.
  if (snap.unreconciledOrders.length) {
    const worst = snap.unreconciledOrders
      .slice()
      .sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance))[0];
    issues.push({
      key: "orders_unreconciled",
      severity: "warning",
      title: `${snap.unreconciledOrders.length} order(s) with unexplained money`,
      detail:
        `Components do not sum to the charged total - largest gap $${Math.abs(worst.variance).toFixed(2)} on order ${worst.order_number ?? worst.id} (${worst.restaurant_name ?? "unknown"}). ` +
        `Zuppler is likely sending a money field we do not capture. Accounting figures built on the component columns will be wrong by this amount.`,
    });
  }

  // --- the inbound webhook ---
  // Only meaningful once the webhook has ever worked: before go-live,
  // silence is the expected state, not a fault worth reporting nightly.
  const w = snap.webhook;
  // The reasons the receipt writer recorded, worst first. Both refusal
  // findings name them: a finding that says "check webhook_receipts for
  // the reason" while holding the reason is a finding that sends somebody
  // to the SQL editor for an answer it already had.
  const worstSources = w.recentRejectedSources
    .slice(0, 5)
    .map((x) => `${x.label} (${x.count})`)
    .join(", ");
  if (w.lastReceiptAt) {
    if (w.recentTotal > 0 && w.recentRejected === w.recentTotal) {
      // The expensive case. Something IS sending and we are refusing all of
      // it, which from the outside is indistinguishable from nobody sending -
      // and every one of those refusals is an order nobody will cook.
      issues.push({
        key: "webhook_all_rejected",
        severity: "critical",
        title: `Order webhook rejecting everything (${w.recentRejected} received, 0 accepted)`,
        detail:
          `Zuppler is delivering and every receipt in the last ${w.recentWindowHours}h was turned away. ` +
          (worstSources ? `Reason: ${worstSources}. ` : "No reason was recorded. ") +
          "Each one is a live order that will not print. A token mismatch means every listing; an unmapped id is one Zuppler listing with no restaurant_zuppler_ids row.",
      });
    } else if (w.lastAcceptedAt === null) {
      issues.push({
        key: "webhook_never_accepted",
        severity: "critical",
        title: "Order webhook has never accepted a delivery",
        detail:
          "Receipts have arrived but none has ever become an order. Check webhook_receipts for the rejection reason.",
      });
    } else {
      // Arriving, largely working, and quietly refusing a slice of it.
      //
      // This is the gap webhook_all_rejected leaves. That check fires only
      // when the rejected count EQUALS the total, so a handful of
      // misconfigured restaurants inside an otherwise healthy stream reads as
      // perfect health: the all-rejected branch is false, an order was
      // accepted recently so the never-accepted branch is false, and the
      // silent check below passes too. Every branch satisfied, nothing said.
      // That blind spot swallowed 1,996 orders between 2026-08-28 and
      // 2026-09-15 - 72% of every receipt refused - while the 28% that
      // succeeded kept all three quiet.
      //
      // Deliberately ONE finding rather than one per source: on first run a
      // per-source key would fire once per offending restaurant, and a
      // hundred alerts at once is a muted channel, which is the same failure
      // in a different costume. The offenders are named in the detail
      // instead. The accepted trade-off is that a new offender appearing
      // while this is already open joins the existing alert rather than
      // raising its own.
      const share = w.recentTotal > 0 ? w.recentRejected / w.recentTotal : 0;
      const known = w.recentRejectedArrived !== undefined && w.recentRejectedMissing !== undefined;
      const missing = w.recentRejectedMissing ?? [];
      const arrived = w.recentRejectedArrived ?? 0;
      if (known && missing.length > 0) {
        // A refused delivery whose order is nowhere in the system. Even one is
        // an order nobody will cook, so no count threshold applies here.
        const shown = missing.slice(0, 10).join(", ") + (missing.length > 10 ? ` and ${missing.length - 10} more` : "");
        issues.push({
          key: "webhook_partial_rejected",
          severity: "critical",
          title: `Order webhook refused ${missing.length} order(s) that never arrived`,
          detail:
            `${missing.length} refused deliveries in the last ${w.recentWindowHours}h name an order that is not in the system: ${shown}. ` +
            (arrived > 0 ? `${arrived} other refusals were orders that arrived anyway. ` : "") +
            (worstSources ? `Worst: ${worstSources}. ` : "") +
            `Each missing one is a live order that will not print and will not be paid.`,
        });
      } else if (known && arrived >= thresholds.webhookRejectedMinCount && share >= thresholds.webhookRejectedShare) {
        // Every refusal was a second copy of an order that got in anyway.
        // Worth knowing (Zuppler is sending without our token), not worth a
        // critical: nothing was lost.
        issues.push({
          key: "webhook_refused_duplicates",
          severity: "warning",
          title: `Order webhook refusing duplicate deliveries (${w.recentRejected} of ${w.recentTotal})`,
          detail:
            `${w.recentRejected} receipts were turned away in the last ${w.recentWindowHours}h. ${arrived} named an order that arrived anyway` +
            ((w.recentRejectedUnnamed ?? 0) > 0 ? ` and ${w.recentRejectedUnnamed} named no order at all` : "") +
            `, so no order was lost. ` +
            (worstSources ? `Reason: ${worstSources}. ` : "") +
            `Zuppler is sending these orders a second time without our token. ZUPPLER_ACCEPT_UNSIGNED=1 takes them, or Zuppler can remove the extra webhook.`,
        });
      } else if (
        // Known: only refusals that named no order are left to judge here.
        (known ? (w.recentRejectedUnnamed ?? 0) : w.recentRejected) >= thresholds.webhookRejectedMinCount &&
        share >= thresholds.webhookRejectedShare
      ) {
        issues.push({
          key: "webhook_partial_rejected",
          severity: "critical",
          title: `Order webhook refusing ${Math.round(share * 100)}% of deliveries (${w.recentRejected} of ${w.recentTotal})`,
          detail:
            `${w.recentRejected} receipts turned away in the last ${w.recentWindowHours}h while ` +
            `${w.recentTotal - w.recentRejected} were accepted, so from the outside nothing looks wrong. ` +
            (worstSources ? `Worst: ${worstSources}. ` : "") +
            `Each refusal is a live order that will not print and will not be paid. ` +
            `An unmapped id is usually a Zuppler listing with no restaurant_zuppler_ids row.`,
        });
      }

      const mins = minutesSince(w.lastAcceptedAt, now);
      if (mins !== null && mins >= thresholds.webhookSilentHours * 60) {
        issues.push({
          key: "webhook_silent",
          severity: "warning",
          title: "No orders via the Zuppler webhook",
          detail: `Last accepted webhook order ${ago(mins)}. If restaurants are taking orders, the channel may have stopped delivering.`,
        });
      }
    }
  }

  // --- inboxes that stopped being polled ---
  for (const i of snap.inboxes) {
    if (!i.is_active) continue;
    if (!i.has_token) {
      issues.push({
        key: `inbox_disconnected:${i.id}`,
        restaurant_id: i.restaurant_id,
        severity: "critical",
        title: `Inbox not connected: ${i.email_address}`,
        detail: `${where(i.restaurant_name)} - active but has no Gmail access, so nothing is being read. Reconnect it in the admin panel.`,
      });
      continue;
    }
    const mins = minutesSince(i.last_poll_at, now);
    if (mins === null || mins >= thresholds.inboxSilentMinutes) {
      issues.push({
        key: `inbox_stalled:${i.id}`,
        restaurant_id: i.restaurant_id,
        severity: "critical",
        title: `Inbox not polling: ${i.email_address}`,
        detail: `${where(i.restaurant_name)} - last successful poll ${ago(mins)}. Orders arriving by email are not being picked up. Usually expired Gmail access.`,
      });
    }
  }

  // --- restaurants that can take orders but cannot print them ---
  for (const r of snap.restaurantsWithoutDevice) {
    issues.push({
      key: `restaurant_no_device:${r.id}`,
      restaurant_id: r.id,
      severity: "warning",
      title: `No printer: ${r.name}`,
      detail: `Orders for ${r.name} will be recorded but never printed - no active print device is registered.`,
    });
  }

  // --- tickets that should have printed by now ---
  for (const j of snap.pendingJobs) {
    if (!printJobActionable(j, now, thresholds.jobStaleHours)) continue;
    const mins = minutesSince(j.queued_at, now);
    if (mins !== null && mins >= thresholds.jobPendingMinutes) {
      // A held job names what the printer is waiting for ("Printer is out
      // of paper") - that is the whole ticket, and the title says so
      // rather than "not printed" with the reason buried.
      const held = j.status === "held" && j.error;
      issues.push({
        key: `job_stuck:${j.id}`,
        restaurant_id: j.restaurant_id ?? null,
        severity: "critical",
        title: held ? `${j.error}: order ${j.order_number ?? "?"}` : `Ticket not printed: order ${j.order_number ?? "?"}`,
        detail: held
          ? `${where(j.restaurant_name)} - queued ${ago(mins)}; the printer has been holding it since it reported "${j.error}". It prints by itself once that is fixed.`
          : `${where(j.restaurant_name)} - queued ${ago(mins)} and still ${j.status} after ${j.attempts} attempt(s)${j.error ? ` (last result: ${j.error})` : ""}.`,
        order: issueOrder(j.order, now),
      });
    }
  }

  // --- orders with no ticket at all ---
  // Under job_failed's prefix on purpose: to everyone downstream (the CRM's
  // tech ticket, the tablet's own alert list) this is "the order did not
  // print", and a new prefix would reach neither. The order's id is left out
  // on purpose: the CRM reprints a job_failed order by itself when it has the
  // id, and here a person decides, so this can never lead to a second ticket.
  for (const o of snap.ordersWithoutTicket ?? []) {
    issues.push({
      key: `job_failed:no-ticket-${o.id}`,
      restaurant_id: o.restaurant_id,
      severity: "critical",
      title: `Ticket never sent to the printer: order ${o.order_number ?? "?"}`,
      detail: `${where(o.restaurant_name)} - due at the printer ${ago(minutesSince(o.kitchen_at, now))}, but no print job exists. It will not print by itself: reprint the order and call the kitchen.`,
      order: issueOrder(o.order && { ...o.order, id: null }, now),
    });
  }

  // --- tickets that gave up ---
  for (const j of snap.failedJobs) {
    if (!printJobActionable(j, now, thresholds.jobStaleHours)) continue;
    // The stored error is already plain English (lib/print-policy.ts), so
    // it leads the title: "Printer is out of paper: order 1196" is a
    // ticket a tech can act on; 'ePOS code="EPTR_REC_EMPTY"' was not.
    const reason = (j.error ?? "").replace(/\s*\([A-Za-z_]+\)\s*$/, "").trim();
    const attempts = j.attempts ?? 3;
    issues.push({
      key: `job_failed:${j.id}`,
      restaurant_id: j.restaurant_id ?? null,
      severity: "critical",
      title: reason ? `${reason}: order ${j.order_number ?? "?"}` : `Ticket failed to print: order ${j.order_number ?? "?"}`,
      detail: `${where(j.restaurant_name)} - gave up${attempts ? ` after ${attempts} attempt(s)` : ""}${j.error ? `: ${j.error}` : ""}.`,
      order: issueOrder(j.order, now),
    });
  }

  return issues;
}

/**
 * Is this unprinted ticket still something a person should chase (2026-11-09)?
 * Not when it was a test print, not when the ticket was pulled on purpose (the
 * order was cancelled, or its bench printer was retired and the order printed
 * on the restaurant's own device), and not when the order is more than
 * jobStaleHours old. A job with no known time stays, so nothing is hidden by
 * a missing join.
 */
export function printJobActionable(
  j: { order_number: string | null; error?: string | null; queued_at?: string | null; order?: Omit<IssueOrder, "age_minutes"> | null },
  now: Date,
  staleHours: number
): boolean {
  if (j.order?.queued_by === "test" || /^TEST-/i.test(j.order_number ?? "")) return false;
  if (/^(order cancelled|bench printer retired)/i.test((j.error ?? "").trim())) return false;
  const mins = minutesSince(j.order?.received_at ?? j.queued_at ?? null, now);
  return mins === null || mins <= staleHours * 60;
}

/** Long enough for an ingest that is still working (footer, a retry) to have queued its job. */
const MISSING_TICKET_GRACE_MS = 2 * 60_000;
/** Past this long after it should have printed, a reprint is no use to the kitchen. */
const MISSING_TICKET_WINDOW_MS = 2 * 60 * 60_000;

export interface MissingTicketOrder {
  id: string;
  order_number: string | null;
  restaurant_id: string;
  restaurant_name: string | null;
  /** When the ticket should have been queued: arrival, or an advance order's release. */
  kitchen_at: string;
  order?: Omit<IssueOrder, "age_minutes"> | null;
}

/**
 * Pure: which of these orders should have a print job by now and have none.
 * It only reads and reports; nothing is queued from here.
 *
 * Quiet for: a test, cancelled, completed or printed order; an email
 * restaurant; a restaurant with no active printer; an order the printer was
 * registered after; and an advance order still held for its release.
 */
export function missingTicketOrders(
  orders: readonly any[],
  restaurants: readonly { id: string; name: string; print_method?: string | null }[],
  devices: readonly { restaurant_id: string | null; is_active: boolean; created_at?: string | null }[],
  nowMs: number,
  holdMinutes: number
): MissingTicketOrder[] {
  const at = (iso: unknown) => {
    const t = iso ? Date.parse(String(iso)) : NaN;
    return Number.isFinite(t) ? t : 0;
  };
  const byId = new Map(restaurants.map((r) => [r.id, r]));
  /** Restaurant -> when its longest-standing active printer was registered. */
  const printerSince = new Map<string, number>();
  for (const d of devices) {
    if (!d.is_active || !d.restaurant_id) continue;
    printerSince.set(d.restaurant_id, Math.min(printerSince.get(d.restaurant_id) ?? Infinity, at(d.created_at)));
  }

  const out: MissingTicketOrder[] = [];
  for (const o of orders) {
    if (o.source === "test" || /^TEST-/i.test(o.order_number ?? "")) continue;
    if (o.status === "cancelled" || o.status === "completed" || o.cancelled_at || o.completed_at || o.printed_at) continue;
    const r = byId.get(o.restaurant_id);
    const since = printerSince.get(o.restaurant_id);
    if (!r || r.print_method === "email" || since === undefined) continue;
    // The rule ordersAlreadySent() uses: a tablet push row is not a ticket.
    if ((o.print_jobs ?? []).some((j: any) => j.device_id != null || j.delivery === "email")) continue;

    // created_at too: a recovered or ezCater order is written well after it was placed.
    let kitchenAt = Math.max(at(o.received_at), at(o.created_at));
    const heldUntil = at(o.kitchen_hold_until);
    // ezCater orders are never held; they are written when it is time.
    const releaseAt = o.source === "ezcater" ? 0 : at(advanceReleaseAt(o, holdMinutes));
    if (heldUntil) {
      if (heldUntil > nowMs || releaseAt > nowMs) continue;
      kitchenAt = Math.max(kitchenAt, heldUntil, releaseAt);
    } else {
      // Not held: released on time, or (release still ahead) sent early by
      // dispatch, whose press is the order's last write.
      kitchenAt = Math.max(kitchenAt, releaseAt > nowMs ? at(o.updated_at) : releaseAt);
    }
    const waited = nowMs - kitchenAt;
    if (waited < MISSING_TICKET_GRACE_MS || waited > MISSING_TICKET_WINDOW_MS || kitchenAt < since) continue;
    out.push({
      id: o.id,
      order_number: o.order_number ?? null,
      restaurant_id: o.restaurant_id,
      restaurant_name: r.name ?? null,
      kitchen_at: new Date(kitchenAt).toISOString(),
      order: orderShape(o, null),
    });
  }
  return out;
}

/** The order fields a ticket issue carries, from an `orders` row. */
function orderShape(o: any, queuedBy: string | null): Omit<IssueOrder, "age_minutes"> | null {
  if (!o) return null;
  return {
    id: o.id ?? null,
    order_number: o.order_number ?? null,
    received_at: o.received_at ?? null,
    customer_name: o.customer_name ?? null,
    total: o.customer_total != null ? Number(o.customer_total) : null,
    queued_by: queuedBy,
  };
}

/** The order behind a ticket issue, with its age worked out now rather than left to the reader. */
function issueOrder(o: Omit<IssueOrder, "age_minutes"> | null | undefined, now: Date): IssueOrder | null {
  if (!o) return null;
  return { ...o, age_minutes: minutesSince(o.received_at, now) };
}

/** Critical first, then warnings - both already in a stable per-check order. */
export function sortIssues(issues: HealthIssue[]): HealthIssue[] {
  return [...issues].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1
  );
}

// ---------------------------------------------------------------------------
// Database side. Kept below the pure logic on purpose: everything above is
// testable without a database, and this is the only part that needs one.
// ---------------------------------------------------------------------------

import { supabaseAdmin } from "./supabase-server";
import { ACCEPTED_STATUSES } from "./webhook-receipts";
import { orderUuidFromRawBody } from "./zuppler-webhook-auth";
import { boxChannelKind } from "./orderbox";

/** A refusal this recent may still be followed by its signed delivery. */
const REFUSAL_GRACE_MS = 5 * 60 * 1000;

/**
 * Splits refused receipts into orders that arrived anyway and orders that are
 * missing. Pure apart from the one orders lookup, which is passed in so the
 * split itself is testable. Returns {} (unknown) if the lookup fails, so the
 * finding falls back to treating every refusal as lost rather than hiding one.
 */
export async function classifyRefusals(
  admin: any,
  rejected: { order_uuid?: string | null; raw_body?: string | null; received_at?: string | null }[],
  nowMs: number,
): Promise<{ recentRejectedArrived?: number; recentRejectedMissing?: string[]; recentRejectedUnnamed?: number }> {
  const named = rejected
    .map((r) => ({ uuid: r.order_uuid || orderUuidFromRawBody(r.raw_body), at: r.received_at ?? null }))
    .filter((r): r is { uuid: string; at: string | null } => !!r.uuid);
  const unnamed = rejected.length - named.length;
  if (named.length === 0) return { recentRejectedArrived: 0, recentRejectedMissing: [], recentRejectedUnnamed: unnamed };
  const uuids = [...new Set(named.map((r) => r.uuid))];
  try {
    const { data, error } = await admin.from("orders").select("external_id").in("external_id", uuids);
    if (error) return {};
    return { ...splitRefusals(named, new Set((data ?? []).map((o: any) => String(o.external_id))), nowMs), recentRejectedUnnamed: unnamed };
  } catch {
    return {};
  }
}

export function splitRefusals(
  named: { uuid: string; at: string | null }[],
  inSystem: Set<string>,
  nowMs: number,
): { recentRejectedArrived: number; recentRejectedMissing: string[] } {
  let arrived = 0;
  const missing: { id: string; at: string }[] = [];
  const seenMissing = new Set<string>();
  for (const r of named) {
    if (inSystem.has(r.uuid)) { arrived++; continue; }
    const atMs = r.at ? Date.parse(r.at) : NaN;
    // Too fresh to call: the signed copy usually lands seconds later.
    if (Number.isFinite(atMs) && nowMs - atMs < REFUSAL_GRACE_MS) continue;
    if (seenMissing.has(r.uuid)) continue;
    seenMissing.add(r.uuid);
    missing.push({ id: r.uuid.slice(0, 8), at: r.at ?? "" });
  }
  missing.sort((a, b) => a.at.localeCompare(b.at));
  return { recentRejectedArrived: arrived, recentRejectedMissing: missing.map((m) => m.id) };
}

/** Print jobs older than this are never read: nothing about them can still be acted on (jobStaleHours is shorter). */
const JOB_WINDOW_MS = 48 * 60 * 60 * 1000;
/** The API returns at most this many rows per request, silently. */
const PAGE_ROWS = 1000;
const MAX_PAGES = 5;

/**
 * Reads every row of a newest-first query, a page at a time. Without it a
 * backlog past the row cap silently hid whatever fell outside it. Stops at
 * MAX_PAGES, dropping the oldest. A failed read is logged and returns what was
 * read so far.
 */
export async function readPages(what: string, page: (from: number, to: number) => PromiseLike<{ data: any; error: any }>): Promise<any[]> {
  const rows: any[] = [];
  for (let n = 0; n < MAX_PAGES; n++) {
    const { data, error } = await page(n * PAGE_ROWS, (n + 1) * PAGE_ROWS - 1);
    if (error) {
      console.error(`health: cannot read ${what} -`, error.message);
      return rows;
    }
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE_ROWS) return rows;
  }
  console.error(`health: more than ${MAX_PAGES * PAGE_ROWS} ${what}; the oldest were not checked`);
  return rows;
}

/** Reads the current state of the pipeline for evaluateHealth(). */
export async function collectSnapshot(): Promise<HealthSnapshot> {
  const startedAt = Date.now();
  try {
    return await collectSnapshotInner();
  } finally {
    // Whole-roster queries with in-memory joins - no per-restaurant round
    // trips - so this should stay flat as the fleet grows. Logged so that a
    // regression to N+1 shows up as a number, not as a cron timing out.
    console.log(`health snapshot collected in ${Date.now() - startedAt} ms`);
  }
}

async function collectSnapshotInner(): Promise<HealthSnapshot> {
  const admin = supabaseAdmin();

  const nowMs = Date.now();
  const jobSince = new Date(nowMs - JOB_WINDOW_MS).toISOString();

  const [devicesRes, inboxesRes, restaurantsRes, allJobs, unticketed] = await Promise.all([
    admin.from("print_devices").select("id, name, is_active, last_seen_at, restaurant_id, printer_name, printer_status, printer_status_at, created_at"),
    admin.from("monitored_inboxes").select("id, email_address, is_active, gmail_refresh_token, gmail_last_poll_at, restaurant_id"),
    admin.from("restaurants").select("id, name, is_active, zuppler_restaurant_id, printer_expected, print_method, app_expected"),
    readPages("open print jobs", (from, to) => admin
      .from("print_jobs")
      // held (out of paper, cover open) is pending too: the printer is
      // waiting for a person, and after jobPendingMinutes that person is
      // the office. expired is deliberately NOT here - an order too old to
      // print is not a fault and never becomes a ticket.
      .select("id, status, attempts, queued_at, error, delivery, queued_by, orders(id, order_number, restaurant_id, received_at, customer_name, customer_total)")
      .in("status", ["queued", "claimed", "held", "failed"])
      .gte("queued_at", jobSince)
      .order("queued_at", { ascending: false })
      .order("id")
      .range(from, to)),
    // Unprinted live orders, for missingTicketOrders(). updated_at moves when
    // an order is written and again when a held one is released, so it finds
    // both; received_at is there for its index (an advance order may have been
    // placed days ago).
    readPages("unprinted orders", (from, to) => admin
      .from("orders")
      .select("id, order_number, source, status, restaurant_id, received_at, created_at, updated_at, due_time, kitchen_hold_until, printed_at, cancelled_at, completed_at, customer_name, customer_total, print_jobs(device_id, delivery)")
      .gte("received_at", new Date(nowMs - 14 * 86_400_000).toISOString())
      .gte("updated_at", new Date(nowMs - MISSING_TICKET_WINDOW_MS).toISOString())
      .is("printed_at", null)
      .not("status", "in", "(cancelled,completed)")
      .neq("source", "test")
      .order("received_at", { ascending: false })
      .order("id")
      .range(from, to)),
  ]);

  // Which restaurants actually have a printer, resolved once and used twice:
  // to decide whether a mute tablet leaves anyone blind, and to find printer
  // restaurants with no device. It is an ACTIVE DEVICE that means paper comes
  // out, never printer_expected - see orderDestinations() for why that flag
  // cannot carry this weight.
  const activeDeviceRestaurantIds = new Set(
    (devicesRes.data ?? []).filter((d: any) => d.is_active).map((d: any) => d.restaurant_id)
  );

  // Recent window for the "arriving but all rejected" check. Wide enough to
  // survive a quiet stretch, short enough that yesterday's fixed problem does
  // not keep firing today.
  const RECENT_WINDOW_HOURS = 6;
  const recentSince = new Date(Date.now() - RECENT_WINDOW_HOURS * 60 * 60 * 1000).toISOString();
  // Zuppler's receipts only: this finding is about Zuppler's webhook, and
  // ezCater's notifications (migration 045) share the table under their own
  // source - an inactive ezCater location must not read as Zuppler turning
  // orders away.
  const [lastReceiptRes, lastAcceptedRes, recentRes] = await Promise.all([
    admin.from("webhook_receipts").select("received_at")
      .eq("source", "zuppler")
      .order("received_at", { ascending: false }).limit(1),
    admin.from("webhook_receipts").select("received_at")
      .eq("source", "zuppler")
      .in("status", ACCEPTED_STATUSES)
      .order("received_at", { ascending: false }).limit(1),
    admin.from("webhook_receipts").select("status, detail, order_uuid, raw_body, received_at")
      .eq("source", "zuppler")
      .gte("received_at", recentSince),
  ]);
  const recent = recentRes.data ?? [];
  const rejected = recent.filter((r: any) => !ACCEPTED_STATUSES.includes(r.status));
  // Which refusals were orders that got in anyway. The refused receipt's own
  // order_uuid (recorded since 2026-11-02) or, for older rows, the uuid its
  // stored body names. Matched against orders, not receipts, so an order that
  // arrived by email counts as arrived too.
  const rejectedArrivals = await classifyRefusals(admin, rejected, Date.now());
  // Grouped by the reason the receipt writer already recorded, so the finding
  // can name the offending listings instead of only counting them.
  const bySource = new Map<string, number>();
  for (const r of rejected) {
    const label = String((r as any).detail ?? "").trim() || "no reason recorded";
    bySource.set(label, (bySource.get(label) ?? 0) + 1);
  }
  const webhook = {
    lastReceiptAt: lastReceiptRes.data?.[0]?.received_at ?? null,
    lastAcceptedAt: lastAcceptedRes.data?.[0]?.received_at ?? null,
    recentTotal: recent.length,
    recentRejected: rejected.length,
    recentWindowHours: RECENT_WINDOW_HOURS,
    recentRejectedSources: [...bySource.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count),
    ...rejectedArrivals,
  };

  const { data: cronRows } = await admin
    .from("cron_runs")
    .select("job, last_run_at, silent_alerted_at");
  const cronRuns = (cronRows ?? []) as CronRunRow[];

  const restaurantNames = new Map<string, string>(
    (restaurantsRes.data ?? []).map((r: any) => [r.id as string, r.name as string])
  );
  const restaurantVolumes = await collectRestaurantVolumes(admin, restaurantNames);

  // Recent window only, newest first. This was "the 50 oldest, ever", so fifty
  // forgotten rows would have hidden every new failure.
  const unsentRows = await readPages("unsent ticket emails", (from, to) => admin
    .from("print_jobs")
    .select("id, queued_at, send_error, queued_by, orders(id, order_number, status, restaurant_id, received_at, customer_name, customer_total, restaurants(name))")
    .eq("delivery", "email")
    .is("sent_at", null)
    .neq("status", "failed_acknowledged")
    .gte("queued_at", jobSince)
    .order("queued_at", { ascending: false })
    .order("id")
    .range(from, to));
  const unsentEmailJobs = unsentRows.map((j: any) => ({
    id: j.id,
    order_number: j.orders?.order_number ?? null,
    restaurant_id: j.orders?.restaurant_id ?? null,
    restaurant_name: j.orders?.restaurants?.name ?? null,
    queued_at: j.queued_at,
    send_error: j.send_error ?? null,
    order_status: j.orders?.status ?? null,
    order: orderShape(j.orders, j.queued_by ?? null),
  }));

  // App alerts that never reached a device. Recent window only, for the same
  // reason as the email one: a gap from last month that has been dealt with
  // should not keep raising itself every run.
  // EF1c: the same window the tablet's chime uses (STILL_ACTIONABLE_MS) -
  // past it the order is dead however it got there, so a missed alert on it
  // is history, not something to page about. evaluateHealth also drops
  // completed and cancelled orders (isLiveAlert).
  const appSince = new Date(Date.now() - STILL_ACTIONABLE_MS).toISOString();
  const { data: appRows } = await admin
    .from("print_jobs")
    // Deliberately does not ask what the printer did. The tablet is its own
    // delivery channel and is judged on its own.
    .select("id, queued_at, send_error, orders(order_number, status, received_at, restaurants(name))")
    .eq("delivery", "app")
    .is("sent_at", null)
    .gte("queued_at", appSince)
    .order("queued_at", { ascending: true })
    .limit(50);
  const undeliveredAppAlerts = (appRows ?? []).map((j: any) => ({
    id: j.id,
    order_number: j.orders?.order_number ?? null,
    restaurant_name: j.orders?.restaurants?.name ?? null,
    queued_at: j.queued_at,
    send_error: j.send_error ?? null,
    order_status: j.orders?.status ?? null,
    received_at: j.orders?.received_at ?? null,
  }));

  // Recent window only: a historic gap that has been explained should not
  // keep warning, and the tripwire exists to catch NEW capture failures.
  const varianceSince = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const { data: unreconciled } = await admin
    .from("orders")
    .select("id, order_number, money_variance, restaurants(name)")
    .neq("money_variance", 0)
    .not("money_variance", "is", null)
    .gte("received_at", varianceSince)
    .limit(50);
  const unreconciledOrders = (unreconciled ?? []).map((o: any) => ({
    id: o.id,
    order_number: o.order_number ?? null,
    restaurant_name: o.restaurants?.name ?? null,
    variance: Number(o.money_variance),
  }));

  const restaurants = restaurantsRes.data ?? [];
  const nameOf = (id: string | null) =>
    restaurants.find((r: any) => r.id === id)?.name ?? null;

  const devices = (devicesRes.data ?? []).map((d: any) => ({
    id: d.id,
    name: d.name,
    restaurant_id: d.restaurant_id ?? null,
    restaurant_name: nameOf(d.restaurant_id),
    is_active: d.is_active,
    last_seen_at: d.last_seen_at,
    printer_status: boxChannelKind(d.printer_name) ? (d.printer_status ?? null) : null,
    printer_status_at: d.printer_status_at ?? null,
  }));

  const inboxes = (inboxesRes.data ?? []).map((i: any) => ({
    id: i.id,
    email_address: i.email_address,
    restaurant_id: i.restaurant_id ?? null,
    restaurant_name: nameOf(i.restaurant_id),
    is_active: i.is_active,
    has_token: !!i.gmail_refresh_token,
    last_poll_at: i.gmail_last_poll_at,
  }));

  // A restaurant is only MISSING a printer if it was meant to have one.
  //
  // Mapping the delivery channel brings in hundreds of restaurants - chains,
  // liquor stores, grocery pickup - that take orders through PFD and will
  // never print a ticket. Flagging each of them would put dozens of standing
  // warnings in front of whoever is looking for the one that matters, which
  // is how a monitoring surface stops being read at all.
  //
  // printer_expected is set when a restaurant is being onboarded for
  // printing, so this stays a short list of real gaps.
  const inboxRestaurantIds = new Set(
    (inboxesRes.data ?? []).filter((i: any) => i.is_active).map((i: any) => i.restaurant_id)
  );
  const restaurantsWithoutDevice = restaurants
    .filter((r: any) => r.is_active)
    .filter((r: any) => r.printer_expected)
    // An email restaurant has no printer BY DESIGN. printer_expected already
    // gates this, but print_method makes the intent explicit and survives
    // someone setting printer_expected by hand.
    .filter((r: any) => r.print_method !== "email")
    .filter((r: any) => !activeDeviceRestaurantIds.has(r.id))
    .map((r: any) => ({ id: r.id, name: r.name }));

  // A restaurant on the app needs somewhere to send the alert. One
  // subscription is one browser that tapped "Enable notifications", so zero
  // of them means the push has no destination at all - which is silent, and
  // looks exactly like a quiet service from the outside.
  const { data: subRows } = await admin
    .from("push_subscriptions")
    .select("restaurant_id");
  const subscribedRestaurantIds = new Set(
    (subRows ?? []).map((s: any) => s.restaurant_id)
  );
  // EA1 (2026-12-04): a PFD Partner phone signed in with alerts on is an
  // alert device too - canonical deliverToApp rings every one of them on
  // every new order. Unreadable = no phones (the old behaviour), never a
  // reason to raise more.
  const { data: phoneRows, error: phoneError } = await admin.from("app_push_tokens").select("restaurant_id");
  if (phoneError) console.error("health: cannot read app_push_tokens -", phoneError.message);
  const phonesByRestaurant = countByRestaurant(phoneRows ?? []);
  const restaurantsWithoutAppDevice = restaurants
    .filter((r: any) => r.is_active)
    .filter((r: any) => r.app_expected)
    .filter((r: any) => !subscribedRestaurantIds.has(r.id))
    .filter((r: any) => !phonesByRestaurant.has(r.id))
    .map((r: any) => ({ id: r.id, name: r.name }));

  // --- tablets nobody is watching -------------------------------------------
  // Only restaurants on the app, and only while orders are actually arriving:
  // a closed restaurant has its tablet off, and that is not a fault.
  const orderWindowSince = new Date(
    Date.now() - DEFAULT_THRESHOLDS.tabletOrderWindowMinutes * 60_000
  ).toISOString();

  const appRestaurants = restaurants.filter((r: any) => r.is_active && r.app_expected);
  const tabletsNotWatching: HealthSnapshot["tabletsNotWatching"] = [];
  const unacceptedOrders: HealthSnapshot["unacceptedOrders"] = [];
  // 066: a restaurant with an order box acknowledges there (GOT IT), so its
  // orders are watched the same way even without a tablet.
  const boxRestaurantIds = new Set(
    (devicesRes.data ?? []).filter((d: any) => d.is_active && boxChannelKind(d.printer_name)).map((d: any) => d.restaurant_id)
  );
  const ackRestaurants = restaurants.filter((r: any) => r.is_active && (r.app_expected || boxRestaurantIds.has(r.id)));

  if (ackRestaurants.length) {
    // Customer orders only (never a test order: no customer is waiting on
    // one), still live, and within the chime window - the same six hours
    // past which the tablet itself stops asking (STILL_ACTIONABLE_MS).
    const { data: openOrders } = await admin
      .from("orders")
      .select("id, order_number, restaurant_id, received_at, due_time")
      .in("restaurant_id", ackRestaurants.map((r: any) => r.id))
      .is("accepted_at", null)
      .not("status", "in", "(cancelled,completed)")
      .neq("source", "test")
      .gte("received_at", new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString())
      .order("received_at", { ascending: true })
      .limit(500);
    for (const o of openOrders ?? []) {
      unacceptedOrders.push({
        id: o.id,
        order_number: o.order_number ?? null,
        restaurant_id: o.restaurant_id,
        restaurant_name: nameOf(o.restaurant_id),
        received_at: o.received_at,
        due_time: o.due_time ?? null,
        on_box: boxRestaurantIds.has(o.restaurant_id) && !appRestaurants.some((r: any) => r.id === o.restaurant_id),
      });
    }
  }

  if (appRestaurants.length) {
    const ids = appRestaurants.map((r: any) => r.id);
    const [{ data: recentOrders }, { data: beats, error: beatsError }] = await Promise.all([
      admin
        .from("orders")
        .select("restaurant_id, received_at, accepted_at, accepted_via")
        .in("restaurant_id", ids)
        .gte("received_at", orderWindowSince)
        .order("received_at", { ascending: false }),
      admin.from("dashboard_heartbeats").select("restaurant_id, last_seen_at").in("restaurant_id", ids),
    ]);

    // If the heartbeats cannot be READ, every restaurant looks like it has
    // never checked in - which would raise a critical for each of them at
    // once. "We could not tell" is not "nobody is watching", and a check that
    // cries wolf the moment its own table is unreachable is one people mute.
    // Skipped entirely, and loudly, rather than reported as an outage.
    if (beatsError) {
      console.error(
        "health: cannot read dashboard_heartbeats, skipping the not-watching check -",
        beatsError.message
      );
    } else {
      const lastOrder = new Map<string, string>();
      for (const o of recentOrders ?? []) {
        // Ordered newest first, so the first one seen for a restaurant wins.
        if (!lastOrder.has(o.restaurant_id)) lastOrder.set(o.restaurant_id, o.received_at);
      }
      const lastSeen = new Map<string, string>(
        (beats ?? []).map((b: any) => [b.restaurant_id, b.last_seen_at])
      );

      for (const r of appRestaurants) {
        const orderAt = lastOrder.get(r.id);
        if (!orderAt) continue; // nothing arriving - nothing to miss
        tabletsNotWatching.push({
          id: r.id,
          name: r.name,
          lastSeenAt: lastSeen.get(r.id) ?? null,
          lastOrderAt: orderAt,
          phones: phonesByRestaurant.get(r.id) ?? 0,
          acceptedElsewhereAt: acceptedElsewhereAt(
            (recentOrders ?? []).filter((o: any) => o.restaurant_id === r.id),
            orderWindowSince
          ),
        });
      }
    }
  }

  const jobShape = (j: any) => ({
    id: j.id,
    order_number: j.orders?.order_number ?? null,
    restaurant_id: j.orders?.restaurant_id ?? null,
    restaurant_name: nameOf(j.orders?.restaurant_id ?? null),
    order: orderShape(j.orders, j.queued_by ?? null),
  });
  // Paper only. These two checks say "ticket not printed" and "ticket failed
  // to print", which is not what an app row means - and an app alert nobody
  // received has its own check, with its own severity rule. Email rows were
  // already excluded by never being queued or claimed; app rows are not, so
  // this is now explicit rather than incidental.
  const paperJobs = allJobs.filter((j: any) => j.delivery !== "app");

  // ZA4. Never throws; null when the ZA tables can't be read.
  const zupplerApi = await collectZupplerApiHealth(admin);
  // ZX1. Never throws; null when 079 can't be read.
  const zupplerStatus = await collectZupplerStatusHealth(admin);

  return {
    zupplerApi,
    zupplerStatus,
    unsentEmailJobs,
    ordersWithoutTicket: missingTicketOrders(unticketed, restaurants, devicesRes.data ?? [], nowMs, advanceHoldMinutes()),
    undeliveredAppAlerts,
    unreconciledOrders,
    webhook,
    cronRuns,
    restaurantVolumes,
    devices,
    inboxes,
    restaurantsWithoutDevice,
    restaurantsWithoutAppDevice,
    tabletsNotWatching,
    unacceptedOrders,
    pendingJobs: paperJobs
      .filter((j: any) => j.status === "queued" || j.status === "claimed" || j.status === "held")
      .map((j: any) => ({ ...jobShape(j), queued_at: j.queued_at, status: j.status, attempts: j.attempts ?? 0, error: j.error ?? null })),
    failedJobs: paperJobs
      .filter((j: any) => j.status === "failed")
      .map((j: any) => ({ ...jobShape(j), error: j.error ?? null, attempts: j.attempts ?? 0 })),
  };
}

/** EA1: rows with a restaurant_id -> how many per restaurant (only restaurants with at least one). */
export function countByRestaurant(rows: readonly { restaurant_id?: string | null }[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) if (r.restaurant_id) out.set(r.restaurant_id, (out.get(r.restaurant_id) ?? 0) + 1);
  return out;
}

/**
 * EA1: the newest acknowledgement in PFD Partner or on an order box since
 * `since`, or null. Those two are people watching somewhere other than the
 * tablet; a tablet or Eatabit acknowledgement already shows up elsewhere.
 */
export function acceptedElsewhereAt(
  orders: readonly { accepted_at?: string | null; accepted_via?: string | null }[],
  since: string
): string | null {
  const sinceMs = Date.parse(since);
  let best: string | null = null;
  for (const o of orders) {
    if (!o.accepted_at || (o.accepted_via !== "partner_app" && o.accepted_via !== "box")) continue;
    const at = Date.parse(o.accepted_at);
    if (!Number.isFinite(at) || at < sinceMs) continue;
    if (!best || at > Date.parse(best)) best = o.accepted_at;
  }
  return best;
}

/**
 * EF1c (2026-12-05): an undelivered app alert still matters only while its
 * order is live - not completed, not cancelled, and inside the tablet's own
 * STILL_ACTIONABLE_MS window (the rule order_unaccepted already uses). A
 * missing status or arrival time is treated as live: unknown is not "done".
 */
export function isLiveAlert(
  a: { order_status?: string | null; received_at?: string | null; queued_at: string },
  now: Date
): boolean {
  if (a.order_status === "completed" || a.order_status === "cancelled") return false;
  const at = Date.parse(a.received_at ?? a.queued_at);
  return !Number.isFinite(at) || now.getTime() - at < STILL_ACTIONABLE_MS;
}
