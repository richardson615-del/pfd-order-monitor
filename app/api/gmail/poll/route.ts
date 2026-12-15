import { NextRequest, NextResponse } from "next/server";
import { constantTimeEquals } from "@/lib/crm-auth";
import { supabaseAdmin } from "@/lib/supabase-server";
import { listOrderMessageIds, getMessageContent } from "@/lib/gmail";
import {
  parseOrderEmail,
  parseDueTimeToDate,
  moneyToNumber,
  extractOrderNumberFromSubject,
} from "@/lib/parser";
import { ingestOrder } from "@/lib/canonical";
import { extractZupplerOrderUuid, isZupplerOrderEmail } from "@/lib/zuppler-email";
import { ingestZupplerOrderByUuid } from "@/lib/zuppler-ingest";
import { isOrderUpdatedEmail, recordUpdateEmail, updateEmailSettled, updatedOrderNumber, zupplerUuidByNumber } from "@/lib/zuppler-update-email";

import { recordCronRun, checkMonitorAlive } from "@/lib/cron-liveness";
import { composeSmsAlert, sendSms, sendWebhook } from "@/lib/alerts";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Polls every active Gmail inbox for new order emails, parses them, stores
 * them, and sends a push notification. Designed to be called on a schedule
 * (see vercel.json) and protected by CRON_SECRET.
 */
/**
 * The poll has a 60 s function budget (maxDuration). At five hundred
 * restaurants the loop below is the thing that grows, so its wall time is
 * logged on every run and shouted about past 45 s - the point at which the
 * next run is already due and Gmail is being read late.
 */
const POLL_SLOW_MS = 45_000;

