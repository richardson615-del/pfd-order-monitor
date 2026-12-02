"use client";

import { Order } from "@/lib/types";
import { orderChangeBanner } from "@/lib/order-change-banner";
import { timeLabel } from "@/lib/local-day";

/**
 * ZS1 (2026-12-02): the order's items, options or due time changed in
 * Zuppler while the kitchen still has it. A bar, "Order changed 6:42 PM",
 * with the first lines of what changed (the UPDATED slip has the rest),
 * until somebody taps it (PATCH { change_seen: true }, which clears it on
 * every screen at the restaurant and stops the ring). The card and the
 * ticket already show the new order - they read the same columns.
 *
 * Renders nothing for an unchanged order, a settled one, or a money-only
 * change. Styled like the ED3 customer bar.
 */
export default function OrderChangedBanner({
  order,
  timezone,
  onSeen,
}: {
  order: Order;
  timezone?: string | null;
  onSeen?: (order: Order) => void;
}) {
  const banner = orderChangeBanner(order);
  if (!banner) return null;
  const what = banner.lines.length ? ` · ${banner.lines.join(" · ")}` : "";
  return (
    <button
      type="button"
      className="customer-changed order-changed"
      role="status"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onSeen?.(order);
      }}
    >
      <span className="customer-changed-text">
        Order changed <span className="num">{timeLabel(banner.at, timezone)}</span>
        {what}
      </span>
      <span className="customer-changed-ok">Tap when seen</span>
    </button>
  );
}
