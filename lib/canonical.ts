import { advanceHoldDecision, advanceHoldMinutes, type AdvanceHoldDecision } from "./advance-hold";
import { displayOrderNo } from "./order-label";
import { supabaseAdmin } from "./supabase-server";
import { notifyRestaurant, type PushResult } from "./push";
import { enqueuePosPush } from "./pos/connections";
import { pushToRestaurantApps } from "./partner-push";
import { resolveFooter } from "./footer-engine";
import { emailSkipReason } from "./email-routing";
import { keepCrmCustomerEdits } from "./customer-update";
import type { DetectedVia } from "./order-revisions";

/**
 * The canonical order: the single contract every ingestion source must
 * produce. The email parser and the Zuppler webhook both map into this,
 * and everything downstream (dashboard, push, printing) only ever sees
 * this shape. Adding a new order source = writing one mapper to this type.
 */
/** ZA1 (071): which path created an order row. */
export type FirstSeenVia = "api" | "webhook" | "email" | "sweep" | "backfill";

export interface CanonicalOrderInput {
  /** "test" is a real source in the database (migration 006) - a CRM-issued
   *  test print. It never reaches ingestOrder today, since test prints insert
   *  directly, but the type should not claim otherwise. "phone" (migration
   *  042) is an order a dispatcher took in the CRM and posted here (O1).
   *  "ezcater" (migration 050) is a stored ezCater order promoted into the
   *  kitchen by lib/ezcater-promote.ts. "ubereats" (migration 053) is an
   *  Uber Eats Marketplace order the CRM relays through POST /api/crm/orders.
   *  "remake" (migration 084) is food made again for free (lib/order-source.ts). */
  source: "email" | "zuppler" | "test" | "phone" | "ezcater" | "ubereats" | "doordash" | "remake";
  /** The source system's own id (Gmail message id, Zuppler order uuid, the
   *  CRM's phone_orders id). With `source`, the idempotency key. */
  externalId: string;
  restaurantId: string;
  /** Monitored inbox the order came from - email source only. */
  inboxId?: string | null;

  orderNumber: string;
  ticketRestaurantName?: string | null;
  /**
   * When the ORDER was placed, per the source system. Omit and the row falls
   * back to now(). Without this a replayed or backfilled order looks like it
   * arrived when we happened to ingest it - which on a ticket reads as a due
   * time before the order existed.
   */
  receivedAt?: string | null;
  /** AR2 (070): when the order email reached PFD's inbox (Gmail internalDate) - the Gmail poll only. Never replaces receivedAt. */
  emailReceivedAt?: string | null;
  /** ZA1 (071): the path that created the row - written on insert only, never on an update. */
  firstSeenVia?: FirstSeenVia | null;
  /** AR2 (070): when the email itself says the order was placed, when it says. */
  placedAtSource?: string | null;
  orderType?: "pickup" | "delivery" | null;
  dueTime?: string | null; // ISO timestamp
  customerName?: string | null;
  customerPhone?: string | null;
  /** Additive, 2026-09-19: Zuppler's own GraphQL query already requests customer.email (see zuppler-mapper.ts's LOAD_ORDER_QUERY) -- it was arriving on every order, unread, sitting only in raw_payload. This field is the fix; nothing else in the mapping changes. */
  customerEmail?: string | null;
  customerAddress?: string | null;
  items: { name: string; price: string | null; modifiers: string[] }[];
  /**
   * Additive, 2026-09-24 (prs-crm QUEUE row 66): the same cart lines as
   * `items`, but structured for reporting rather than printing - quantity as
   * a number, the extended total in dollars, Zuppler's category and ids.
   * `items` folds quantity into the name ("2x Cheeseburger") and money into
   * a string, which is right for a ticket and useless for "top item".
   * Zuppler only; null for every other source.
   */
  lineItems?: LineItem[] | null;
  /** ZE1: read without Zuppler's adjustments, so `items` / `lineItems` may lack an added charge. An order we hold keeps its lines. */
  linesPartial?: boolean;
  /**
   * Additive, 2026-10-02 (migration 046, prs-crm marketing engine): the
   * order's discounts with their promo codes, from carts[].discounts. Zuppler
   * only; [] = no discount, null for every other source.
   */
  discounts?: OrderDiscount[] | null;
  itemsTotal?: number | null;
  tax?: number | null;
  serviceFee?: number | null;
  /** Delivery charge, separate from serviceFee. */
  deliveryFee?: number | null;
  /** Customer tip - the driver's money. Printed on the ticket. */
  tip?: number | null;
  /** Promotional discount. Reduces the total; not part of the component sum. */
  discount?: number | null;
  /** Card surcharge on a phone order (migration 042). PFD's revenue, not the
   *  restaurant's sales; part of the total the customer paid, so it counts
   *  in the component sum. Null for every other source. */
  surcharge?: number | null;
  /** ezCater orders only (migration 050): what ezCater kept - customer total
   *  less catererTotalDue. The CRM takes it off PFD's side. Not part of the
   *  component sum: the customer paid it inside the total. */
  ezcaterFee?: number | null;
  /** Tax already inside subtotal. Recorded, never added when reconciling. */
  includedTax?: number | null;
  /** Zuppler's "hidden" total. Zero everywhere so far; captured regardless. */
  hiddenFee?: number | null;
  /** Zuppler channel the order arrived on - accounting groups by this. */
  channelId?: string | null;
  customerTotal?: number | null;
  paymentType?: string | null;
  /** Free-text order/customer notes - printed in the ticket NOTE box. */
  notes?: string | null;

