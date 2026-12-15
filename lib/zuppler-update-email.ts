/**
 * ZE1 (brief docs/briefs/2026-12-15-ze-zuppler-edits-missing-from-payouts.md):
 * an "Order Updated" email always leads to a re-read of its order, unless a
 * revision was already stored after the email arrived. If nothing has changed
 * yet it is re-read until the email is 10 minutes old, then settled.
 *
 * Two ways it used to lead to none:
 *  - no receipt link in the body: the email was dropped, although its subject
 *    names the order ("... (#b295085a)"). Now the order we already hold under
 *    that number is re-read;
 *  - ZA5 skipped it when the poller had loaded the order after the email, even
 *    when that load stored nothing.
 *
 * Any doubt (a failed read, migration 081 not applied) re-reads: an unchanged
 * re-read writes nothing.
 */
import { supabaseAdmin } from "./supabase-server";

/** The order number in an "Order Updated" subject, lower case; null for any other email. */
export function updatedOrderNumber(subject: string | null | undefined): string | null {
  const s = String(subject ?? "");
  if (!/\border updated\b/i.test(s)) return null;
  return s.match(/\(#([0-9a-f]{6,})\)/i)?.[1]?.toLowerCase() ?? null;
}

export const isOrderUpdatedEmail = (subject: string | null | undefined) => /\border updated\b/i.test(String(subject ?? ""));

/** The uuid of the one Zuppler order we hold under this number; null when there is none, or more than one. */
export async function zupplerUuidByNumber(orderNumber: string, admin: any = supabaseAdmin()): Promise<string | null> {
  const { data, error } = await admin.from("orders").select("external_id").eq("source", "zuppler").eq("order_number", orderNumber).limit(2);
  if (error || !Array.isArray(data) || data.length !== 1) return null;
  return data[0].external_id ? String(data[0].external_id).toLowerCase() : null;
}

/** True when this email needs no re-read: it has had one, or a revision was stored at or after it arrived. */
export async function updateEmailSettled(messageId: string, orderUuid: string, emailAt: string | null, admin: any = supabaseAdmin()): Promise<boolean> {
  try {
    const { data: seen, error } = await admin.from("zuppler_update_emails").select("gmail_message_id").eq("gmail_message_id", messageId).maybeSingle();
    if (!error && seen) return true;
    if (!emailAt) return false;
    const { data: order } = await admin.from("orders").select("id").eq("source", "zuppler").eq("external_id", orderUuid).maybeSingle();
    if (!order) return false;
    const { data: revs } = await admin.from("order_revisions").select("id").eq("order_id", order.id).eq("source", "zuppler").gte("detected_at", emailAt).limit(1);
    return Array.isArray(revs) && revs.length > 0;
  } catch {
    return false;
  }
}

export const UPDATE_EMAIL_WAIT_MS = 10 * 60_000;

/** Results that mean Zuppler was read. Anything else is retried on the next poll, for as long as the email is in the look-back. */
const READ = new Set(["updated", "duplicate", "created", "cancelled"]);

export async function recordUpdateEmail(messageId: string, orderUuid: string, emailAt: string | null, result: string, admin: any = supabaseAdmin(), nowMs: number = Date.now()): Promise<void> {
  if (!READ.has(result)) return;
  // Nothing changed yet: the charge may still be going through, so the email keeps re-reading until it is 10 minutes old.
  if (result === "duplicate" && emailAt && nowMs - Date.parse(emailAt) < UPDATE_EMAIL_WAIT_MS) return;
  const { error } = await admin
    .from("zuppler_update_emails")
    .upsert({ gmail_message_id: messageId, order_uuid: orderUuid, email_at: emailAt, read_at: new Date().toISOString(), result }, { onConflict: "gmail_message_id" });
  if (error) console.error("zuppler update email: not recorded -", error.message);
}
