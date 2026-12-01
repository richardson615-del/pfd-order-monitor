# Claude Code instruction package — Workstream ZA: Zuppler orders by push AND pull (pull built first), email as last resort

Date: 2026-12-01 · Written by Claude (chat) for Nick · Repo: `pfd-order-monitor` (bridge) first, then a small `prs-crm` follow-on
Nick, 2026-12-01: "build an API into Zuppler so we can receive the order through that instead of a webhook … we want a very robust integration with Zuppler."

Repo rules (`README.md`, `docs/crm-bridge-contract.md`) win over this brief. On a conflict, stop and say so. If the code **ZA** is already used in `docs/briefs/`, take the next unused two-letter code and say which one you used.

**Supersedes:** MO1 + MO2 (bridge QUEUE rows 15–16, brief `2026-10-04-missed-order-sweep.md`). They fold into ZA2 + ZA4 here, and those rows close as "superseded by ZA". It also replaces ZD1 and the ZD2 catch-up sweep in the project brief `claude/briefs/2026-11-23-zuppler-dsp-order-feed.md`. ZD0, ZD3 and ZD4 still apply.

---

## 0. What "robust" means here (acceptance for the whole workstream)

1. **Never miss.** Every paid Zuppler order for a mapped restaurant reaches `orders`, even if the webhook never fires, the Order Workflow changes, or the bridge was down for an hour.
2. **Never double.** The same order arriving by API, webhook and email is one row, one ticket (dedupe is already `(source, external_id)`).
3. **Fast.** An order lands within about 60 s of being paid. Today the bridge hears about it only after Shipday accepts. That is the 24-minute lateness on #7be85faf, and delivery orders are held until `order_time − 2h`.
4. **Cancels and edits** are picked up by the API, not only by webhook or email.
5. **Self-watching.** A broken token, a stalled poller, or an order found only by a backup path raises a CRM ticket the same hour.
6. **End goal is push AND pull (Nick, 2026-12-01), both first-class:** push (Zuppler sends us the order the moment it exists) and pull (we poll `/v6/search`). Whichever lands first wins and dedupe makes the other a no-op. The receipt email stays as a last resort. Nothing is removed. Pull is built first (ZA1–ZA5) because it needs nothing from Zuppler; push is hardened and moved earlier in ZA8.

## 1. Ground truth

FACT (code, `1aef900`)
- Every Zuppler path ends in `ingestZupplerOrderByUuid(uuid)` (`lib/zuppler-ingest.ts`). Callers are the webhook (`app/api/ingest/zuppler/route.ts`), the Gmail poll (`/api/gmail/poll`, every 2 min in `vercel.json`), and recovery in the monitor cron (`lib/zuppler-recover.ts`, `app/api/monitor/check/route.ts`). The function handles create, update and cancel. Dedupe is the unique `(source, external_id)` index with `external_id` = Zuppler order uuid (`db/migrations/002_multi_source_print.sql`, `lib/canonical.ts`).
- `LoadOrder` (`lib/zuppler-mapper.ts` `fetchZupplerOrder`) calls `https://orders-api5.zuppler.com/graphql` with **no auth** and works.
- Arrival tracking exists (AR1/AR2, migration 070): `arrival.via` = webhook | email | backfill | …
- `lib/advance-order.ts` / `lib/advance-hold.ts` already decide when a scheduled order prints. An order that lands early is safe.

