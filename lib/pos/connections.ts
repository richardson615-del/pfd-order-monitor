/**
 * POS connections and pushes: the database side (W1/W2, migration 082).
 *
 * Nothing here returns a token to a caller outside lib/pos. publicStatus() is
 * the only shape routes may send.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptPosToken, encryptPosToken } from "./token-crypto";
import { backoffMs, isRetryable, POS_MAX_ATTEMPTS, redact, shouldPushToPos, toPosOrder, type PosOrderRow } from "./order";
import { needsRefresh, PosHttpError, squareApi, squareConfig, type SquareApi, type SquareConfig } from "./square";

export const CONN_SELECT =
  "id, restaurant_id, kind, merchant_id, location_id, location_name, access_token_enc, refresh_token_enc, expires_at, status, skip_zuppler_orders, environment, connected_by, connected_at, last_push_at, last_error";

export interface PosConnectionRow {
  id: string;
  restaurant_id: string;
  kind: "square" | "clover" | "mock";
  merchant_id: string | null;
  location_id: string | null;
  location_name: string | null;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  expires_at: string | null;
  status: "connected" | "needs_location" | "reauth_required" | "disabled";
  skip_zuppler_orders: boolean;
  environment: "production" | "sandbox";
  connected_by: string | null;
  connected_at: string | null;
  last_push_at: string | null;
  last_error: string | null;
}

/** The one shape a route may return. Never tokens. */
export function publicStatus(c: PosConnectionRow | null) {
  if (!c) return { connected: false, status: "not_connected" as const };
  return {
    connected: c.status === "connected",
    status: c.status,
    kind: c.kind,
    environment: c.environment,
    merchant_id: c.merchant_id,
    location_id: c.location_id,
    location_name: c.location_name,
    skip_zuppler_orders: c.skip_zuppler_orders,
    connected_by: c.connected_by,
    connected_at: c.connected_at,
    last_push_at: c.last_push_at,
    last_error: c.last_error,
  };
}

export async function readConnection(admin: SupabaseClient, restaurantId: string): Promise<PosConnectionRow | null> {
  const { data } = await admin.from("pos_connections").select(CONN_SELECT).eq("restaurant_id", restaurantId).maybeSingle();
  return (data as PosConnectionRow | null) ?? null;
}

/** A live access token, refreshed first when close to expiry. Marks reauth_required when Square says no. */
export async function liveSquareToken(admin: SupabaseClient, c: PosConnectionRow, api: SquareApi, force = false): Promise<string> {
  const current = decryptPosToken(c.access_token_enc);
  if (current && !force && !needsRefresh(c.expires_at)) return current;
  const refresh = decryptPosToken(c.refresh_token_enc);
  if (!refresh) {
    await markReauth(admin, c.id, "no refresh token on file");
    throw new PosHttpError(401, "Square connection has no refresh token - reconnect");
  }
  try {
    const t = await api.refresh(refresh);
    await admin
      .from("pos_connections")
      .update({
        access_token_enc: encryptPosToken(t.accessToken),
        ...(t.refreshToken ? { refresh_token_enc: encryptPosToken(t.refreshToken) } : {}),
        expires_at: t.expiresAt,
        updated_at: new Date().toISOString(),
      })
      .eq("id", c.id);
    return t.accessToken;
  } catch (err) {
    const status = err instanceof PosHttpError ? err.status : null;
    if (status && status >= 400 && status < 500) await markReauth(admin, c.id, err instanceof Error ? err.message : "refresh refused");
    throw err;
  }
}

async function markReauth(admin: SupabaseClient, id: string, why: string) {
  await admin
    .from("pos_connections")
    .update({ status: "reauth_required", last_error: redact(`Reconnect Square: ${why}`).slice(0, 500), updated_at: new Date().toISOString() })
    .eq("id", id);
}

/**
 * The fan-out step (W1): called from ingestOrder after the order row exists,
 * next to the print-job step. Only queues; the worker sends. Never throws.
 */
export async function enqueuePosPush(admin: SupabaseClient, order: { id: string; restaurant_id: string; source: string; status?: string | null }): Promise<string> {
  const { data: conn } = await admin
    .from("pos_connections")
    .select("id, status, skip_zuppler_orders")
    .eq("restaurant_id", order.restaurant_id)
    .maybeSingle();
  const pick = shouldPushToPos(order, (conn as { status: string; skip_zuppler_orders: boolean } | null) ?? null);
  if (!pick.push || !conn) return pick.reason;
  const { error } = await admin
    .from("pos_pushes")
    .upsert({ order_id: order.id, connection_id: (conn as { id: string }).id }, { onConflict: "order_id,connection_id", ignoreDuplicates: true });
  return error ? `enqueue failed: ${error.message}` : "queued";
}

