import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { completeSquareConnect, locationPickerHtml, resultPage } from "@/lib/pos/connect";
import { squareConfig } from "@/lib/pos/square";
import { verifyState } from "@/lib/pos/token-crypto";
import { redact } from "@/lib/pos/order";

export const dynamic = "force-dynamic";

const html = (body: string, status = 200) => new NextResponse(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

/**
 * GET /api/pos/square/callback?code&state  (W2: Square's OAuth redirect)
 *
 * The signed state (lib/pos/token-crypto.ts, ten minutes) names the bridge
 * restaurant; nothing else here is trusted. Tokens are stored encrypted and
 * never shown. One active location is picked automatically; several get a
 * picker that posts to /api/pos/square/location.
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const state = verifyState(q.get("state"));
  if (!state || state.kind !== "square") return html(resultPage("Link expired", "<p>This Square link has expired or is not valid. Start again from the CRM.</p>", false), 400);
  if (q.get("error")) return html(resultPage("Square was not connected", `<p>Square said: ${redact(q.get("error_description") || q.get("error") || "declined").replace(/[<>&"]/g, "")}</p>`, false), 400);
  const code = q.get("code");
  if (!code) return html(resultPage("Square was not connected", "<p>Square sent no authorization code.</p>", false), 400);
  const cfg = squareConfig();
  if (!cfg) return html(resultPage("Square is not set up", "<p>The bridge has no Square app keys yet.</p>", false), 503);
  try {
    const out = await completeSquareConnect(supabaseAdmin(), cfg, { code, restaurantId: state.restaurantId, actor: state.actor });
    if (out.pick) return html(locationPickerHtml(out.message, out.pick));
    return html(resultPage(out.ok ? "Square connected" : "Square not connected", `<p>${out.message.replace(/[<>&"]/g, "")}</p><p>You can close this tab.</p>`, out.ok), out.ok ? 200 : 400);
  } catch (err) {
    return html(resultPage("Square was not connected", `<p>${redact(err instanceof Error ? err.message : String(err)).replace(/[<>&"]/g, "")}</p>`, false), 502);
  }
}
