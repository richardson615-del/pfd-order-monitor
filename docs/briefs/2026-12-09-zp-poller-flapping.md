# Claude Code instruction package — ZP: the Zuppler API poller keeps going stale (ticket #3872, reopened 51×)

Date: 2026-12-09 · Written by Claude (chat) for Nick · Repo: `pfd-order-monitor` (bridge) only · QUEUE row 43
Nick, 2026-12-09 13:40 CT: "Yeah find out" (why the poller alarm keeps firing). 14:07 CT: "You run it".

Repo rules (`README.md`, `docs/crm-bridge-contract.md`) win over this brief. On a conflict, stop and say so.

## 0. What we know (FACT, read from chat 2026-12-09 13:40–13:50 CT)

- CRM ticket #3872 "Zuppler API poller stopped" (bridge key `zuppler_poll_stale`) opened Dec 8 4:01 PM CT and has **reopened 51 times**: every 15–30 min in the daytime, about hourly overnight. Each time it closes by itself about 2 min later.
  - Daytime limit is `POLL_STALE_MINUTES = 5` (`lib/zuppler-health.ts:33`); quiet hours widen it to 15 (ZQ1).
  - So during the day there is a gap of **5+ minutes with no `ok = true` row in `zuppler_poll_runs`** a couple of times an hour. Overnight there are 15+ min gaps.
- `/api/health` samples, 19:37–19:44 UTC: `last_success_at` 19:37:55 → 19:41:26 → 19:42:02, and lag reached 160 s between them. The design is one live sweep a minute at least (cron `* * * * *`, up to 3 sweeps per run), so the lag should never pass about 60 s.
- CRM `/admin/integrations` tile, last 24 h: 110 orders. **The webhook was first 81% of the time (89), the API poll 19% (21)**, with the push earlier by a median 45 s. The poller is meant to be the primary path, so it is losing.
- Vercel runtime logs, last 3 h, `/api/zuppler/poll`: no `skipped: running`, no `quiet - skipped`, no timeouts, no errors. Only "hot re-read stopped at the run deadline" (18:29:03, 18:33:01, 18:54:02 UTC) and "Zuppler order adjusted" lines.
  - `sweep()` writes failures to `zuppler_poll_runs.error` and **never logged them**, so failed sweeps didn't show in Vercel logs.
- The bridge DB isn't reachable from chat, so the failure reasons are UNKNOWN.

## 1. Probe (report the numbers in the PR body)

Read-only, production bridge DB:
1. `zuppler_poll_runs`, last 24 h, by hour (America/Chicago) and `kind`: count of ok vs not ok, plus the top 10 `error` values with counts.
2. The gaps: every stretch of 5+ min between consecutive `ok = true` `live` rows, with what happened in it (failed rows? no rows at all?).
3. `cron_runs` where job = `zuppler_poll`, same 24 h: are there 1,440 rows (one a minute)? List minutes with no row, `ok = false` rows and their `detail`.
4. A `live` sweep's `duration_ms` distribution (p50 / p95 / max), and how often a run's last sweep finished after 55 s.

Then name the cause, using the matching letter below, or describe it if it's something else:
- **(a) Searches failing.** For example `http 429`, `http network: timeout after 10000 ms` or `auth:`. Most likely given the 19% / 81% split.
- **(b) Cron minutes missing.** No `cron_runs` row means Vercel didn't invoke, or the function was killed before `recordCronRun`.
- **(c) Runs killed at `maxDuration = 60`.** The hot pass checks the 48 s deadline only *before* each ingest (`lib/zuppler-poll.ts`, `hotPass`). One slow `ingestZupplerOrderByUuid` started at 47 s can run past 60 s, so the run is killed before `finish()`. That run then records no ok row and doesn't release the lease (75 s).

## 2. Fix (sized to what the probe shows)

