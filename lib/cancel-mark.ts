import { supabaseAdmin } from "./supabase-server";

/**
 * Marks an order cancelled once, and says whether the kitchen should be told.
 *
 * Depot, 2026-11-20: order #340 was cancelled at 8:18 PM, an hour after the
 * kitchen had already finished it, and the "ORDER CANCELLED" ticket came out
 * twice. Two things were wrong:
 *  - every cancel path (the Zuppler webhook, the CRM's Cancel order, ezCater)
 *    emailed a notice each time it ran, so a cancel seen twice printed twice;
 *  - a notice went out for an order the kitchen had already completed, where
 *    "do not prepare it" means nothing and only confuses the line.
 *
 * The update is guarded on cancelled_at being empty, so only the first caller
 * wins even when two arrive together; printed_at and completed_at are never
 * touched (a ticket that printed and food that went out are facts).
 */
export type CancelNotice = "send" | "already_cancelled" | "already_completed" | "long_over";

/** ZE1: orders are now re-read for days after delivery; a cancel found this long after the due time tells the kitchen nothing. */
export const CANCEL_NOTICE_OVERDUE_MS = 2 * 3600_000;

export function cancelNoticeFor(first: boolean, completedAt: string | null | undefined, dueTime?: string | null, nowMs: number = Date.now()): CancelNotice {
  if (!first) return "already_cancelled";
  if (completedAt) return "already_completed";
  const due = dueTime ? Date.parse(dueTime) : NaN;
  if (Number.isFinite(due) && nowMs - due > CANCEL_NOTICE_OVERDUE_MS) return "long_over";
  return "send";
}

export async function markOrderCancelled(orderId: string, now: string): Promise<{ first: boolean; notice: CancelNotice; completedAt: string | null }> {
  const admin = supabaseAdmin();
  const { data } = await admin
    .from("orders")
    .update({ status: "cancelled", cancelled_at: now })
    .eq("id", orderId)
    .is("cancelled_at", null)
    .select("completed_at, due_time")
    .maybeSingle();
  const first = Boolean(data);
  const completedAt = (data as { completed_at?: string | null } | null)?.completed_at ?? null;
  const dueTime = (data as { due_time?: string | null } | null)?.due_time ?? null;
  return { first, notice: cancelNoticeFor(first, completedAt, dueTime, Date.parse(now)), completedAt };
}
