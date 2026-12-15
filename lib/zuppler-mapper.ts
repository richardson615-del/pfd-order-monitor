import type { CanonicalOrderInput, LineItem, OrderDiscount } from "./canonical";
import { scrubPii } from "./scrub-pii";

/**
 * Zuppler integration - real flow per Zuppler's spec (Jerry Dani, Feb 2026):
 *
 *   1. Zuppler POSTs a thin webhook payload containing order_uuid, with an
 *      Authorization header set to a token WE generated and shared with them.
 *   2. We fetch the full order from their GraphQL API:
 *      https://orders-api5.zuppler.com/graphql  (explorer: graphiql.zuppler.com)
 *   3. mapZupplerGraphqlOrder() maps the response to the canonical order.
 *
 * The LoadOrder query below is exactly the one Zuppler provided. Expand it
 * via graphiql.zuppler.com if more fields are needed - do NOT add guessed
 * field names, GraphQL rejects the whole query on any unknown field.
 *
 * The delivery address lives under carts.settings.service.address (confirmed
 * by Jerry Dani, Aug 2026). Amounts are cents, also per Jerry. The webhook is
 * channel-level - one hook covers every restaurant - and fires on order CREATE
 * (at confirmation) and order CANCEL, so a payload may describe an order that
 * is no longer live.
 */

export const ZUPPLER_GRAPHQL_ENDPOINT = "https://orders-api5.zuppler.com/graphql";

/**
 * `items.modifiers` was missing here until 2026-09-09, which is why nested
 * option groups never printed (Roundies order 61642f71, Sep 4: eggs over
 * easy, biscuit choice, hash brown casserole, paid Add Gravy $1.00 - none
 * of them on the paper). GraphQL returns only what you select, so this was
 * never a renderer or parser bug: lib/ticket.ts renders every entry of
 * item.modifiers as a ">> " line and was handed an empty array.
 *
 * Note the misleading evidence: item totals were correct ($13 + $1 = $14),
 * which looks like proof the modifier data arrived. It isn't - `itemTotal`
 * is computed by Zuppler server-side and already includes paid options
 * whether or not we ask for their names. Flat modifiers kept printing
 * throughout because those travel in `comments`, a field we did select.
 *
 * Field names below are NOT guessed (this file's own warning). They were
 * taken from live introspection of orders-api5.zuppler.com on 2026-09-09:
 *   Item.modifiers    -> LIST of Modifier
 *   Modifier          -> { name, priority, options: LIST of ModifierOption }
 *   ModifierOption    -> { name, price, quantity, total, side, priority }
 * and confirmed by the live API accepting this exact selection set.
 */
const loadOrderQuery = (adjustments: string) => `query LoadOrder($order_uuid: ID!) { order(id: $order_uuid) { uuid pickupTime paymentInfo { authorization dateTime } fireTime dueTime deliveryTime createdAt confirmationTime totals { delivery discount hidden includedTax service subtotal tax tip total } shortUuid state workflowId${adjustments} carts { channelId integrationId restaurantId comments instructions settings { service { id address { street city state zip full crossStreet deliveryInstructions } } tender { id } } customer { uuid name email phone } discounts { id title promocode } items { id category comments name menu menuId quantity itemTotal servingQty modifiers { name priority options { name price quantity total } } } } } }`;

/**
 * ZE1: Zuppler's own record of each edit made after the order was placed. Field names from live
 * introspection (docs/reports/2026-12-zuppler-zs0-probe-result.md). The user* fields are left out.
 */
export const LOAD_ORDER_QUERY = loadOrderQuery(" adjustments { id state comments subtotal tax tip total deliveryCharge serviceCharge discount insertedAt failReason }");

/** The query as it was before ZE1: used only if Zuppler ever refuses the adjustments fields, so orders keep arriving. */
export const LOAD_ORDER_QUERY_BASE = loadOrderQuery("");

/* eslint-disable @typescript-eslint/no-explicit-any */

function str(v: any): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/**
 * Zuppler money values may be integer cents (their own sample code hedges on
 * this: "If totals.total is cents (e.g. 1699), convert to dollars").
 * ZUPPLER_AMOUNTS=cents|dollars controls conversion; default cents.
 * VERIFY against the first real order and set the env var accordingly.
 */
function money(v: any): number | null {
  let n: number | null = null;
  if (typeof v === "number" && isFinite(v)) n = v;
  else if (typeof v === "string" && v.trim()) {
    const p = parseFloat(v);
    if (isFinite(p)) n = p;
  }
  if (n == null) return null;
  const mode = process.env.ZUPPLER_AMOUNTS === "dollars" ? "dollars" : "cents";
  return mode === "cents" ? Math.round(n) / 100 : n;
}

