# Claude Code instruction package — ZX: Zuppler → CRM → Shipday only if needed (cutover readiness)

Date: 2026-12-08 · Written by Claude (chat) for Nick · Repos: `pfd-order-monitor` (bridge) **first**, then `prs-crm`. The same file is in both repos' `docs/briefs/`.
QUEUE: bridge row 41 (ZX1) · prs-crm row 572 (ZX2–ZX5).

Nick, 2026-12-08:
> "The goal is to eliminate the Zuppler sending it to Shipday. The goal of the flow is Zuppler to CRM, then we send to Shipday if needed."
> "Build everything on our end so we are at 100% ready for the switch."

Repo rules win over this brief (`pfd-order-monitor/README.md` + `docs/crm-bridge-contract.md`; `prs-crm/CLAUDE.md`). On a conflict, stop and say so. Cross-repo means two PRs, **bridge merged first**. PR-only, auto-merge on. Code **ZX** checked unused in both repos' `docs/briefs/` on 2026-12-08.

**Supersedes** the project instructions' standing decision "Zuppler orders reach Shipday via the Zuppler Order Workflow" (Nick 2026-12-08). It builds on, and doesn't replace, `prs-crm/docs/briefs/2026-10-23-own-dispatch-replace-shipday.md` (Phase 5, cutover) and bridge brief `2026-12-01-zuppler-api-order-feed.md` (ZA6 / ZA8 step 3).

