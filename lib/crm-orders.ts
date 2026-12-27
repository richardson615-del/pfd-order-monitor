import { localDayKey } from "./local-day";
import { orderArrival } from "./order-arrival";
import { isValidTimeZone } from "./clock";
import { orderDestinations } from "./canonical";
import { ageMs, isLate, isScheduled, isSettled, itemsLine } from "./order-display";
import { byClockStart, byDue, countdown, isUnaccepted, prepMinutesOf } from "./countdown";
import { STILL_ACTIONABLE_MS } from "./kiosk";
import { DEFAULT_THRESHOLDS } from "./health";
import { EMAIL_SKIP_TEXT, emailSkipReason, type EmailSkipReason } from "./email-routing";

/** EA1 (078): where an order was acknowledged. */
export const ACCEPTED_VIA = ["tablet", "partner_app", "box", "printer", "crm"] as const;
export type AcceptedVia = (typeof ACCEPTED_VIA)[number];
/** Anything outside the known set reads as null ("not recorded"), never a guess. */
export const acceptedViaOf = (v: unknown): AcceptedVia | null =>
  typeof v === "string" && (ACCEPTED_VIA as readonly string[]).includes(v) ? (v as AcceptedVia) : null;

/**
 * Today's orders, as the CRM sees them (Workstream M1, Nick 2026-09-18).
 *
 * "An area that shows today's orders like an order dashboard - shows the
 * ticket information, can click and open for more information." Who sees
 * it: PFD staff in a browser, not restaurants - so the source IS shown,
 * the full phone is in the detail, and nothing here is softened.
 *
 * The pure half: the local-day window, the row shape, the print state,
 * the flags and the sort. Every flag is computed with the same helper the
 * tablet uses, so the CRM and the kitchen never disagree about whether an
 * order is late. Nothing is fabricated: a field the row does not carry is
 * null, and the phone in a list row is its last four digits only.
 */

export const DEFAULT_ORDERS_TZ = "America/Chicago";
export const ORDERS_LIST_LIMIT = 2000;

/** How long a paper job may sit queued/claimed/held before the list calls it stuck - health's own line. */
export const PRINT_STUCK_MS = DEFAULT_THRESHOLDS.jobPendingMinutes * 60_000;
/** An unaccepted order older than this is flagged - health's order_unaccepted line. */
export const UNACCEPTED_FLAG_MS = DEFAULT_THRESHOLDS.orderUnacceptedMinutes * 60_000;

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The instant a local calendar day begins, and the instant the next one
 * does, in the zone - so `received_at >= start AND < end` is exactly that
 * day's orders. Found by asking the zone rather than by assuming an
 * offset: 2026-11-01 in Chicago is 25 hours long and its midnight is
 * 05:00Z while its noon is 18:00Z, and a fixed offset gets one of those
 * wrong. Null for a date that is not YYYY-MM-DD or a zone Intl does not
 * know.
 */
export function localDayWindow(date: string, tz: string): { start: string; end: string } | null {
  if (!DATE_RE.test(date) || !isValidTimeZone(tz)) return null;
  const start = localMidnightUtc(date, tz);
  if (start === null) return null;
  const next = nextDate(date);
  const end = localMidnightUtc(next, tz);
  if (end === null) return null;
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

function nextDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** The UTC ms at which `date` starts in `tz`. Guess from the noon offset, then walk to the exact minute. */
function localMidnightUtc(date: string, tz: string): number | null {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) return null;
  const utcMidnight = Date.UTC(y, m - 1, d);
  // Start from the offset the zone has at noon of that date (never inside a
  // US transition, which happen at 2 AM), then correct hour by hour and
  // minute by minute until this instant is the first one on that date.
  const noon = utcMidnight + 12 * 3_600_000;
  let t = utcMidnight - zoneOffsetMs(noon, tz);
  for (let i = 0; i < 6 && localDayKey(t, tz) !== date; i++) t += 3_600_000;
  for (let i = 0; i < 6 && localDayKey(t - 3_600_000, tz) === date; i++) t -= 3_600_000;
  for (let i = 0; i < 60 && localDayKey(t - 60_000, tz) === date; i++) t -= 60_000;
  return localDayKey(t, tz) === date ? t : null;
}

