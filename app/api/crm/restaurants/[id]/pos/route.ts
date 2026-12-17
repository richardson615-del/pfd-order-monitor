import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import { findRestaurantByRef } from "@/lib/restaurant-ref";
import { supabaseAdmin } from "@/lib/supabase-server";
import { liveSquareToken, publicStatus, readConnection } from "@/lib/pos/connections";
import { squareConnectUrl, squareRedirectUri } from "@/lib/pos/connect";
import { decryptPosToken, posKeyMaterial } from "@/lib/pos/token-crypto";
import { PosHttpError, squareApi, squareConfig } from "@/lib/pos/square";
import { redact } from "@/lib/pos/order";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const cleanActor = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : null);

/**
 * GET /api/crm/restaurants/:id/pos   (either id)
 *   -> { connected, status, kind, environment, location_name, last_push_at, last_error, ...,
 *        recent: [{ order_id, state, attempts, error, sent_at, total_cents }] , square_ready }
 *
 * W1/W2. Never returns a token.
 */
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });
  const r = await findRestaurantByRef<{ id: string }>(params.id, "id");
  if (!r) return NextResponse.json({ error: "restaurant not found", code: "restaurant_not_found" }, { status: 404 });
  const admin = supabaseAdmin();
  const conn = await readConnection(admin, r.id);
  let recent: unknown[] = [];
  if (conn) {
    const { data } = await admin
      .from("pos_pushes")
      .select("order_id, state, attempts, error, sent_at, total_cents, warnings, created_at")
      .eq("connection_id", conn.id)
      .order("created_at", { ascending: false })
      .limit(10);
    recent = data ?? [];
  }
  return NextResponse.json({ ...publicStatus(conn), recent, square_ready: !!squareConfig() && !!posKeyMaterial() });
}

/**
 * POST /api/crm/restaurants/:id/pos   (either id)
 *   { action: "connect", kind: "square", actor? }     -> { authorizeUrl, redirectUri }   (state signed, 10 min)
 *   { action: "test", actor? }                         -> { ok, pos_order_id }  a $1.00 "PFD TEST - DO NOT MAKE", paid by PFD
 *   { action: "set_skip_zuppler", value: boolean }     -> { ok }
 *   { action: "disconnect", actor? }                   -> { ok }  tokens revoked at Square (best effort) and deleted
 */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const r = await findRestaurantByRef<{ id: string; name: string }>(params.id, "id, name");
  if (!r) return NextResponse.json({ error: "restaurant not found", code: "restaurant_not_found" }, { status: 404 });
  if (!posKeyMaterial()) return NextResponse.json({ error: "POS_TOKEN_KEY is not set on the bridge", code: "pos_not_configured" }, { status: 503 });
  const admin = supabaseAdmin();
  const actor = cleanActor(body?.actor);

  if (body?.action === "connect") {
    if (body.kind !== "square") return NextResponse.json({ error: "only Square is built so far", code: "kind_not_supported" }, { status: 400 });
    const cfg = squareConfig();
    if (!cfg) return NextResponse.json({ error: "Square app keys are not set on the bridge", code: "square_not_configured" }, { status: 503 });
    return NextResponse.json({ authorizeUrl: squareConnectUrl(cfg, r.id, actor), redirectUri: squareRedirectUri(), environment: cfg.environment });
  }

  const conn = await readConnection(admin, r.id);
  if (!conn) return NextResponse.json({ error: "no POS connected", code: "not_connected" }, { status: 404 });

  if (body?.action === "set_skip_zuppler") {
    if (typeof body.value !== "boolean") return NextResponse.json({ error: "value must be true or false" }, { status: 400 });
    await admin.from("pos_connections").update({ skip_zuppler_orders: body.value, updated_at: new Date().toISOString() }).eq("id", conn.id);
    return NextResponse.json({ ok: true });
  }

  if (body?.action === "disconnect") {
    const cfg = squareConfig();
    const token = decryptPosToken(conn.access_token_enc);
    if (cfg && token && conn.kind === "square") await squareApi(cfg).revoke(token).catch(() => undefined);
    await admin.from("pos_connections").delete().eq("id", conn.id);
    return NextResponse.json({ ok: true });
  }

  if (body?.action === "test") {
    const cfg = squareConfig();
    if (!cfg) return NextResponse.json({ error: "Square app keys are not set on the bridge" }, { status: 503 });
    if (conn.status !== "connected" || !conn.location_id) return NextResponse.json({ error: `POS is ${conn.status}`, code: "not_ready" }, { status: 409 });
    try {
      const api = squareApi(cfg);
      const token = await liveSquareToken(admin, conn, api);
      const out = await api.pushOrder(
        token,
        conn.location_id,
        {
          reference: "TEST",
          lines: [{ name: "PFD TEST - DO NOT MAKE", quantity: 1, unitCents: 100, modifiers: [] }],
          taxCents: 0,
          pickupAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          asap: true,
          recipientName: "PFD test",
          recipientPhone: null,
          note: `PFD test order from the CRM${actor ? ` (${actor})` : ""} - do not make. Paid by Premium Food Delivery, no money moves.`,
          warnings: [],
        },
        randomUUID()
      );
      await admin.from("pos_connections").update({ last_push_at: new Date().toISOString(), last_error: null }).eq("id", conn.id);
      return NextResponse.json({ ok: true, pos_order_id: out.posOrderId, total_cents: out.totalCents, warnings: out.warnings });
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : String(err)).slice(0, 500);
      await admin.from("pos_connections").update({ last_error: msg }).eq("id", conn.id);
      return NextResponse.json({ ok: false, error: msg }, { status: err instanceof PosHttpError && err.status ? (err.status >= 500 ? 502 : 400) : 502 });
    }
  }

  return NextResponse.json({ error: "unknown action" }, { status: 400 });
}
