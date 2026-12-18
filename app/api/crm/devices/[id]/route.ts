import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import { markPrinterExpected, resolveOrCreateRestaurant } from "@/lib/restaurant-resolve";
import { randomBytes } from "crypto";
import { boxText, parseBoxCommand } from "@/lib/orderbox";

export const dynamic = "force-dynamic";

/**
 * POST /api/crm/devices/:id   { action, ...args }
 *
 *   activate | deactivate
 *   rename      { name }
 *   reassign    { restaurant_id }
 *   test_print
 *   box_command { command: "reboot" | "screenshot" | "reprint", order_number? }
 *               (066, PFD's order box) queued for the box's next sync, about
 *               every 15 seconds. One at a time: a new one replaces one not
 *               yet done. GET ./screen returns the latest screenshot.
 *   box_promo   { text | null } the restaurant's idle-screen line on its
 *               order box (120 characters).
 *
 * One endpoint with a named action rather than four verbs, so the CRM has a
 * single call to authorise and audit.
 */

const ACTIONS = ["activate", "deactivate", "rename", "reassign", "test_print", "set_text_scale",
  "reveal_key", "reissue_key", "box_command", "box_promo"] as const;
type Action = (typeof ACTIONS)[number];

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const params = await ctx.params;
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });

  const body = await req.json().catch(() => null);
  const action = String(body?.action ?? "") as Action;
  if (!ACTIONS.includes(action)) {
    return NextResponse.json(
      { error: `action must be one of: ${ACTIONS.join(", ")}` },
      { status: 400 }
    );
  }

  const admin = supabaseAdmin();
  const { data: device } = await admin
    .from("print_devices")
    .select("id, name, is_active, restaurant_id, text_scale")
    .eq("id", params.id)
    .maybeSingle();
  if (!device) {
    return NextResponse.json({ error: "device not found" }, { status: 404 });
  }

  if (action === "box_command") {
    const c = parseBoxCommand(body ?? {});
    if ("error" in c) return NextResponse.json({ error: c.error, code: "invalid_command" }, { status: 400 });
    const now = new Date().toISOString();
    const { error } = await admin
      .from("print_devices")
      .update({ box_command: (c as { command: string }).command, box_command_at: now, box_command_sent_at: null, box_command_done_at: null, box_command_result: null })
      .eq("id", device.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, command: (c as { command: string }).command, queued_at: now, note: "The box picks it up on its next sync, within about 15 seconds." });
  }

  if (action === "box_promo") {
    const raw = body?.text;
    if (raw != null && typeof raw !== "string") return NextResponse.json({ error: "text must be a string or null" }, { status: 400 });
    const text = raw == null ? null : boxText(raw, 120) || null;
    const { error } = await admin.from("restaurants").update({ box_promo: text }).eq("id", device.restaurant_id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, promo: text });
  }

  if (action === "activate" || action === "deactivate") {
    const isActive = action === "activate";
    const { error } = await admin
      .from("print_devices")
      .update({ is_active: isActive })
      .eq("id", device.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, device: { id: device.id, is_active: isActive } });
  }

  // --- key handling -------------------------------------------------------
  // Both actions are audited. The bridge is authenticated by a single shared
  // key, so it cannot know WHO asked - the CRM passes `actor`, and a null
  // actor is recorded as such rather than guessed at.
  if (action === "reveal_key" || action === "reissue_key") {
    const actor = typeof body?.actor === "string" && body.actor.trim()
      ? body.actor.trim().slice(0, 200)
      : null;

    if (action === "reveal_key") {
      const { data: row, error } = await admin
        .from("print_devices").select("device_key").eq("id", device.id).single();
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });

      await admin.from("device_key_audit").insert({
        device_id: device.id, action: "revealed", actor,
        note: "key returned to the CRM bridge",
      });

      return NextResponse.json({
        ok: true,
        device: { id: device.id, name: device.name },
        device_key: row.device_key,
        audited: true,
        note: "This key is a device credential. It was stored in plaintext because the printer presents it verbatim on every poll and cannot hash it. This reveal has been logged.",
      });
    }

    // Reissue. The consequence is the important part of this response.
    const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const chunk = () =>
      Array.from(randomBytes(4)).map((b) => alphabet[b % alphabet.length]).join("");
    const newKey = `PFD-${chunk()}-${chunk()}-${chunk()}`;

    const { error } = await admin
      .from("print_devices").update({ device_key: newKey }).eq("id", device.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    await admin.from("device_key_audit").insert({
      device_id: device.id, action: "reissued", actor,
      note: "previous key invalidated immediately",
    });

    return NextResponse.json({
      ok: true,
      device: { id: device.id, name: device.name },
      device_key: newKey,
      audited: true,
      // Stated plainly, because the printer is now offline and nothing else
      // will say so until someone notices tickets are not coming out.
      impact: {
        old_key_valid: false,
        printer_offline_until_reconfigured: true,
        summary: `The previous key stopped working the moment this returned. ${device.name} will not authenticate, and its tickets will queue unprinted, until someone enters the new key in the printer's WebConfig (Web Service Settings -> Server Direct Print -> ID) and reboots it.`,
      },
    });
  }

  if (action === "set_text_scale") {
    // null is a real value here - "stop overriding, follow the restaurant" -
    // and is not the same as omitting the field.
    const raw = body?.text_scale;
    const scale = raw === null || raw === "" ? null : String(raw);
    if (scale !== null && scale !== "normal" && scale !== "large") {
      return NextResponse.json(
        { error: "text_scale must be 'normal', 'large', or null to inherit" },
        { status: 400 }
      );
    }
    const { error } = await admin
      .from("print_devices").update({ text_scale: scale }).eq("id", device.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, device: { id: device.id, text_scale: scale } });
  }

  if (action === "rename") {
    const name = String(body?.name ?? "").trim();
    if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
    const { error } = await admin
      .from("print_devices")
      .update({ name })
      .eq("id", device.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, device: { id: device.id, name } });
  }

  if (action === "reassign") {
    // Same assumption as create: the restaurant being moved TO may equally
    // not exist here yet, and refusing the move would be the same dead end.
    const resolved = await resolveOrCreateRestaurant({
      restaurantId: body?.restaurant_id,
      crmRestaurantId: body?.crm_restaurant_id,
      restaurantName: body?.restaurant_name ?? body?.restaurant?.name,
    });
    if (!resolved.restaurant) {
      return NextResponse.json({ error: resolved.error }, { status: 400 });
    }
    const target = resolved.restaurant;
    // The device_key deliberately survives a move: the printer follows the
    // hardware, and re-registering would issue a new key and mean a site visit.
    const { error } = await admin
      .from("print_devices")
      .update({ restaurant_id: target.id })
      .eq("id", device.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    // The restaurant receiving the printer now expects one. The one losing it
    // keeps its own flag: a site that had a printer taken away is exactly the
    // gap the "No printer" warning exists to report, so clearing it here would
    // silence the case worth hearing about.
    await markPrinterExpected(target.id);

    return NextResponse.json({
      ok: true,
      device: { id: device.id, restaurant: { id: target.id, name: target.name } },
      restaurant_created: resolved.created,
      ...(resolved.warning ? { warning: resolved.warning } : {}),
    });
  }

  // --- test_print ---------------------------------------------------------
  // Goes through the real pipeline: a real order row, a real print_jobs row,
  // claimed by the printer on its ordinary poll. A separate "just print this"
  // path would prove that path works and tell us nothing about the one that
  // carries actual orders.
  // An email restaurant has no device to test, so a device-scoped test print
  // makes no sense there. The console tests those from the restaurant, not
  // from a printer that does not exist.
  {
    const { data: r } = await admin
      .from("restaurants").select("print_method").eq("id", device.restaurant_id).maybeSingle();
    if (r?.print_method === "email") {
      return NextResponse.json(
        {
          error:
            "this restaurant delivers tickets by email, not to a printer - use POST /api/crm/restaurants/:id/test-email",
        },
        { status: 409 }
      );
    }
  }

  if (!device.is_active) {
    return NextResponse.json(
      {
        error:
          "device is inactive - the printer's poll is rejected while inactive, so the ticket would sit queued forever. Activate it first.",
      },
      { status: 409 }
    );
  }

  const { data: restaurant } = await admin
    .from("restaurants")
    .select("id, name")
    .eq("id", device.restaurant_id)
    .maybeSingle();

  const stamp = new Date();
  const { data: order, error: orderError } = await admin
    .from("orders")
    .insert({
      source: "test",
      external_id: `crm-test:${device.id}:${stamp.getTime()}`,
      restaurant_id: device.restaurant_id,
      order_number: `TEST-${stamp.getTime().toString(36).toUpperCase().slice(-6)}`,
      ticket_restaurant_name: restaurant?.name ?? null,
      order_type: "pickup",
      customer_name: "CRM test print",
      items: [
        { name: "Test ticket", price: "$0.00", modifiers: [`Device: ${device.name}`] },
      ],
      items_total: 0,
      customer_total: 0,
      notes: "Test print issued from the CRM. Not a real order - do not make.",
      received_at: stamp.toISOString(),
      status: "new",
    })
    .select("id, order_number")
    .single();
  if (orderError) {
    return NextResponse.json({ error: orderError.message }, { status: 500 });
  }

  const { data: job, error: jobError } = await admin
    .from("print_jobs")
    .insert({ order_id: order.id, device_id: device.id, queued_by: "test" })
    .select("id")
    .single();
  if (jobError) {
    return NextResponse.json({ error: jobError.message }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    order_id: order.id,
    order_number: order.order_number,
    job_id: job.id,
    note: "Queued. The printer prints it on its next poll - typically within a few seconds.",
  });
}
