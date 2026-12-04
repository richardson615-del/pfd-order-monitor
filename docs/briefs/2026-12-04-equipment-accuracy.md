# Claude Code instruction package — Workstream EA: the Equipment page reports facts

Author: Nick (via Claude) · Date: 2026-12-04 · Repos: **pfd-order-monitor (EA1) first**, then prs-crm (EA2–EA5) · Cross-repo: yes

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
| F3 | 13 "On app" rows show a red second line, e.g. "screen: Not set up, never checked in" | All 13 have ≥1 PFD Partner phone: China One 5, Ichiban 2, Larry's 2, Dos Bros, El Alteno, El Paso, El Vaquero, Granny's, Greenbrier Discount, Historic Perk, J and L, Jose's Greenbrier, Makoto 1 each. The phone is how they get orders, and the page never names it. | `tabletStatusLabel` (`order-destinations.ts:198-275`) reads only the bridge `tablet` heartbeat plus delivered-order proof (OA). `RestaurantBranding.partner_app` is typed (`printer-bridge.ts:1071`) and used nowhere. |
| F4 | "On app" means "≥2 delivered orders in 7 days" | A delivered order shows the kitchen made the food. It does not show the app is how the kitchen heard about it: an Eatabit, an email or a phone call would also produce a delivery. | `app-proof.ts:26-45`. The stronger fact exists: the bridge stamps `accepted_at` when an order is opened or accepted on the tablet, in PFD Partner (`PATCH /api/orders/:id {accepted:true}`) or on an order box (GOT IT). Contract lines 2128-2129, 2305. |
| F5 | 3 restaurants show a "Tablet" receive method that cannot alert anyone | Donut Palace, Jose's Springfield, Pappy's Country Kitchen: `destinations=["app"]`, no tablet has ever checked in, 0 push subscriptions, 0 partner phones, no printer. Orders that reach them through us alert **nobody**, but they are not counted in "15 nowhere to receive". | `consoleCounts.nowhere` counts `destinations.length === 0` (`devices-console.ts:169`). The bridge lists `app` as soon as `app_expected` is on, whether or not anything can ring. |
| F6 | 5 printer restaurants carry tablet warnings | Douglas & Company, Japan House, Ms Emmetts, Firecracker's Pizza Joelton and Gyros King 4 Pleasant View have a printer, `app_expected=true`, no tablet ever, 0 phones. The tablet flag is noise. They also make up part of the 41 in "17/41 tablets live". | Config left on. Nick's rule (2026-10-23): a printer/Eatabit restaurant without a tablet does not get one. |
| F7 | "15 nowhere to receive" | Of the 15: DG and Los Jalapenos are not partners. Krystal Springfield and Springfield Discount Liquor each have 1 partner phone ringing. Dos Bros White House is on a Zuppler-fed Eatabit (Nick 10-23), which the bridge cannot see. The other 10 (11th & Main, Chefs Market, Chris' Pizza Village, Green Chili, Guadalajara PV, Gyro King White House, Japan House Springfield, Lagniappe, Taqueria El Lobo Solitario, Taqueria La Casa De Miguel #2) are UNKNOWN: if they have delivered orders, they get them some way we don't track. | Same count as F5. It ignores partner phones and Zuppler-side Eatabit/email. |
| F8 | Critical: "Burger King Springfield · never alerted (7 orders)" | Burger King Springfield is a chain (non-partner, Jacob/chain-bot pilot). The detail names one order, P-A7F6F2, queued 23 h ago. The title says 7. | Bridge has `app_expected=true, destinations=["app"]` on a chain. Issues are never filtered by `nonPartnerAccountIds()`: only the Restaurants table is (`page.tsx:59-66`). Title count and detail disagree (`health.ts:410-418`). |
| F9 | Warning "No tablet notifications: Teriyaki Madness" | Teriyaki Madness is hidden from the Restaurants table as a non-partner, yet its warning is counted. Nick 10-23: it keeps its Eatabit, no tablet. | Same as F8: there is no non-partner filter on issues. |
| F10 | Willie Mae's shows 4 critical rows | Willie Mae's has a live silence, "Unopened orders, until turned off". Its reason text is **"blehblehbleh"** (test data on a real partner). The unopened-order row still shows. | Silences only gate tickets (`alert-silences-shared.ts`). `device-report-shared.ts` and `DevicesConsole.tsx` never read them. `scopeForKey` has no `printer_paper`, `app_alert_failed` or `volume_collapse`. |
| F11 | "17/41 tablets live" | The 41 = every listed restaurant with `app_expected`, including the 2 demo kitchens, the 5 in F6 and the 3 in F5. The 17 = 4 Live (CnD, Depot, Greek Style Gyro, Torino's) + 13 On app (F3). | `consoleCounts` (`devices-console.ts:155-165`). |

**FACT (repo, local clone at `C:\Users\Nick\dev\prs-crm`, re-verify on `origin/main`):** population `src/app/(app)/equipment/page.tsx:59-66`; counts `src/lib/devices-console.ts:149-171`; labels `src/lib/order-destinations.ts:198-275`; OA `src/lib/app-proof*.ts`; report grouping `src/lib/device-report-shared.ts`; non-partners `src/lib/non-partners.ts` (`accounts.is_chain`); partner stage `PARTNER_STAGE_NAME`.

**UNKNOWN (probe first; report in the PR body):**
- U1: whether `tabletsNotWatching` (`health.ts:1021-1092`) and `app_alert_failed` count a PFD Partner phone as "reached" / "watching". Read `canonical.ts deliverToApp` and the `print_jobs` app row's `devices_reached`.
- U2: whether the bridge orders feed says **who** stamped `accepted_at` (tablet / partner_app / box / crm). If it doesn't, EA1 adds `accepted_via`.
- U3: delivered orders per partner in the last 7 days. The CRM prod DB wasn't reachable from chat; EA0 gets this.

## 2. Packages

### EA0 — truth table (prs-crm, no PR; output goes in the EA2 PR body and `docs/audits/2026-12-04-equipment-truth.md`)
One read-only script (`scripts/audit-equipment-truth.ts`, run with prod read creds the way other audits run; never print `.env*`). One row per **CRM Active Restaurant Partner**, plus every active bridge restaurant that is not one:
CRM name · partner? · `is_chain` · bridge id (or none) · bridge `destinations` · active printers (online/total) · tablet last seen · push subs · partner phones · email ready · bridge orders 7 d · of those, opened/accepted 7 d (and via what, if U2 allows) · CRM deliveries delivered 7 d · onboarding intake (printer/app/email) · **verdict** (EA3 rule).
Acceptance: the F1–F11 numbers in section 1 are reproduced or corrected, and every difference is explained in the PR body.

### EA1 — bridge counts PFD Partner phones (pfd-order-monitor, merge FIRST)
1. `restaurant_no_app_device`: a restaurant with ≥1 row in `app_push_tokens` has an alert device. Change the detail text to name both: "no tablet has notifications on and no PFD Partner phone is signed in."
2. `tablet_not_watching`: if U1 shows it ignores the phone, treat an order accepted via PFD Partner (or GOT IT on a box) inside the window as watching. Otherwise, while a phone is signed in, drop to a warning: "Tablet closed - PFD Partner phone still ringing (N)".
3. `app_alert_failed`: a pushed phone counts as reached (per U1). Title "N order(s) never alerted - oldest #X at Y" so the title and detail agree.
4. `destinations`: add `"partner_app"` when `partner_app.phones > 0`. Additive, so older CRM readers ignore it. Contract: update the roster table (line ~207), the destinations table (~300) and the Monitoring section, and bump the contract version.
5. If U2 is no: add `accepted_via` (`tablet` | `partner_app` | `box` | `crm`) to the orders row and the CRM orders feed. Migration sequential.
6. Tests: health-check units for phone present/absent; roster `destinations` with a phone; contract shape test.
Acceptance (prod, same snapshot): the 9 F2 warnings and Swezey's critical are gone, or are warnings that name the phone. Burger King's alert is unchanged (it has no phone).

### EA2 — one honest population (prs-crm)
1. The Restaurants list = **CRM Active Restaurant Partners** (same predicate as /partners, one shared function, no fifth definition), each joined to its bridge record by `crm_restaurant_id`.
   - A partner with no bridge record shows **"Not on our order system"** plus its onboarding intake ("Zuppler → Eatabit", "Email", undecided). No device actions. It doesn't count as a problem.
   - Bridge restaurants that are not partners (DG, Los Jalapenos today) and Test Restaurant stage (both Demo Kitchens) move to one collapsed **"Not partners / test (N)"** line under the tabs. They are out of every tile and count.
2. **Issues follow the same population**: an issue whose `crm_restaurant_id` is a non-partner, test or chain account (or whose bridge restaurant has no partner link) leaves Needs action, the Device report and every count. One quiet line, "N alerts left out: not partners / test", lists them on click. This uses the same filter function as /api/printers/issues, the Daily brief and `syncDeviceIssues`, so the badge, ticket and page all agree.
3. Header: "87 partners · 66 on our order system · 21 receive orders outside it" (live numbers).
Tests: population = partner predicate; a chain issue leaves the counts; Demo Kitchen is not counted; a partner with no bridge record is listed.
Acceptance: the restaurant count equals /partners' count; Burger King Springfield and Teriyaki Madness appear in no tile.

### EA3 — one receive verdict per restaurant, built only from facts (prs-crm)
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
   - The proof line uses orders **opened/accepted in the app** over 7 days (EA1/U2), e.g. "9 of 11 orders opened in the app this week". If that isn't available, it falls back to delivered orders, worded exactly as "11 delivered orders in 7 days (how the kitchen heard is not recorded)".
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
Tests: every row in the EA0 table gets the verdict the table says. F5's three restaurants read "Nowhere to receive" (or "Receives outside our system" if they had deliveries). F3's 13 read "Receiving - PFD Partner".
Acceptance: each tile number can be reproduced by counting EA0 rows; no row shows a green label next to a red reason.

### EA4 — config that contradicts the rules (prs-crm)
1. A **"Fix list"** inside the Device report (admins), computed from EA0 facts. One row per contradiction, with the existing bridge write as the button:
   - `app_expected` on + printer + no tablet ever + 0 phones (F6: 5 today) → **Turn tablet off** (`app_expected:false` via the existing restaurant write).
   - chain / non-partner with a destination or `app_expected` (Burger King Springfield, Teriyaki Madness) → **Turn tablet off**.
   - "app" destination with nothing that can ring and no printer (F5: 3 today) → **Needs a device** (link to Manage; no auto change).
   - partner phones on a restaurant with no destination (Krystal Springfield, Springfield Discount Liquor) → shown as Receiving after EA1; nothing to fix.
   - a silence whose reason is under 10 real characters or is test text (Willie Mae's "blehblehbleh") → **Edit / end silence**.
2. Every button: inline confirm, audit row, same `canManagePrinters` gate on page and API. Nothing changes without a click.
Tests: each rule from fixtures; the button calls the provider stub with exactly `app_expected:false`.

### EA5 — silences count on the page (prs-crm)
1. The Device report and Needs action read `listActiveSilences()`. A silenced restaurant's rows in that scope move to one line, "Silenced (N)", showing reason, who set it and until when. They are out of the counts and still visible.
2. `scopeForKey`: `printer_paper` → printer; `app_alert_failed` → orders; `volume_collapse` → covered by "all" only. Update the FT7 tests.
Acceptance: with today's data, Willie Mae's unopened-order row shows under Silenced, not Needs action.

## 3. Rules
- PR-only from a branch. `git fetch origin && git rebase origin/main` before each push. Green CI. `gh pr merge --auto --squash` (auto-merge on everything, Nick 2026-11-18). EA1 merges before EA2 starts.
- Never push `main`. Never `vercel --prod*`. Never print `.env*`. Migrations numbered sequentially via lane-core. `migrations/seeds` is prod data, so nothing goes there.
- No new role. Page and API share one predicate. No bridge shape guessed: read the contract, probe live.
- Each PR body has a plain-words "Staff note:" line, plus the before/after tile numbers.
- After each merge, look at `/equipment` once (don't click device actions), then close the CRM tab. Never answer an incoming call.
- Supersedes: OA's "On app" label (2026-11-23) for the **wording and proof source** only. Nick's rule still stands: if orders are being received and delivered, the restaurant is not an equipment error. EA3 makes the label name the real channel.

## 4. Open questions for Nick (defaults in bold; proceed on the default)

| # | Question | Default |
|---|---|---|
| 1 | Should the Equipment list be CRM Active Partners (87), not bridge restaurants (70)? | **Yes.** |
| 2 | Should a PFD Partner phone count as a working channel? | **Yes.** Every new order rings it. |
| 3 | Should EA4's "Turn tablet off" buttons be one-click with confirm, or happen automatically? | **One click with confirm.** Nothing changes by itself. |
| 4 | Should the Demo Kitchens be counted? | **No.** Listed under "Not partners / test". |
| 5 | End Willie Mae's "blehblehbleh" silence? | **Left for Nick.** EA4 lists it. |

## 5. QUEUE rows (use `lane next-row` for the numbers)
`| next | **EA1 — bridge counts PFD Partner phones as an alert device** (Nick 2026-12-04 "use logic and facts"): health no_app_device/not_watching/alert_failed read app_push_tokens; destinations += partner_app; accepted_via if missing | docs/briefs/2026-12-04-equipment-accuracy.md | pfd-order-monitor | ready |`
`| next | **EA — Equipment reports facts** (Nick 2026-12-04): EA0 truth table, EA2 population = Active Partners + non-partner/test issues out, EA3 one receiveVerdict from facts (printer poll, heartbeat, partner phones, opened orders, deliveries), EA4 fix list, EA5 silences on the page. After EA1. | docs/briefs/2026-12-04-equipment-accuracy.md | prs-crm | ready |`
