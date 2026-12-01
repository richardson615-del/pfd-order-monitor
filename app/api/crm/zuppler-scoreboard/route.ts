import { NextRequest, NextResponse } from "next/server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import { collectScoreRows, readPushMode, scoreboard } from "@/lib/zuppler-push";
import { readPollMode } from "@/lib/zuppler-poll-store";
import { recentAutoEvents } from "@/lib/zuppler-auto-promote";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/zuppler-scoreboard[?hours=24]  (CRM key, same as /api/crm/issues)
 *
 * ZA8: push (Zuppler's webhook) vs pull (the API poller), per Zuppler order
 * created in the window: which saw it first and the median gap, plus a
 * ready-made `line` for the CRM Daily brief. Counts only - no customer, no
 * order details. hours is clamped to 1..168.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });
  const raw = Number(new URL(req.url).searchParams.get("hours") ?? 24);
  const hours = Number.isFinite(raw) ? Math.min(168, Math.max(1, Math.round(raw))) : 24;
  try {
    const [rows, pollMode, pushMode, auto] = await Promise.all([collectScoreRows(hours), readPollMode(), readPushMode(), recentAutoEvents()]);
    const s = scoreboard(rows, hours);
    return NextResponse.json({
      checked_at: new Date().toISOString(),
      hours,
      poll_mode: pollMode,
      push_mode: pushMode,
      orders: s.orders,
      push_first: s.pushFirst,
      pull_first: s.pullFirst,
      other_first: s.otherFirst,
      both_seen: s.bothSeen,
      median_gap_s: s.medianGapS,
      line: s.line,
      // ZA9: automatic mode changes in the last 24 h, newest first, ready for the Daily brief.
      auto_lines: auto.map((e) => e.detail),
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "scoreboard failed" }, { status: 500 });
  }
}