const ORDER_SELECT =
  "id, restaurant_id, source, status, order_number, ticket_no, order_type, due_time, received_at, customer_name, customer_phone, items, line_items, items_total, tax, notes";

export interface WorkerSummary {
  claimed: number;
  sent: number;
  retry: number;
  failed: number;
  skipped: number;
}

/**
 * The push worker (/api/pos/push-worker, every minute). Claims due rows by
 * flipping pending -> sending, so overlapping runs never send one twice.
 */
export async function runPosWorker(admin: SupabaseClient, opts: { limit?: number; now?: Date; cfg?: SquareConfig | null; api?: SquareApi } = {}): Promise<WorkerSummary> {
  const now = opts.now ?? new Date();
  const summary: WorkerSummary = { claimed: 0, sent: 0, retry: 0, failed: 0, skipped: 0 };
  const cfg = opts.cfg === undefined ? squareConfig() : opts.cfg;
  const { data: due } = await admin
    .from("pos_pushes")
    .select("id, order_id, connection_id, attempts")
    .eq("state", "pending")
    .lte("next_try_at", now.toISOString())
    .order("next_try_at", { ascending: true })
    .limit(opts.limit ?? 20);

  for (const p of (due ?? []) as { id: string; order_id: string; connection_id: string; attempts: number }[]) {
    const { data: claimed } = await admin
      .from("pos_pushes")
      .update({ state: "sending", attempts: p.attempts + 1, updated_at: now.toISOString() })
      .eq("id", p.id)
      .eq("state", "pending")
      .select("id");
    if (!claimed?.length) continue;
    summary.claimed++;
    const attempt = p.attempts + 1;

    const finish = async (patch: Record<string, unknown>) =>
      admin.from("pos_pushes").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", p.id);

    try {
      const { data: c } = await admin.from("pos_connections").select(CONN_SELECT).eq("id", p.connection_id).maybeSingle();
      const conn = c as PosConnectionRow | null;
      const { data: o } = await admin.from("orders").select(ORDER_SELECT).eq("id", p.order_id).maybeSingle();
      const order = o as (PosOrderRow & { status: string | null; restaurant_id: string }) | null;
      const pick = shouldPushToPos(order ?? { source: "missing" }, conn);
      if (!order || !conn || !pick.push) {
        summary.skipped++;
        await finish({ state: "failed", error: `not sent: ${order ? pick.reason : "order missing"}` });
        continue;
      }
      if (conn.kind !== "square") throw new PosHttpError(400, `${conn.kind} is not built yet`);
      if (!cfg) throw new PosHttpError(503, "Square is not set up on the bridge");
      if (!conn.location_id) throw new PosHttpError(400, "no Square location chosen");
      const api = opts.api ?? squareApi(cfg);
      let token = await liveSquareToken(admin, conn, api);
      const posOrder = toPosOrder(order, now);
      let result;
      try {
        result = await api.pushOrder(token, conn.location_id, posOrder, order.id);
      } catch (err) {
        if (err instanceof PosHttpError && err.status === 401) {
          token = await liveSquareToken(admin, conn, api, true);
          result = await api.pushOrder(token, conn.location_id, posOrder, order.id);
        } else throw err;
      }
      await finish({
        state: "sent",
        pos_order_id: result.posOrderId,
        pos_payment_id: result.posPaymentId,
        total_cents: result.totalCents,
        fee_cents: result.feeCents,
        warnings: result.warnings.length ? result.warnings : null,
        error: null,
        sent_at: new Date().toISOString(),
      });
      await admin.from("pos_connections").update({ last_push_at: new Date().toISOString(), last_error: null }).eq("id", conn.id);
      summary.sent++;
    } catch (err) {
      const status = err instanceof PosHttpError ? err.status : null;
      const msg = redact(err instanceof Error ? err.message : String(err)).slice(0, 500);
      const again = isRetryable(status) && attempt < POS_MAX_ATTEMPTS;
      await finish(again ? { state: "pending", error: msg, next_try_at: new Date(now.getTime() + backoffMs(attempt)).toISOString() } : { state: "failed", error: msg });
      await admin.from("pos_connections").update({ last_error: msg }).eq("id", p.connection_id);
      if (again) summary.retry++;
      else summary.failed++;
    }
  }
  return summary;
}
