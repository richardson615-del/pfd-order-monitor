# Zuppler write + payments probe (ZS0) — 2026-12-02

Brief: `docs/briefs/2026-12-01-zuppler-order-change-sync.md` §ZS0 · QUEUE row 35.
Follows `2026-12-zuppler-api-probe.md` (ZA0).

**Result: the write and payments endpoints are found in the portal's code, but none is confirmed working, and the exact field names for tip, partial-refund and cancel come from the live order, not the code.** So ZS3 (money check) and ZS4 (write-back) stay blocked. Waiting on Nick for 3 read-only checks, listed at the end.

## How this was run

- Unattended Claude Code run, 2026-12-02, on Nick's PC in Chrome (deviceId `f9fba8ca-…`, labelled "Browser 3" in today's list), in a new tab in its own tab group. The tab was closed afterwards.
- **Read only the static JS bundles** of `customer-service.zuppler.com` (`main.js`, `common.js`, `notifications.js`, build `aaea511ea45410a9e251`), fetched with `credentials: "omit"`. Searched them in the page. Nothing was sent to any Zuppler API.
- **No calls to any write or payments endpoint. No token was read, copied or used.** `localStorage` was not touched. No customer data was seen.
- The browser tool withheld some bundle passages as "cookie/query string data" (for example the URL builder of `findOrderTransactions` and the body of `executeAction`). They were not worked around; those gaps are marked below.

## How the portal edits an order

Two kinds of call:

1. **Fixed endpoints in the code** (payments-api, orders-api5 `v5`): host, path and body are in the bundle.
2. **Server-driven actions** (orders-api `v4`): the portal loads the order and gets back its `links` and `actions` (each with `url`, `method`, and for "interactive" ones a form). Tip change, partial refund ("modify order"), confirm and cancel run through generic `executeAction(url, params, method)` / `executeAdjustment(url, params)`. The bundle never names those fields; the order response does.

Auth on every call the bundle builds: `Content-Type: application/json` and `Authorization: Bearer <oauth_token>` (the bundle also sends a misspelled duplicate, `Authorisation`). Same token as ZA0's `/v6/search`.

## Capability table

