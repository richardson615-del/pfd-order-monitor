# Square Orders + OAuth: the facts the POS push relies on (read 2026-12-17)

Cited for W2 (`lib/pos/square.ts`). Re-read before changing the push.

- **OAuth hosts:** authorize at `https://connect.squareup.com/oauth2/authorize` (sandbox `connect.squareupsandbox.com`); token at `POST {host}/oauth2/token`. Source: developer.squareup.com/docs/oauth-api/overview.
- **Token lifetime:** access tokens expire after 30 days; code-flow refresh tokens do not expire and stay valid until the app's access is revoked. The authorization code expires after 5 minutes and is single use. Same page. We refresh when under 7 days remain and on a 401.
- **Scopes:** `ORDERS_WRITE`, `ORDERS_READ`, `PAYMENTS_WRITE` (PayOrder / external payment), `MERCHANT_PROFILE_READ` (locations). docs/oauth-api/square-permissions; docs/oauth-api/create-urls-for-square-authorization.
- **Only paid fulfillment orders are visible:** "Orders with fulfillments appear on Square products (such as the Square Dashboard and Point of Sale application) only after they're paid for." docs/orders-api/fulfillments.
- **DELIVERY via the API is invisible to the seller:** "the delivery order you create cannot be accessed by a seller and does not appear in the Square Order Manager." Same page. So every PFD order is a PICKUP fulfillment. `pickup_at` and `recipient.display_name` are the only required pickup fields.
- **One fulfillment per API order.** Same page.
- **External payment:** `CreatePayment` with `source_id: "EXTERNAL"` and `external_details { type: "OTHER", source }`. docs/payments-api/take-payments/external-payments. A $0 external payment does not release the order; pay the full total (Square developer forum, thread 28028).
- **Fee:** orders paid outside Square through the Orders API cost the seller 1% (brief W2). Recorded in `pos_pushes.fee_cents`; PFD charges nothing.