FACT (`docs/reports/2026-10-zuppler-search-probe.md`, PR #104)
- `POST https://orders-api5.zuppler.com/v6/search` exists. Jerry named it on 2026-09-30, sample body in the MO brief §1. It answers **401 "Unauthorized"** with no credential. The bridge holds **no Zuppler API credential**: `ZUPPLER_WEBHOOK_SECRET` is the token Zuppler sends *us*. U1–U5 (auth, response shape, states, timezone, limits) are still open.

FACT (project research `2026-11-28-order-arrival-sweep.md`, Chef, view-only)
- Order Workflow "Premium Food Delivery" (7256): `placed → hold` when paid; `hold → Order_received` at `order_time − 2h`; `NotifyChannel create order → /api/ingest/zuppler` sits in the `delivery` state, so it fires only after Shipday accepts. Nick's Chef login is view-only, so we can't move it.

FACT (`claude/PROVIDERS-zuppler.md` §4, zuppler-ruby, March 2023)
- Orders API v4: `orders-api.zuppler.com/v4/orders/{uuid}` with `Authorization: Bearer`. Actions: `confirm`, `cancel`, `miss`, `prepare`, `picup` [sic], `delivery`. Never verified live.

FACT (Claude in Chrome, Browser 1 = Nick's main PC, 2026-12-01 11:30 CT, read-only)
- `customer-service.zuppler.com` is already signed in there (greets "PFD"; shows a "Live orders: Premium Food Delivery RDS" queue and saved lists).
- Loading its home page and the saved list "all orders for the day" calls **`POST https://orders-api5.zuppler.com/v6/search` → 200**, plus `restaurants-api5.zuppler.com/graphql` → 200. The list showed today's PFD orders across restaurants, with state chips **ACCEPTED, CONFIRMED, CANCELLED**.
- So the endpoint that refused the bridge (401) answers Zuppler's own portal for the PFD login. **Path A is confirmed in principle.** What is still missing is *how* the portal authenticates: header name, token type, where it comes from, lifetime. The Chrome network reader shows URL/method/status only, and reading the portal's code from chat was blocked.

UNKNOWN (ZA0 answers these, never guess)
- U1 auth header and token type for `/v6/search`. U1b how that token is obtained and refreshed (login endpoint, lifetime from the JWT `exp` claim, refresh token yes/no).
- U2 response shape and paging. U3 which states mean "paid, the restaurant should make this". U4 timezone of `order_at`. U5 ids per `any_of`, rate limit and 429 behaviour.
- U6 whether orders-api5 GraphQL has an order list/search query or mutations (introspection; never checked for mutations).
- U7 whether the token also works for Orders API v4 actions (status write-back, ZA6).

---

## 2. Packages (bridge unless noted; one PR each; branch → tests + typecheck + build → PR → CI green → `gh pr merge --auto --squash`)

### ZA0 — Credential + API probe (Nick's PC, read-only; docs + script PR only)
This chat workspace can't reach zuppler.com and isn't allowed to read the portal's code. Claude Code on Nick's PC can.
1. Already done: Chrome on the main PC (Claude in Chrome "Browser 1", Chrome 158) is signed into `https://customer-service.zuppler.com` as PFD. If the session has expired, Nick signs in again (STOP). Open the saved list "all orders for the day".
2. In that tab (Claude in Chrome network panel, or DevTools → Network if Nick prefers), record for the call that loads the order list: host + path, method, **header names**, auth scheme (`Bearer`, `api-token`, cookie), and the request body's shape. Do the same for the sign-in / token request (path, grant type, whether a refresh token comes back). Record the token's `exp` minus `iat` (lifetime) by decoding the JWT payload locally. **Never write a token, cookie, password or customer data into any file, log or PR.**
3. Put the token in `.env.local` as `ZUPPLER_SEARCH_TOKEN` (local only), then run the existing `node scripts/probe-zuppler-search.mjs`. Extend it if needed: Bearer, raw `Authorization` and `api-token` variants, 2–3 known restaurant ids (e.g. 29908, 29924), last 24 h plus the next 48 h (scheduled orders). Fill U2–U5 in the report. Compare the count against the bridge for the same window if `.env.local` has bridge Supabase vars.
4. GraphQL introspection on orders-api5 (no auth, then with the token): every Query and Mutation field name + args. **No mutation calls.** → U6.
5. U7: `GET orders-api.zuppler.com/v4/orders/{known uuid}` with the token. Status code only.
6. Write `docs/reports/2026-12-zuppler-api-probe.md` with a capability → endpoint → auth → works yes/no table, then pick **one path**:
   - **A. User-session token works for search** → ZA1 builds token sign-in + refresh with a dedicated Zuppler user (see Nick decision 1).
   - **B. A GraphQL list/search query works with no auth** → ZA1 skips the auth manager.
   - **C. Neither** → STOP. Put one line at the top of the report: "Zuppler must issue a partner API token for orders-api5 /v6/search scoped to PFD's restaurants." Do not contact Zuppler (Nick, 2026-11-23). Then do ZA4's webhook-only parts (alarms on the existing paths) and stop.

Acceptance: the report exists, U1–U7 are answered or explicitly open, and a path is named.

### ZA1 — Zuppler API client behind the provider interface (after ZA0 path A or B)
- `lib/zuppler-api/` with:
  - `auth.ts` (path A only): signs in as the bridge's Zuppler user (env `ZUPPLER_API_USER`, `ZUPPLER_API_PASSWORD`, names only). It caches the access token **encrypted at rest** in a new table `zuppler_api_tokens` (one row; `expires_at`, `refreshed_at`, `last_error`). It refreshes at 80% of lifetime, behind a single-flight lock so parallel crons never sign in twice. On a 401 it refreshes once, then fails. It never returns, logs or prints a token.
  - `search.ts`: `searchOrders({ restaurantIds, from, to, page })` typed from ZA0's real shape. It batches ids to the U5 limit, follows every page, uses a 10 s timeout per call, and backs off with jitter on 429/5xx (max 3 tries). On any GraphQL `errors`, non-200, or schema surprise it **fails closed**: the run is marked failed and nothing is ingested from a partial read.
  - `index.ts`: one `ZupplerOrderSource` interface (`search`, `load` = existing `fetchZupplerOrder`) so a future official token swaps in without touching callers.
- Migration `071_zuppler_api.sql` (next number; check the folder first): `zuppler_api_tokens`, `zuppler_poll_runs` (started/finished, window, restaurants, hits, ingested, cancelled, updated, errors, mode, duration_ms), `orders.first_seen_via text` (api | webhook | email | sweep | backfill, set once on insert, never overwritten). Add the new columns to `lib/schema-check.ts` per README §13. Apply with the README §13 process.
- Tests: token refresh timing, single-flight, 401 → refresh once → fail, redaction (no token in any thrown error or log line), paging to the last page, id batching, fail-closed on partial pages, timeout/backoff classifier.

### ZA2 — Order poller: the primary path (after ZA1)
- Cron `/api/zuppler/poll`, every minute in `vercel.json` (same auth pattern as the existing crons). Inside one invocation, run up to **3 sweeps about 20 s apart**, stopping early if the function nears `maxDuration`. That gives roughly 20 s latency without a sub-minute cron.
- A Postgres advisory lock (or a lease row) ensures only one poller runs at a time. An overlapping invocation exits at once and logs "skipped: running".
- **Restaurant set:** exactly the mapped ones (`restaurant_zuppler_ids` + legacy `restaurants.zuppler_restaurant_id`, as the MO0 report notes).
- **Windows:**
  - *Live:* from the last successful run's high-water mark minus a **10-min overlap** to now. No gaps after downtime: if the last success is older, the window starts there, capped at 24 h.
  - *Reconcile:* every 15 min, all of today plus the next 7 days by due time, to catch scheduled orders, late state changes and anything the live window skipped.
- **For each hit:**
  - Unknown uuid in a "paid" state (U3) → `ingestZupplerOrderByUuid(uuid)` with `first_seen_via='api'`.
  - Known uuid whose state turned cancelled, or whose `updated_at` / total changed → the same function. It already does cancel and UPDATED. Never print twice: rely on its existing guards and add a test.
  - Unpaid / pending / failed-payment → skip and count.
  - Unmapped restaurant can't happen (the set is mapped). If the response carries one anyway, record it as UNMATCHED (200, metric, no alert).
- Scheduled orders are ingested at once. The existing advance hold decides when the kitchen prints, and the tablet lists them as Scheduled.
- **Mode** lives in the bridge DB settings (not Vercel env, so Claude Code can flip it): `zuppler_poll_mode` = off | shadow | live, **default shadow**.
  - *Shadow:* search and compare only, ingest nothing. Each order is recorded "would ingest at T", and the report shows how many minutes earlier than the webhook/email it would have landed.
  - *Live:* ingest.
- `arrival.via` gains `"api"` (contract section "Order arrival", additive). Bump the contract version.
- Tests: window math across downtime, overlap dedupe, reconcile picks up a scheduled order, cancel after print → no new ticket, edit → one UPDATED, lock prevents two pollers, mode gate (shadow writes nothing to `orders`).
- **Acceptance:** 48 h of shadow with **0 orders the webhook/email had that the poller lacked**, and a median "earlier by" figure in the report. Then Claude Code sets live. ZA2's PR body states the shadow numbers.

### ZA3 — Keep the webhook and email as backups (small PR, with or after ZA2)
- No route removed. The webhook and Gmail poll keep calling the same function. Dedupe makes the second arrival a no-op, and `first_seen_via` records who won.
- Webhook receipts for orders the poller already had are recorded as `duplicate` (already supported). Make sure the webhook still answers 200 fast in that case (no extra Zuppler call when the row exists and the state is unchanged).

### ZA4 — Self-monitoring (bridge issues → CRM tickets through the existing issues feed)
| Issue key | Fires when | Severity |
|---|---|---|
| `zuppler_api_auth_failing` | token sign-in or refresh failed on 3 runs in a row | critical — "Zuppler API login broken; orders falling back to webhook/email" |
| `zuppler_poll_stale` | no successful poll for 5 min while mode = live | critical |
| `order_missed_by_api:<uuid>` | an order first seen by webhook or email that the poller should have had (paid, mapped, inside a past window) | high, one per order — a poller bug |
| `zuppler_channel_silent:<restaurant>` | (old MO2) restaurant with ≥ 20 Zuppler orders in 28 days: the API shows orders but the webhook delivered none over a rolling 2 h | medium, once a day |
| `zuppler_search_shape_changed` | fail-closed tripped on a schema surprise | critical |
- `/api/health` adds `zuppler_api: { mode, last_success_at, lag_seconds, token_expires_in_s (number only) }`. Booleans and numbers only.
- Contract: add these keys and the health block.

### ZA5 — Edits by API (after ZA2 is live)
- The reconcile pass already re-reads changed orders. Make it the main edit path. The 11-17 "Order Updated" email path stays as a backup and never builds a second re-read.

### ZA6 — Status write-back to Zuppler (only if ZA0 U7 = works; separate PR; off by default)
- Board/tablet events → v4 actions (`confirm` on accept, `prepare`, `picup` on driver pickup, `delivery` on drop-off), behind the provider interface, flag `zuppler_writeback_mode` off | pilot | live, pilot restaurant **Willie Mae's**. Idempotent per (order, action). Never `cancel` or `miss` automatically.

### ZA7 — CRM follow-on (prs-crm, after ZA2's contract bump merges; one PR)
- The arrival line prints "by Zuppler API" for `via = "api"`. The `/admin/integrations` Zuppler tile shows mode, last poll, lag, today's orders by first path (API / webhook / email), and open ZA4 tickets. Daily brief line: "Zuppler API: N orders, M caught only by backup". Page and API share one access predicate. No new role.

---

### ZA8 — Push, first-class (after ZA4; bridge)
Today's push is the Order Workflow `NotifyChannel` webhook. It works, but it fires late (only after Shipday accepts) and only on create/cancel. Make it a first-class path next to pull:
1. **Receiver hardening** (`app/api/ingest/zuppler/route.ts`), per `claude/ARCHITECTURE.md` §2.4: verify → persist the raw receipt → answer 2xx immediately → process asynchronously (queue table + worker cron, or `waitUntil`). No Zuppler call inside the request. Idempotent on order uuid, so a push and a pull of the same order are one row.
2. **Push vs pull scoreboard:** per order, `first_seen_via` plus the gap between push and pull arrival. A daily brief line ("push first N%, pull first M%, median gap") and a ZA4 alarm when push stops for a restaurant while pull still sees its orders (`zuppler_push_silent:<restaurant>`, replaces `zuppler_channel_silent`).
3. **Earlier push (needs Order Workflow edit access, Nick decision 6):** write the exact workflow change into `docs/reference/zuppler-order-workflow.md`: `NotifyChannel create order` → the bridge in `hold` (on payment) instead of `delivery`; add `NotifyChannel` on edits if the workflow supports an update event. Nick's Chef login is view-only today, so this step is a spec only until access exists.
4. **Push in the other direction:** status back to Zuppler is ZA6 (v4 actions, gated on a pilot write).
5. **Push for other RDSes:** being selectable as a delivery provider in Chef is ZD3 in the 2026-11-23 project brief. Unchanged.
Tests: receiver answers 2xx with no outbound call (mock fetch asserts zero calls); async worker ingests once; push+pull same uuid → one row, `first_seen_via` set once; silence alarm fires once a day.

### ZA9 — Auto-promote: shadow → live and sync → async without anyone touching the database (Nick, 2026-12-01 13:58: "you go do that")
Nobody who works the queue can reach the production bridge database (Nick's PC has no `.env.production.local`; the chat side can't sign into Supabase). So the bridge promotes itself, in code, behind an off switch.
1. **Pull, shadow → live** (`lib/zuppler-poll.ts`, after a successful run while `zuppler_poll_mode = 'shadow'`):
   - Settings in `bridge_settings` (seed in a migration, next number): `zuppler_auto_promote` = `'on'` (`'off'` disables all of ZA9), `zuppler_shadow_hours` = `'2'` (Nick's 2-hour test).
   - Shadow start = the earliest **ok** `zuppler_poll_runs` row with `mode = 'shadow'` since the poller became configured (today's first successful run was ~19:29–19:31 UTC on 2026-12-01).
   - Once `now − start ≥ zuppler_shadow_hours`, compute the acceptance with the **same pure function the report uses** (`shadowComparison`; factor the DB reads out of `scripts/zuppler-shadow-report.ts` into `lib/` so script and cron share one path) over orders created since the start.
   - **Clean** (orders > 0 and missed by API = 0): set `zuppler_poll_mode = 'live'`, `updated_by = 'auto-za9'`, then raise one info-level issue / Daily brief line: "Zuppler API poller went live automatically: N orders, 0 missed, median earlier by X min." **No orders yet:** keep waiting and re-check every run. **Not clean:** stay in shadow, raise `zuppler_shadow_not_clean` once (warning) with up to 8 short uuids, and re-check hourly over a sliding window of the same length.
2. **Push, sync → async** (in the push-worker cron): if `zuppler_push_mode = 'sync'`, auto-promote is on, `cron_runs` shows `zuppler_push_worker` healthy for the last 30 min (≥ 10 ok runs, none failed), and `zuppler_push_queue` has 0 pending: set `'async'`, `updated_by = 'auto-za9'`, info issue. If ZA4's push-queue alarm then fires, set it back to `'sync'` automatically and raise a warning.
3. **Safety:** every automatic change is one row update that writes `updated_by='auto-za9'` and leaves a trail in `zuppler_poll_runs` / issues. Promotion happens at most once per mode change. Nothing is ever demoted from live by ZA9 except the push rollback in step 2.
4. **Tests:** before the window ends → no change; window passed and clean → live, once; window passed and not clean → stays shadow, one issue; no orders → waits; auto-promote off → nothing; push healthy → async; push alarm → back to sync; the report script and cron give the same numbers for the same data.
5. **Urgent:** the 2-hour window ends ~21:30 UTC 2026-12-01. Ship this as one PR with auto-merge so it's deployed before then. If it isn't, it promotes on its first run after deploy.

## 3. Nick decisions (bold = default Claude Code takes unattended)
1. Which Zuppler login the bridge uses (path A): **DECIDED 2026-12-01 (Nick): the existing PFD customer-service login, saved as `ZUPPLER_API_USER` / `ZUPPLER_API_PASSWORD` in Vercel production at 13:23 CT.** Changing that login's password breaks the poller until Vercel is updated (ZA4 raises `zuppler_api_auth_failing`). Original default was Nick creates it (account creation is his), e.g. under order@pfdworks.com, with the same restaurant visibility as his customer-service login. He sets `ZUPPLER_API_USER` / `ZUPPLER_API_PASSWORD` in Vercel (premiumorders team).
2. If no self-serve auth exists (path C): **don't contact Zuppler (Nick, 2026-11-23). STOP with the one-line ask in the report.**
3. Poll speed: **every minute, 3 sweeps per run (~20 s).**
4. Shadow → live: **DECIDED 2026-12-01 (Nick): a 2-hour shadow test instead of 48 h, and the bridge promotes itself (ZA9) because nobody can reach the production DB.** Live once the 2 h report shows 0 orders missed by the API. Original default was 48 h clean shadow.
5. Status write-back (ZA6): **build only if U7 works; pilot Willie Mae's; off until Nick says go.**
6. Earlier push (ZA8 step 3) needs someone who can edit Order Workflow 7256 ("Premium Food Delivery"): **write the spec, build everything else, and list it under "waiting on Nick". Do not contact Zuppler (Nick, 2026-11-23).**

## 4. Nick STOP list
| Step | Why |
|---|---|
| Only if the customer-service.zuppler.com session in Browser 1 has expired: sign in again (ZA0 step 1) | Claude doesn't enter passwords |
| Create the bridge's Zuppler user + set its two Vercel env vars (path A) | account creation + premiumorders env vars are Nick's |

## 5. Risks (say them in the ZA0 report if they apply)
- A user-session token is not a published partner API. Zuppler can change it without notice. ZA1's single interface, fail-closed checks and the permanent webhook/email backups exist for exactly that.
- Polling load: keep the minimum calls (batched ids, one live and one reconcile query per cycle). Back off hard on 429.

## 6. Delivery rules
PR-only, auto-merge on green CI. Never push main, never `vercel --prod`, never print `.env*` values or tokens. Migrations sequential and applied per README §13. No card data. One Claude Code session per clone. Run order: **ZA0 → ZA1 → ZA2 (shadow) → ZA3 + ZA4 → ZA2 live → ZA5 → ZA8 (push) → ZA7 (prs-crm) → ZA6 optional.**

## 7. Run mode: unattended (Nick, 2026-12-01: "we are stopping too much, make sure it gets building")
- Work ZA1 → ZA2 + ZA3 (shadow) → ZA4 → ZA5 → ZA8 (push) back to back in one session, one PR each, auto-merge on. **Never stop to ask "shall I start the next one?"**
- Every decision uses the bold defaults in §3. Anything that needs Nick (the bridge's Zuppler user, the Vercel env vars, a live check, the 48 h shadow window) goes in the PR body and the QUEUE row as "waiting on Nick: …". Then move straight on to the next package; don't wait.
- Build and test against mocks and recorded shapes from `docs/reports/2026-12-zuppler-api-probe.md` when live credentials aren't there yet.
- Stop only if: CI fails twice on the same PR after a real fix attempt, a repo rule conflicts with the brief, or the next step can't be undone and could reasonably go either way. Then say exactly what's needed and move to any other open ZA work.
- One summary to Nick at the end, not one per package.