export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  // The same two faults the 2026-09-11 review found in the monitor cron, which
  // this check was written alongside and missed by:
  //
  //   if (auth !== `Bearer ${process.env.CRON_SECRET}`)
  //
  // It FAILED OPEN. With CRON_SECRET unset that template is the literal string
  // "Bearer undefined", so a caller sending exactly that header authenticated -
  // to an endpoint that reads restaurant inboxes through stored OAuth tokens.
  // A missing secret has to deny everyone, the same judgement authorizeCrmWrite
  // already made by answering 503.
  //
  // And it compared with !==, which returns as soon as two bytes differ.
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json(
      { error: "CRON_SECRET is not set - the Gmail poll endpoint is disabled" },
      { status: 503 }
    );
  }
  const presented = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!presented || !constantTimeEquals(presented, expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const admin = supabaseAdmin();
  const { data: inboxes, error } = await admin
    .from("monitored_inboxes")
    .select("*")
    .eq("provider", "gmail")
    .eq("is_active", true);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const results: Record<string, any> = {};

  for (const inbox of inboxes || []) {
    if (!inbox.gmail_refresh_token) {
      results[inbox.email_address] = { skipped: "no refresh token" };
      continue;
    }

    try {
      // Look back further on the very first poll, then just cover the gap since last poll.
      const lastPoll = inbox.gmail_last_poll_at
        ? new Date(inbox.gmail_last_poll_at)
        : new Date(Date.now() - 24 * 60 * 60 * 1000);
      // Generous overlap on purpose. The watermark advances on every
      // successful poll, so anything not ingested on the pass it arrived in
      // (sitting in spam, a parse failure, a transient Gmail error) falls
      // outside the window within the overlap and is then invisible forever.
      // Re-scanning is free: ingestOrder de-duplicates on gmail_message_id.
      const overlapSeconds = Number(process.env.GMAIL_POLL_OVERLAP_SECONDS || 3600);
      const afterEpoch = Math.floor(lastPoll.getTime() / 1000) - overlapSeconds;

      const messageIds = await listOrderMessageIds(
        inbox.gmail_refresh_token,
        inbox.sender_filter,
        afterEpoch
      );

      let created = 0;
      // Why a message was skipped, not just how many. "checked: 1, created: 0"
      // is indistinguishable between "already had it" and "could not read the
      // subject", which turns every miss into a guessing game.
      const skipped: Record<string, number> = {};
      const skippedSubjects: string[] = [];
      const note = (reason: string, subject?: string) => {
        skipped[reason] = (skipped[reason] ?? 0) + 1;
        if (subject && skippedSubjects.length < 5) {
          skippedSubjects.push(`${reason}: ${subject.slice(0, 80)}`);
        }
      };
      for (const messageId of messageIds) {
        // Skip if we've already stored this message
        const { data: existing } = await admin
          .from("orders")
          .select("id")
          .eq("gmail_message_id", messageId)
          .maybeSingle();
        if (existing) {
          note("already_ingested");
          continue;
        }

        const { subject, html, internalDate } = await getMessageContent(
          inbox.gmail_refresh_token,
          messageId
        );

        const orderNumber = extractOrderNumberFromSubject(
          subject,
          inbox.subject_pattern
        );
        // PFD's order emails ARE Zuppler emails, relayed. So try Zuppler FIRST:
        // fetching the order from their API gives real items, modifiers and
        // money, where scraping the HTML gives a ticket with an order number
        // and little else. Only the uuid is taken from the email, so this is
        // the same order the webhook would produce.
        if (html && isZupplerOrderEmail(subject, html)) {
          const updated = isOrderUpdatedEmail(subject);
          const updatedNumber = updatedOrderNumber(subject);
          // ZE1: an update email without a readable receipt link still names an order we hold.
          const zupplerUuid =
            (await extractZupplerOrderUuid(html)) ?? (updatedNumber ? await zupplerUuidByNumber(updatedNumber, admin) : null);
          if (zupplerUuid) {
            // ZE1: every "Order Updated" email gets one re-read, unless a
            // revision was stored after it arrived (lib/zuppler-update-email.ts).
            if (updated && (await updateEmailSettled(messageId, zupplerUuid, internalDate, admin))) {
              note("zuppler_update_settled");
              continue;
            }
            const z = await ingestZupplerOrderByUuid(zupplerUuid, { emailReceivedAt: internalDate, firstSeenVia: "email" });
            if (updated) await recordUpdateEmail(messageId, zupplerUuid, internalDate, z.status, admin);
            if (z.status === "created") {
              created++;
            } else if (z.status === "unmapped") {
              console.error(
                "Zuppler email: no restaurant mapped for zuppler_restaurant_id",
                z.zupplerRestaurantId, "- order_uuid", zupplerUuid
              );
              note("zuppler_unmapped_restaurant", subject);
            } else if (z.status === "error") {
              console.error("Zuppler email ingest failed", zupplerUuid, z.error);
              note("zuppler_fetch_error", subject);
            } else {
              note(`zuppler_${z.status}`);
            }
            continue;
          }
          // Recognised as a Zuppler order, but no order uuid could be
          // recovered - the RESTAURANT notification carries only "Accept
          // Order"/"Reject Order" buttons, which must never be followed, and
          // no receipt link.
          //
          // Do NOT fall through to the PFD HTML parser. It cannot read
          // Zuppler's markup (proven twice: 80eb0e25 and fa0cda5d both
          // produced an order with no customer, no items and no totals), and
          // worse, it files the order against whichever restaurant owns the
          // INBOX rather than the one the order is for - so a real order
          // lands on a test restaurant, queues no print job, and prints
          // nowhere. It also records the Gmail message id, which stops the
          // message ever being reprocessed once the webhook is fixed.
          //
          // Skipping loudly is strictly better: the webhook remains the
          // ingest path, and this is a signal that it did not fire.
          console.error(
            "Zuppler order email with no recoverable uuid - webhook may not cover this channel:",
            subject.slice(0, 120)
          );
          note("zuppler_email_no_uuid", subject);
          continue;
        }

        if (!orderNumber) {
          note("subject_did_not_match", subject);
          continue;
        }
        if (!html) {
          note("no_html_body", subject);
          continue;
        }

        const parsed = parseOrderEmail(html);

        const result = await ingestOrder({
          source: "email",
          externalId: messageId,
          restaurantId: inbox.restaurant_id,
          inboxId: inbox.id,
          // AR2: when the email reached the inbox; received_at stays the poll time (tickets read it).
          emailReceivedAt: internalDate,
          orderNumber,
          ticketRestaurantName: parsed.ticketRestaurantName,
          orderType: parsed.orderType,
          dueTime: parseDueTimeToDate(parsed.dueTime)?.toISOString() ?? null,
          customerName: parsed.customerName,
          customerPhone: parsed.customerPhone,
          customerAddress: parsed.customerAddress,
          items: parsed.items,
          itemsTotal: moneyToNumber(parsed.itemsTotal),
          tax: moneyToNumber(parsed.tax),
          serviceFee: moneyToNumber(parsed.serviceFee),
          customerTotal: moneyToNumber(parsed.customerTotal),
          paymentType: parsed.paymentType,
          rawHtml: html,
        });

        if (result.status === "error") {
          console.error("Ingest failed for", messageId, result.error);
          note("ingest_error");
          continue;
        }
        if (result.status === "created") created++;
        else if (result.status === "updated") note("updated");
        else note("duplicate_in_ingest");
      }

      await admin
        .from("monitored_inboxes")
        .update({ gmail_last_poll_at: new Date().toISOString() })
        .eq("id", inbox.id);

      results[inbox.email_address] = {
        checked: messageIds.length,
        created,
        ...(Object.keys(skipped).length ? { skipped } : {}),
        ...(skippedSubjects.length ? { details: skippedSubjects } : {}),
      };
    } catch (err: any) {
      console.error("Poll failed for", inbox.email_address, err);
      results[inbox.email_address] = { error: err.message };
    }
  }

  const durationMs = Date.now() - startedAt;
  const inboxCount = Object.keys(results).length;
  console.log(`gmail poll: ${inboxCount} inbox(es) in ${durationMs} ms`);
  if (durationMs > POLL_SLOW_MS) {
    console.error(`gmail poll SLOW: ${durationMs} ms for ${inboxCount} inbox(es) - within ${POLL_SLOW_MS / 1000}s of the 60s budget`);
  }
  await recordCronRun(admin, "gmail_poll", {
    detail: `${inboxCount} inbox(es) in ${durationMs} ms`,
  });

  // The health monitor cannot report its own death: every check that would
  // notice runs inside it, so when it stops, the silence is indistinguishable
  // from health - which is the exact failure mode this whole monitoring
  // surface exists to remove. This job runs every 2 minutes on an independent
  // Vercel schedule, which makes it the only thing positioned to notice.
  //
  // It reports once (checkMonitorAlive stamps silent_alerted_at) and re-arms
  // when the monitor next completes a run.
  const monitorDown = await checkMonitorAlive(admin);
  if (monitorDown) {
    const text = `🔴 ${monitorDown.title}\n   ${monitorDown.detail}`;
    await sendWebhook(text);
    const sms = composeSmsAlert([monitorDown]);
    if (sms) await sendSms(sms);
    console.error("cron watchdog:", monitorDown.title);
  }

  return NextResponse.json({
    ok: true,
    results,
    ...(monitorDown ? { watchdog: monitorDown.key } : {}),
  });
}