/** The zone's UTC offset at an instant, in ms (Chicago in September: -5h). */
function zoneOffsetMs(at: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(at / 1000) * 1000;
}

/** The last four digits of a phone, or null. Never the whole number in a list. */
export function phoneLast4(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : null;
}

export type PrintState = "printed" | "queued" | "held" | "failed" | "stuck" | "expired" | "none";

export interface PrintJobRow {
  id: string;
  status: string;
  delivery?: string | null;
  device_id?: string | null;
  queued_at?: string | null;
  claimed_at?: string | null;
  finished_at?: string | null;
  sent_at?: string | null;
  attempts?: number | null;
  error?: string | null;
  send_error?: string | null;
  queued_by?: string | null;
  delivered_count?: number | null;
  device_name?: string | null;
}

export interface PrintSummary {
  state: PrintState;
  job_id: string | null;
  failed_reason: string | null;
}

/** What the paper channel did for an order, from its print jobs (app and email rows are not paper). */
export function printSummary(jobs: PrintJobRow[], now: number): PrintSummary {
  const paper = jobs.filter((j) => (j.delivery ?? "epson") === "epson");
  if (!paper.length) return { state: "none", job_id: null, failed_reason: null };
  const by = (s: string) => paper.find((j) => j.status === s);
  const printed = by("printed");
  if (printed) return { state: "printed", job_id: printed.id, failed_reason: null };
  const failed = paper.find((j) => j.status === "failed" || j.status === "failed_acknowledged");
  if (failed) return { state: "failed", job_id: failed.id, failed_reason: failed.error ?? null };
  const pending = paper.find((j) => j.status === "queued" || j.status === "claimed" || j.status === "held");
  if (pending) {
    const age = pending.queued_at ? now - Date.parse(pending.queued_at) : 0;
    if (age >= PRINT_STUCK_MS) return { state: "stuck", job_id: pending.id, failed_reason: pending.error ?? null };
    return { state: pending.status === "held" ? "held" : "queued", job_id: pending.id, failed_reason: pending.error ?? null };
  }
  const expired = by("expired");
  if (expired) return { state: "expired", job_id: expired.id, failed_reason: expired.error ?? null };
  return { state: "none", job_id: null, failed_reason: null };
}

export interface EmailSummary {
  /**
   * `sent` only when the job has sent_at - an email that left, not one that was owed.
   * `skipped` (057): the restaurant's PC email is for CRM orders only and this order is not one -
   * no job was written, on purpose; `reason` says why in "Where it went"'s words.
   */
  state: "sent" | "failed" | "pending" | "skipped";
  /** null only when `skipped`. */
  job_id: string | null;
  sent_at: string | null;
  error: string | null;
  reason?: string;
}

/**
 * What the email leg did for an order, from its print_jobs row
 * (`delivery = 'email'`, one per order by the partial unique index). The row
 * is written before the send, so a job with neither sent_at nor send_error
 * is an email that was owed and never confirmed - `pending`, not `sent`.
 */
export function emailSummary(jobs: PrintJobRow[], skip: EmailSkipReason | null = null): EmailSummary | null {
  const j = jobs.find((x) => x.delivery === "email");
  // A job that exists (sent before the toggle went on, or by a Resend) is what happened; the skip only explains its absence.
  if (!j) return skip ? { state: "skipped", job_id: null, sent_at: null, error: null, reason: EMAIL_SKIP_TEXT[skip] } : null;
  const state = j.sent_at ? "sent" : j.send_error || j.status === "failed" ? "failed" : "pending";
  return { state, job_id: j.id, sent_at: j.sent_at ?? null, error: j.send_error ?? j.error ?? null };
}

export interface OrderFlags {
  unaccepted_over_3m: boolean;
  late: boolean;
  overtime: boolean;
}

