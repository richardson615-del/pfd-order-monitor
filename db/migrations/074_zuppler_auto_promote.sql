-- ============================================================================
-- Migration 074: Zuppler auto-promote (ZA9)
-- ============================================================================
--
-- Brief docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA9. Nobody who works
-- the queue can reach the production DB, so the bridge promotes itself:
--   zuppler_poll_mode  shadow -> live   after zuppler_shadow_hours of clean shadow
--   zuppler_push_mode  sync   -> async  once the push worker is healthy 30 min,
--                                       and back to sync if the push queue sticks.
--
--   bridge_settings      zuppler_auto_promote = on | off  (off disables all of ZA9)
--                        zuppler_shadow_hours = 2          (Nick's 2-hour test)
--   zuppler_auto_events  the trail: every automatic change and every
--                        "not clean" verdict (ZA4 issues read it).
--   zuppler_worker_runs  one row per push-worker call (cron_runs keeps only the
--                        last), so "healthy for 30 min" can be counted.
--
-- Turn ZA9 off:  update bridge_settings set value = 'off', updated_at = now(),
--                updated_by = '<who>' where key = 'zuppler_auto_promote';
--
-- Service role only: RLS on, no policies. Additive.

insert into bridge_settings (key, value, updated_by) values
  ('zuppler_auto_promote', 'on', 'migration 074'),
  ('zuppler_shadow_hours', '2', 'migration 074')
on conflict (key) do nothing;

create table if not exists zuppler_auto_events (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  -- poll_live | poll_not_clean | push_async | push_rollback
  kind    text not null,
  detail  text,
  data    jsonb
);
create index if not exists zuppler_auto_events_kind_at_idx on zuppler_auto_events (kind, at desc);
alter table zuppler_auto_events enable row level security;

create table if not exists zuppler_worker_runs (
  id      bigint generated always as identity primary key,
  ran_at  timestamptz not null default now(),
  ok      boolean not null
);
create index if not exists zuppler_worker_runs_ran_at_idx on zuppler_worker_runs (ran_at desc);
alter table zuppler_worker_runs enable row level security;
