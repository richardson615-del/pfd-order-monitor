/** 'cancelled' arrived with migration 004 and was never added here. */
export type OrderStatus = "new" | "opened" | "completed" | "printed" | "cancelled";

export interface OrderItem {
  name: string;
  price: string | null;
  modifiers: string[];
}

/**
 * Where the order came from. Staff need this operationally and for disputes -
 * "which platform was this on?" is the first question asked about a wrong
 * order, and until now the answer was stored and never shown.
 */
export type OrderSource = "email" | "zuppler" | "test" | "phone" | "ezcater" | "ubereats" | "doordash" | "remake";

export interface Order {
  id: string;
  restaurant_id: string;
  source: OrderSource | null;
  order_number: string;
  /** 059: plain per-restaurant number from 2026-11-12; show displayOrderNo(order). */
  ticket_no?: number | null;
  ticket_restaurant_name: string | null;
  order_type: "pickup" | "delivery" | null;
  due_time: string | null;
  /** 061: held off the tablet until this time (an advance order); null = not held. */
  kitchen_hold_until?: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_address: string | null;
  items: OrderItem[];
  items_total: number | null;
  tax: number | null;
  service_fee: number | null;
  delivery_fee: number | null;
  /** Customer tip - the driver's money. */
  tip: number | null;
  /** Promotional discount. Reduces the total; not part of the component sum. */
  discount: number | null;
  /** Discounts with promo codes (migration 046): [{discount_id, title, promocode, amount}]. Zuppler only; absent before 046. */
  discounts?: { discount_id: string | null; title: string | null; promocode: string | null; amount: number | null }[] | null;
  /** Card surcharge on a phone order (migration 042). Absent before it. */
  surcharge?: number | null;
  customer_total: number | null;
  payment_type: string | null;
  /** Gate codes, allergies, delivery instructions. Printed in the NOTE box. */
  notes: string | null;
  /**
   * The original order EMAIL, when the order came from one. Null for every
   * webhook order - migration 002 dropped the NOT NULL for exactly that
   * reason - so nothing may render this as the primary view of an order.
   */
  raw_html: string | null;
  status: OrderStatus;
  received_at: string;
  /**
   * When someone at the restaurant explicitly accepted the order.
   *
   * Null means the alert is still sounding. Deliberately not the same thing as
   * opened_at: opening is a tap, and happens on a glance or a mis-tap;
   * accepting is somebody agreeing to make the food.
   */
  accepted_at: string | null;
  /** PA5 (055): the minutes the kitchen chose at Accept (1-180); null on older orders. */
  ready_minutes?: number | null;
  /** PA5: when the kitchen said the food would be ready - accepted_at + ready_minutes, moved by "Running late". */
  ready_by?: string | null;
  /** PA5: when somebody tapped READY. Set once. Not completed: the food is on the pass, waiting to go. */
  ready_at?: string | null;
  opened_at: string | null;
  completed_at: string | null;
  printed_at: string | null;
  /** Set when the order was cancelled upstream. The food must not be made. */
  cancelled_at: string | null;
  /**
   * Moves on every write (migration 039 trigger). The tablet's poll asks
   * for rows past the newest one it has seen. Optional: a row read before
   * the migration ran, or a fixture, may not carry it.
   */
  updated_at?: string | null;
  /** 069 (ED3): when dispatch last changed the customer details from the CRM; null = never. */
  customer_changed_at?: string | null;
  /** 069: which ones - customer_name, customer_phone, delivery_address, delivery_notes. */
  customer_changed_fields?: string[] | null;
  /** 069: when somebody at the restaurant tapped the "Customer details changed" banner. */
  customer_change_seen_at?: string | null;
  /** 075 (ZS1): an item, option or due-time change reached the kitchen at this time; null = never. */
  order_changed_at?: string | null;
  /** 075: the lines the UPDATED slip led with. */
  order_change_summary?: string[] | null;
  /** 075: when somebody at the restaurant tapped the "Order changed" bar. */
  order_change_seen_at?: string | null;
  /** 075: newest revision number (0 = never changed). */
  revision?: number | null;
}
