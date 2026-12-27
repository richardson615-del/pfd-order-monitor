import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import { findRestaurantByRef } from "@/lib/restaurant-ref";
import { ezCaterItemsFromPayload, type EzCaterAccountingItem } from "@/lib/ezcater-crm";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/crm/accounting/orders
 *
 * Per-order money rows for a date range. Every one of the nine money fields
 * Zuppler sends, plus channel, order type and payment type.
 *
 * PAGINATION (2026-09-19, corrected same day): `limit` (default 1000, max
 * 2000) caps a single response; `offset` (default 0) pages through a range
 * larger than that. `truncated: true` means exactly "this page is full,
 * there may be more" -- the caller must request `offset + limit` next, not
 * treat the response as complete. A week carrying partner + chain +
 * backfill volume together crossed 1000 orders for the first time on
 * 2026-09-18 and the CRM's own client silently trusted a truncated single
 * request until then (it now loops on `truncated` -- see prs-crm's
 * `fetchAccountingOrders`). Ordering is `received_at, id` -- the `id`
 * tiebreaker is REQUIRED for correct paging: two orders sharing the same
 * `received_at` timestamp would otherwise land on either side of a page
 * boundary nondeterministically across requests, silently duplicating or
 * skipping a row.
 *
 * SAME-DAY CORRECTION: the first version of this pagination computed
 * `truncated = rows.length === limit`. That's wrong whenever the platform
 * itself silently caps a single `.range()` read below the requested
 * `limit` -- confirmed live, 2026-09-19: a single `.range(0, 1999)` call
 * (asking for up to 2000 rows) returned only 1000 rows with NO error,
 * and `rows.length` (1000) never equalled `limit` (2000), so `truncated`
 * computed to `false` on a response that was very much not complete (the
 * real total for that date range was 1149, not 1000 -- confirmed by
 * re-paging in 500-row chunks). The CRM's client trusted that `false` and
 * silently computed payouts on a data set missing 149 real orders,
 * including 28 of one restaurant's own orders. `SUPABASE_SAFE_CHUNK`
 * below is now paged internally, one Postgres round trip per chunk, so
 * this route's own `truncated` reflects whether the DATA actually ends,
 * never whether the platform silently capped a single large read --
 * completely decoupled from whatever that platform-level cap actually is
 * (it was never documented anywhere in this repo, and may not stay fixed).
 *
 * Two further deliberate properties:
 *
 * 1. money_variance is returned on EVERY row, not filtered out. A row that
 *    does not balance is exactly what accounting must not silently average
 *    away, and hiding it here would push the discovery to a disputed
 *    statement months later.
 * 1b. CANCELLED ORDERS ARE EXCLUDED FROM totals. They used to be counted -
 *    seven orders worth $156.34 sat inside the revenue figures - because the
 *    query filtered only on source. They are still RETURNED, in their own
 *    section with their own totals, because a cancellation that arrived after
 *    the ticket printed is a real cost to somebody and hiding it would repeat
 *    the original mistake in the opposite direction.
 * 2. Amounts are returned as numbers in dollars, matching what the customer
 *    was charged. Zuppler's own API speaks cents; that conversion happens
 *    once, at ingest, so no consumer has to know about it.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });

  const q = req.nextUrl.searchParams;
  const from = q.get("from");
  const to = q.get("to");
  if (!from || !to) {
    return NextResponse.json(
      { error: "from and to are required (ISO dates, e.g. 2026-09-01)" },
      { status: 400 }
    );
  }
  const fromISO = new Date(from).toISOString();
  // `to` is inclusive of the whole day, which is how anyone reading a
  // statement means it.
  const toDate = new Date(to);
  toDate.setUTCHours(23, 59, 59, 999);
  const toISO = toDate.toISOString();
  if (isNaN(Date.parse(fromISO)) || isNaN(toDate.getTime())) {
    return NextResponse.json({ error: "from/to must be parseable dates" }, { status: 400 });
  }

  // Either id - the CRM's account id or ours (lib/restaurant-ref.ts). This
  // used to be a plain .eq on our uuid, so a CRM account id silently
  // returned zero rows (M1, 2026-09-18). An id neither column knows is a
  // 404 rather than an empty statement.
  let restaurantId: string | null = null;
  const ref = q.get("restaurant_id");
  if (ref) {
    const r = await findRestaurantByRef<{ id: string }>(ref, "id");
    if (!r) return NextResponse.json({ error: "restaurant not found", code: "restaurant_not_found" }, { status: 404 });
    restaurantId = r.id;
  }
  const limit = Math.min(2000, Math.max(1, Number(q.get("limit") || 1000)));
  const offset = Math.max(0, Number(q.get("offset") || 0));

  // The platform itself silently caps a single `.range()` read below
  // whatever it's asked for -- see this route's own header comment,
  // "SAME-DAY CORRECTION". Never ask Supabase for more than this many
  // rows in one call; loop internally instead. 500 is comfortably under
  // the ~1000-row cap confirmed live on 2026-09-19 -- not the exact
  // boundary, deliberately, since that boundary is undocumented and
  // could be a Supabase project setting that changes without this repo
  // knowing.
  const SUPABASE_SAFE_CHUNK = 500;

  const admin = supabaseAdmin();
  const SELECT_COLUMNS =
    "id, order_number, external_id, source, status, received_at, printed_at, cancelled_at, order_type, channel_id, payment_type, items_total, tax, service_fee, delivery_fee, tip, discount, surcharge, ezcater_fee, included_tax, hidden_fee, customer_total, money_variance, restaurant_id, restaurants(name, zuppler_restaurant_id, crm_restaurant_id)";

  // Fetch up to `limit` rows starting at `offset`, PLUS one more beyond
  // that -- the extra row is how this route knows whether more data
  // exists past this page without trusting a length-equals-limit
  // comparison that the platform's own silent cap can defeat (see header
  // comment). Internally chunked at SUPABASE_SAFE_CHUNK regardless of
  // how large `limit` is.
  const data: any[] = [];
  let chunkOffset = offset;
  const targetCount = limit + 1;
  while (data.length < targetCount) {
    const chunkLimit = Math.min(SUPABASE_SAFE_CHUNK, targetCount - data.length);
    let chunkQuery = admin
      .from("orders")
      .select(SELECT_COLUMNS)
      .gte("received_at", fromISO)
      .lte("received_at", toISO)
      // Test prints are not revenue.
      .neq("source", "test")
      // A remake is free food, not a sale (lib/order-source.ts).
      .neq("source", "remake")
      // `id` is a REQUIRED secondary sort key, not cosmetic: `received_at`
      // alone is not unique (multiple orders can share the same timestamp),
      // and without a stable tiebreaker two orders on a page boundary could
      // land on either side of it nondeterministically between requests --
      // silently duplicating one row and skipping another across pages.
      .order("received_at", { ascending: true })
      .order("id", { ascending: true })
      .range(chunkOffset, chunkOffset + chunkLimit - 1);
    if (restaurantId) chunkQuery = chunkQuery.eq("restaurant_id", restaurantId);

    const { data: chunk, error } = await chunkQuery;
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    data.push(...(chunk ?? []));
    // Fewer rows than asked for in THIS chunk -- and the chunk size was
    // never large enough to hit the platform's own cap -- means real
    // end of data, not a silent truncation. Stop looping.
    if (!chunk || chunk.length < chunkLimit) break;
    chunkOffset += chunk.length;
  }

  // The (limit + 1)-th row, if fetched, is proof more data exists past
  // this page -- drop it from the response, it belongs to the next page.
  const truncated = data.length > limit;
  if (truncated) data.length = limit;

  // ezCater orders carry their items (2026-10-23, Matt: pay the restaurant on
  // its own menu prices, not ezCater's). Read only for the ezCater rows on
  // this page, so no other source's payload is ever loaded or sent.
  const ezIds = data.filter((o: any) => o.source === "ezcater").map((o: any) => o.id);
  const ezItems = new Map<string, EzCaterAccountingItem[] | null>();
  if (ezIds.length) {
    const { data: payloads, error: payloadError } = await admin.from("orders").select("id, raw_payload").in("id", ezIds);
    if (payloadError) return NextResponse.json({ error: payloadError.message }, { status: 500 });
    for (const p of payloads ?? []) ezItems.set((p as any).id, ezCaterItemsFromPayload((p as any).raw_payload));
  }

  const num = (v: unknown) => (v == null ? null : Number(v));
  const rows = (data ?? []).map((o: any) => ({
    order_id: o.id,
    order_number: o.order_number,
    zuppler_order_uuid: o.source === "zuppler" ? o.external_id : null,
    source: o.source,
    status: o.status,
    received_at: o.received_at,
    printed_at: o.printed_at,
    cancelled_at: o.cancelled_at,
    cancelled: Boolean(o.cancelled_at) || o.status === "cancelled",
    // Cancelled after the ticket was already out. The food may exist, so this
    // is a different commercial event from a cancellation that arrived in
    // time, and a statement should be able to tell them apart.
    cancelled_after_print: Boolean(o.printed_at) && (Boolean(o.cancelled_at) || o.status === "cancelled"),
    restaurant: {
      id: o.restaurant_id,
      name: o.restaurants?.name ?? null,
      zuppler_restaurant_id: o.restaurants?.zuppler_restaurant_id ?? null,
      // The CRM account (migration 007). Read by the CRM for ezCater orders,
      // whose restaurant may have no Zuppler id (migration 050).
      crm_restaurant_id: o.restaurants?.crm_restaurant_id ?? null,
    },
    channel_id: o.channel_id,
    order_type: o.order_type,
    payment_type: o.payment_type,
    money: {
      subtotal: num(o.items_total),
      tax: num(o.tax),
      service_fee: num(o.service_fee),
      delivery_fee: num(o.delivery_fee),
      tip: num(o.tip),
      discount: num(o.discount),
      // Phone orders only (migration 042): the card surcharge is PFD's
      // revenue, inside `total` but not the restaurant's sales. Null
      // elsewhere. Payouts must subtract it; the statement must show it.
      surcharge: num(o.surcharge),
      // ezCater orders only (migration 050): what ezCater kept - customer
      // total less catererTotalDue. Inside `total`; the CRM takes it off
      // PFD's side. Null elsewhere, and null on an ezCater order whose
      // catererTotalDue ezCater did not send (the CRM then excludes it).
      ezcater_fee: num(o.ezcater_fee),
      included_tax: num(o.included_tax),
      hidden_fee: num(o.hidden_fee),
      total: num(o.customer_total),
    },
    // Zero means the components explain the total exactly.
    money_variance: num(o.money_variance),
    // ezCater orders only: the lines (name, quantity, ezCater's extended price).
    // The CRM pays the restaurant on its own price for each. Null elsewhere.
    items: o.source === "ezcater" ? (ezItems.get(o.id) ?? null) : null,
  }));

  const billable = rows.filter((r) => !r.cancelled);
  const cancelled = rows.filter((r) => r.cancelled);

  const sumOf = (set: any[], f: (r: any) => number | null) =>
    Math.round(set.reduce((s, r) => s + (f(r) ?? 0), 0) * 100) / 100;
  const sum = (f: (r: any) => number | null) => sumOf(billable, f);

  const unreconciled = rows.filter((r) => (r.money_variance ?? 0) !== 0);

  return NextResponse.json({
    from: fromISO,
    to: toISO,
    count: rows.length,
    // Page-full signal, not "here's everything" -- see this route's own
    // pagination comment above. Computed from whether a (limit+1)-th row
    // was actually fetched, NOT from `rows.length === limit`, which the
    // platform's own silent per-request row cap can defeat (see the
    // "SAME-DAY CORRECTION" header comment). offset/limit echoed back so
    // a paging client never has to reconstruct what it asked for.
    truncated,
    offset,
    limit,
    // Named so nobody can mistake what the totals cover.
    billable_count: billable.length,
    cancelled_count: cancelled.length,
    totals: {
      subtotal: sum((r) => r.money.subtotal),
      tax: sum((r) => r.money.tax),
      service_fee: sum((r) => r.money.service_fee),
      delivery_fee: sum((r) => r.money.delivery_fee),
      tip: sum((r) => r.money.tip),
      discount: sum((r) => r.money.discount),
      surcharge: sum((r) => r.money.surcharge),
      total: sum((r) => r.money.total),
    },
    // Excluded from `totals` above. Reported rather than dropped: a
    // cancellation after the ticket printed still cost somebody something.
    cancelled: {
      count: cancelled.length,
      total: sumOf(cancelled, (r) => r.money.total),
      after_print_count: cancelled.filter((r) => r.cancelled_after_print).length,
      after_print_total: sumOf(
        cancelled.filter((r) => r.cancelled_after_print),
        (r) => r.money.total
      ),
      order_ids: cancelled.map((r) => r.order_id),
    },
    reconciliation: {
      // Stated up front so a consumer cannot use the totals without seeing it.
      all_balance: unreconciled.length === 0,
      unreconciled_count: unreconciled.length,
      unreconciled_order_ids: unreconciled.map((r) => r.order_id),
    },
    orders: rows,
  });
}
