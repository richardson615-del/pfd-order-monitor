/**
 * The Square connect flow (W2). The CRM asks for an authorize URL, the owner
 * approves on Square, Square sends them to /api/pos/square/callback, and the
 * bridge stores encrypted tokens and picks the location (or asks, when the
 * seller has more than one).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { encryptPosToken, signState } from "./token-crypto";
import { squareApi, squareAuthorizeUrl, type SquareConfig, type SquareLocation } from "./square";
import { cloverApi, cloverAuthorizeUrl, type CloverConfig } from "./clover";

export function bridgeBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.POS_REDIRECT_BASE || "https://pfd-order-monitor.vercel.app").replace(/\/+$/, "");
}

export function squareRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  return `${bridgeBase(env)}/api/pos/square/callback`;
}

export function squareConnectUrl(cfg: SquareConfig, restaurantId: string, actor: string | null): string {
  return squareAuthorizeUrl(cfg, signState({ restaurantId, kind: "square", actor }), squareRedirectUri());
}

export function cloverRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  return `${bridgeBase(env)}/api/pos/clover/callback`;
}

export function cloverConnectUrl(cfg: CloverConfig, restaurantId: string, actor: string | null): string {
  return cloverAuthorizeUrl(cfg, signState({ restaurantId, kind: "clover", actor }), cloverRedirectUri());
}

/**
 * Clover code -> tokens -> stored connection (W3). A Clover merchant is one
 * location, so the merchant id is the location and the connection is ready at
 * once. The "Premium Food Delivery" tender is set up here so the first real
 * order does not wait on it (a failure is retried on the first push).
 */
export async function completeCloverConnect(
  admin: SupabaseClient,
  cfg: CloverConfig,
  args: { code: string; merchantId: string; restaurantId: string; actor: string | null },
  api = cloverApi(cfg)
): Promise<{ ok: boolean; message: string }> {
  const t = await api.exchangeCode(args.code);
  const name = await api.merchantName(t.accessToken, args.merchantId).catch(() => args.merchantId);
  const tenderNote = await api
    .ensureTender(t.accessToken, args.merchantId)
    .then(() => null)
    .catch((err: unknown) => `tender not set up yet: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
  const now = new Date().toISOString();
  const { error } = await admin.from("pos_connections").upsert(
    {
      restaurant_id: args.restaurantId,
      kind: "clover",
      merchant_id: args.merchantId,
      access_token_enc: encryptPosToken(t.accessToken),
      refresh_token_enc: t.refreshToken ? encryptPosToken(t.refreshToken) : null,
      expires_at: t.expiresAt,
      environment: cfg.environment,
      location_id: args.merchantId,
      location_name: name,
      status: "connected",
      connected_by: args.actor,
      connected_at: now,
      last_error: tenderNote,
      updated_at: now,
    },
    { onConflict: "restaurant_id" }
  );
  if (error) return { ok: false, message: `Could not save the Clover connection: ${error.message}` };
  return { ok: true, message: `Connected to Clover: ${name}. New PFD orders will show in Clover's Orders and print on its order printer.` };
}

export interface CallbackOutcome {
  ok: boolean;
  message: string;
  /** Present when the owner must pick one of several locations. */
  pick?: { locations: SquareLocation[]; state: string };
}

/** Code -> tokens -> stored connection -> location (auto when only one is active). */
export async function completeSquareConnect(
  admin: SupabaseClient,
  cfg: SquareConfig,
  args: { code: string; restaurantId: string; actor: string | null },
  api = squareApi(cfg)
): Promise<CallbackOutcome> {
  const t = await api.exchangeCode(args.code, squareRedirectUri());
  const locations = (await api.listLocations(t.accessToken)).filter((l) => l.status === "ACTIVE");
  const only = locations.length === 1 ? locations[0] : null;
  const now = new Date().toISOString();
  const { error } = await admin.from("pos_connections").upsert(
    {
      restaurant_id: args.restaurantId,
      kind: "square",
      merchant_id: t.merchantId,
      access_token_enc: encryptPosToken(t.accessToken),
      refresh_token_enc: t.refreshToken ? encryptPosToken(t.refreshToken) : null,
      expires_at: t.expiresAt,
      environment: cfg.environment,
      location_id: only?.id ?? null,
      location_name: only?.name ?? null,
      status: only ? "connected" : "needs_location",
      connected_by: args.actor,
      connected_at: now,
      last_error: null,
      updated_at: now,
    },
    { onConflict: "restaurant_id" }
  );
  if (error) return { ok: false, message: `Could not save the Square connection: ${error.message}` };
  if (!locations.length) return { ok: false, message: "Square connected, but this Square account has no active location." };
  if (only) return { ok: true, message: `Connected to Square: ${only.name}. New PFD orders will show in Square's Order Manager.` };
  return {
    ok: true,
    message: "Square connected. Pick the location PFD orders should go to.",
    pick: { locations, state: signState({ restaurantId: args.restaurantId, kind: "square", actor: args.actor }) },
  };
}

export async function chooseSquareLocation(admin: SupabaseClient, cfg: SquareConfig, restaurantId: string, locationId: string, token: string, api = squareApi(cfg)): Promise<{ ok: boolean; message: string }> {
  const loc = (await api.listLocations(token)).find((l) => l.id === locationId && l.status === "ACTIVE");
  if (!loc) return { ok: false, message: "That location is not an active location on this Square account." };
  await admin
    .from("pos_connections")
    .update({ location_id: loc.id, location_name: loc.name, status: "connected", last_error: null, updated_at: new Date().toISOString() })
    .eq("restaurant_id", restaurantId);
  return { ok: true, message: `Connected to Square: ${loc.name}. New PFD orders will show in Square's Order Manager.` };
}

/** A small plain page for the owner, after Square sends them back. */
export function resultPage(title: string, body: string, ok: boolean): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 20px;color:#1a1a1a}h1{font-size:20px}
.b{display:block;width:100%;margin:8px 0;padding:12px;border:1px solid #ccc;border-radius:8px;background:#fff;font-size:15px;text-align:left;cursor:pointer}
.s{color:${ok ? "#1b7a3d" : "#b42318"}}</style></head><body><h1 class="s">${esc(title)}</h1>${body}</body></html>`;
}

export function locationPickerHtml(message: string, pick: NonNullable<CallbackOutcome["pick"]>): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const buttons = pick.locations
    .map(
      (l) =>
        `<form method="post" action="/api/pos/square/location"><input type="hidden" name="state" value="${esc(pick.state)}"><input type="hidden" name="location_id" value="${esc(l.id)}"><button class="b" type="submit"><strong>${esc(l.name)}</strong>${l.address ? `<br><small>${esc(l.address)}</small>` : ""}</button></form>`
    )
    .join("");
  return resultPage("Square connected", `<p>${esc(message)}</p>${buttons}`, true);
}