**Out of scope:** the chain order bot (Matt's project, Nick 2026-12-08). Nothing here touches `workers/chain-placer`, placements or Jacob.

---

## 0. The switch, and what "100% ready on our end" means

The switch, per restaurant, pilot **Willie Mae's**:
1. Zuppler takes Shipday out of Order Workflow 7256 for that restaurant, and fires our notification at payment (held ask #6 in project doc `claude/research/zuppler-asks.md`).
2. At the same minute, an admin flips that restaurant to **CRM-dispatched** in the CRM.
3. From then on: Zuppler → bridge (API poll, webhook backup) → CRM board → our driver, or an outside courier through Shipday On-Demand / DoorDash / Uber when needed → status back to Zuppler.

**Ready** = the CRM's cutover-readiness page (ZX4) shows every check green for Willie Mae's, except the rows that can only turn green with Zuppler or Nick. Those must read "waiting on Zuppler" / "waiting on Nick", not red:
- Zuppler's workflow change itself.
- The first live status write to Zuppler, which needs Nick's go on a test order.

## 1. Ground truth (FACT unless marked)

Bridge (`pfd-order-monitor` main `d9196e0`):
- The Zuppler API poller is live: `zuppler_api.mode = live` on `/api/health` (checked 2026-12-08 14:57 CT), every minute, 5 min in quiet hours (ZQ1). The order reaches `orders` about 60 s after payment, without waiting for Shipday.
- Today's push: Workflow 7256 fires `NotifyChannel create order` only in the `delivery` state, entered when **Shipday accepts** (`docs/reference/zuppler-order-workflow.md`).
- Orders API v4: `GET orders-api.zuppler.com/v4/orders/{uuid}` → 200 with or without a token. **v4 status actions (`confirm`, `prepare`, `picup`, `delivery`) were never tested**, and GraphQL has no Mutation type (`docs/reports/2026-12-zuppler-api-probe.md:34-37, 52`).
- A Zuppler write path exists for money edits (ZS4): `lib/zuppler-api/edit.ts`, `lib/zuppler-api/writeback-store.ts`, `app/api/crm/orders/[id]/zuppler-edit/route.ts`. It is off until a pilot write.
- `zuppler_push_silent:<restaurant>` (`lib/zuppler-health.ts:149`) fires when the API sees a restaurant's orders but the webhook brings none.

CRM (`prs-crm` main `3ee6389`):
- **Own dispatch** (2026-10-23, `docs/claude/dispatch-ops.md` "Own dispatch, replacing Shipday"):
  - `deliveries` + `delivery_status_events`; Zuppler delivery orders reach the board from the bridge (`src/lib/deliveries-sync.ts:1-13`).
  - The board suggests and dispatch clicks; the PFD Driver app is in `apps/driver`; customer tracking texts and `/t/<token>` exist.
  - One gate covers everything that reaches outside the CRM: `own_dispatch_mode` = `shadow` (default) | `pilot` + `own_dispatch_pilot_driver_ids` | `live` (`src/lib/deliveries.ts:1722-1756`, `src/lib/driver-app.ts:329-331, 583`).
- **Shipday is still the source of truth for Zuppler deliveries:**
  - `src/lib/dispatch-parallel-run.ts` matches deliveries to Shipday orders and finishes them from Shipday (`:300-319`).
  - In shadow it closes anything "never matched to Shipday" after `SHADOW_UNMATCHED_CLOSE_HOURS` (`:321-341`).
- **Outside couriers:** `src/lib/couriers/` has `shipday-ondemand.ts`, `doordash.ts` and `uber.ts` behind `CourierProvider`; `configuredCouriers()` decides which are live. Auto overflow is in `courier-auto-overflow*.ts`, off unless `app_settings.courier_auto_overflow` is set.

UNKNOWN (ZX4 shows these live; never guess):
- the production value of `own_dispatch_mode`
- how many active drivers use the PFD Driver app vs the Shipday driver app
- whether Shipday On-Demand is configured in production
- the exact request shape of the v4 status actions

## 2. Packages (one PR each)

### ZX1 — Bridge: order status back to Zuppler (ZA6, built **off**)
1. **Find the real call before writing it.** Read the customer-service portal's own JS bundle (the same static files ZS0 read) and `zuppler-ruby` for how `confirm`, `prepare`, `picup` and `delivery` are sent: host, path, method, body, auth header. Record it in `docs/reports/2026-12-zuppler-status-actions.md`. **No live calls.** If the portal never sends them, write "not found in portal", keep the zuppler-ruby shape, and say so in the PR.
2. Add `lib/zuppler-api/status.ts` behind the existing `ZupplerOrderSource` provider style:
   - `sendStatus(uuid, action)`.
   - Idempotent per `(order, action)`: a new table `zuppler_status_writes` (next migration number; check the folder) holding order id, action, state, attempts, last_error and sent_at.
   - 10 s timeout; retry with backoff on 429/5xx, max 3 tries.
   - **Never** `cancel` or `miss`.
3. Add the endpoint `POST /api/crm/orders/:id/zuppler-status {action}`, with the same CRM-key auth as `/api/crm/orders`, plus a contract section "Zuppler status" (additive; bump the contract version).
4. Gate it with the `bridge_settings.zuppler_status_mode` setting: `off` (default) | `pilot` (only the restaurant ids in `zuppler_status_pilot_restaurants`, default Willie Mae's) | `live`. While `off`, it records "would send" and answers 200 `{sent:false, mode:"off"}`, so the CRM can be built and tested end to end.
5. Failures and alarms:
   - A failed write never blocks anything.
   - After 3 failures on one order: issue `zuppler_status_failing:<uuid>` (warning).
   - Every write failing for 15 min while mode ≠ off: issue `zuppler_status_down` (critical).
6. Tests: shape from the report, idempotency (same action twice → one call), never cancel/miss, mode gate (off makes no outbound call; mock fetch asserts 0), retry classifier, alarms.

### ZX2 — CRM: per-restaurant "dispatched by" switch (after ZX1 merges)
1. Migration (number from `lane-core.ps1 next-migration`): `accounts.zuppler_dispatch_owner text NOT NULL DEFAULT 'shipday' CHECK (in ('shipday','crm'))`, plus `zuppler_dispatch_owner_changed_at`/`_by`.
2. For a **`crm`** restaurant's Zuppler deliveries:
   - **The board owns them.** `dispatch-parallel-run.ts` doesn't close them for "never matched to Shipday" and doesn't finish them from a Shipday order. Their status comes only from the board and driver app (or a courier's own status).
   - **They reach people even while the global `own_dispatch_mode` is `shadow`:** driver pushes, customer tracking texts and pay lines. Do it in the one place, `assignmentReachesDriver` / the mode reader, so every caller follows. Tests prove that a `shipday` restaurant in `shadow` reaches nobody, as today.
   - **Double-dispatch guard:** if a Shipday order shows up for a `crm` restaurant's Zuppler order (Zuppler still sending to Shipday), don't link it. Open one critical ticket: "Shipday also got order #n for <restaurant> - two drivers may go. Check Zuppler's workflow and Shipday." Ring admin + dispatch.
   - **Overflow:** "Send with courier" and auto overflow work for these deliveries exactly as for phone orders. Shipday On-Demand counts as "send to Shipday if needed". Add a test with `source = 'zuppler'`.
   - **Status to Zuppler:** on board/app events, call the ZX1 endpoint through a thin client in `src/lib/printer-bridge.ts` (`sendZupplerStatus`). Use the same mapping as `docs/reports/2026-12-zuppler-status-actions.md`; the default is kitchen accept → `confirm`, ready → `prepare`, driver picked up → `picup`, delivered → `delivery`. A bridge failure is a timeline note, never a blocked click.
3. **The switch:** on the partner page, admin only (`canManageDispatchOwner`, page and API share it; no new role), audited `dispatch.zuppler_owner`.
   - Turning on `crm` shows the ZX4 checklist for that restaurant.
   - If any non-waiting row is red, the button refuses unless "Switch anyway" is chosen with a typed reason.
   - Turning back to `shipday` is always allowed and is the rollback. It loses no data; open deliveries stay on the board.
4. Tests: every rule in step 2, the switch gate, the audit row, rollback.

### ZX3 — CRM: safety net for CRM-dispatched orders (with or after ZX2)
- **Paid but not on the board** after 3 min, for a `crm` restaurant: critical, rings dispatch. Reuse the order-not-on-board alarm from brief `2026-12-02-order-not-on-board-reason-and-alarm.md` if it is built; otherwise build it here, scoped to `crm` restaurants.
- **No driver or courier** 5 min before ready (Nick's stuck-order rule, Nov 21): critical for a `crm` restaurant. Reuse the existing alert and raise its severity.
- **Not moving:** picked up more than 60 min ago and not delivered → warning to dispatch.
- Tests for each, plus "a `shipday` restaurant behaves as today".

### ZX4 — CRM: cutover-readiness page (after ZX2)
`/admin/zuppler-cutover` (gate `canManageDispatchOwner`; page and API share it). One table per restaurant, Willie Mae's first. Each row is green / red / "waiting on Zuppler" / "waiting on Nick", with the number behind it, over the last 7 days unless noted:

| Check | Green when |
|---|---|
| Orders reach the CRM without Shipday | ≥ 99.5% of that restaurant's paid Zuppler delivery orders got a delivery row; median paid → on board ≤ 2 min (bridge `first_seen_via`, ZA7 scoreboard) |
| API poller healthy | bridge `zuppler_api.mode = live`, lag < 5 min now, no `zuppler_poll_stale` in 24 h |
| Our drivers can run it | ≥ 1 driver on shift today seen in the PFD Driver app in the last 24 h; dispatch can mark statuses for a driver whose phone died (existing action) |
| Overflow works | at least one configured courier (`configuredCouriers()`), Shipday On-Demand included; show which |
| Customer is told | tracking texts reach customers for `crm` restaurants (ZX2 rule) and `ORDERING_TEXT_NUMBER` is set |
| Status back to Zuppler | ZX1 mode is `pilot` or `live` and the last write succeeded → green; mode `off` → **waiting on Nick** (pilot write) |
| Safety net on | ZX3 alarms enabled |
| Rollback ready | the switch is back to `shipday` and nothing is stuck |
| Zuppler workflow changed | **waiting on Zuppler** (ask #6) until the first order of that restaurant arrives with no Shipday order behind it |
| Global mode | shows `own_dispatch_mode` and the pilot drivers (informational) |

Each check is a pure function in `zuppler-cutover-shared.ts` with tests. A failed read shows "Data missing", never green.

### ZX5 — Runbook (docs PR, last)
Add `docs/runbooks/zuppler-shipday-cutover.md` (prs-crm), linked from `docs/claude/dispatch-ops.md`:
- Pre-flight: readiness page green for 3 days, except the waiting rows.
- The exact ask to Zuppler for the pilot restaurant (copied from `claude/research/zuppler-asks.md` #6 and #8) and the agreed minute.
- The switch minute:
  1. Zuppler confirms the change.
  2. The admin flips Willie Mae's to `crm`.
  3. Dispatch watches the first 5 orders.
- Night-one checklist for dispatch.
- Rollback:
  1. Flip back to `shipday`.
  2. Ask Zuppler to restore the workflow.
  3. Open deliveries stay on the board.
- When to move the next restaurant.
- When Shipday's subscription can shrink. That decision is Nick's; don't decide it.

## 3. Acceptance (whole workstream)
- With ZX1 `off` and Willie Mae's still `shipday`, nothing changes for anyone.
- Flipping Willie Mae's to `crm` on a test order (dev / pilot driver):
  - the order is on the board within 2 min of payment and the assigned driver gets the push
  - the customer gets the tracking text
  - picked up and delivered move the delivery
  - the bridge records the would-send Zuppler statuses
  - a Shipday order for the same Zuppler order opens the double-dispatch ticket
  - no "never matched to Shipday" close
- `/admin/zuppler-cutover` shows every Willie Mae's row green, except "Status back to Zuppler" (waiting on Nick) and "Zuppler workflow changed" (waiting on Zuppler).

## 4. Nick STOP list (do the rest, list these in the PR bodies)
| Step | Why |
|---|---|
| Go-ahead for the first live status write on a Willie Mae's test order (ZX1 `pilot`) | first write to Zuppler, can't be undone |
| Send the Zuppler email (asks #6–#8) once trouble tickets are done | Nick holds all Zuppler asks |
| The switch minute itself | live operations |

## 5. Delivery
PR-only, auto-merge on green CI. Bridge ZX1 first; then prs-crm ZX2 → ZX3 → ZX4 → ZX5. Never push main, never `vercel --prod`, never print `.env*` values or tokens. Migrations sequential. No card data, no customer PII in tickets or docs.

Run mode: unattended. Use the defaults above, list anything needing Nick under "waiting on Nick" in the PR body, and keep going.
