# ZE0: why the Nov 27 edit to #b295085a never reached the payout

2026-12-15, lane ze-bridge. Brief: `docs/briefs/2026-12-15-ze-zuppler-edits-missing-from-payouts.md`.
Written from this repo's code, git history and earlier reports. **No production database, log, mailbox or Zuppler order was read.**

## Answer

**The evidence points to (e), something else: on Nov 27 nothing re-read orders yet.** The only path that could have caught the edit was the "Order Updated" email, and it did not. Why it did not is **Data missing**; the most likely reason found in the code is fixed in ZE1.

| When (UTC) | What |
|---|---|
| Nov 27 19:31 | #b295085a placed |
| Nov 27 19:53 | Staff add $16.00 + $1.56 tax in Zuppler; "Order Updated" email sent |
| Dec 1 18:21 | API poller merged (#190), starting in shadow mode, which writes nothing |
| Dec 1 18:31 | Reconcile re-reads merged (#192), with the rule that skips the email |
| Dec 2 15:31 | ZS1 merged (#198): 2-minute re-read, revisions, change feed |

The brief takes ZS1 as what should have caught this order. It merged five days after the edit.

## (a) to (e)

| Cause | Verdict | Evidence |
|---|---|---|
| (a) The hot re-read never ran | True, because it did not exist yet | Dates above |
| (b) `totals` don't move when the edit is an adjustment | Evidence against | ZS0 run 2, order #3c437f87: one adjustment of -404 / -40 / -444 cents, and `totals.total` had moved by exactly that. One order only |
| (c) Email skipped by `pollerAlreadyReread` | Not on Nov 27 | The rule merged Dec 1. It could cause the same miss today |
| (d) Revision stored, payout read a frozen field | Not on Nov 27 | Revisions did not exist until Dec 2. Whether the bridge's own order row changed is Data missing |
| (e) Something else | **Best fit** | The email path alone, and it failed |

## Why the email may have failed

On Nov 27 the Gmail poll re-read an order from Zuppler whenever it recognised the email **and** found a receipt link in it. It looks back an hour, so one working pass was enough. What could stop it:

1. **No readable receipt link.** The email was dropped, although its subject names the order ("(#b295085a)"). Most likely; not proven. #3c437f87 (edited, order of Nov 14) was also still unchanged at the bridge on Dec 2, so this was not a one-off.
2. The email did not match the inbox's sender filter, or went to a mailbox the bridge does not watch.
3. The Zuppler read failed for the whole hour.

## Gaps still open today, closed by ZE1

- An "Order Updated" email without a receipt link is now matched by the order number in its subject.
- (c): the email is skipped only when a revision was stored after it arrived, or when it has already had its own re-read.
- Edits made more than about 2 hours after the due time had only the email. Orders are now re-read until 9 days after their due time.
- When a re-read failed after a total changed, the poller still saved the new total and never tried again. It now retries.
- An added charge now shows as a line on the order. Money still comes from Zuppler's `totals`: adding the adjustment as well would have counted it twice.

## Found after the merge: the order search is down

The public `/api/health` page on 2026-12-15 23:09 UTC: poller live, **last good search Dec 9 20:32 UTC**, latest failure "http 429: search answered 429". ZP2 (#227) ends the run on a 429, so neither the 2-minute re-read nor ZE1's late re-read could run, and since Dec 9 edits have depended on the webhook and the email.

The follow-up PR re-reads orders we already hold without a search: at most 10 a run, kitchen orders first, stopping at the first failed read. It does not fix the search. Whether Zuppler also limits single-order reads is Data missing.

## Data missing

- #b295085a's bridge row and revisions, and what Zuppler returns for it now (brief, unknowns 1 and 2).
- Poll logs for Nov 27 19:31 to 20:30.
- The order ids behind the October $40.97 and $52.77 payments.
- How many Zuppler orders since Sep 15 differ from what was paid (unknown 4).

## STOP (Nick)

0. **Get the search limit lifted.** Email help@zuppler.com / Kate Chynret: "Our order search, POST https://orders-api5.zuppler.com/v6/search, has answered HTTP 429 since Dec 9, 20:32 UTC, at about one call a minute. What is the limit for our user, and can you raise it or unblock us?"
1. **Weeks before Dec 8 are not re-read. This needs your decision.** The CRM adds a payout adjustment by itself when a revision lands on a closed week. Re-reading old orders would pay restaurants without your approval, and would pay #b295085a a second time unless it is left out. Until then the CRM's "Zuppler edits after payout" page cannot show an old edit the bridge never read. Recommended: a one-off read-only comparison of Zuppler and the bridge since Sep 15, as a list for you. To approve it, reply: "run the ZE back-pay comparison, read-only, on the production bridge".
2. **Find out why the email failed.** In the info@pfdworks.com mailbox open "Attention: Order Updated ... (#b295085a)" from Nov 27 and note the From address, and whether it has a "View receipt" link. In Supabase, bridge project, Table Editor, `monitored_inboxes`: check that a row for info@pfdworks.com is active and that its `sender_filter` includes that From address. If it doesn't, the email path is still blind.
3. **Lowered orders.** The brief's default is to list them, not deduct them. The CRM's existing code (`src/lib/order-changes.ts`, `applyPayout`) already adds a negative adjustment when an order is lowered after its week closed, and ZE1 will find more of those. Say whether to keep or stop that.
