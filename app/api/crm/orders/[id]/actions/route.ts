import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import { queueOrderToPrinters } from "@/lib/print-queue";
import { reprintBy } from "@/lib/print-policy";
import { appDeliveryOutcome } from "@/lib/canonical";
import { notifyRestaurant } from "@/lib/push";
import { cancelRefusal, DEFAULT_ORDERS_TZ, isOrderAction, ORDER_ACTIONS, pickedUpRefusal, reopenRefusal, resendRefusal, SET_READY_MAX, SET_READY_MIN, setReadyMinutes, updateRefusal } from "@/lib/crm-orders";
import { updatePhoneOrderForCrm } from "@/lib/order-update";
import { retimeOrderForCrm } from "@/lib/order-retime";
import { cancelOrderForCrm, completeOrderOnPickup, reopenCompletedOrder } from "@/lib/order-cancel";
import { resendOrder } from "@/lib/order-resend";
import { isValidTimeZone } from "@/lib/clock";
import { UUID_RE } from "@/lib/restaurant-ref";
import { sendOrderToKitchen } from "@/lib/advance-hold";
import { heldForReview } from "@/lib/late-order";
import { parseDriverPush } from "@/lib/orderbox";
import { setOrderDriver } from "@/lib/orderbox-server";
import { parseCustomerUpdate } from "@/lib/customer-update";
import { updateCustomerForCrm } from "@/lib/customer-update-server";

export const dynamic = "force-dynamic";