  /** Original HTML email body - email source only. */
  rawHtml?: string | null;
  /** Original webhook/API payload - API sources only. */
  rawPayload?: unknown;

  /** ZS1 (075): how this copy of the order reached us - recorded on a revision when it changes an existing order. */
  detectedVia?: DetectedVia | null;
  /** ZS1: who changed the order and why, when the source says (the "Order Updated" email names neither today). */
  changedBy?: string | null;
  changeReason?: string | null;
  /** ZS4: who caused a revision this copy records; 'crm' after a CRM write-back. Default 'zuppler'. */
  revisionSource?: "zuppler" | "crm" | null;
}

/** One structured cart line (orders.line_items, migration 044). Stored snake_case. */
export interface LineItem {
  name: string;
  quantity: number;
  /** Extended total for the line in dollars (quantity x unit, paid options included), as Zuppler computes it. */
  item_total: number | null;
  category: string | null;
  /** Zuppler's own ids, as sent - kept so a renamed item can still be grouped. */
  menu_id: string | null;
  item_id: string | null;
}

/** One discount on an order (orders.discounts, migration 046). Stored snake_case. */
export interface OrderDiscount {
  /** Zuppler's discount id, as sent. */
  discount_id: string | null;
  title: string | null;
  /** The code the customer entered, as Zuppler sends it (e.g. "SHS26"). */
  promocode: string | null;
  /** Dollars, positive: the order's totals.discount when the order has exactly one discount, else null (LoadOrder selects no per-discount amount). */
  amount: number | null;
}

export interface IngestResult {
  status: "created" | "duplicate" | "updated" | "error";
  orderId?: string;
  error?: string;
}

/** Fields an upstream source may legitimately revise after an order exists. */
const MUTABLE_FIELDS = [
  "order_type", "due_time", "customer_name", "customer_phone", "customer_email",
  "customer_address", "items", "line_items", "discounts", "items_total", "tax", "service_fee",
  "delivery_fee", "tip", "discount", "surcharge", "included_tax", "hidden_fee",
  "customer_total", "payment_type", "notes",
] as const;

/**
 * total - (subtotal + tax + service + delivery + tip + surcharge - discount)
 *
 * Zero when every money field is captured. Anything else means one is not -
 * and the whole reason this is computed at ingest rather than in a report is
 * that a report is written months later by someone who assumes the columns
 * are complete.
 *
 * includedTax is deliberately excluded: it is tax already inside subtotal, so
 * adding it would double-count. hidden is excluded for the same reason until
 * an order appears where it is non-zero and its meaning can be established.
 */
export function moneyVariance(input: {
  itemsTotal?: number | null; tax?: number | null; serviceFee?: number | null;
  deliveryFee?: number | null; tip?: number | null; discount?: number | null;
  surcharge?: number | null; customerTotal?: number | null;
}): number | null {
  if (input.customerTotal == null) return null;
  const n = (v: unknown) => Number(v ?? 0);
  const components =
    n(input.itemsTotal) + n(input.tax) + n(input.serviceFee) +
    n(input.deliveryFee) + n(input.tip) + n(input.surcharge) - n(input.discount);
  return Math.round((Number(input.customerTotal) - components) * 100) / 100;
}

/** ZS1: cents to cents - two amounts are the same when they round to the same cent. */
const toCents = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100));
const sameMoney = (a: unknown, b: unknown) => toCents(a) === toCents(b);

