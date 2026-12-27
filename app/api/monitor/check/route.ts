import { NextRequest, NextResponse } from "next/server";
import { constantTimeEquals } from "@/lib/crm-auth";
import { supabaseAdmin } from "@/lib/supabase-server";
import { recoverNewlyMappedZupplerOrders, recoverRefusedZupplerOrders, type RecoverResult } from "@/lib/zuppler-recover";
import { collectSnapshot, evaluateHealth, sortIssues, type HealthIssue } from "@/lib/health";
import { composeSmsAlert, composeWebhookAlert, deliveredIssues, sendSms, sendWebhook, twilioConfigured, smsConfigGaps, webhookConfigured } from "@/lib/alerts";
import { recordCronRun, MONITOR_JOB } from "@/lib/cron-liveness";
import { promoteDueEzCaterOrders } from "@/lib/ezcater-promote";
import { releaseAdvanceOrders } from "@/lib/advance-hold";
import { sweepExpiredBusy } from "@/lib/cook-time-data";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/monitor/check   (Authorization: Bearer <CRON_SECRET>)
 *
 * Runs the health checks, remembers what has already been reported, and
 * announces changes. Meant to be called on a schedule alongside the Gmail
 * poll.
 *
 * Every failure this system has produced has been silent - an order reaching
 * the dashboard and never printing, a Gmail token dying, a printer going
 * quiet. All of it is visible in the admin panel, but only to someone who
 * happens to look. This is what does the looking.
 *
 * Two delivery channels, on purpose. ALERT_WEBHOOK_URL (Slack/Discord) is
 * free and glanceable so it gets everything; Twilio SMS costs money per
 * segment and interrupts someone, so it gets criticals only. With neither
 * configured the checks still run and record state.
 */
