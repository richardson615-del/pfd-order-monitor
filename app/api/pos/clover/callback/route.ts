import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { completeCloverConnect, resultPage } from "@/lib/pos/connect";
import { cloverConfig } from "@/lib/pos/clover";
import { verifyState } from "@/lib/pos/token-crypto";
import { redact } from "@/lib/pos/order";

export const dynamic = "force-dynamic";

const html = (body: string, status = 200) => new NextResponse(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
const clean = (s: string) => redact(s).replace(/[<>&"]/g, "");

/**
 * GET /api/pos/clover/callback?code&merchant_id&client_id&state  (W3: Clover's OAuth redirect)
 *
 * The signed state (ten minutes) names the bridge restaurant. A visit without
 * it (say, the owner opened the app from the Clover App Market) gets a page
 * saying to start from the CRM: the bridge never guesses which restaurant a
 * Clover merchant is. client_id must be our app.
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const state = verifyState(q.get("state"));
  if (!state || state.kind !== "clover") {
    // Clover's first install (App Market "Connect") lands here with merchant_id and
    // client_id but no code and no state. The app is installed; one more Connect
    // from the CRM then comes back with both (seen 2026-12-17 on the sandbox).
    if (q.get("merchant_id") && !q.get("code"))
      return html(resultPage("PFD Orders is installed", "<p>The PFD Orders app is now installed on this Clover account. One more step: go back to the PFD CRM and press <strong>Connect Clover</strong> again to finish.</p>", true));
    return html(resultPage("Start from the CRM", "<p>This Clover link has expired or did not come from the PFD CRM. Ask your PFD contact to send a new Connect Clover link.</p>", false), 400);
  }
  const cfg = cloverConfig();
  if (!cfg) return html(resultPage("Clover is not set up", "<p>The bridge has no Clover app keys yet.</p>", false), 503);
  const code = q.get("code");
  const merchantId = q.get("merchant_id");
  if (!code || !merchantId) return html(resultPage("Clover was not connected", "<p>Clover sent no authorization code or merchant.</p>", false), 400);
  if (q.get("client_id") && q.get("client_id") !== cfg.appId) return html(resultPage("Clover was not connected", "<p>That approval was for a different Clover app.</p>", false), 400);
  if (!/^[A-Z0-9]{8,20}$/.test(merchantId)) return html(resultPage("Clover was not connected", "<p>Clover sent a merchant id we don't recognize.</p>", false), 400);
  try {
    const out = await completeCloverConnect(supabaseAdmin(), cfg, { code, merchantId, restaurantId: state.restaurantId, actor: state.actor });
    return html(resultPage(out.ok ? "Clover connected" : "Clover not connected", `<p>${clean(out.message)}</p><p>You can close this tab.</p>`, out.ok), out.ok ? 200 : 400);
  } catch (err) {
    return html(resultPage("Clover was not connected", `<p>${clean(err instanceof Error ? err.message : String(err))}</p>`, false), 502);
  }
}
