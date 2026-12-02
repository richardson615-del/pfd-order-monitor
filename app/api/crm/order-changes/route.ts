import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import {
  FEED_SETTLE_MS,
  parseCursor,
  parseLimit,
  shapeChange,
  type FeedOrderRef,
  type FeedRevisionRow,
} from "@/lib/order-revisions";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/crm/order-changes?since=<cursor>[&limit=200]   (Bearer CRM_WRITE_KEY)
 *
 * ZS1 (brief docs/briefs/2026-12-01-zuppler-order-change-sync.md §ZS1.4): every
 * change to an order after it arrived, oldest first, from order_revisions
 * (migration 075). `since` is the `next_since` of the last read (0 or absent
 * = from the start); the CRM stores it and is idempotent per (order_id, rev).
 * Rows newer than FEED_SETTLE_MS are held back one read so a cursor never
 * skips a revision that committed late.
 *
 * Each change: order ids and numbers, rev, source, detected_via, money_delta
 * (cents per field), the item lines added / removed, due time and total
 * from -> to, summary lines, changed_by / reason, kitchen_notified. Never a
 * customer's name, phone, email, address or notes.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });

  const q = req.nextUrl.searchParams;
  const since = parseCursor(q.get("since"));
  if (since === null) {
    return NextResponse.json({ error: "since must be a whole number, the next_since of the last read", code: "invalid_cursor" }, { status: 400 });
  }
  const limit = parseLimit(q.get("limit"));
  const now = Date.now();
  const admin = supabaseAdmin();

  const { data, error } = await admin
    .from("order_revisions")
    .select("id, order_id, rev, source, detected_via, diff, money_delta, changed_by, reason, kitchen, detected_at")
    .gt("id", since)
    .lte("detected_at", new Date(now - FEED_SETTLE_MS).toISOString())
    .order("id", { ascending: true })
    .limit(limit + 1);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const all = (data ?? []) as FeedRevisionRow[];
  const page = all.slice(0, limit);
  const orderIds = [...new Set(page.map((r) => r.order_id))];

  const orders = new Map<string, FeedOrderRef>();
  const crmIds = new Map<string, string | null>();
  if (orderIds.length) {
    const { data: oRows, error: oErr } = await admin
      .from("orders")
      .select("id, external_id, source, order_number, ticket_no, restaurant_id")
      .in("id", orderIds);
    if (oErr) return NextResponse.json({ error: oErr.message }, { status: 500 });
    for (const o of (oRows ?? []) as FeedOrderRef[]) orders.set(o.id, o);
    const rIds = [...new Set([...orders.values()].map((o) => o.restaurant_id))];
    if (rIds.length) {
      const { data: rRows } = await admin.from("restaurants").select("id, crm_restaurant_id").in("id", rIds);
      for (const r of (rRows ?? []) as { id: string; crm_restaurant_id: string | null }[]) crmIds.set(r.id, r.crm_restaurant_id ?? null);
    }
  }

  const changes = page.map((r) => {
    const o = orders.get(r.order_id) ?? null;
    return shapeChange(r, o, o ? crmIds.get(o.restaurant_id) ?? null : null);
  });

  return NextResponse.json({
    generated_at: new Date(now).toISOString(),
    since,
    next_since: changes.length ? changes[changes.length - 1]!.cursor : since,
    has_more: all.length > limit,
    changes,
  });
}
