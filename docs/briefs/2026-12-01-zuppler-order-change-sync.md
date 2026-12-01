# Claude Code instruction package — Workstream ZS: two-way order change sync with correct charging (Zuppler ↔ bridge ↔ CRM)

Date: 2026-12-01 · Written by Claude (chat) for Nick · Repos: `pfd-order-monitor` (bridge) first, then `prs-crm`. Same file in both repos' `docs/briefs/`.
Nick, 2026-12-01: "the goal is if we change something on a Zuppler order it changes on the CRM and vice versa ie focus on an order change and cost associated with that change ensure it's getting charged correctly."

Repo rules win over this brief (`pfd-order-monitor/README.md` + `docs/crm-bridge-contract.md`; `prs-crm/CLAUDE.md`). On a conflict, stop and say so. Cross-repo = two PRs, **bridge merged first**. PR-only, auto-merge on, money logic included (prs-crm rule 5).

**Supersedes:** the unbuilt GV4a/GV4b/GV4c in prs-crm `docs/briefs/2026-11-17-pete-group-order-void-and-refund.md` (QUEUE row 399 "left: GV4"). The ZA5 re-read (bridge #192) already covers GV4's detection triggers, so ZS builds what GV4 still lacked. ZC1b (row 396) is the same re-read and closes with ZS2.

**Standing rule kept (Nick 2026-11-17):** for a Zuppler order, **Zuppler is where the customer's card is charged.** The CRM never charges a Zuppler order itself. "CRM → Zuppler" in this brief means the CRM sends the edit to Zuppler and Zuppler does the charging; then the result is read back.

---

## 0. Acceptance (whole workstream)

1. **Zuppler → CRM:** an order edited in Zuppler (item, modifier, tip, fee, discount, due time) shows the new version in the CRM within **2 minutes** while the order is live. The old version is kept, and the change is shown as a line, e.g. "Changed in Zuppler: + Sauce $0.30; total $24.18 → $24.51".
2. **Every copy of the money follows:** driver tip, cash to collect, driver pay, cash settle, customer history, the restaurant payout. Each moves by exactly the delta, to the right party, once. Nothing is frozen at first import.
3. **Charged correctly, proven:** for each change, what the customer was actually charged at Zuppler is compared with the new order total. A mismatch opens a ticket the same hour.
4. **The restaurant knows:** an item change while the kitchen still has the order rings the tablet and prints an UPDATED slip. A money-only change is silent.
5. **CRM → Zuppler:** a dispatcher can edit a Zuppler order from the CRM. The edit is applied in Zuppler, Zuppler charges or refunds the difference on the original payment, and the CRM shows what Zuppler actually did. Off by default until one pilot write with Nick's go.

## 1. Ground truth (FACT unless marked; from both repos at today's main)

**Bridge — detection exists, the record of the change doesn't**
- Every Zuppler path ends in `ingestZupplerOrderByUuid` (`lib/zuppler-ingest.ts:25`) → LoadOrder → `ingestOrder`.
- How a change is detected today:
  - The poller marks a hit `update` when its total moves (`lib/zuppler-poll.ts:142-143`).
  - ZA5 re-reads known, paid, open orders every **15 min**, max **25 per pass** (`zuppler-poll.ts:42-49, 117-127, 263-277`). That's too slow for kitchen-time changes.
  - The "Order Updated" email path also re-ingests (`app/api/gmail/poll/route.ts:140-147`).
- `lib/canonical.ts:239-309`, for Zuppler only:
  - It diffs items, line_items, discounts, items_total, tax, service_fee, delivery_fee, tip, discount, surcharge, included_tax, hidden_fee, customer_total, due_time, customer details, payment_type and notes (`:137-142`).
  - It **overwrites in place**, replaces `raw_payload`, and logs the old values only to `console.log` (`:283-300`).
  - There's **no revision table, no stored diff, no reprint** ("Deliberately NOT re-queuing", `:304-307`), and no tablet ring.
- **The CRM gets no change signal** beyond `orders.updated_at` (migration 039). That column moves on any update, and `/api/crm/orders?since=` exposes it (contract `:735, 752`). The contract has no revision or last-change field for Zuppler orders. `last_update` exists only for phone and customer updates (contract `:1360-1362, 1448-1452`).
- **Likely bug:** the dedupe select at `canonical.ts:234` omits `discount`, `surcharge`, `included_tax` and `hidden_fee`. Zuppler's `money()` returns 0, not null (`zuppler-mapper.ts:60-70`), so ASSUMPTION: every re-read counts as "updated" and moves `updated_at`. That would make `updated_at` useless as a change signal.
- LoadOrder selects `totals { delivery discount hidden includedTax service subtotal tax tip total }` and nothing about credits, refunds, adjustments or payments (`zuppler-mapper.ts:46`). UNKNOWN: whether a Zuppler credit changes `total`.

**CRM — money frozen at first import**

| Copy | Today |
|---|---|
| `deliveries.tip_cents / order_total_cents / cash_to_collect_cents` | Frozen. `createFromBridge` runs only for new orders (`src/lib/deliveries-sync.ts:350-361, 512-547`); `upsertDelivery` is `ON CONFLICT DO NOTHING` (`src/lib/deliveries.ts:148`). Fixed only by hand: Fix tip / `correctDelivery` (`src/lib/delivery-corrections.ts:102`). |
| Driver pay, cash settle | Read the frozen delivery (`delivery-pay.ts:68-72`, `driver-settlement.ts:369-387`). |
| `customer_orders.subtotal` | Frozen: first insert only (`customers.ts`, `resolveAndRecordCustomerOrder`). |
| Restaurant payouts | Live while the period is open (`payout-run.ts:271` re-reads the bridge). Frozen once closed or paid (`payout-compute.ts:83-85, 166`). Phone orders use `current_money` (`payout-engine.ts:198-203`). |
| `/orders` drawer | Live `getOrder`. ZT1 shows the CRM tip when it differs (`OrderDrawer.tsx:291-302`). |

**Phone orders already sync both ways**
- OE1 tip/tender (`src/lib/phone-order-edits.ts:174`) and OE3 items (`:210`): the extra amount is charged on the original Helcim card; a decrease is refunded newest-first.
- Each edit is a `phone_order_edits` row plus `current_money`. The bridge `update` prints an UPDATED ticket (`pfd-order-monitor lib/order-update.ts:94-98`).
- Helcim refuses a partial refund on an unsettled batch; GV2 queues it. **ZS reuses this model for Zuppler orders.**

**Zuppler writes**
- No code writes to Zuppler in either repo.
- orders-api5 GraphQL has **no Mutation type** (`docs/reports/2026-12-zuppler-api-probe.md:34, 51`).
- Orders API v4 actions (`confirm`, `prepare`, `picup`, `delivery`, `create_adjustment` per zuppler-ruby 2023) are untested.
- The customer-service portal sends a Bearer token to the payments-api GraphQL (probe `:39`). Its edit, adjust and refund endpoints were not documented.
- `customer-service.zuppler.com` is where staff edit Zuppler orders today. ASSUMPTION: whatever it calls is usable with the bridge's token (the same PFD login).

---

## 2. Packages

### ZS0 — Probe (Nick's PC, read-only, docs + script PR only; bridge)
The customer-service tab is already signed in on Browser 1. If the session has expired, Nick signs in.
1. **Write endpoints, read from the portal's own JS bundle** (`customer-service.zuppler.com/main.js`, `common.js`, the same static files ZA0 read). For each of these actions record host, path, method, body field names and the auth header name: edit items or modifiers, change tip, adjust or charge the difference, credit, refund (full and partial), change due time, cancel. **No calls, no writes.**
2. **Payments read:** with the bridge token, introspect the payments-api GraphQL (and `payments-api.zuppler.com/v5/transactions` if referenced). Can we list an order's transactions (auth, capture, adjustment charge, refund) with amounts and status? Read-only queries on 2–3 known orders, one of them already edited (e.g. #3c437f87 Sonic from 11/14).
3. **LoadOrder fields:** introspect `Order` on orders-api5 for adjustment, credit, refund, payment or revision fields not selected yet (e.g. `payments`, `adjustments`, `updatedAt`). Re-read the already-edited order: does `total` include the edit and any credit?
4. Write `docs/reports/2026-12-zuppler-write-and-payments-probe.md`: a capability → endpoint → auth → works table. Never put tokens or customer data in it.

### ZS1 — Bridge: keep every version, detect fast, tell the CRM (bridge PR; contract bump)
1. **Fix the dedupe-select bug** (`canonical.ts:234`): select every column `orderUpdateFields` compares, and compare cents to cents. Test: re-ingesting an unchanged order gives `duplicate`, and `updated_at` does not move.
2. **Revisions:** add migration `order_revisions` (order_id, rev int, source `zuppler` | `crm` | `phone`, detected_via `poll` | `reconcile` | `email` | `webhook` | `crm_edit`, before jsonb + after jsonb (money fields + line_items + due_time only, **no customer PII**), diff jsonb, money_delta jsonb per field in cents, detected_at, and from the email when present: changed_by name + reason). `ingestOrder`'s update path writes one row per real change, inside the same transaction as the overwrite. Phone `last_update` keeps working.
3. **Faster detection for live orders:** add a "hot" re-read for Zuppler orders that are live (confirmed, not picked up or cancelled, due within the next 3 h or overdue under 1 h). Re-read each **every 2 min**, through the same `ingestZupplerOrderByUuid`, under the poll cron's lock. Respect ZA1's batching and backoff; cap at 60 LoadOrder calls/min and log when capped. ZA5's 15-min reconcile stays for everything else.
4. **Change feed for the CRM:** `GET /api/crm/order-changes?since=<rev cursor>` (same auth as `/api/crm/orders`) returns revisions in order: order id, external id, rev, source, detected_via, money_delta, item diff summary, changed_by and reason. Add `revision` and `last_change {rev, at, source, money_delta}` to the order list and detail. Contract section "Order changes" (additive).
5. **Restaurant (GV4b):** for an **item / modifier / due-time** change while the order isn't completed, reuse the phone `update` path (`lib/order-update.ts`): UPDATED slip with the change first, tablet ring, acknowledge tap. Money-only changes (tip, fee, discount, credit) are silent.
6. **Tests:** no-op re-read writes nothing; a real change gives one revision, one feed entry and one UPDATED slip; money-only gives a revision with no slip; hot re-read picks up a change in ≤ 2 min (fake clock); the cap is honoured; nothing in revisions has PII.

### ZS2 — CRM: every money copy follows the change (prs-crm PR, after ZS1 merges)
Consume the ZS1 feed every minute (cron, cursor stored; idempotent per rev). For each change:

| Copy | Order not settled / period open | After settle / payout closed |
|---|---|---|
| `deliveries.tip_cents`, `order_total_cents`, `cash_to_collect_cents` | update to the new values; event line on the delivery | **Tip up:** extra paid as an order adjustment line on that driver's next open settle sheet (existing order-adjustment path). **Tip down:** record only + accounting ticket (default, decision 2). **Cash to collect changed after pickup:** text the driver the new amount through the existing driver-message path. |
| Driver pay | follows the delivery | follows the adjustment line |
| `customer_orders.subtotal` | update | update |
| Restaurant payout | already live (open period) | a payout adjustment on the restaurant's next open week: "Order #n changed after payout: ±$x (food/tax delta)" (decision 3) |
| `/orders` drawer | event line "Changed in Zuppler: …" from the revision | same |

- **Which party gets the delta:** each part of the change (food, tax, service fee, delivery fee, tip, discount, card fee) goes to whoever already receives that field in the payout engine and driver pay. **Don't invent new splits:** reuse the existing field → ledger mapping and show it in the event line.
- Never double-apply: one ledger effect per (order, rev, field). A manual Fix tip already done is detected (same target value) and skipped.
- **Tests:** every row of the table; replaying a rev is a no-op; Fix tip then a Zuppler change to the same tip gives no second line.

### ZS3 — Charged correctly: the money check (bridge + CRM; after ZS0 shows a payments read)
- If ZS0 found a payments read: for every revision with a money change, plus a nightly pass over yesterday's Zuppler orders, compare **sum of captured payments − refunds at Zuppler** with **the order's current customer total** (card orders), or check cash-to-collect matches (cash orders).
  - Mismatch over $0.01 → `order_charge_mismatch:<order>` ticket: "Order #n: total $X, card charged $Y (difference $Z)".
  - Results go on the revision and in the Daily brief ("Order changes today: N, all charged correctly / M mismatches").
- If ZS0 found no payments read, compare the Zuppler "Payment Update" email amounts instead, if the email carries them. Otherwise say so in the PR and ship only the revision-level checks (total = items + tax + fees + tip − discount).

### ZS4 — CRM → Zuppler: edit a Zuppler order from the CRM (bridge + CRM; after ZS0 finds the write path)
- Bridge: `lib/zuppler-api/edit.ts` behind the `ZupplerOrderSource` interface, one function per ZS0-confirmed action (items, tip, adjust/charge difference, partial refund, due time). It uses the same Bearer token and is idempotent per (order, CRM edit id).
- After a successful write the bridge immediately re-reads the order, so the revision records **what Zuppler actually applied and charged**, `source = 'crm'`. Flag `zuppler_writeback_mode` in bridge settings: off (default) | pilot (one account) | live.
- CRM: the existing **Edit order** UI (OE1/OE3) also works for Zuppler orders when the flag allows. It shows "Zuppler will charge/refund the customer $X on their original card" before saving. The result shows the ZS3 check. While the flag is off, "Edit in Zuppler" opens customer-service.zuppler.com, and a fast re-read runs every 30 s for 15 min (GV4 trigger 1) so the change lands without waiting.
- **First live write is a STOP:** a pilot on a Willie Mae's order Nick places himself, because it charges a real card. After it, `pilot` → `live` only on Nick's word.

---

## 3. Nick decisions (bold = default Claude Code takes unattended)
1. Zuppler is the charger for Zuppler orders; the CRM never charges them: **yes (standing rule 11/17).**
2. Tip lowered in Zuppler after the driver was settled: **record only + accounting ticket; no automatic deduction from the driver.**
3. Order changed after the restaurant payout closed: **automatic payout adjustment on the next open week for the food/tax delta.**
4. Item change while the kitchen has it: **ring + UPDATED slip; money-only silent.**
5. CRM → Zuppler writes: **built behind a flag, off; first live write is a pilot Nick places.**

## 4. Nick STOP list
| Step | Why |
|---|---|
| Re-sign into customer-service.zuppler.com in Browser 1 only if the session expired (ZS0) | Claude doesn't enter passwords |
| Place the pilot Willie Mae's order and say go for the first Zuppler write (ZS4) | It charges a real card |

## 5. Run order and queue
Bridge: **ZS0 → ZS1 → (ZS3 bridge half) → ZS4 bridge half.** CRM: **ZS2 after ZS1 → ZS3 CRM half → ZS4 CRM half.** One PR per package, auto-merge on. Unattended run mode as in the ZA brief §7: don't stop between packages, put anything that needs Nick under "waiting on Nick" and move on. One summary at the end.
