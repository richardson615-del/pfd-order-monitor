import { NextRequest, NextResponse } from "next/server";
import { constantTimeEquals } from "@/lib/crm-auth";
import { supabaseAdmin } from "@/lib/supabase-server";
import { recordCronRun } from "@/lib/cron-liveness";
import { runPosWorker } from "@/lib/pos/connections";
import { posKeyMaterial } from "@/lib/pos/token-crypto";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/pos/push-worker   (Authorization: Bearer <CRON_SECRET>, every minute)
 *
 * W1/W2 (migration 082): sends queued PFD orders to the restaurant's POS
 * (Square first). Retries network errors, 429 and 5xx with backoff (1, 2, 4,
 * 8 min; five tries); any other 4xx fails once and is shown on the CRM's POS
 * card. Counts only in the response - never order or token data.
 */
export async function GET(req: NextRequest) {
  const expected = process.env.CRON_SECRET;
  if (!expected) return NextResponse.json({ error: "CRON_SECRET is not set - the POS worker is disabled" }, { status: 503 });
  const presented = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!presented || !constantTimeEquals(presented, expected)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const admin = supabaseAdmin();
  if (!posKeyMaterial()) {
    await recordCronRun(admin, "pos_push_worker", { ok: true, detail: "POS_TOKEN_KEY not set - nothing sent" });
    return NextResponse.json({ ok: true, skipped: "POS_TOKEN_KEY not set" });
  }

  const summary = await runPosWorker(admin);
  await recordCronRun(admin, "pos_push_worker", { ok: summary.failed === 0, detail: `sent ${summary.sent}, retry ${summary.retry}, failed ${summary.failed}` });
  return NextResponse.json({ ok: true, ...summary });
}