- **Always (ZP1, done):** log one line when a sweep fails, with the redacted reason only.
- **Always (ZP1, done):** add `last_failure_at` / `last_failure_error` to the `/api/health` `zuppler_api` block (additive; contract bumped).
- **If (a):**
  - 429: cut call volume (fewer hot re-reads per run, or `LOADS_PER_RUN_CAP` lower) and never let the hot pass push the live search out.
  - Timeouts: a longer search timeout or one fewer retry, so a sweep can't use 30 s+.
  - Auth: follow the existing auth alarm.
- **If (c):** give the hot pass a hard stop that fits inside `maxDuration`. Either check the deadline before each ingest with the worst-case ingest time allowed for, or race each ingest against the time left. The run must always reach `finish()` and `releaseLease`.
- **If (b):** say so with the numbers and stop. That is a Vercel issue; don't build around it.
- Add a test for each fix: slow ingest near the deadline still finishes the run and releases the lease; 429s reduce the next run's load.

## 3. Acceptance

After deploy, over 24 h: `zuppler_poll_stale` doesn't trip in the daytime, ticket #3872 stays closed, and the CRM tile shows the API poll first on most orders. Report the new split in the PR.

## 4. Why every ZDS call fails auth (read-only, report to Nick)

FACT (chat, 2026-12-09 13:40–13:53 CT):
- `/api/health` `zds`: 11 requests in 24 h, **all 11 with `auth_ok = false`**, the last at 12:04 PM CT (18:04 UTC).
- Nick: **Jerry has the Location Key.**
- `ZDS_LOCATION_KEY` was added in Vercel Production at 10:51 AM CT, before the live deploy (11:04 AM CT), so the deployment has it.
- A GET to `/api/zds/claude-probe-no-key` returns **401** (not 503): the endpoint is configured and recording. **That probe added row #12 at 19:52:30 UTC; ignore it.**
- `findLocationKey` accepts the exact key anywhere: any header (whole value, Bearer/Token/ApiKey, `x="key"`, Basic user or password), any query value, any body value. So those 11 calls carried no exact copy of our key.

Probe: `GET /api/crm/zds/requests?limit=50` with the CRM write key from the local env (never print it), or read `zds_inbound_requests` directly. For each of the 11 rows give:
- `received_at` in CT
- `method` and `path`
- `query_keys` and `header_names`
- `content_type` and `body_format`
- the **key names** in `body_json` (values are already redacted)
- `key_location` and `response_status`

Then say which of these it is:
- **(i) Before the key.** All 11 came before Jerry had the key, i.e. Zuppler was testing the Base URL. Nothing to fix; watch for the next call.
- **(ii) No key sent.** Zuppler sends the key in a field we can't see, or not at all. Name the header or body field that looks like it should hold it.
- **(iii) Wrong key.** A field shaped like a key is present but doesn't match. That means a different value, or a signature/HMAC instead of the raw key. Don't print values; compare length and character set only.

## 5. Delivery

PR-only from `origin/main`. Run the touched tests and `npm run build`, then PR and `gh pr merge --auto --squash`. Never push main, never `vercel --prod`, never print `.env*`, no token or customer data in logs or the PR body.

## 6. Status - ZP1 shipped first (2026-12-09, Claude, run from chat)

The production bridge DB and the CRM write key can't be reached from the chat session, so the §1 and §4 probes couldn't run there. ZP1 ships the parts that don't depend on the probe, so that the next hour of production gives the answer from Vercel logs and `/api/health`:
- `zuppler poll: sweep failed {"kind","error"}`: console.error with the redacted reason.
- `zuppler poll run: <detail>`: one line per cron run (counts only), so missing minutes and failed sweeps are visible (probe §1.3 without DB access).
- `/api/health` `zuppler_api.last_failure_at` / `last_failure_error` (contract 2026-12-09.3).
- `zds request {...}`: one log line per ZDS call with method, path, header names, query keys, body key names, `key_location` and status. **Names only, never a value.** This answers §4 for the next call. The 11 earlier rows still need the DB or a `/api/crm/zds/requests` read.

