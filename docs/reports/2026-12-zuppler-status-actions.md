# Zuppler order status actions (`confirm`, `prepare`, `pickup`, `delivery`) — how they are sent

Date: 2026-12-09 · ZX1 step 1 (brief `docs/briefs/2026-12-08-zx-zuppler-to-crm-cutover.md`).
**No live calls.** Only static, public files were read: the customer-service portal's JS bundle and the public `zuppler-ruby` gem source. Nothing was sent to any Zuppler API.

## Sources

| Source | Version read | How |
|---|---|---|
| `customer-service.zuppler.com/main.js` (+ `common.js`) | build `c4afc23ff57d45269e86` (2026-12-09) | downloaded without credentials, searched as text |
| `github.com/zuppler/zuppler-ruby` `lib/zuppler/order.rb`, `lib/zuppler/model.rb` | `1.1.32`, commit `85f6f88` (2022-03-28) | shallow clone, read |
| Earlier: `docs/reports/2026-12-zuppler-zs0-probe-result.md` §2 | 2026-12-02 | the `links` an unauthenticated `GET /v4/orders/{uuid}` returns |

## The call

| | Value | Source |
|---|---|---|
| Host + path | the order's own link: `https://orders-api.zuppler.com/v4/orders/{uuid}/<action>.json` | portal (follows `links`); zuppler-ruby builds the same path |
| Method | **`PUT`** | portal `executeAction(url, params)` → `api(url, "put", params)`; zuppler-ruby `execute_update` → `put` |
| Body | `{ "sender": "<who>" }`, plus the action's params | portal merges `{ sender: "Customer Service by <name>/<email>" }` into every action; zuppler-ruby sends the non-nil attributes (`sender`, `reason`, `time`, `duration`, `metadata`, `force`) |
| `confirm` extra | `{ "duration": <minutes> }` only when the order is ASAP and staff pick an extra delay (`ConfirmModalForm` → `onSubmit({duration})`, "This time would be added in your due time"); a scheduled order is confirmed with no params | portal |
| Auth | `Authorization: Bearer <token>` (the same user token as `/v6/search`); `Content-Type: application/json` | portal's auth library; zuppler-ruby `Authorization: Bearer <token>` |
| Success | HTTP 2xx **and** `"success": true` in the body; failure detail in `status.code` / `status.message` | zuppler-ruby `v4_success?`, `v4_response_code`; the portal alerts `status.message` |
| Retry | zuppler-ruby retries a `PUT` only when `status.code >= 500` | zuppler-ruby `execute_update` |

### `pickup` vs `picup`

- zuppler-ruby's `pickup` method PUTs **`picup.json`** (`pickup_url` → `"#{resource_url}/picup.json"`).
- The live order's link is **named `pickup`** (ZS0 §2). ZS0 recorded the URL shape as `/v4/orders/{uuid}/<rel>.json` but didn't write down the `pickup` link's literal URL.

So the bridge never builds this URL itself. It reads the order (`GET /v4/orders/{uuid}.json`, which answers without a token), finds the link named after the action that allows `put`, and PUTs **that link's URL**, as the portal does. If Zuppler doesn't offer the action on the order right now (wrong state, already done), the link is missing. The bridge then records `not_offered` and sends nothing.

### What the portal shows

The portal's order screen lists the order's interactive links as buttons, except `self`, `notifications`, `events` and `state`. It labels `confirm`, `cancel`, `touch`, `execute` and `prepare`. `pickup` and `delivery` exist as links (ZS0) but have no label in the portal. The portal doesn't call them; Zuppler's own delivery integrations do.

## Not found / still unknown

- **No real write has been made.** These are unknowns until the first pilot write (Nick's go, brief §4):
  - whether the bridge's Zuppler user may run these actions
  - the exact response body
  - whether `prepare` / `pickup` / `delivery` need any param beyond `sender`
- Whether Workflow 7256 moves on these actions or waits on Shipday for `pickup` / `delivery`. The workflow change is Zuppler's half of the switch (ask #6).
- **`cancel` and `miss` exist on the same pattern. The bridge refuses them** (brief ZX1.2): they are not in the allowed list, and the URL guard rejects them.

## What ZX1 sends

`PUT <the order's link for the action>`, body `{ "sender": "PFD CRM" }` (plus `duration` for `confirm` when the CRM sends `duration_min`), with the bridge user's Bearer token. It counts as sent only on a 2xx where `success` is not `false`. See `lib/zuppler-api/status.ts`.
