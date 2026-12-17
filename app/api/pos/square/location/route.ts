import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { chooseSquareLocation, resultPage } from "@/lib/pos/connect";
import { CONN_SELECT, liveSquareToken, type PosConnectionRow } from "@/lib/pos/connections";
import { squareApi, squareConfig } from "@/lib/pos/square";
import { verifyState } from "@/lib/pos/token-crypto";
import { redact } from "@/lib/pos/order";

export const dynamic = "force-dynamic";

const html = (body: string, status = 200) => new NextResponse(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

/** POST /api/pos/square/location (form: state, location_id) - the picker on the callback page (W2). */
export async function POST(req: NextRequest) {
  const form = await req.formData().catch(() => null);
  const state = verifyState(String(form?.get("state") ?? ""));
  const locationId = String(form?.get("location_id") ?? "");
  if (!state || state.kind !== "square" || !locationId) return html(resultPage("Link expired", "<p>Start again from the CRM.</p>", false), 400);
  const cfg = squareConfig();
  if (!cfg) return html(resultPage("Square is not set up", "<p>The bridge has no Square app keys yet.</p>", false), 503);
  const admin = supabaseAdmin();
  const { data } = await admin.from("pos_connections").select(CONN_SELECT).eq("restaurant_id", state.restaurantId).maybeSingle();
  const conn = data as PosConnectionRow | null;
  if (!conn) return html(resultPage("Not connected", "<p>Connect Square again from the CRM.</p>", false), 404);
  try {
    const api = squareApi(cfg);
    const token = await liveSquareToken(admin, conn, api);
    const out = await chooseSquareLocation(admin, cfg, state.restaurantId, locationId, token, api);
    return html(resultPage(out.ok ? "Square connected" : "Location not saved", `<p>${out.message.replace(/[<>&"]/g, "")}</p><p>You can close this tab.</p>`, out.ok), out.ok ? 200 : 400);
  } catch (err) {
    return html(resultPage("Location not saved", `<p>${redact(err instanceof Error ? err.message : String(err)).replace(/[<>&"]/g, "")}</p>`, false), 502);
  }
}
