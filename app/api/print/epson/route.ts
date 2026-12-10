import { isHeldFirmware } from "@/lib/printers/eatabit-firmware";
import { NextRequest, NextResponse } from "next/server";
import { pollPlan, shouldStampDevice } from "@/lib/print-poll";
import { supabaseAdmin } from "@/lib/supabase-server";
import { buildTicket, toEposPrintXml } from "@/lib/ticket";
import { renderHeader, renderFooter, toEposImageXml, DEFAULT_FOOTER_TEXT_MARK } from "@/lib/ticket-raster";
import { claimDecision, expiredReason, failureTransition, isResendJob, isUpdateJob, printMaxAgeMs, HOLD_RETRY_MS } from "@/lib/print-policy";
import { resentBanner, updatedBanner } from "@/lib/crm-orders";
import { readyByFor } from "@/lib/ready-timer";
import { isValidPrepMinutes } from "@/lib/countdown";
import { isTextOnlyPrinter, eatabitPrinterName } from "@/lib/printers/text-only";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Epson Server Direct Print endpoint.
 *
 * The printer polls THIS url on a timer and prints whatever we return, so a
 * site needs no agent, no PC and no app - only the printer. That is the
 * difference between shipping a box to a restaurant and installing software
 * there, which is what makes it the scalable deployment.
 *
 * Protocol (Server Direct Print User's Manual, rev K):
 *
 *   printer -> us   POST application/x-www-form-urlencoded
 *                   ConnectionType=GetRequest&ID=<id set in WebConfig>
 *   us -> printer   200 text/xml  <PrintRequestInfo Version="2.00">...
 *                   or an EMPTY body when there is nothing to print
 *   printer -> us   ConnectionType=SetResponse&ID=...&ResponseFile=<result xml>
 *   us -> printer   200 empty
 *
 * The WebConfig "ID" field carries our existing print_devices.device_key, so
 * this reuses the same device identity as the pull agent.
 */

/** Nothing to print / not our device: an empty 200 keeps the printer polling. */
const empty = () =>
  new NextResponse("", { status: 200, headers: { "Content-Type": "text/xml; charset=utf-8" } });

const xml = (body: string) =>
  new NextResponse(body, { status: 200, headers: { "Content-Type": "text/xml; charset=utf-8" } });

/**
 * printjobid has a modest length limit and our job ids are 36-char uuids, so
 * send the hyphen-stripped uuid (32 chars) and match on it coming back.
 */
const toJobId = (uuid: string) => uuid.replace(/-/g, "");

async function findDevice(deviceKey: string, userAgent: string | null = null) {
  const admin = supabaseAdmin();
  const { data: device } = await admin
    .from("print_devices")
    .select("id, restaurant_id, name, text_scale, last_seen_at, app_version, printer_name")
    .eq("device_key", deviceKey)
    .eq("is_active", true)
    .maybeSingle();
  if (!device) return null;

  // Same device-health stamping as the pull agent, so /admin shows liveness
  // regardless of which transport a site uses.
  // An Eatabit also says so in printer_name, which ingest reads to hold its advance orders (lib/advance-order.ts).
  const eatabit = eatabitPrinterName(userAgent);
  if (
    shouldStampDevice({
      lastSeenAt: device.last_seen_at,
      appVersion: device.app_version,
      printerName: device.printer_name,
      wantPrinterName: eatabit,
      now: Date.now(),
    })
  ) {
    await admin
      .from("print_devices")
      .update({ last_seen_at: new Date().toISOString(), app_version: "server-direct-print", ...(eatabit ? { printer_name: eatabit } : {}) })
      .eq("id", device.id);
  }

  return device;
}

/** The DUE line, lifted for the raster header so it is not printed twice. */
function dueLineOf(lines: any[]): string | null {
  const l = lines.find((x: any) => /^DUE /.test(x.text ?? ""));
  return l ? l.text : null;
}

/**
 * The body between the header and footer blocks, which the raster now owns.
 * Bounded by the ORDER # line and the heavy rule that opens the footer.
 */
function sliceBody(lines: any[]): any[] {
  const start = lines.findIndex((l: any) => /^ORDER #/.test(l.text ?? ""));
  const end = lines.findIndex((l: any, i: number) => i > start && /^=+$/.test(l.text ?? ""));
  if (start === -1) return lines;
  return lines.slice(start, end === -1 ? lines.length : end);
}

async function handleGetRequest(deviceKey: string, textOnly = false, userAgent: string | null = null) {
  const device = await findDevice(deviceKey, userAgent);
  if (!device) return empty();
  // A box on held firmware gets nothing until it updates (jobs stay queued).
  if (isHeldFirmware(userAgent)) return empty();

  const admin = supabaseAdmin();
  const nowMs = Date.now();
  const staleCutoff = new Date(nowMs - 2 * 60 * 1000).toISOString();

  // One light read of this printer's open jobs decides what the poll has to do.
  // An idle printer (nearly every poll) used to run two releasing UPDATEs and
  // the full queued read every few seconds - about 10 million statements in
  // the 2026-11-11 report. Now an idle poll is this read and nothing else.
  const { data: open } = await admin
    .from("print_jobs")
    .select("id, status, claimed_at, held_at")
    .eq("device_id", device.id)
    .in("status", ["queued", "claimed", "held"])
    // "queued" sorts first descending, so a pile of parked jobs can never
    // hide a queued one behind the limit.
    .order("status", { ascending: false })
    .limit(50);
  const plan = pollPlan(open ?? [], { now: nowMs, staleClaimMs: 2 * 60 * 1000, holdRetryMs: HOLD_RETRY_MS });
  if (plan.idle) return empty();

  // Re-offer anything claimed but never reported (printer lost power mid-job).
  if (plan.staleClaimed.length) {
    await admin
      .from("print_jobs")
      .update({ status: "queued", claimed_at: null })
      .in("id", plan.staleClaimed)
      .eq("status", "claimed")
      .lt("claimed_at", staleCutoff);
  }

  // Release what the printer parked (out of paper, cover open) once it has
  // had a couple of minutes: this poll is the device saying it is alive, and
  // a roll that was changed in the meantime prints now. A hold that keeps
  // coming back is re-held by the result, not retried - see the SetResponse
  // half - and fails with the reason after an hour (lib/print-policy.ts).
  if (plan.heldDue.length) {
    await admin
      .from("print_jobs")
      .update({ status: "queued", claimed_at: null })
      .in("id", plan.heldDue)
      .eq("status", "held")
      .lt("held_at", new Date(nowMs - HOLD_RETRY_MS).toISOString());
  }

  if (!plan.readQueued) return empty();

  const { data: queued } = await admin
    .from("print_jobs")
    .select(
      `id, order_id, kind, document, manual_reprint_at, queued_by,
       orders ( order_number, ticket_no, source, ticket_restaurant_name, order_type, due_time,
                customer_name, customer_phone, customer_address, items, items_total,
                tax, service_fee, delivery_fee, tip, customer_total, payment_type,
                notes, received_at, footer_resolved, last_update:raw_payload->last_update,
                restaurants ( name, ticket_footer_text, ticket_footer_url, ticket_text_scale,
                              ticket_design_style, ticket_logo_b64,
                              ticket_footer_mode, ticket_footer_image_b64 ) )`
    )
    .eq("device_id", device.id)
    .eq("status", "queued")
    .order("queued_at", { ascending: true })
    // A handful, not one: the oldest may be expired below, and the printer
    // should still get a ticket on this poll rather than the next.
    .limit(10);

  if (!queued?.length) return empty();

  // How old is too old. An order past PRINT_MAX_AGE_HOURS is expired here,
  // at the moment it would have gone to paper - never printed, never a
  // ticket for the tech team - unless somebody pressed Print for it in the
  // last ten minutes. This is the rule the eleven-day-old ticket lacked.
  const maxAgeMs = printMaxAgeMs();
  const expired = queued.filter(
    (j: any) => claimDecision({ receivedAt: j.orders?.received_at, manualReprintAt: j.manual_reprint_at, now: nowMs, maxAgeMs }) === "expire"
  );
  for (const j of expired as any[]) {
    await admin
      .from("print_jobs")
      .update({ status: "expired", error: expiredReason(j.orders.received_at, nowMs), finished_at: new Date(nowMs).toISOString(), claimed_at: null })
      .eq("id", j.id)
      .eq("status", "queued");
  }
  const expiredIds = new Set(expired.map((j: any) => j.id));

  // A job is printable if it has something to print: an order to render, or a
  // document already composed for it (migration 029 - the tablet-login
  // ticket). A job with neither is a bug upstream, and skipping it is what
  // keeps the printer polling rather than being handed an empty ticket.
  //
  // One job per response. PrintRequestInfo 1.00 carries no printjobid, so
  // results are matched back by oldest-outstanding-claim - which is only
  // unambiguous with a single job in flight. The printer polls every few
  // seconds, so a queue drains almost as fast either way.
  const printable = queued.filter((j: any) => !expiredIds.has(j.id) && (j.orders || Array.isArray(j.document))).slice(0, 1);
  if (!printable.length) return empty();

  // Claim before handing them over, so a second poll cannot print them twice.
  await admin
    .from("print_jobs")
    .update({ status: "claimed", claimed_at: new Date().toISOString() })
    .in("id", printable.map((j: any) => j.id))
    .eq("status", "queued");

  const cols = Number(process.env.TICKET_COLS || 48);
  const blocks = (
    await Promise.all(
      printable.map(async (job: any) => {
        // A document carries its own lines and none of the restaurant's
        // branding - no logo header, no "scan to order again" footer. That is
        // the point: a ticket with a password on it should not also be a
        // marketing surface, and the raster header names the restaurant as
        // though this were their food.
        if (Array.isArray(job.document)) {
          const data =
            `<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">` +
            toEposPrintXml(job.document, cols, { wrap: false }) +
            `<feed line="3"/><cut type="feed"/></epos-print>`;
          return `<ePOSPrint><Parameter><devid>local_printer</devid><timeout>20000</timeout></Parameter><PrintData>${data}</PrintData></ePOSPrint>`;
        }

        const r = job.orders?.restaurants;
        // Device setting wins; null means inherit the restaurant's default.
        const scale = textOnly ? "large" : ((device as any).text_scale || r?.ticket_text_scale || "normal");
        const design = {
          style: r?.ticket_design_style || "bold",
          footerText: r?.ticket_footer_text,
          footerUrl: r?.ticket_footer_url,
        };

        // A footer resolved at ingest wins over the static columns. Printing
        // never computes one - it only reads what was already decided.
        const resolved = job.orders?.footer_resolved as
          | { text?: string; url?: string | null }
          | null;
        const footerContent = resolved?.text
          ? { text: resolved.text, url: resolved.url ?? null }
          : { text: r?.ticket_footer_text, url: r?.ticket_footer_url };

        const lines = buildTicket(job.orders, cols, footerContent, { scale });

        if (textOnly) {
          // Everything as text: the restaurant name promoted to double size
          // so it reads as the header, and no images anywhere.
          const name = r?.name || job.orders?.ticket_restaurant_name;
          const textLines = lines.map((l: any) =>
            name && l.text === name && !l.size ? { ...l, size: "double" as const, bold: true } : l
          );
          const lead = leadBanner(job);
          if (lead.length) textLines.unshift(...lead);
          return `<ePOSPrint><Parameter><devid>local_printer</devid><timeout>20000</timeout></Parameter><PrintData>${toEposPrintXml(textLines, cols)}</PrintData></ePOSPrint>`;
        }

        // The raster blocks own the header and footer, so the text renderer's
        // versions are dropped rather than printed twice.
        const bodyLines = sliceBody(lines);

        // A resend from the CRM's Orders area leads with RESENT (2026-09-29),
        // on the raster layout and the text-only fallback alike.
        // OE2 (2026-11-10): an UPDATED order leads with UPDATED and what changed.
        const banner = leadBanner(job);
        if (banner.length) {
          bodyLines.unshift(...banner);
          lines.unshift(...banner);
        }

        let head = "";
        let foot = "";
        try {
          const logo = r?.ticket_logo_b64 ? Buffer.from(r.ticket_logo_b64, "base64") : null;
          const header = await renderHeader({
            restaurantName: r?.name || job.orders?.ticket_restaurant_name || "PFD ORDER",
            orderType: job.orders?.order_type || "order",
            dueText: dueLineOf(lines),
            design, logo,
          });
          head = toEposImageXml(header);
          // A dynamic template supplies text and a QR target, so forcing the
          // footer to "image" would throw its coupon code away. Image mode is
          // therefore a STATIC-engine choice only.
          const footerMode =
            resolved?.text ? "qr_with_text" : (r?.ticket_footer_mode || "qr_with_text");
          const footerImage =
            footerMode === "image" && r?.ticket_footer_image_b64
              ? Buffer.from(r.ticket_footer_image_b64, "base64")
              : null;

          const footer = await renderFooter({
            text: (footerContent.text || "").trim() || DEFAULT_FOOTER_TEXT_MARK,
            url: footerContent.url, design,
            mode: footerMode as any,
            image: footerImage,
          });
          foot = toEposImageXml(footer);
        } catch (err) {
          // A design that will not render must never cost the kitchen its
          // ticket - fall back to the all-text layout, loudly.
          console.error("ticket raster failed, printing text-only:", err instanceof Error ? err.message : err);
          return `<ePOSPrint><Parameter><devid>local_printer</devid><timeout>10000</timeout></Parameter><PrintData>${toEposPrintXml(lines, cols)}</PrintData></ePOSPrint>`;
        }

        const body = toEposPrintXml(bodyLines, cols, { wrap: false });
        const data =
          `<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">` +
          head + body + foot +
          `<feed line="3"/><cut type="feed"/></epos-print>`;
        return `<ePOSPrint><Parameter><devid>local_printer</devid><timeout>20000</timeout></Parameter><PrintData>${data}</PrintData></ePOSPrint>`;
      })
    )
  ).join("");

  // Version 1.00: supported by every TM-i firmware. 2.00 adds printjobid but
  // needs firmware 4.1+, and this printer answers it with SchemaError - which
  // surfaces as a failed print, not a clear error, so compatibility wins.
  return xml(
    `<?xml version="1.0" encoding="utf-8"?>\n<PrintRequestInfo Version="1.00">${blocks}</PrintRequestInfo>`
  );
}

async function handleSetResponse(deviceKey: string, responseFile: string) {
  const device = await findDevice(deviceKey);
  if (!device) return empty();

  const jobIdRaw = responseFile.match(/<printjobid>([^<]*)<\/printjobid>/i)?.[1]?.trim();
  const success = /success="true"/i.test(responseFile);
  const code = responseFile.match(/code="([^"]*)"/i)?.[1] || "";

  const admin = supabaseAdmin();

  // Version 1.00 responses carry no printjobid, so fall back to the oldest
  // outstanding claim for this device rather than dropping the result.
  const { data: claimed } = await admin
    .from("print_jobs")
    .select("id, attempts, held_since")
    .eq("device_id", device.id)
    .eq("status", "claimed")
    .order("claimed_at", { ascending: true });

  const job = jobIdRaw
    ? claimed?.find((j) => toJobId(j.id) === jobIdRaw)
    : claimed?.[0];

  if (!job) return empty();

  if (success) {
    await admin
      .from("print_jobs")
      .update({ status: "printed", finished_at: new Date().toISOString() })
      .eq("id", job.id);
    const { data: full } = await admin
      .from("print_jobs").select("order_id").eq("id", job.id).maybeSingle();
    if (full?.order_id) {
      await admin
        .from("orders")
        .update({ status: "printed", printed_at: new Date().toISOString() })
        .eq("id", full.order_id);
    }
    return empty();
  }

  // The printer's code, in plain English, and what it does to the job:
  // out of paper / cover open HOLDS it for a person rather than burning
  // three attempts in fifteen seconds; anything else is a real attempt.
  const nowIso = new Date().toISOString();
  const next = failureTransition({ code, attempts: job.attempts ?? 0, heldSince: job.held_since, now: Date.now() });
  console.error("Server Direct Print failed", { jobId: job.id, code, status: next.status, attempts: next.attempts });
  await admin
    .from("print_jobs")
    .update({
      status: next.status,
      attempts: next.attempts,
      error: next.error.slice(0, 500),
      claimed_at: null,
      finished_at: next.status === "failed" ? nowIso : null,
      ...(next.status === "held" ? { held_at: nowIso, held_since: job.held_since ?? nowIso } : {}),
    })
    .eq("id", job.id);

  return empty();
}

/**
 * The Eatabit's MENU button: the kitchen picks how many minutes an order
 * needs, and the box posts it here. Same effect as Accept-with-minutes on
 * the tablet (app/api/orders/[id] PATCH): accepted_at is stamped once,
 * ready_minutes and ready_by are set, and the CRM shows the driver the
 * same clock. The order is named by its order_number, which is what the
 * ticket shows, scoped to the device's restaurant.
 */
async function handleSetReadyTime(deviceKey: string, orderNumber: string, minutesRaw: string) {
  const device = await findDevice(deviceKey);
  if (!device) return empty();
  const minutes = Number(minutesRaw);
  if (!orderNumber || !isValidPrepMinutes(minutes)) return new NextResponse("bad request", { status: 400 });
  const admin = supabaseAdmin();
  const { data: order } = await admin
    .from("orders")
    .select("id, accepted_at, status, ready_at")
    .eq("restaurant_id", device.restaurant_id)
    .eq("order_number", orderNumber)
    .order("received_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!order) return new NextResponse("order not found", { status: 404 });
  if (order.status === "cancelled" || order.status === "completed") return new NextResponse(`order ${order.status}`, { status: 409 });
  const now = new Date().toISOString();
  const acceptedAt = order.accepted_at ?? now;
  const readyBy = readyByFor(acceptedAt, minutes);
  const { error } = await admin
    .from("orders")
    .update({ accepted_at: acceptedAt, ...(order.accepted_at ? {} : { accepted_via: "printer" }), ready_minutes: minutes, ready_by: readyBy, ready_at: null })
    .eq("id", order.id);
  if (error) return new NextResponse("update failed", { status: 500 });
  return new NextResponse(`ready by ${readyBy}`, { status: 200, headers: { "Content-Type": "text/plain" } });
}

export async function POST(req: NextRequest) {
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await req.text());
  } catch {
    return empty();
  }

  const connectionType = form.get("ConnectionType") || "";
  const deviceKey = (form.get("ID") || "").trim();
  if (!deviceKey) return empty();

  const userAgent = req.headers.get("user-agent");
  if (connectionType === "GetRequest") return handleGetRequest(deviceKey, isTextOnlyPrinter(userAgent), userAgent);
  if (connectionType === "SetReadyTime") {
    return handleSetReadyTime(deviceKey, (form.get("OrderNumber") || "").trim(), form.get("Minutes") || "");
  }
  if (connectionType === "SetResponse") {
    return handleSetResponse(deviceKey, form.get("ResponseFile") || "");
  }

  // Status notification and anything else: acknowledge with an empty response.
  return empty();
}

/**
 * The lines a ticket leads with: RESENT for a resend (2026-09-29); UPDATED
 * plus what changed for an order the CRM updated (OE2, 2026-11-10). Nothing
 * for a first print or a plain reprint.
 */
function leadBanner(job: any): Array<{ text: string; align?: "center"; bold?: boolean; reverse?: boolean }> {
  if (isUpdateJob(job.queued_by)) {
    const summary: string[] = Array.isArray(job.orders?.last_update?.summary) ? job.orders.last_update.summary.filter((l: unknown) => typeof l === "string") : [];
    return [
      { text: updatedBanner(job.orders?.order_number), align: "center", bold: true, reverse: true },
      ...summary.map((l) => ({ text: l, bold: true })),
      { text: "" },
    ];
  }
  if (isResendJob(job.queued_by)) return [{ text: resentBanner(job.orders?.order_number), align: "center", bold: true, reverse: true }, { text: "" }];
  return [];
}