export interface OrderRowInput {
  id: string;
  order_number: string;
  ticket_no?: number | null;
  source: string | null;
  status: string;
  restaurant_id: string;
  received_at: string;
  opened_at: string | null;
  accepted_at: string | null;
  /** EA1 (078). Optional: absent on a row read before the migration ran. */
  accepted_via?: string | null;
  /** PA5 (055). Optional: absent on a row read before the migration ran. */
  ready_minutes?: number | null;
  ready_by?: string | null;
  ready_at?: string | null;
  /** 066, the order box: who is coming (from the CRM's own driver push) and a kitchen refusal of an Uber Eats order. */
  driver_name?: string | null;
  driver_status?: string | null;
  driver_eta_at?: string | null;
  kitchen_denied_at?: string | null;
  kitchen_deny_code?: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  printed_at: string | null;
  updated_at?: string | null;
  due_time: string | null;
  order_type: string | null;
  payment_type: string | null;
  channel_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  items: { name: string; price: string | null; modifiers: string[] }[] | null;
  customer_total: number | string | null;
  /** When the row was written: the moment the order reached us (2026-11-10 arrival). Optional for older callers. */
  created_at?: string | null;
  /** Non-null for a backfilled / replayed order (034): it has no arrival minutes. */
  ingested_via?: string | null;
  /** AR2 (070): when the order email reached the inbox / what it says was placed. Email-path orders only. */
  email_received_at?: string | null;
  placed_at_source?: string | null;
  /** ZA1 (071): the path that created the row (api | webhook | email | sweep | backfill). */
  first_seen_via?: string | null;
  /** ZS1 (075): newest revision number (0 = never changed) and its summary. */
  revision?: number | null;
  last_change?: unknown;
}

// AR1: the arrival rules live in lib/order-arrival.ts (pure, tested on their own).
export { LATE_ARRIVAL_MINUTES, orderArrival, type OrderArrival } from "./order-arrival";

export interface RestaurantRef {
  id: string;
  crm_restaurant_id: string | null;
  name: string | null;
  /** Zuppler's numeric restaurant id - the routing key, and a placeholder in the back-link (lib/zuppler-link.ts). */
  zuppler_restaurant_id?: string | null;
  prep_minutes?: number | null;
  print_method?: string | null;
  app_expected?: boolean | null;
  has_active_printer?: boolean;
  /** 057: the PC email is for CRM orders only. */
  email_crm_orders_only?: boolean | null;
}

export interface OrderListRow {
  order_id: string;
  order_number: string;
  /**
   * 059: the plain per-restaurant number (1, 2, 3...) from 2026-11-12, what the kitchen and drivers see. Null on
   * older and TEST- orders: show order_number. order_number stays the source's reference.
   */
  ticket_no: number | null;
  source: string | null;
  status: string;
  restaurant: { id: string; crm_restaurant_id: string | null; name: string | null };
  received_at: string;
  opened_at: string | null;
  accepted_at: string | null;
  /** EA1 (078): where accepted_at was stamped - tablet | partner_app | box | printer | crm; null = before 078 or not yet. */
  accepted_via: AcceptedVia | null;
  /** PA5: the minutes the kitchen chose at Accept; null when accepted before 055 or not yet. */
  ready_minutes: number | null;
  /** PA5: when the kitchen said it would be ready (moved by "Running late"); null = not set - fall back to accepted_at + prep_minutes. */
  ready_by: string | null;
  /** PA5: when the kitchen tapped READY; null = not yet. */
  ready_at: string | null;
  /** 066: the driver as the CRM last pushed it ("driver" action) - the CRM compares before pushing again. Named box_driver: the CRM already puts its own `driver` on order rows. */
  box_driver: { name: string; status: string | null; eta_at: string | null } | null;
  /** 066: the kitchen refused this Uber Eats order on the order box. The CRM denies it with Uber using `code`. */
  kitchen_denied: { at: string; code: string } | null;
  completed_at: string | null;
  cancelled_at: string | null;
  printed_at: string | null;
  updated_at: string | null;
  due_time: string | null;
  order_type: string | null;
  payment_type: string | null;
  channel_id: string | null;
  customer: { name: string | null; phone_last4: string | null };
  items_line: string;
  item_count: number;
  total: number | null;
  prep_minutes: number;
  /**
   * BT1: minutes from Accept to the ready time - what a reader uses when ready_by
   * is missing, boost included. Null until accepted. Always read ready_by first.
   */
  minutes_in_force: number | null;
  destinations: string[];
  print: PrintSummary;
  /** The email leg's own record (ET5): null when no email job exists. */
  email: EmailSummary | null;
  flags: OrderFlags;
  /** AR1: when it reached us (created_at), and whole minutes after it was placed. arrival_minutes is null for an
   *  email-path order (its placed time is unknown until AR2), a backfilled one, or a gap that isn't believable. */
  reached_us_at: string | null;
  arrival_minutes: number | null;
  /** ZS1 (075): how many times the order changed after it arrived (0 = never). The changes: GET /api/crm/order-changes. */
  revision: number;
  /** ZS1: the newest change, or null when it never changed. money_delta is cents per field, after - before. */
  last_change: LastChange | null;
}

