-- ============================================================================
-- Migration 071: Zuppler API client (ZA1)
-- ============================================================================
--
-- Brief docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA1, probe report
-- docs/reports/2026-12-zuppler-api-probe.md (path A: a Zuppler user's
-- oauth_token as Authorization: Bearer on orders-api5 /v6/search).
--
--   zuppler_api_tokens  ONE row (id = 1). The bridge user's access + refresh
--                       token, AES-256-GCM encrypted by lib/zuppler-api/crypto.ts
--                       before they reach this table - the database never holds
--                       a usable token. Plus the single-flight lease
--                       (lock_until / lock_owner) so parallel crons never sign
--                       in twice, and the failure streak ZA4 alarms on.
--   zuppler_poll_runs   one row per search sweep (ZA2): window, counts, mode,
--                       outcome. The poller's own record and its health input.
--   orders.first_seen_via  which path created the row: api | webhook | email |
--                       sweep | backfill. Set once on insert, never updated, so
--                       "who won the race" survives every later revision.
--
-- Service role only: RLS on, no policies. Additive; nothing existing changes.

create table if not exists zuppler_api_tokens (
  id smallint primary key default 1 check (id = 1),
  access_token_enc text,
  refresh_token_enc text,
  -- When Zuppler says the access / refresh token expires (24 h / 30 days at ZA0).
  expires_at timestamptz,
  refresh_expires_at timestamptz,
  -- When the access token now stored was obtained; refresh is due at 80% of
  -- (expires_at - refreshed_at).
  refreshed_at timestamptz,
  -- How the current token was obtained: 'password' or 'refresh'.
  obtained_by text check (obtained_by in ('password', 'refresh')),
  last_error text,
  last_error_at timestamptz,
  consecutive_failures integer not null default 0,
  lock_until timestamptz,
  lock_owner text,
  updated_at timestamptz not null default now()
);

comment on table zuppler_api_tokens is
  'ZA1: the bridge Zuppler user''s tokens, encrypted at rest (lib/zuppler-api/crypto.ts). One row. Never select into a response or a log.';

insert into zuppler_api_tokens (id) values (1) on conflict (id) do nothing;

alter table zuppler_api_tokens enable row level security;

create table if not exists zuppler_poll_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  kind text not null check (kind in ('live', 'reconcile')),
  mode text not null check (mode in ('off', 'shadow', 'live')),
  window_from timestamptz,
  window_to timestamptz,
  restaurants integer not null default 0,
  hits integer not null default 0,
  ingested integer not null default 0,
  cancelled integer not null default 0,
  updated integer not null default 0,
  skipped integer not null default 0,
  errors integer not null default 0,
  ok boolean,
  -- Short, redacted reason when ok = false ('auth', 'shape', 'http 503', ...).
  error text,
  duration_ms integer
);

comment on table zuppler_poll_runs is
  'ZA1/ZA2: one row per Zuppler /v6/search sweep. ok=false rows ingested nothing (fail-closed).';

create index if not exists zuppler_poll_runs_started_idx on zuppler_poll_runs (started_at desc);
create index if not exists zuppler_poll_runs_ok_idx on zuppler_poll_runs (kind, ok, finished_at desc);

alter table zuppler_poll_runs enable row level security;

alter table orders
  add column if not exists first_seen_via text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_first_seen_via_check') then
    alter table orders add constraint orders_first_seen_via_check
      check (first_seen_via is null or first_seen_via in ('api', 'webhook', 'email', 'sweep', 'backfill'));
  end if;
end $$;

comment on column orders.first_seen_via is
  'ZA1: the path that created this row (api | webhook | email | sweep | backfill). Set once on insert, never overwritten. Null for rows older than 071 and non-Zuppler sources.';
