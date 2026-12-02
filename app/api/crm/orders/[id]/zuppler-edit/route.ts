import { NextRequest, NextResponse } from "next/server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import { supabaseAdmin } from "@/lib/supabase-server";
import { UUID_RE } from "@/lib/restaurant-ref";
import { ZupplerAuth } from "@/lib/zuppler-api/auth";
import { supabaseTokenStore } from "@/lib/zuppler-api/token-store";
import { parseEditBody, runWriteback, zupplerEditor } from "@/lib/zuppler-api/edit";
import { supabaseWritebackStore } from "@/lib/zuppler-api/writeback-store";
import { ingestZupplerOrderByUuid } from "@/lib/zuppler-ingest";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/crm/orders/:id/zuppler-edit   (CRM write key)
 *
 * ZS4: write a CRM edit back to a Zuppler order (lib/zuppler-api/edit.ts).
 * OFF by default: while bridge_settings.zuppler_writeback_mode is off this
 * answers 409 writeback_off and sends nothing.
 *
 * Body (dollars):
 *   { edit_id, actor?, kind: "tip", tip }                                   the NEW tip, > 0
 *   { edit_id, actor?, kind: "adjust", amount, type: "recharge"|"refund", reason }
 *
 * 200 { ok, replay, write }        applied (or the same edit_id again: replay, nothing sent)
 * 400 invalid_edit / unsupported   409 writeback_off | not_pilot_restaurant | not_a_zuppler_order |
 * order_cancelled | edit_id_reused | in_doubt     502 zuppler_read_failed | zuppler_refused | in_doubt
 * Contract: docs/crm-bridge-contract.md "Zuppler write-back".
 */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });
  if (!UUID_RE.test(params.id)) return NextResponse.json({ ok: false, error: "order_not_found" }, { status: 404 });

  const parsed = parseEditBody(await req.json().catch(() => null));
  if ("error" in parsed) return NextResponse.json({ ok: false, error: "invalid_edit", detail: parsed.error }, { status: 400 });

  const admin = supabaseAdmin();
  const fetchImpl = (u: string, i?: RequestInit) => fetch(u, i);
  const auth = new ZupplerAuth({ fetch: fetchImpl, store: supabaseTokenStore(admin) });

  const result = await runWriteback(params.id, parsed.edit, {
    store: supabaseWritebackStore(admin),
    zuppler: zupplerEditor({ fetch: fetchImpl, auth }),
    reread: async (uuid, meta) => {
      await ingestZupplerOrderByUuid(uuid, { detectedVia: "crm_edit", revisionSource: "crm", changedBy: meta.changedBy, changeReason: meta.reason });
      const { data } = await admin.from("orders").select("revision").eq("id", params.id).maybeSingle();
      return data?.revision == null ? null : Number(data.revision);
    },
  });

  return NextResponse.json(result.body, { status: result.status });
}
