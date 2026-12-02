import { NextRequest, NextResponse } from "next/server";
import { constantTimeEquals } from "@/lib/crm-auth";
import { supabaseAdmin } from "@/lib/supabase-server";
import { recordCronRun } from "@/lib/cron-liveness";
import { ZupplerAuth } from "@/lib/zuppler-api/auth";
import { supabaseTokenStore } from "@/lib/zuppler-api/token-store";
import { pickProbeOrders, PROBE_EXPIRES_AT, runZs0Probe } from "@/lib/zuppler-api/probe-zs0";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CLAIM_KEY = "zs0_probe2";

/**
 * GET /api/zuppler/probe-zs0   (Authorization: Bearer <CRON_SECRET>, Vercel cron)
 *
 * One-off, read-only ZS0 probe, second run (Nick approved 2026-12-02: the
 * POST payments reads + LoadOrder adjustments). Runs once: the first call
 * claims bridge_settings.zs0_probe2, every later call returns
 * "already ran" without touching Zuppler. After PROBE_EXPIRES_AT it does
 * nothing at all. The sanitized result (field names, statuses, money totals;
 * no customer data, no token) is logged as `[zs0-probe] <section> <json>` and
 * stored in bridge_settings.zs0_probe2. See lib/zuppler-api/probe-zs0.ts.
 */
export async function GET(req: NextRequest) {
  const expected = process.env.CRON_SECRET;
  if (!expected) return NextResponse.json({ error: "CRON_SECRET is not set" }, { status: 503 });
  const presented = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!presented || !constantTimeEquals(presented, expected)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const admin = supabaseAdmin();
  const job = "zuppler_probe_zs0";
  if (Date.now() > PROBE_EXPIRES_AT) {
    await recordCronRun(admin, job, { ok: true, detail: "expired: no calls" });
    return NextResponse.json({ ok: true, skipped: "expired" });
  }

  const { error: claimError } = await admin
    .from("bridge_settings")
    .insert({ key: CLAIM_KEY, value: "running", updated_by: "zs0-probe" });
  if (claimError) {
    await recordCronRun(admin, job, { ok: true, detail: "already ran: no calls" });
    return NextResponse.json({ ok: true, skipped: "already ran" });
  }

  let result: Record<string, any>;
  try {
    const orders = await pickProbeOrders(admin);
    const auth = new ZupplerAuth({ fetch: (u, i) => fetch(u, i), store: supabaseTokenStore(admin) });
    result = auth.configured() || orders.length
      ? await runZs0Probe({ fetch: (u, i) => fetch(u, i), auth, orders })
      : { error: "no orders and no Zuppler user" };
    if (!auth.configured()) result.auth_note = "ZUPPLER_API_USER / ZUPPLER_API_PASSWORD not set; authed calls used a stored token if any";
  } catch (err: any) {
    result = { error: String(err?.message ?? err).slice(0, 200) };
  }

  for (const [section, value] of Object.entries(result)) {
    console.log(`[zs0-probe] ${section} ${JSON.stringify(value)}`);
  }
  await admin
    .from("bridge_settings")
    .update({ value: JSON.stringify(result), updated_at: new Date().toISOString(), updated_by: "zs0-probe" })
    .eq("key", CLAIM_KEY);
  await recordCronRun(admin, job, { ok: !result.error, detail: `ran: ${Object.keys(result).join(",")}` });

  return NextResponse.json({ ok: !result.error, sections: Object.keys(result) });
}
