import { DEFAULT_ADVANCE_HOLD_MINUTES, advanceWindowMinutes } from "./advance-order";

/**
 * ZP3: an order the API poller finds long after it was placed.
 *
 * When Zuppler's search comes back after an outage, the poller reads the last
 * 24 h. An order in it that neither the webhook nor the email delivered would
 * print and ring as if it had just been placed. Such an order is stored (the
 * books need it) but not sent: no paper, no PC email, no POS, no tablet or app
 * alert. A person decides (the health issue in lib/zuppler-health.ts), and
 * Resend or Send to kitchen sends it.
 *
 * An order whose normal kitchen time (due minus 60 / 90 / 120 min,
 * lib/advance-order.ts) is still ahead is not late, however long ago it was
 * placed: it is held and released exactly like any advance order.
 *
 * Only the poller passes a guard. The webhook, the order email, phone orders
 * and ezCater are unchanged.
 *
 * The mark is kitchen_hold_until (061) set to the year 9999, "held until a
 * person sends it": the tablet and Partner app already hide a held order, and
 * no new column has to exist before this code runs. Pure.
 */

export const DEFAULT_LATE_ORDER_MINUTES = 90;
export const LATE_ORDER_SETTING = "zuppler_late_order_minutes";
export const REVIEW_HOLD_UNTIL = "9999-12-31T00:00:00.000Z";
/** Anything from here on is the mark; no real release time is. */
export const REVIEW_HOLD_FLOOR = "9000-01-01T00:00:00.000Z";

export interface LateGuard {
  /** Minutes after placing. 0 = guard off. */
  maxAgeMinutes: number;
  /** When the poller last saw this order still unpaid: the kitchen couldn't have had it before then. */
  notReadyAt?: string | null;
}

/** bridge_settings.zuppler_late_order_minutes. Missing or unreadable = 90; 0 = off. */
export function parseLateOrderMinutes(v: unknown): number {
  const s = String(v ?? "").trim();
  const n = s === "" ? NaN : Number(s);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_LATE_ORDER_MINUTES;
}

/** True when this order must wait for a person. An unreadable placed time is not late: any doubt sends the order. */
export function isLateFirstSeen(args: {
  guard: LateGuard;
  now: number;
  placedAt: string | null | undefined;
  dueTime: string | null | undefined;
  customerTotal?: number | string | null;
  /** advanceHoldMinutes(). With the hold switched off (0) the default window still tells a future order from an old one. */
  windowMinutes: number;
}): boolean {
  if (args.guard.maxAgeMinutes <= 0) return false;
  const placed = args.placedAt ? Date.parse(args.placedAt) : NaN;
  if (!Number.isFinite(placed)) return false;
  const due = args.dueTime ? Date.parse(args.dueTime) : NaN;
  const window = advanceWindowMinutes(args.customerTotal, args.windowMinutes || DEFAULT_ADVANCE_HOLD_MINUTES);
  if (Number.isFinite(due) && due - window * 60_000 > args.now) return false;
  const unpaid = args.guard.notReadyAt ? Date.parse(args.guard.notReadyAt) : NaN;
  const since = Number.isFinite(unpaid) ? Math.max(placed, unpaid) : placed;
  return args.now - since > args.guard.maxAgeMinutes * 60_000;
}

/** Is this order waiting for a person to send it? */
export function heldForReview(o: { kitchen_hold_until?: string | null } | null | undefined): boolean {
  const t = o?.kitchen_hold_until ? Date.parse(o.kitchen_hold_until) : NaN;
  return Number.isFinite(t) && t >= Date.parse(REVIEW_HOLD_FLOOR);
}