function isoOrNull(v: any): string | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export interface MappedZupplerOrder {
  externalId: string | null;
  /** Zuppler's order state, e.g. "confirmed" / "cancelled". */
  state: string | null;
  /** Zuppler's numeric restaurantId from the cart - our routing key. */
  zupplerRestaurantId: string | null;
  canonical: Omit<CanonicalOrderInput, "source" | "externalId" | "restaurantId">;
}

/** Maps a LoadOrder GraphQL response (or just its order object) to canonical. */
export function mapZupplerGraphqlOrder(resp: any): MappedZupplerOrder {
  const order = resp?.data?.order ?? resp?.order ?? resp ?? {};
  const carts = Array.isArray(order.carts) ? order.carts : order.carts ? [order.carts] : [];
  const cart = carts[0] ?? {};
  const customer = cart.customer ?? {};
  const totals = order.totals ?? {};

  // Order type: prefer the service setting id, fall back to which time is set
  const serviceId = String(cart.settings?.service?.id ?? "").toLowerCase();
  let orderType: "pickup" | "delivery" | null = /deliv/.test(serviceId)
    ? "delivery"
    : /pick|takeout|carry|curb/.test(serviceId)
      ? "pickup"
      : null;
  if (!orderType) {
    if (str(order.deliveryTime)) orderType = "delivery";
    else if (str(order.pickupTime)) orderType = "pickup";
  }

  const rawItems: any[] = Array.isArray(cart.items) ? cart.items : [];
  const items = rawItems.map((it) => {
    const qty = typeof it.quantity === "number" ? it.quantity : 1;
    const name = str(it.name) ?? str(it.menu) ?? "Item";
    const priceNum = money(it.itemTotal);
    const modifiers: string[] = [];
    // Nested option groups first, then the free-text comment, so the
    // structured choices a cook must honour lead and the customer's own
    // note trails them.
    //
    // Only the OPTION name prints, not its group. Zuppler's option names
    // are already self-describing ("Over Easy", "Add Gravy") while group
    // names are menu-builder scaffolding ("Choose your eggs"); printing
    // both doubles the line count and wraps badly at 24 columns in large
    // mode. Change here if a real menu turns up ambiguous option names.
    for (const group of Array.isArray(it.modifiers) ? it.modifiers : []) {
      for (const opt of Array.isArray(group?.options) ? group.options : []) {
        const optName = str(opt?.name);
        if (!optName) continue;
        const optQty = typeof opt?.quantity === "number" && opt.quantity > 1 ? `${opt.quantity}x ` : "";
        // `total` is the extended amount for this option and `price` the
        // per-unit one, so total is what belongs on the line next to a
        // quantity. Falls back to price when total is absent.
        const amount = money(opt?.total ?? opt?.price);
        // Most options are free; a "+$0.00" on every line would bury the
        // one that actually costs money.
        const suffix = amount != null && amount !== 0 ? ` +$${amount.toFixed(2)}` : "";
        modifiers.push(`${optQty}${optName}${suffix}`);
      }
    }
    const comment = str(it.comments);
    if (comment) modifiers.push(comment);
    return {
      name: qty > 1 ? `${qty}x ${name}` : name,
      price: priceNum != null ? `$${priceNum.toFixed(2)}` : null,
      modifiers,
      // TK2: named apart too, so the ticket can set it off from the choices (lib/ticket.ts splitItemNote).
      ...(comment ? { note: comment } : {}),
    };
  });

  // Additive, 2026-09-24 (prs-crm QUEUE row 66): the same lines, structured
  // for reporting. Every field was already in LOAD_ORDER_QUERY and in
  // rawPayload; nothing about `items` above changes.
  const lineItems: LineItem[] = rawItems.map((it) => ({
    name: str(it.name) ?? str(it.menu) ?? "Item",
    quantity: typeof it.quantity === "number" ? it.quantity : 1,
    item_total: money(it.itemTotal),
    category: str(it.category),
    menu_id: it.menuId != null && it.menuId !== "" ? String(it.menuId) : null,
    item_id: it.id != null && it.id !== "" ? String(it.id) : null,
  }));

  // ZE1: a charge staff added after the order was placed, as a line of its own.
  for (const a of addedChargeLines(order.adjustments, rawItems, totals.subtotal)) {
    items.push({ name: a.name, price: `$${a.amount.toFixed(2)}`, modifiers: [] });
    lineItems.push({ name: a.name, quantity: 1, item_total: a.amount, category: null, menu_id: null, item_id: a.id });
  }

  // Additive, 2026-10-02 (migration 046): the discounts and their promo
  // codes. Already in LOAD_ORDER_QUERY (carts { discounts { id title
  // promocode } }) and in rawPayload; only the dollar total was mapped.
  // Every cart is read, not just the first, so a code on any cart counts.
  const discounts = mapZupplerDiscounts(carts, money(totals.discount));

  // Notes: cart-level comments + instructions, both free text from customer
  const notes =
    [str(cart.comments), str(cart.instructions)].filter(Boolean).join(" | ") ||
    null;

  const dueTime =
    isoOrNull(order.dueTime) ??
    isoOrNull(order.deliveryTime) ??
    isoOrNull(order.pickupTime) ??
    isoOrNull(order.fireTime);

  // Zuppler splits money into subtotal / delivery / service / tax / tip /
  // total. Each maps to its own column so the stored figures reconcile to
  // customerTotal; the tip is the driver's money and prints on the ticket.
  const discount = money(totals.discount);

  return {
    externalId: str(order.uuid),
    state: str(order.state)?.toLowerCase() ?? null,
    zupplerRestaurantId:
      cart.restaurantId != null ? String(cart.restaurantId) : null,
    canonical: {
      orderNumber: str(order.shortUuid) ?? str(order.ivrCode) ?? str(order.uuid) ?? "",
      ticketRestaurantName: null,
      // Zuppler knows when the order was actually placed; use it rather than
      // the moment we happened to ingest, which differs by days on a replay.
      receivedAt:
        isoOrNull(order.createdAt) ??
        isoOrNull(order.confirmationTime) ??
        null,
      orderType,
      dueTime,
      customerName: str(customer.name),
      customerPhone: str(customer.phone),
      // Additive, 2026-09-19: already requested by LOAD_ORDER_QUERY above
      // (`customer { uuid name email phone }`) and already arriving in
      // every response, unread until now -- it sat only in rawPayload.
      customerEmail: str(customer.email),
      customerAddress: (() => {
        const a = cart.settings?.service?.address;
        if (!a) return null;
        // Prefer their preformatted "full"; otherwise assemble the parts.
        const full = str(a.full);
        // "street, city, ST zip" - state and zip belong together, not comma
        // separated, or the address reads wrong on a driver's ticket.
        const stateZip = [str(a.state), str(a.zip)].filter(Boolean).join(" ");
        const parts = [str(a.street), str(a.city), stateZip || null]
          .filter(Boolean)
          .join(", ");
        const base = full ?? (parts || null);
        const extra = [str(a.crossStreet), str(a.deliveryInstructions)].filter(Boolean);
        return base ? [base, ...extra].join(" | ") : (extra.join(" | ") || null);
      })(),
      items,
      lineItems: lineItems.length ? lineItems : null,
      ...(resp?.adjustments_unread ? { linesPartial: true } : {}),
      discounts,
      itemsTotal: money(totals.subtotal),
      tax: money(totals.tax),
      serviceFee: money(totals.service),
      deliveryFee: money(totals.delivery),
      tip: money(totals.tip),
      // All nine keys Zuppler returns in totals are now captured. Six had
      // columns; discount lived only in a notes string written for the
      // kitchen ticket, and 30% of orders failed to reconcile because of it.
      discount: money(totals.discount),
      includedTax: money(totals.includedTax),
      hiddenFee: money(totals.hidden),
      channelId: cart.channelId != null ? String(cart.channelId) : null,
      customerTotal: money(totals.total),
      paymentType: str(cart.settings?.tender?.id),
      notes:
        discount != null && discount !== 0
          ? [notes, `Discount applied: $${Math.abs(discount).toFixed(2)}`]
              .filter(Boolean)
              .join(" | ")
          : notes,
      rawPayload: resp,
    },
  };
}

