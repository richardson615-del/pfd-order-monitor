# Claude Code instruction package — ZQ: Zuppler jobs slow down overnight

Date: 2026-12-08 · Written by Claude (chat) for Nick · Repo: `pfd-order-monitor` only · QUEUE row 40
Nick, 2026-12-08: "Why is it running after work hours" → "Yeah write it" (slow the Zuppler jobs overnight, without losing an order).

Repo rules (`README.md`, `docs/crm-bridge-contract.md`) win over this brief. On a conflict, stop and say so. If the code **ZQ** is already used in `docs/briefs/`, take the next unused two-letter code and say which one you used (checked 2026-12-08 at `a6c4e92`: not used).

---

## 0. Why

Both Zuppler crons run every minute around the clock (`vercel.json`), and each one fills most of its 60 s function:
- `/api/zuppler/poll`: up to `SWEEPS_PER_RUN = 3` sweeps, `SWEEP_GAP_MS = 20_000` apart, plus the hot re-read up to `HOT_DEADLINE_MS = 48_000` (`lib/zuppler-poll.ts:37-38, 74-75`).
- `/api/zuppler/push-worker`: drains, waits `PUSH_WORKER_IDLE_MS = 3_000`, drains again until `PUSH_WORKER_BUDGET_MS = 50_000` (`lib/zuppler-push.ts:26-28`), even when the queue is empty.

FACT (Vercel runtime logs, 2026-12-07 14:18 → 2026-12-08 14:18 CT): the last Zuppler webhook of the night came at 8:42 PM CT and the next Zuppler activity at 8:47 AM CT (a poller line). Overnight, both jobs ran on an empty queue and found nothing. The only overnight log line was a push-worker `claim failed TypeError: fetch failed` at 2:39 AM CT.

## 1. Rule

**Quiet hours = 23:00–06:00 America/Chicago** (DST-safe: compute in the zone, not UTC). Stored in `bridge_settings`:
- `zuppler_quiet_hours` = `23:00-06:00` (default) | `off`
- `zuppler_quiet_poll_every_min` = `5` (default)

Vercel crons stay as they are, every minute. The decision is made in code at the top of each run, so it can be changed or turned off without a deploy.

**Busy override:** quiet mode does **not** apply while the bridge has any open Zuppler order (not completed or cancelled) due from 1 h ago to 3 h ahead, the same set `hotOrders` reads (`lib/zuppler-poll.ts:237-238`). A late restaurant with live orders keeps full speed.

## 2. Package ZQ1 (one PR)

1. **`lib/zuppler-quiet.ts`** (pure + one settings read): `isQuietNow(now, setting)` and `quietDecision({ now, setting, everyMin, hasHotOrders })` → `full` | `slow_run` | `slow_skip`. Unit tests: 22:59 vs 23:00, 05:59 vs 06:00, a DST-change night in both directions, `off`, a malformed setting (→ treat as `off` and log once, never throw), and the busy override.

2. **Poller** (`app/api/zuppler/poll/route.ts` → `runPoll`):
   - `slow_skip`: return at once with `skipped: "quiet"`. No lease, no Zuppler call. Record it in `cron_runs` the same way other skips are recorded.
   - `slow_run` (minute divisible by `everyMin`): **one** sweep, no hot pass (by definition there are no hot orders). Live window as today: last success −10 min overlap → +48 h, so nothing placed during a skip is lost. Reconcile runs on its own 15-min rule as today, but only on a `slow_run` minute.
   - `full`: exactly as today.
   - First run after 06:00: nothing special. The overlap window already reaches back to the last success.

3. **Push worker** (`app/api/zuppler/push-worker/route.ts` → `runPushWorker`): in quiet mode, **one** drain. If it claimed anything, keep draining as today until the queue is empty or the budget runs out. If the queue is empty, return. A webhook queued overnight then waits at most about one minute, well under `zuppler_push_queue_stuck`'s 3 min. The webhook receiver itself doesn't change.

4. **Alarms that must not fire because of quiet hours** (`lib/zuppler-health.ts`, `lib/zuppler-auto-promote.ts`):
   - `zuppler_poll_stale` (`POLL_STALE_MINUTES = 5`, `:31`, `:105-110`): during quiet hours the limit is `everyMin × 3` (15 min by default). Still critical when it trips.
   - ZA9 push rules (`PUSH_HEALTHY_WINDOW_MS`, "≥ 10 ok runs in 30 min", `:12-13, :27`): a quiet-hours skip is neither an ok run nor a failure, so it can't count against promotion. Rollback on a queue stuck > 3 min stays as is.
   - `zuppler_push_silent` and `order_missed_by_api`: unchanged. They already look at 45 min–2 h windows and full reconciles.

5. **`/api/health` `zuppler_api` block:** add `quiet: boolean` (true when the current minute is in quiet hours and the busy override is off). Booleans and numbers only. Contract: additive line in the `zuppler_api` paragraph, bump the contract version.

6. **Logs:** one info line per quiet run (`zuppler poll: quiet - skipped` / `quiet - 1 sweep, N hits`). No line per skipped minute beyond `cron_runs`.

Tests: the quiet decision table above; poller `slow_skip` makes zero Zuppler calls (mock fetch asserts 0); `slow_run` does one sweep and no hot pass; the busy override gives `full` at 01:00; push worker in quiet mode with an empty queue returns after one drain, and with 2 queued rows drains both; stale alarm at 12 min quiet = no issue, 16 min = issue, 6 min daytime = issue; a ZA9 promotion count ignores quiet skips.

## 3. Acceptance

- Between 23:00 and 06:00 CT with no live Zuppler orders: the poller calls Zuppler once every 5 min, and the push worker ends each run within a few seconds.
- An order placed at 02:00 is in `orders` by the next 5-min run, or sooner if Zuppler's webhook comes first.
- A restaurant with an open order due at 23:30 keeps full-speed polling until that order is done.
- No `zuppler_poll_stale`, `zuppler_push_queue_stuck` or ZA9 rollback is caused by quiet hours.
- `bridge_settings.zuppler_quiet_hours = 'off'` restores today's 24/7 behaviour on the next run.

## 4. Delivery

PR-only. Branch → tests + typecheck + build → PR → CI green → `gh pr merge --auto --squash`. One migration only if `bridge_settings` needs seed rows (next number after `078`; check the folder first). Otherwise the code defaults apply when the rows are missing. Never push main, never `vercel --prod`, never print `.env*` values or tokens.

Run mode: unattended. Nothing here needs Nick.
