/**
 * ZS1 (2026-12-02, brief docs/briefs/2026-12-01-zuppler-order-change-sync.md
 * §ZS1.5): the tablet's half of a kitchen change - an item, modifier or due
 * time changed in Zuppler while the kitchen still has the order. A bar,
 * "Order changed 6:42 PM", with what changed, and the tablet rings until
 * somebody taps it (PATCH { change_seen: true }). Money-only changes never
 * raise it. No imports, so the order screen can use it without pulling server
 * code into the browser.
 */
export interface OrderChangeRow {
  order_changed_at?: string | null;
  order_change_seen_at?: string | null;
  order_change_summary?: string[] | null;
  status?: string | null;
  cancelled_at?: string | null;
}

/**
 * Whether the bar shows (and the tablet rings): the order changed, it is
 * still open, and nobody at the restaurant has tapped the bar since. Reads
 * the row only, so every screen at the restaurant agrees; a row from before
 * migration 075 never shows one.
 */
export function orderChangeBanner(o: OrderChangeRow): { at: string; lines: string[] } | null {
  if (!o.order_changed_at) return null;
  if (o.cancelled_at || o.status === "cancelled" || o.status === "completed") return null;
  const at = Date.parse(o.order_changed_at);
  if (Number.isNaN(at)) return null;
  const seen = o.order_change_seen_at ? Date.parse(o.order_change_seen_at) : NaN;
  if (!Number.isNaN(seen) && seen >= at) return null;
  const lines = (o.order_change_summary ?? []).filter((l): l is string => typeof l === "string" && l.length > 0).slice(0, 4);
  return { at: o.order_changed_at, lines };
}

/** Open orders with a change nobody has tapped yet - the tablet rings while this is non-empty. */
export function unseenChanges<T extends OrderChangeRow>(orders: readonly T[]): T[] {
  return orders.filter((o) => orderChangeBanner(o) !== null);
}