export interface LastChange {
  rev: number;
  at: string | null;
  source: string | null;
  detected_via: string | null;
  money_delta: Record<string, number>;
}

/** ZS1: revision + last_change for a list row or the detail. Absent columns (an older row) read as never changed. */
export function revisionFields(o: { revision?: number | null; last_change?: unknown }): { revision: number; last_change: LastChange | null } {
  const lc = o.last_change && typeof o.last_change === "object" ? (o.last_change as Record<string, any>) : null;
  return {
    revision: typeof o.revision === "number" && Number.isFinite(o.revision) ? o.revision : 0,
    last_change: lc
      ? {
          rev: Number(lc.rev ?? 0),
          at: typeof lc.at === "string" ? lc.at : null,
          source: typeof lc.source === "string" ? lc.source : null,
          detected_via: typeof lc.detected_via === "string" ? lc.detected_via : null,
          money_delta: lc.money_delta && typeof lc.money_delta === "object" ? lc.money_delta : {},
        }
      : null,
  };
}

const num = (v: unknown): number | null => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export function orderFlags(o: OrderRowInput, prepMinutes: number, now: number): OrderFlags {
  // SC1: the tablet's own age - from two hours before a scheduled order is due, not from its arrival a day early.
  const age = isScheduled(o as any, now) ? NaN : (ageMs(o as any, now) ?? NaN);
  const unacceptedOpen = isUnaccepted(o as any) && Number.isFinite(age) && age < STILL_ACTIONABLE_MS;
  return {
    unaccepted_over_3m: unacceptedOpen && age >= UNACCEPTED_FLAG_MS,
    late: isLate(o as any, now),
    overtime: countdown(o as any, prepMinutes, now)?.phase === "over",
  };
}

/** One list row. The full phone is deliberately not here. */
export function shapeOrderRow(o: OrderRowInput, r: RestaurantRef, jobs: PrintJobRow[], now: number): OrderListRow {
  const prep = prepMinutesOf(r.prep_minutes);
  const items = Array.isArray(o.items) ? o.items : [];
  return {
    order_id: o.id,
    order_number: o.order_number,
    ticket_no: typeof o.ticket_no === "number" ? o.ticket_no : null,
    source: o.source ?? null,
    status: o.status,
    restaurant: { id: r.id, crm_restaurant_id: r.crm_restaurant_id ?? null, name: r.name ?? null },
    received_at: o.received_at,
    opened_at: o.opened_at ?? null,
    accepted_at: o.accepted_at ?? null,
    accepted_via: acceptedViaOf(o.accepted_via),
    ready_minutes: o.ready_minutes ?? null,
    ready_by: o.ready_by ?? null,
    ready_at: o.ready_at ?? null,
    box_driver: o.driver_name ? { name: o.driver_name, status: o.driver_status ?? null, eta_at: o.driver_eta_at ?? null } : null,
    kitchen_denied: o.kitchen_denied_at ? { at: o.kitchen_denied_at, code: o.kitchen_deny_code ?? "OTHER" } : null,
    completed_at: o.completed_at ?? null,
    cancelled_at: o.cancelled_at ?? null,
    printed_at: o.printed_at ?? null,
    updated_at: o.updated_at ?? null,
    due_time: o.due_time ?? null,
    order_type: o.order_type ?? null,
    payment_type: o.payment_type ?? null,
    channel_id: o.channel_id ?? null,
    customer: { name: o.customer_name ?? null, phone_last4: phoneLast4(o.customer_phone) },
    items_line: itemsLine(items, 3),
    item_count: items.length,
    total: num(o.customer_total),
    prep_minutes: prep,
    minutes_in_force: o.accepted_at ? (o.ready_minutes ?? prep) : null,
    destinations: orderDestinations({
      print_method: r.print_method ?? null,
      app_expected: r.app_expected ?? null,
      hasActivePrinter: r.has_active_printer ?? false,
    }),
    print: printSummary(jobs, now),
    // 057: the skip only applies where the email leg is in play at all.
    email: emailSummary(jobs, r.print_method === "email" ? emailSkipReason(r, o) : null),
    flags: orderFlags(o, prep, now),
    reached_us_at: o.created_at ?? null,
    arrival_minutes: orderArrival(o).minutes_late,
    ...revisionFields(o),
  };
}

