/**
 * PFD order -> the POS (W1/W2). Pure: no network, no database.
 *
 * Square rules this follows (developer.squareup.com, read 2026-12-17; cited in
 * docs/reference/square-orders.md):
 *  - An order with a fulfillment shows in Square POS / Order Manager only once
 *    it is fully paid, so every push records one EXTERNAL payment for the whole
 *    total ("Premium Food Delivery").
 *  - A DELIVERY fulfillment created through the API never reaches Order
 *    Manager. A PFD driver collects every order anyway, so every push is a
 *    PICKUP fulfillment, with the customer and "PFD driver picks up" in the note.
 *  - No catalog mapping in v1: ad-hoc lines (name, quantity, base price).
 */

export interface PosOrderRow {
  id: string;
  order_number: string | null;
  ticket_no?: string | number | null;
  source: string;
  order_type: string | null;
  due_time: string | null;
  received_at: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  items: { name: string; price: string | null; modifiers: string[] }[] | null;
  line_items: { name: string; quantity: number; item_total: number | null }[] | null;
  items_total: number | null;
  tax: number | null;
  notes: string | null;
}

export interface PosLine {
  name: string;
  quantity: number;
  unitCents: number;
  modifiers: string[];
}

export interface PosOrder {
  reference: string; // what the kitchen sees as the order number
  lines: PosLine[];
  taxCents: number;
  pickupAt: string; // ISO
  asap: boolean;
  recipientName: string;
  recipientPhone: string | null;
  note: string;
  warnings: string[];
}

const cents = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) : 0);

function priceCents(p: string | null | undefined): number | null {
  if (!p) return null;
  const n = Number(String(p).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/**
 * The lines. line_items (Zuppler's extended totals) win when present; their
 * modifiers come from `items` only when the two lists line up one to one. A
 * line whose total does not divide evenly by its quantity goes as quantity 1
 * named "3x Wings" so the money stays exact.
 */
export function posLines(row: Pick<PosOrderRow, "items" | "line_items">, warnings: string[] = []): PosLine[] {
  const items = Array.isArray(row.items) ? row.items : [];
  const li = Array.isArray(row.line_items) ? row.line_items.filter((l) => l && typeof l.name === "string") : [];
  if (li.length) {
    const aligned = items.length === li.length;
    return li.map((l, i) => {
      const qty = Math.max(1, Math.round(Number(l.quantity) || 1));
      const total = cents(l.item_total);
      const mods = aligned ? (items[i]?.modifiers ?? []).filter(Boolean) : [];
      if (total % qty === 0) return { name: l.name.trim() || "Item", quantity: qty, unitCents: total / qty, modifiers: mods };
      return { name: `${qty}x ${l.name.trim() || "Item"}`, quantity: 1, unitCents: total, modifiers: mods };
    });
  }
  return items.map((it) => {
    const p = priceCents(it.price);
    if (p == null) warnings.push(`"${it.name}" had no price; sent at $0.00`);
    return { name: (it.name ?? "").trim() || "Item", quantity: 1, unitCents: p ?? 0, modifiers: (it.modifiers ?? []).filter(Boolean) };
  });
}

/** What goes to the POS for one order. `now` decides ASAP vs scheduled. */
export function toPosOrder(row: PosOrderRow, now: Date = new Date()): PosOrder {
  const warnings: string[] = [];
  const lines = posLines(row, warnings);
  const due = row.due_time ? new Date(row.due_time) : null;
  const dueOk = due && Number.isFinite(due.getTime());
  const asap = !dueOk || due!.getTime() <= now.getTime() + 20 * 60 * 1000;
  const pickupAt = (asap ? new Date(now.getTime() + 15 * 60 * 1000) : due!).toISOString();
  const ref = String(row.ticket_no ?? row.order_number ?? row.id.slice(0, 8));
  const delivery = row.order_type === "delivery";
  const noteParts = [
    `PFD order #${ref}`,
    delivery ? "PFD driver picks up - delivery" : "Customer pickup",
    "PAID by Premium Food Delivery - do not charge",
    row.notes?.trim() ? `Note: ${row.notes.trim()}` : null,
  ].filter(Boolean);
  if (!lines.length) warnings.push("order has no items");
  return {
    reference: ref,
    lines,
    taxCents: Math.max(0, cents(row.tax)),
    pickupAt,
    asap,
    recipientName: (delivery ? `PFD driver - ${row.customer_name ?? "customer"}` : row.customer_name ?? "PFD customer").slice(0, 255),
    recipientPhone: delivery ? null : row.customer_phone,
    note: noteParts.join(" | ").slice(0, 500),
    warnings,
  };
}

/** Square's 1% on orders paid outside Square (W2): recorded, never charged by PFD. */
export function squareOutsideFeeCents(totalCents: number): number {
  return Math.round(totalCents * 0.01);
}

/** Which orders go to the POS. Pure (W1 fan-out chooser). */
export function shouldPushToPos(
  order: { source: string; status?: string | null },
  conn: { status: string; skip_zuppler_orders: boolean } | null
): { push: boolean; reason: string } {
  if (!conn) return { push: false, reason: "no POS connection" };
  if (conn.status !== "connected") return { push: false, reason: `POS ${conn.status}` };
  if (order.source === "test") return { push: false, reason: "test orders stay off the POS" };
  if (order.source === "remake") return { push: false, reason: "a remake is free and stays off the POS" };
  if (order.source === "zuppler" && conn.skip_zuppler_orders) return { push: false, reason: "Zuppler sends its own orders to this POS" };
  if (order.status === "cancelled") return { push: false, reason: "order cancelled" };
  return { push: true, reason: "ok" };
}

/** Retry classifier: network errors and 5xx/429 retry; any other 4xx does not. */
export function isRetryable(status: number | null): boolean {
  if (status == null) return true;
  return status === 429 || status >= 500;
}

/** Backoff after attempt n (1-based): 1, 2, 4, 8 minutes. Five tries in all. */
export const POS_MAX_ATTEMPTS = 5;
export function backoffMs(attempt: number): number {
  return Math.min(8, 2 ** Math.max(0, attempt - 1)) * 60 * 1000;
}

/** Strips anything token-shaped from text that may be logged or stored. */
export function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, "$1[redacted]")
    .replace(/("?(access_token|refresh_token|client_secret|code)"?\s*[:=]\s*"?)[^",\s}]+/gi, "$1[redacted]")
    .replace(/\bEAAA[A-Za-z0-9_\-]{20,}/g, "[redacted]");
}
