# Claude Code instruction package — ZX6: Premium answers as a Zuppler delivery provider (DataDreamers-compatible receiver)

Date: 2026-12-09 · Written by Claude (chat) for Nick · Repo: `pfd-order-monitor` (bridge) · QUEUE row 42
Part of Workstream ZX (`docs/briefs/2026-12-08-zx-zuppler-to-crm-cutover.md`). This is the permanent switch.

Nick, 2026-12-09:
> "This is how Shipday gets our orders from Zuppler, and our goal is instead of going to Shipday they go to us, and then we can send them to Shipday."
> "I want the permanent fix, not half and half."

Repo rules (`README.md`, `docs/crm-bridge-contract.md`) win over this brief. On a conflict, stop and say so.

---

## 0. The permanent flow

Zuppler market of type **DataDreamers**, with **Base URL = our bridge** and **Location Key = ours** → Zuppler sends each delivery order to us, and asks us at checkout whether we can deliver → bridge → CRM board → our driver, or Shipday / DoorDash / Uber when the CRM decides → status back to Zuppler (ZX1).

The API poller (ZA) and the webhook stay on as backups. Dedupe makes a second arrival a no-op.

## 1. Ground truth

FACT (Chef → Delivery Services, PFD login, read-only, 2026-12-09):
- Shipday gets PFD's orders through market **827** "Premium Food Delivery - (Shipday)", type ShipDay, holding PFD's Shipday API key.
- Four PFD markets are type **DataDreamers**, for example 340 "Premium Food Delivery - Robco". That type has two editable fields:
  - **Location Key** (required)
  - **Base URL**, placeholder "enter the url for datadreamers api (e.g. https://api.datadr…"; Robco's is set to the old Data Dreamers server's `/api` path.
- The PFD login can **read** markets but **not write** them: `POST rds-api.zuppler.com/v5/delivery_markets` → **401**. Zuppler (Kate/Jerry) creates the markets; Nick's email asks for a TEST market with Base URL `https://pfd-order-monitor.vercel.app/api/zds`.
- Zuppler's RDS Handbook (project research `claude/research/2026-11-23-how-zuppler-sends-orders-to-dsps.md`):
  - Orders "inject into the DataDreamers system".
  - At checkout, Zuppler asks Data Dreamers live whether delivery is available. A wrong vendor or a closed vendor gives "Delivery Unavailable (Error 27)".
  - Each restaurant has a Data Dreamers vendor ID entered in the market's "Assign accounts" tab.

UNKNOWN (ZX6a captures these; never guess):
- The exact paths Zuppler appends to the Base URL; the method and body of each call; how the Location Key is sent (header, query or body); the response Zuppler expects back (status codes, fields).
- Which calls exist beyond "new order" and "availability/quote" (cancel? update? status?).

## 2. Packages (one PR each)

### ZX6a — Capture endpoint (build now; nothing else depends on Zuppler)
1. A catch-all route `app/api/zds/[...path]/route.ts` answering every method.
2. Store each request in a new table `zds_inbound_requests`: received_at, method, full path after `/api/zds`, query keys, header names, content-type, body (jsonb, or text if not JSON), size, and `key_location` (header / query / body / none).
   - **Redaction:** any value equal to the Location Key, or under a key named like `key|token|secret|authorization|password`, is stored as `[redacted]`. Customer phone numbers and emails are also stored redacted. Address and name are kept, because the receiver needs them to map orders. Retention is 14 days.
3. Location Key check:
   - The key comes from the env var `ZDS_LOCATION_KEY` (Nick sets it on the premiumorders team). Look for it in a header, the query and the body, and record where it was found.
   - A request without the right key is still stored, flagged `auth_ok=false`, and answered 401.
4. Answer: until ZX6b knows the format, reply 200 `{"success":true}` to any authenticated request.
   - Set `bridge_settings.zds_capture_reply` to choose between `ok` (default) and `unavailable`. With `unavailable`, Zuppler shows "delivery unavailable" for the TEST market rather than taking an order nobody delivers.
   - Never create an order from a captured request.