/**
 * The list's order, the same one the tablet uses: unaccepted first (oldest
 * first), then in the kitchen by least time remaining, then settled -
 * completed or cancelled - newest first.
 */
export function sortOrderRows<T extends OrderListRow>(rows: T[], now: number): T[] {
  const open = rows.filter((r) => !isSettled(r as any));
  const settled = rows.filter((r) => isSettled(r as any));
  // kitchenSort reads prep_minutes per row through the countdown; rows can
  // come from different restaurants, so sort each by its own target.
  const openSorted = kitchenSortMixed(open, now);
  settled.sort((a, b) => {
    const ta = a.completed_at ?? a.cancelled_at ?? a.received_at;
    const tb = b.completed_at ?? b.cancelled_at ?? b.received_at;
    return ta < tb ? 1 : ta > tb ? -1 : 0;
  });
  return [...openSorted, ...settled];
}

/**
 * kitchenSort's rule (lib/countdown.ts) applied across restaurants: each
 * row's countdown runs from its own restaurant's prep target, which the
 * tablet's single-restaurant sort never has to think about. Asserted equal
 * to kitchenSort for one restaurant in scripts/test-crm-orders.ts.
 */
function kitchenSortMixed<T extends OrderListRow>(rows: T[], now: number): T[] {
  // SC1: scheduled orders after today's work, soonest due first - kitchenSort's rule.
  const scheduled = rows.filter((r) => isScheduled(r as any, now)).sort(byDue);
  const current = rows.filter((r) => !isScheduled(r as any, now));
  const unaccepted = current.filter((r) => isUnaccepted(r as any)).sort((a, b) => byClockStart(a as any, b as any));
  const accepted = current
    .filter((r) => !isUnaccepted(r as any))
    .map((r) => ({ r, remaining: countdown(r as any, r.prep_minutes, now)?.remainingMs ?? Infinity }))
    .sort((a, b) => a.remaining - b.remaining)
    .map((x) => x.r);
  return [...unaccepted, ...accepted, ...scheduled];
}

export interface OrderCounts {
  total: number;
  unaccepted: number;
  in_kitchen: number;
  completed: number;
  cancelled: number;
  unprinted: number;
  test: number;
}

export function orderCounts(rows: OrderListRow[]): OrderCounts {
  const settled = (r: OrderListRow) => r.status === "completed" || r.status === "cancelled";
  return {
    total: rows.length,
    unaccepted: rows.filter((r) => !settled(r) && !r.accepted_at).length,
    in_kitchen: rows.filter((r) => !settled(r) && Boolean(r.accepted_at)).length,
    completed: rows.filter((r) => r.status === "completed").length,
    cancelled: rows.filter((r) => r.status === "cancelled").length,
    // Meant to print (a printer destination) and no ticket has come out.
    unprinted: rows.filter((r) => r.destinations.includes("printer") && r.print.state !== "printed" && r.status !== "cancelled").length,
    test: rows.filter((r) => r.source === "test").length,
  };
}