/**
 * ZE1: the lines to show for successful adjustments that added food money.
 *
 * Lines only, never money: Zuppler's `totals` already include every successful
 * adjustment (#3c437f87: one of -404 subtotal / -40 tax / -444 total, and
 * totals.total had moved by exactly that), so adding them would count twice.
 *
 * Shown only when some of the successful adjustments are exactly what separates
 * the cart's lines from totals.subtotal (the rest are in the cart already). When the cart already adds up, Zuppler put
 * the charge in the cart and a second line would have the kitchen make it twice.
 */
export function addedChargeLines(adjustments: any, rawItems: any[], subtotal: any): { id: string; name: string; amount: number }[] {
  const ok = (Array.isArray(adjustments) ? adjustments : []).filter((a) => a && str(a.state)?.toLowerCase() === "success");
  if (!ok.length) return [];
  const cents = (v: any) => Math.round((money(v) ?? 0) * 100);
  const sum = (xs: any[]) => xs.reduce((n: number, v) => n + cents(v), 0);
  const gap = cents(subtotal) - sum(rawItems.map((it) => it?.itemTotal));
  if (gap === 0) return [];
  // All of them first, then the fewest left out. An order has a handful; past 10 only "all" is tried.
  let missing: any[] | null = sum(ok.map((a) => a.subtotal)) === gap ? ok : null;
  for (let mask = 1; !missing && ok.length <= 10 && mask < 1 << ok.length; mask++) {
    const part = ok.filter((_, i) => !(mask & (1 << i)));
    if (part.length && sum(part.map((a) => a.subtotal)) === gap) missing = part;
  }
  return (missing ?? [])
    .filter((a) => cents(a.subtotal) > 0)
    .map((a) => ({ id: `adjustment:${a.id}`, name: scrubPii(str(a.comments) ?? "").slice(0, 120) || "Added charge", amount: cents(a.subtotal) / 100 }));
}

