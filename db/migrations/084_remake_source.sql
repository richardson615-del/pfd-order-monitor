-- 084: remake orders (CRM Ticket #5145, Nick 2026-12-27: "a remake reaches the
-- restaurant like a normal order marked REMAKE").
--
-- Until now a remake reached the kitchen only as a tablet message: it never
-- printed and never showed in the order list. The CRM now posts it through
-- POST /api/crm/orders with source 'remake', so paper, tablet and PC email are
-- decided by orderDestinations() as for any other order.
--
-- Every amount on it is 0 (lib/phone-order.ts refuses anything else), and it is
-- left out of payouts, sales, customer counts, scores and the POS
-- (lib/order-source.ts).
--
-- Number reserved with lane-core.ps1 (083 is held by an open PR).

alter table orders drop constraint if exists orders_source_check;
alter table orders add constraint orders_source_check
  check (source in ('email', 'zuppler', 'test', 'phone', 'ezcater', 'ubereats', 'doordash', 'remake'));