/** Rows changed after `since` (updated_at, migration 039). Rows without one are always included - they cannot prove they did not change. */
export function changedSince<T extends { updated_at: string | null }>(rows: T[], since: string | null): T[] {
  if (!since) return rows;
  const t = Date.parse(since);
  if (Number.isNaN(t)) return rows;
  return rows.filter((r) => !r.updated_at || Date.parse(r.updated_at) > t);
}

export interface TimelineEntry {
  at: string;
  event: "received" | "printed" | "opened" | "accepted" | "ready" | "completed" | "cancelled" | "print_attempt";
  detail: string | null;
}

/** The order's life in order, from its timestamps and its print jobs. */
export function orderTimeline(o: OrderRowInput, jobs: PrintJobRow[]): TimelineEntry[] {
  const out: TimelineEntry[] = [{ at: o.received_at, event: "received", detail: null }];
  for (const j of jobs) {
    if ((j.delivery ?? "epson") !== "epson") continue;
    const at = j.finished_at ?? j.claimed_at ?? j.queued_at;
    if (!at) continue;
    const who = j.device_name ? ` on ${j.device_name}` : "";
    const detail =
      j.status === "printed"
        ? `printed${who}`
        : `${j.status}${who}${j.error ? ` - ${j.error}` : ""}${j.queued_by ? ` (${j.queued_by})` : ""}`;
    out.push({ at, event: j.status === "printed" ? "printed" : "print_attempt", detail });
  }
  if (o.opened_at) out.push({ at: o.opened_at, event: "opened", detail: null });
  if (o.accepted_at) out.push({ at: o.accepted_at, event: "accepted", detail: null });
  if (o.ready_at) out.push({ at: o.ready_at, event: "ready", detail: null });
  if (o.completed_at) out.push({ at: o.completed_at, event: "completed", detail: null });
  if (o.cancelled_at) out.push({ at: o.cancelled_at, event: "cancelled", detail: null });
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

export interface AppDelivery {
  pushed: boolean;
  at: string | null;
  devices_reached: number | null;
  error: string | null;
}

/** Whether the tablet was told, from the order's app job (one per order). */
export function appDelivery(jobs: PrintJobRow[]): AppDelivery | null {
  const app = jobs.find((j) => j.delivery === "app");
  if (!app) return null;
  return {
    pushed: Boolean(app.sent_at) && (app.delivered_count ?? 0) > 0,
    at: app.sent_at ?? null,
    devices_reached: app.delivered_count ?? null,
    error: app.send_error ?? null,
  };
}

/** The action verbs the CRM may send, and what each refuses. */
export type OrderAction = "reprint" | "resend_app" | "resend" | "cancel" | "picked_up" | "reopen" | "set_ready" | "update" | "send_to_kitchen" | "driver" | "update_customer";
export const ORDER_ACTIONS: readonly OrderAction[] = ["reprint", "resend_app", "resend", "cancel", "picked_up", "reopen", "set_ready", "update", "send_to_kitchen", "driver", "update_customer"];

/**
 * set_ready (CRM Ticket #1447, 2026-11-10): dispatch re-times ONE accepted
 * order from the CRM - the same change the tablet's Running late makes, with
 * the same rules (refuseReadyChange "retime": accepted, not ready, not
 * cancelled or completed) and the same cook-time log row, source "crm".
 * `minutes` is counted from Accept, exactly as the tablet's { minutes } is.
 */
export const SET_READY_MIN = 1;
export const SET_READY_MAX = 180;
export function setReadyMinutes(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= SET_READY_MIN && v <= SET_READY_MAX ? v : null;
}

/** A completed order may be reopened this long after it was received (Matt, 2026-11-10). */
export const REOPEN_MAX_AGE_HOURS = 24;

/**
 * reopen (Matt, 2026-11-10: "need way to uncomplete orders that are accidentally
 * completed"): only a completed order, and only one received in the last
 * REOPEN_MAX_AGE_HOURS - yesterday's lunch is not reopened by mistake. Null = allowed.
 */
export function reopenRefusal(
  o: { status: string | null; received_at: string | null },
  now: number
): { code: "order_not_completed" | "too_old"; error: string } | null {
  if (o.status !== "completed") return { code: "order_not_completed", error: `this order is ${o.status ?? "not completed"}; only a completed order can be reopened` };
  const at = o.received_at ? Date.parse(o.received_at) : NaN;
  if (!Number.isFinite(at) || now - at > REOPEN_MAX_AGE_HOURS * 3_600_000) {
    return { code: "too_old", error: `this order is more than ${REOPEN_MAX_AGE_HOURS} hours old; it can't be reopened` };
  }
  return null;
}

/** Pure: the status a reopened order goes back to - the furthest step it had reached before Done. */
export function reopenedStatus(o: { accepted_at?: string | null; opened_at?: string | null; printed_at?: string | null }): "opened" | "printed" | "new" {
  if (o.accepted_at || o.opened_at) return "opened";
  if (o.printed_at) return "printed";
  return "new";
}

/** The tablet push for a reopened order. ASCII, like every banner. */
export const reopenedPush = (orderNumber: string | null | undefined) => ({
  title: `REOPENED - Order #${orderNumber ?? "?"}`,
  body: "This order was marked done by mistake. It is back on your list.",
});

/**
 * picked_up (Matt, 2026-11-09: "remove when driver picks up"): the CRM saw the
 * driver pick the order up, so the kitchen's part is done and the order leaves
 * the tablet's list for Completed today. Any source. Already completed is not
 * an error (a second sweep, or the kitchen tapped Done first): the answer says
 * so and nothing changes. A cancelled order stays cancelled.
 */
export function pickedUpRefusal(o: { status: string | null }): { code: "order_cancelled"; error: string } | null {
  if (o.status === "cancelled") return { code: "order_cancelled", error: "this order is cancelled; it can't be marked picked up" };
  return null;
}

/**
 * Whether the CRM may cancel an order (Matt, 2026-10-07: a phone customer
 * calls back and cancels). Only a PHONE order: a Zuppler or ezCater order is
 * cancelled where it was placed and reaches us through that channel's own
 * cancel, so a CRM cancel would leave the two disagreeing. Null = allowed.
 */
export function cancelRefusal(o: { status: string | null; source: string | null }): { code: "not_phone_order" | "order_cancelled" | "order_completed"; error: string } | null {
  // A marketplace order the CRM relayed is cancelled the same way: the
  // marketplace told the CRM, and the CRM tells the kitchen.
  if (o.source !== "phone" && o.source !== "ubereats" && o.source !== "doordash" && o.source !== "remake") return { code: "not_phone_order", error: `only a phone, Uber Eats, DoorDash or remake order can be cancelled from the CRM; this one came from ${o.source ?? "an unknown source"} and is cancelled there` };
  if (o.status === "cancelled") return { code: "order_cancelled", error: "this order is already cancelled" };
  if (o.status === "completed") return { code: "order_completed", error: "this order is completed; it can't be cancelled" };
  return null;
}

/** The tablet push for a cancelled order. ASCII, like every banner. */
export const cancelledPush = (orderNumber: string | null | undefined) => ({
  title: `CANCELLED - Order #${orderNumber ?? "?"}`,
  body: "Do not make this order. The customer cancelled.",
});

/**
 * Whether an order may be RESENT (Nick, 2026-09-29): any order the
 * restaurant received today - the restaurant's local day, which ends at
 * midnight - except a cancelled one, whose food is not to be made.
 * A completed order can be resent; the kitchen may have lost the ticket.
 * Null = allowed; otherwise the refusal to return.
 */
export function resendRefusal(
  o: { status: string | null; received_at: string | null },
  now: number,
  tz: string = DEFAULT_ORDERS_TZ
): { code: "order_cancelled" | "not_today"; error: string } | null {
  if (o.status === "cancelled") {
    return { code: "order_cancelled", error: "this order is cancelled; nothing is sent for it again" };
  }
  const at = o.received_at ? Date.parse(o.received_at) : NaN;
  const day = Number.isNaN(at) ? null : localDayKey(at, tz);
  const today = localDayKey(now, tz);
  if (day !== today) {
    return {
      code: "not_today",
      error: `only today's orders can be resent (resend turns off at midnight); this one was received ${day ?? "on an unknown day"}`,
    };
  }
  return null;
}

/** The line a resent ticket leads with - printed, emailed and pushed alike. ASCII, for the Epson. */
export const resentBanner = (orderNumber: string | null | undefined) => `*** RESENT - ORDER #${orderNumber ?? "?"} ***`;
export const isOrderAction = (v: unknown): v is OrderAction => ORDER_ACTIONS.includes(v as OrderAction);

/**
 * update (OE2, prs-crm QUEUE row 313, 2026-11-10): the CRM changed a PHONE
 * order after it was sent - items, tip, payment. Any age: a completed order's
 * money still has to match what the customer paid (payouts read it). Only a
 * cancelled one is refused. Null = allowed.
 */
export function updateRefusal(o: { source: string | null; status: string | null }): { code: "not_phone_order" | "order_cancelled"; error: string } | null {
  if (o.source !== "phone") return { code: "not_phone_order", error: `only a phone order can be updated from the CRM; this one came from ${o.source ?? "an unknown source"}` };
  if (o.status === "cancelled") return { code: "order_cancelled", error: "this order is cancelled; it can't be updated" };
  return null;
}

/**
 * Whether the kitchen gets an UPDATED ticket: an order still being worked on
 * (not completed) that the restaurant received today. A completed or older
 * order changes its money quietly - no food is made from it any more.
 */
export function updateReprints(o: { status: string | null; received_at: string | null }, now: number, tz: string = DEFAULT_ORDERS_TZ): boolean {
  if (o.status === "completed" || o.status === "cancelled") return false;
  const at = o.received_at ? Date.parse(o.received_at) : NaN;
  return !Number.isNaN(at) && localDayKey(at, tz) === localDayKey(now, tz);
}

/** The line an updated ticket leads with - printed, emailed and pushed alike. ASCII, for the Epson. */
export const updatedBanner = (orderNumber: string | null | undefined) => `*** UPDATED - ORDER #${orderNumber ?? "?"} ***`;

const money2 = (v: unknown) => (v == null ? "$0.00" : `$${Number(v).toFixed(2)}`);
const lineName = (it: { name?: unknown; modifiers?: unknown }) => {
  const mods = Array.isArray(it.modifiers) ? it.modifiers.filter((m) => typeof m === "string" && m) : [];
  return `${String(it.name ?? "?")}${mods.length ? ` (${mods.join(", ")})` : ""}`;
};

/**
 * What changed between the stored order and the updated one, in short ASCII
 * lines for the top of the UPDATED ticket and the tablet push: items added
 * (+) and removed (-), then the tip, the payment and the total when they
 * moved. Items are compared by their printed line (name with quantity, plus
 * options), so "2x Cheese" -> "3x Cheese" reads as - 2x Cheese / + 3x Cheese.
 */
export function orderChangeSummary(before: Record<string, any>, after: Record<string, any>, max = 12): string[] {
  const out: string[] = [];
  const left = (Array.isArray(before.items) ? before.items : []).map(lineName);
  const right = (Array.isArray(after.items) ? after.items : []).map(lineName);
  const remaining = [...right];
  for (const l of left) {
    const i = remaining.indexOf(l);
    if (i >= 0) remaining.splice(i, 1);
    else out.push(`- ${l}`);
  }
  for (const r of remaining) out.push(`+ ${r}`);
  if ((before.notes ?? "") !== (after.notes ?? "")) out.push(after.notes ? `NOTE: ${after.notes}` : "NOTE removed");
  const moved = (a: unknown, b: unknown) => Math.abs(Number(a ?? 0) - Number(b ?? 0)) >= 0.005;
  if (moved(before.tip, after.tip)) out.push(`TIP ${money2(before.tip)} -> ${money2(after.tip)}`);
  if ((before.payment_type ?? "") !== (after.payment_type ?? "") && after.payment_type) out.push(`PAYMENT: ${after.payment_type}`);
  if (moved(before.customer_total, after.customer_total)) out.push(`TOTAL ${money2(before.customer_total)} -> ${money2(after.customer_total)}`);
  if (out.length > max) return [...out.slice(0, max - 1), `...and ${out.length - (max - 1)} more change(s)`];
  return out;
}
