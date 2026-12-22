import { NextRequest, NextResponse } from "next/server";
import { constantTimeEquals } from "@/lib/crm-auth";
import { supabaseAdmin } from "@/lib/supabase-server";
import { recordCronRun } from "@/lib/cron-liveness";
import { zupplerApiSource } from "@/lib/zuppler-api";
import { ingestZupplerOrderByUuid } from "@/lib/zuppler-ingest";
import { runPoll } from "@/lib/zuppler-poll";
import { supabasePollStore } from "@/lib/zuppler-poll-store";
import { readQuietDecision } from "@/lib/zuppler-quiet";
import { autoPromotePoll, safely, supabaseAutoStore } from "@/lib/zuppler-auto-promote";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/zuppler/poll   (Authorization: Bearer <CRON_SECRET>, every minute)
 *
 * ZA2: the Zuppler API poller - the primary order path, with the webhook and
 * the order email kept as backups. Up to 3 sweeps ~20 s apart per call, one
 * poller at a time (lease in zuppler_poller_state), mode from
 * bridge_settings.zuppler_poll_mode (default shadow = ingest nothing).
 * ZQ1: quiet hours (lib/zuppler-quiet.ts) skip most minutes overnight.
 * ZP3: after a 429 the search waits (lib/zuppler-cooldown.ts); re-reads go on.
 * See lib/zuppler-poll.ts. Responds with counts only - never a token, a
 * customer or an order.
 */
export async function GET(req: NextRequest) {
  // Same guard as /api/monitor/check: a missing secret denies everyone, and
  // the comparison is constant-time.
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: "CRON_SECRET is not set - the Zuppler poller is disabled" }, { status: 503 });
  }
  const presented = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!presented || !constantTimeEquals(presented, expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const started = Date.now();
  const summary = await runPoll({
    store: supabasePollStore(),
    source: zupplerApiSource(),
    ingest: (uuid, opts) => ingestZupplerOrderByUuid(uuid, opts),
    // ZQ1: quiet hours (23:00-06:00 CT by default) - skip, or one sweep every 5th minute.
    quiet: (t) => readQuietDecision(supabaseAdmin(), t),
  });

  const failed = summary.sweeps.filter((s) => !s.ok).length;
  const detail = summary.skipped
    ? `${summary.mode}: skipped (${summary.skipped})`
    : `${summary.search?.state === "cooling_down" ? `search cooling down until ${summary.search.blockedUntil} (${summary.search.streak} in a row); ` : ""}${summary.mode}${summary.quiet === "slow_run" ? " (quiet)" : ""}: ${summary.sweeps.length} sweep(s), ${failed} failed, ${summary.sweeps.reduce((n, s) => n + s.hits, 0)} hit(s)${summary.hot ? `, hot ${summary.hot.read} read / ${summary.hot.capped} capped` : ""}${summary.late ? `, late ${summary.late.read} read / ${summary.late.capped} capped` : ""} in ${Date.now() - started} ms`;
  // ZP: one line per run (counts only) so the run cadence and failed sweeps show in Vercel logs.
  console.log(`zuppler poll run: ${detail}`);
  await recordCronRun(supabaseAdmin(), "zuppler_poll", { ok: failed === 0, detail });

  // ZA9: after a successful shadow run, promote to live once the clean
  // shadow window has passed. Never fails the poll.
  const autoPromote =
    !summary.skipped && summary.mode === "shadow" && summary.sweeps.some((s) => s.ok)
      ? await safely("poll", () => autoPromotePoll(supabaseAutoStore()))
      : null;

  return NextResponse.json({
    ok: failed === 0,
    mode: summary.mode,
    skipped: summary.skipped ?? null,
    quiet: summary.quiet ?? "full",
    auto_promote: autoPromote ? { action: autoPromote.action, reason: (autoPromote as any).reason ?? null } : null,
    sweeps: summary.sweeps.map((s) => ({ kind: s.kind, ok: s.ok, error: s.error, hits: s.hits, held_for_review: s.heldForReview ?? 0, actions: s.actions, unknown_states: s.unknownStates, ingest: s.ingestResults })),
    // ZS1: the 2-minute hot re-read of live orders, and LoadOrder calls against the 60/min cap.
    hot: summary.hot ?? null,
    // ZE1: the re-read of orders past the hot window, on the runs that made one.
    late: summary.late ?? null,
    loads: summary.loads ?? null,
    // ZP3: ok | cooling_down (no search until blockedUntil) | ramping (one sweep per run); null before migration 083.
    search: summary.search ?? null,
  });
}
