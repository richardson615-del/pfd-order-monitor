# Zuppler Order Workflow 7256 ("Premium Food Delivery"): earlier push (ZA8 step 3)

**Status: spec only. Waiting on Nick for Order Workflow edit access.** Nick's Chef
login is view-only (project research `2026-11-28-order-arrival-sweep.md`).
Do not contact Zuppler (Nick, 2026-11-23). Whoever gets edit access makes the
change below in Chef, then ticks the checklist at the bottom.

## Today (observed, view-only)

| State | Entered when | NotifyChannel |
|---|---|---|
| `placed` | customer submits | none |
| `hold` | payment captured | none |
| `Order_received` | `order_time − 2 h` | none |
| `delivery` | Shipday accepts the delivery | **`create order` → the bridge (`/api/ingest/zuppler`)** |
| cancel transitions | cancelled | `cancel` → same URL |

So push fires only after Shipday accepts: roughly 25 min late on #7be85faf, and
up to 2 h+ late for a scheduled order. The API poller (ZA2) sees the order at
`placed`/`hold`.

## Change

1. **Move the push to payment.** Add a `NotifyChannel` action, event `create order`, endpoint
   **exactly the URL today's `delivery` action uses** (repo docs name both premiumorders and
   pfd-order-monitor hosts, so copy it from the existing action, don't retype it), on the transition **`placed → hold`**
   (payment captured). Use the same channel credentials as today's action: the `api-token`
   header carrying `ZUPPLER_WEBHOOK_SECRET`. Copy the existing action's settings; don't type the
   secret anywhere else.
2. **Keep the `delivery` action for one week**, then remove it. During that week the bridge sees
   each order twice. It dedupes on the order uuid (second delivery = `duplicate`, no reprint), and the
   push/pull scoreboard (`GET /api/crm/zuppler-scoreboard`) shows the push arriving earlier.
3. **Edits:** if Chef offers an update/modify event for NotifyChannel, add it to the same endpoint.
   The bridge re-reads the order on any delivery (`ingestZupplerOrderByUuid` diffs and records
   UPDATED, never reprints). If there's no such event, edits keep arriving by API reconcile (ZA5)
   and the "Order Updated" email.
4. **Cancel:** leave the existing cancel action unchanged.

Nothing changes on the bridge for this: the receiver already accepts `create order` at any state.

## Check after the change

- [ ] A test order on a pilot restaurant (Willie Mae's) shows a `webhook_receipts` row within
      seconds of payment, not after Shipday accepts.
- [ ] The scoreboard's "push first" share rises and the median gap shrinks toward 0.
- [ ] No `zuppler_push_silent:<restaurant>` issue opens for restaurants on workflow 7256.
- [ ] After a week with no misses, remove the `delivery`-state `create order` action.

## Rollback

Delete the new `placed → hold` action in Chef. The `delivery` action (kept in step 2) and the
poller keep delivering.
