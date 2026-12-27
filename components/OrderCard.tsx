"use client";

import Link from "next/link";
import { Order } from "@/lib/types";
import { ageClass, dueLabel, elapsedLabel, isScheduled, itemLines, orderFlag } from "@/lib/order-display";
import { countdown, isUnaccepted } from "@/lib/countdown";
import { RUNNING_LATE_STEPS, isReady, readyChoices, runningLateMinutes } from "@/lib/ready-timer";
import { displayOrderNo } from "@/lib/order-label";
import { centsLabel, restaurantSaleCents } from "@/lib/sales";
import CustomerChangedBanner from "./CustomerChangedBanner";
import OrderChangedBanner from "./OrderChangedBanner";
import { isRemakeOrder } from "@/lib/order-source";

/**
 * One order in the kitchen list.
 *
 * Reads the same in both display modes - what changes between kitchen and
 * standard is size and how loudly age is signalled, never which facts are on
 * screen. The CSS does that; this decides what is true.
 *
 * Number, pickup/delivery, the pill, the timer, the customer, the total, and
 * what they ordered: every item with every option and item note under it
 * (HP1, Ticket #1909 - it used to be one line of three names, and the
 * options were a tap away on the ticket). Nothing else. Where the order came
 * from is exactly the kind of thing that does not go here: the restaurant
 * does not care and cannot act on it. The one exception is a TEST order,
 * which says so quietly so nobody cooks it.
 *
 * The pill (I3, Nick 2026-09-17): NEW with an ACCEPT button until somebody
 * taps it; then the countdown - calm, amber under five minutes, red and
 * counting up past zero. The timer on the right always counts up from
 * arrival; the countdown is the promise, the timer is the truth.
 *
 * PA5 (Matt 2026-10-26): Accept says how long - the quick picks (the
 * restaurant's target highlighted, and the big Accept button uses it); an
 * accepted order gets a big READY button, separate from COMPLETE on the
 * ticket, and "Running late" +5 / +10. Ready shows READY in the pill.
 *
 * SC1 (Nick 2026-10-29): an order due more than two hours out is SCHEDULED -
 * a calm "Scheduled" pill and "Due Tomorrow 11:30 AM" where the age would
 * be, a plain Accept (it acknowledges; there is nothing to time yet) and no
 * Ready or +5 / +10. Two hours before it is due it is an ordinary card.
 *
 * ED3 (2026-11-28): dispatch changed the customer's details in the CRM -
 * a yellow "Customer details changed <time>" bar on top of the card until
 * somebody taps it. The card itself already shows the new details.
 *
 * `now` is passed in rather than read here so every card on the screen agrees
 * about the time, and so the timers move when the dashboard ticks instead of
 * only when the data changes.
 */
