-- ============================================================================
-- Migration 081: one re-read per "Order Updated" email (ZE1)
-- ============================================================================
--
-- Brief docs/briefs/2026-12-15-ze-zuppler-edits-missing-from-payouts.md §ZE1
-- (Restaurant report: J & L Liquors #b295085a, Nov 27).
--
-- The Gmail poll runs every minute and looks back an hour, so it meets the
-- same "Order Updated" email about sixty times. ZA5 dropped the email when the
-- poller had loaded the order at any point after it, even if that load stored
-- no change. From here every such email causes one successful re-read, unless
-- a revision was already stored after it arrived; this table is how the poll
-- knows an email has had its re-read. No customer data.

create table if not exists zuppler_update_emails (
  gmail_message_id  text primary key,
  order_uuid        text not null,
  email_at          timestamptz,
  read_at           timestamptz not null default now(),
  -- what the re-read found: updated | duplicate | created | cancelled
  result            text not null
);
alter table zuppler_update_emails enable row level security;
comment on table zuppler_update_emails is
  'ZE1 (081): "Order Updated" emails that have had their re-read from Zuppler. Service role only.';
