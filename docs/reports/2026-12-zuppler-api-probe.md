# Zuppler API probe (ZA0) — 2026-12-01

Brief: `docs/briefs/2026-12-01-zuppler-api-order-feed.md` §ZA0 · QUEUE row 28.
Supersedes the open questions in `2026-10-zuppler-search-probe.md` (MO0).

**Path chosen: A — a Zuppler user-session token works for `/v6/search`.** ZA1 builds sign-in + refresh for a dedicated bridge user.

**Nick STOP before ZA1 can run live:**
1. Create a separate Zuppler user for the bridge (e.g. under order@pfdworks.com) with the same restaurant visibility as your customer-service login.
2. Set `ZUPPLER_API_USER` and `ZUPPLER_API_PASSWORD` in Vercel (premiumorders).

ZA1 code and tests can be written before that. Only the live check waits.

## How this was run

- On Nick's PC, in Chrome ("Browser 1"), in a tab Nick signed into at `customer-service.zuppler.com`. Every call ran from inside that tab using the stored session.
- Results came back as status codes, field names and counts only. **No token, cookie, password or customer data was written to any file, log or this PR.** The token was never copied out of the browser, so `.env.local` / `ZUPPLER_SEARCH_TOKEN` was not used (Nick's rule for this run is stricter than the brief's step 3).
- Auth endpoint paths come from the portal's public JS bundle (`customer-service.zuppler.com/common.js`, `main.js`). That is a static file, fetched without credentials.
- Only PFD restaurant ids 29908 (Bellas) and 29924 (Larry's) were used for the shape, state and timezone checks. One batch-size test also sent 8 ids that aren't PFD's alongside them (see U5). A follow-up test that widened beyond PFD's ids was blocked by Claude Code's permission check and was not retried.
- No writes: no GraphQL mutations, no v4 actions, no refresh-token call (a refresh might rotate Nick's own session).

## Capability table

| Capability | Endpoint | Auth | Works? |
|---|---|---|---|
| Order search (list) | `POST https://orders-api5.zuppler.com/v6/search` | `Authorization: Bearer <oauth_token>` | **Yes** — 200 |
| Order search, no credential | same | none | No — 401 `"Unauthorized"` |
| Order search, raw token / `api-token` header | same | `Authorization: <token>` / `api-token: <token>` | No — browser fetch fails (CORS preflight). Not usable either way: the portal itself sends Bearer |
| Sign in (email + password) | `POST https://users-api5.zuppler.com/v5/get_auth_token` body `{email, password}` | none | Exists (portal bundle). Not called by Claude |
| Sign in (phone OTP) | `POST …/v5/signin/init` `{phone}` → `POST …/v5/signin/confirm` `{phone, code}` | none | Exists (bundle). Not suitable for a bot |
| Refresh | `POST https://users-api5.zuppler.com/v5/refresh_token` body `{refresh_token}` | none | Exists (bundle). **Not called** |
| Load one order | `POST https://orders-api5.zuppler.com/graphql` `order(id)` | none or Bearer | Yes (= today's `fetchZupplerOrder`) |
| GraphQL list/search query | orders-api5 GraphQL | none or Bearer | **No — none exists** (introspection: only `order(id)`) |
| GraphQL mutations | orders-api5 GraphQL | none or Bearer | **None exist** (no Mutation type) |
| Read order v4 | `GET https://orders-api.zuppler.com/v4/orders/{uuid}` | none or Bearer | Yes — 200 both ways |
| Read order v4 on api5 host | `GET https://orders-api5.zuppler.com/v4/orders/{uuid}` | Bearer | No — 400 |
| v4 status actions (`confirm`, `prepare`, …) | `orders-api.zuppler.com/v4/orders/{uuid}/…` | ? | **Not tested** (write) |

The portal sends `Authorization: Bearer <token>` to orders-api5 GraphQL, restaurants-api5 GraphQL and payments-api GraphQL (bundle). The same Bearer worked on `/v6/search`. The headers of the portal's own `/v6/search` request weren't captured: an in-page hook was installed, but the list didn't refetch while it was active.

## Answers U1–U7

| # | Question | Answer |
|---|---|---|
| U1 | Auth header + token type for `/v6/search` | **`Authorization: Bearer <oauth_token>`.** The token is an opaque 43-character string, not a JWT, so there's no `exp`/`iat` to decode. Lifetime comes from fields stored next to it. |
| U1b | How the token is obtained and refreshed | `POST users-api5.zuppler.com/v5/get_auth_token {email, password}`. The portal stores `oauth_token`, `token_expires_at`, `refresh_token` and `refresh_token_expires_at` in `localStorage`. **Access token lifetime: 24 h** (86,260 s left about 2 min after sign-in). **Refresh token lifetime: 30 days.** Refresh is `POST …/v5/refresh_token {refresh_token}`. **Open:** whether a refresh also rotates the refresh token. ZA1 should test that with the bridge's own user, not Nick's. A user flag `passwordless_auth_exists` also exists. The bridge user needs a password login, not OTP. |
| U2 | Response shape + paging | `{ results: [...], pagination: { page, per_page, total } }`. **`pagination.total` is always 0** (seen with 5, 23 and 130 hits), so it can't be trusted. The last page is the first page shorter than `per_page`. Default `per_page` = 20. `per_page: 100` is honoured. Hit fields: `uuid`, `short_uuid`, `state`, `restaurant_id`, `channel_id`, `workflow_id`, `workflow_node_id`, `order_type`, `order_at`, `created_at`, `total`, `payment_type`, `card_type`, `ivr_code`, `order_atom`, `customer_name` (PII). **No `updated_at`**: edits can't be spotted from the hit except by a change in `total`. ZA2's reconcile has to re-load the order (or compare `total` / `workflow_node_id`). |
| U3 | Which states mean "paid, make it" | **Partly open.** 130 orders over 30 days for 29908 + 29924 were **all `state: confirmed`**. `workflow_node_id` values: `feedback` 91, `delivery` 29, `guest` 9, `registered` 1. Workflow 7256 throughout. No `placed`, `hold` or cancelled order appeared, even among 1 future-dated order (it was at `delivery`). So **it is not proven that search shows an order before Shipday accepts it** (the `hold` node). The "fast" win in brief §0.3 is therefore unproven. **It is also not proven that a cancelled order shows as a state rather than dropping out.** Filtering on `state` gives a network-level error (probably an error response without CORS headers). ZA2's shadow mode measures both: "earlier by" minutes vs webhook/email, and what happens to an order cancelled in Zuppler. |
| U4 | Timezone | **UTC.** `order_at` comes back with a `Z`. `created_at` comes back without a suffix but is UTC: `order_at − created_at` is 61–199 min on delivery orders, max 3.3 h, which only makes sense if both are UTC. Request ranges sent as UTC wall-clock without an offset (`YYYY-MM-DDTHH:MM:SS`) matched those results. |
| U5 | Ids per `any_of`, rate limit | **Partly open.** 2 ids and 10 ids → 200 (30–100 ms). 50 and 100 ids → network-level error straight away (≈40 ms; status hidden by CORS). The limit is somewhere between 10 and 50, or larger batches were refused for containing restaurants this user can't see (8 of the test ids weren't PFD's). **ZA1: batch at ≤ 10 ids.** Test larger batches only with PFD's real mapped ids from the server side, where the status code is visible. No 429 seen over ~20 calls in ~10 min. Rate-limit headers weren't readable from the browser. |
| U6 | GraphQL list/search query or mutations | **No.** Introspection, with and without the token: Query = `order(id)` only. No Mutation type. Path B is out. |
| U7 | Token for Orders API v4 | `GET orders-api.zuppler.com/v4/orders/{uuid}` → **200 with or without the token**, so reading needs no auth. The same path on orders-api5 → 400. **v4 actions (writes) not tested.** ZA6 stays gated: it needs one pilot write with Nick's go, on a Willie Mae's test order. |

## Count vs bridge

Not taken. This PC has no `.env.local` / `.env.production.local`, so there are no bridge Supabase vars here. ZA2 shadow mode makes the real comparison.

## What ZA1 / ZA2 need to know (changes to the brief's assumptions)

- **Auth (ZA1):** `get_auth_token` with email + password, then cache `oauth_token` and `token_expires_at`. Refresh at 80% of the 24 h lifetime via `refresh_token`. If refresh fails, sign in again with the password. Store the refresh token encrypted too, and track its 30-day expiry.
- **Paging (ZA1):** `per_page: 100`, stop on a short page. Never trust `pagination.total`. A 10-id batch is the safe default.
- **Edit detection (ZA2):** there's no `updated_at` in the hit. Use a `total` / `workflow_node_id` change, or re-load every order in the reconcile window. At ~4 orders/day per restaurant, a re-load is cheap.
- **Speed (ZA2):** search may only show orders once they reach `confirmed` / `delivery`, which is the same moment the webhook fires. If shadow shows ~0 minutes "earlier by", the API still gives "never miss" (robustness) but not speed. Report that number honestly before flipping live.
- **Cancels (ZA2):** unproven whether they show up as a state. Until shadow proves it, keep the reconcile re-load (`fetchZupplerOrder`) as the cancel detector.

## Risks

- This is a user-session token on an unpublished API. Zuppler can change `/v6/search`, the sign-in route, or the token format without notice. ZA1's single `ZupplerOrderSource` interface, fail-closed checks and the permanent webhook + email paths exist for that.
- The bridge user's restaurant visibility decides what search returns. A restaurant missing from that user's access group is silently absent. ZA4 should flag a mapped restaurant with zero API orders while the webhook or email delivers orders for it.
- Polling load: one search per 10 restaurants per sweep. Back off hard on any error, because CORS-less error responses mean status codes are only visible server-side.