5. Admin read: `GET /api/crm/zds/requests?limit=50` (CRM key) returns the stored rows (already redacted), so the format can be read without database access.
6. Health and contract:
   - `/api/health` gains `zds: { requests_24h, last_at, auth_failures_24h }` (numbers only).
   - Contract section "ZDS receiver (capture)", additive.
7. Tests:
   - catch-all on every method and path
   - redaction (the key, tokens, phones, emails)
   - wrong key → 401 and stored
   - reply-mode switch
   - never ingests

### ZX6b — Receiver (after ZX6a has real captures, or Zuppler sends the format)
Build from the captured or documented format only. Write it down first in `docs/reports/2026-12-zds-request-format.md`.
- **New order:**
  - Map it to the order uuid.
  - Ingest through `ingestZupplerOrderByUuid` (LoadOrder fills in anything the request lacks), with `first_seen_via = 'zds'`.
  - Answer exactly what Zuppler expects. Dedupe with the poller and webhook is by uuid, as today.
- **Availability / quote at checkout:**
  - Answer from the CRM: a new CRM endpoint (thin client, CRM key) reporting whether PFD can take a delivery for this restaurant now: drivers on shift and not over a load limit, or outside-courier overflow switched on.
  - Defaults: available if either is true. Quote time = Zuppler's prep time plus a configurable padding (`bridge_settings.zds_padding_min`, default 10).
  - When the CRM can't be reached, answer **available** (never block sales on our own outage) and alarm.
- **Cancel / update:** route into the existing cancel and edit paths. Never print twice.
- **Mode:** `bridge_settings.zds_mode` = off | shadow | live, default shadow.
  - Shadow: answer and record "would ingest", but let the poller do the actual ingest.
  - Live: ingest here first.
- **Alarms** (into ZA4's feed):
  - `zds_auth_failing`: 5 bad-key requests in 10 min. Critical.
  - `zds_silent:<restaurant>`: a restaurant on the CRM market has orders the poller sees but no ZDS request for 45 min. Warning.
  - `zds_availability_fallback`: the CRM check failed and we answered available. Warning.
- **Tests:** each call from the format report, dedupe with poller and webhook, cancel after print, availability rules and fallback, mode gate.

### ZX6c — CRM availability endpoint (prs-crm, small, with ZX6b)
- `GET /api/bridge/delivery-capacity?restaurant=<zuppler id>` (bridge key) → `{ can_deliver, reason, drivers_available, overflow_on }`, built from the board's driver state and `configuredCouriers()` / `courier_auto_overflow`.
- No PII. Page and API share one access predicate (bridge key only). Tests.

## 3. Order of the switch (in the ZX runbook)
1. ZX6a live, then Nick sets `ZDS_LOCATION_KEY` and sends Zuppler the key separately.
2. Zuppler creates the TEST market (Base URL `https://pfd-order-monitor.vercel.app/api/zds`) with one test restaurant. We place test orders, the requests are captured, and ZX6b is built against them.
3. ZX6b in shadow on the TEST market. Then Zuppler creates the live "Premium Food Delivery - (CRM)" market with the same zones and fees as 827.
4. Switch night: Zuppler moves Willie Mae's to it, and the admin flips Willie Mae's to `crm` in the CRM (ZX2) at the same minute. ZX6b goes live for Willie Mae's.
5. Then the rest of the restaurants. Market 827's Shipday key is removed only after every restaurant has moved (Nick's call).

## 4. Nick STOP list
| Step | Why |
|---|---|
| Set `ZDS_LOCATION_KEY` in Vercel (premiumorders team) and send it to Zuppler separately | premiumorders env vars are Nick's; it's a shared secret |
| Send the Zuppler email (TEST market, live market, format, API key) | Zuppler creates the markets; our login can't |
| Switch night | live operations |

## 5. Delivery
PR-only, auto-merge on green CI. Never push main, never `vercel --prod`, never print `.env*` values, tokens or the Location Key. Migrations are sequential (check the folder). No card data. Run ZX6a now. ZX6b waits for real captures or Zuppler's format; it's "waiting on Zuppler", not blocked work. Run mode: unattended.
