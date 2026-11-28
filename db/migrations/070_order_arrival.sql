-- ============================================================================
-- Migration 070: when an order email reached us, and what it says was placed
-- ============================================================================
--
-- AR2 (prs-crm QUEUE row 502, brief prs-crm docs/briefs/2026-11-28-order-
-- arrival-record.md; Ticket #2901): order #7be85faf was placed at 17:41 and
-- reached the bridge at 18:05. For a webhook order the bridge can already say
-- that (received_at = Zuppler's createdAt, created_at = when we wrote it). For
-- an order the Gmail poll created it could not: received_at there is the
-- poll's own now(), and the message's arrival time was never kept, so
-- "Zuppler's email was late" and "our 2-minute poll was late" looked the same.
--
--   email_received_at  the Gmail message's internalDate - when the order email
--                      reached PFD's inbox. Written by the Gmail poll for the
--                      orders it creates (source email, and Zuppler orders it
--                      recovers from Zuppler's order email). Null otherwise.
--   placed_at_source   the time the order was placed, read from the email
--                      itself, when the email carries one. Null until a parser
--                      reads it (no email here has been confirmed to carry it).
--
-- received_at is NOT touched: ticket times and the kitchen scoreboard keep
-- their meaning. Additive and nullable, no default; nothing that selects
-- specific order columns today reads these.
--
-- The detail route's arrival lookup reads webhook_receipts by order_uuid or
-- order_id for ONE order; neither column was indexed (only received_at and
-- status, migration 008).

alter table orders
  add column if not exists email_received_at timestamptz,
  add column if not exists placed_at_source timestamptz;

comment on column orders.email_received_at is
  'AR2: when the order email reached PFD''s inbox (Gmail internalDate), for an order the Gmail poll created. Null otherwise. Never a replacement for received_at.';
comment on column orders.placed_at_source is
  'AR2: when the order was placed, as the email itself says, when it says. Null when unknown.';

create index if not exists webhook_receipts_order_uuid_idx on webhook_receipts (order_uuid);
create index if not exists webhook_receipts_order_id_idx on webhook_receipts (order_id);
