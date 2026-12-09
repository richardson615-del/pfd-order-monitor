-- ============================================================================
-- Migration 080: ZDS capture (ZX6a) - every request a DataDreamers-type
-- Zuppler market sends to /api/zds, recorded redacted. Never an order.
-- ============================================================================
--
-- Brief docs/briefs/2026-12-09-zx6-zds-receiver.md §ZX6a. Zuppler appends
-- paths we don't know yet to the market's Base URL
-- (https://pfd-order-monitor.vercel.app/api/zds). This keeps each call so
-- ZX6b can be built from real captures.
--
--   bridge_settings        zds_capture_reply = ok (DEFAULT: 200 {success:true})
--                          | unavailable (422 {success:false, available:false},
--                          so a TEST market shows "delivery unavailable"
--                          instead of taking an order nobody delivers)
--   zds_inbound_requests   one row per request: method, path after /api/zds,
--                          query KEYS, header NAMES, content type, redacted
--                          body, where the Location Key was found, auth_ok.
--                          The Location Key, credential-named fields, phones
--                          and emails are stored as "[redacted]". 14 days.
--
-- Switch the reply:
--   update bridge_settings set value = 'unavailable', updated_at = now(), updated_by = '<who>'
--    where key = 'zds_capture_reply';
--
-- Service role only: RLS on, no policies. Additive.

insert into bridge_settings (key, value, updated_by) values
  ('zds_capture_reply', 'ok', 'migration 080')
on conflict (key) do nothing;

create table if not exists zds_inbound_requests (
  id               bigint generated always as identity primary key,
  received_at      timestamptz not null default now(),
  method           text not null,
  -- after /api/zds, always starting with "/" ("/" = the Base URL itself)
  path             text not null,
  query_keys       text[] not null default '{}',
  header_names     text[] not null default '{}',
  content_type     text,
  body_format      text not null check (body_format in ('json', 'form', 'text', 'empty')),
  -- json / form bodies, redacted
  body_json        jsonb,
  -- any other body, redacted, at most 64 KB
  body_text        text,
  size_bytes       integer not null default 0,
  truncated        boolean not null default false,
  key_location     text not null check (key_location in ('header', 'query', 'body', 'none')),
  auth_ok          boolean not null,
  reply_mode       text not null check (reply_mode in ('ok', 'unavailable')),
  response_status  integer not null
);
create index if not exists zds_inbound_requests_received_idx on zds_inbound_requests (received_at desc);
alter table zds_inbound_requests enable row level security;

comment on table zds_inbound_requests is
  'ZX6a (080): every request to /api/zds (DataDreamers-type Zuppler market), redacted: no Location Key, credentials, phones or emails. Never creates an order. 14-day retention. Service role only.';
