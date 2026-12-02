# ZS0 probe result: payments, v4 actions, LoadOrder (bridge user) — 2026-12-02

Follows `2026-12-zuppler-write-and-payments-probe.md` ("Waiting on Nick", 3 read-only checks). Nick approved 2026-12-02 running them server-side with the bridge's own Zuppler user.

> **Update, second run (same day, 20:20 UTC, PR #203): see "Run 2" at the end.** In short, the POST payments reads work, but they show PFD's internal ledger, not card charges. LoadOrder `adjustments` explains #3c437f87's $4.44 exactly. ZS3's bridge half can be built on LoadOrder totals + adjustments. The tip and charge/refund write calls are now known from the portal's code; their exact effect needs one test write on a Willie Mae's test order.

**First-run result: the payments read is not confirmed (every GET answered 400), and v4 orders carry no `actions`, so the tip / refund / cancel field names are still unknown.** New and useful: LoadOrder's `Order` has an `adjustments` list (tip, total, state …) and needs no token, and Zuppler's current total for the edited order #3c437f87 differs from the bridge's by $4.44. QUEUE row 37 stays blocked, with a narrower ask (end of this file).

## How this was run

- One-off cron route `/api/zuppler/probe-zs0` (PR #200, removed in this PR). It ran once, at 2026-12-02 19:20:08 UTC (production deployment `dpl_G7pMkLqpgURsCsfTKxvKAqPNEn3F`). Result read from the Vercel runtime log (`[zs0-probe]` lines) and kept in `bridge_settings.zs0_probe`.
- Every call went through a read-only guard: GET only, plus POST of a GraphQL `query` (never a mutation) to orders-api5 only. `/edit`, adjustments, refund, cancel and other write paths were refused before the network. **No writes, no `/edit` call.**
- Every answer was reduced to field names, statuses and money numbers before it was logged or stored. Order ids are cut to 8 chars below. No customer data was kept. The token went only into the Authorization header, with no retry on 401.
- Orders: `3c437f87` (the edited Sonic order, 11/14), `308c2cdb` and `f9f8ce84` (both recent; the bridge has revisions 12 and 15 for them).

## 1. Payments read (GET only, bridge token)

| Call | 3c437f87 | 308c2cdb | f9f8ce84 |
|---|---|---|---|
| `GET payments-api /v5/transactions?billable_id=…&billable_type=order&page=1&per_page=100` | 400 | 400 | 400 |
| `GET payments-api /v5/transactions/balance?billable_id=…&billable_type=order` | 400 | 400 | 400 |

- The 400 answers had no JSON keys, so they don't show whether the bridge user may see payments; they only show that the GET form is wrong. The portal's code calls both as **POST** with a JSON body (ZS0 report). That variant was **not tried**, because the approval was GET-only.
- `GET payments-api /graphql?query=<introspection>` → 200, queries `order(id)`, no mutations. That's the same schema as orders-api5, so payments-api's `/graphql` appears to be the order schema too, not a payments schema. **Data missing:** whether a payments GraphQL exists anywhere else.

**Payments shape: not confirmed.**

## 2. v4 order: actions and links (no token)

`GET orders-api /v4/orders/{uuid}` → 200 for all three orders.

- **`actions`: empty `[]` on all three** (two `confirmed` orders, one edited). So there are no server-driven tip / refund / cancel forms, and no field names, for this user on these orders. The portal may get actions only with a staff session or in a different order state. **Data missing.**
- `links` rels (URL shape `orders-api.zuppler.com/v4/orders/{uuid}/<rel>.json`, no `method` given): `self`, `notifications`, `events`, `confirm`, `cancel`, `miss`, `execute`, `refresh` (→ `touch.json`), `open`, `state`, `close`, `prepare`, `pickup`, `delivery`; plus `discounts` and `ambassadors` on `carts.api.zuppler.com/api/v5/orders/{uuid}/…` and an `integration_url`.
- So a **cancel URL exists** (`/v4/orders/{uuid}/cancel.json`), but its method and body are unknown. There is **no adjustments / tip / refund link**.
- Top-level order keys: `id, code, favorite, authorization, carts, tracking, resource_url, integration_url, placed_at, comments, customer, channel, restaurant, service, time, tender, tip, settings, totals, rewards, reserved, links`.

## 3. LoadOrder (orders-api5 GraphQL, no token)

- Query root: `order(id)` only. **No mutations.**
- `Order` fields: `adjustments: [Adjustment]`, `carts`, `confirmationTime`, `createdAt`, `deliveryTime`, `dueTime`, `favorite`, `fireTime`, `id`, `ivrCode`, `loyaltyRewards`, `orderWorkflow: OrderWorkflowData`, `paymentInfo: PaymentInfo`, `pickupTime`, `shortUuid`, `state`, `totals: Totals`, `uuid`, `workflowId`, `workflowNodeId`, `zupplerLoyaltyInfo`. **No `updatedAt`.**
- `Adjustment`: `actions, comments, deliveryCharge, discount, failReason, id, insertedAt, serviceCharge, state, subtotal, tax, tip, total, userEmail, userId, userName`. This is an order-level record of each change, with its money and a `state` / `failReason`. Its **values were not read** in this probe (only the type), and the `user*` fields are staff/customer data to leave out of any query.
- `Totals`: `delivery, detailedCharges, discount, hidden, includedTax, service, subtotal, tax, taxDetails, tenderDiscount, tip, total, totalMarkup`.
- `PaymentInfo`: `authorization, dateTime` only (no amounts). Others seen: `OrderWorkflowHistory` (transitions), `Charge`, `CartCharge`, `DetailedCharge`, `Tip`.

### Totals re-read (cents at Zuppler, dollars on the bridge)

| Order | Zuppler state | subtotal | delivery | service | tax | tip | **total** | Bridge `customer_total` | Bridge revision |
|---|---|---|---|---|---|---|---|---|---|
| 3c437f87 | confirmed | 4832 | 349 | 733 | 471 | 524 | **6909** | **73.53** | 0 |
| 308c2cdb | confirmed | 1650 | 699 | 479 | 161 | 500 | 3489 | 34.89 | 12 |
| f9f8ce84 | confirmed | 4809 | 799 | 673 | 469 | 721 | 7471 | 74.71 | 15 |

- **#3c437f87: Zuppler's `totals.total` = $69.09, and the parts add up to it. The bridge still has $73.53 at revision 0.** So `totals.total` reflects the edit (the order is $4.44 lower than when it arrived), and the bridge never saw the change: the order is from 11/14, before ZS1 (#198). Whether the edit was a credit or a line change can't be seen without reading `adjustments`.
- The other two match exactly.
- **Flag:** the bridge recorded 12 and 15 revisions on two ordinary orders from today. That seems a lot for real changes; ZS1 may be recording churn (for example, a field that changes on every re-read). Worth checking `order_revisions.diff` for those two (`308c2cdb…`, `f9f8ce84…`) before ZS3 builds on revisions. **Not investigated here.**

## What this unlocks

- **ZS3 (money check), bridge half: still blocked on the payments read.** A transactions/balance read was not confirmed. A second source now exists, though: LoadOrder `totals.total` plus `adjustments { state tip total subtotal insertedAt failReason }`, which needs no token. That would let the bridge compare "Zuppler's current total and its adjustment records" with the bridge's own copy. It wouldn't show what was actually charged to the card, which is the question ZS3 was meant to answer.
- **ZS4 (write-back): still blocked.** No action forms and no field names for tip or refund. Only a `cancel.json` link, with no method or body. Nothing new here would let us write safely.

## Waiting on Nick (one decision)

Pick one or both:

1. **OK the POST form of the two payments reads**, server-side with the bridge user: `POST payments-api /v5/transactions` `{billable_id, billable_type:"order", page:1, per_page:100}` and `POST /v5/transactions/balance` `{billable_id, billable_type:"order"}`. These are reads (the portal uses them to show the payments tab) but they're POSTs, so they need your yes. Same filter as before: field names, statuses, amounts only.
2. **OK one more LoadOrder read** of `adjustments { id state tip total subtotal deliveryCharge serviceCharge tax discount insertedAt failReason }` (no `user*` fields) for the same three orders. It's the same unauthenticated GraphQL call the bridge already makes for every order. If you'd rather settle for "Zuppler's own adjustment records vs the bridge" instead of card charges, ZS3's bridge half can then be built on that.

ZS4 needs the tip / refund forms, which the v4 order didn't expose to the bridge user. Next step there is a Zuppler ticket (Kate / help@zuppler.com): "Which endpoint and body change an order's tip or apply a partial refund via API for a restaurant-admin user, and why does `GET /v4/orders/{uuid}` return `actions: []`?"


## Run 2 — POST payments read + LoadOrder adjustments (2026-12-02 20:20 UTC)

Nick approved both after the first run. One-off route again (PR #203, removed in this PR): production deployment `dpl_ELmckKYkcYT8LA5RiAKaVvK6d5Mn`, logged as `[zs0-probe]` and kept in `bridge_settings.zs0_probe2`. Same rules: payments POST allowed only to `/v5/transactions` and `/v5/transactions/balance`, with a body of only `billable_id / billable_type:"order" / page / per_page`. LoadOrder asked for no `user*` / `comments` fields. Everything was reduced to names, statuses and money. No writes.

Orders: `3c437f87` (edited Sonic, 11/14), `77cf2e43` and `9fb49d23` (recent). The picker chose newer orders than in run 1.

### Payments (POST, bridge token)

| Order | `POST /v5/transactions` | rows | `POST /v5/transactions/balance` |
|---|---|---|---|
| 3c437f87 | 200 | 0 | 200, 0 accounts |
| 77cf2e43 | 200 | 1 | 200, 2 accounts |
| 9fb49d23 | 200 | 0 | 200, 0 accounts |

- **The bridge user can read payments, using POST.** (The GET form gives 400.)
- Transaction row fields: `id, description, amount (cents), inserted_at, updated_at, invoice_id, payload_id, payload_type, debit_account_id, credit_account_id, billable_id, billable_type, billing_rule_name`, with a `pagination {total, page, per_page, pages}`.
- The one row (77cf2e43): `amount 1000`, `payload_type "delivery order payment"`, `billing_rule_name "Due before fees"`, on a $25.96 order. Balance rows: `name, type:"balance", owner_type, owner_id, debit, credit, total`, two accounts at −1000 / +1000.
- **So payments-api is a ledger of money moved between accounts by billing rules, not the customer's card charges.** The edited order (#3c437f87) has no rows at all. **Data missing:** where Zuppler records the card authorization, capture and refund. The bundle's `/v5/payments/{parentPaymentId}/adjustments` suggests a payment object exists, but no read of it was found.

### LoadOrder adjustments (no token)

`Adjustment` types: `actions: String, comments: String, deliveryCharge: Int, discount: Int, failReason: String, id: Int, insertedAt: Date, serviceCharge: Int, state: String, subtotal: Int, tax: Int, tip: Int, total: Int, userEmail, userId, userName` (the last three not read).

| Order | Zuppler `totals.total` | adjustments | Bridge `customer_total` (revision) |
|---|---|---|---|
| 3c437f87 | 6909 | **1: `state "success"`, subtotal −404, tax −40, tip 0, delivery 0, service 0, total −444** | 73.53 (0) |
| 77cf2e43 | 2596 | none | 25.96 (2) |
| 9fb49d23 | 2141 | none | 21.41 (4) |

- **#3c437f87 is explained:** $73.53 − $4.44 = $69.09. One successful adjustment lowered the subtotal by $4.04 and the tax by $0.40, and `totals.total` already includes it. Amounts are signed cents (deltas, not new values).
- The other two match the bridge and have no adjustments. Their revision counts (2, 4) are fake revisions written before #202 (below).

### Tip and charge/refund write calls (from the portal's public JS, no request made)

Read from `customer-service.zuppler.com/main.js` (build `aaea511ea45410a9e251`), downloaded and searched only:

| Portal button | Call | Body |
|---|---|---|
| Modify tip (`ModifyTipModal`) | `POST https://orders-api.zuppler.com/v4/orders/{uuid}/adjustments.json` | `{ name: "tip", amount: <cents> }` (form shows the current tip greyed out and a "custom tip" box; the client refuses `amount <= 0`) |
| Modify order (`ModifyOrderModal`) | same URL, POST | `{ name: "total", delta: <cents>, type: "recharge" \| "refund", reason: "<text, required>" }` (the client refuses a refund larger than `totals.total`) |
| Confirm / cancel / other order actions | `PUT` the order's link (`/v4/orders/{uuid}/cancel.json`, …) | the action's params |

Sent by Zuppler's auth library (`api(url, method, params)`) with the user's token. **Open, and only a write can settle it:**
- Is the tip `amount` the new tip or an amount added to it?
- Do `recharge` / `refund` charge or refund the card at once?
- Does each write show up as a LoadOrder adjustment, and does the bridge user have permission to make it?

### Fake revisions (fixed, PR #202)

ZS1 recorded a revision on every 2-minute re-read of an unchanged order. Postgres `jsonb` reorders object keys, so the stored `line_items` / `discounts` / items-with-a-note never matched a fresh read. Logs showed `changed: ['line_items']`, `moneyDelta: {}`, `kitchen: false`. No slips went out and no money moved. Fixed in #202 (compare with keys sorted). The fake rows already written stay in `order_revisions`, and the CRM feed has served them. Removing them is a production database write; the database isn't reachable from Claude Code, so it's not done.

### What this unlocks now

- **ZS3 bridge half: buildable**, on LoadOrder (no token): Zuppler `totals.total` and `adjustments` (state, signed money) vs the bridge's `customer_total` and revisions, raising a mismatch issue when they disagree. The payments ledger (POST reads) can be shown alongside. **It can't confirm what the card was actually charged**; that source is still missing.
- **ZS4 bridge half: endpoint and body known**; behind `zuppler_writeback_mode = 'off'` it can be built. **The first real write is a test on a Willie Mae's test order** (Nick 2026-12-02: writes only on such an order, never a real customer's). Needed from Nick: the test order's number or uuid and what card it's on.
