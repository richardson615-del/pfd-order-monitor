-- ============================================================================
-- Migration 083: the Zuppler search cooldown (ZP3)
-- ============================================================================
--
-- Brief docs/briefs/2026-12-09-zp-poller-flapping.md §9.
--
-- Zuppler has answered the order search with HTTP 429 since Dec 9 2026, and
-- the poller asked again every minute. These columns let one cron run tell the
-- next one to wait (lib/zuppler-cooldown.ts):
--
--   search_blocked_until  no search before this time. Null = not blocked.
--   search_429_streak     runs in a row that ended in a 429. 0 after a good one.
--   search_recovered_at   the first good run after a block; one sweep per run
--                         for the hour after it.
--
-- To search again at once:
--   update zuppler_poller_state set search_blocked_until = null where id = 1;
--
-- Additive. The code reads these columns only if they exist, and without them
-- it behaves as it did before (one search a minute). RLS is already on (072).

alter table zuppler_poller_state add column if not exists search_blocked_until timestamptz;
alter table zuppler_poller_state add column if not exists search_429_streak integer not null default 0;
alter table zuppler_poller_state add column if not exists search_recovered_at timestamptz;