## 7. ZP2 - the cause is (a): Zuppler answers the search with 429 (2026-12-09)

FACT (Vercel logs on ZP1's deploy, 20:21-20:26 UTC, five runs):
- `zuppler poll: sweep failed {"kind":"live","error":"http 429: search answered 429"}` and the same for `reconcile`.
- Runs: 3 sweeps / 2 failed; 3 / 3 failed; 3 / 3 failed; 2 / 1 failed (the one that got through read 115 hits); 2 / 2 failed.

So Zuppler is rate-limiting the search (its limit is still UNKNOWN; ZA0 saw no 429 at ~2 calls a minute). Our own retries made it worse:
- `postPage` retried each 429 up to 3 times within 1-2 s.
- A failed reconcile stayed due, so **every** run added a multi-page reconcile search (about 7 batches of 10 restaurants, plus pages) on top of 3 live sweeps.
- After a 429 the run kept going: more sweeps and the reconcile.

ZP2 fix:
- `searchOrders` doesn't retry a 429; the page fails at once (5xx, network and timeout are still retried).
- A live or reconcile sweep that failed with a 429 ends the run: no more sweeps, no reconcile. The next run's live window still starts at the last success minus the 10-min overlap, so nothing is lost.
- A failed reconcile is due again after `RECONCILE_RETRY_MS` (5 min) instead of on the next run. A good one still waits the full 15.

Check after deploy: count `sweep failed ... 429` lines per 10 min against the five-run sample above, plus `/api/health` lag. If 429s continue at the same rate, next step is fewer sweeps per run (3 → 2, or 1), then ask Jerry for the search rate limit.

## 8. After ZP2 (2026-12-09 20:36-20:49 UTC) - Zuppler is blocking the bridge user, not just throttling bursts

FACT: on ZP2's deploy every run makes **one** search call and gets `429` in about 1.5 s: 14 runs in a row, 1 call a minute. So the 429 isn't from our burst rate. It's a quota or block on the bridge's Zuppler user. That's either a longer window (hourly or daily) that the old retry storm used up, or a limit Zuppler set on purpose.

ZP2 still stands (it's strictly less load). Orders are unaffected: the webhook and email backups deliver every Zuppler order. Ticket #3872 will now stay open steadily instead of flapping until Zuppler's limit resets or is raised.

Next:
- Ask Zuppler (Jerry): what is the order-search rate limit and window for the bridge user, and is it blocked?
- If it recovers on its own, check the call rate against the limit before going back to 3 sweeps a run.

## 9. ZP3 - wait after a 429, and don't print old orders on recovery (2026-12-21)

§8's block is still on (one brief success on Dec 18), and the poller still asked every minute.

- **Cooldown** (`lib/zuppler-cooldown.ts`, migration 083): a 429 stops the search for the longer of `Retry-After` and 5 → 10 → 20 → 40 → 60 min with jitter (`Retry-After` capped at 24 h). Re-reads of orders we hold go on at ZE1's limited rate. A run with any 429 counts as a failure. After a good run: one sweep per run for an hour, then the configured three.
- **Headers**: every 429 logs `zuppler search: rate limited {...}` with the rate-limit headers only. That should answer "what is the limit and window?" without waiting for Zuppler.
- **Late orders** (`lib/late-order.ts`): see the contract, "Late orders held for review". Limit in `bridge_settings.zuppler_late_order_minutes` (no row = 90, `0` = off).
- **Health**: `search_state` on `/api/health`, and "search cooling down until ..." in `zuppler_poll_stale`, which still fires on its usual limit.
- **Not changed**: the 24 h catch-up cap, and the 5-minute stale limit. A single 429 now waits at least 5 min, so it can trip `zuppler_poll_stale` by itself (the CRM's 30-min clear grace keeps that to one ticket).

Try the search again at once: `update zuppler_poller_state set search_blocked_until = null where id = 1;`
