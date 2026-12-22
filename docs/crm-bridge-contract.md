# CRM bridge contract

Contract version: **2026-12-21.1** (ZP3: "Late orders held for review" - `resend_app` may answer 409 `held_for_review`, issue key `zuppler_late_orders`, `order_unaccepted:<order id>` also covers a late order; `/api/health` `zuppler_api` adds `search_state`, `search_blocked_until`, `search_429_streak`, `late_orders_waiting`, migration 083, additive; 2026-12-09.3 was ZP: `/api/health` `zuppler_api` adds `last_failure_at` / `last_failure_error` (the latest failed poller sweep newer than the last success, redacted, else null), additive; 2026-12-09.2 was ZX6a: "ZDS receiver (capture)" - `ANY /api/zds/...` records every DataDreamers-market request redacted in `zds_inbound_requests` (never an order), `GET /api/crm/zds/requests`, `/api/health` `zds`, migration 080; 2026-12-09.1 was ZX1: "Zuppler status" - `POST /api/crm/orders/:id/zuppler-status` {confirm|prepare|pickup|delivery}, off by default (records `would_send`), issue keys `zuppler_status_failing:<uuid>` / `zuppler_status_down`, migration 079; 2026-12-08.1 was ZQ1: `/api/health` `zuppler_api.quiet`, and `zuppler_poll_stale` allows 15 min during Zuppler quiet hours; 2026-12-05.1 was EF1c: `app_alert_failed` counts live orders only - not completed, not cancelled, inside the tablet's 6 h `STILL_ACTIONABLE_MS`; 2026-12-04.1 was EA1: PFD Partner phones count as an alert device - roster `destinations` may include `"partner_app"`, `restaurant_no_app_device` / `tablet_not_watching` read `app_push_tokens`, `app_alert_failed` title names the oldest order, orders carry `accepted_via` (migration 078); 2026-12-02.2 was ZS4: "Zuppler write-back" - `POST /api/crm/orders/:id/zuppler-edit`, off by default; 2026-12-02.1 was ZS1: "Order changes" - `GET /api/crm/order-changes`, `revision` + `last_change` on order rows, Zuppler item/time changes reach the kitchen; 2026-12-01.4 was ZA9: auto-promote issues + scoreboard `auto_lines`; 2026-12-01.3 was ZA8: Zuppler push queue + `GET /api/crm/zuppler-scoreboard` + `zuppler_push_queue_stuck`; 2026-12-01.2 was ZA4: Zuppler API issue keys + `/api/health` `zuppler_api`; 2026-12-01.1 was ZA2 `arrival.via = "api"`, Zuppler API poller; 2026-11-28.3 was AR2 email arrival times, 2026-11-28.2 AR1 order arrival, 2026-11-28.1 ED3 `update_customer`). Versions are the
date of the change plus a counter for that day. Before ED3 this file carried
no version; every change is additive unless its section says otherwise, and
a bridge older than a change answers its new action with 400
`invalid_action`, which the CRM reads as "not available yet".

Base: `https://pfd-order-monitor.vercel.app`
Auth: `Authorization: Bearer <CRM_WRITE_KEY>` on every route.
Errors: `{ "error": "..." }` with a real status. `503` means the bridge is
misconfigured (key unset, too short, or equal to the read key) — that is a
different problem from `401`, and they are deliberately not conflated.

## Devices

| method | path | body | returns |
|---|---|---|---|
| GET | `/api/crm/devices` | — | `{ devices: [...] }` |
| POST | `/api/crm/devices` | `{ restaurant_id, name, restaurant_name }` | `{ device, device_key, restaurant_created }` |
| POST | `/api/crm/devices/:id` | `{ action, ... }` | varies |
| POST | `/api/crm/devices/:ref/secret` | `{ secret_hash \| null, actor? }` | `{ ok, device_ref, kind, has_secret, bound, created }` — **`:ref` is a tablet's device reference, not a printer id.** See "Tablet device secret (SH1)" |
| GET | `/api/crm/devices/:ref/secret` | — | `{ device_ref, kind, known, has_secret, bound }` — never the hash |

`device_key` is returned **once** and by no read path. Restaurants are
find-or-created, so `restaurant_name` is required — the CRM knows about
venues this database does not.

Device object: `id, name, model, transport, is_active, last_seen_at, online,
created_at, text_scale, effective_text_scale, restaurant {id, name}`.

`online` and `effective_text_scale` are computed server-side so the console
never re-implements the thresholds or the inheritance rule.

Actions: `activate`, `deactivate`, `rename {name}`, `reassign {restaurant_id,
restaurant_name?}`, `test_print`, `set_text_scale {text_scale}`.

`set_text_scale` takes `"normal"`, `"large"`, or `null` to inherit the
restaurant. `null` is a real value here, not an omission.

`test_print` returns `409` on an inactive device: the printer's poll is
rejected while inactive, so the ticket would queue forever and read as a
hardware fault.

## Restaurants

| method | path | body | returns |
|---|---|---|---|
| GET | `/api/crm/restaurants` | — | `{ default_footer_text, latest_shell_version, restaurants: [...] }` |
| GET | `/api/crm/restaurants/:id` | — | `{ latest_shell_version, restaurant }` — one row in exactly the roster's shape; 404 if unknown |
| POST | `/api/crm/restaurants` | `{ crm_restaurant_id, name, zuppler_restaurant_id?, zuppler_ids?, timezone?, app_expected?, display_mode? }` | `{ ok, restaurant_created, warning?, restaurant }` |
| POST | `/api/crm/restaurants/:id/provision` | `{ actor? }` | `{ ok, restaurant, login, printers, destinations, changed }` |
| POST | `/api/crm/restaurants/:id/relink` | `{ crm_restaurant_id, actor? }` | `{ ok, changed, previous_crm_restaurant_id, crm_restaurant_id, warning?, restaurant }` |
| POST | `/api/crm/restaurants/:id/merge` | `{ into, take_crm?, actor? }` | `{ ok, merged_from, moved, restaurant }` |
| POST | `/api/crm/restaurants/:id` | any subset below | `{ ok, conversions?, restaurant }` |
| POST | `/api/crm/restaurants/:id/ticket-preview` | any subset below | **`image/png`** |

`POST /api/crm/restaurants` links an account's Zuppler listings to its
restaurant here, find-or-creating the restaurant by `crm_restaurant_id` the
same way devices do. **Additive and idempotent**: ids not in the list are
left alone (a sync never unmaps), the same list twice changes nothing. The
**first id is the primary** and fills `restaurants.zuppler_restaurant_id`
only when that column is empty — accounting joins on it. Any id already
owned by a different restaurant refuses the whole request with `409` naming
that restaurant; a non-numeric id is `400`. The roster (`GET`) carries
`zuppler_ids: string[]`, primary first, so the console can show which of an
account's listings will route and which will be dropped on arrival.

`POST /api/crm/restaurants/:id/relink` (R1, 2026-09-24) moves this
restaurant's link to **another CRM account** — the bridge half of a CRM
account merge ("Move the bridge link to the survivor"). `:id` is either id;
`crm_restaurant_id` is the new CRM account uuid. It changes **only**
`restaurants.crm_restaurant_id`: the restaurant's own `id`, printers,
tablets, logins, orders, Zuppler ids and settings stay put, because all of
them hang off `restaurants.id`. No table stores a CRM account id per order,
so `GET /api/crm/accounting/orders?restaurant_id=<new id>` returns the
restaurant's orders from before the relink too; the old account id is a
`404` from the next call (nothing is cached by it). **Idempotent** — already
linked to that account → `200 { ok, changed: false }`, no audit row.
Errors carry a `code`: `crm_account_taken` (409 — another restaurant here
already answers to that id, as its CRM account or its own id; the message
names it; two restaurants are never merged), `invalid_crm_restaurant_id`
(400, not a uuid), `restaurant_not_found` (404). Every change writes a
`restaurant_link_audit` row (migration 043: actor, old and new account id,
time); if that write fails the relink stands and the response carries
`warning`. `restaurant` is the roster row shape.

`POST /api/crm/restaurants/:id/merge` (2026-11-19, Matt: El Vaquero's
Zuppler orders and printer were on one restaurant and its CRM phone orders on
a duplicate, so phone orders never printed) moves the duplicate `:id` onto
`into` and switches the duplicate off, in one transaction
(`merge_restaurants`, migrations 064 and 065). Both ids are **either id**. Moves:
Zuppler listings (`into` keeps its primary, takes the duplicate's when it has
none); the CRM link when `take_crm` is true or `into` has none; orders,
renumbered after `into`'s last ticket number; printers, kiosks, tablets'
push tokens, logins, owner phones, inboxes, messages, statements, footer
data, ezCater links, cook-time log and audit rows. One-row-per-restaurant
tables (heartbeat, menu, profile) keep `into`'s row. A row that would clash on
a unique key (same login, phone, inbox) stays with the switched-off duplicate.
The duplicate ends `is_active = false`, renamed "<name> (merged)", with no CRM
link and no Zuppler listing, so it can never answer for either again. Writes a
`restaurant_link_audit` row. `moved` counts what moved. Errors carry a `code`:
`statement_conflict` (409, both have a statement for one period; nothing
changes), `into_inactive` (409), `merge_same_restaurant` (400),
`restaurant_not_found` (404), `invalid_into` / `invalid_take_crm` /
`invalid_body` (400). This is the one deliberate exception to "two
restaurants are never merged" below: it is a person's explicit act on a pair
they chose, never automatic.

`POST /api/crm/restaurants/:id/provision` is the bridge half of **"Go
live on tablet"** as one call: makes the restaurant active, sets
`app_expected`, creates a tablet login if none exists (username = slug of
the restaurant name, `-2`/`-3` on collision — nobody invents one), and
returns `login {username, password?, created}` (the password **only when
newly created**), `printers[]`, `destinations` and `changed[]` (what this
call actually did). **Idempotent** — a second call returns the same state
with `changed: []` — and it **never resets** an existing password: the one
on the wall is the one that works, and `?reveal=` shows it again.

`POST /api/crm/restaurants` (create-or-ensure) also accepts `name` (alias of
`restaurant_name`), a single `zuppler_restaurant_id` (the primary; folded
into `zuppler_ids`), and the settings `timezone`, `app_expected`,
`display_mode`, each validated like the update route. Errors carry a `code`:
`zuppler_id_conflict` (409, the id belongs to another restaurant — the
message names it), `invalid_zuppler_id`, `invalid_timezone`. Sending no
listings is a valid ensure.

Writable fields — send only what changes:

| field | values |
|---|---|
| `footer_text` | string; `""`/`null` clears to the global default |
| `footer_url` | must start `http://` or `https://`; QR target |
| `footer_mode` | `qr_with_text` \| `text_only` \| `image` |
| `design_style` | `classic` \| `bold` \| `editorial` |
| `text_scale` | `normal` \| `large` |
| `logo_image` | base64 or `data:` URL; `null` clears |
| `footer_image` | base64 or `data:` URL; `null` clears |
| `image_mode` | `auto` (default) \| `threshold` \| `dither` |

Images are converted **once, on write**, to 576px monochrome. The print path
does no image work. The response carries `conversions` describing what the
server did:

```json
{ "conversions": { "logo_image": {
    "width": 576, "height": 136, "mode": "threshold",
    "reason": "auto: line art detected, hard threshold",
    "stored_bytes": 2697 } } }
```

`auto` measures how much of the image sits in the middle of the tonal range:
line art is strongly bimodal and gets a hard threshold, continuous tone gets
dithered. Getting this backwards is very visible — dithered line art speckles,
thresholded photographs turn to mud — so the reason is reported rather than
left to be guessed at.

The roster returns `has_logo`, `logo_bytes`, `has_footer_image` rather than
the image data: a list view that shipped every logo would be megabytes.

### Ticket preview

`POST /api/crm/restaurants/:id/ticket-preview` returns a **PNG of a sample
ticket**, 576px wide, and writes nothing. Any writable field above may be
sent to preview a change before saving; anything omitted uses the saved
value. `order_type: "delivery"` previews the delivery layout.

It runs the same header and footer renderer the printer receives, and draws
the body to the printer's own metrics — 48 columns across 576 dots,
double-height meaning taller and never wider. A preview that people trust and
that quietly differs from the paper is worse than no preview.

`test_print` remains the physical confirmation after saving.

## Destinations (printer, tablet, or both)

An order reaches a restaurant on paper, on a screen, or both. These are two
destinations for one order, not two kinds of order.

Paper is an either/or — `print_method` picks an Epson or an email to a PC
running AEM, which are two ways of producing the same ticket. The tablet is
independent of that choice.

Writable on `POST /api/crm/restaurants/:id`:

| field | values |
|---|---|
| `app_expected` | `true` \| `false` — is this site meant to watch orders on the tablet? |
| `display_mode` | `kitchen` \| `standard` — which look their tablet renders |
| `timezone` | IANA zone (`America/New_York`) the tablet clock shows, or `null` for the device's own time. 400 for a name Intl cannot render. Presentation only (migration 032) |
| `prep_minutes` | whole minutes the tablet counts down from **Accept** (I3, 2026-09-17, migration 040). Integer 1–180; default 25; 400 `invalid_prep_minutes` otherwise. Never null. Send `actor` (the CRM user) beside it: a change writes a `cook_time_log` row (BT1) |

`GET /api/crm/restaurants` adds:

| field | meaning |
|---|---|
| `app_expected` | as above |
| `timezone` | as above, `null` when never set |
| `prep_minutes` | as above; always a number (25 unless the CRM set it) |
| `busy` | the boost in force (BT1), `{ minutes, started_at, until, started_by }`, or `null` |
| `accept_minutes` | what Accept pre-selects now: `prep_minutes` + the boost, at most 180 |
| `cook_limits` | the kitchen's limits, `{ max_boost_minutes, max_length_minutes, band_min, band_max }`, overrides already applied |
| `zuppler_ids` | every Zuppler listing this restaurant routes, primary first |
| `tablet` | the tablet's state from its own heartbeat — see below |
| `has_active_printer` | whether an active print device exists — a fact, not an intention |
| `destinations` | `["printer"]`, `["app"]`, `["printer","app"]`, `["email","app"]`, or `[]` — plus `"partner_app"` last when `partner_app.phones > 0` (EA1, 2026-12-04), e.g. `["app","partner_app"]` or `["partner_app"]`. Ignore values you do not know |
| `partner_app` | PFD Partner phone app (2026-10-28): `{ owner_phones, phones, ios, android }`. `owner_phones` = cells on file that may sign in (app_owner_phones); `phones` = phones signed in with alerts on (app_push_tokens), which every new order rings. Counts only, never numbers |

### The tablet object

Every field is nullable and **`null` means "no data", never a guess** — the
CRM must not infer one field from another, and must not compute `online`
itself.

```json
"tablet": {
  "expected": true,             // = app_expected: is this site meant to watch the tablet?
  "last_seen_at": "…|null",     // dashboard_heartbeats.last_seen_at; null = no screen has ever checked in
  "online": true,               // server-computed: last_seen_at within 5 min (TABLET_ONLINE_WITHIN_MS)
  "push_subscribed": true|null, // the last heartbeat's own report; null = it did not say (older client, no row)
  "alert_state": "hidden|ask|blocked|unsupported|null", // WHY it cannot ring, from the same heartbeat (037); null = it did not say
  "alert_reason": "perm_default|perm_denied|sub_absent|sub_read_failed|record_failed|unsupported|null", // why, at the last beat (047); null = nothing wrong / not said
  "alert_raised_at": "…|null",  // when the alert gate last went up on that screen (047); null = never reported
  "alert_raised_reason": "…|null", // alert_reason at that moment; same codes
  "sound_ok": true|false|null,  // can the screen's order SOUND play (068, HP1)? false = it is showing "Tap to turn on order sound"; null = it did not say
  "push_subscriptions": 2,      // live push_subscriptions rows for this restaurant
  "shell_version": 4|null,      // Android shell appVersionCode from the last heartbeat; null = it did not say
  "display_mode": "kitchen",    // as above
  "user_agent": "…|null",       // roughly which device; not identity
  "device_ref": "R8YL42BJPSB|aid:…|null", // the kiosk unit bound to this restaurant (kiosk_devices, I1): Hexnode serial or aid:<ANDROID_ID>; null = no binding pushed
  "device_seen_at": "…|null",   // when that unit last bootstrapped; null = never / no binding
  "device_model": "…|null",     // what it said it was on bootstrap; not identity
  "device_count": 1             // units bound here; 2 = a store that runs two (device_ref is the most recently seen)
}
```

The same object, built by the same code (`lib/crm-roster.ts`), is on the
roster, on `GET /api/crm/restaurants/:id`, and on every issue in the
issues feed that names a restaurant — so a ticket, a partner page and the
Devices console cannot disagree about one tablet.

The list response also carries a top-level **`latest_shell_version`**: the
oldest shell the office is happy with (`MIN_SHELL_VERSION` on the bridge), or
`null` when none is set. A `tablet.shell_version` below it is a tablet the
MDM still needs to update; the tablet itself shows an amber line and asks the
restaurant for nothing.

`alert_state` is the tablet's own alert gate: `hidden` = alerts on; `ask` =
waiting for the one first-run tap; `unsupported` = no Push API (a plain
browser, not the shell); **`blocked`** = the notification permission is
denied. On a Hexnode kiosk that permission is granted by policy (App
Permissions → Premium → Send push notifications: Allow), so `blocked` means
the policy is missing or was changed — the tablet shows "Alerts are off on
this tablet — call Premium", and the fix is in the Hexnode console, never at
the store. The CRM should label it **Alerts blocked (MDM policy)**, distinct
from "Alerts off" (`push_subscribed=false` with any other state).

`alert_reason`, `alert_raised_at`, `alert_raised_reason` (added 2026-10-03,
bridge migration 047, Workstream AG; additive — an older bridge omits them)
say **why**. `perm_default` = never allowed (or the app lost the permission);
`perm_denied` = blocked; `sub_absent` = allowed, but the browser could not
make a push subscription; `unsupported` = no Push API. Two codes arrive with
`alert_state: "hidden"` on purpose — `sub_read_failed` (the browser could not
be asked) and `record_failed` (the bridge refused the record) — the tablet
keeps showing orders and `push_subscribed` is `false`, so label them
**Alerts unconfirmed**, not "Alerts off". `alert_raised_at` +
`alert_raised_reason` are the last time the full-screen gate went up and
why: a tablet whose gate keeps coming back shows a recent raise with
`alert_state: "hidden"`. Read `user_agent` beside them — `SamsungBrowser` or
`; wv)` means the app is not running on Chrome, and the fix is at the tablet
(set Chrome as the default browser), not in Hexnode.

`sound_ok` (added 2026-11-27, bridge migration 068, HP1, Tickets #1909 /
#1078; additive — an older bridge omits it, and a CRM that does not know it
ignores it) is the other half of "will it ring": whether the screen's
browser will **play the chime**. A browser will not start audio until
somebody touches the page, and can switch it off again later (most often on
a tablet running the order screen in plain Chrome rather than the Hexnode
shell). `false` = the screen is showing a full-width **"Tap to turn on order
sound"** bar and new orders are silent until somebody at the store taps it;
`true` = the chime will sound; `null` = it did not say (an older screen, or
its first beat before the check answered). It is **not** a new `alert_state`
value on purpose: `alert_state` keeps exactly its four values, the two are
independent (a tablet can be `blocked` and silent), and the fix is different
— `sound_ok: false` is fixed by one tap at the store, never in Hexnode.
Label it **Sound off — tap the screen**; it does not change `online` or
`push_subscribed`.

Two liveness signals exist and mean different things: this heartbeat is
"the app is open and talking to us" (2-minute cadence, primary); an MDM's
last-seen is "the device is reachable". Both online but heartbeat quiet means
the app is not running.

**Read `destinations`, don't re-derive it.** It is the same function the ingest
path uses, so the console cannot disagree with where orders actually go.

The three configurations in use:

| Setup | `print_method` | active device | `app_expected` | `destinations` |
|---|---|---|---|---|
| Printer only | `printer` | yes | false | `["printer"]` |
| Printer + tablet | `printer` | yes | true | `["printer","app"]` |
| Tablet only | `printer` | no | true | `["app"]` |

**EA1 (2026-12-04): `"partner_app"`.** On the roster (`GET /api/crm/restaurants`)
`destinations` gains `"partner_app"`, always last, when at least one PFD Partner
phone is signed in with alerts on (`partner_app.phones > 0`): every new order
rings those phones (`deliverToApp`), so it is a place the restaurant hears about
an order. A restaurant with only a phone reads `["partner_app"]`, not `[]`.
`"app"` still means only `app_expected` - it does **not** prove anything can
ring; read `tablet` and `partner_app` for that. The per-order `destinations` on
the orders feed and the provision/PATCH responses are unchanged (paper + app).

Note the third row: a tablet-only site still reads `print_method: "printer"`,
because that column says *which* paper route, not *whether* there is one. What
makes it tablet-only is having no device.

`destinations: []` means orders will be recorded and nobody at the restaurant
will be told. A write that produces it returns a **`warning`**, not an error —
it is the normal state halfway through onboarding, before the printer is
registered — so surface the warning rather than treating it as a failure.

`app_expected` does **not** switch push on. Push already fires wherever a
subscription exists. What the flag declares is that this restaurant is *meant*
to be watching the tablet, which is what earns a `print_jobs` row per order and
brings the app health checks into play. Someone still has to tap **Enable
notifications** once on the device.

### Monitoring

`app_alert_failed` is **critical**: an order reached no device - no tablet and
no PFD Partner phone (a pushed phone counts as reached, since 2026-10-28) - and
nobody at the restaurant has been told the order exists. Title (EA1):
`"N order(s) never alerted - oldest #X at Y"`, the same order the detail names. **EF1c (2026-12-05):** only orders still live count - not `completed`, not `cancelled`, and received inside the tablet's own 6-hour window (`STILL_ACTIONABLE_MS`, the rule `order_unaccepted` uses). A missed alert on a finished or dead order is history, so it drops out of N and the issue resolves when none are left. It is never softened by what
the printer did — these are independent channels, each alerted on its own
terms, and a site running both must not get a quieter alert than a tablet-only
one. `restaurant_no_app_device` is a warning: `app_expected` is on but no tablet
has notifications on **and** no PFD Partner phone is signed in (EA1: a row in
`app_push_tokens` is an alert device), so nothing can alert.

`tablet_not_watching:<restaurant>` (EA1): the PFD Partner app sends no
heartbeat, so a closed tablet is judged with the phone in mind:

- an order in the window acknowledged in PFD Partner or by GOT IT on a box
  (`accepted_via` `partner_app` / `box`) means someone is watching: no issue;
- otherwise, with a phone signed in: **warning**, same key, title
  `"Tablet closed - PFD Partner phone still ringing (N): <name>"`;
- otherwise (no phone): **critical** `"Nobody watching the tablet: <name>"`, as before.

### The issues feed (E2)

`GET /api/crm/issues[?since=<iso>]` → `{ checked_at, since, counts, issues[], resolved[] }`.

Each issue: `key` (deterministic — the same problem always has the same
key, so the CRM can open one ticket per key and never two), `severity`,
`title`, `detail`, `restaurant_id` / `crm_restaurant_id` / `device_id`
(null for a fleet-wide issue such as a webhook or a cron), `first_seen_at`
and `notified_at` (from the five-minute monitor's `monitor_alerts` record —
**null until that run has stamped a brand-new issue**, so treat null as
"just now"). `resolved[]` lists keys the monitor closed in the last 24 h
(or since `since`) with `resolved_at`; resolution is observed by the
monitor run, never by this call, so two polls cannot disagree. `since`
narrows both lists to what changed after it; unstamped issues are always
included.

Since 2026-09-16 every issue that names a restaurant also carries that
restaurant's **`timezone`** (so a ticket can say "arrived 6:12 PM their
time") and its **`tablet`** object — the one documented above, identical
to the roster's — so the ticket can show last heartbeat, shell version,
`alert_state` and which unit (`device_ref`) without a second call. Both
are `null` on a fleet-wide issue (webhook, cron), never on a restaurant
one.
**Zuppler API issues (ZA4, 2026-12-01; additive).** The Zuppler API poller
(ZA2) watches itself through this same feed. Fleet-wide ones carry
`restaurant_id: null`:

- `zuppler_api_auth_failing` (critical): the bridge's Zuppler sign-in or
  token refresh failed 3 runs in a row; "Zuppler API login broken; orders
  falling back to webhook/email".
- `zuppler_poll_stale` (critical): the poller is `live` and no search has
  succeeded for 5 minutes (ZQ1, 2026-12-08: 15 minutes - 3 x
  `zuppler_quiet_poll_every_min` - during Zuppler quiet hours, 23:00-06:00
  America/Chicago by default, when the poller searches every 5th minute).
- `zuppler_search_shape_changed` (critical): the newest search failed closed
  on a response shape the bridge doesn't recognise; nothing was ingested from
  it.
- `order_missed_by_api:<uuid>` (warning, on the order's restaurant): the
  webhook or email created this Zuppler order and a successful full reconcile
  ran after it without ever seeing it. The order itself is fine; the poller
  has a gap. At most 10 at a time.
- `zuppler_push_silent:<restaurant id>` (warning, on that restaurant):
  Zuppler's API showed at least 2 of the restaurant's orders 45 min-2 h ago,
  and Zuppler's webhook delivered none of them. Only restaurants with 20 or
  more Zuppler orders in 28 days. (The brief's `zuppler_channel_silent`,
  renamed by ZA8.)

- ZX1 (2026-12-09, only while `zuppler_status_mode` isn't off):
  `zuppler_status_failing:<uuid>` (warning, on the order's restaurant) - 3
  failed tries to send an order status to Zuppler for one order;
  `zuppler_status_down` (critical, fleet-wide) - every status write failed
  for 15 minutes. See "Zuppler status".

- `zuppler_push_queue_stuck` (critical, ZA8): a Zuppler webhook delivery the
  receiver queued (async push mode) has waited more than 3 minutes for the
  push worker.

- ZA9 auto-promote (warning, fleet-wide, each for 24 h after the change):
  `zuppler_auto_poll_live` (the poller went shadow → live by itself after
  the clean shadow window), `zuppler_auto_push_async` (webhook sync →
  async), `zuppler_auto_push_rollback` (back to sync because the push queue
  stuck), and `zuppler_shadow_not_clean` (shadow missed orders the
  webhook/email had, up to 8 short uuids; the poller stays in shadow and
  re-checks hourly; only while still in shadow). `bridge_settings
  .zuppler_auto_promote = 'off'` turns ZA9 off.

**Push vs pull scoreboard (ZA8, 2026-12-01; additive).**
`GET /api/crm/zuppler-scoreboard[?hours=24]` (CRM key, `hours` clamped to
1–168) returns `{ checked_at, hours, poll_mode, push_mode, orders,
push_first, pull_first, other_first, both_seen, median_gap_s, line }`. The
counts cover every Zuppler order created in the window:
- "push" = the earliest webhook receipt for the order that was accepted;
- "pull" = the poller's first sighting;
- `other_first` = neither saw it (email or sweep only);
- `median_gap_s` = the median of push − pull seconds over orders both saw;
  positive means pull was earlier.

Since ZA9 it also carries `auto_lines[]`: the automatic mode changes of the
last 24 h, newest first, one sentence each (e.g. "Zuppler API poller went
live automatically: 14 orders, 0 missed, median earlier by 11.5 min.").
`line` is ready for the Daily brief, e.g. "Zuppler push vs pull (24 h): 120
orders - push first 12%, pull first 85%, email/other 3%; median gap 14 min
(pull earlier)." Counts only, never a customer.

**Async webhook (ZA8).** With `bridge_settings.zuppler_push_mode = 'async'`,
`POST /api/ingest/zuppler` verifies a signed delivery, queues it and answers
`200 { ok, status: "queued", queueId }` at once. It makes no Zuppler call in
the request. `/api/zuppler/push-worker` ingests it within seconds and writes
its `webhook_receipts` row stamped with the delivery's arrival time. So the
issues feed and arrival data look the same as in sync mode (the default,
which ingests in the request).

`GET /api/health` also carries `zuppler_api`:
`{ mode, configured, last_success_at, lag_seconds, token_expires_in_s, quiet, last_failure_at, last_failure_error }`
(`null` when the database can't be read). `quiet` (boolean, ZQ1 2026-12-08,
additive) is true when this minute is inside Zuppler quiet hours and no open
Zuppler order is due from 1 h ago to 3 h ahead, so the poller is searching
every 5th minute instead of every minute. It is informational and never
one of the 503 `checks`. `last_failure_at` / `last_failure_error` (ZP
2026-12-09, additive): the latest failed poller sweep that is newer than the
last success - its time and redacted reason, the same text as
`zuppler_poll_runs.error` (e.g. `http 429: ...`, `auth: ...`), capped at 200
characters; both `null` when the latest sweep succeeded. Never a token or an
order. ZP3 (2026-12-21, additive): `search_state` is `"ok"` or `"cooling down
until <ISO time>"` while the poller leaves Zuppler's search alone after a 429,
`search_blocked_until` that time or `null`, `search_429_streak` how many runs
in a row ended in a 429; all three `null` before migration 083.
`late_orders_waiting` counts the orders held for review (below).

**Late orders held for review (ZP3, 2026-12-21; additive).** When the API
poller first finds an order more than 90 minutes after it was placed
(`bridge_settings.zuppler_late_order_minutes`; `0` = off), the order is stored
but goes nowhere: no paper, PC email, POS, tablet or app alert, and it is not on
the tablet, Partner app or order box. An order whose normal kitchen time (due
minus 60 / 90 / 120 min) is still ahead is not late; it is held and released like
any advance order. The webhook and the order email are unchanged. On the orders
feed such an order has `print.state` `"none"` and no app delivery. In the issues
feed:

- `order_unaccepted:<order id>` (critical, on its restaurant; title "Late order
  NOT sent to the kitchen: ..."): due less than 2 h ago or still ahead. At most
  10 at a time. The same key as an unopened order, so the CRM's ticket for
  dispatch needs no change.
- `zuppler_late_orders` (warning, fleet-wide): the rest, in one issue.

Both last until the order is sent, completed or cancelled, or for 3 days.
`resend` and `send_to_kitchen` send it and end the hold. `reprint` prints the
paper only. `resend_app` answers 409 `held_for_review`, because the CRM's agents
press it by themselves.

Ticket issues — `job_stuck:<job id>` (queued, claimed **or held** past ten
minutes) and `job_failed:<job id>` — carry an **`order`** object since
2026-09-16: `{ id, order_number, received_at, age_minutes, customer_name,
total, queued_by }` (`queued_by` = `ingest | test | login_print |
reprint:<actor>`, null for rows older than bridge migration 038). `id`
(added 2026-09-25) is the bridge's order id — the one
`POST /api/crm/orders/:id/actions` takes — so the CRM can reprint the
order a failed job was for; additive, a pre-2026-09-25 bridge omits it. Every
other issue carries `order: null`. Their titles lead with the printer's
reason in plain English — **"Printer is out of paper: order 1196"**,
"Printer cover is open", "Printer offline" — never an ePOS code; the code
stays in parentheses at the end of `detail` for whoever reads the log.

What the bridge no longer does, so the CRM never sees it: an order older
than **`PRINT_MAX_AGE_HOURS`** (default 4) is *expired* at the moment it
would have gone to paper — never printed, never `job_stuck`, never
`job_failed` — unless Print was pressed for it in the last ten minutes,
and then it prints once with no retry loop. Out of paper / cover open
*holds* the job for the printer's next polls (up to an hour) instead of
burning three attempts in fifteen seconds; a held job surfaces as
`job_stuck` with the reason after ten minutes and as `job_failed` ("…for
over an hour") after sixty.

`order_unaccepted:<order id>` is **critical** and per order (2026-09-15): a
customer order on a tablet restaurant that nobody has **opened** three
minutes after it arrived. Never for a test order (no customer is waiting),
never past the six-hour chime window. The key keeps its name; since
2026-09-16 there is no Accept button on the tablet — opening the ticket is
the acknowledgement and stamps `accepted_at`, which is what clears this.
The monitor runs every minute.

### Restaurant logins

```
GET    /api/crm/restaurants/:id/logins
POST   /api/crm/restaurants/:id/logins    { username, actor? }
PATCH  /api/crm/restaurants/:id/logins    { username, actor? }
```

Who can sign in to a restaurant's tablet, and the two writes that change it.

A `password` the CRM sends (POST, PATCH, and `logins/print` with a new one) must be **at least 12 characters**
(`MIN_TABLET_PASSWORD_LENGTH`, SH3b); shorter is `400 password must be at least 12 characters`. Leave it out and the
bridge makes one up (14 characters). Before SH3b the floor was 8.
Without these, onboarding a restaurant was four things in the CRM and a jump
to a different system for the fifth.

Restaurants sign in with a **username and password**, not an emailed link: a
kitchen tablet is shared, runs locked to one app, and has no inbox anybody is
watching. Supabase needs an email, so one is derived from the username and
receives nothing.

Both writes return the password. Since **migration 026** it is also stored, and
can be shown again: `GET /api/crm/restaurants/:id/logins?reveal=<username>`,
with the actor in an `x-crm-actor` header because a GET has no body, audited as
`password_shown`. That reversed the original write-once design deliberately —
no reset email can reach a derived address, so a password nobody can look up
means a reset every time a tablet is replaced, which is a phone call during
service. A login created *before* 026 has only Supabase's hash: `has_password`
is false for those and reveal answers `409`.

(This paragraph used to end "Nothing retrieves it afterwards", which stopped
being true the day 026 landed.)

| field | meaning |
|---|---|
| `username` | lowercase, 2-31 chars, letters/digits/`.`/`-`/`_`. Normalised, so case and stray spaces cannot make a second account |
| `actor` | who asked. The bridge authenticates with one shared key and cannot know; an absent actor is recorded as null, never guessed |
| `is_email_login` | on GET: true for an older account with a real address rather than a username |

**Every write is audited** (migration 023), the same judgement migration 015
made about printer device keys. The audit never stores the password - it
records that a change happened and who made it, not the credential.

A `PATCH` only touches a login belonging to **that** restaurant. `409` on a
username already taken. A reset says plainly that a tablet already signed in
stays signed in until its session ends - resetting does not rescue a tablet
that is currently stuck.

### Print a login on the restaurant's own printer

```
POST /api/crm/restaurants/:id/logins/print
  { username, mode: "existing" | "reset", device_id?, actor, include_setup_steps? }
```

Queues a ticket on that restaurant's Epson carrying the app address, the
username, the password and the four setup steps.

The gap this closes is a **channel**, not a feature. The CRM could already
create a login, reset one and show the password on screen — and then somebody
had to get it to the restaurant, in practice by reading it down the phone to a
kitchen during service. This puts it on the printer already standing in that
kitchen, so the person who has to type it is the person holding it.

`mode: "existing"` prints the stored password and changes nothing.
`mode: "reset"` rotates it first and the ticket says on its face that it is a
new one. `include_setup_steps` defaults to true.

**No order row is written.** `test_print` creates one deliberately; a
credential must not. An `orders` row shows on the restaurant's own screens, is
counted by the health checks, and is kept out of accounting by exactly one
`.neq("source","test")` filter — one forgotten filter away from a password in a
statement. Instead, migration **029** lets a `print_jobs` row carry a
`document`: ticket lines composed by the bridge, rendered by the same renderer,
with no order behind them. The ticket therefore carries **none** of the
restaurant's branding — no logo header, no "scan to order again" QR under the
password.

The device is chosen **before** the password is touched. Rotating and then
finding nowhere to print would leave a restaurant locked out with the only copy
of the new password on a screen in another state.

| status | `code` | meaning |
|---|---|---|
| `200` | — | `{ job_id, device {id,name}, username, mode, printed_at, device_last_seen_at, other_active_printers? }` |
| `404` | `login_not_found` | that username is not a login for this restaurant |
| `409` | `password_unavailable` | created before 026, so there is nothing to print. `resettable: true` — offer `mode: "reset"` |
| `409` | `no_active_printer` | this restaurant has no active printer |
| `400` | `device_not_for_restaurant` | the `device_id` given belongs elsewhere, or does not exist |
| `400` | `device_inactive` | that printer's poll is rejected while inactive, so the job would queue forever |
| `409` | `printer_not_supported` | that device prints through the on-site agent, which renders orders only |

An **offline** printer is not refused. The job queues and prints on the next
poll, which is the normal case: the usual reason to print a login is that
somebody is at the restaurant plugging the thing in. `device_last_seen_at` is
returned so the CRM can say so rather than implying it has already printed.

With no `device_id`, the bridge picks the restaurant's active printer, most
recently seen first, and returns `other_active_printers` when there was more
than one — so a console can offer the choice rather than trusting the guess.

Every print is audited as `password_printed`, and a `reset` audits
`password_reset` as well.

### Test order to the tablet

```
POST /api/crm/restaurants/:id/test-order
```

Sends a test order to the restaurant's TABLET: the screen lights up, chimes,
and the order can be opened and marked Done like any other. The only way to know
a newly installed tablet works before a customer finds out it does not.

**Sends to BOTH destinations** since 2026-09-14 (Nick): the tablet chimes and
the restaurant's printer gets the ticket.

It used to print nothing, so a tablet test could not put a fake order on the
spike in a working kitchen. What that missed is when the button is actually
pressed - during setup, in front of the equipment, wanting to know both halves
work. A restaurant receives orders on paper and on a screen; a test that proves
only one of them leaves the other to be discovered the first time it matters.

Safe to point at a live restaurant: the order is `source: 'test'` and says it
is not real in three places - a `TEST-` order number, the item name, and the
note.

`printers_queued` and `printers` report the paper half; `print_note` says why
paper did NOT go out when it did not, so an email restaurant cannot look
identical to a broken printer.

| status | meaning |
|---|---|
| `200 { ok: true, devices_reached }` | The tablet should be chiming |
| `409` | **Nowhere at all to receive** — no notifications enabled *and* no active printer. Checked before an order is written. It is no longer "no subscription": that would block the printer half at every site whose tablet is not set up yet, which is the set of sites being set up |
| `502` | The order was created and reached **nothing** — no device took the push *and* no printer took the job. A successful print is not reported as a failure because the tablet did not answer |

It works **before** `app_expected` is turned on, and returns a `warning` saying
so. That order matters: prove the tablet chimes first, then turn
`app_expected` on. Reversed, every order raises a critical `app_alert_failed`
until somebody enables notifications.

The tablet's own first-run Ready screen has a **Send me a test order**
button that sends the identical order (`lib/test-order.ts`, via the tablet's
session at `POST /api/dashboard/test-order`). Two buttons, one order.

### Link a tablet that has no session (I1.5)

```
POST /api/crm/tablets/link
{ "code": "123456", "restaurant_id": "<uuid>", "actor": "nick@pfdworks.com" }
```

A tablet with a network and no valid session — never bound, or its session
was lost — shows a six-digit code and "Call Premium". Nobody types a
credential on a tablet, ever (Nick, 2026-09-16). The office enters the code
here against the restaurant, and the bridge mints a session for that exact
device: the restaurant's tablet login (found or created by the same rule
provisioning uses — never a second login, never a reset password) gets a
server-side magic link whose hash the tablet collects once and verifies in
the browser. The office never sees the token; the tablet picks it up within
five seconds and shows the restaurant's orders.

`restaurant_id` is the bridge restaurant id (== CRM `accounts.id`).

Refusals carry `code` and a human `error`, the same shape as the login-print
endpoint, so the CRM can show the sentence to the person on the phone:

| status | `code` | meaning |
|---|---|---|
| `200 { ok, restaurant: {id, name}, login: {username, created}, note }` | | Linked. `created: true` means this call made the login |
| `400` | | Code not six digits, or no `restaurant_id` |
| `404` | `code_not_found` | No tablet is showing that code — ask them to read it again |
| `404` | `restaurant_not_found` | |
| `409` | `code_already_linked` | Somebody linked it already; the tablet should be showing orders |
| `410` | `code_expired` | Codes live 30 minutes. The tablet shows a new one — ask for it |
| `502` | | Auth did not return a usable link. Nothing was changed |

The CRM side: **Devices → Tablets → Link tablet**, code + restaurant. Full
flow and the two public kiosk routes the tablet uses: `docs/kiosk.md`.

### Bind tablets to restaurants (I1, 1b)

```
POST /api/crm/tablets/bind
{ "device_ref": "R52X30ABCDE", "restaurant_id": "<uuid>|null", "model": "Galaxy Tab A9", "actor": "…" }
{ "bindings": [ { "device_ref": …, "restaurant_id": … }, … ], "actor": "…" }
```

`restaurant_id` may be the CRM's account id or the bridge's own uuid — the
bridge resolves either (Standing rules). Until 2026-09-17 only the bridge's
uuid was accepted, so every push from the CRM's inventory (which holds
`accounts.id`) came back in `unknown_restaurants` and no tablet could bind.

**The CRM owns tablet assignment and pushes it here.** A tablet boots with a
device reference on its start URL — the serial Hexnode set through managed
app configuration, or `aid:<ANDROID_ID>` when there is none — and asks the
bridge whose it is; the bridge answers from this map and mints a session
for that restaurant's tablet login. Send one entry on assign and unassign
(`restaurant_id: null` unbinds), and the whole current map after every
MDM sync; the bridge upserts either way. `restaurant_id` is the bridge
restaurant id (== CRM `accounts.id`). Up to 2000 per call.

| status | meaning |
|---|---|
| `200 { ok, bound, unbound, unknown_restaurants: [], secrets_cleared }` | Landed. A `restaurant_id` the bridge does not know is skipped and named. `secrets_cleared` (added with SH1) = how many `aid:` tablets lost their device secret because this push moved or unassigned them; see "Tablet device secret" |
| `400` | No usable bindings — every entry needs a reference matching `[A-Za-z0-9:._-]{4,128}` |

```
GET /api/crm/tablets/unbound
→ { devices: [ { device_ref, kind: "managed"|"android_id", model, user_agent, first_seen_at, last_seen_at } ] }
```

Tablets that have bootstrapped in the last 7 days and are assigned to
nobody: the **"New tablet seen 2 min ago · model · Assign to…"** rows on the
Tablets page. `kind` says where the reference came from; `model` is what
the tablet said about itself, never identity. Assigning one = bind.

### Tablet device secret (SH1 / Z-02, migration 067)

A device reference is not a secret: the serial is printed on the tablet and
shown in the CRM, and `POST /api/kiosk/bootstrap` is unauthenticated. So a
tablet also holds a **device secret**, and the bridge keeps only its sha256
(`kiosk_devices.secret_hash`). Bootstrap now takes `{ device, secret? }`:

| row | `KIOSK_REQUIRE_SECRET` off (default) | `KIOSK_REQUIRE_SECRET=1` |
|---|---|---|
| has a `secret_hash` | session only if `sha256(secret)` matches; otherwise `unbound` | same |
| no `secret_hash` | as before: the reference alone is enough | `unbound` — cannot bootstrap |

`unbound` and "asked again too soon" are now the same reply body
(`{ status: "unbound", poll_every_ms }`), so a caller without the secret
cannot tell a live serial from an unknown one. A tablet answered `unbound`
stays on its link-code screen; linking by code still works and needs no
secret.

**Where a secret comes from**

- **`aid:` tablets** — issued by the bridge when the tablet collects a link
  code, if that reference is already bound to the restaurant the code was
  linked to. The tablet keeps it in its own storage. Nothing for the CRM to do.
- **Hexnode serials** — the CRM generates it and tells the bridge only the hash:

```
POST /api/crm/devices/:ref/secret
{ "secret_hash": "<64 lowercase hex = sha256 of the secret's text>", "actor": "nick@pfdworks.com" }
{ "secret_hash": null, "actor": "…" }        // clear
→ { "ok": true, "device_ref": "R52X30ABCDE", "kind": "managed"|"android_id", "has_secret": true, "bound": true, "created": false }

GET /api/crm/devices/:ref/secret
→ { "device_ref": "R52X30ABCDE", "kind": "managed", "known": true, "has_secret": true, "bound": true }
```

- `:ref` is the tablet's **device reference** (`kiosk_devices.device_ref`:
  the serial, or `aid:<id>`), URL-encoded. It is **not** the printer uuid the
  other `/api/crm/devices/:id` routes take; a uuid is refused (`400
  invalid_device_ref`).
- **The secret**: 32 random bytes, as text matching `[A-Za-z0-9_-]{32,128}`
  (base64url of 32 bytes = 43 characters is what the bridge itself issues).
  **The hash**: `sha256` of that text (UTF-8), lowercase hex. The CRM shows
  the secret once, for Hexnode, and stores only what it needs to; it sends the
  bridge the hash and never the secret. A body with a `secret` field is
  refused (`400 secret_not_accepted`) and nothing is written.
- Setting a hash replaces any earlier one (rotation: the tablet keeps
  bootstrapping only once Hexnode has delivered the new secret). `null` clears
  it; clearing a reference the bridge has never seen is a no-op `200`.
- Setting one for a serial the bridge has not seen records it unassigned
  (`created: true`), so stock can be given its secret before it is assigned.
- `bound` = the reference is assigned to a restaurant right now. `known`
  (GET) = the bridge has a row for it. No read path returns the hash.

| status | `code` | meaning |
|---|---|---|
| `200` | | Stored or cleared |
| `400` | `invalid_device_ref` | Not a tablet reference (or a printer uuid) |
| `400` | `invalid_secret_hash` | Missing, or not 64 hex characters / null |
| `400` | `secret_not_accepted` | The body carried the secret itself |
| `401` / `503` | | The usual CRM key answers |

**To the tablet**: Hexnode managed app configuration for
`com.pfdworks.orders`, key **`device_secret`**, value = that tablet's secret
(`docs/hexnode-app-config.json`). Needs Android shell **code 6** (the first
that reads the key); the shell passes it in the start URL's fragment, which
is never sent to a server.

**Moves** (`POST /api/crm/tablets/bind`): a push that leaves a tablet on the
same restaurant changes nothing. Moving or unassigning an **`aid:`** tablet
clears its secret (it was issued for the old restaurant; the tablet gets a
new one the next time it is linked there by code). A **Hexnode serial keeps**
its secret across a move — it identifies the unit, and Hexnode delivers it
only to that unit — and while unassigned it cannot bootstrap whatever it
holds. To retire a serial's secret, clear it here.

**What the CRM builds** (Devices → Tablets, per Hexnode tablet): "Generate
device secret" → make 32 random bytes, show the text once with the Hexnode
key name, `POST` its sha256 here; a "secret set" badge from `GET`; "Clear".


## Orders (M1, 2026-09-18) — today's tickets for the office

| method | path | body / query | returns |
|---|---|---|---|
| GET | `/api/crm/orders` | `?date=YYYY-MM-DD[&tz=America/Chicago][&restaurant_id=<either id>][&include_test=1][&since=<ISO>]` | `{ date, tz, generated_at, since, truncated, counts, orders[], deleted[] }` |
| POST | `/api/crm/orders` | a phone order (O1, below) | `201 { ok, created: true, id, order }`; `200` on an identical retry; 409 `external_id_conflict` / `order_number_conflict`; 422 `restaurant_not_found` |
| GET | `/api/crm/orders/:id` | — | `{ generated_at, order }` — the whole ticket; 404 `order_not_found` |
| POST | `/api/crm/orders/:id/actions` | `{ action: "reprint" \| "resend_app" \| "resend" \| "cancel" \| "picked_up" \| "reopen" \| "set_ready" \| "update" \| "update_customer", actor, tz?, minutes?, order?, reason?, changed_fields?, customer_name?, customer_phone?, delivery_address?, delivery_notes? }` | `{ ok, action, … }`; update_customer answers `{ ok, action, changed, notified, reprinted, channels }` (see "Customer details changed"); cancel answers `{ ok, action, was_printed, jobs_pulled, pushed }`; picked_up answers `{ ok, action, already, completed_at? }`; reopen answers `{ ok, action, reopened, status, pushed }`; update answers `{ ok, action, changed, summary, reprinted, channels }`; 409 `order_settled` / `app_not_expected` / `not_today` / `order_cancelled` / `no_destination` / `not_phone_order` / `order_completed` / `order_not_completed` / `too_old` / `order_mismatch`; 400 `invalid_action` / `reason_required` / the phone-order codes |
| GET | `/api/crm/accounting/orders` | `?from&to[&restaurant_id=<either id>][&limit][&offset]` | money rows for statements — see below |
| POST | `/api/crm/orders/:id/zuppler-edit` | `{ edit_id, actor?, kind: "tip", tip }` or `{ edit_id, actor?, kind: "adjust", amount, type: "recharge" \| "refund", reason }` | `200 { ok, replay, write }`; 409 `writeback_off` (the default) — ZS4, "Zuppler write-back" below |
| POST | `/api/crm/orders/:id/zuppler-status` | `{ action: "confirm" \| "prepare" \| "pickup" \| "delivery", actor?, duration_min? }` | `200 { ok, sent, mode, action, state }`; `sent: false, mode: "off"` (the default) — ZX1, "Zuppler status" below |
| GET | `/api/crm/order-changes` | `?since=<cursor>[&limit=200]` | `{ generated_at, since, next_since, has_more, changes[] }` — every change to an order after it arrived, oldest first (ZS1, "Order changes" below) |

**Who this is for:** PFD staff in a browser. So `source` is shown (`zuppler`
| `email` | `test` | `phone` since O1), the
customer's full phone is in the detail (staff need to call), and nothing is
softened. **What is never returned:** `raw_html` / `raw_payload` — the email
parser's source can carry card-holder data.

**The day.** `date` is the calendar day in `tz` (default `America/Chicago`);
the window is exact for the two days a year that are not 24 hours. A bad
date or zone is 400 `invalid_date`. `restaurant_id` is **either id** (CRM
account id or the bridge's uuid — Standing rules); an id neither column knows
is 404 `restaurant_not_found`, not an empty day. Test orders are hidden unless
`include_test=1`. **`since`** returns only rows whose `updated_at` is after it
(migration 039) — poll it every 20 s for almost nothing; `counts` are always
the whole day's and `deleted` is always `[]` (a cancellation is a status).
Sorted **as the tablet sorts**: unaccepted oldest first, then in the kitchen
by least time left on the countdown, then completed/cancelled newest first.
Limit 2000 rows (`truncated: true` beyond).

**Each list row** (from the shaping code, `lib/crm-orders.ts`):

```json
{
  "date": "2026-09-18",
  "tz": "America/Chicago",
  "generated_at": "2026-09-18T23:30:00.000Z",
  "since": null,
  "truncated": false,
  "counts": {
    "total": 2,
    "unaccepted": 1,
    "in_kitchen": 1,
    "completed": 0,
    "cancelled": 0,
    "unprinted": 1,
    "test": 0
  },
  "orders": [
    {
      "order_id": "a1",
      "order_number": "1184",
      "source": "zuppler",
      "status": "new",
      "restaurant": {
        "id": "940bf644-0000-4000-8000-000000000001",
        "crm_restaurant_id": "45bef1a1-0000-4000-8000-000000000002",
        "name": "Willie Mae's Kitchen"
      },
      "received_at": "2026-09-18T23:26:00.000Z",
      "opened_at": null,
      "accepted_at": null,
      "accepted_via": null,
      "ready_minutes": null,
      "ready_by": null,
      "ready_at": null,
      "completed_at": null,
      "cancelled_at": null,
      "printed_at": null,
      "updated_at": "2026-09-18T23:26:00.000Z",
      "due_time": null,
      "order_type": "pickup",
      "payment_type": "card",
      "channel_id": "web",
      "customer": {
        "name": "Marcus Bell",
        "phone_last4": "0142"
      },
      "items_line": "Shrimp Po'Boy · Gumbo (cup) · Lemonade …",
      "item_count": 4,
      "total": 31.92,
      "prep_minutes": 25,
      "destinations": [
        "printer",
        "app"
      ],
      "print": {
        "state": "none",
        "job_id": null,
        "failed_reason": null
      },
      "email": null,
      "flags": {
        "unaccepted_over_3m": true,
        "late": false,
        "overtime": false
      }
    }
  ],
  "deleted": []
}
```

- `customer.phone_last4` — the list never carries the full number.
- `items_line` — the first three items, as the tablet card shows them; `item_count` the total.
- `prep_minutes` — the restaurant's target; `accepted_at + prep_minutes` is the countdown the tablet shows when the order has no `ready_by`.
- `ticket_no` (migration 059, 2026-11-11) — the plain per-restaurant order number, 1, 2, 3..., what the kitchen ticket, the tablet, the PFD Partner app and the driver show. Set on insert for every order received from 2026-11-12 00:00 Central (every source; TEST- orders never). `null` on older orders: show `order_number`. `order_number` is unchanged: the source's own reference, still what every lookup and dedupe keys on; the ticket prints it small as "Ref". The kitchen's own API (`/api/dashboard/orders`, `/api/dashboard/history`) puts the plain number in `order_number` and the source's in `source_ref`, so installed Partner app builds show it without a release.
- `ready_minutes`, `ready_by`, `ready_at` (PA5, migration 055) — the order ready timer. `ready_minutes` is what the kitchen picked on **Accept** (1–180; the prep target when it picked nothing); `ready_by` is `accepted_at + ready_minutes`, moved on by **Running late**; `ready_at` is when somebody tapped **READY** (set once, never rewritten; distinct from `completed_at`). All three `null` on orders accepted before 055 or not yet — then the clock is `accepted_at + prep_minutes`. Once `ready_at` is set there is no countdown and `flags.overtime` is false. `updated_at` moves on each change, so `since` polling picks them up.
- `minutes_in_force` (BT1) — minutes from Accept to the ready time, boost included: `ready_minutes`, or `prep_minutes` on an order from before 055. `null` until accepted. **Read `ready_by` first**; this is the fallback when it is missing. `prep_minutes` stays the restaurant's default and does not include a boost.
- `accepted_via` (EA1, migration 078, 2026-12-04) — where `accepted_at` was stamped: `tablet` (dashboard, cookie session), `partner_app` (PFD Partner phone, Bearer session), `box` (GOT IT on an order box), `printer` (PRINT on an Eatabit), `crm` (reserved; nothing writes it yet). Set once with `accepted_at`, never rewritten. `null` = not acknowledged yet, or acknowledged before 078. Unknown values read as `null`.
- `destinations` — `orderDestinations()` (paper + app; the roster alone adds `"partner_app"`).
- `print.state` — `printed` \| `queued` \| `held` (printer waiting for paper/cover) \| `stuck` (pending past ten minutes) \| `failed` \| `expired` (too old to print, never printed) \| `none`; `failed_reason` is the printer's sentence (E2). Paper jobs only — the tablet push is `app_delivery` on the detail.
- `email` (ET5) — the email leg's own `print_jobs` row (`delivery = 'email'`), `null` when there is none: `{ state, job_id, sent_at, error }`. `state` is `sent` only when the job has `sent_at`; `failed` when it has `send_error` (or status `failed`); `pending` when it was owed and never confirmed; `skipped` (057, `job_id: null`, with `reason`) when the restaurant's PC email is for CRM orders only and this order is not one. An email restaurant's order with `email: null` was never emailed - do not call it EMAILED from `destinations`, which is the restaurant's *current* config, not what happened to this order.
- `flags` — computed with the tablet's own helpers: `unaccepted_over_3m` (health's `order_unaccepted` line), `late` (ten minutes, `isLate`), `overtime` (countdown past zero).
- **Scheduled orders** (SC1, 2026-10-29): an unsettled order whose `due_time` is more than 2 h away (an ezCater order sent to the kitchen a day ahead) is *scheduled* on the tablet — no age, never `late` or `unaccepted_over_3m`, no countdown, listed after today's work by `due_time`. Two hours before `due_time` it becomes an ordinary order with its age counted from there (`kitchenClockStart` in `lib/order-display.ts`). Health's `order_unaccepted` for one is a **warning**: "Catering order for Tomorrow 11:30 AM not acknowledged on the tablet". Read `due_time` to show it; nothing new is stored.

**The detail** adds the full customer, the items with modifiers and prices
as printed, `notes`, `money` (dollars; `variance` ≠ 0 means the components
do not explain the total), `external_id` / `zuppler_order_uuid`, the
`timeline` (received → print attempts → opened → accepted → ready → completed /
cancelled, each print attempt named by device and outcome), `print_jobs`
(paper only) and `app_delivery` (`null` when no push row exists):

```json
{
  "generated_at": "2026-09-18T23:30:00.000Z",
  "order": {
    "order_id": "a2",
    "order_number": "1183",
    "source": "zuppler",
    "status": "opened",
    "restaurant": {
      "id": "940bf644-0000-4000-8000-000000000001",
      "crm_restaurant_id": "45bef1a1-0000-4000-8000-000000000002",
      "name": "Willie Mae's Kitchen"
    },
    "received_at": "2026-09-18T23:26:00.000Z",
    "opened_at": "2026-09-18T23:26:30.000Z",
    "accepted_at": "2026-09-18T23:27:00.000Z",
    "ready_minutes": 20,
    "ready_by": "2026-09-18T23:47:00.000Z",
    "ready_at": null,
    "completed_at": null,
    "cancelled_at": null,
    "printed_at": "2026-09-18T23:26:12.000Z",
    "updated_at": "2026-09-18T23:26:00.000Z",
    "due_time": null,
    "order_type": "pickup",
    "payment_type": "card",
    "channel_id": "web",
    "customer": {
      "name": "Marcus Bell",
      "phone": "(615) 555-0142",
      "address": null
    },
    "items_line": "Shrimp Po'Boy · Gumbo (cup) · Lemonade …",
    "item_count": 4,
    "total": 31.92,
    "prep_minutes": 25,
    "destinations": [
      "printer",
      "app"
    ],
    "print": {
      "state": "printed",
      "job_id": "5c1d…",
      "failed_reason": null
    },
    "email": null,
    "flags": {
      "unaccepted_over_3m": false,
      "late": false,
      "overtime": false
    },
    "external_id": "zup-7f3a…",
    "zuppler_order_uuid": "zup-7f3a…",
    "ticket_restaurant_name": null,
    "items": [
      {
        "name": "Shrimp Po'Boy",
        "price": "$14.00",
        "modifiers": [
          "Dressed"
        ]
      },
      {
        "name": "Gumbo (cup)",
        "price": "$6.00",
        "modifiers": []
      },
      {
        "name": "Lemonade",
        "price": "$3.00",
        "modifiers": []
      },
      {
        "name": "Beignets",
        "price": "$5.00",
        "modifiers": []
      }
    ],
    "notes": "Extra napkins",
    "money": {
      "subtotal": 28,
      "tax": 2.59,
      "service_fee": null,
      "delivery_fee": null,
      "tip": 1.33,
      "discount": null,
      "surcharge": null,
      "included_tax": null,
      "hidden_fee": null,
      "total": 31.92,
      "variance": 0
    },
    "timeline": [
      {
        "at": "2026-09-18T23:26:00.000Z",
        "event": "received",
        "detail": null
      },
      {
        "at": "2026-09-18T23:26:12.000Z",
        "event": "printed",
        "detail": "printed on Kitchen"
      },
      {
        "at": "2026-09-18T23:26:30.000Z",
        "event": "opened",
        "detail": null
      },
      {
        "at": "2026-09-18T23:27:00.000Z",
        "event": "accepted",
        "detail": null
      }
    ],
    "print_jobs": [
      {
        "id": "5c1d…",
        "status": "printed",
        "device_id": "dev-1",
        "device_name": "Kitchen",
        "queued_at": "2026-09-18T23:26:00.000Z",
        "claimed_at": "2026-09-18T23:26:06.000Z",
        "finished_at": "2026-09-18T23:26:12.000Z",
        "attempts": 0,
        "error": null,
        "queued_by": "ingest"
      }
    ],
    "app_delivery": {
      "pushed": true,
      "at": "2026-09-18T23:26:03.000Z",
      "devices_reached": 1,
      "error": null
    }
  }
}
```

**`zuppler`** (M1b, 2026-09-18) — on the detail only, `null` for an email
or test order: `{ order_uuid, restaurant_id, admin_url }`. `order_uuid` is
Zuppler's uuid (our `external_id`), `restaurant_id` Zuppler's numeric
restaurant id. **`admin_url`** is the way back to the order in Zuppler's
customer-service area:
`https://customer-service.zuppler.com/#/lists/<list id>/order/<order uuid>`
(FACT, Nick 2026-09-18, from a real link; the list id is one saved list
shared by every restaurant, the order uuid is `external_id`). The bridge
fills it from `ZUPPLER_CS_LIST_ID`; `ZUPPLER_ORDER_URL_TEMPLATE` overrides
the whole shape if Zuppler ever moves (placeholders `{list_id}`
`{order_uuid}` `{order_number}` `{restaurant_id}`, values URL-encoded).
**`null` when the list id is unset or a placeholder's value is missing** —
the CRM shows the "Edit in Zuppler" button only when it is a string.
Zuppler's own payload carries no such link (the LoadOrder GraphQL
selection set has no URL field); the shape came from a pasted link, never a
guess.

**Actions** exist only because both primitives already did: `reprint` is
`queueOrderToPrinters()` — the tablet's own Print button — recorded as
`queued_by: reprint:crm:<actor>` (an order older than `PRINT_MAX_AGE_HOURS`
prints this once because somebody asked); `resend_app` is the same push a
new order gets, with the outcome written to the order's one app job row so
"was the tablet told?" stays one answer. `actor` is the CRM session's email —
the bridge cannot know it otherwise. Refused with 409 on a completed or
cancelled order, and `resend_app` with 409 `app_not_expected` when the
restaurant is not on the tablet. Neither edits or cancels an order; there is
no such endpoint.

### Order arrival (AR1, 2026-11-28; prs-crm QUEUE row 502)

How and when each order reached the bridge, so a late order shows whose side
to fix: Zuppler's webhook, Zuppler's email, or ours (Ticket #2901, order
#7be85faf: placed 17:41, reached us 18:05). The bridge sends an order to the
kitchen at ingest, so `reached_us_at` is also the earliest the kitchen could
have it. Additive; no existing field changed. Rules: `lib/order-arrival.ts`.

**List rows** (`GET /api/crm/orders`) carry:

- `reached_us_at` - the row's `created_at` (when the bridge wrote it).
- `arrival_minutes` - whole minutes from `received_at` to `reached_us_at`,
  floored at 0. `null` for an email-path order (source `email`: its
  `received_at` is our poll time, not when it was placed), a backfilled order
  (`ingested_via` set), or a gap that isn't believable (more than 2 min
  negative, or over 24 h).

**Order detail** (`GET /api/crm/orders/:id`) carries `arrival`:

```json
{ "placed_at": "2026-11-28T17:41:23Z", "reached_us_at": "2026-11-28T18:05:20Z",
  "via": "webhook", "webhook_at": "2026-11-28T18:05:19Z", "webhook_status": "created",
  "email_at": null, "minutes_late": 23, "late": true }
```

- `placed_at` - `received_at` (for a Zuppler order, Zuppler's `createdAt`).
  For a source `email` order: the placed time read from the email, else when
  the email reached the inbox (AR2), else `received_at` with
  `minutes_late: null`.
- `via`:
  - `api` - a Zuppler order the Zuppler API poller created (ZA2,
    `orders.first_seen_via = 'api'`, migration 071). Only while the poller is
    in `live` mode; in `shadow` it creates nothing. The CRM prints
    "by Zuppler API" (ZA7);
  - `webhook` - a Zuppler order whose `created` webhook receipt landed with
    the row (within 60 s of `created_at`);
  - `email` - any other Zuppler order (the Gmail poll recovered its uuid from
    Zuppler's order email and loaded it from Zuppler's API, which also makes
    a source `zuppler` row), and every source `email` order;
  - `backfill` - `ingested_via` set;
  - `crm` - `phone` / `test`;
  - otherwise the source (`ezcater`, `ubereats`, `doordash`); the CRM prints any other
    value as "from <via>".
- `webhook_at` / `webhook_status` - the first `webhook_receipts` row for this
  order (`order_uuid` = `external_id`, or `order_id` = `id`), any status, and
  its status. A first status of `unmapped` / `not_found` / `ingest_error` /
  `unauthorized` means the webhook came and we refused it. `null` = no webhook.
- `email_at` - when the order email reached PFD's inbox (AR2), else `null`.
- `minutes_late` - as `arrival_minutes`; `late` = `minutes_late >= 10`
  (the CRM's `LATE_ARRIVAL_MINUTES`).

The receipt lookup is the detail route's only extra read (one query for one
order); the list never reads `webhook_receipts`.

**ZA2 (2026-12-01, migrations 071-072):** Zuppler orders now have a third,
primary path: `GET /api/zuppler/poll` (cron, every minute) searches Zuppler's
order API and ingests through the same function as the webhook and the email,
so dedupe is unchanged. `orders.first_seen_via` records which path created the
row (`api` | `webhook` | `email` | `sweep` | `backfill`, set once on insert;
null for older rows); the poller's rows read `via: "api"`. Additive: no other
field changed. Mode lives in the bridge DB (`bridge_settings.zuppler_poll_mode`
= off | shadow | live, default shadow).

**AR2 (2026-11-28, migration 070):** the Gmail poll now keeps the message's
own arrival time (`internalDate`) as `orders.email_received_at` for the
orders it creates - source `email`, and Zuppler orders it recovers from
Zuppler's order email - so `arrival.email_at` says when the email reached
PFD's inbox, separating Zuppler's send time from our 2-minute poll. A source
`email` order's `placed_at` is then `placed_at_source` (the placed time read
from the email - always null: Nick checked 2026-11-28, Zuppler's order email
shows only the due time, never when it was placed) else `email_received_at`,
and its `minutes_late` / list `arrival_minutes` are no longer null.
`received_at` is unchanged everywhere (tickets and the scoreboard read it).
`webhook_receipts` gains indexes on `order_uuid` and `order_id` for the
detail's lookup.

**`reopen`** (2026-11-10, Matt: "need way to uncomplete orders that are
accidentally completed"): a `completed` order received in the last 24 hours
goes back to the furthest step it had reached before Done: `opened` when it
was accepted or opened, else `printed`, else `new`. `completed_at` is
cleared; `printed_at`, `accepted_at` and `ready_at` are kept. The write is
guarded on `status = completed`, so a double click or a cancel in between
changes nothing (`reopened: false`). The tablet is pushed
"REOPENED - Order #n". 409 `order_not_completed` for any other status,
`too_old` past 24 hours.

**`picked_up`** (2026-11-09, Matt: "remove when driver picks up"): the CRM
saw the driver pick the order up, in Shipday or the PFD Driver app. The
order becomes `completed` with `completed_at` stamped, so it leaves the
tablet's list for Completed today exactly as if the kitchen had tapped Done.
Any source. The write is guarded on status, so it never overwrites a cancel
or the kitchen's own Done; an order already completed answers
`{ ok: true, already: true }`; a cancelled one is 409 `order_cancelled`.
Nothing printed is pulled. Pickup orders, where the customer collects the
food, have no driver and still need the kitchen's Done.

**`resend`** (2026-09-29, Nick: "resend any order that restaurant received
in the past day ... turn off at new day's start at midnight"): sends the
order again to **every place the restaurant receives orders now** —
`orderDestinations()` of its current setup — each marked RESENT and meant to
be made:

- printer: `queueOrderToPrinters()` with `queued_by: reprint:resend:crm:<actor>`;
  the Epson ticket leads with `*** RESENT - ORDER #1183 ***`;
- email: the ticket to `ticket_email_to` with that banner and subject
  `PFD ORDER #1183 [RESENT] - …`; the order's email job gets `sent_at`
  (created when there was none), so the orders feed's `email.state` reads
  `sent`; a failed resend never overwrites an earlier success. Sent even
  when `email_crm_orders_only` would skip a Zuppler order (RS1, 2026-12-18);
- tablet: the new-order push titled `Resent Order #1183`, recorded on the
  app job like `resend_app`.

Allowed for any order received **today in `tz`** (default
`America/Chicago`) that is not cancelled — completed orders included. After
midnight: 409 `not_today`. Cancelled: 409 `order_cancelled`. A restaurant with
no destination: 409 `no_destination`. Response:

```json
{ "ok": false, "action": "resend",
  "channels": [
    { "channel": "email", "ok": true, "detail": "Emailed to kitchen@example.com - subject 'PFD ORDER #1183 [RESENT] - PICKUP'." },
    { "channel": "app", "ok": false, "detail": "Nothing reached a tablet: no device has notifications enabled for this restaurant" }
  ],
  "note": "email: … app: …" }
```

`ok` is true only when every channel succeeded. The on-site print agent
(`/api/print/jobs`) renders its own ticket and does not show the banner.

**`GET /api/crm/accounting/orders`** (existed since 2026-09-01, undocumented
until now): per-order money rows for a `from`–`to` date range (UTC days,
`to` inclusive), excluding `source=test`, with `totals` (billable only),
a `cancelled` section (counted separately, `after_print_count` for tickets
that were already out) and `reconciliation` (`unreconciled_order_ids` where
`money_variance ≠ 0`). No items, customer, notes or timestamps beyond
received/printed/cancelled — use `/api/crm/orders` for those. Since
2026-09-18 its `restaurant_id` goes through the same either-id resolver (it
used to match the bridge uuid only, so a CRM account id silently returned
zero rows).

`limit` (default 1000, max 2000) caps a single response; `offset`
(default 0, added 2026-09-19) pages through a range larger than that.
`truncated: true` means exactly "this page is full, there may be more" —
the caller must request `offset + limit` next, not treat one response as
complete. `offset`/`limit` are echoed back on every response. Ordering is
`received_at, id` — the `id` tiebreaker is required for correct paging,
since `received_at` alone is not unique and two orders sharing a
timestamp would otherwise land on either side of a page boundary
nondeterministically between requests. A week carrying partner + chain +
backfill volume together crossed 1000 orders for the first time on
2026-09-18, and the CRM's own client was silently trusting a truncated
single request until this was added — see `fetchAccountingOrders` in
prs-crm, which now loops on `truncated`.

**Same-day correction (2026-09-19):** the first version of `truncated`
was computed as `rows.length === limit`. That's wrong whenever the
platform itself silently caps a single `.range()` read below the
requested `limit` — confirmed live: a request for up to 2000 rows
returned exactly 1000 with no error, so `rows.length` (1000) never
equalled `limit` (2000) and `truncated` came back `false` on a response
that was missing 149 real orders (the true total for that date range was
1149). The route now pages internally in 500-row chunks (a value
comfortably under the platform's own undocumented cap, not the exact
boundary) and computes `truncated` from whether a `(limit + 1)`-th row
was actually fetched — completely decoupled from whatever that
platform-level cap is. No change to the request contract (`limit`/
`offset`/`truncated` mean exactly what they did before); only the
correctness of `truncated` itself changed. A consumer that already loops
on `truncated` (prs-crm's `fetchAccountingOrders`) needs no changes to
benefit from this fix.

### Phone orders (O1, 2026-09-19) — an order the CRM took on the phone

```
POST /api/crm/orders
```

A dispatcher answers the phone, builds the order in the CRM (Workstream O),
charges the card **there**, and posts the result here. The bridge stores it
with `source: 'phone'` (migration 042) through the same `ingestOrder()` every
Zuppler order goes through, so the paper, the tablet and the AEM email are
decided by `orderDestinations()` exactly as for any other order, the print
queue and the push behave identically, and `orders.status` means what it
always meant. The order then shows in `GET /api/crm/orders` with
`source: "phone"`. The bridge takes no payment and holds no card data.

**Body** (`lib/phone-order.ts` `parsePhoneOrder()`; every rejection is a
400 whose `code` names the field):

```json
{
  "restaurant_id": "45bef1a1-…",
  "source": "phone",
  "external_id": "7d1f2c3a-9b8e-4c6d-a5f4-3e2d1c0b9a87",
  "order_number": "PH-1201",
  "order_type": "delivery",
  "due_time": null,
  "customer": { "name": "Marcus Bell", "phone": "(615) 555-0142", "address": "5432 Highway 76 East, Springfield, TN 37172", "address2": "Apt 4", "notes": "Gate code 4482" },
  "items": [
    { "name": "Shrimp Po'Boy", "price": 14, "qty": 2, "modifiers": [ { "name": "Dressed", "price": 0 }, { "name": "Extra shrimp", "price": 3 } ], "notes": "no pickles" },
    { "name": "Gumbo (cup)", "price": 6, "qty": 1, "modifiers": [] }
  ],
  "money": { "subtotal": 40, "tax": 3.9, "delivery_fee": 4.99, "service_fee": 0, "tip": 8, "discount": 0, "surcharge": 1.2, "total": 58.09 },
  "payment": { "type": "card", "status": "paid", "last4": "8598" },
  "notes": "Ring the bell",
  "actor": "dispatcher@pfdworks.com"
}
```

- `restaurant_id` — **either id** (Standing rules); `crm_restaurant_id` is
  accepted as an alias. Unknown to both columns → 422 `restaurant_not_found`.
- `source` — `"phone"`, or `"ubereats"` / `"doordash"` for a marketplace
  order the CRM relays (below).
- `external_id` — the CRM's `phone_orders.id`; with `source`, the
  **idempotency key** (1–128 chars of `[A-Za-z0-9._:-]`).
- `order_number` — optional, 1–20 letters/digits/dashes, what the ticket
  prints as `ORDER #`. Default `P-` + the last six characters of
  `external_id` upper-cased (`P-0B9A87`).
- `order_type` — `delivery` | `pickup`; a delivery needs `customer.address`.
- `due_time` — ISO instant, or `null` for ASAP. Nothing else is guessed.
- `customer.notes` prints as a `>> ` driver instruction under the address
  (the mapper's `street | instructions` convention); `address2` joins the
  street line.
- `items[].price` is the **unit** price in dollars before modifiers;
  `qty` an integer 1–99 (default 1); `modifiers[].price` per unit (0 or
  absent for a free choice); `notes` prints as a modifier line. The ticket
  shows the line total `qty × (price + Σ modifiers)`, like Zuppler's
  `itemTotal`, with the quantity in its own column.
- `money` — dollars, non-negative, cents precision; absent parts are 0.
  **Must reconcile:** `total = subtotal + tax + delivery_fee + service_fee +
  tip + surcharge − discount` to the cent, or 400 `money_mismatch` naming
  the difference — the CRM computed these a moment ago and can fix them; a
  statement months later cannot. `surcharge` is the card surcharge (PFD's
  revenue, not the restaurant's sales); it lands in its own column and is
  part of the component sum in `money_variance`. `total` ≤ $5,000.
- `payment.type` — `cash` | `card` | `house`; `status` — `paid` | `due`;
  `last4` — **exactly four digits** or absent. A longer value is refused,
  never truncated, so a card number arriving here is found out.
- **Split payment** (2026-10-11, optional): `payment.cards` — 1 to 5 of
  `{ last4, amount }` (dollars each card paid, `last4` four digits or absent);
  `payment.cash_due` — dollars of cash still to collect, only with
  `type: "cash", status: "due"`. When either is sent, cards + `cash_due` must
  equal `money.total` to the cent, else 400 `invalid_payment`; a cash order
  with `cards` must send `cash_due`. An older bridge ignored both fields (and
  printed the whole total as due), so the CRM must not send a split until
  this bridge is live.
- **No card number anywhere.** Every free-text field is checked for a run
  of 13–19 digits (spaces/dashes allowed) → 400 `card_number_rejected`.
- `actor` — the CRM session's email; kept with the order's payload, not
  printed.

**What the ticket says** (`payment_type`, printed bold as its own line, no
`Paid` label, on paper, on the tablet and in the AEM email; never the word
Zuppler; ASCII for the Epson):

| payment | ticket line |
|---|---|
| card · paid · 8598 | `PAID - CARD ****8598` |
| card · paid · no last4 | `PAID - CARD` |
| cash · due | `CASH DUE $58.09` |
| cash · paid | `PAID - CASH` |
| cash · due · cash_due 20 · one card 31.20 ****4242 | `CASH DUE $20.00 - PAID $31.20 CARD ****4242` |
| cash · due · cash_due 20 · two cards | `CASH DUE $20.00 - REST PAID BY 2 CARDS` |
| card · paid · two cards ****4242, ****1111 | `PAID - CARD ****4242 + ****1111` |
| card · due | `CARD DUE $58.09 (CARD ****8598)` |
| house · due | `HOUSE ACCOUNT - DO NOT COLLECT` |
| house · paid | `PAID - HOUSE ACCOUNT` |

**Responses**

| status | meaning |
|---|---|
| `201 { ok: true, created: true, id, order, warning? }` | Stored and delivered per `order.destinations`. `order` is the **list row** `GET /api/crm/orders` returns (so the CRM can show it without a second call); `id` is the bridge's order id. `warning` is present when `destinations` is empty — the order is stored, nobody at the restaurant has been told, say so while the customer is still on the line |
| `200 { ok: true, created: false, id, order }` | **Retry.** This `external_id` already exists with the same contents; nothing was written or re-sent — the kitchen ticket is already out. Safe to retry a timed-out POST |
| `409 external_id_conflict { id }` | This `external_id` exists with **different** contents. An id is not allowed to mean two orders; send a new one |
| `409 order_number_conflict` | A CRM-chosen `order_number` was already used by another order at this restaurant in the last day (the cross-source double-print guard). Nothing was written; pick another |
| `422 restaurant_not_found` | Neither id column knows this restaurant |
| `400 <code>` | The parser refused a field: `invalid_body`, `invalid_source`, `restaurant_required`, `external_id_required`, `invalid_order_number`, `invalid_order_type`, `invalid_due_time`, `customer_required`, `customer_name_required`, `address_required`, `items_required`, `too_many_items`, `invalid_item`, `money_required`, `invalid_money`, `money_mismatch`, `payment_required`, `invalid_payment`, `card_number_rejected` |
| `503` | Bridge misconfigured (`CRM_WRITE_KEY` unset/short/equal to the read key) |

Idempotency is on `(source, external_id)`: the row's `raw_payload` keeps a
fingerprint of the order (everything but `actor`), and a repeat is compared
against it. Neither retry nor conflict re-queues a print job or re-pushes
the tablet; `POST /api/crm/orders/:id/actions` `reprint` / `resend_app`
exist for that.

**Phone orders elsewhere in this contract:** `GET /api/crm/orders` rows
carry `source: "phone"` and `payment_type` as the ticket line above; the
detail's `money` and `GET /api/crm/accounting/orders` rows and `totals`
carry **`surcharge`** (null for every other source) — payouts must treat it
as PFD revenue, not restaurant sales. The detail's `zuppler` object is
`null` for a phone order (nothing to edit in Zuppler); the CRM's Refund and
edit actions live on its own `phone_orders`, not here. The CRM should
feature-flag its caller (`PHONE_ORDERS_ENABLED`) and treat a 404 from this
route as "bridge not deployed yet".

**Uber Eats orders (migration 053, 2026-10-25).** The CRM is the Uber Eats
Marketplace integration and relays each Uber order through this same POST
with `source: "ubereats"`:

- `external_id` is Uber's order id; idempotency is on `(source,
  external_id)`, so a phone id and an Uber id never collide.
- `payment` must be `{ "type": "marketplace", "status": "paid" }` with no
  `last4`, `cards` or `cash_due`; `type: "marketplace"` is refused on a
  phone order. The ticket line is `PAID - UBER EATS`.
- `money` is Uber's. It is **not** refused for `money_mismatch`: Uber
  computed it, not the CRM, so the order is stored and `money_variance`
  records any difference.
- **Advance orders: the paper is held (2026-11-10, CRM Ticket #1429).** An
  order whose `due_time` is more than 45 minutes after it arrives, at a
  restaurant with the tablet app (`app_expected`) and a printer, is not queued
  to the printer at ingest. The minute monitor cron queues it at
  `due_time - 45 min` (`lib/advance-hold.ts`, `queued_by: "advance_release"`).
  Nothing on the orders feed changes shape: until then such an order has no
  paper job, so `print.state` is `"none"` and `printed_at` is null, the same
  as any order with nothing queued. The CRM can tell a held order by the rule
  itself: `due_time - received_at > 45 min`, `print.state === "none"`, and the
  restaurant has `app_expected` and `print_method !== "email"`; its release
  time is `due_time - 45 min`. Not held: ASAP orders, orders due within 45
  minutes, restaurants with no tablet app (paper at once), email restaurants,
  test orders, ezCater (its own `kitchen_lead_hours`). `reprint` / `resend`
  print at once as always. Every ticket for an order placed for later says
  `ADVANCE ORDER` above its `DUE` line. `ADVANCE_HOLD_MINUTES` (env, default
  45) changes the window; `0` switches the hold off.
- `POST /api/crm/orders/:id/actions` **`set_ready`** (2026-11-10, CRM Ticket
  #1447): dispatch re-times one accepted order. Request
  `{ "action": "set_ready", "minutes": 35, "actor": "dispatcher@pfdworks.com" }`.
  `minutes` is a whole number 1-180 **counted from Accept** (the tablet's own
  `{ minutes }`), so `ready_by` becomes `accepted_at + minutes`; anything else
  is 400 `invalid_minutes`. Same refusals as the tablet's Running late, all
  409: `not_accepted`, `already_ready`, `order_cancelled`, `order_completed`.
  Answers `{ ok: true, action: "set_ready", ready_by, ready_minutes,
  before_ready_by }`. It writes the cook-time log row a tablet Running late
  writes (`kind: "running_late"`, `source: "crm"`, `actor` = the CRM user,
  `order_id`, `before_ready_by`, `after_ready_by`, `minutes_added`), so the
  CRM's cook-time feed shows it. Nothing is pushed: the tablet and Partner
  app show the new time on their next poll. A bridge older than this answers
  400 `invalid_action`, which the CRM should read as "not available yet".
- `POST /api/crm/orders/:id/actions` **`update`** (2026-11-10, OE2, prs-crm
  QUEUE row 313): the CRM changed a **phone** order after sending it (items,
  tip, payment). Body: `{ "action": "update", "actor": "dispatcher@pfdworks.com",
  "reason": "customer added a Coke", "order": { ...the whole order... } }`,
  where `order` is exactly what `POST /api/crm/orders` takes (same validation;
  `source` must be `phone` and `external_id` the stored one, else 409
  `order_mismatch`). The CRM sends the order **as it is now**, not a diff.
  The bridge writes only the columns that changed (the Zuppler revision diff,
  plus a fee, tip or note that went to nothing), recomputes `money_variance`,
  and keeps the new order in `raw_payload` with `last_update: { revision, at,
  by, reason, changed, summary }`. `summary` is the short ASCII list of what
  changed (`- 2x Cheese Pizza`, `+ 3x Cheese Pizza`, `TIP $3.00 -> $8.00`,
  `PAYMENT: ...`, `TOTAL $30.50 -> $49.00`), at most 12 lines.
  **The kitchen is told** only for an order not completed and received today
  (the `tz` day): an UPDATED ticket everywhere the restaurant receives orders
  now, the same fan-out as `resend` - printers (`queued_by =
  reprint:update:crm:<actor>`, the ticket leads with `*** UPDATED - ORDER #n ***`
  and the summary), PC inbox (`[UPDATED]` subject), tablet push
  `UPDATED - Order #n`. A completed or older order changes its money quietly
  (`reprinted: false`, `channels: []`), so payouts read what the customer paid.
  Refused: any other source (409 `not_phone_order`), a cancelled order (409
  `order_cancelled`), no reason (400 `reason_required`). Nothing changed
  answers `{ ok: true, changed: [] }`. A bridge older than this answers 400
  `invalid_action`, which the CRM should read as "not available yet".
- `POST /api/crm/orders/:id/actions` **`update_customer`** (2026-11-28, ED3,
  prs-crm brief `docs/briefs/2026-11-28-edit-customer-details-on-orders.md`;
  migration 069): see "Customer details changed" below. Unlike `update` it
  takes **any source**, Zuppler included.
- `POST /api/crm/orders/:id/actions` `cancel` accepts a `ubereats` order as
  it does a phone order (the CRM cancels it when Uber does).

**DoorDash orders (migration 077, 2026-12-03).** The same contract as Uber
Eats with `source: "doordash"`: `external_id` is DoorDash's order id,
`payment` must be `{ "type": "marketplace", "status": "paid" }`, the ticket
line is `PAID - DOORDASH`, `cancel` accepts a `doordash` order, the order box
can deny one (`kitchen_denied` on the feed, as for Uber), and sales reports
label the channel "DoorDash".
- The CRM's payout engine does not pay these out until a payout rule is
  set (`unsupported_source`).

### Customer details changed (ED3, 2026-11-28, migration 069)

Dispatch fixed a wrong name, phone, drop-off address or delivery directions
in the CRM, and the restaurant has to see it (Forrest's dispatcher feedback:
edits only reached Zuppler, so the partner never saw them).

```
POST /api/crm/orders/:id/actions
{
  "action": "update_customer",
  "actor": "dispatcher@pfdworks.com",
  "tz": "America/Chicago",
  "changed_fields": ["delivery_address", "delivery_notes"],
  "customer_name": "Pat Example",
  "customer_phone": "(615) 555-0100",
  "delivery_address": "2 New St, Springfield, TN 37172",
  "delivery_notes": "Side door, gate 1234"
}
```

- **`changed_fields`** (required, 1-4 of `customer_name`, `customer_phone`,
  `delivery_address`, `delivery_notes`) is what the bridge writes. Each
  listed field needs its new value; fields not listed are ignored even if
  sent, so the CRM may send all four as they are now. A listed field whose
  value is already stored is not counted as a change.
- `customer_name` ≤ 120 chars, `customer_phone` ≤ 40, `delivery_address`
  ≤ 360 and must not contain `" | "`, `delivery_notes` ≤ 500. Only
  `delivery_notes` may be cleared (`null` or `""`). A run of 13-19 digits
  in any field is 400 `card_number_rejected`, as on a phone order.
- **Where it lands.** `customer_name` and `customer_phone` are the order's
  own columns. Directions have no column of their own: the bridge keeps
  them in `customer_address` as `street | directions` (the Zuppler mapper's
  convention; the ticket prints them as a `>> ` line), so `delivery_address`
  and `delivery_notes` are the two halves of that one column, and changing
  one keeps the other. No money column is touched.
- **Any source** - Zuppler, phone, Uber Eats, ezCater. Refused: a cancelled
  order (409 `order_cancelled`); `delivery_address` on a pickup order
  (409 `not_delivery`). 400 `changed_fields_required` /
  `invalid_changed_fields` / `invalid_field` / `card_number_rejected`.
- **The kitchen is told** only for an order not completed and received today
  (the `tz` day, default America/Chicago; the same rule as `update`):
  - the tablet's order card and ticket show the new details in place (they
    read the same columns; `updated_at` moves, so the next poll has them)
    under a yellow **"Customer details changed <time>"** bar naming what
    changed, until somebody at the restaurant taps it;
  - an UPDATED ticket everywhere the restaurant receives orders, the same
    fan-out as `update`: printers (`queued_by = reprint:update:crm:<actor>`,
    the ticket leads with `*** UPDATED - ORDER #n ***` and the lines
    `CUSTOMER DETAILS CHANGED`, `ADDRESS: ...`, `DIRECTIONS: ...`,
    `NAME: ...`, `PHONE: ...`), the PC inbox (`[UPDATED]`), and the tablet
    push `UPDATED - Order #n`. Reprints were already in this contract
    (`reprint`, `resend`, `update`); this uses that same path.
  A completed or older order changes quietly (`notified: false`,
  `reprinted: false`, `channels: []`).
- **Answer:** `{ ok: true, action: "update_customer", changed: [...],
  notified, reprinted, channels: [{ channel, ok, detail }] }`. Nothing
  changed answers `{ ok: true, changed: [], notified: false }`.
  `notified: true` with no channel `ok` means the restaurant has nowhere
  working to hear it - the CRM should tell dispatch to call.
- **On the order row** (migration 069, all nullable): `customer_changed_at`
  (when), `customer_changed_fields` (which), `customer_change_seen_at`
  (when the bar was tapped; the tablet's `PATCH /api/orders/:id
  { customer_seen: true }`). `raw_payload.last_update` gets
  `{ revision, at, by, kind: "customer", changed, summary }`, which is what
  the printer reads. The bridge logs field names only, never the values.
- **Zuppler revisions:** once `customer_changed_at` is set, a later Zuppler
  revision of the order no longer overwrites `customer_name`,
  `customer_phone` or `customer_address` (dispatch's correction wins; the
  Zuppler side is changed by hand). Its money and items still land.
- **Older apps and bridges:** a bridge before this answers 400
  `invalid_action` ("not available yet"). The new columns are additive; a
  screen, Partner app or order box that does not know them ignores them,
  and still shows the corrected name, phone and address, because those are
  the columns it already reads.

**Menu source: none.** The brief asked for `GET /api/crm/restaurants/:id/menu`
*if* the bridge's Zuppler client can load a menu. It cannot: the only
Zuppler query in this repo is `LoadOrder` (`lib/zuppler-mapper.ts`
`LOAD_ORDER_QUERY`, unauthenticated, against
`orders-api5.zuppler.com/graphql`), which returns one order by uuid — item
names, quantities and prices *as ordered*, never a restaurant's menu, and
the explorer at graphiql.zuppler.com is the only sanctioned way to discover
more fields (the file's own warning: never guess a GraphQL field). No menu
route exists, and the CRM's menu snapshot (O3) imports by other means
(Zuppler channel JSON or manual CSV) until Zuppler answers U1.

**`GET /api/crm/customers/orders`** (added 2026-09-19, prs-crm's
Marketing & Pricing pillar Phase 1): a per-order feed of customer
identity fields (`customer_name`/`customer_phone`/`customer_email`) for
a `from`–`to` date range, plus `order_type`, `items_total` (as
`subtotal`), `payment_type` (as `tender`), and the restaurant's
`zuppler_restaurant_id` for account resolution on prs-crm's side.
Deliberately a SEPARATE route from `/api/crm/accounting/orders` —
that endpoint is fetched broadly by money reconciliation/payout code
with no legitimate need to see customer PII, and adding it there would
widen every caller's exposure, not just the one that needs it. Also
distinct from `/api/crm/orders` (the live tablet/dashboard feed, one
LOCAL DAY at a time, capped, phone redacted on its list view) — this
route is a bulk date-RANGE export, built for a backfill over months of
history rather than "what's on the tablet right now." Same pagination
contract and same internally-chunked, platform-cap-proof `truncated`
computation as `/api/crm/accounting/orders` (see that entry's own
"SAME-DAY CORRECTION"). Excludes `source = 'test'` and cancelled
orders (never a real customer interaction to count in frequency/
lifetime-spend); includes both `zuppler` and `email` sources (the
email-leg parser has no email extraction, but does capture name/phone).

**Customer email backfill, one-time (`scripts/backfill-customer-email.ts`,
2026-09-19).** `customer_email` (migration 041) is populated by the live
mapper going forward, but every order ingested before that fix has it
NULL despite the email having been present in Zuppler's response the
whole time, sitting unread in `raw_payload`. This script re-extracts it
from stored `raw_payload` for every historical Zuppler order, using the
same fallback-shape logic the mapper itself uses (`raw_payload` was not
always captured in one consistent shape). Idempotent (only touches
`customer_email IS NULL` rows); dry-run by default, `--write` to apply.

**`line_items` on the customer-orders feed (added 2026-09-24, prs-crm
QUEUE row 66).** Each order now also carries `line_items`: the cart lines
structured for reporting, next to the print-shaped `items` the tablet and
ticket use (which folds quantity into the name and money into a string).

```json
"line_items": [
  { "name": "Cheeseburger", "quantity": 2, "item_total": 23.00, "category": "Burgers", "menu_id": "77", "item_id": "1" },
  { "name": "Fries", "quantity": 1, "item_total": 4.00, "category": null, "menu_id": null, "item_id": "2" }
]
```

- `item_total` is the line's extended total in dollars (quantity × unit,
  paid options included), exactly as Zuppler computes `itemTotal`.
- `menu_id` / `item_id` are Zuppler's own ids as sent (strings), for
  grouping when a name changes; either may be null.
- `line_items` is `null` for email and phone orders, and for a Zuppler
  order the one-time backfill has not reached. Column: `orders.line_items`
  (migration 044). Only this feed returns it; `/api/crm/accounting/orders`
  and `/api/crm/orders` are unchanged.

**Line-item backfill, one-time (`scripts/backfill-line-items.ts`,
2026-09-24).** Fills `line_items` for historical Zuppler orders from stored
`raw_payload` by running `mapZupplerGraphqlOrder()` itself, so it cannot
disagree with the live mapper. Only `line_items IS NULL` rows; dry run by
default, `--write` to apply, `--production` for the production database.

**`discount` + `discounts` on the customer-orders feed (added 2026-10-02,
migration 046, prs-crm marketing engine).** Each order now also carries its
discount total and each discount with the promo code the customer used:

```json
"discount": 3.99,
"discounts": [
  { "discount_id": "2057530", "title": "off your order", "promocode": "SHS26", "amount": 3.99 }
]
```

- From Zuppler's `carts[].discounts { id title promocode }`, which LoadOrder
  has always selected. Matt sampled production on 2026-10-02: `promocode`
  was filled on 25/25 discounted orders.
- `amount` (dollars, positive) is the order's own `totals.discount` and is
  set ONLY when the order has exactly one discount; with two or more it is
  `null` on each. LoadOrder selects no per-discount amount, and splitting a
  total would be a guess. Whether Zuppler's discount type has its own amount
  field is UNKNOWN (check graphiql before adding one - an unknown field
  rejects the whole query).
- `discounts` is `[]` for a Zuppler order with no discount, and `null` for
  email, phone and ezCater orders and for any Zuppler order the backfill has
  not reached. `discount` is `orders.discount` as a number, or null.
- Column: `orders.discounts` (migration 046). Only this feed returns it;
  `/api/crm/accounting/orders` and `/api/crm/orders` are unchanged, and no
  payout or money figure changes.
- A write that changes only `discounts` does not move `orders.updated_at`
  (046 changes the trigger), so the tablets' incremental poll never pulls
  backfilled old orders onto today's screen.

**Discount backfill, one-time (`scripts/backfill-discounts.ts`,
2026-10-02).** Fills `discounts` for historical Zuppler orders from stored
`raw_payload` by running `mapZupplerGraphqlOrder()` itself. Only
`discounts IS NULL` rows; dry run by default, `--write` to apply,
`--production` for the production database. Prints counts only. Run after
046 is applied.

### Zuppler write-back (ZS4, 2026-12-02, migration 076) — OFF by default

```
POST /api/crm/orders/:id/zuppler-edit      (Bearer CRM_WRITE_KEY)
{ "edit_id": "<CRM's id for this edit>", "actor": "ops@pfdworks.com",
  "kind": "tip", "tip": 6.00 }                                   // the NEW tip, dollars, > 0
{ "edit_id": "...", "actor": "...",
  "kind": "adjust", "amount": 4.44, "type": "refund", "reason": "wrong side" }   // or "recharge"
```

`:id` is the bridge order id (as on the order feed). The bridge sends the call
customer-service.zuppler.com makes, `POST orders-api /v4/orders/{uuid}/adjustments.json`
(`{name:"tip", amount}` / `{name:"total", delta, type, reason}`, cents). **Zuppler
charges or refunds the customer's original card; the CRM never charges a
Zuppler order.** Only tip and adjust exist: items and due time are refused
(not confirmed by ZS0). Until the pilot write is done (Nick, a Willie Mae's
test order), treat the effect of `tip` (new tip vs increment) as unverified.

- **Off by default.** `bridge_settings.zuppler_writeback_mode` = `off` |
  `pilot` (only the restaurant in `zuppler_writeback_pilot_restaurant`, bridge
  or CRM id) | `live`. Off answers `409 writeback_off` and sends nothing; the
  CRM keeps "Edit in Zuppler".
- **Idempotent per (order, `edit_id`).** The same `edit_id` again never calls
  Zuppler: `200 { replay: true }` if it applied, `502 zuppler_refused` if
  Zuppler refused it, `409 in_doubt` if the first call broke mid-way (it may
  have charged — check in Zuppler, then use a new `edit_id`). The same
  `edit_id` with a different change: `409 edit_id_reused`.
- **After a 2xx** the bridge reads Zuppler's adjustments back and re-reads the
  order, so the change arrives on `GET /api/crm/order-changes` with
  `source: "crm"`, `detected_via: "crm_edit"`, `changed_by: "crm:<actor>"`.
  `write.applied` = `{ total_before, total_after, tip_before, tip_after,
  adjustments_before, adjustments_after, latest: { id, state, failReason,
  tip, total, subtotal } }` (cents; `latest.state` is Zuppler's, e.g.
  `success`); `write.revision` = the order's revision after the re-read.
- Errors: 400 `invalid_edit` (with `detail`: bad amount, no reason, refund
  over Zuppler's total, tip $0, unsupported kind); 404 `order_not_found`;
  409 `not_pilot_restaurant` / `not_a_zuppler_order` / `order_cancelled`;
  502 `zuppler_read_failed` (nothing sent) / `zuppler_refused` / `in_doubt`.

### Zuppler status (ZX1, 2026-12-09, migration 079) — OFF by default

Brief `docs/briefs/2026-12-08-zx-zuppler-to-crm-cutover.md` §ZX1. When the CRM
dispatches a Zuppler order itself (ZX2, a restaurant switched to `crm`), it
tells Zuppler the order moved, so Zuppler's order screen and customer emails
follow the CRM's board instead of Shipday.

```
POST /api/crm/orders/:id/zuppler-status     (Bearer CRM_WRITE_KEY)
{ "action": "confirm", "actor": "dispatch@pfdworks.com" }          // actor optional, stored only
{ "action": "confirm", "duration_min": 15 }                         // confirm only: minutes added to the due time
{ "action": "prepare" } | { "action": "pickup" } | { "action": "delivery" }
```

`:id` is the bridge order id. Suggested mapping (ZX2): kitchen accepts →
`confirm`, ready → `prepare`, driver picked up → `pickup`, delivered →
`delivery`. `picup` is accepted as `pickup`. **`cancel` and `miss` are never
sent** (400 `invalid_status`). The bridge PUTs the URL of the order's own v4
link for that action, as customer-service.zuppler.com does
(`PUT orders-api /v4/orders/{uuid}/<action>.json`, body `{ "sender": "PFD CRM" }`,
report `docs/reports/2026-12-zuppler-status-actions.md`).

- **Off by default.** `bridge_settings.zuppler_status_mode` = `off` | `pilot`
  (only restaurants in `zuppler_status_pilot_restaurants`: bridge or CRM ids,
  comma separated; 079 fills it with the bridge restaurant(s) named Willie
  Mae's) | `live`. While off (or pilot, another restaurant) the bridge calls
  nothing, records the write as `would_send` and answers
  `200 { ok: true, sent: false, mode: "off", state: "would_send", reason: "mode_off", would_send: { method: "PUT", action, body } }`
  (`reason: "not_pilot_restaurant"` in pilot). So the CRM can be built and
  tested end to end with no Zuppler call.
- **Idempotent per (order, action).** Once `sent`, the same action again
  answers `200 { sent: true, replay: true }` and never calls Zuppler, whatever
  the mode is now. A `failed` action is tried again on the next request.
  While a call is in flight, a second request answers `sent: false,
  reason: "in_progress"`.
- **A failure never blocks.** Zuppler refusing or unreachable is still
  `200 { ok: true, sent: false, state: "failed", attempts, http_status, error, error_kind }`
  with `error_kind` = `network` | `server` | `rate_limited` | `auth` | `refused`
  (Zuppler said no, e.g. the order can't make that move) | `not_offered`
  (Zuppler shows no such action on the order now; nothing sent) | `shape`.
  Show it as a timeline note; never stop the click. Each request makes at
  most 3 tries (10 s each; 429 / 5xx / network retried).
- **Sent** = Zuppler answered 2xx and its body's `success` isn't `false`.
- Errors: 400 `invalid_status` (with `detail`); 404 `order_not_found`;
  409 `not_a_zuppler_order` / `order_cancelled`; 500 `bridge_error` (the
  bridge couldn't record it; nothing sent).
- Issues on `GET /api/crm/issues` (only while the mode isn't off):
  `zuppler_status_failing:<uuid>` (warning, on the order's restaurant) after
  3 failed tries on one order; `zuppler_status_down` (critical, fleet-wide)
  when every write has failed for 15 minutes with network / server / rate
  limit / sign-in errors and none got through.
- **The first live write is Nick's go** on a Willie Mae's test order
  (`zuppler_status_mode = 'pilot'`).

### Order changes (ZS1, 2026-12-02, migration 075)

Brief `docs/briefs/2026-12-01-zuppler-order-change-sync.md` §ZS1. Nick
2026-12-01: "if we change something on a Zuppler order it changes on the CRM
and vice versa ... ensure it's getting charged correctly." The bridge now
keeps every version of an order instead of overwriting it in place.

**What makes a change.** A Zuppler order is re-read (poller, reconcile,
webhook, "Order Updated" email, and since ZS1 a **hot re-read**: every open
Zuppler order due within the next 3 h or overdue by under 1 h - not
completed, not cancelled, no driver `picked_up` - is loaded from Zuppler at
most every 100 s, so an edit lands within **2 minutes**; capped at **60
LoadOrder calls a minute**, new orders and cancellations never held back by
the cap). A re-read that changes nothing writes nothing (no revision, and
`updated_at` does not move - before ZS1 every re-read moved it, so
`updated_at` was not a change signal for Zuppler orders). A re-read that
changes something writes one **revision**.

**Edits made after delivery (ZE1, 2026-12-15; no change to the feed's shape).**
Every "Order Updated" email causes a re-read (until something changed or the
email is 10 minutes old), unless a revision was stored after it arrived; an email with no receipt link is matched by the order number
in its subject. Orders past the hot window are re-read every 2 h on the first
day and once a day until 9 days after their due time (only orders placed from
Dec 8, 2026 on, up to 40 every 15 minutes; while
Zuppler rate-limits its search, up to 10 re-reads a minute in all). A charge staff add to a placed
order shows as its own entry in `items` and `line_items`, with `category` and
`menu_id` null and `item_id` = `adjustment:<Zuppler id>`; the money fields are
Zuppler's own totals, which already include it. A change found more than 2 h
after the due time never reaches the kitchen (`kitchen_notified: false`).

**The feed.**

```
GET /api/crm/order-changes?since=0&limit=200      (Bearer CRM_WRITE_KEY)

{
  "generated_at": "2026-12-02T23:05:00.000Z",
  "since": 0,
  "next_since": 17,
  "has_more": false,
  "changes": [
    {
      "cursor": 17,
      "order_id": "a1",
      "external_id": "7f3a…",            // Zuppler order uuid
      "order_source": "zuppler",
      "order_number": "1184",
      "ticket_no": 7,
      "restaurant": { "id": "940bf644-…", "crm_restaurant_id": "45bef1a1-…" },
      "rev": 1,
      "source": "zuppler",                 // zuppler | crm | phone (only zuppler is written today)
      "detected_via": "poll",              // poll | reconcile | email | webhook | crm_edit | unknown
      "detected_at": "2026-12-02T23:04:51.000Z",
      "money_delta": { "items_total": 30, "customer_total": 33 },   // cents, after - before, changed fields only
      "changed": ["items", "line_items", "items_total", "customer_total"],
      "items": { "added": ["Cheeseburger (No onion, Sauce +$0.30)"], "removed": ["Cheeseburger (No onion)"] },
      "due_time": null,                    // { from, to } when it moved
      "total": { "from": 19.16, "to": 19.49 },
      "summary": ["- Cheeseburger (No onion)", "+ Cheeseburger (No onion, Sauce +$0.30)", "TOTAL $19.16 -> $19.49", "ITEMS TOTAL $12.00 -> $12.30"],
      "changed_by": null,                  // who, when the source says (Zuppler's email doesn't today)
      "reason": null,
      "kitchen_notified": true
    }
  ]
}
```

- **Cursor.** `since` is the `next_since` of the last read (absent or `0` =
  from the start; not a whole number = 400 `invalid_cursor`). `limit`
  default 200, max 500; `has_more: true` means read again at once. A change
  is served once it is 5 s old, so the cursor never skips a revision that
  committed a moment late. Store `next_since`; be idempotent per
  `(order_id, rev)` - a replayed entry must be a no-op.
- **No customer PII.** Customer name, phone, email, address and the order
  notes are named in `changed` (e.g. `customer_address`) and in `summary`
  ("customer address changed"), never copied. Item lines are the printed
  lines with anything phone- or email-shaped removed.
- **Money.** `money_delta` is per field in cents (`items_total`, `tax`,
  `service_fee`, `delivery_fee`, `tip`, `discount`, `surcharge`,
  `included_tax`, `hidden_fee`, `customer_total`). The new values are on the
  order (`GET /api/crm/orders/:id`), as before. Who each delta belongs to is
  the CRM's existing field mapping (ZS2).
- **Who is charged** is unchanged: for a Zuppler order Zuppler charges the
  customer. This feed says what the order now says; whether Zuppler charged
  that is ZS3 (`docs/reports/2026-12-zuppler-write-and-payments-probe.md`).

**On order rows (list and detail), additive:**

- `revision` - how many times the order changed after it arrived; `0` = never.
- `last_change` - `{ rev, at, source, detected_via, money_delta }` of the
  newest change, or `null`. A list poll with `since=<ISO>` sees the row
  (its `updated_at` moved); compare `revision` with what the CRM has and
  read the feed for the detail.

**The kitchen.** An item, modifier or due-time change on an order not
completed and received today (the same rule as `update`) reaches the
restaurant the way a phone `update` does: an UPDATED slip on every channel
(printers: `queued_by = reprint:update:zuppler`, the ticket leads with
`*** UPDATED - ORDER #n ***` then what changed - `NEW TIME: 6:30 PM (was
6:00 PM)`, `+ item`, `- item`, `TOTAL $x -> $y`; the PC inbox `[UPDATED]`,
skipped for a CRM-orders-only PC as at ingest; the tablet push `UPDATED -
Order #n`), plus an **"Order changed <time>"** bar on the tablet's card and
ticket, and the tablet **rings** (the new-order chime) until somebody taps
the bar (`PATCH /api/orders/:id { change_seen: true }`). A money-only change
(tip, fee, discount, credit, a price change on the same lines) and any
change to a completed or older order is silent. Order rows also carry
`order_changed_at`, `order_change_summary` and `order_change_seen_at` for the
tablet (not in the CRM list shape).

**Not in this version:** revisions for phone-order updates (OE2 keeps its
`raw_payload.last_update`; `source: phone` is reserved), the CRM -> Zuppler
write (ZS4), the payments check (ZS3).

## ZDS receiver (capture) (ZX6a, 2026-12-09, migration 080)

Brief `docs/briefs/2026-12-09-zx6-zds-receiver.md` §ZX6a. A Zuppler delivery
market of type **DataDreamers** whose Base URL is
`https://pfd-order-monitor.vercel.app/api/zds` sends its calls here. The
paths, bodies and expected replies are not known yet, so for now the bridge
only **records** them. **It never creates an order**; ZX6b builds the real
receiver from these captures.

**Inbound (Zuppler -> bridge), not a CRM call.** Any method, `/api/zds` and
anything under it. The Location Key (`ZDS_LOCATION_KEY`) is looked for in
every header (whole value, `Bearer|Token <k>`, `name=<k>`, Basic user or
password), then the query, then the body.

| situation | reply |
|---|---|
| key found, `bridge_settings.zds_capture_reply = ok` (default) | 200 `{ "success": true }` |
| key found, `zds_capture_reply = unavailable` | 422 `{ "success": false, "available": false, "error": "delivery_unavailable" }` |
| no / wrong key | 401 `{ "success": false, "error": "unauthorized" }` |
| `ZDS_LOCATION_KEY` unset | 503 `{ "success": false, "error": "zds_not_configured" }` |

Every request is stored, including 401 / 503 ones (`auth_ok = false`). A
storage failure never changes the reply. `HEAD` gets the status only.

**Read the captures (CRM key):**

```
GET /api/crm/zds/requests?limit=50        (Bearer CRM_WRITE_KEY; limit 1-200)

{
  "generated_at": "2026-12-09T20:00:00.000Z",
  "limit": 50,
  "requests": [
    {
      "id": 12,
      "received_at": "2026-12-09T19:58:01.000Z",
      "method": "POST",
      "path": "/orders",                     // after /api/zds; "/" = the Base URL itself
      "query_keys": ["vendor_id"],           // names only
      "header_names": ["authorization", "content-type", "user-agent"],   // names only
      "content_type": "application/json",
      "body_format": "json",                 // json | form | text | empty
      "body_json": { "customer": { "name": "Ann", "phone": "[redacted]" }, "api_key": "[redacted]" },
      "body_text": null,                     // non-JSON bodies, at most 64 KB
      "size_bytes": 1834,
      "truncated": false,                    // body over 256 KB was cut before parsing
      "key_location": "header",              // header | query | body | none
      "auth_ok": true,
      "reply_mode": "ok",                    // ok | unavailable
      "response_status": 200
    }
  ]
}
```

**Redaction (at write time).** Stored as `"[redacted]"`: any value equal to
the Location Key; the value of any field named like
`key|token|secret|authorization|password`; the value of any field named like
a phone or email; any email address or formatted phone number inside any
string. Names and addresses are kept (the receiver needs them to map orders).
Header and query **values** are never stored. Rows older than **14 days** are
deleted.

**Health.** `/api/health` gains `zds: { requests_24h, last_at,
auth_failures_24h }` (numbers and one timestamp; `null` until migration 080
is in). Informational, never a 503 check.

## Email delivery (Automatic Email Manager restaurants)

Some restaurants print by watching a mailbox with AEM on a local PC rather
than with an Epson. For them the ticket travels as email; AEM prints whatever
arrives.

Writable on `POST /api/crm/restaurants/:id`:

| field | values |
|---|---|
| `print_method` | `printer` (default) \| `email` |
| `ticket_email_to` | the AEM-watched inbox; must be a valid address |
| `email_crm_orders_only` | `true` \| `false` (default) — migration 057 |

**CRM orders only** (057, Nick 2026-11-06). With `email_crm_orders_only: true`
and `print_method: "email"`, the PC-inbox ticket goes only for CRM orders
(`source: "phone"`, P- numbers; test orders too). A Zuppler order (`zuppler`,
or the older `email` ingest) skips the destination: no email job is written,
the orders feed's `email` is `{ state: "skipped", job_id: null, reason:
"Skipped — restaurant receives Zuppler email directly" }`, an order update
returns that channel as `{ ok: true, skipped: true, detail }`, and no
cancellation email goes either. **A manual `resend` always emails** (RS1,
2026-12-18: dispatch asked that a resend reach the email AND the tablet): the
order is resent to the PC inbox marked RESENT whatever its source, and the
order's email job then reads `sent`. Any other source skips with reason "Skipped — this restaurant's
PC email is for CRM orders only". `false` = the behaviour before 057. The rule
is `emailSkipReason` in `lib/email-routing.ts`. Roster rows carry
`email_crm_orders_only` (never null).

`print_method: "email"` is **refused with 400** unless `ticket_email_to` is
already set or sent in the same request. That configuration would silently
stop every ticket reaching the restaurant, and a refusal at the point of
change is cheaper than discovering it during service.

`GET /api/crm/restaurants` adds `print_method`, `ticket_email_to`, and
`email_delivery_ready` - false when a restaurant is set to email with no
address, so the console can show the problem before an order arrives.

### Test send

```
POST /api/crm/restaurants/:id/test-email
{ "to": "someone@example.com", "order_id": "<uuid>" }
```

Both optional. `to` overrides the destination - this is how a test reaches a
PFD address during setup instead of the kitchen. `order_id` renders a REAL
stored order rather than the built-in sample, which is what proves this
restaurant's own modifiers and totals survive the trip.

Response includes **`sent_to_restaurant`**. Surface it: without `to`, this
sends a real email to a real kitchen, and that should never be ambiguous in
the UI.

`order_id` must be one of this restaurant's orders (404 `order not found for
this restaurant` otherwise). A re-sent real order is marked (ET3): the body
starts `*** TEST RESEND — DO NOT MAKE ***` and the subject gains `[TEST]`
after the order number (`PFD ORDER #1183 [TEST] - PICKUP …`), so it still
matches the AEM rule and the kitchen does not cook it twice. The sample is
not marked.

```
GET /api/crm/restaurants/:id/test-email
-> { "from": "info@pfdworks.com", "print_method": "email",
     "ticket_email_to": "kitchen@example.com" | null,
     "latest_order": { "order_id": "<uuid>", "order_number": "1183",
                       "received_at": "2026-09-29T18:02:11Z" } | null }
```

What a "Send test ticket" picker needs before sending: the configured inbox
and the restaurant's latest real order (test orders excluded).

### Device test print

`POST /api/crm/devices/:id { "action": "test_print" }` returns **409** on a
device belonging to an email restaurant, pointing at the endpoint above. An
email restaurant has no printer to test.

### What the ticket looks like

Text only - no logo, raster header or QR. Those are bitmaps inside an ePOS
document and have no meaning in a mail body. Sent as `multipart/alternative`:
plain text, plus the same text in a monospace `<pre>`.

Always rendered at **normal** scale even when the restaurant is set to large
print. Enlarged lines lay out at 24 columns because the thermal head draws
them double-width; plain text cannot, so the ticket would come out ragged.

Subject format is a contract with the AEM rule at the restaurant:

```
PFD ORDER #{order_number} - {PICKUP|DELIVERY} {due time}
CANCELLED - ORDER #{order_number}
```

The cancellation subject deliberately does NOT start with `PFD ORDER`, so a
cancellation cannot print as though it were a new order.

### Monitoring

`email_send_failed` is **critical and pages**: an email job older than 5
minutes with no `sent_at`. For an AEM restaurant the email IS the ticket -
there is no queued job waiting on a printer that might come back, and nobody
at the restaurant sees anything at all.

Email restaurants never raise the printer-silence, never-checked-in or
no-printer checks.

## Messages (restaurant tablet <-> dispatch)

Added 2026-10-06 (Matt: "an ability for them to send our dispatch
messages"), migration 048 `restaurant_messages`. Two-way: the kitchen writes
from the tablet ("Message dispatch" in the header, with two quick picks), the
CRM polls the feed below and opens a dispatch ticket, and a dispatcher's reply
is POSTed back and shown on the tablet with a chime and an unread badge.

### New kitchen messages

`GET /api/crm/messages[?since=<iso>]` -> `{ checked_at, since, truncated, messages[] }`.

Kitchen-written messages only (`direction = from_restaurant`), **oldest
first**, at most 500 per read (`truncated: true` means read again with
`since` = the last one's `created_at`). `since` is **inclusive**
(`created_at >= since`), so the CRM must dedupe on `id`; that is what lets a
message written in the same millisecond as the last one read never be
skipped. Without `since`, the last 24 hours.

Each message:

```json
{
  "id": "uuid",
  "restaurant_id": "bridge uuid",
  "crm_restaurant_id": "CRM account id or null (unlinked)",
  "restaurant_name": "Willie Mae's Kitchen",
  "kind": "text | driver_late | order_problem | menu_change",
  "body": "Where's my driver?",
  "menu_changes": null,
  "created_at": "2026-10-06T19:14:03.120Z",
  "order": null
}
```

`order`, when the message is about one: `{ id, order_number, order_type,
customer_name, status, received_at, accepted_at }`. **Never** the customer's
phone or address. `driver_late` attaches the newest open delivery when there
is one (null otherwise); `order_problem` always carries the order the kitchen
picked. `kind` is there so priority can be set without reading the words.

**`menu_change`** (same day, Matt: "the restaurant keeps their menu up to date
on their own, then it goes to the CRM, then our agent updates that
restaurant's menus on all fronts"; then "updates need to be able to be made
on tablet"). It never carries an order. Two shapes:

- **Made on the Menu tab** (migration 049, the normal case once the CRM has
  pushed the menu - see below): `menu_changes` is set:

  ```json
  {
    "menu_id": "<the CRM menu snapshot id the kitchen was looking at>",
    "lines": ["price #1234 = 24.99", "86 #1235", "86 #1236"],
    "changes": [
      { "ref": "1234", "action": "set_price", "item": "Rib Plate", "line": "price #1234 = 24.99", "text": "Rib Plate: $22.99 to $24.99" },
      { "ref": "1235", "action": "sold_out", "item": "Banana Pudding", "line": "86 #1235", "text": "Banana Pudding: sold out until 11:00 AM tomorrow", "until": "2026-11-07T11:00:00-06:00" },
      { "ref": "1236", "action": "sold_out", "item": "Soup of the Day", "line": "86 #1236", "text": "Soup of the Day: sold out until turned back on", "until": null }
    ]
  }
  ```

  `lines` are in the CRM rules parser's exact grammar
  (`prs-crm/src/lib/menu-sync/parser.ts`, `RULES_GRAMMAR`) and name the item
  by the `ref` the CRM itself pushed: `price #<ref> = 24.99`, `86 #<ref>`,
  `un-86 #<ref>`, `rename #<ref> -> <new name>`. The CRM should feed
  `lines.join("\n")` to the **rules** parser - no model, nothing to
  interpret. `menu_id` says which snapshot the refs belong to; if the
  current menu is newer the refs may still match (Zuppler ids are stable),
  and if one does not the parser asks, as it does today. `body` is the
  same change in words for the ticket.

  **`until`** (brief 2026-11-07, MP2; additive, no migration) sits on each
  `changes[]` entry whose `action` is `sold_out`, and only on those. `lines`
  do not change: an 86 line is still `86 #<ref>`. The tablet asks "How long is
  it sold out?" and the bridge works the time out from the restaurant's hours
  (`restaurant_profiles.hours`) and `restaurants.timezone`:

  | Choice on the tablet | `until` |
  |---|---|
  | **Rest of today** (default) | ISO 8601 with offset: the next opening on a later service day (a service day runs to 4:00 AM local), or 4:00 AM local if no opening is on file |
  | **Back at…** (a time today or tomorrow) | ISO 8601 with offset: that time, always later than when it was sent |
  | **Until we turn it back on** | `null` |

  For the CRM's 86 op: copy a string to `payload.until`. For `null`, leave
  `payload.until` out (the op's schema takes an optional string, not null).
  A sold-out change with no `until` key (a message stored before this field existed) means Rest of today: work it out from the account's hours.
  A tablet still running the old page sends no choice, and the bridge fills
  in Rest of today itself, so newly stored sold-out changes always have the
  key. Nothing acts on `until` yet: bringing the item back is the CRM's job
  (brief MP2 step 3).

- **Typed** (no menu pushed to that tablet yet): `menu_changes` is null and
  `body` is the restaurant's own words, one change per line ("Ribs are now
  $24.99", "Out of banana pudding"). Parse `body` as today. There is no
  `until` here; the words may give a time.

Either way: a Menu update ticket plus a menu change set against the
restaurant's current menu. Approval, publishing to Zuppler / DoorDash /
ezCater and read-back verification run as for any other change set. **After
a publish (and after every nightly refresh), push the menu again** - that is
what clears "Sent to Premium" on the tablet and shows the kitchen the change
is live.

### Store: pause and hours (the partner portal, A3)

Migration 052. Two things the restaurant does from its own app, both
carried to the CRM by the existing message feed (`GET /api/crm/messages`),
which now returns `details` on every message:

- **`kind: "pause"`** - the restaurant paused or resumed online orders.
  `details` = `{ paused_until: <iso> | null, reason: string | null }`
  (`null` = turned back on). The bridge already applied it to
  `restaurants.online_paused_until`; the CRM mirrors it (stops web, Muse and
  phone orders for that restaurant) and opens its usual ticket so dispatch
  pauses any other ordering site. The tablet owns the pause: nothing the CRM
  pushes changes it.
- **`kind: "hours_change"`** - new weekly hours the restaurant asked for.
  `details` = `{ hours: { sunday: [{ open: "HH:MM", close: "HH:MM" }], ... }, note }`
  (every day present, `[]` = closed, up to two ranges, a close before the
  open = past midnight). The bridge changes nothing; the CRM applies it and
  pushes the profile back.

`PUT /api/crm/restaurants/:id/profile` (either id, `CRM_WRITE_KEY`) is that
push: `{ hours: <week as above> | null, hours_lines: ["Monday: 11:00 AM - 9:00 PM", ...], ordering_channel?: "zuppler" | "both" | "pfd" }`,
one row per restaurant, replaced whole. `"24:00"` is read as `23:59`. 400
`{ error, code: "invalid" }` for a bad shape, 404 `restaurant_not_found`.
`GET` returns the held lines and the live `online_paused_until`.

Neither kind can be sent through `POST /api/dashboard/messages`; only the
Store routes (`/api/dashboard/store/pause`, `/api/dashboard/store/hours`)
write them, with the restaurant from the session.

**Cook time and alerts on the tablet (KT1, prs-crm Ticket #779, 2026-10-28).**
The Store tab also sets the restaurant's default cook time and lists its own
printer/tablet alerts. Both routes take the restaurant from the session; no
CRM key, no new table.

- `POST /api/dashboard/store/cook-time { prep_minutes }` -> `{ prep_minutes }`.
  Writes `restaurants.prep_minutes` (migration 040), what Accept pre-selects.
  An Accept quick pick inside the kitchen's band (BT1, below); 400 `{ error, code }` otherwise.
  `GET /api/dashboard/store` now also returns `prep_minutes`. **The CRM's
  write is unchanged and already exists:** `POST /api/crm/restaurants/:id
  { prep_minutes }` (1-180, 400 `invalid_prep_minutes`; see the restaurant
  fields table), and the roster carries `prep_minutes`, so the CRM reads the
  number the kitchen chose there. No separate prep-minutes route was added.
- `GET /api/dashboard/alerts` -> `{ alerts: [{ key, severity, title, detail, since }], banner, checked_at }`.
  The same evaluation as `GET /api/crm/issues`, filtered to the session's
  restaurant and an allow-list of kinds (`device_silent`, `device_never_seen`,
  `restaurant_no_device`, `job_stuck`, `job_failed`, `restaurant_no_app_device`),
  in the kitchen's words (`lib/kitchen-alerts.ts`). `since` = `monitor_alerts.first_seen_at`.
  `banner` = the first critical title (plus "and N more"), or null; the
  tablet shows it over the orders. Evaluation cached 60 s per instance. The
  CRM's DM1 switch does not reach this list. Nothing is texted or emailed
  to the restaurant (Nick 2026-10-28).

### Statements on the tablet (the partner portal, A1)

`PUT /api/crm/restaurants/:id/statements` (either id) replaces the restaurant's
closed weeks for its Money tab (migration 051; prs-crm brief
2026-10-24 "run everything from the CRM" §2). One row per restaurant per week,
upserted on `(restaurant_id, period_start)`; a week not in the push is left as
it was.

```json
{
  "statements": [
    { "period_start": "2026-10-13", "period_end": "2026-10-19", "statement_no": "WM-20261013",
      "payment_status": "paid | pending | held | failed | skipped | none",
      "paid_at": "2026-10-28T15:00:00Z", "payment_date": "2026-10-28", "payment_ref": "ACH 1234",
      "order_count": 132, "amount_due_cents": 412355,
      "view_url": "https://crm.pfdworks.com/api/statements/view/<token>",
      "pdf_url": "https://crm.pfdworks.com/api/statements/view/<token>?format=pdf",
      "generated_at": "2026-10-21T12:00:00Z",
      "payload": { "lines": [{ "label": "Food", "amount": "$5,000.00" }] } }
  ]
}
```

- `amount_due_cents` is the CRM's frozen `netPayable` in cents. The bridge
  computes nothing: a week with no amount is a refused push (400
  `{ error, code: "invalid" }`), never a $0 line. One bad week fails the
  whole push.
- `view_url` / `pdf_url` are the CRM's own no-session statement links (the
  ones the statement email carries); the app opens them in a new tab. Only
  https links on the CRM's host are accepted (`CRM_STATEMENT_ORIGINS`,
  default `https://crm.pfdworks.com`).
- `payload` is whatever restaurant-facing summary the CRM chooses to send,
  stored as sent for a later page - never a commission, rate or fee.
- `payment_status` `none` = the week has not been allocated to a payment run
  yet (the CRM's `null`); `skipped` = nothing to pay.
- Limits: 60 weeks per push. The CRM pushes a restaurant's recent history on
  close period, on every send / regenerate and on mark paid.
- `GET` (same key) returns the held weeks' summary for a check that a push
  landed.

The tablet reads its own weeks through `GET /api/dashboard/statements` (the
session client, RLS); a restaurant can read, never write.

### The menu on the tablet

`PUT /api/crm/restaurants/:id/menu` (either id) replaces the restaurant's
menu for its Menu tab. One row per restaurant; the whole menu every time.

```json
{
  "menu_id": "<menu snapshot id>",
  "source": "zuppler | csv | crm_edit",
  "categories": [
    { "ref": "<category ref>", "name": "Plates",
      "items": [{ "ref": "<item ref>", "name": "Rib Plate", "price_cents": 2299, "available": true, "description": "Half slab" }] }
  ]
}
```

- `ref` is what the CRM's own parser resolves `#<ref>` to (`entryRef`: the
  Zuppler external id, or `crm:<row uuid>` for a CSV row). Every category and
  item needs one; a duplicate item ref or a missing ref fails the whole push
  (400 `{ error, code: "invalid" }`), so the kitchen can never edit an item
  the CRM cannot find.
- `price_cents` is the price the **restaurant** sees - its own price
  (`base_price_cents`), not a channel's marked-up one.
- `available` defaults to true; `description` is optional.
- Limits: 200 categories, 4,000 items, names 200 characters.

-> 200 `{ restaurant_id, crm_restaurant_id, menu_id, item_count, pushed_at }`;
404 `{ code: "restaurant_not_found" }`. `GET` the same path returns
`{ menu: { menu_id, source, item_count, pushed_at } | null }` to confirm a
push landed. The tablet reads it every five minutes and on opening the tab.
Modifier groups and options are not on the tablet yet; the kitchen types
those, or calls.

### Dispatch reply

`POST /api/crm/messages` `{ restaurant, body, author?, ticket_no? }` -> 201 `{ message }`.

- `restaurant`: either id (bridge uuid or CRM account id; the two-id rule).
- `body`: 1-1000 characters after trimming.
- `author`: the name the kitchen sees ("Kayla"). Send a first name, not an
  email. Optional; the tablet shows "Dispatch" without it.
- `ticket_no`: the CRM ticket number, shown on the tablet as "ticket #1042".
  A leading `#` is dropped.

Refusals: 400 `{ error, code: "invalid" }`, 404 `{ error, code:
"restaurant_not_found" }`. The returned `message` carries `id`,
`restaurant_id`, `crm_restaurant_id`, `direction: "to_restaurant"`, `body`,
`author`, `crm_ticket_no`, `created_at`.

The tablet polls its thread every ~20 s, so a reply shows within about half a
minute. It chimes once if the tablet's sound is armed, and shows "Dispatch
replied" until the panel is opened. Opening the panel sets `read_at` on every
reply.

### PFD Partner, the owner's phone app (PA1, migration 054)

The app signs in as the restaurant's own login and then calls the tablet's
`/api/dashboard/*` routes with `Authorization: Bearer <supabase access token>`
(`supabaseServer()` honours it; same user, same RLS). Its own routes, no CRM key:

- `POST /api/app/code { phone }` -> `{ ok: true }`. Texts a 6-digit code when the phone is on
  file for a restaurant; the same answer when it is not. 3 codes per phone per 10 minutes.
- `POST /api/app/verify { phone, code, restaurant_id? }` -> session. `409 { choose: [{id, name}] }`
  when the phone is on file for several restaurants.
- `POST /api/app/login { username, password }` -> session (the tablet login).
- `POST /api/app/refresh { refresh_token }` -> `{ access_token, refresh_token, expires_at }`.
- `GET /api/app/me` -> `{ restaurant: { id, name } }`.
- `POST /api/app/push-token { token, platform?, owner_name? }`, `DELETE { token }`.
- `GET /api/dashboard/orders` (PA3) -> `{ orders: [...], kitchen: { prep_minutes, timezone } }`: the
  last 30 hours of the restaurant's orders, newest first (max 200), with the ready-timer fields
  (`accepted_at, ready_minutes, ready_by, ready_at`). Session or Bearer, RLS as the restaurant; the app's
  Orders tab. Writes stay on `PATCH /api/orders/:id`.
- `GET /api/dashboard/sales?from=YYYY-MM-DD&to=YYYY-MM-DD` (PA6, 2026-10-27) -> `SalesReport`
  (`lib/sales.ts`): totals in cents (`orders, food_cents, paid_cents, tax_cents, fees_cents, tip_cents,
  discount_cents, average_cents, cancelled, to_check`), `days[]`, `channels[]`, `payments[]`,
  `top_items[]`, `rows[]` (newest first; `day` is `YYYY-MM-DD`, first name only, `checks[]` such as
  "No price on Ribs"), `truncated`. Restaurant's local days, inclusive, at most 366; either end
  omitted = today. 400 `{ error }` for a bad range. Session or Bearer, RLS as the restaurant, paged
  reads (a single read is capped at 1000 rows), at most 5000 orders.
- `GET /api/dashboard/sales/:id` -> `{ receipt }`: items with `price_cents` and `unpriced`, the
  money lines (zero lines omitted, discount negative), `paid_cents`, `payment`, `checks`.
- `GET /api/dashboard/sales/export?from&to` -> `text/csv`, one line per order oldest first,
  cancelled marked; 413 `{ error }` past 5000 orders. Never a phone or address.
  The web dashboard's "Past week" tab is now "Sales" on the same routes.
- A session is `{ access_token, refresh_token, expires_at, restaurant: { id, name }, owner_name }`.

For the CRM (`CRM_WRITE_KEY`):

- `GET /api/crm/restaurants/:id/owner-phones` -> `{ phones: [{ phone, name, created_at }] }`.
- `PUT /api/crm/restaurants/:id/owner-phones { phones: [{ phone, name? }], actor? }` replaces the
  list (US numbers, E.164 stored, at most 10).
- `GET /api/crm/messages` rows now carry `author`: the owner's name when the app sent the
  message, null from a tablet.
- `POST /api/crm/messages` (a dispatcher reply) also pushes to the restaurant's signed-in phones.

### The order ready timer (PA5, migration 055)

Matt, 2026-10-26: the restaurant sets when the order will be ready, taps READY
when it is, and the driver sees the same clock. The tablet and the PFD Partner
app (Bearer) use one route, `PATCH /api/orders/:id` (restaurant session + RLS),
one action per call:

| Body | Does |
|---|---|
| `{ accepted: true, minutes? }` | Accept. Stamps `accepted_at` once (a second call hands back the row) and sets `ready_minutes` / `ready_by = accepted_at + minutes`. `minutes` 1–180, default the restaurant's `prep_minutes` plus any busy boost (BT1). A **scheduled** order (due more than 2 h out, SC1) takes no minutes: `ready_minutes = null`, `ready_by = due_time`. |
| `{ ready: true }` | READY. Stamps `ready_at` once (also `accepted_at` if nobody accepted). `409 order_completed` / `order_cancelled`. |
| `{ minutes }` | Re-time an accepted, not-ready order: `ready_minutes = minutes`, `ready_by = accepted_at + minutes`. `409 not_accepted` / `already_ready` / `order_completed` / `order_cancelled`. |
| `{ status }` | unchanged (`new`, `opened`, `completed`, `printed`). |

`400 invalid_minutes` for minutes outside 1–180 or not whole, `400 invalid_body`
for `ready` with `minutes`. Every success returns `{ order }` (the full row). The
CRM reads the result from `GET /api/crm/orders` (`ready_minutes`, `ready_by`,
`ready_at`, above); nothing is pushed to it.

### Busy-time cook time (BT1, Ticket #948, migration 058)

The kitchen adds minutes for a busy spell, within limits the bridge enforces, and
every cook-time change from any source is a log row the CRM can read. Boost, limits
and log live here; the CRM needs no migration.

**Limits.** Defaults: boost at most **+30 min**, length at most **2 h**, the kitchen's
own default cook time inside a **10–45 min** band. Per-restaurant overrides are written
only by the CRM. `restaurants` has no write policy for a restaurant session, so the
routes below are the only way in. The CRM's own `prep_minutes` write stays 1–180,
outside the band.

**Tablet routes** (restaurant from the session):

| Route | Does |
|---|---|
| `POST /api/dashboard/store/busy { minutes, length_minutes }` | Starts a boost. Ends at that length or at closing (`restaurant_profiles.hours`), whichever is first. 400 `boost_too_big` / `busy_too_long` / `invalid_boost` / `invalid_length`; 409 `busy_already_on` (End it first; a boost cannot be stretched). Returns `{ busy, changed }`. |
| `POST /api/dashboard/store/busy { end: true }` | Ends it. `{ busy: null, changed }`; `changed: false` when none was on. |
| `POST /api/dashboard/store/cook-time { prep_minutes }` | 400 `outside_band` ("Ask dispatch to change it") / `invalid_cook_time`. |
| `GET /api/dashboard/store` | Also `accept_minutes`, `busy`, `cook_limits`. |
| `GET /api/dashboard/orders` | `kitchen` also carries `accept_minutes`, `busy` (PFD Partner). |

`PATCH /api/orders/:id { minutes }` (Running late) takes an optional `author`, the
PFD Partner owner's name, for the log.

**Accept during a boost.** With no `minutes` sent, `ready_minutes` = default + boost and
`ready_by` = `accepted_at` + that. With `minutes` sent, the kitchen's pick stands. An
order accepted before the boost keeps its ready time; the kitchen moves those with
Running late. Accept itself is not a log row.

**CRM routes** (`CRM_WRITE_KEY`, `:id` is either id):

| Route | Returns |
|---|---|
| `GET /api/crm/restaurants/:id/cook-time?limit=20` | `{ prep_minutes, accept_minutes, busy, limits, default_limits, log }`, `log` newest first, `limit` at most 500 |
| `POST /api/crm/restaurants/:id/cook-time { action: "end_busy", actor? }` | `{ ok, changed, prep_minutes, accept_minutes, busy, limits, default_limits }`; `changed: false` when none was on |
| `POST /api/crm/restaurants/:id/cook-time { action: "set_limits", limits, actor? }` | the same. `limits`: any of `max_boost_minutes` (1–120), `max_length_minutes` (1–720), `band_min`, `band_max` (1–180); `null` = back to the default. 400 `invalid_limits`. A boost already running is not cut short. No log row: audit it in the CRM |
| `GET /api/crm/cook-time/changes?after=&since=&restaurant_id=&limit=` | `{ changes, next_after, has_more, active_busy, generated_at }`, oldest first, `limit` default 200, at most 500. 400 `invalid_cursor` / `invalid_since` |
| `GET /api/crm/orders?date=...&cook_after=<id>` | the order feed plus `cook_time: { changes, next_after, has_more, active_busy }`, or `cook_time: { error }` when that read failed (the orders still arrive). Absent without `cook_after`. Not limited by `date`. 400 `invalid_cursor` |

404 `restaurant_not_found` on any unknown id. Other errors are `{ error }`, with `code`
where shown.

**Reading "what changed".** Start at `after=0` (or `cook_after=0`) and store `next_after`
for the next read. It stays the same when nothing is new; while `has_more` is true, read
again. **The cursor is the id, not a time:** an expiry is dated when the boost ended and
written by the one-minute monitor cron afterwards, so a time cursor would skip it. `since`
(on `created_at`) is for counts such as "today" and can miss a just-written expiry.
Expiry reaches the log within about a minute, but `busy`, `accept_minutes` and
`active_busy` already go by the clock, so they stop at the end time exactly.

A change row:

```json
{
  "id": 42,
  "restaurant": { "id": "<bridge uuid>", "crm_restaurant_id": "<CRM account id>", "name": "..." },
  "kind": "running_late",
  "source": "tablet",
  "actor": "firecrackers",
  "before_minutes": null, "after_minutes": null, "boost_minutes": null, "expires_at": null,
  "order_id": "<uuid>", "order_number": "1196",
  "before_ready_by": "2026-11-06T22:40:00+00:00", "after_ready_by": "2026-11-06T22:50:00+00:00",
  "minutes_added": 10,
  "created_at": "2026-11-06T22:31:00+00:00"
}
```

| `kind` | Filled in |
|---|---|
| `default_change` | `before_minutes`, `after_minutes` |
| `boost_start` | `before_minutes` (default), `after_minutes` (default + boost), `boost_minutes`, `expires_at` |
| `boost_end` | `before_minutes` (default + boost), `after_minutes` (default), `boost_minutes`, `expires_at` (when it would have ended) |
| `boost_expire` | as `boost_end`, `actor` null, `created_at` = when it ended |
| `running_late` | `order_id`, `order_number`, `before_ready_by`, `after_ready_by`, `minutes_added` (null when there was no ready time before; negative if it moved earlier) |

`source`: `tablet`, `partner_app`, `crm`, `system` (expiry only). `actor`: the tablet login's
username, the PFD Partner owner's name when the app sends `author`, the CRM's `actor`, or null.
`active_busy` rows: `{ minutes, started_at, until, started_by, restaurant }`. A default change
that does not change the number writes no row. A failed log write is logged on the server and
does not undo the change.

## POS: PFD orders into the restaurant's Square (W1/W2, migration 082, 2026-12-17)

Brief: prs-crm `docs/briefs/2026-09-25-pos-square-clover.md`. Additive: the printer and the tablet are unchanged; `orderDestinations()` does not know about the POS.

Every order the bridge ingests is queued for the restaurant's POS when it has a `connected` connection (Zuppler orders only when `skip_zuppler_orders` is false, since Zuppler can inject its own). `/api/pos/push-worker` (cron, every minute) sends it: Square `CreateOrder` with ad-hoc lines and a PICKUP fulfillment (delivery orders too: a PFD driver picks up, and Square never shows API-created DELIVERY orders in Order Manager), then one `EXTERNAL` payment ("Premium Food Delivery") for Square's own total, so the order is fully paid and reaches Order Manager and the kitchen printer. The PFD order id is the idempotency key. Network/429/5xx retry 1, 2, 4, 8 min (five tries); other 4xx fail once. A refused token sets `reauth_required`.

Bridge env: `POS_TOKEN_KEY` (32+ chars; encrypts tokens and signs the OAuth state), `SQUARE_APPLICATION_ID`, `SQUARE_APPLICATION_SECRET`, `SQUARE_ENVIRONMENT` (`sandbox` | `production`), optional `POS_REDIRECT_BASE`. The Square app's OAuth redirect URL must be `https://pfd-order-monitor.vercel.app/api/pos/square/callback`.

`GET /api/crm/restaurants/:id/pos` (either id, CRM write key) ->
```json
{ "connected": true, "status": "connected", "kind": "square", "environment": "production",
  "merchant_id": "...", "location_id": "...", "location_name": "Willie Mae's",
  "skip_zuppler_orders": true, "connected_by": "matt", "connected_at": "...", "last_push_at": "...", "last_error": null,
  "recent": [{ "order_id": "...", "state": "sent", "attempts": 1, "error": null, "sent_at": "...", "total_cents": 3706, "warnings": null, "created_at": "..." }],
  "square_ready": true }
```
`status`: `not_connected` | `needs_location` | `connected` | `reauth_required` | `disabled`. Never a token.

`POST /api/crm/restaurants/:id/pos`:
- `{ "action": "connect", "kind": "square", "actor": "matt" }` -> `{ "authorizeUrl", "redirectUri", "environment" }`. Open `authorizeUrl` for the owner; the signed state lasts ten minutes. Square returns them to `/api/pos/square/callback`, which saves the connection and picks the location (a picker page when there are several).
- `{ "action": "test", "actor"? }` -> `{ "ok", "pos_order_id", "total_cents" }`: a $1.00 "PFD TEST - DO NOT MAKE" paid by PFD as an external payment (no money moves).
- `{ "action": "set_skip_zuppler", "value": false }` -> `{ "ok" }`
- `{ "action": "disconnect" }` -> `{ "ok" }` (revoked at Square, best effort, and deleted).

Errors: 404 `restaurant_not_found` / `not_connected`; 503 `pos_not_configured` / `square_not_configured`; 409 `not_ready`.

### Clover (W3, 2026-12-17, no migration)

Same table, same endpoints, `kind: "clover"`. Connect: `{ "action": "connect", "kind": "clover", "actor"? }` -> `{ "authorizeUrl", "redirectUri", "environment" }`; Clover returns the owner to `/api/pos/clover/callback?code&merchant_id&client_id&state`. The first Connect on a merchant that has not installed the app goes through Clover's App Market, which installs it and returns with no code or state; the callback then says to press Connect Clover again, and the second pass returns the code. A Clover merchant is one location, so `location_id` = `merchant_id`, `location_name` = the merchant's name, and the connection is `connected` at once (no picker). GET adds `"clover_ready": true` beside `square_ready`. `test` and the worker send: atomic order (ad-hoc lines; quantities up to 20 repeat the line, bigger ones go as one "Nx" line; tax as a "Tax (collected by PFD)" line), then a payment record for Clover's own total against the merchant's "Premium Food Delivery" external tender (made once if missing), then `print_event` on the default order printer (a failed print is a warning, not a failure). `fee_cents` is 0. Clover has no create idempotency key, so a retry after a lost response can duplicate an order. `disconnect` deletes the tokens only: Clover has no revoke, the owner uninstalls the app in Clover.

Bridge env: `CLOVER_APP_ID`, `CLOVER_APP_SECRET`, `CLOVER_ENVIRONMENT` (`sandbox` | `production`, default production). The Clover app's Site URL must allow `https://pfd-order-monitor.vercel.app/api/pos/clover/callback`; permissions: Merchant read+write (tenders), Orders read+write, Payments write. Errors add 503 `clover_not_configured`. Facts cited in `docs/reference/clover-orders.md`.

## Standing rules

- **Two ids, and `restaurant_id` in CRM calls is the CRM account id; the
  bridge resolves it** (2026-09-17). Every restaurant here has its own
  uuid (`restaurants.id`, what the roster returns as `id`) and the CRM's
  account id beside it (`restaurants.crm_restaurant_id`, what the roster
  returns as `crm_restaurant_id`). They are different values — the bridge
  creates its row with a fresh uuid. Every `/api/crm/restaurants/:id/*`
  path segment, `POST /api/crm/tablets/bind`'s `restaurant_id` and
  `POST /api/crm/tablets/link`'s `restaurant_id` accept **either**; the
  bridge looks both columns up (`lib/restaurant-ref.ts`) and works with
  its own id from there, so the CRM may send `accounts.id` straight from
  its tablets inventory. Responses always carry the bridge's `id`.
- **QR points at the restaurant's own website.** The Zuppler ordering page is
  fallback-only, for restaurants with no site of their own.
- Email delivery is an interim bridge. These sites still move to Epson
  printers later; the printer path is not weakened to support it.
- Large print is a per-station accessibility setting. It is the default for
  all restaurants; a station that wants standard sets `text_scale` on the
  device.

### Owner login email (partner portal, 2026-11-02)

`POST /api/crm/restaurants/:id/owner-invite` (either id) emails a restaurant
owner a link to choose their own password for the partner portal, from
info@ (the same gmail.send grant as tickets and statements).

```json
{ "email": "owner@example.com", "actor": "nick@pfdworks.com", "preview": false }
```

- No account for the address: one is created (Supabase invite link) and linked
  to the restaurant as `restaurant_users.role = 'owner'`. Existing account: a
  recovery link instead, so sending again fixes an expired link or a lost
  password. An existing link keeps its role.
- The owner login is separate from the tablet login. The tablet's username,
  stored password and Show password are untouched.
- The email links to `/set-password?token_hash=…&type=invite|recovery`.
  Opening it spends nothing; the token is exchanged by `verifyOtp` when the
  owner presses Set my password, so a mail scanner cannot burn it.
- The response never carries the link or a password:
  `{ ok, email, type: "invite" | "recovery", sent: true, subject, messageId }`.
  `502` when the email failed after the login was set up (safe to retry).
- Refused (400) for a `@tablet.pfdworks.com` address, (409) for a PFD admin.
- `preview: true` returns `{ subject, html, text }` with a placeholder link
  and changes nothing.
- Clears `password_current` for that link (the owner picks the password, so a
  copy kept from an admin "Set new password" would go stale).
- Audited in `restaurant_login_audit` (`created` / `password_reset`, note says
  "owner login email"), never with the link.
- Base URL for the link: `PORTAL_BASE_URL`, else the request's own origin.

## Advance orders held for Eatabit restaurants too (2026-11-11)

Matt: "when we are sending orders to our flashed eataabits they are alerting them to early for advanced orders they need to get it when we send the order in". The 45-minute advance hold (lib/advance-order.ts, CRM Ticket #1429) applied only to restaurants with the tablet app, so an Eatabit-only restaurant printed and flashed the moment a later order was placed. It now also holds a restaurant with an active PFD Eatabit: the paper is queued at `due - 45 min` by the same minute sweep.

How ingest knows: an Eatabit's poll (`/api/print/epson`, User-Agent `pfd-eatabit...`) writes `print_devices.printer_name` = "PFD Eatabit <version>" (`eatabitPrinterName`). No migration; the CRM devices list already shows `printer_name` as the model. Epson-only and email restaurants are unchanged (print at once). A box that has not polled since this deploy is not recognised until its next poll (seconds).

## Advance orders: every restaurant, 60 / 90 / 120 minutes, and Send to kitchen (2026-11-11)

Matt: "they all need to be the same but lets switch it to one hour and dispatch needs to be able to send earlier if needed maybe we auto send larger orders earlier $150+ 1.5 hours early $250+ 2 hours early". Supersedes the tablet-or-Eatabit rule above.

- **Every restaurant is held**: tablet, Eatabit, Epson, and the PC email the bridge sends. The hold is decided at ingest before either the email or the printer path. Zuppler's own emails to a PC are Zuppler's and are not held.
- **Tablet and Partner app (061, Kayla 2026-11-12)**: a held order is also off the restaurant's tablet and Partner app (no card, no chime, no push) until it is released. `orders.kitchen_hold_until` = its release time, set at ingest; the minute sweep and `send_to_kitchen` clear it and send the new-order alert then (`releaseToTablet`). A time already past counts as released, so a missed sweep can delay the chime but never hide the order. `send_to_kitchen` answers `to: "tablet"` when only the tablet got it.
- **Window**: base 60 min (`DEFAULT_ADVANCE_HOLD_MINUTES`, `ADVANCE_HOLD_MINUTES` env still overrides the base); customer total $150+ -> 90 min, $250+ -> 120 min (`advanceWindowMinutes`). A base above a tier is never shortened.
- **Release**: the minute sweep sends to printers or the PC email (`sendOrderToKitchen`, never twice: a printer job or an email job ends it; a tablet push row does not).
- **`POST /api/crm/orders/:id/actions {action: "send_to_kitchen", actor}`**: dispatch sends a held order now. `{ ok, action, to: "printer" | "email", printers }`. 409 `already_sent` | `no_printer` | `zuppler_emails_it`; 404 `not_found`; 409 `order_settled` for cancelled/completed. Job `queued_by` = `advance_release:crm:<actor>`.
- `advanceReleaseAt(order, base)` (pure) gives the release time for the CRM's "Goes to the kitchen at".


## The order box (066, 2026-11-25)

PFD's touchscreen order box prints through Server Direct Print like an Eatabit (User-Agent `pfd-eatabit/<version> orderbox`; `printer_name` becomes `PFD Eatabit <version> Order Box`, so the all-text ticket and the advance-order hold still apply). Everything its screen does goes through `POST /api/print/box` with the device key. Rules: `lib/orderbox.ts`; handlers: `lib/orderbox-server.ts`.

### What the CRM sends

- **Driver on the way:** `POST /api/crm/orders/:id/actions { action: "driver", driver: { name, status, eta_at } | null }`. First name only. `status` is `assigned`, `at_pickup` or `picked_up`. `eta_at` is when the driver should reach the restaurant (ISO), or null. `null` clears it. Answers `{ ok, action, changed }`; an unchanged push answers `changed: false` and writes nothing. The order feed carries what was last pushed as `box_driver: { name, status, eta_at } | null` (not `driver`: the CRM already adds its own `driver` to order rows), so the sync compares before pushing.
- **Remote commands:** `POST /api/crm/devices/:id { action: "box_command", command: "reboot" | "screenshot" | "reprint", order_number? }`. One at a time; a new one replaces one not done. The box gets it on its next sync (about 15 s) and reports back; it is offered again after 5 minutes without a report and dropped after a day.
- **Screenshot:** `GET /api/crm/devices/:id/screen` returns the latest PNG (half size), `X-Taken-At` header; 404 `no_screenshot` before the first one.
- **Idle-screen line:** `POST /api/crm/devices/:id { action: "box_promo", text }` sets `restaurants.box_promo` (120 characters, ASCII; null clears).
- `GET /api/crm/devices` adds `order_box: { printer_status, printer_status_at, link, promo, command, screenshot_at } | null` (null for every device that is not an order box).

### What the CRM reads

- **Deny (Uber Eats only):** the feed's `kitchen_denied: { at, code } | null`. `code` is one of Uber's `CAPACITY`, `ITEM_AVAILABILITY`, `STORE_CLOSED`, `OTHER`. The CRM denies the order with Uber using that code and then cancels the kitchen copy with the `cancel` action. Only an unaccepted Uber Eats order can be denied on the box.
- **GOT IT** stamps `accepted_at` exactly as the tablet's Accept does, so the Uber accept cron and every ready-timer reader work unchanged. **READY** stamps `ready_at`; **Running late** moves `ready_by` and writes a cook-time log row (`source: tablet`, `actor: Order box`). **Busy**, **Pause** and **86** write the same rows and messages as the tablet (`author: Order box` on messages).
- **Health:** `order_unaccepted:<order>` now also covers restaurants with an active order box (detail says GOT IT on the order box). New `printer_paper:<device>`: warning for paper low, critical for out of paper / cover open; it also shows on the kitchen tablet.

### The box's own protocol (for reference)

Form fields `ID=<key>&Action=<action>`. Reply: `key=value` lines, `ok=1|0` first, `error=` with words the box shows as they are.

| Action | Fields | Does |
|---|---|---|
| Sync | | `now`, `name`, `prep`, `busy`, `paused`, `unread`, `today` (orders, sales cents, avg cents, top item), `promo`, `cmd` when queued, `msg` x3, `o` x30 |
| Ack | Order, Minutes? | Accept (GOT IT) |
| Ready | Order | READY |
| Late | Order, Add=5/10 | Running late |
| Prep | Order, Minutes | Accept with minutes, or re-time |
| Busy | Add, For / End=1 | Busy boost |
| Pause | For=15/30/60/120/today / End=1 | Pause online orders |
| Msg | Kind, Order? | Quick message to dispatch |
| Read | | Mark dispatch replies read |
| Menu / Item86 | Ref, Out=1/0, For=today/off | 86 for the rest of today (`For=off`: until turned back on), or back on |
| Price | Ref, Cents | A new price, sent as the tablet's `set_price` menu change |
| Stats | Days=1/7 | The Stats screen (below) |
| Deny | Order, Code | Refuse an Uber Eats order |
| Health | Printer, Link | Paper / cover status, WiFi or backup link |
| Done | Cmd, Result | A remote command finished |
| Reprint | Order | Queue the order to the restaurant's printers |
| Shot | W, H in the query; RLE RGB565 body | Screenshot |

`o=` fields: `id|number|source|type|status|accepted|ready_by|ready_at|driver|driver_status|driver_eta|denied|customer|items|received|due|total_cents` (times are epoch seconds, 0 = none; `total_cents` from 2026-12-04).

### Stats, prices and hiding items (box firmware 1.2, 2026-12-04)

Matt 2026-12-03: "can you add a stats screen? could they see there menu? do simple updates on items change price block item?"

- **Sync**: each `o=` line gains a 17th field, `total_cents` (food, `items_total`). Every listed order gets `oi=order_id|item name|options and note` lines (up to 8 per order, 160 in all, orders still in the kitchen first; finished ones too since 2026-12-04, so opening any order shows its items). 1.1 boxes read the first 16 fields and skip `oi`.
- **Menu** adds a `price=ref|price_cents|pending_cents` line after each `item=` line (`pending_cents` 0 = no price change waiting). A separate line so 1.1 boxes, which skip keys they don't know, read the menu as before.
- **Price** (`Ref`, `Cents` 1-99900) and **Item86 `For=off`** go through `parseMenuEdits` exactly like the tablet's Menu tab: one `restaurant_messages` row, `kind=menu_change`, with `menu_changes.lines` (`price #ref = 17.49`, `86 #ref`). Nothing changes on the live menu until the CRM publishes it, the same review the tablet's changes get. `For=off` is the tablet's "Until we turn it back on" (`until: null`). The rate limit is the messages one.
- **Stats** (`Days=1` today vs the same weekday last week up to the same time; `Days=7` the last seven days vs the seven before), from `lib/orderbox.ts` `boxStats`:
  - `stats=days|orders|salesCents|avgCents|readyAvgMin|onTimePct` (ready time = GOT IT to READY; on time = READY no later than the promised time plus a minute; -1 = nothing measured)
  - `prev=orders|salesCents`
  - `bar=label|count`, oldest first: hours (`11a`, `6p`) for today, weekdays for seven days
  - `top=count|name`, up to 3
  Cancelled and test orders are left out, the same as `today`.

### Eatabit 2.10 on the box channel (2026-12-02)

PFD-flashed Eatabits from firmware 2.10.0 (`printer_name` "PFD Eatabit 2.10.0" or later) use the same `/api/print/box` endpoint: PRINT acknowledges the order (`Ack`), holding PRINT on an order marks it `Ready`, the box reports paper (`Health`) and takes `reboot` and `reprint` commands (not `screenshot`: there is no frame buffer). `lib/orderbox.ts` `boxChannelKind(printer_name)` returns `"orderbox"`, `"eatabit"` or null, and health and the CRM device list use it:

- `order_unaccepted` covers restaurants with an active order box **or** Eatabit 2.10+.
- `printer_paper` covers both.
- `GET /api/crm/devices` `order_box` is set for both and gains `kind: "orderbox" | "eatabit"`.
- Sync adds `close=<epoch>`: when today's open hours end, 0 when closed or no hours on file. Eatabit 2.10 prints its end-of-day slip once that time passes.