/**
 * The order's discounts (migration 046). `amount` is the order's own
 * totals.discount, as a positive number of dollars, ONLY when there is
 * exactly one discount: LoadOrder selects no per-discount amount (adding one
 * would be a guessed field - see LOAD_ORDER_QUERY's warning), and splitting a
 * total across several discounts would be a guess too. [] when no cart has a
 * discount.
 */
export function mapZupplerDiscounts(carts: any[], orderDiscount: number | null): OrderDiscount[] {
  const out: OrderDiscount[] = [];
  for (const cart of carts) {
    for (const d of Array.isArray(cart?.discounts) ? cart.discounts : []) {
      if (!d || typeof d !== "object") continue;
      out.push({
        discount_id: d.id != null && d.id !== "" ? String(d.id) : null,
        title: str(d.title),
        promocode: str(d.promocode),
        amount: null,
      });
    }
  }
  if (out.length === 1 && orderDiscount != null && orderDiscount !== 0) {
    out[0]!.amount = Math.abs(orderDiscount);
  }
  return out;
}

/** Fetches the full order from Zuppler's GraphQL API by uuid. */
export async function fetchZupplerOrder(orderUuid: string): Promise<any> {
  try {
    return await loadOrder(orderUuid, LOAD_ORDER_QUERY);
  } catch (err) {
    // One bad field fails the whole answer, so a GraphQL error is tried once without the adjustments; an outage still throws.
    const why = err instanceof Error ? err.message : String(err);
    if (!/GraphQL errors:|cannot query field/i.test(why)) throw err;
    console.error("Zuppler answered with errors, reading the order without adjustments -", why.slice(0, 300));
    // Marked, so the missing added-charge lines are not taken for removed ones (linesPartial).
    return { ...(await loadOrder(orderUuid, LOAD_ORDER_QUERY_BASE)), adjustments_unread: true };
  }
}

async function loadOrder(orderUuid: string, query: string): Promise<any> {
  const res = await fetch(ZUPPLER_GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query,
      variables: { order_uuid: orderUuid },
    }),
  });
  if (!res.ok) {
    throw new Error(`Zuppler GraphQL ${res.status}: ${await res.text()}`);
  }
  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`Zuppler GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json;
}

/**
 * Plausibility check on mapped money, to catch a units mismatch.
 *
 * ZUPPLER_AMOUNTS decides whether their integers are cents or dollars, and
 * getting it wrong does not throw - it prints a ticket that looks entirely
 * normal with every figure 100x off. Note that internal consistency cannot
 * detect this: in the wrong mode every field scales together, so
 * subtotal + tax + fees + tip still equals the total. Only magnitude gives
 * it away, which is why the ceiling is a restaurant-sized order rather than
 * a generous round number - a real $84.34 order read as dollars is $8,434.
 *
 * Returns a human-readable reason when something looks wrong, else null.
 */
export function implausibleTotalReason(
  canonical: { customerTotal?: number | null; itemsTotal?: number | null }
): string | null {
  const total = canonical.customerTotal;
  if (total == null) return "no order total was mapped";
  if (!Number.isFinite(total)) return `order total is not a number (${total})`;
  if (total < 0) return `order total is negative (${total})`;

  const max = Number(process.env.ZUPPLER_MAX_ORDER_TOTAL || 1000);
  const min = Number(process.env.ZUPPLER_MIN_ORDER_TOTAL || 1);
  if (total > max) {
    return `order total $${total.toFixed(2)} exceeds $${max} - check ZUPPLER_AMOUNTS (cents vs dollars)`;
  }
  if (total < min) {
    return `order total $${total.toFixed(2)} is under $${min} - check ZUPPLER_AMOUNTS (cents vs dollars)`;
  }
  // Subtotal larger than the total means fields are mismatched or mis-scaled.
  const items = canonical.itemsTotal;
  if (items != null && Number.isFinite(items) && items > total + 0.01) {
    return `subtotal $${items.toFixed(2)} exceeds total $${total.toFixed(2)}`;
  }
  return null;
}
