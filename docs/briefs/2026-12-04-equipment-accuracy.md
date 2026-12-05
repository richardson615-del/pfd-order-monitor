# Claude Code instruction package — Workstream EF: the Equipment page reports facts

> Renamed from "EA" on 2026-12-04 14:30 CT: QUEUE row 549 on main took "EA" (Pete map ETA, #2283). The bridge PR #217 shipped under the old name ("EA1: the bridge counts PFD Partner phones…") and is EF1 here.

Author: Nick (via Claude) · Date: 2026-12-04 (rev 3, re-checked 14:30 CT: prs-crm `main` @ `80bbb17`+, ET2 merged #2273 18:27Z) · Repos: **pfd-order-monitor (EF1, merged #217)**, then prs-crm (EF1b first, then EF0, EF2–EF5) · Cross-repo: yes

## Status after EF1 (checked 2026-12-04 ~12:00 CT; FACT)
- EF1 merged as pfd-order-monitor #217 (`7f605ab`). It is deployed to production (Vercel `dpl_8CaiNc1E…`, READY). `/api/health` shows `schema: true`, which means migration 078 (`accepted_via`) is recorded in `schema_migrations`. Bridge runtime errors since the deploy: none new.
- The live issues feed went from **10 critical / 24 warning** to **8 critical / 15 warning**. The F2 warnings are gone.
- **Regression in the CRM caused by EF1:** the roster now sends `"partner_app"` in `destinations`. The CRM's `destinationChips` (`src/lib/order-destinations.ts:121-134`) treats any value that isn't printer/app as email. So every restaurant with a PFD Partner phone now shows a fake **Email** chip, or a red "Email — no address" chip. Live examples: Bryants "Printer | Tablet | Email", China One "Tablet | Email", El Molcajete "Email | Email". **EF1b fixes this first.**
- 14:30 CT re-check: EF1b and EF1c are still not built, and this brief is not yet on prs-crm `main` (no QUEUE row). The fake Email chip is still live (Bryants, China One, El Molcajete). ET2 is merged; `/equipment` now opens with "Equipment tickets (3)" (#3351 Dixie Maid, #3350 Pappy's, #3280 Jose's Springfield).
- **Stale criticals (FACT, 14:30 CT):** "Order not opened" Willie Mae's #e4530dee (since 16:38Z, about 4 h) and The Moringa Tree #5627af0f (since 17:26Z, about 3 h). "6 order(s) never alerted, oldest Ichiban #eed24cc2" since 16:12Z. Needs action shows hours-old rows as if they were live. EF1c covers `app_alert_failed`. EF2 must also drop `order_unaccepted` once the CRM delivery for that order is picked up or delivered, or past `STILL_ACTIONABLE_MS`. Probe why OA's suppression didn't clear these two, and write the answer in the EF2 PR.
- U1 answered: `canonical.ts:779-788 combinePushResults` already counts phones as reached, so `app_alert_failed` only ever fired when neither a tablet nor a phone heard the order. U2 answered: migration 078 adds `orders.accepted_via` (tablet | partner_app | box | printer | crm), and the CRM orders feed carries it.

Repo rules (`CLAUDE.md`, `docs/claude/agent-rules.md`, `pfd-order-monitor/docs/crm-bridge-contract.md`) win over this brief. On a conflict, stop and say so.

## 0. What Nick said (2026-12-04 10:58 CT)

> We need to clean up the equipment area and use logic and facts to make what is being reported accurate

EQ (layout: report, tiles, tabs) and ET1 (blue Equipment button) are built. This brief fixes **what the numbers and labels say**. Rule for every package: a status shown on `/equipment` has to come from a fact we hold: a printer poll, a tablet heartbeat, a signed-in PFD Partner phone, an order someone opened, or a delivered order. When we have no fact, the page says "unknown". It does not say "problem".

## 1. Ground truth

**FACT: live page, crm.pfdworks.com/equipment, 2026-12-04 ~11:00 CT** (read in Chrome; feeds `/api/printers/restaurants` and `/api/printers/issues`):

Header and tiles: 70 restaurants · 13 on the app on their own device · 3 alerts off · 4 in stock · 11 need action now · 24 to finish · 15 nowhere to receive · 24/26 printers online · 17/41 tablets live · 5 duplicates. Issues feed: 10 critical, 24 warning, 14 suppressed by OA.

**Problems found, each checked against the raw feeds:**

| # | What the page says | What the facts say | Cause (FACT unless marked) |
|---|---|---|---|
| F1 | "70 restaurants" | /partners says **87 current partners**. The 70 are 66 partners + DG + Los Jalapenos (not partners) + Demo Kitchen + Demo Kitchen (App Review) (test). **21 partners are missing from Equipment**: Deja Moo, Flowers615, Giggles and grow play cafe, GYRO GREEK, Head's BBQ, Heads Farm, Helen Donut (Greenbrier), Helen Donut (Springfield), Lively Nutrition, Long Hollow Pizza & Pub, Miso Bowl, MoliPazzo, Pepes Mexican Express, Public House, Pueblo Viejo, Que'd Up 615, sidelines grill, Thai Cafe, The Dueling Pistols Saloon & Restaurant, Uncle John's American Diner, WHITE BISON COFFEE | The population is "active bridge restaurants minus `is_chain`" (`equipment/page.tsx:65`), not CRM Active Restaurant Partners. A partner with no bridge record (e.g. Uncle John's, which stays on a Zuppler-fed Eatabit by Nick's 10-23 rule) is invisible. |
| F2 | 9 "No tablet notifications" warnings and 1 critical "Nobody watching the tablet" (Swezey's) | These restaurants have **PFD Partner phones signed in with alerts on**, and every new order rings those phones: Bryants 1, Neal's Pour House 1, Los Altos 1, Pleasant View Liquor 1, Swezey's 1, The Moringa Tree 1, TN Vape 1, ZK Ranches 1, White House Pizza Pub 2 | Bridge `lib/health.ts:1001-1011` builds `restaurantsWithoutAppDevice` from `push_subscriptions` only and never reads `app_push_tokens`. But `lib/partner-push.ts` (header) and `canonical deliverToApp` ring those phones on every new order. Contract line 207: `partner_app.phones` = "phones signed in with alerts on ... which every new order rings". |
| F3 | 13 "On app" rows show a red second line, e.g. "screen: Not set up, never checked in" | All 13 have ≥1 PFD Partner phone: China One 5, Ichiban 2, Larry's 2, Dos Bros, El Alteno, El Paso, El Vaquero, Granny's, Greenbrier Discount, Historic Perk, J and L, Jose's Greenbrier, Makoto 1 each. The phone is how they get orders, and the page never names it. | `tabletStatusLabel` (`order-destinations.ts:198-275`) reads only the bridge `tablet` heartbeat plus delivered-order proof (OA). `RestaurantBranding.partner_app` is typed (`printer-bridge.ts:1071`). Equipment never reads it; only `cutover-readiness.ts` does. |
| F4 | "On app" means "≥2 delivered orders in 7 days" | A delivered order shows the kitchen made the food. It does not show the app is how the kitchen heard about it: an Eatabit, an email or a phone call would also produce a delivery. | `app-proof.ts:26-45`. The stronger fact exists: the bridge stamps `accepted_at` when an order is opened or accepted on the tablet, in PFD Partner (`PATCH /api/orders/:id {accepted:true}`) or on an order box (GOT IT). Contract lines 2128-2129, 2305. |
| F5 | 3 restaurants show a "Tablet" receive method that cannot alert anyone | Donut Palace, Jose's Springfield, Pappy's Country Kitchen: `destinations=["app"]`, no tablet has ever checked in, 0 push subscriptions, 0 partner phones, no printer. Orders that reach them through us alert **nobody**, but they are not counted in "15 nowhere to receive". | `consoleCounts.nowhere` counts `destinations.length === 0` (`devices-console.ts:169`). The bridge lists `app` as soon as `app_expected` is on, whether or not anything can ring. |
| F6 | 5 printer restaurants carry tablet warnings | Douglas & Company, Japan House, Ms Emmetts, Firecracker's Pizza Joelton and Gyros King 4 Pleasant View have a printer, `app_expected=true`, no tablet ever, 0 phones. The tablet flag is noise. They also make up part of the 41 in "17/41 tablets live". | Config left on. Nick's rule (2026-10-23): a printer/Eatabit restaurant without a tablet does not get one. |
| F7 | "15 nowhere to receive" | Of the 15: DG and Los Jalapenos are not partners. Krystal Springfield and Springfield Discount Liquor each have 1 partner phone ringing. Dos Bros White House is on a Zuppler-fed Eatabit (Nick 10-23), which the bridge cannot see. The other 10 (11th & Main, Chefs Market, Chris' Pizza Village, Green Chili, Guadalajara PV, Gyro King White House, Japan House Springfield, Lagniappe, Taqueria El Lobo Solitario, Taqueria La Casa De Miguel #2) are UNKNOWN: if they have delivered orders, they get them some way we don't track. | Same count as F5. It ignores partner phones and Zuppler-side Eatabit/email. |
| F8 | Critical: "Burger King Springfield · never alerted (7 orders)" | Burger King Springfield is a chain (non-partner, Jacob/chain-bot pilot). The detail names one order, P-A7F6F2, queued 23 h ago. The title says 7. | Bridge has `app_expected=true, destinations=["app"]` on a chain. Issues are never filtered by `nonPartnerAccountIds()`: only the Restaurants table is (`page.tsx:59-66`). The title counts every undelivered app alert from the **last 24 h** (`health.ts:942`, `appSince`); the detail names only the oldest. So an order that was finished hours ago stays critical for a day. At 12:00 CT the same alert named Larry's #05b0854d (23 h old, "all 2 push attempt(s) failed"). |
| F9 | Warning "No tablet notifications: Teriyaki Madness" | Teriyaki Madness is hidden from the Restaurants table as a non-partner, yet its warning is counted. Nick 10-23: it keeps its Eatabit, no tablet. | Same as F8: there is no non-partner filter on issues. |
| F10 | Willie Mae's shows 4 critical rows | Willie Mae's has a live silence, "Unopened orders, until turned off". Its reason text is **"blehblehbleh"** (test data on a real partner). The unopened-order row still shows. | Silences only gate tickets (`alert-silences-shared.ts`). `device-report-shared.ts` and `DevicesConsole.tsx` never read them. `scopeForKey` has no `printer_paper`, `app_alert_failed` or `volume_collapse`. |
| F11 | "17/41 tablets live" | The 41 = every listed restaurant with `app_expected`, including the 2 demo kitchens, the 5 in F6 and the 3 in F5. The 17 = 4 Live (CnD, Depot, Greek Style Gyro, Torino's) + 13 On app (F3). | `consoleCounts` (`devices-console.ts:155-165`). |

**FACT (repo, verified on prs-crm `main` @ `00625a0`, 2026-12-04 17:24Z):** population `src/app/(app)/equipment/page.tsx:59-66`; counts `src/lib/devices-console.ts:149-171`; labels `src/lib/order-destinations.ts:198-275`; OA `src/lib/app-proof*.ts`; report grouping `src/lib/device-report-shared.ts`; non-partners `src/lib/non-partners.ts` (`accounts.is_chain`); partner stage `PARTNER_STAGE_NAME`.

**UNKNOWN (probe first; report in the PR body):**
- U1 and U2: answered, see "Status after EF1".
- U3: delivered orders per partner in the last 7 days. The CRM's production database (`geryrtvatuwawlellhwq`, per CLAUDE.md rule 4) was not reachable from chat. The Supabase project chat can reach is DEV (`tlirownztfjfypmzzmhw`, 18 accounts), so it was not used. EF0 gets this.

## 2. Packages

### EF1b — the CRM reads `partner_app` (prs-crm, FIRST, small; fixes the live fake "Email" chip)
1. `OrderDestination` (`src/lib/order-destinations.ts:24`) gains `"partner_app"`. `destinationChips`: `partner_app` → chip **"PFD Partner (N)"** (N = `partner_app.phones`), tone ok. Any other value the CRM doesn't know → chip "Unknown: <value>", tone unknown. Never fall through to Email again.
2. Make every reader explicit about the new value: `go-live-readiness.ts:89` ("Orders go to: printer + PFD Partner", not raw `partner_app`), `devices-console.ts` (`nowhere` already counts it as a destination, which is correct), `DeviceRestaurantsTable.tsx:550`. The order-level `destinations` in the orders feed are unchanged by EF1 (`crm-orders.ts:381` still uses plain `orderDestinations`), so `orders-shared.ts` needs no change. Confirm that in the PR.
3. Tests: a chip for each value, including an unknown string; go-live text.
Acceptance (prod): Bryants reads "Printer | Tablet | PFD Partner (1)"; El Molcajete reads "Email | PFD Partner (1)"; no restaurant shows two Email chips.

### EF1c — the bridge stops counting finished orders as "never alerted" (pfd-order-monitor, small, after EF1b)
`app_alert_failed` reads undelivered app jobs from the last 24 h (`health.ts:942`). Only count jobs whose order is still live: not completed, not cancelled, and inside the tablet's own `STILL_ACTIONABLE_MS` window. That is the same rule `order_unaccepted` already uses. Tests: a completed order's unsent job no longer raises it; a live one still does. Contract Monitoring note plus a version bump.

### EF0 — truth table (prs-crm, no PR; output goes in the EF2 PR body and `docs/audits/2026-12-04-equipment-truth.md`)
One read-only script (`scripts/audit-equipment-truth.ts`), run against **production** (`geryrtvatuwawlellhwq`; first confirm `accounts` count > 1,000 per rule 4) the way other audits run. Never print `.env*`. Use `accepted_via` from the bridge orders feed (078) for "opened in the app". One row per **CRM Active Restaurant Partner**, plus every active bridge restaurant that is not one:
CRM name · partner? · `is_chain` · bridge id (or none) · bridge `destinations` · active printers (online/total) · tablet last seen · push subs · partner phones · email ready · bridge orders 7 d · of those, opened/accepted 7 d by `accepted_via` (only orders since 078 carry it; older rows read "not recorded") · CRM deliveries delivered 7 d · onboarding intake (printer/app/email) · **verdict** (EF3 rule).
Acceptance: the F1–F11 numbers in section 1 are reproduced or corrected, and every difference is explained in the PR body.

### EF1 — bridge counts PFD Partner phones (pfd-order-monitor) — DONE, #217
1. `restaurant_no_app_device`: a restaurant with ≥1 row in `app_push_tokens` has an alert device. Change the detail text to name both: "no tablet has notifications on and no PFD Partner phone is signed in."
2. `tablet_not_watching`: if U1 shows it ignores the phone, treat an order accepted via PFD Partner (or GOT IT on a box) inside the window as watching. Otherwise, while a phone is signed in, drop to a warning: "Tablet closed - PFD Partner phone still ringing (N)".
3. `app_alert_failed`: a pushed phone counts as reached (per U1). Title "N order(s) never alerted - oldest #X at Y" so the title and detail agree.
4. `destinations`: add `"partner_app"` when `partner_app.phones > 0`. Additive, so older CRM readers ignore it. Contract: update the roster table (line ~207), the destinations table (~300) and the Monitoring section, and bump the contract version.
5. If U2 is no: add `accepted_via` (`tablet` | `partner_app` | `box` | `crm`) to the orders row and the CRM orders feed. Migration sequential.
6. Tests: health-check units for phone present/absent; roster `destinations` with a phone; contract shape test.
Acceptance (prod, same snapshot): the 9 F2 warnings and Swezey's critical are gone, or are warnings that name the phone. Burger King's alert is unchanged (it has no phone).

### EF2 — one honest population (prs-crm)
1. The Restaurants list = **CRM Active Restaurant Partners** (same predicate as /partners, one shared function, no fifth definition), each joined to its bridge record by `crm_restaurant_id`.
   - A partner with no bridge record shows **"Not on our order system"** plus its onboarding intake ("Zuppler → Eatabit", "Email", undecided). No device actions. It doesn't count as a problem.
   - Bridge restaurants that are not partners (DG, Los Jalapenos today) and Test Restaurant stage (both Demo Kitchens) move to one collapsed **"Not partners / test (N)"** line under the tabs. They are out of every tile and count.
2. **Issues follow the same population**: an issue whose `crm_restaurant_id` is a non-partner, test or chain account (or whose bridge restaurant has no partner link) leaves Needs action, the Device report and every count. One quiet line, "N alerts left out: not partners / test", lists them on click. This uses the same filter function as /api/printers/issues, the Daily brief and `syncDeviceIssues`, so the badge, ticket and page all agree.
3. Header: "87 partners · 66 on our order system · 21 receive orders outside it" (live numbers).
4. A fleet-wide issue (no restaurant: Zuppler API poller stalled, webhooks, crons) reads **"System"** in Needs action, not "Data missing". At 12:00 CT one row read "Data missing · Zuppler API poller stalled". The poller had stopped for ~13 min (bridge `zuppler_api.last_success_at` jumped 17:40:24 → 17:53:26 UTC) and then recovered.
Tests: population = partner predicate; a chain issue leaves the counts; Demo Kitchen is not counted; a partner with no bridge record is listed.
Acceptance: the restaurant count equals /partners' count; Burger King Springfield and Teriyaki Madness appear in no tile.

### EF3 — one receive verdict per restaurant, built only from facts (prs-crm)
1. A pure `receiveVerdict(row)` in `src/lib/receive-verdict-shared.ts` is the only thing the Restaurants table, the tiles, the partner page Equipment section and the report read. Channels, each from its own fact:
   - **Printer**: active printer online (poll) / offline
   - **Tablet**: heartbeat Live / Quiet / Alerts off / never
   - **PFD Partner**: `partner_app.phones` (N phones ringing)
   - **Email**: `email_delivery_ready`
   - **Order box**: active box online
   - **Outside our system**: a partner with no bridge record, or a bridge record with no channel but delivered orders in 7 d
2. Verdicts, first match wins:
   - **Receiving** (at least one working channel; name every channel)
   - **At risk** (channels exist but none working right now, e.g. printer offline with no other channel)
   - **Receives outside our system** (no channel of ours, delivered orders in 7 d)
   - **Nowhere to receive** (no working channel and no delivered orders in 7 d)
   - **No recent orders** (nothing to judge).
   A `destinations` entry with nothing behind it (F5: "app" with no tablet ever and no phone) is **not** a channel.
3. Replace OA's "On app" with facts:
   - The label names the channel: "PFD Partner (2 phones)", "Tablet - Live".
   - The proof line uses orders **opened/accepted in the app** over 7 days (EF1/U2), e.g. "9 of 11 orders opened in the app this week". If that isn't available, it falls back to delivered orders, worded exactly as "11 delivered orders in 7 days (how the kitchen heard is not recorded)".
   - The red "screen: Not set up" line shows only for a restaurant whose tablet **is** its channel (fleet unit, or no phone).
4. Tiles, recomputed from the verdict:
   - **Receiving N / partners**
   - **At risk N** (red)
   - **Nowhere to receive N** (red)
   - **Outside our system N** (neutral)
   - **Printers online x/y** (unchanged)
   - **Tablets live x/y**: y = restaurants whose channel includes a tablet (fleet unit assigned, or heartbeat ever seen), not every `app_expected` flag.
   The "on the app on their own device" and "alerts off" header texts are dropped; their facts live in the verdict.
5. Hover detail on every verdict lists the facts and their timestamps ("Printer polled 2 min ago · 0 phones · tablet never seen").
Tests: every row in the EF0 table gets the verdict the table says. F5's three restaurants read "Nowhere to receive" (or "Receives outside our system" if they had deliveries). F3's 13 read "Receiving - PFD Partner".
Acceptance: each tile number can be reproduced by counting EF0 rows; no row shows a green label next to a red reason.

### EF4 — config that contradicts the rules (prs-crm)
1. A **"Fix list"** inside the Device report (admins), computed from EF0 facts. One row per contradiction, with the existing bridge write as the button:
   - `app_expected` on + printer + no tablet ever + 0 phones (F6: 5 today) → **Turn tablet off** (`app_expected:false` via the existing restaurant write).
   - chain / non-partner with a destination or `app_expected` (Burger King Springfield, Teriyaki Madness) → **Turn tablet off**.
   - "app" destination with nothing that can ring and no printer (F5: 3 today) → **Needs a device** (link to Manage; no auto change).
   - partner phones on a restaurant with no destination (Krystal Springfield, Springfield Discount Liquor) → shown as Receiving after EF1; nothing to fix.
   - a silence whose reason is under 10 real characters or is test text (Willie Mae's "blehblehbleh") → **Edit / end silence**.
2. Every button: inline confirm, audit row, same `canManagePrinters` gate on page and API. Nothing changes without a click.
Tests: each rule from fixtures; the button calls the provider stub with exactly `app_expected:false`.

### EF5 — silences count on the page (prs-crm)
1. The Device report and Needs action read `listActiveSilences()`. A silenced restaurant's rows in that scope move to one line, "Silenced (N)", showing reason, who set it and until when. They are out of the counts and still visible.
2. `scopeForKey`: `printer_paper` → printer; `app_alert_failed` → orders; `volume_collapse` → covered by "all" only. Update the FT7 tests.
Acceptance: with today's data, Willie Mae's unopened-order row shows under Silenced, not Needs action.

## 3. Rules
- PR-only from a branch. `git fetch origin && git rebase origin/main` before each push. Green CI. `gh pr merge --auto --squash` (auto-merge on everything, Nick 2026-11-18). EF1 is merged; EF1b goes before EF0 and EF2.
- Never push `main`. Never `vercel --prod*`. Never print `.env*`. Migrations numbered sequentially via lane-core. `migrations/seeds` is prod data, so nothing goes there.
- No new role. Page and API share one predicate. No bridge shape guessed: read the contract, probe live.
- Each PR body has a plain-words "Staff note:" line, plus the before/after tile numbers.
- After each merge, look at `/equipment` once (don't click device actions), then close the CRM tab. Never answer an incoming call.
- Supersedes: OA's "On app" label (2026-11-23) for the **wording and proof source** only. Nick's rule still stands: if orders are being received and delivered, the restaurant is not an equipment error. EF3 makes the label name the real channel.

## 4. Open questions for Nick (defaults in bold; proceed on the default)

| # | Question | Default |
|---|---|---|
| 1 | Should the Equipment list be CRM Active Partners (87), not bridge restaurants (70)? | **Yes.** |
| 2 | Should a PFD Partner phone count as a working channel? | **Yes.** Every new order rings it. |
| 3 | Should EF4's "Turn tablet off" buttons be one-click with confirm, or happen automatically? | **One click with confirm.** Nothing changes by itself. |
| 4 | Should the Demo Kitchens be counted? | **No.** Listed under "Not partners / test". |
| 5 | End Willie Mae's "blehblehbleh" silence? | **Left for Nick.** EF4 lists it. |

## 5. QUEUE rows
- pfd-order-monitor: EF1 is done (bridge QUEUE row 38, PR #217). Add one row for EF1c with that repo's next number.
- prs-crm: get the number from `lane next-row` (main uses up to 549 as of 14:30 CT: 547/548 = TL, 549 = EA map ETA). Commit this brief in the same PR as the row.

`| <next> | **EF — Equipment reports facts** (Nick 2026-12-04 "use logic and facts"): EF1b CRM reads partner_app (live fake Email chip, FIRST) → EF0 truth table on prod → EF2 population = 87 Active Partners, non-partner/test issues out, "System" for fleet-wide → EF3 one receiveVerdict from facts (printer poll, heartbeat, PFD Partner phones, accepted_via, deliveries) → EF4 fix list → EF5 silences on the page. Bridge EF1 done (#217). | `docs/briefs/2026-12-04-equipment-accuracy.md` | prs-crm | ready |`
`| <next> | **EF1c — app_alert_failed counts live orders only** (24 h window kept finished orders critical) | `docs/briefs/2026-12-04-equipment-accuracy.md` | pfd-order-monitor | ready |`

## 6. Check of the live page, 2026-12-05 10:35 CT (rev 4) and EF6

**FACT: done and holding.**
- EF2 (#2289): the header reads "87 partners · 66 on our order system · 21 receive orders outside it". "Not on our order system (21)" lists Deja Moo through WHITE BISON COFFEE. "2 alerts left out: not partners / test".
- EF3 (#2290): the tiles reconcile: 49 receiving + 4 at risk + 5 nowhere + 29 outside = 87. Tablets live reads 5/21, not 19/41.
- EF4 (#2291): the Fix list has 11 rows, exactly the brief's set: Burger King Springfield and Teriyaki Madness; Donut Palace, Jose's Springfield, Pappy's; the Willie Mae's "blehblehbleh" silence; Douglas, Firecracker Joelton, Gyros King PV, Japan House, Ms Emmetts. **None has been clicked yet.**
- EF5 (#2293): silences are applied, and Willie Mae's row shows its silence.

**FACT: still open.**
- EF0: not produced. Claude Code has no production DB connection. The PR bodies say "Data missing".
- EF1c (pfd-order-monitor): not built. Live effect: a critical "Douglas & Company · never alerted (7 orders) · 22h". Douglas receives on its printer, and its tablet flag is on with no device (F6).
- The `accepted_via` proof line was deferred in EF3. The page uses the fallback wording.

**EF6 — verdict polish (prs-crm, small, after EF1c)**
1. The tablet column follows the verdict. When the tablet is not the restaurant's channel (a printer or a PFD Partner phone is), the tablet cell shows neutral "Not used". It does not show red "Not set up — assign a unit" or "screen: Not set up". Live rows that break this today: Bryants, Los Altos, Neal's, Pleasant View Liquor (phones), plus Douglas, Firecracker Joelton, Japan House, Ms Emmetts (until their Fix-list click).
2. A printer counts as a working channel only when it is online **and** has no live `printer_paper` / not-answering issue. Live: Willie Mae's reads "Receiving - Printer" while "Printer not answering: Willie Mae's order box" is critical. With its tablet Quiet, it should read "At risk".
3. A tablet whose last heartbeat is more than 7 days old is not a channel. Live: Dos Bros White House reads "At risk - Tablet - Alerts off" with its last heartbeat ~38 days ago, and it is on a Zuppler-fed Eatabit (Nick 2026-10-23). All Seasons reads "At risk - Tablet - Quiet" with its last heartbeat ~42 days ago. With no other channel, they read "Receives outside our system" or "Nowhere to receive" by the delivery rule.
4. Tests for each case. Acceptance: no row shows a green verdict next to a red device cell.

QUEUE: same row (550). Add EF6 to its package list.
