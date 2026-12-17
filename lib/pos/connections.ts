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
import { cloverApi, cloverConfig, cloverNeedsRefresh, type CloverApi, type CloverConfig } from "./clover";
import type { PosOrder } from "./order";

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

/** What refreshing a token needs, per POS. */
export interface TokenRefresher {
  label: string; // "Square" | "Clover"
  refresh(refreshToken: string): Promise<{ accessToken: string; refreshToken: string | null; expiresAt: string | null }>;
  needsRefresh(expiresAt: string | null): boolean;
}

/** A live access token, refreshed first when close to expiry. Marks reauth_required when the POS says no. */
export async function liveToken(admin: SupabaseClient, c: PosConnectionRow, r: TokenRefresher, force = false): Promise<string> {
  const current = decryptPosToken(c.access_token_enc);
  if (current && !force && !r.needsRefresh(c.expires_at)) return current;
  const refresh = decryptPosToken(c.refresh_token_enc);
  if (!refresh) {
    await markReauth(admin, c.id, r.label, "no refresh token on file");
    throw new PosHttpError(401, `${r.label} connection has no refresh token - reconnect`);
  }
  try {
    const t = await r.refresh(refresh);
    await admin
      .from("pos_connections")
      .update({
        access_token_enc: encryptPosToken(t.accessToken),
        ...(t.refreshToken ? { refresh_token_enc: encryptPosToken(t.refreshToken) } : {}),
        expires_at: t.expiresAt,
        updated_at: new Date().toISOString(),
      })
      .eq("id", c.id);
    // Keep the in-memory row current: Clover rotates refresh tokens, so a second
    // refresh in the same run must use the new one.
    c.access_token_enc = encryptPosToken(t.accessToken);
    if (t.refreshToken) c.refresh_token_enc = encryptPosToken(t.refreshToken);
    c.expires_at = t.expiresAt;
    return t.accessToken;
  } catch (err) {
    const status = err instanceof PosHttpError ? err.status : null;
    if (status && status >= 400 && status < 500) await markReauth(admin, c.id, r.label, err instanceof Error ? err.message : "refresh refused");
    throw err;
  }
}

export function squareRefresher(api: SquareApi): TokenRefresher {
  return { label: "Square", refresh: (rt) => api.refresh(rt), needsRefresh: (e) => needsRefresh(e) };
}

export function cloverRefresher(api: CloverApi): TokenRefresher {
  return { label: "Clover", refresh: (rt) => api.refresh(rt), needsRefresh: (e) => cloverNeedsRefresh(e) };
}

/** Kept for the Square routes. */
export function liveSquareToken(admin: SupabaseClient, c: PosConnectionRow, api: SquareApi, force = false): Promise<string> {
  return liveToken(admin, c, squareRefresher(api), force);
}

export interface PushOutcome {
  posOrderId: string;
  posPaymentId: string | null;
  totalCents: number;
  feeCents: number;
  warnings: string[];
}

/** One push to whichever POS the connection is, with a single forced refresh on a 401. */
export async function pushToPos(
  admin: SupabaseClient,
  conn: PosConnectionRow,
  posOrder: PosOrder,
  pfdOrderId: string,
  deps: { square?: { cfg: SquareConfig | null; api?: SquareApi }; clover?: { cfg: CloverConfig | null; api?: CloverApi } } = {}
): Promise<PushOutcome> {
  if (!conn.location_id) throw new PosHttpError(400, `no ${conn.kind} location chosen`);
  const loc = conn.location_id;
  let refresher: TokenRefresher;
  let send: (token: string) => Promise<PushOutcome>;
  if (conn.kind === "square") {
    const cfg = deps.square && deps.square.cfg !== undefined ? deps.square.cfg : squareConfig();
    if (!cfg) throw new PosHttpError(503, "Square is not set up on the bridge");
    const api = deps.square?.api ?? squareApi(cfg);
    refresher = squareRefresher(api);
    send = (token) => api.pushOrder(token, loc, posOrder, pfdOrderId);
  } else if (conn.kind === "clover") {
    const cfg = deps.clover && deps.clover.cfg !== undefined ? deps.clover.cfg : cloverConfig();
    if (!cfg) throw new PosHttpError(503, "Clover is not set up on the bridge");
    const api = deps.clover?.api ?? cloverApi(cfg);
    refresher = cloverRefresher(api);
    send = (token) => api.pushOrder(token, loc, posOrder, pfdOrderId);
  } else throw new PosHttpError(400, `${conn.kind} is not built yet`);

  let token = await liveToken(admin, conn, refresher);
  try {
    return await send(token);
  } catch (err) {
    if (err instanceof PosHttpError && err.status === 401) {
      token = await liveToken(admin, conn, refresher, true);
      return await send(token);
    }
    throw err;
  }
}

async function markReauth(admin: SupabaseClient, id: string, label: string, why: string) {
  await admin
    .from("pos_connections")
    .update({ status: "reauth_required", last_error: redact(`Reconnect ${label}: ${why}`).slice(0, 500), updated_at: new Date().toISOString() })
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
export async function runPosWorker(
  admin: SupabaseClient,
  opts: { limit?: number; now?: Date; cfg?: SquareConfig | null; api?: SquareApi; clover?: { cfg: CloverConfig | null; api?: CloverApi } } = {}
): Promise<WorkerSummary> {
  const now = opts.now ?? new Date();
  const summary: WorkerSummary = { claimed: 0, sent: 0, retry: 0, failed: 0, skipped: 0 };
  const deps = { square: { cfg: opts.cfg === undefined ? squareConfig() : opts.cfg, api: opts.api }, clover: opts.clover };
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
      const posOrder = toPosOrder(order, now);
      const result = await pushToPos(admin, conn, posOrder, order.id, deps);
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
