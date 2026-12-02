# ZS0 probe result: payments, v4 actions, LoadOrder (bridge user) — 2026-12-02

Follows `2026-12-zuppler-write-and-payments-probe.md` ("Waiting on Nick", 3 read-only checks). Nick approved 2026-12-02 running them server-side with the bridge's own Zuppler user.

**Result: the payments read is not confirmed (every GET answered 400), and v4 orders carry no `actions`, so the tip / refund / cancel field names are still unknown.** New and useful: LoadOrder's `Order` has an `adjustments` list (tip, total, state …) and needs no token, and Zuppler's current total for the edited order #3c437f87 differs from the bridge's by $4.44. QUEUE row 37 stays blocked, with a narrower ask (end of this file).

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
