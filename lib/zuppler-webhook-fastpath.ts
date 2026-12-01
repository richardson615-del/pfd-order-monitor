/**
 * ZA3: the webhook stays as a backup, and when the API poller already has the
 * order the webhook should answer 200 fast without another Zuppler call.
 *
 * Skipping the LoadOrder call is only safe when nothing can have changed, and
 * the webhook fires on cancels too while its body carries only order_uuid. So
 * the fast path is deliberately narrow - ALL of:
 *   - poll mode is live (in shadow the poller ingests nothing, so it can't vouch);
 *   - the body never mentions "cancel" (any field, any case);
 *   - the order row exists and isn't cancelled;
 *   - the poller saw this uuid in a paid state within the last 60 s.
 * Anything else goes the normal way (LoadOrder + ingest), which handles
 * create, update and cancel exactly as before.
 */
import { supabaseAdmin } from "./supabase-server";
import { PAID_STATES, type PollMode } from "./zuppler-poll";
import { readPollMode } from "./zuppler-poll-store";

export const FASTPATH_FRESH_MS = 60_000;

export interface FastPathInput {
  mode: PollMode;
  rawBody: string;
  existing: { id: string; cancelled: boolean } | null;
  seen: { last_seen_at: string | null; last_state: string | null } | null;
  now: number;
}

/** The order id to answer "duplicate" with, or null to take the normal path. Pure. */
export function fastDuplicateDecision(i: FastPathInput): string | null {
  if (i.mode !== "live") return null;
  if (/cancel/i.test(i.rawBody ?? "")) return null;
  if (!i.existing || i.existing.cancelled) return null;
  if (!i.seen?.last_seen_at || !i.seen.last_state || !PAID_STATES.has(i.seen.last_state)) return null;
  const age = i.now - Date.parse(i.seen.last_seen_at);
  if (!Number.isFinite(age) || age < 0 || age > FASTPATH_FRESH_MS) return null;
  return i.existing.id;
}

/** Reads what the decision needs (three small queries). Any error -> null (normal path). */
export async function webhookFastDuplicate(orderUuid: string, rawBody: string, now = Date.now()): Promise<string | null> {
  try {
    const admin = supabaseAdmin();
    const mode = await readPollMode(admin);
    if (mode !== "live" || /cancel/i.test(rawBody ?? "")) return null;
    const uuid = orderUuid.toLowerCase();
    const [{ data: order }, { data: seen }] = await Promise.all([
      admin.from("orders").select("id, cancelled_at").eq("source", "zuppler").eq("external_id", orderUuid).maybeSingle(),
      admin.from("zuppler_poll_seen").select("last_seen_at, last_state").eq("order_uuid", uuid).maybeSingle(),
    ]);
    return fastDuplicateDecision({
      mode,
      rawBody,
      existing: order ? { id: order.id, cancelled: Boolean(order.cancelled_at) } : null,
      seen: seen ?? null,
      now,
    });
  } catch {
    return null;
  }
}
