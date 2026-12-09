-- ============================================================================
-- Migration 079: order status back to Zuppler (ZX1 / ZA6), OFF by default
-- ============================================================================
--
-- Brief docs/briefs/2026-12-08-zx-zuppler-to-crm-cutover.md §ZX1. When the
-- CRM dispatches a Zuppler order itself (instead of Shipday), it tells Zuppler
-- the order moved: confirm, prepare, pickup, delivery. The bridge sends the
-- call customer-service.zuppler.com makes (PUT the order's own v4 link, report
-- docs/reports/2026-12-zuppler-status-actions.md). Never cancel or miss.
--
--   bridge_settings        zuppler_status_mode = off | pilot | live (DEFAULT
--                          off: nothing is sent; requests are recorded as
--                          would_send)
--                          zuppler_status_pilot_restaurants = bridge
--                          restaurants.id and/or CRM account ids, comma
--                          separated; default = the bridge restaurant(s) named
--                          Willie Mae's (the brief's pilot), '' if none match
--   zuppler_status_writes  one row per (order, action): the idempotency key,
--                          what was (or would be) sent, tries, the last error
--
-- The first live write is Nick's go on a Willie Mae's test order (brief §4
-- STOP). Turn on only on his word:
--   update bridge_settings set value = 'pilot', updated_at = now(), updated_by = '<who>'
--    where key = 'zuppler_status_mode';
--
-- Service role only: RLS on, no policies. Additive.

insert into bridge_settings (key, value, updated_by) values
  ('zuppler_status_mode', 'off', 'migration 079'),
  ('zuppler_status_pilot_restaurants',
   coalesce((select string_agg(id::text, ',' order by id::text)
               from restaurants
              where name ilike 'willie mae%'), ''),
   'migration 079')
on conflict (key) do nothing;

create table if not exists zuppler_status_writes (
  id                bigint generated always as identity primary key,
  order_id          uuid not null references orders(id) on delete cascade,
  action            text not null check (action in ('confirm', 'prepare', 'pickup', 'delivery')),
  -- would_send: asked while off (or pilot, another restaurant); nothing sent
  -- pending:    claimed, call in flight (taken over after 90 s if abandoned)
  -- sent:       Zuppler answered 2xx and not success:false; never sent again
  -- failed:     the last request didn't get through; the next request retries
  state             text not null default 'would_send' check (state in ('would_send', 'pending', 'sent', 'failed')),
  -- the mode at the last change
  mode              text not null check (mode in ('off', 'pilot', 'live')),
  -- the exact body sent / to send: { sender } or { sender, duration } (no customer data)
  request           jsonb not null,
  -- PUT tries so far, across requests (a not-offered or bad-link request counts 1)
  attempts          integer not null default 0,
  http_status       integer,
  last_error        text,
  last_error_kind   text check (last_error_kind in ('network', 'server', 'rate_limited', 'auth', 'refused', 'not_offered', 'shape')),
  response_message  text,
  actor             text,
  first_attempt_at  timestamptz,
  last_attempt_at   timestamptz,
  sent_at           timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (order_id, action)
);
create index if not exists zuppler_status_writes_updated_idx on zuppler_status_writes (updated_at desc);
alter table zuppler_status_writes enable row level security;

comment on table zuppler_status_writes is
  'ZX1 (079): one row per (order, Zuppler status action) the CRM asked for. would_send while zuppler_status_mode is off. Never cancel/miss. No customer PII. Service role only.';
