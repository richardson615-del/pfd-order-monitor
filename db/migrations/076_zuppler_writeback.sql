-- ============================================================================
-- Migration 076: Zuppler write-back (ZS4 bridge half), OFF by default
-- ============================================================================
--
-- Brief docs/briefs/2026-12-01-zuppler-order-change-sync.md §ZS4. The CRM's
-- Edit order can ask the bridge to change a Zuppler order's tip, or charge /
-- refund an amount on it, through the call customer-service.zuppler.com makes
-- (POST orders-api /v4/orders/{uuid}/adjustments.json, report
-- docs/reports/2026-12-zuppler-zs0-probe-result.md "Run 2").
--
--   bridge_settings    zuppler_writeback_mode = off | pilot | live (DEFAULT off:
--                      nothing is ever sent to Zuppler)
--                      zuppler_writeback_pilot_restaurant = '' (bridge
--                      restaurants.id or CRM account id; pilot writes only there)
--   zuppler_writebacks one row per CRM edit: the idempotency key
--                      (order_id, edit_id), what was asked, what Zuppler
--                      answered and what the re-read showed it applied.
--
-- These writes charge or refund a real card. The first one is Nick's pilot on
-- a Willie Mae's test order (brief §4 STOP). Turn on only on his word:
--   update bridge_settings set value = 'pilot', updated_at = now(), updated_by = '<who>'
--    where key = 'zuppler_writeback_mode';
--
-- Service role only: RLS on, no policies. Additive.

insert into bridge_settings (key, value, updated_by) values
  ('zuppler_writeback_mode', 'off', 'migration 076'),
  ('zuppler_writeback_pilot_restaurant', '', 'migration 076')
on conflict (key) do nothing;

create table if not exists zuppler_writebacks (
  id              bigint generated always as identity primary key,
  order_id        uuid not null references orders(id) on delete cascade,
  -- the CRM's id for this edit; a repeat with the same id never calls Zuppler again
  edit_id         text not null,
  kind            text not null check (kind in ('tip', 'adjust')),
  -- the exact body sent (cents; no customer data)
  request         jsonb not null,
  mode            text not null check (mode in ('pilot', 'live')),
  -- pending: claimed, call not finished (never retried automatically - money)
  -- applied: Zuppler answered 2xx; failed: it answered non-2xx or the call broke
  status          text not null default 'pending' check (status in ('pending', 'applied', 'failed')),
  http_status     integer,
  error           text,
  -- after a 2xx: the re-read's newest adjustment (state, signed cents) and the order total
  applied         jsonb,
  revision        integer,
  actor           text,
  reason          text,
  created_at      timestamptz not null default now(),
  finished_at     timestamptz,
  unique (order_id, edit_id)
);
create index if not exists zuppler_writebacks_created_idx on zuppler_writebacks (created_at desc);
alter table zuppler_writebacks enable row level security;

comment on table zuppler_writebacks is
  'ZS4 (076): one row per CRM edit sent (or refused mid-way) to Zuppler. Idempotency key (order_id, edit_id). pending rows are never retried automatically. No customer PII. Service role only.';
