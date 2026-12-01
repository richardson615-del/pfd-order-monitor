-- ============================================================================
-- Migration 072: Zuppler order poller (ZA2 + ZA3)
-- ============================================================================
--
-- Brief docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA2-ZA3.
--
--   bridge_settings        key/value settings that live in the DB, not in
--                          Vercel env, so a mode can be flipped without a
--                          redeploy. First key: zuppler_poll_mode =
--                          off | shadow | live, DEFAULT shadow.
--   zuppler_poller_state   ONE row: the run lease (only one poller at a time),
--                          the live window's high-water mark and when the last
--                          reconcile ran.
--   zuppler_poll_seen      one row per Zuppler order uuid the API has shown us:
--                          first / last sighting, last state + total + node,
--                          "would ingest at" (shadow) and what the poller did.
--                          Shadow's "earlier by" figure, edit detection (no
--                          updated_at in the search hit, ZA0) and ZA4's
--                          order_missed_by_api all read it.
--
-- Flip modes with:  update bridge_settings set value = 'live', updated_at = now(),
--                   updated_by = '<who>' where key = 'zuppler_poll_mode';
--
-- Service role only: RLS on, no policies. Additive.

create table if not exists bridge_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now(),
  updated_by text
);

comment on table bridge_settings is
  'ZA2: settings read from the DB at run time (no redeploy to change). zuppler_poll_mode = off | shadow | live.';

insert into bridge_settings (key, value, updated_by)
values ('zuppler_poll_mode', 'shadow', 'migration 072')
on conflict (key) do nothing;

alter table bridge_settings enable row level security;

create table if not exists zuppler_poller_state (
  id smallint primary key default 1 check (id = 1),
  lock_owner text,
  lock_until timestamptz,
  -- Start of the last successful live sweep; the next live window begins
  -- 10 minutes before it.
  live_high_water timestamptz,
  last_reconcile_at timestamptz,
  updated_at timestamptz not null default now()
);

insert into zuppler_poller_state (id) values (1) on conflict (id) do nothing;

alter table zuppler_poller_state enable row level security;

create table if not exists zuppler_poll_seen (
  order_uuid text primary key,
  zuppler_restaurant_id text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  first_state text,
  last_state text,
  last_total numeric,
  last_workflow_node text,
  order_at timestamptz,
  zuppler_created_at timestamptz,
  -- Shadow: when the poller would have ingested it. Set once.
  would_ingest_at timestamptz,
  -- Live: what the poller did last ('ingest:created', 'cancel:cancelled', ...).
  last_action text,
  last_action_at timestamptz,
  mode_first_seen text
);

comment on table zuppler_poll_seen is
  'ZA2: every Zuppler order uuid /v6/search has shown the poller. No customer data.';

create index if not exists zuppler_poll_seen_first_idx on zuppler_poll_seen (first_seen_at desc);
create index if not exists zuppler_poll_seen_order_at_idx on zuppler_poll_seen (order_at);

alter table zuppler_poll_seen enable row level security;