/**
 * POST /api/crm/orders/:id/actions  { action: "reprint" | "resend_app", actor }
 *
 * The two things the office may do to an order from the CRM (M1 §3), and
 * only because the bridge already had both as primitives - nothing here
 * is a new way to touch an order:
 *
 *   reprint     queueOrderToPrinters(), the same call the tablet's Print
 *               button and the CRM's test order make. Recorded on the job
 *               as queued_by = reprint:crm:<actor> (migration 038), and an
 *               order older than PRINT_MAX_AGE_HOURS prints this once
 *               because somebody asked (manual_reprint_at).
 *   resend_app  notifyRestaurant(), the push every new order gets. The
 *               order's app job row (one per order, migration 020) is
 *               updated with the outcome the same way deliverToApp
 *               records the first push, so "was the tablet told?" stays
 *               one row.
 *
 *   resend      (2026-09-29) the order again to EVERY place the restaurant
 *               receives orders now - printers, PC inbox, tablet - marked
 *               RESENT (lib/order-resend.ts). Allowed for any order
 *               received today in `tz` (default America/Chicago) that is
 *               not cancelled, completed ones included; 409 not_today
 *               after midnight. Body may carry `tz`.
 *
 *   cancel      (2026-10-07) a PHONE order only (cancelRefusal): status
 *               cancelled, unprinted tickets pulled, the email restaurant
 *               told, the tablet pushed "CANCELLED - Order #n". Answers
 *               was_printed so the CRM knows whether the kitchen may have
 *               started it. 409 for any other source, or a cancelled /
 *               completed order. The CRM removes Shipday and refunds.
 *
 *   picked_up   (2026-11-09, Matt: "remove when driver picks up") the CRM
 *               saw the driver pick it up: status completed, so it leaves
 *               the tablet's list for Completed today. Any source. Already
 *               completed answers { ok, already: true }; 409 order_cancelled.
 *
 *   send_to_kitchen (2026-11-11, Matt: "dispatch needs to be able to send
 *               earlier if needed") a held advance order's ticket goes out
 *               now: paper to every active printer, or the PC email
 *               (lib/advance-hold.ts sendOrderToKitchen, the minute sweep's
 *               own send), and since 061 onto the tablet and Partner app with
 *               its alert. Never twice: 409 already_sent once it has a
 *               printer job or a PC email and is on the tablet. 409
 *               no_printer / zuppler_emails_it when there was nothing to send.
 *               to: "tablet" when only the tablet / app got it.
 *               Answers { ok, action, to, printers? }.
 *
 *   reopen      (2026-11-10, Matt: "uncomplete orders that are accidentally
 *               completed") a completed order received in the last 24 h goes
 *               back to the furthest step it reached (opened / printed / new),
 *               completed_at cleared, the tablet pushed "REOPENED - Order #n".
 *               409 order_not_completed / too_old. Answers { ok, action, reopened, status, pushed }.
 *
 *   update      (2026-11-10, OE2, prs-crm QUEUE row 313) a PHONE order the
 *               CRM changed after sending it - items, tip, payment. Body:
 *               { action, actor, reason, order: <the whole order, same shape
 *               as POST /api/crm/orders> }. The row takes the changed columns,
 *               money_variance is recomputed; an order still in the kitchen
 *               today gets an UPDATED ticket with what changed (printer, PC
 *               inbox, tablet). Completed / older orders change their money
 *               quietly. 409 not_phone_order / order_cancelled / order_mismatch;
 *               400 reason_required / invalid order. Answers
 *               { ok, action, changed, summary, reprinted, channels }.
 *
 *   update_customer (2026-11-28, ED3) dispatch corrected the customer's
 *               name, phone, drop-off address or delivery directions. ANY
 *               source (Zuppler too). Body { changed_fields: [...],
 *               customer_name?, customer_phone?, delivery_address?,
 *               delivery_notes? } - only the listed fields are written. An
 *               order still in the kitchen today gets the yellow "Customer
 *               details changed" banner on the tablet, an UPDATED ticket and
 *               the UPDATED push (same fan-out as update). Completed / older
 *               orders change quietly. 409 order_cancelled / not_delivery;
 *               400 changed_fields_required / invalid_changed_fields /
 *               invalid_field / card_number_rejected. Answers
 *               { ok, action, changed, notified, reprinted, channels }.
 *
 *   set_ready   (2026-11-10, CRM Ticket #1447) dispatch re-times one
 *               accepted order: body { minutes } (1-180, counted from
 *               Accept, the tablet's own meaning). ready_by becomes
 *               accepted_at + minutes; the tablet and Partner app show it
 *               on their next poll. Same refusals as the tablet's Running
 *               late (409 not_accepted, already_ready, order_cancelled,
 *               order_completed), 400 invalid_minutes. Writes the same
 *               cook-time log row, source "crm", actor = the CRM user.
 *               Answers { ok, action, ready_by, ready_minutes, before_ready_by }.
 *
 *   driver      (2026-11-25, the order box) who is coming for the order,
 *               from the CRM's delivery sync: body { driver: { name, status,
 *               eta_at } | null }. First name only; status assigned |
 *               at_pickup | picked_up; eta_at = when they should reach the
 *               restaurant, or null. null clears it (driver unassigned).
 *               Never refused for a settled order - it only feeds a screen.
 *               Answers { ok, action, changed }.
 *
 * ZP3: resend_app also answers 409 held_for_review for an order the poller
 * found long after it was placed (lib/late-order.ts). resend and
 * send_to_kitchen send it and end the hold.
 *
 * reprint / resend_app: 409 on a cancelled or completed order: the food is
 * not to be made, or already was. The actor is the CRM session's email,
 * passed through - the bridge cannot know it otherwise.
 */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });
  if (!UUID_RE.test(params.id)) return NextResponse.json({ error: "order not found", code: "order_not_found" }, { status: 404 });

  const body = await req.json().catch(() => null);
  const action = body?.action;
  if (!isOrderAction(action)) {
    return NextResponse.json({ error: `action must be one of: ${ORDER_ACTIONS.join(", ")}`, code: "invalid_action" }, { status: 400 });
  }
  const actor = typeof body?.actor === "string" && body.actor.trim() ? body.actor.trim().slice(0, 200) : "crm";

  const admin = supabaseAdmin();
  const { data: order } = await admin
    .from("orders")
    .select("id, restaurant_id, order_number, ticket_no, status, source, received_at, customer_name, customer_total, kitchen_hold_until")
    .eq("id", params.id)
    .maybeSingle();
  if (!order) return NextResponse.json({ error: "order not found", code: "order_not_found" }, { status: 404 });

  if (action === "cancel") {
    const refusal = cancelRefusal(order);
    if (refusal) return NextResponse.json(refusal, { status: 409 });
    const result = await cancelOrderForCrm(order, actor);
    return NextResponse.json({ ok: true, action, ...result });
  }

  if (action === "resend") {
    const tz = typeof body?.tz === "string" && isValidTimeZone(body.tz) ? body.tz : DEFAULT_ORDERS_TZ;
    const refusal = resendRefusal(order, Date.now(), tz);
    if (refusal) return NextResponse.json(refusal, { status: 409 });
    const { data: full } = await admin.from("orders").select("*").eq("id", order.id).maybeSingle();
    const result = await resendOrder(full ?? order, actor);
    if (!result.destinations.length) {
      return NextResponse.json(
        { error: "this restaurant has nowhere to receive orders - no printer, no email, no tablet", code: "no_destination" },
        { status: 409 }
      );
    }
    const ok = result.channels.every((c) => c.ok);
    return NextResponse.json({
      ok,
      action,
      channels: result.channels,
      note: result.channels.map((c) => `${c.channel}: ${c.detail}`).join(" "),
    });
  }

  if (action === "update") {
    const refusal = updateRefusal(order);
    if (refusal) return NextResponse.json(refusal, { status: 409 });
    const tz = typeof body?.tz === "string" && isValidTimeZone(body.tz) ? body.tz : DEFAULT_ORDERS_TZ;
    const result = await updatePhoneOrderForCrm(order, { order: body?.order, reason: body?.reason, actor, tz });
    // "in" narrows here; this repo is not strict, so `!result.ok` does not.
    if ("error" in result) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    return NextResponse.json({ ...result, action });
  }

  if (action === "update_customer") {
    const parsed = parseCustomerUpdate(body);
    if ("error" in parsed) return NextResponse.json({ error: parsed.error, code: parsed.code }, { status: 400 });
    const tz = typeof body?.tz === "string" && isValidTimeZone(body.tz) ? body.tz : DEFAULT_ORDERS_TZ;
    const result = await updateCustomerForCrm(order.id, parsed.update, { actor, tz });
    if ("error" in result) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    return NextResponse.json({ ...result, action });
  }

  if (action === "set_ready") {
    const minutes = setReadyMinutes(body?.minutes);
    if (minutes === null) {
      return NextResponse.json({ error: `minutes must be a whole number from ${SET_READY_MIN} to ${SET_READY_MAX}, counted from Accept`, code: "invalid_minutes" }, { status: 400 });
    }
    // The one write lives in lib/order-retime.ts, with the tablet's own guard and audit row.
    const result = await retimeOrderForCrm(order.id, minutes, actor);
    if ("error" in result) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    return NextResponse.json({ ok: true, action, ready_by: result.ready_by, ready_minutes: result.ready_minutes, before_ready_by: result.before_ready_by });
  }

  if (action === "driver") {
    const d = parseDriverPush(body?.driver === undefined ? {} : body.driver);
    if ("error" in d) return NextResponse.json({ error: d.error, code: "invalid_driver" }, { status: 400 });
    const res = await setOrderDriver(order.id, d as { clear: boolean; name?: string; status?: string; etaAt?: string | null });
    if (res.error) return NextResponse.json({ error: res.error }, { status: 500 });
    return NextResponse.json({ ok: true, action, changed: res.changed });
  }

  if (action === "picked_up") {
    const refusal = pickedUpRefusal(order);
    if (refusal) return NextResponse.json(refusal, { status: 409 });
    if (order.status === "completed") return NextResponse.json({ ok: true, action, already: true });
    const done = await completeOrderOnPickup(order.id);
    return NextResponse.json({ ok: true, action, already: !done.completed, completed_at: done.completed_at });
  }

  if (action === "reopen") {
    const refusal = reopenRefusal(order, Date.now());
    if (refusal) return NextResponse.json(refusal, { status: 409 });
    const result = await reopenCompletedOrder(order, actor);
    return NextResponse.json({ ok: true, action, ...result });
  }

  if (order.status === "cancelled" || order.status === "completed") {
    return NextResponse.json(
      { error: `this order is ${order.status}; nothing is sent for it again`, code: "order_settled" },
      { status: 409 }
    );
  }

  if (action === "send_to_kitchen") {
    const r = await sendOrderToKitchen(order.id, `advance_release:crm:${actor}`);
    // "in" narrows here; this repo is not strict, so `!r.sent` does not.
    if ("reason" in r) {
      const error =
        r.reason === "already_sent" ? "this order's ticket already went to the kitchen"
        : r.reason === "no_printer" ? "this restaurant has no active printer"
        : r.reason === "zuppler_emails_it" ? "Zuppler emails this order to the restaurant's PC itself; there is no PFD email to send"
        : "order not found";
      return NextResponse.json({ error, code: r.reason }, { status: r.reason === "not_found" ? 404 : 409 });
    }
    return NextResponse.json({ ok: true, action, to: r.to, printers: r.printers ?? null });
  }

  if (action === "reprint") {
    const result = await queueOrderToPrinters(order.id, order.restaurant_id, {
      queuedBy: reprintBy(`crm:${actor}`),
      receivedAt: order.received_at ?? null,
    });
    if (result.refusal) {
      return NextResponse.json({ error: result.message, code: result.refusal }, { status: result.refusal === "restaurant_not_found" ? 404 : 409 });
    }
    return NextResponse.json({
      ok: true,
      action,
      queued: result.queued.map((q) => ({ job_id: q.jobId, device_id: q.deviceId, device_name: q.deviceName, requeued: q.requeued })),
      note: "Queued. The printer prints it on its next poll - typically within a few seconds.",
    });
  }

  // ZP3: the CRM's agents press this by themselves on an unopened order; one held for review waits for a person.
  if (heldForReview(order)) {
    return NextResponse.json({ error: "this order was found long after it was placed and is held for a person; use resend or send_to_kitchen to send it", code: "held_for_review" }, { status: 409 });
  }

  // resend_app
  const { data: restaurant } = await admin.from("restaurants").select("id, app_expected").eq("id", order.restaurant_id).maybeSingle();
  if (!restaurant?.app_expected) {
    return NextResponse.json({ error: "this restaurant is not set up to watch orders on the tablet", code: "app_not_expected" }, { status: 409 });
  }
  const total = order.customer_total == null ? null : Number(order.customer_total);
  const push = await notifyRestaurant(order.restaurant_id, {
    title: `New Order #${order.order_number}`,
    body: total ? `${order.customer_name || "Customer"} - $${total.toFixed(2)}` : "Tap to view the order",
    orderId: order.id,
  });
  const now = new Date().toISOString();
  const outcome = appDeliveryOutcome(push, now);
  // The order's one app row (migration 020) records this attempt, and who asked.
  await admin
    .from("print_jobs")
    .update({
      status: outcome.status,
      delivered_count: outcome.delivered_count,
      sent_at: outcome.sent_at,
      send_error: outcome.send_error,
      finished_at: now,
      queued_by: reprintBy(`crm:${actor}`),
    })
    .eq("order_id", order.id)
    .eq("delivery", "app");

  return NextResponse.json({
    ok: outcome.status === "printed",
    action,
    devices_reached: outcome.delivered_count,
    subscriptions: push.subscriptions,
    error: outcome.send_error,
    note:
      outcome.status === "printed"
        ? `Sent to ${outcome.delivered_count} device(s). The tablet should be chiming.`
        : `Nothing reached a tablet: ${outcome.send_error}`,
  });
}
