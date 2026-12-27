import Link from "next/link";
import { Order } from "@/lib/types";
import { timeLabel } from "@/lib/local-day";
import { prepTimeLabel } from "@/lib/countdown";
import { displayOrderNo } from "@/lib/order-label";
import { centsLabel, restaurantSaleCents } from "@/lib/sales";
import { isRemakeOrder } from "@/lib/order-source";

/**
 * One row in Completed, or under a day in Past week.
 *
 * Quieter than a kitchen card on purpose: nothing here is owed. A dot for
 * the state, the number, who and what kind, the total, and when it was
 * done - with the real prep time when Accept was tapped (I3). A cancelled
 * order is in the list - struck through, red dot - so that a ticket
 * somebody remembers seeing does not simply vanish. An order that was
 * never marked Complete (it aged out at midnight) says so; it is not
 * dressed up as completed.
 *
 * Tap opens the ticket read-only: Print again works, Complete is gone.
 */
export type CompletedRowOrder = Pick<
  Order,
  "id" | "order_number" | "ticket_no" | "order_type" | "customer_name" | "customer_total" | "items_total" | "discount" | "status" | "source" | "received_at" | "completed_at" | "cancelled_at"
> & { accepted_at?: string | null };

export default function CompletedRow({
  order,
  timezone,
}: {
  order: CompletedRowOrder;
  timezone: string | null | undefined;
}) {
  const state =
    order.status === "cancelled" ? "cancelled" : order.status === "completed" ? "done" : "open";
  // "Accepted 6:02 · Done 6:19 (17 min)" - the real prep time, when the
  // order was accepted (I3). An order completed without Accept (the old
  // flow, or a tap straight to Complete) just says when it was done.
  const prep = prepTimeLabel(order.accepted_at, order.completed_at);
  const when =
    state === "done"
      ? order.accepted_at && prep
        ? `Accepted ${timeLabel(order.accepted_at, timezone)} · Done ${timeLabel(order.completed_at ?? order.received_at, timezone)} (${prep})`
        : `Done ${timeLabel(order.completed_at ?? order.received_at, timezone)}`
      : state === "cancelled"
        ? `Cancelled ${timeLabel(order.cancelled_at ?? order.received_at, timezone)}`
        : "Not marked complete";

  return (
    <Link href={`/order/${order.id}`} className={`done-row ${state}`}>
      <span className="done-dot" aria-hidden="true" />
      <span className="done-no num">#{displayOrderNo(order)}</span>
      <span className="done-who">
        <span className="done-name">{order.customer_name || "Customer"}</span>
        <span className="done-kind">
          {order.order_type === "delivery" ? "Delivery" : "Pickup"}
          {order.source === "test" ? " · Test" : isRemakeOrder(order) ? " · Remake" : ""}
        </span>
      </span>
      {/* RS2: the restaurant's own sale, not what the customer paid. */}
      {restaurantSaleCents(order) != null && <span className="done-total num">{centsLabel(restaurantSaleCents(order)!)}</span>}
      <span className="done-when num">{when}</span>
    </Link>
  );
}