/**
 * JSON with object keys sorted at every level. Postgres `jsonb` does not keep
 * key order (it stores shorter keys first), so the stored items / line_items
 * / discounts come back with their keys reordered: `{name, quantity,
 * item_total, category, menu_id, item_id}` reads back as `{name, item_id,
 * menu_id, category, quantity, item_total}`. A plain JSON.stringify compare
 * then saw a "change" on every re-read and ZS1 wrote a revision for each one
 * (12-15 a day on ordinary orders, 2026-12-02). Array order still counts.
 */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableJson(x))).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v as Record<string, unknown>).filter((k) => (v as any)[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson((v as any)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * Diffs an existing order against a freshly mapped one.
 *
 * Zuppler amends orders after the fact - a tip going from $0.00 to $11.37 is
 * a real example, and that is the driver's money. Treating the second webhook
 * purely as a duplicate silently keeps the stale figures, so reconciliation
 * and the dashboard would disagree with what the customer was charged.
 *
 * Returns only the columns that actually changed, or null when nothing did,
 * so an unchanged re-delivery stays a cheap no-op.
 */
export function orderUpdateFields(
  existing: Record<string, any>,
  next: Record<string, any>
): Record<string, unknown> | null {
  const changes: Record<string, unknown> = {};
  for (const key of MUTABLE_FIELDS) {
    if (!(key in next)) continue;
    const to = next[key];
    // Never overwrite real data with nothing - a sparser re-delivery should
    // not erase an address or an itemisation we already have.
    if (to == null || to === "") continue;
    const from = existing[key];

    if (key === "items" || key === "line_items" || key === "discounts") {
      if (stableJson(from ?? []) !== stableJson(to)) changes[key] = to;
      continue;
    }
    if (["items_total", "tax", "service_fee", "delivery_fee", "tip", "discount",
         "surcharge", "included_tax", "hidden_fee", "customer_total"].includes(key)) {
      if (!sameMoney(from, to)) changes[key] = to;
      continue;
    }
    if (key === "due_time") {
      const a = from ? new Date(from).getTime() : null;
      const b = to ? new Date(to).getTime() : null;
      if (a !== b) changes[key] = to;
      continue;
    }
    if (String(from ?? "") !== String(to)) changes[key] = to;
  }
  return Object.keys(changes).length ? changes : null;
}

/**
 * ZS1: the dedupe read selects EVERY column orderUpdateFields compares, plus
 * what deciding the kitchen notice needs. It used to omit discount,
 * surcharge, included_tax and hidden_fee; Zuppler's money() maps those to 0,
 * not null, so 0 compared against an unread (undefined) value counted as a
 * change on every re-read - every no-op re-read wrote the row and moved
 * updated_at. Pinned by scripts/test-order-revisions.ts.
 */
export const DEDUPE_SELECT =
  "id, restaurant_id, order_number, ticket_no, status, received_at, kitchen_hold_until, order_type, due_time, customer_name, customer_phone, customer_email, customer_address, items, line_items, discounts, items_total, tax, service_fee, delivery_fee, tip, discount, surcharge, included_tax, hidden_fee, customer_total, payment_type, notes";

/** ZS1: the columns a Zuppler revision may change, from a freshly mapped order. */
export function revisableColumns(input: CanonicalOrderInput): Record<string, unknown> {
  return {
    order_type: input.orderType ?? null,
    due_time: input.dueTime ?? null,
    customer_name: input.customerName ?? null,
    customer_phone: input.customerPhone ?? null,
    customer_email: input.customerEmail ?? null,
    customer_address: input.customerAddress ?? null,
    items: input.items,
    line_items: input.lineItems ?? null,
    discounts: input.discounts ?? null,
    items_total: input.itemsTotal ?? null,
    tax: input.tax ?? null,
    service_fee: input.serviceFee ?? null,
    delivery_fee: input.deliveryFee ?? null,
    tip: input.tip ?? null,
    discount: input.discount ?? null,
    surcharge: input.surcharge ?? null,
    included_tax: input.includedTax ?? null,
    hidden_fee: input.hiddenFee ?? null,
    customer_total: input.customerTotal ?? null,
    payment_type: input.paymentType ?? null,
    notes: input.notes ?? null,
  };
}

/** The columns orderUpdateFields compares - DEDUPE_SELECT must read all of them. */
export const COMPARED_FIELDS: readonly string[] = MUTABLE_FIELDS;

/**
 * Single write path for orders from ANY source.
 * De-duplicates, inserts, sends push, and queues print jobs for every
 * active print device at the restaurant.
 */
export async function ingestOrder(
  input: CanonicalOrderInput
): Promise<IngestResult> {
  const admin = supabaseAdmin();

  // --- Dedupe 1: same source, same external id ---
  const { data: existing } = await admin
    .from("orders")
    .select(DEDUPE_SELECT)
    .eq("source", input.source)
    .eq("external_id", input.externalId)
    .maybeSingle();

  if (existing) {
    // Email is immutable - a message never changes once sent, so a repeat is
    // simply a repeat. API sources amend orders, and those revisions matter.
    // A phone order is a repeat too: the CRM retries the same phone_orders
    // id, and the route answers with the row it already has (a changed
    // payload under the same id is refused there, never merged here).
    if (input.source !== "zuppler") {
      return { status: "duplicate", orderId: existing.id };
    }

    const next = revisableColumns(input);
    if (input.linesPartial) {
      delete next.items;
      delete next.line_items;
    }

    // ED3: details dispatch corrected in the CRM are not put back by a revision.
    // Read on its own so the dedupe read above never depends on migration 069.
    const diff = orderUpdateFields(existing, next);
    let changes = diff;
    if (diff && ("customer_name" in diff || "customer_phone" in diff || "customer_address" in diff)) {
      const { data: edited } = await admin.from("orders").select("customer_changed_at").eq("id", existing.id).maybeSingle();
      changes = keepCrmCustomerEdits(edited ?? {}, diff);
    }
    if (!changes) return { status: "duplicate", orderId: existing.id };

    return applyZupplerRevision(existing as Record<string, any>, changes, input);
  }

  // --- Dedupe 2 (cross-source): same restaurant + order number arriving via
  // a DIFFERENT source within the last day. Protects against double prints
  // while both the webhook and the order email are live for a restaurant. ---
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: crossDupe } = await admin
    .from("orders")
    .select("id, source")
    .eq("restaurant_id", input.restaurantId)
    .eq("order_number", input.orderNumber)
    .gte("received_at", oneDayAgo)
    .maybeSingle();
  if (crossDupe && crossDupe.source !== input.source) {
    return { status: "duplicate", orderId: crossDupe.id };
  }

  // A ticket with no restaurant name on it prints as "PFD ORDER", which tells
  // the kitchen nothing. The parser can miss the header (formats change), so
  // fall back to the restaurant we already know this order belongs to. Doing
  // it here covers every source rather than each caller remembering.
  let ticketName = input.ticketRestaurantName ?? null;
  if (!ticketName) {
    const { data: restaurant } = await admin
      .from("restaurants")
      .select("name")
      .eq("id", input.restaurantId)
      .maybeSingle();
    ticketName = restaurant?.name ?? null;
  }

  // Advance orders (CRM Ticket #1429; every restaurant, 60 / 90 / 120 min by
  // size since Matt 2026-11-11): an order placed for later goes to the kitchen
  // at its release time - paper, PC email, and since 061 the tablet and app
  // too (Kayla 2026-11-12) - from the minute cron (lib/advance-hold.ts), or
  // when dispatch presses Send to kitchen. Decided before the insert so the
  // row reaches the tablet already marked held. Any doubt, or any error
  // deciding, sends now.
  let hold: AdvanceHoldDecision = { hold: false, reason: "not decided" };
  try {
    hold = advanceHoldDecision({
      now: Date.now(),
      dueTime: input.dueTime,
      source: input.source,
      customerTotal: input.customerTotal ?? null,
      windowMinutes: advanceHoldMinutes(),
    });
  } catch (err) {
    console.error("advance hold: decision failed, sending now -", err instanceof Error ? err.message : err);
  }

  const { data: inserted, error: insertError } = await admin
    .from("orders")
    .insert({
      source: input.source,
      external_id: input.externalId,
      restaurant_id: input.restaurantId,
      inbox_id: input.inboxId ?? null,
      gmail_message_id: input.source === "email" ? input.externalId : null,
      order_number: input.orderNumber,
      ticket_restaurant_name: ticketName,
      order_type: input.orderType ?? null,
      due_time: input.dueTime ?? null,
      customer_name: input.customerName ?? null,
      customer_phone: input.customerPhone ?? null,
      customer_email: input.customerEmail ?? null,
      customer_address: input.customerAddress ?? null,
      items: input.items,
      line_items: input.lineItems ?? null,
      discounts: input.discounts ?? null,
      items_total: input.itemsTotal ?? null,
      tax: input.tax ?? null,
      service_fee: input.serviceFee ?? null,
      delivery_fee: input.deliveryFee ?? null,
      tip: input.tip ?? null,
      discount: input.discount ?? null,
      surcharge: input.surcharge ?? null,
      ...(input.source === "ezcater" ? { ezcater_fee: input.ezcaterFee ?? null } : {}),
      included_tax: input.includedTax ?? null,
      hidden_fee: input.hiddenFee ?? null,
      channel_id: input.channelId ?? null,
      customer_total: input.customerTotal ?? null,
      money_variance: moneyVariance(input),
      payment_type: input.paymentType ?? null,
      notes: input.notes ?? null,
      raw_html: input.rawHtml ?? null,
      raw_payload: input.rawPayload ?? null,
      // Only override the now() default when the source actually told us.
      ...(input.receivedAt ? { received_at: input.receivedAt } : {}),
      // AR2: only the Gmail poll knows these; every other path leaves them null.
      ...(input.emailReceivedAt ? { email_received_at: input.emailReceivedAt } : {}),
      // ZA1 (071): set once here; the update branch above never touches it.
      ...(input.firstSeenVia ? { first_seen_via: input.firstSeenVia } : {}),
      ...(input.placedAtSource ? { placed_at_source: input.placedAtSource } : {}),
      status: "new",
      kitchen_hold_until: hold.hold ? hold.releaseAt : null,
    })
    .select()
    .single();

  if (insertError) {
    // Unique-index race (two pollers/webhook retries): treat as duplicate
    if (insertError.code === "23505") return { status: "duplicate" };
    return { status: "error", error: insertError.message };
  }

  // One read, not two. The footer block and the delivery block each used to
  // fetch this row separately, which was two round trips for one answer.
  const { data: restaurantRow } = await admin
    .from("restaurants")
    .select(
      "id, footer_engine, footer_template_id, footer_template_config, print_method, app_expected, ticket_email_to, email_crm_orders_only, ticket_footer_text, ticket_footer_url, ticket_text_scale, ticket_logo_b64, ticket_design_style, ticket_footer_mode, ticket_footer_image_b64"
    )
    .eq("id", input.restaurantId)
    .maybeSingle();

  // --- Resolve this order's footer, ONCE, here ---
  // At ingest rather than at print: printing must not run queries while a
  // cook waits, and a reprint has to say what the customer is holding.
  // Test orders are excluded - a test print should not mint a coupon or burn
  // a token.
  if (input.source !== "test" && restaurantRow?.footer_engine === "dynamic") {
    await attempt("footer resolution", inserted.id, async () => {
      const resolved = await resolveFooter(restaurantRow, {
        restaurantId: input.restaurantId,
        orderId: inserted.id,
        customerName: input.customerName,
      });
      if (resolved) {
        await admin
          .from("orders")
          .update({ footer_resolved: resolved })
          .eq("id", inserted.id);
      }
    });
  }

  // --- Deliver the order to every destination this restaurant has ---
  //
  // Two destinations, not one choice: the paper ticket (a printer, or an
  // email to a PC running AEM - those two ARE exclusive, they are two ways of
  // producing the same piece of paper) and the tablet app. A restaurant can
  // have either or both, and they do not know about each other.
  //
  // Each runs inside its own attempt(). Before this, everything from the
  // insert to the queueing ran unguarded in one sequence, so a throw anywhere
  // in it meant the ticket was never queued at all -- and because the order
  // row already existed, the webhook retry that should have healed it
  // de-duplicated instead and returned early. A push notification failing
  // could permanently stop a kitchen printing. Nothing here may throw.
  // Paper first. The push used to run ahead of this, and while the two are
  // now isolated they are still sequential - a handful of push endpoints
  // answering slowly would hold the ticket out of the print queue for as long
  // as they took. Queueing costs one insert; the printer is polling already.
  await attempt("ticket delivery", inserted.id, async () => {
    // A held advance order (decided above, before the insert) waits for the
    // minute sweep or Send to kitchen.
    if (hold.hold) {
      console.log("advance hold HELD", JSON.stringify({ order: inserted.id, due: input.dueTime, release_at: hold.releaseAt }));
      return;
    }
    if (restaurantRow?.print_method === "email") {
      // 057: CRM orders only - a Zuppler order already reaches this PC by
      // Zuppler's own email. No job is written; the orders feed reports the
      // skip from the same rule (lib/email-routing.ts).
      const skip = emailSkipReason(restaurantRow, { source: input.source, order_number: input.orderNumber });
      if (skip) {
        console.log("email delivery SKIPPED", JSON.stringify({ order: inserted.id, reason: skip }));
        return;
      }
      await deliverByEmail({
        orderId: inserted.id,
        restaurant: restaurantRow,
        order: inserted,
      });
      return;
    }
    // Otherwise unchanged: one job per active device.
    await queueIngestTickets(admin, inserted.id, input.restaurantId);
  });

  // W1 (082): the restaurant's own POS (Square first). Queues only - the
  // worker at /api/pos/push-worker sends. Runs for held orders too: Square gets
  // them as scheduled pickups at the due time. Additive; orderDestinations()
  // and the paper/tablet steps are unchanged.
  await attempt("pos queue", inserted.id, async () => {
    await enqueuePosPush(admin, { id: inserted.id, restaurant_id: input.restaurantId, source: input.source });
  });

  // A held order's tablet and app alert goes out when it is released
  // (lib/advance-hold.ts releaseToTablet), not now.
  if (hold.hold) return { status: "created", orderId: inserted.id };

  await attempt("app alert", inserted.id, () =>
    deliverToApp({
      orderId: inserted.id,
      restaurantId: input.restaurantId,
      appExpected: !!restaurantRow?.app_expected,
      // 059: the push says the plain number the kitchen will see on the ticket.
      orderNumber: displayOrderNo(inserted),
      customerName: input.customerName,
      customerTotal: input.customerTotal,
    })
  );

  return { status: "created", orderId: inserted.id };
}

/**
 * ZS1: a Zuppler revision that really changed something. Keeps every
 * version instead of overwriting in place:
 *
 *  1. one order_revisions row (no customer PII) and the order's changed
 *     columns, written together by apply_order_revision (migration 075) -
 *     one transaction, rev numbered under the row lock;
 *  2. an item, modifier or due-time change on an order the kitchen still
 *     has (not completed, received today - updateReprints, the same rule
 *     as a phone update) gets an UPDATED slip with the change first on
 *     every channel the restaurant receives orders on (lib/order-resend.ts,
 *     the OE2 path) and the tablet's "Order changed" bar, which rings until
 *     tapped. Money-only changes (tip, fee, discount, credit) are silent.
 *
 * Before ZS1 this deliberately never reprinted ("a second ticket risks the
 * food being made twice"). The UPDATED slip answers that: it leads with
 * *** UPDATED *** and what changed, exactly as phone updates have since
 * OE2, and it only goes out when the food itself changed.
 */
export interface RevisionDeps {
  admin?: any;
  now?: number;
  /** The UPDATED fan-out (lib/order-resend.ts resendOrder); injected by tests. */
  resend?: (order: Record<string, any>, summary: string[]) => Promise<{ channels: { channel: string; ok: boolean }[] }>;
}

/** ZE1: past this long after the due time, a change never reaches the kitchen (the CRM still gets the revision). */
export const KITCHEN_CHANGE_OVERDUE_MS = 2 * 3600_000;

export async function applyZupplerRevision(
  existing: Record<string, any>,
  changes: Record<string, unknown>,
  input: CanonicalOrderInput,
  deps: RevisionDeps = {}
): Promise<IngestResult> {
  const admin = deps.admin ?? supabaseAdmin();
  const { buildRevision, isKitchenChange, kitchenSummary } = await import("./order-revisions");
  const { updateReprints } = await import("./crm-orders");
  const nowMs = deps.now ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const after = { ...existing, ...changes };
  const { heldFromKitchen } = await import("./advance-order");
  // A held advance order hasn't reached the kitchen yet: its release prints the current version, so no UPDATED slip.
  // ZE1: an edit found long after the due time is about money; the food is made. No slip, no ring.
  const dueMs = after.due_time ? Date.parse(String(after.due_time)) : NaN;
  const mealOver = Number.isFinite(dueMs) && nowMs - dueMs > KITCHEN_CHANGE_OVERDUE_MS;
  const kitchen = isKitchenChange(existing, changes) && updateReprints(existing as any, nowMs) && !heldFromKitchen(existing, nowMs) && !mealOver;
  const summary = kitchen ? kitchenSummary(existing, after) : [];
  const revision = buildRevision(existing, changes, {
    source: input.revisionSource === "crm" ? "crm" : "zuppler",
    detectedVia: input.detectedVia ?? "unknown",
    changedBy: input.changedBy ?? null,
    reason: input.changeReason ?? null,
    kitchen,
  });

  console.log("Zuppler order adjusted", {
    orderId: existing.id,
    externalId: input.externalId,
    changed: Object.keys(changes),
    kitchen,
    moneyDelta: revision.money_delta,
  });

  // The slip printers read raw_payload.last_update.summary (app/api/print/epson);
  // revision is filled in by the function.
  const base = input.rawPayload && typeof input.rawPayload === "object" && !Array.isArray(input.rawPayload) ? (input.rawPayload as Record<string, unknown>) : { payload: input.rawPayload ?? null };
  const rawPayload = {
    ...base,
    last_update: { at, by: "zuppler", kind: "zuppler", reason: "changed in Zuppler", changed: Object.keys(changes), summary: kitchen ? summary : revision.diff.summary },
  };
  const patch: Record<string, unknown> = {
    ...changes,
    // An amended order changes the arithmetic, so the tripwire is
    // recomputed rather than left describing the original figures.
    money_variance: moneyVariance(input),
    raw_payload: rawPayload,
    ...(kitchen ? { order_changed_at: at, order_change_summary: summary } : {}),
  };

  const record = () => admin.rpc("apply_order_revision", { p_order_id: existing.id, p_patch: patch, p_revision: revision });
  let { data: rev, error: rpcError } = await record();
  // ZE1: once written without a revision the change is never seen again, and a closed pay week misses it. Try twice.
  if (rpcError) ({ data: rev, error: rpcError } = await record());

  if (rpcError) {
    // Never lose the corrected money over the record of it: write the order
    // the old way and say loudly that this change has no revision row.
    console.error("order revision NOT recorded, order updated in place -", existing.id, rpcError.message);
    const { error: updateError } = await admin
      .from("orders")
      .update({ ...changes, money_variance: moneyVariance(input), raw_payload: input.rawPayload ?? null })
      .eq("id", existing.id);
    if (updateError) return { status: "error", error: updateError.message };
    return { status: "updated", orderId: existing.id };
  }

  if (kitchen) {
    await attempt("updated slip", existing.id, async () => {
      // The whole row as it now stands: the PC-inbox ticket is composed from it.
      const { data: full } = await admin.from("orders").select("*").eq("id", existing.id).maybeSingle();
      const order = full ?? { ...after, source: "zuppler" };
      const sent = deps.resend
        ? await deps.resend(order, summary)
        : await (await import("./order-resend")).resendOrder(order, "zuppler", { kind: "update", summary }, { origin: "zuppler" });
      console.log("Zuppler change sent to the kitchen", JSON.stringify({ order: existing.id, rev, channels: sent.channels.map((c) => `${c.channel}:${c.ok ? "ok" : "failed"}`) }));
    });
  }
  return { status: "updated", orderId: existing.id };
}

/**
 * Queues a new order's ticket: one print job per active printer. Returns how
 * many printers it is for (0 = the restaurant has none).
 *
 * supabase-js reports a failure in `error` instead of throwing, and both calls
 * here used to ignore it: a failed printer lookup read as "no printer" and a
 * failed insert as success, so an order could exist with no ticket and no
 * trace. Each is now tried twice, then thrown to attempt(), which logs it. The
 * alert itself comes from the minute monitor (missingTicketOrders in
 * lib/health.ts), which finds the order by its missing job - so it is also
 * raised when this process died before it could report anything.
 *
 * Never a second ticket: `unique (order_id, device_id)` plus "ignore
 * duplicates" means a retry after a write whose answer was lost adds nothing
 * and leaves the job already there untouched, whatever state it is in.
 */
export async function queueIngestTickets(admin: any, orderId: string, restaurantId: string, retryDelayMs = 300): Promise<number> {
  const devices: { id: string }[] =
    (await twice("printer lookup", retryDelayMs, () =>
      admin.from("print_devices").select("id").eq("restaurant_id", restaurantId).eq("is_active", true)
    )) ?? [];
  if (!devices.length) return 0;
  await twice("print job insert", retryDelayMs, () =>
    admin.from("print_jobs").upsert(
      devices.map((d) => ({ order_id: orderId, device_id: d.id, queued_by: "ingest" })),
      { onConflict: "order_id,device_id", ignoreDuplicates: true }
    )
  );
  return devices.length;
}

/** Runs a database call, once more if it fails, then throws. */
async function twice(what: string, retryDelayMs: number, run: () => PromiseLike<{ data: any; error: any }>): Promise<any> {
  let last = "";
  for (let tries = 1; tries <= 2; tries++) {
    try {
      const { data, error } = await run();
      if (!error) return data;
      last = error.message ?? String(error);
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (tries === 1) await new Promise((r) => setTimeout(r, retryDelayMs));
  }
  throw new Error(`${what} failed twice: ${last}`);
}

/**
 * Runs one destination's delivery and absorbs anything it throws.
 *
 * The order already exists by the time any of these run, so a throw here is
 * never recoverable by retrying the ingest: de-duplication would see the
 * order and return before reaching this code again. Failing loudly in the log
 * and letting the other destinations proceed is the only behaviour that does
 * not turn one destination's problem into every destination's problem.
 */
async function attempt(
  what: string,
  orderId: string,
  fn: () => Promise<unknown>
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error(
      `order ${orderId}: ${what} FAILED -`,
      err instanceof Error ? err.message : err
    );
  }
}

export type OrderDestination = "printer" | "email" | "app";

/**
 * Where a restaurant's orders will actually reach someone.
 *
 * Three configurations are in real use and all are legitimate: a printer
 * only, a tablet only, or both. That is why this returns a list rather than
 * answering a single "which one" - for a growing number of sites there is no
 * single one.
 *
 * A list, and not a ranking. These are independent ways for a restaurant to
 * receive an order, not a primary with a backup: each one succeeds or fails on
 * its own terms, is alerted on separately, and nothing about one may be used
 * to excuse the other. Use this to answer "is this channel enabled here", never
 * "did some other channel cover for it".
 *
 * Paper is the either/or: print_method chooses between an Epson and an email
 * to a PC running AEM, which are two ways of producing the same ticket. The
 * tablet sits alongside whichever of those is in play, or on its own.
 *
 * Note what decides the printer entry: an ACTIVE DEVICE, not
 * printer_expected. printer_expected records an intention, and nothing in the
 * code has ever written it - only migration 014's one-off backfill - so a
 * restaurant onboarded through the CRM console since then has a working
 * printer and that flag still false. Anything reasoning about whether paper
 * actually comes out has to ask about devices.
 *
 * An empty list is the answer worth acting on: orders will arrive and nobody
 * at that restaurant will be told, in any form.
 */
export function orderDestinations(r: {
  print_method?: string | null;
  app_expected?: boolean | null;
  hasActivePrinter?: boolean | null;
}): OrderDestination[] {
  const out: OrderDestination[] = [];
  if (r.print_method === "email") out.push("email");
  else if (r.hasActivePrinter) out.push("printer");
  if (r.app_expected) out.push("app");
  return out;
}

/** The print_jobs columns describing how an app alert turned out. */
export interface AppDeliveryOutcome {
  status: "printed" | "failed";
  delivered_count: number;
  sent_at: string | null;
  send_error: string | null;
}

/**
 * Turns a push result into the row that records it.
 *
 * Three outcomes worth telling apart, because they need three different
 * responses from whoever is looking:
 *
 *  - reached at least one device            -> delivered, nothing to do
 *  - no subscriptions at all                -> the app is installed but
 *    nobody turned notifications on. Not an outage; a setup step never done.
 *  - subscriptions exist and all of them
 *    failed, or the send never happened     -> a real failure
 *
 * `sent_at` is only stamped when something actually arrived somewhere, which
 * is what makes "queued long ago and still no sent_at" a usable tripwire -
 * the same shape migration 017 gave the email leg.
 */
export function appDeliveryOutcome(
  push: { subscriptions: number; sent: number; failed: number; error?: string },
  now: string
): AppDeliveryOutcome {
  if (push.sent > 0) {
    return {
      status: "printed",
      delivered_count: push.sent,
      sent_at: now,
      send_error: null,
    };
  }
  if (push.error) {
    return { status: "failed", delivered_count: 0, sent_at: null, send_error: push.error };
  }
  if (push.subscriptions === 0) {
    return {
      status: "failed",
      delivered_count: 0,
      sent_at: null,
      send_error: "no device has notifications enabled for this restaurant",
    };
  }
  return {
    status: "failed",
    delivered_count: 0,
    sent_at: null,
    send_error: `all ${push.failed} push attempt(s) failed`,
  };
}

/**
 * Alerts the restaurant's tablet, and - when the app is a destination this
 * restaurant is meant to have - records that it was owed the alert.
 *
 * The push itself is unconditional, exactly as it has always been: every
 * restaurant with a subscription gets one, whether or not anyone has declared
 * the app their order screen. Gating that on app_expected would have gone
 * live as a silent regression for every restaurant already watching the
 * dashboard.
 *
 * What app_expected buys is the print_jobs row, and through it the health
 * checks. A restaurant nobody onboarded onto the app is not owed an alert, so
 * a mute tablet there is not a fault worth anyone's attention - the same
 * judgement printer_expected already makes for printers.
 */
/** The tablet's web-push result plus the partner app phones, as one outcome for the app job. */
export function combinePushResults(tablet: PushResult, phones: { phones: number; sent: number }): PushResult {
  const sent = tablet.sent + phones.sent;
  return {
    subscriptions: tablet.subscriptions + phones.phones,
    sent,
    failed: tablet.failed + Math.max(0, phones.phones - phones.sent),
    // A broken tablet key no longer means nobody heard it, if a phone did.
    ...(tablet.error && sent === 0 ? { error: tablet.error } : {}),
  };
}

export async function deliverToApp(args: {
  orderId: string;
  restaurantId: string;
  appExpected: boolean;
  orderNumber: string;
  customerName?: string | null;
  customerTotal?: number | null;
}): Promise<PushResult> {
  const admin = supabaseAdmin();

  // Written BEFORE the send, same as the email leg: a crash mid-send should
  // leave evidence that an alert was owed rather than nothing at all.
  let jobId: string | null = null;
  if (args.appExpected) {
    const { data: job, error: jobError } = await admin
      .from("print_jobs")
      .insert({ order_id: args.orderId, device_id: null, delivery: "app" })
      .select("id")
      .single();

    if (jobError) {
      // 23505 = print_jobs_one_app_per_order; this order has already been
      // alerted, which is the idempotency guarantee doing its job on a
      // retried webhook. Do not push again - a second alert for one order
      // reads to staff as a second order.
      if (jobError.code === "23505") return { subscriptions: 0, sent: 0, failed: 0 };
      console.error("app alert: could not record job", jobError.message);
    } else {
      jobId = job.id;
    }
  }

  const alert = {
    title: `New Order #${args.orderNumber}`,
    body: args.customerTotal
      ? `${args.customerName || "Customer"} - $${args.customerTotal.toFixed(2)}`
      : "Tap to view the order",
  };
  // The tablet (web push) and, since 2026-10-28, every phone signed in to the PFD Partner app,
  // in parallel. Both count: a restaurant with only the owner's phone is alerted too.
  const [tablet, phones] = await Promise.all([
    notifyRestaurant(args.restaurantId, { ...alert, orderId: args.orderId }),
    pushToRestaurantApps(args.restaurantId, { ...alert, data: { screen: "orders", orderId: args.orderId, kind: "new_order" } }),
  ]);
  const push = combinePushResults(tablet, phones);

  if (!jobId) return push;

  const now = new Date().toISOString();
  const outcome = appDeliveryOutcome(push, now);

  if (outcome.status === "printed") {
    console.log(
      "app alert SENT",
      JSON.stringify({ order: args.orderId, devices: outcome.delivered_count })
    );
  } else {
    console.error("app alert NOT DELIVERED for order", args.orderId, "-", outcome.send_error);
  }

  // Note what is deliberately absent: orders.status is never touched here.
  // 'printed' on an order means a ticket physically exists, and an alert on a
  // screen is not that. An app-only restaurant's orders stay 'new' until
  // somebody opens one, which is exactly what the dashboard needs to keep
  // chiming.
  await admin
    .from("print_jobs")
    .update({
      status: outcome.status,
      delivered_count: outcome.delivered_count,
      sent_at: outcome.sent_at,
      send_error: outcome.send_error,
      finished_at: now,
    })
    .eq("id", jobId);

  return push;
}

/**
 * Emails the ticket for one order, recording the attempt on a print_jobs row.
 *
 * The row is written BEFORE the send, so a crash mid-send leaves evidence
 * that a ticket was owed rather than nothing at all - the monitor then
 * reports an email job with no sent_at, which is exactly the condition worth
 * knowing about.
 *
 * Never throws. A restaurant that cannot be emailed is a serious problem, but
 * it is not a reason to fail an order that has otherwise been ingested
 * correctly - the order still reaches the dashboard, and the monitor raises
 * the failure.
 */
export async function deliverByEmail(args: {
  orderId: string;
  restaurant: {
    ticket_email_to?: string | null;
    ticket_footer_text?: string | null;
    ticket_footer_url?: string | null;
    ticket_text_scale?: string | null;
  };
  order: Record<string, any>;
}): Promise<void> {
  const admin = supabaseAdmin();
  const to = (args.restaurant.ticket_email_to ?? "").trim();

  const { data: job, error: jobError } = await admin
    .from("print_jobs")
    .insert({ order_id: args.orderId, device_id: null, delivery: "email" })
    .select("id")
    .single();

  if (jobError) {
    // 23505 = the partial unique index; this order already has an email job,
    // which is the idempotency guarantee doing its work on a retried webhook.
    if (jobError.code === "23505") return;
    console.error("email delivery: could not record job", jobError.message);
    return;
  }

  if (!to) {
    const err = "print_method is 'email' but ticket_email_to is empty";
    console.error("email delivery:", err, "order", args.orderId);
    await admin.from("print_jobs")
      .update({ status: "failed", send_error: err, finished_at: new Date().toISOString() })
      .eq("id", job.id);
    return;
  }

  const { composeBrandedTicketEmail, sendTicketEmail } = await import("./email-out");
  const r = args.restaurant as any;
  const email = await composeBrandedTicketEmail(args.order as any, {
    footer: { text: r.ticket_footer_text, url: r.ticket_footer_url },
    logo: r.ticket_logo_b64 ? Buffer.from(r.ticket_logo_b64, "base64") : null,
    design: { style: r.ticket_design_style },
    scale: r.ticket_text_scale,
    footerMode: r.ticket_footer_mode,
    footerImage: r.ticket_footer_image_b64 ? Buffer.from(r.ticket_footer_image_b64, "base64") : null,
  });

  const result = await sendTicketEmail(to, email);
  const now = new Date().toISOString();

  if (result.ok) {
    // A successful delivery should be as visible in the log as a failed one -
    // otherwise the only way to answer "did that order actually reach them?"
    // is to query the database.
    console.log(
      "email delivery SENT",
      JSON.stringify({ order: args.orderId, to, subject: email.subject, message_id: result.messageId ?? null })
    );
    await admin.from("print_jobs")
      .update({ status: "printed", sent_at: now, finished_at: now })
      .eq("id", job.id);
    await admin.from("orders")
      .update({ status: "printed", printed_at: now })
      .eq("id", args.orderId);
  } else {
    console.error("email delivery FAILED for order", args.orderId, "-", result.error);
    await admin.from("print_jobs")
      .update({ status: "failed", send_error: result.error ?? "unknown", finished_at: now })
      .eq("id", job.id);
  }
}

/** Sends the cancellation notice for an email-delivery restaurant. */
export async function sendCancellationEmail(orderId: string): Promise<void> {
  const admin = supabaseAdmin();
  const { data: order } = await admin
    .from("orders")
    .select("id, order_number, ticket_no, source, customer_name, customer_total, restaurant_id, restaurants(print_method, ticket_email_to, email_crm_orders_only)")
    .eq("id", orderId)
    .maybeSingle();
  const r = (order as any)?.restaurants;
  if (!order || r?.print_method !== "email" || !r?.ticket_email_to) return;
  // 057: an order whose ticket was never emailed here gets no cancellation email either.
  if (emailSkipReason(r, order as any)) return;

  const { composeCancellationEmail, sendTicketEmail } = await import("./email-out");
  const result = await sendTicketEmail(r.ticket_email_to, composeCancellationEmail(order as any));
  if (!result.ok) {
    console.error("cancellation email FAILED for order", orderId, "-", result.error);
  }
}
