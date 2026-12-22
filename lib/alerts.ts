/**
 * Alert delivery. Two channels with deliberately different thresholds.
 *
 * A webhook (Slack/Discord) is free and glanceable, so it gets everything.
 * SMS costs money per segment and interrupts someone's evening, so it gets
 * only what genuinely means orders are not reaching a kitchen right now.
 * Texting someone a warning they cannot act on is how a channel gets muted,
 * and a muted channel is worse than no channel.
 */
import type { HealthIssue } from "./health";

/** Two SMS segments. Longer costs more and gets truncated by carriers anyway. */
const SMS_MAX = 300;

const truncate = (s: string, max: number) =>
  s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;

/**
 * The text to send, or null when nothing warrants one.
 *
 * Only criticals. A burst becomes ONE message with a count and the first few
 * titles - ten separate texts for one power cut would train people to ignore
 * the eleventh, which might be the real one.
 */
export function composeSmsAlert(newIssues: HealthIssue[]): string | null {
  const critical = newIssues.filter((i) => i.severity === "critical");
  if (critical.length === 0) return null;

  if (critical.length === 1) {
    return truncate(`PFD Order Monitor: ${critical[0].title}. ${critical[0].detail}`, SMS_MAX);
  }

  const head = `PFD Order Monitor: ${critical.length} critical issues. `;
  const titles: string[] = [];
  for (const i of critical) {
    const next = [...titles, i.title].join("; ");
    if (head.length + next.length > SMS_MAX - 20) break;
    titles.push(i.title);
  }
  const more = critical.length - titles.length;
  return truncate(head + titles.join("; ") + (more > 0 ? `; +${more} more` : ""), SMS_MAX);
}

/**
 * Texts are paused unless ALERT_SMS_ENABLED is "1" (2026-10-11, Matt: "stop
 * sending order monitor texts, no one needs txt for those right now").
 * Paused = no SMS channel at all, so alerts are stamped as handled instead of
 * retried every run. Turning texts back on is that one env var.
 */
export function smsEnabled(): boolean {
  return process.env.ALERT_SMS_ENABLED === "1";
}

/** Recipients from ALERT_SMS_TO, comma or space separated. */
export function smsRecipients(): string[] {
  return (process.env.ALERT_SMS_TO || "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Which SMS settings are absent, by NAME only - never values.
 *
 * twilioConfigured() answers "can we text?" with a bare boolean, which is
 * enough to suppress sending but useless for fixing it: an empty env var and
 * a missing one look identical, and a var can exist in the dashboard with no
 * value behind it. Naming the gap turns a redeploy-and-guess loop into one
 * obvious fix.
 */
export function smsConfigGaps(): string[] {
  const gaps: string[] = [];
  if (!process.env.TWILIO_ACCOUNT_SID) gaps.push("TWILIO_ACCOUNT_SID");
  if (!process.env.TWILIO_AUTH_TOKEN) gaps.push("TWILIO_AUTH_TOKEN");
  if (!process.env.TWILIO_FROM_NUMBER) gaps.push("TWILIO_FROM_NUMBER");
  if (!smsRecipients().length) gaps.push("ALERT_SMS_TO");
  return gaps;
}

export function twilioConfigured(): boolean {
  return smsEnabled() && !!(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_FROM_NUMBER &&
    smsRecipients().length
  );
}

/**
 * Sends one SMS per recipient via Twilio's REST API - plain fetch with basic
 * auth, no SDK. Never throws: a delivery failure must not break the health
 * check that produced the alert.
 */
export async function sendSms(body: string): Promise<{ sent: number; failed: number }> {
  if (!twilioConfigured()) return { sent: 0, failed: 0 };

  const sid = process.env.TWILIO_ACCOUNT_SID!;
  const token = process.env.TWILIO_AUTH_TOKEN!;
  const from = process.env.TWILIO_FROM_NUMBER!;
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
  const auth = Buffer.from(`${sid}:${token}`).toString("base64");

  let sent = 0;
  let failed = 0;
  for (const to of smsRecipients()) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ To: to, From: from, Body: body }),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        sent++;
      } else {
        failed++;
        // Log the reason, never the credentials.
        console.error("Twilio SMS failed", res.status, (await res.text()).slice(0, 200));
      }
    } catch (err) {
      failed++;
      console.error("Twilio SMS error", err instanceof Error ? err.message : err);
    }
  }
  return { sent, failed };
}

/** Discord refuses a message over 2,000 characters, so one longer than this would fail on every retry. */
const WEBHOOK_MAX = 1900;

export function webhookConfigured(): boolean {
  return !!process.env.ALERT_WEBHOOK_URL;
}

const issueLine = (i: HealthIssue) =>
  `${i.severity === "critical" ? "\u{1F534}" : "\u{1F7E1}"} ${i.title}\n   ${i.detail}`;

/**
 * One webhook message, holding as many issues as fit, in the order given.
 * `included` is what the message really names: only those may be marked
 * delivered. The rest go out on the next run, a minute later.
 */
export function composeWebhookAlert(newIssues: HealthIssue[]): { text: string; included: HealthIssue[] } {
  const head = `*Order Monitor: ${newIssues.length} new issue${newIssues.length === 1 ? "" : "s"}*`;
  const room = WEBHOOK_MAX - head.length - 40; // 40: the "more to follow" line
  const included: HealthIssue[] = [];
  let body = "";
  for (const i of newIssues) {
    const next = `${body}\n\n${truncate(issueLine(i), room - 2)}`;
    if (next.length > room) break;
    body = next;
    included.push(i);
  }
  const more = newIssues.length - included.length;
  return { text: head + body + (more > 0 ? `\n\n(+${more} more to follow)` : ""), included };
}

/**
 * Which of the new issues somebody was actually told about, so everything else
 * is tried again on the next run. A webhook that is configured and failed is
 * not a delivery. An issue with no channel to go to (nothing configured, or a
 * warning when only texts are) counts as handled: there is nothing to retry
 * towards. Paused texts are no channel (smsEnabled).
 */
export function deliveredIssues(
  fresh: HealthIssue[],
  webhook: { configured: boolean; ok: boolean; included: HealthIssue[] },
  sms: { configured: boolean; sent: number }
): HealthIssue[] {
  const posted = new Set(webhook.included.map((i) => i.key));
  return fresh.filter((i) => {
    const textable = sms.configured && i.severity === "critical";
    if (!webhook.configured && !textable) return true;
    return (webhook.configured && webhook.ok && posted.has(i.key)) || (textable && sms.sent > 0);
  });
}

/** Slack/Discord-compatible webhook. Also never throws. */
export async function sendWebhook(text: string): Promise<boolean> {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return false;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, source: "pfd-order-monitor" }),
      signal: AbortSignal.timeout(10000),
    });
    return res.ok;
  } catch (err) {
    console.error("alert webhook failed", err instanceof Error ? err.message : err);
    return false;
  }
}
