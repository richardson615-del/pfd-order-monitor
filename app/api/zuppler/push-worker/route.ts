import { NextRequest, NextResponse } from "next/server";
import { constantTimeEquals } from "@/lib/crm-auth";
import { supabaseAdmin } from "@/lib/supabase-server";
import { recordCronRun } from "@/lib/cron-liveness";
import { ingestZupplerOrderByUuid } from "@/lib/zuppler-ingest";
import { runPushWorker, supabasePushStore } from "@/lib/zuppler-push";
import { autoPromotePush, recordWorkerRun, safely, supabaseAutoStore } from "@/lib/zuppler-auto-promote";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/zuppler/push-worker   (Authorization: Bearer <CRON_SECRET>, every minute)
 *
 * ZA8: ingests Zuppler webhook deliveries the receiver queued in async mode
 * (bridge_settings.zuppler_push_mode = 'async'). Drains, waits 3 s, drains
 * again for ~50 s, so a queued order waits seconds. Rows are claimed with
 * FOR UPDATE SKIP LOCKED (claim_zuppler_push), so overlapping calls never
 * process the same delivery. In sync mode the queue is empty and this is a
 * cheap no-op. Counts only in the response.
 */
export async function GET(req: NextRequest) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: "CRON_SECRET is not set - the Zuppler push worker is disabled" }, { status: 503 });
  }
  const presented = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!presented || !constantTimeEquals(presented, expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const owner = `push-worker:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
  const summary = await runPushWorker({
    store: supabasePushStore(),
    ingest: (uuid, opts) => ingestZupplerOrderByUuid(uuid, opts),
    owner,
  });
  await recordCronRun(supabaseAdmin(), "zuppler_push_worker", {
    ok: summary.failed === 0,
    detail: `${summary.drains} drain(s): ${summary.claimed} claimed, ${summary.done} done, ${summary.retried} retry, ${summary.failed} failed`,
  });
  // ZA9: count this run, then sync -> async once healthy (or back to sync if the queue sticks).
  await recordWorkerRun(summary.failed === 0);
  const autoPromote = await safely("push", () => autoPromotePush(supabaseAutoStore()));
  return NextResponse.json({ ok: summary.failed === 0, ...summary, auto_promote: { action: autoPromote.action, reason: (autoPromote as any).reason ?? null } });
}
