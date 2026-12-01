-- ============================================================================
-- Migration 073: Zuppler push, first-class (ZA8)
-- ============================================================================
--
-- Brief docs/briefs/2026-12-01-zuppler-api-order-feed.md §ZA8.
--
--   zuppler_push_queue     one row per signed Zuppler webhook delivery that the
--                          receiver accepted in ASYNC mode: verify -> persist
--                          here -> answer 200 at once (no Zuppler call in the
--                          request) -> /api/zuppler/push-worker ingests it.
--   claim_zuppler_push()   hands a batch of due rows to one worker
--                          (FOR UPDATE SKIP LOCKED + lease), so two workers
--                          never process the same delivery.
--   bridge_settings        zuppler_push_mode = sync | async, DEFAULT sync
--                          (today's behaviour: ingest inside the request).
--
-- Flip with:  update bridge_settings set value = 'async', updated_at = now(),
--             updated_by = '<who>' where key = 'zuppler_push_mode';
-- Back with:  ... set value = 'sync' ...  (the worker still drains anything queued)
--
-- Service role only: RLS on, no policies. Additive.

create table if not exists zuppler_push_queue (
  id            bigint generated always as identity primary key,
  received_at   timestamptz not null default now(),
  order_uuid    text not null,
  raw_body      text,
  user_agent    text,
  -- pending -> done | failed (after max attempts)
  status        text not null default 'pending'
                check (status in ('pending', 'done', 'failed')),
  attempts      integer not null default 0,
  not_before    timestamptz not null default now(),
  claimed_by    text,
  claimed_until timestamptz,
  processed_at  timestamptz,
  result        text,
  error         text
);

create index if not exists zuppler_push_queue_due_idx
  on zuppler_push_queue (not_before) where status = 'pending';
create index if not exists zuppler_push_queue_uuid_idx
  on zuppler_push_queue (order_uuid);

alter table zuppler_push_queue enable row level security;

create or replace function claim_zuppler_push(p_owner text, p_limit integer, p_lease_seconds integer)
returns setof zuppler_push_queue
language sql
as $$
  update zuppler_push_queue q
     set claimed_by = p_owner,
         claimed_until = now() + make_interval(secs => p_lease_seconds),
         attempts = q.attempts + 1
   where q.id in (
     select id from zuppler_push_queue
      where status = 'pending'
        and not_before <= now()
        and (claimed_until is null or claimed_until < now())
      order by received_at
      limit p_limit
      for update skip locked
   )
  returning q.*;
$$;

revoke all on function claim_zuppler_push(text, integer, integer) from public, anon, authenticated;

insert into bridge_settings (key, value, updated_by)
values ('zuppler_push_mode', 'sync', 'migration 073')
on conflict (key) do nothing;
