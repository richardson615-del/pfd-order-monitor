import { NextRequest, NextResponse } from "next/server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import { supabaseAdmin } from "@/lib/supabase-server";
import { UUID_RE } from "@/lib/restaurant-ref";
import { ZupplerAuth } from "@/lib/zuppler-api/auth";
import { supabaseTokenStore } from "@/lib/zuppler-api/token-store";
import { parseStatusBody, runStatusWrite, zupplerStatusWriter } from "@/lib/zuppler-api/status";
import { supabaseStatusStore } from "@/lib/zuppler-api/status-store";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/crm/orders/:id/zuppler-status   (CRM write key)
 *
 * ZX1: tell Zuppler a CRM-dispatched order moved (lib/zuppler-api/status.ts).
 * Body: { action: "confirm" | "prepare" | "pickup" | "delivery", actor?, duration_min? (confirm only) }
 *
 * OFF by default: while bridge_settings.zuppler_status_mode is off it records
 * the write as would_send and answers 200 { sent: false, mode: "off" } without
 * calling Zuppler. A Zuppler failure is 200 { sent: false, state: "failed" }:
 * it never blocks the CRM.
 *
 * 200 { ok, sent, mode, action, state, ... }   400 invalid_status
 * 404 order_not_found   409 not_a_zuppler_order | order_cancelled
 * Contract: docs/crm-bridge-contract.md "Zuppler status".
 */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });
  if (!UUID_RE.test(params.id)) return NextResponse.json({ ok: false, error: "order_not_found" }, { status: 404 });

  const parsed = parseStatusBody(await req.json().catch(() => null));
  if ("error" in parsed) return NextResponse.json({ ok: false, error: "invalid_status", detail: parsed.error }, { status: 400 });

  const admin = supabaseAdmin();
  const fetchImpl = (u: string, i?: RequestInit) => fetch(u, i);
  const auth = new ZupplerAuth({ fetch: fetchImpl, store: supabaseTokenStore(admin) });

  try {
    const result = await runStatusWrite(params.id, parsed.status, {
      store: supabaseStatusStore(admin),
      zuppler: zupplerStatusWriter({ fetch: fetchImpl, auth }),
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch (err: any) {
    console.error("zuppler-status failed", params.id, err?.message ?? err);
    return NextResponse.json({ ok: false, error: "bridge_error", detail: "The bridge could not record this status. Nothing was sent to Zuppler." }, { status: 500 });
  }
}