export async function GET(req: NextRequest) {
  // Two things wrong with the version this replaces, both found in the
  // 2026-09-11 security review:
  //
  //   if (req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`)
  //
  // It FAILED OPEN. With CRON_SECRET unset, that template is the literal
  // string "Bearer undefined", so sending exactly that header authenticated -
  // and this endpoint sends SMS. A missing secret has to deny everyone, the
  // same judgement authorizeCrmWrite already made by answering 503.
  //
  // And it compared with !==, which returns as soon as two bytes differ.
  // constantTimeEquals existed in this codebase and was used by one of the
  // three shared-secret checks.
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json(
      { error: "CRON_SECRET is not set - the monitor endpoint is disabled" },
      { status: 503 }
    );
  }
  const presented = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!presented || !constantTimeEquals(presented, expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // CRM Ticket #1429: advance orders held at ingest get their paper at
  // due - 45 min. FIRST, before the health checks: a kitchen's ticket must not
  // wait on (or be lost to) a slow alert send, an unwritable alert store or a
  // snapshot that throws further down. Its own try; the sweep does not throw anyway.
  let advance: { checked: number; released: number; restamped: number; errors: number } | null = null;
  try {
    advance = await releaseAdvanceOrders();
  } catch (err) {
    console.error("monitor: advance-order release sweep failed -", err instanceof Error ? err.message : err);
  }

  // Zuppler orders whose only delivery was refused (unsigned): fetched from
  // Zuppler's API when ZUPPLER_ACCEPT_UNSIGNED is on. Before the health checks,
  // so a recovered order no longer reads as lost. Its own try.
  let recover: RecoverResult | null = null;
  try {
    recover = await recoverRefusedZupplerOrders();
  } catch (err) {
    console.error("monitor: refused-order recovery failed -", err instanceof Error ? err.message : err);
  }

  // Orders dropped as unmapped whose listing was registered afterwards (last 3 hours). Its own try.
  let recoverMapped: RecoverResult | null = null;
  try {
    recoverMapped = await recoverNewlyMappedZupplerOrders();
  } catch (err) {
    console.error("monitor: newly-mapped order recovery failed -", err instanceof Error ? err.message : err);
  }

  const issues = sortIssues(evaluateHealth(await collectSnapshot(), new Date()));
  const admin = supabaseAdmin();
  const now = new Date().toISOString();

  const { data: open } = await admin
    .from("monitor_alerts")
    .select("key, notified_at")
    .is("resolved_at", null);
  const openKeys = new Set((open ?? []).map((a) => a.key));
  const currentKeys = new Set(issues.map((i) => i.key));
  // Open, but nobody was ever successfully told. See below.
  const undelivered = new Set(
    (open ?? []).filter((a) => !a.notified_at).map((a) => a.key)
  );

  // "Needs telling" is not the same as "newly appeared". An alert whose
  // delivery failed is still undelivered on the next run, and marking it
  // notified regardless meant a failed send was never retried - the alert
  // was recorded as sent, and the problem went unreported until someone
  // happened to read the endpoint. A printer that is still offline is worth
  // one more attempt.
  const fresh = issues.filter((i) => !openKeys.has(i.key) || undelivered.has(i.key));

  // supabase-js reports failures in `error` rather than throwing, so an
  // unwritable store is silent - and silence here is dangerous in a specific
  // way: without persisted state every run sees every issue as new, so a
  // standing problem would alert on every single run. That is the alert
  // fatigue this table exists to prevent, so treat it as fatal.
  //
  // Two bulk upserts, not one per issue: the loop was a round trip per open
  // alert per minute (2.36 million in the 2026-11-11 query report). Split by
  // whether the alert is already open, because a bulk upsert writes the same
  // columns for every row and only new alerts get first_seen_at/notified_at.
  let storeError: string | null = null;
  const row = (i: HealthIssue) => ({
    key: i.key,
    severity: i.severity,
    title: i.title,
    detail: i.detail,
    last_seen_at: now,
    resolved_at: null,
  });
  const existingRows = issues.filter((i) => openKeys.has(i.key)).map(row);
  // notified_at is set AFTER a successful send, not here - writing it
  // now would record an alert as delivered before anyone tried to
  // deliver it, which is how a failed text becomes a silent one.
  const newRows = issues.filter((i) => !openKeys.has(i.key)).map((i) => ({ ...row(i), first_seen_at: now, notified_at: null }));
  for (const rows of [existingRows, newRows]) {
    if (!rows.length) continue;
    const { error } = await admin.from("monitor_alerts").upsert(rows, { onConflict: "key" });
    if (error) {
      storeError = error.message;
      break;
    }
  }

  // Anything previously open and no longer reported has cleared.
  const resolvedKeys = [...openKeys].filter((k) => !currentKeys.has(k));
  if (!storeError && resolvedKeys.length) {
    const { error } = await admin
      .from("monitor_alerts")
      .update({ resolved_at: now })
      .in("key", resolvedKeys);
    if (error) storeError = error.message;
  }

  if (storeError) {
    // Deliberately no notification: with no memory, notifying would repeat
    // the same alert every run until someone muted the channel. The issues
    // are still returned here and visible to anyone calling the endpoint,
    // and this is now loud in the logs and the response.
    console.error("monitor: alert store unavailable, notifications suppressed", storeError);
    return NextResponse.json(
      {
        ok: false,
        error: `alert store unavailable: ${storeError}`,
        hint: "monitor_alerts table missing or unwritable - see db/migrations/005_monitor_alerts.sql",
        checked_at: now,
        open: issues.length,
        notifications_suppressed: true,
        issues,
      },
      { status: 500 }
    );
  }

  let sms = { sent: 0, failed: 0 };
  let webhookOk: boolean | null = null; // null = nothing to post this run
  if (fresh.length) {
    const post = composeWebhookAlert(fresh);
    webhookOk = await sendWebhook(post.text);
    // Criticals only, and one message however many there are.
    const text = composeSmsAlert(fresh);
    if (text) sms = await sendSms(text);

    // Mark delivered only what actually got through, webhook included: a
    // failed post used to be stamped as sent and was never tried again.
    // With no channel configured at all there is nothing to retry towards,
    // so those are stamped too (deliveredIssues).
    const delivered = deliveredIssues(
      fresh,
      { configured: webhookConfigured(), ok: webhookOk, included: post.included },
      { configured: twilioConfigured(), sent: sms.sent }
    );
    if (delivered.length) {
      const { error } = await admin
        .from("monitor_alerts")
        .update({ notified_at: now })
        .in("key", delivered.map((i) => i.key));
      if (error) console.error("monitor: could not record delivery, these will repeat next run -", error.message);
    }
    if (delivered.length < fresh.length) {
      const told = new Set(delivered);
      console.error(
        "monitor: alert raised but NOT delivered - will retry next run",
        { keys: fresh.filter((i) => !told.has(i)).map((i) => i.key), webhook_ok: webhookOk, sms_failed: sms.failed }
      );
    }
  }
  if (resolvedKeys.length) {
    await sendWebhook(`✅ Order Monitor: ${resolvedKeys.length} issue(s) cleared.`);
  }

  // ezCater orders whose hand-off has come inside their location's lead time
  // go to the kitchen now (migration 050). Its own try: a promotion problem
  // must never stop the health checks above from being recorded.
  let ezcater: { checked: number; promoted: number; errors: number } | null = null;
  try {
    ezcater = await promoteDueEzCaterOrders();
  } catch (err) {
    console.error("monitor: ezCater promotion sweep failed -", err instanceof Error ? err.message : err);
  }

  // BT1: a busy boost past its end is cleared and logged here, every minute.
  // Readers already ignore it by the clock; this is what tells dispatch it ended.
  try {
    await sweepExpiredBusy(admin);
  } catch (err) {
    console.error("monitor: busy boost sweep failed -", err instanceof Error ? err.message : err);
  }

  // Stamped on COMPLETION, not on entry: a cron that fires every 15 minutes
  // and throws every time is dead in every way that matters, and recording it
  // on arrival would report it as healthy. Clearing silent_alerted_at here is
  // what re-arms the Gmail poll's watchdog after a recovery.
  await recordCronRun(admin, MONITOR_JOB, {
    detail: `${issues.length} open, ${fresh.length} new, ${resolvedKeys.length} resolved`,
  });

  return NextResponse.json({
    ok: true,
    checked_at: now,
    open: issues.length,
    new: fresh.length,
    resolved: resolvedKeys.length,
    recover,
    recoverMapped,
    ezcater,
    advance,
    channels: {
      webhook: webhookConfigured(),
      webhook_ok: webhookOk,
      sms: twilioConfigured(),
      // Names only, never values - so a dead channel says which piece is missing.
      ...(twilioConfigured() ? {} : { sms_missing: smsConfigGaps() }),
      sms_sent: sms.sent,
      sms_failed: sms.failed,
    },
    issues,
  });
}
