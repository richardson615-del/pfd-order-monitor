# Claude Code instruction package — ZE: Zuppler order edits that never reach the restaurant payout

**Date:** 2026-12-15 · **Requested by:** Nick (chat) · **Repos:** `pfd-order-monitor` (bridge) first, then `prs-crm`. Put the same file in both repos' `docs/briefs/`.
**Queue:** prs-crm QUEUE row 609 · bridge QUEUE row 44.

Repo rules win over this brief (`prs-crm/CLAUDE.md`; `pfd-order-monitor/README.md` + `docs/crm-bridge-contract.md`). If they conflict, stop and say so. A cross-repo change is two PRs, and the bridge PR merges first. Use PR-only with auto-merge on, money logic included.

## Why

When staff add a charge to a placed Zuppler order (for example, a bigger bottle than the one ordered), Zuppler charges the customer. The restaurant should then get that food and tax in its payout. For J & L Liquors this has failed at least three times:

- Sep 30–Oct 3: $40.97, paid by hand.
- Oct 6–12: $52.77, paid by hand.
- **Nov 27, order #b295085a:** the restaurant reported it today.

Each time the restaurant has to notice the missing money and call us. ZS1/ZS2 (bridge PR #198, prs-crm PRs #2186/#2188) were built so this wouldn't happen. **Done means:** a Zuppler edit made at any point before the week closes shows up in that week's payout automatically. An edit made after close lands as an adjustment on the next open week, once. If an edit is missed anyway, the payout page flags it before the week can close, so nobody has to find out from the restaurant.

## Ground truth

**FACT: the order that failed (Zuppler emails to info@pfdworks.com + the CRM statement CSV)**
- #b295085a, J & L Liquors, delivery, placed Nov 27 2026 19:31 UTC. Stoli 750ml $23.99, tax $2.34, total $39.18.
- At 19:53 UTC, Zuppler sent "Attention: Order Updated … (#b295085a)": "Did Not Have Original Size; customer upsized", updated by PFD, "Add item J&L Charge for 1.75L Bottle" $16.00. The email shows the new totals: subtotal $39.99, tax $3.90, total $56.74.
- The Nov 24–30 payout week was closed Dec 1, verified Dec 8 and paid Dec 9. J & L's statement (`/api/admin/payout-statements/f9452af6-…?format=csv`) still pays b295085a as **food 23.99, tax 2.34**, which is the pre-edit version. The tax is stale too, so the payout never saw any new version of the order, not only a missing item.
- Nick paid it by hand today: **+$17.56** on the Dec 8–14 week, reason "Order b295085a on Nov 27: 750ml upsized to 1.75L, missed charge ($16.00 food + $1.56 tax)".

**FACT: what should have caught it (code at today's main)**
- Bridge ZS1 (`lib/zuppler-poll.ts:63-131, 247-290`): a hot re-read every ~100 s for open Zuppler orders due from −1 h to +3 h, capped at 60 LoadOrder calls per run. `applyZupplerRevision` (`lib/canonical.ts:562-620`) stores a revision and serves it on `GET /api/crm/order-changes`.
- The "Order Updated" email also re-ingests, but it is skipped when `pollerAlreadyReread` says the poller already acted after the email arrived (`app/api/gmail/poll/route.ts:140-147`, `lib/zuppler-poll-store.ts:156-165`).
- LoadOrder selects `totals { … subtotal tax … total }` and `carts.items`, **but not `adjustments`** (`lib/zuppler-mapper.ts:46`, `LOAD_ORDER_QUERY`). The ZS0 probe (`docs/reports/2026-12-zuppler-zs0-probe-result.md`, Run 2) found that Zuppler records an edit as an order-level `Adjustment` (signed cents: subtotal, tax, tip, total, state), that `totals.total` includes it, and that the bridge missed exactly such an edit on #3c437f87.
- prs-crm: an open week re-reads the bridge each time it is saved (`src/lib/payout-run.ts` `computePayoutWeek` → `fetchAccountingOrders`). ZS2 (`src/lib/order-changes.ts`) turns a change on a closed week into a payout adjustment on the current open week, once per (order, rev) in `order_change_effects`.

**UNKNOWN (ZE0 answers these first)**
1. Does the bridge have any revision for #b295085a? What are its stored `items_total`, `tax` and `customer_total`?
2. What does LoadOrder return for #b295085a **today**: `totals`, the cart items, and `adjustments`? Is the $16 a cart item, or only an adjustment?
3. Which link broke:
   - (a) the hot re-read never ran for it;
   - (b) it ran, but LoadOrder's `totals`/items didn't move, because the change lives only in `adjustments`;
   - (c) the email path was skipped by `pollerAlreadyReread`;
   - (d) the revision was stored but the payout read used a frozen field;
   - (e) something else.
4. How many other Zuppler orders since Sep 15, 2026 (the first CRM-paid week) have a Zuppler total different from the bridge copy the payout used?

**ASSUMPTION:** Nick wants this fixed at the source for every restaurant, not only J & L.

## Packages

### ZE0 — Probe (bridge; read-only, no PR needed beyond a report)
- Read #b295085a's bridge row and revisions, and one LoadOrder for it that includes `adjustments { id state subtotal tax tip total deliveryCharge serviceCharge discount insertedAt failReason }`. Leave out the `user*` fields and customer data.
- Read the poller and Gmail-poll logs/notes for that order around 2026-11-27 19:31–20:30 UTC, if they are still kept. If not, write "Data missing".
- Do the same read for the J & L orders behind the Oct $40.97 / $52.77 hand payments, if their order ids can be found in info@ "Order Updated" emails.
- Write `docs/reports/2026-12-15-ze0-zuppler-edit-miss.md`: which of (a)–(e) happened, with evidence. Then build the matching fix in ZE1/ZE2. If the cause is none of these, stop after the report and describe the options.

### ZE1 — Bridge: every successful Zuppler edit becomes a revision
- Make the re-read see edits that live in `adjustments`:
  - add `adjustments` (fields above) to `LOAD_ORDER_QUERY`;
  - count only `state` = success;
  - map them into the order money so `items_total`, `tax` and `customer_total` equal Zuppler's `totals`;
  - show added adjustment lines (e.g. "J&L Charge for 1.75L Bottle") as line items, so the kitchen slip and the CRM drawer show them.
- If ZE0 shows the email skip (c) or a re-read window gap (a) caused the miss, close that path too. An "Order Updated" email must always lead to one re-read unless a re-read after the email's time already stored a revision. Edits that arrive after the hot window (e.g. an hour after delivery) must still be read.
- Tests: a LoadOrder fixture with one successful adjustment (+1600 subtotal, +156 tax) produces one revision with those deltas, and a replay produces none. A failed adjustment changes nothing. Bump the contract only if the feed shape changes.

### ZE2 — CRM: a missed edit can't pass Close period
- Add a payout guardrail check, built the same way as the existing 9 checks on `/admin/payout-reports`. Use the order-changes feed and/or the bridge's Zuppler-vs-bridge comparison from ZE1.
- It lists any Zuppler order in the week whose current Zuppler total differs from the payout copy, as restaurant · order · "$x missing".
- It blocks Close period, like "Saved ledger ≠ computed". Recompute & save clears it once the bridge has the new version. It shows no customer data.
- Tests: a week with one order whose current bridge money differs from the saved line fails the check. After recompute, it passes.

### ZE3 — Back-pay report since Sep 15 (prs-crm; report first, money second)
- Using the ZE1 read, list every Zuppler order in a **closed** week since 2026-09-15 where Zuppler's total is higher or lower than what the payout paid. Show the restaurant's share only (food + tax, per its deal terms), never PFD's cut.
- Skip orders already settled by hand. Match on the order id in an existing adjustment reason, e.g. "b295085a" in the Dec 8–14 adjustment. For J & L orders behind the Oct $40.97 / $52.77 hand payments, list them as "already paid by hand" rather than re-paying.
- Output: a page section or CSV on `/admin/payout-reports` for Nick and Gina. **Adding the adjustments is a STOP for Nick** (default: report only, no money moved).

## Delivery
- Bridge: branch `ze1-zuppler-adjustments` → CI green → squash auto-merge. Merge it before the CRM PR.
- CRM: branch `ze2-missed-edit-guardrail` (ZE2), then `ze3-backpay-report` (ZE3). Get migration numbers from `lane-core.ps1 next-migration` if one is needed (none expected).
- Never push main, never `vercel --prod*`, never print `.env*`. `migrations/seeds` is prod data.
- PR bodies: "Restaurant report: J & L Liquors #b295085a (Nov 27)".

## Open questions for Nick (Claude Code proceeds with the **bold default**)
1. Should a missed edit **block** Close period, or only warn? **Block** (Gina can still close with a written reason, same as the DD "Close without a pull").
2. Back-pay for past weeks: **report only; Nick approves before any adjustment is added.**
3. Edits that lower an order (refunds, removed items) after a week is paid: should they be taken back from the restaurant? **Listed in the report, not deducted**, until Nick says otherwise.
