-- ============================================================================
-- Migration 082: PFD orders into the restaurant's own POS (W1/W2, Square first)
-- ============================================================================
--
-- Brief prs-crm docs/briefs/2026-09-25-pos-square-clover.md (W1, W2).
--
-- pos_connections: one POS per bridge restaurant. Tokens are encrypted at rest
-- (lib/pos/token-crypto.ts, AES-256-GCM under POS_TOKEN_KEY) and never leave
-- the bridge: no route returns them.
--
-- pos_pushes: one row per (order, connection). The order id is the idempotency
-- key, so a retry can never make a second POS order. The worker
-- (/api/pos/push-worker) claims rows by flipping state pending -> sending.
--
-- Additive: printer and tablet delivery are unchanged. orderDestinations() is
-- not touched; the POS is not an "accept" destination.

create table if not exists pos_connections (
  id                   uuid primary key default gen_random_uuid(),
  restaurant_id        uuid not null references restaurants(id) on delete cascade,
  kind                 text not null check (kind in ('square', 'clover', 'mock')),
  -- square: merchant id from the token exchange; location chosen after connect
  merchant_id          text,
  location_id          text,
  location_name        text,
  access_token_enc     text,
  refresh_token_enc    text,
  expires_at           timestamptz,
  -- connected | needs_location | reauth_required | disabled
  status               text not null default 'needs_location'
                         check (status in ('connected', 'needs_location', 'reauth_required', 'disabled')),
  -- true = Zuppler orders are left to Zuppler's own POS injection (brief W0)
  skip_zuppler_orders  boolean not null default true,
  environment          text not null default 'production' check (environment in ('production', 'sandbox')),
  connected_by         text,
  connected_at         timestamptz,
  last_push_at         timestamptz,
  last_error           text,
  updated_at           timestamptz not null default now(),
  unique (restaurant_id)
);
alter table pos_connections enable row level security;
comment on table pos_connections is
  'W1 (082): the restaurant''s POS connection (Square first). Tokens encrypted; service role only; never returned by a route.';

create table if not exists pos_pushes (
  id              uuid primary key default gen_random_uuid(),
  order_id        uuid not null references orders(id) on delete cascade,
  connection_id   uuid not null references pos_connections(id) on delete cascade,
  -- pending | sending | sent | failed
  state           text not null default 'pending' check (state in ('pending', 'sending', 'sent', 'failed')),
  attempts        int not null default 0,
  next_try_at     timestamptz not null default now(),
  pos_order_id    text,
  pos_payment_id  text,
  -- Square's 1% on orders paid outside Square: computed for the books, never charged by us
  fee_cents       int,
  total_cents     int,
  warnings        text[],
  error           text,
  created_at      timestamptz not null default now(),
  sent_at         timestamptz,
  updated_at      timestamptz not null default now(),
  unique (order_id, connection_id)
);
create index if not exists pos_pushes_due on pos_pushes (next_try_at) where state = 'pending';
alter table pos_pushes enable row level security;
comment on table pos_pushes is
  'W1 (082): one POS push per order and connection; the order id is the idempotency key. Service role only.';