| Capability | Host + path | Method | Body (field names) | Auth | Works? |
|---|---|---|---|---|---|
| **List an order's transactions** (auth, capture, adjustment, refund) | payments-api, URL withheld by the tool's filter (`findOrderTransactions`; the bundle's path list has `/v5/transactions`) | POST | `{ billable_id: <order>, billable_type: "order", page: 1, per_page: 100 }` | Bearer | **Not called.** Response shape unknown |
| **Order balance** | `https://payments-api.zuppler.com/v5/transactions/balance` | POST | `{ billable_id, billable_type: "order", accounts }` | Bearer | **Not called** |
| Load a payments account | `https://payments-api.zuppler.com/v5/accounts/{id}` | GET | — | Bearer | Not called |
| Payments GraphQL | `https://payments-api.zuppler.com/graphql` | POST | — | Bearer | Not introspected (needs the token) |
| **Charge / refund the difference** on the original payment | `https://payments-api.zuppler.com/v5/payments/{parentPaymentId}/adjustments` | POST | `{ adjustments: [{ field: "tip" \| "delivery" \| "subtotal", value }], note }` (zero values dropped) | Bearer | Not called (write) |
| **Full refund** | `https://payments-api.zuppler.com/v5/orders/{order}/refund` | POST | `{}` | Bearer | Not called (write) |
| Full refund + charge providers | `https://payments-api.zuppler.com/v5/orders/{order}/refund_and_charge_providers` | POST | `{}` | Bearer | Not called (write) |
| **Credit / manual money movement** | `https://payments-api.zuppler.com/v5/create_transaction` | POST | `{ transaction: { debit_account_id, credit_account_id, amount (cents), billable_id, billable_type, payload_type, description, billing_rule_name } }` | Bearer | Not called (write) |
| Named billing rules | `https://payments-api.zuppler.com/v5/create_named_transactions` | POST | `{ order_uuid, billing_rules_names }` | Bearer | Not called (write) |
| **Change tip** (portal "Modify tip") | `https://orders-api.zuppler.com/v4/orders/{uuid}/adjustments.json`, via the order's action | from the action (`method: t`) | from the action's form; client check "Invalid Tip Amount" | Bearer | Not called. Field names: **unknown** (server-driven) |
| **Partial refund / modify amount** (portal "Modify order") | same `/v4/orders/{uuid}/adjustments.json`, type `refund`; also builds `/v4/orders/{uuid}/completed` | from the action | from the action's form; client check "Invalid Amount" | Bearer | Not called. Field names: **unknown** |
| **Edit items / modifiers** | `https://orders-api5.zuppler.com/v5/orders/{uuid}/edit` (`getCartItems`, `getCartCharges`) | POST | keys near the call: `payment_id`, `order_id`, `comments`; reads `convenience_fee` from the answer | Bearer | Not called. **Unknown whether this commits an edit or only loads an editable cart and its charges** |
| **Change due time** | `{host}/v5/orders/{id}/update_time` (host is a variable, not a literal; orders-api5 most likely) | POST | `{ duration, value }` | Bearer | Not called. Host unconfirmed |
| **Cancel order** | from the order's `actions` (portal shows `cancel` → `canceled`); `links.cancel_delivery` (PUT) cancels the delivery only | from the action | from the action | Bearer | Not called. URL **unknown** (server-driven) |
| Order link rels the portal follows | `self` (get/put), `state`, `events`, `notifications`, `drivers`, `subjects`, `ratings`, `assign` (put), `cancel_delivery` (put), `send` (put) | — | — | Bearer | from the bundle |

Also in the bundle, not probed: `orders-api5 /v5/webhooks/restaurant_event_trigger`, `/v5/internal/orders/` (GET), `/v5/driver/order/` (GET), `/v5/block_customer`, `restaurants-api5 /v5/audit_logs`.

## Answers to ZS0's questions

| ZS0 step | Answer |
|---|---|
| 1. Write endpoints from the bundle | Found for refund, full refund, charge-the-difference (payments adjustments), credit (create_transaction), due time (`update_time`) and an item-edit call (`/edit`). Tip change, partial refund and cancel are **server-driven actions**: their URL is known in shape (`/v4/orders/{uuid}/adjustments.json`), their fields are not. |
| 2. Payments read with the bridge token | **Waiting on Nick.** Endpoints exist (`findOrderTransactions`, `transactions/balance`, payments GraphQL). Calling or introspecting them needs a Bearer token, which only exists in a signed-in browser tab or on the bridge server. Not done, so whether the bridge user's token is accepted and what a transaction row looks like are unknown. |
| 3. LoadOrder `Order` fields (payments, adjustments, updatedAt) | **Waiting on Nick.** orders-api5 introspection was done in ZA0 without a token (Query = `order(id)` only, no mutations), but the `Order` type's fields weren't listed then, and re-running it from Nick's tab means using his session. Also open: does `totals.total` include an edit and a credit (#3c437f87 Sonic, 11/14). |

## What this unlocks

- **ZS3 (money check): not unlocked.** A payments read exists in the code but hasn't been called once, so the response shape (amounts, statuses, refunds) is unknown. Building the check on a guessed shape would be wrong. Row 37 stays blocked.
- **ZS4 (write-back): not unlocked.** No write endpoint is confirmed, and the tip / partial-refund / cancel field names come from the live order. Even when they are known, the first write is Nick's pilot (brief §4).

## Waiting on Nick (3 read-only checks, then ZS3 can be built)

1. **Payments read, one order.** On Nick's PC, in the signed-in customer-service tab, run `findOrderTransactions` and `transactions/balance` for 2–3 known orders, one already edited (e.g. #3c437f87). Record only field names, statuses and counts. Or say yes to the bridge trying the same read server-side with its own Zuppler user (`ZUPPLER_API_USER`, ZA1); that would also show whether the bridge user can see payments at all.
2. **One v4 order's `actions`.** `GET https://orders-api.zuppler.com/v4/orders/{uuid}` needs no token (ZA0). Keep only `actions[].name/url/method` and form field names, drop everything else (the response carries customer data). That gives the tip, refund and cancel field names for ZS4. Best done server-side by the bridge with that filter, or in Nick's session.
3. **LoadOrder introspection.** List `Order`'s fields on orders-api5 (payments, adjustments, credits, `updatedAt`) and re-read the edited order to see whether `totals.total` includes the edit and any credit.

After 1, ZS3's bridge half can be built. After 2 and 3, ZS4's bridge half can be built behind `zuppler_writeback_mode = 'off'`. The first live write stays Nick's pilot.

## Risks

- Unpublished APIs on a user-session token, as in ZA0. The payments API moves real money; every write in the table above charges or refunds a customer card.
- The `/edit` call might be the start of an edit session that holds or re-prices the cart. Don't call it, even "just to look", until its behaviour is confirmed with Zuppler (Kate / help@zuppler.com).