export default function OrderCard({
  order,
  now,
  timezone,
  prepMinutes,
  acceptMinutes,
  onAccept,
  onReady,
  onRetime,
  onPickedUp,
  onCustomerSeen,
  onChangeSeen,
}: {
  order: Order;
  now: number;
  timezone?: string | null;
  prepMinutes: number;
  /** BT1: what Accept pre-selects, default + any busy boost. The prep target when not given. */
  acceptMinutes?: number;
  onAccept?: (order: Order, minutes?: number) => void;
  onReady?: (order: Order) => void;
  onRetime?: (order: Order, minutes: number) => void;
  /** 2026-11-09 (Matt): a pickup order the customer collected - Picked up on the card ends it. Deliveries end when the driver picks up (CRM picked_up). */
  onPickedUp?: (order: Order) => void;
  /** ED3: the "Customer details changed" bar was tapped. */
  onCustomerSeen?: (order: Order) => void;
  /** ZS1: the "Order changed" bar was tapped (stops the ring). */
  onChangeSeen?: (order: Order) => void;
}) {
  const preselected = acceptMinutes ?? prepMinutes;
  const flag = orderFlag(order);
  const cd = countdown(order, prepMinutes, now);
  const waiting = isUnaccepted(order);
  const ready = isReady(order);
  const scheduled = isScheduled(order, now);
  const cooking = !waiting && !ready && !scheduled && cd !== null;
  const stop = (e: { preventDefault(): void; stopPropagation(): void }) => {
    e.preventDefault();
    e.stopPropagation();
  };
  // An accepted order's rail follows its countdown, not its age: it has been
  // taken, and what matters now is the promise.
  const tone = cd ? `age-${cd.phase === "calm" ? "calm" : cd.phase === "amber" ? "warn" : "late"}` : ageClass(order, now);
  const items = itemLines(order.items);
  const pickupDone = order.order_type !== "delivery" && !waiting && !scheduled && order.status !== "completed" && order.status !== "cancelled";

  return (
    <div
      className={`card ${tone}${order.status === "cancelled" ? " cancelled" : ""}${waiting ? " unopened" : ""}${cd ? ` counting ${cd.phase}` : ""}${scheduled ? " scheduled" : ""}`}
    >
      <OrderChangedBanner order={order} timezone={timezone} onSeen={onChangeSeen} />
      <CustomerChangedBanner order={order} timezone={timezone} onSeen={onCustomerSeen} />
      <Link href={`/order/${order.id}`} className="card-body">
        <div className="card-top">
          <span className="card-no num">#{displayOrderNo(order)}</span>
          <span className="card-type">
            {order.order_type === "delivery" ? "Delivery" : "Pickup"}
          </span>
          {scheduled ? (
            <span className="card-flag scheduled">Scheduled</span>
          ) : ready && order.status !== "completed" && order.status !== "cancelled" ? (
            <span className="card-flag ready">Ready</span>
          ) : cd ? (
            <span className={`card-flag countdown ${cd.phase} num`} aria-label={cd.phase === "over" ? `${cd.label}` : `${cd.label} left`}>
              {cd.label}
            </span>
          ) : (
            flag && <span className={`card-flag ${flag.tone}`}>{flag.label}</span>
          )}
          {scheduled ? (
            <span className="card-age card-due num">Due {dueLabel(order.due_time, now, timezone)}</span>
          ) : (
            <span className="card-age num">{elapsedLabel(order, now)}</span>
          )}
        </div>

        <div className="card-who">
          <span className="card-name">{order.customer_name || "Customer"}</span>
          {/* RS2: the restaurant's own sale, not what the customer paid. */}
          {restaurantSaleCents(order) != null && <span className="card-total num">{centsLabel(restaurantSaleCents(order)!)}</span>}
        </div>

        {(items.length > 0 || order.source === "test") && (
          <div className="card-items">
            {/* HP1 (Ticket #1909): every item and every option under it, on the card itself. */}
            {items.map((it, i) => (
              <div key={i} className="card-item">
                <span className="card-item-name">{it.name}</span>
                {it.modifiers.length > 0 && (
                  <ul className="card-mods">
                    {it.modifiers.map((m, j) => (
                      <li key={j}>{m}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
            {order.source === "test" && <span className="card-test">Test — do not make</span>}
            {isRemakeOrder(order) && <span className="card-remake">Remake — no charge</span>}
          </div>
        )}
      </Link>

      {waiting && onAccept && (
        <>
          <button
            type="button"
            className="btn card-accept"
            onClick={(e) => {
              stop(e);
              onAccept(order);
            }}
          >
            {/* SC1: a scheduled order is acknowledged, not timed - no minutes. */}
            {scheduled ? "Accept" : <>Accept · {preselected} min</>}
          </button>
          {!scheduled && <div className="card-minutes" role="group" aria-label="Ready in how many minutes">
            <span className="card-minutes-label">Ready in</span>
            {readyChoices(preselected).map((m) => (
              <button
                key={m}
                type="button"
                className={`btn small card-minute num${m === preselected ? " default" : ""}`}
                onClick={(e) => {
                  stop(e);
                  onAccept(order, m);
                }}
              >
                {m}
              </button>
            ))}
          </div>}
        </>
      )}

      {cooking && onReady && (
        <div className="card-ready-row">
          <button
            type="button"
            className="btn card-ready"
            onClick={(e) => {
              stop(e);
              onReady(order);
            }}
          >
            Ready
          </button>
          {onRetime &&
            RUNNING_LATE_STEPS.map((add) => {
              const minutes = runningLateMinutes(order, add, prepMinutes, now);
              return minutes === null ? null : (
                <button
                  key={add}
                  type="button"
                  className="btn small card-late num"
                  aria-label={`Running late, add ${add} minutes`}
                  onClick={(e) => {
                    stop(e);
                    onRetime(order, minutes);
                  }}
                >
                  +{add}
                </button>
              );
            })}
        </div>
      )}

      {pickupDone && onPickedUp && (
        <button
          type="button"
          className="btn card-pickedup"
          onClick={(e) => {
            stop(e);
            onPickedUp(order);
          }}
        >
          Picked up
        </button>
      )}
    </div>
  );
}
