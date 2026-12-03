-- 077: DoorDash Marketplace orders (2026-12-03).
--
-- The CRM is PFD's own DoorDash Marketplace integration, the same shape as
-- Uber Eats (053): DoorDash sends the CRM each new order, and the CRM relays
-- it here through POST /api/crm/orders with source 'doordash', so printing,
-- the tablet and the AEM email are decided by orderDestinations() as for any
-- other order.
--
--   - orders.source admits 'doordash'. Idempotent on (source, external_id),
--     where external_id is DoorDash's order id.
--   - The ticket says "PAID - DOORDASH": the customer paid DoorDash, and the
--     kitchen never collects (lib/phone-order.ts tenderLine).
--   - The CRM cancels the order here when DoorDash cancels it
--     (lib/crm-orders.ts cancelRefusal).
--
-- Number: taken as the next free one (076 was the highest on main). The
-- lane-core numbering rule was lifted by Matt for this build on 2026-12-03.

alter table orders drop constraint if exists orders_source_check;
alter table orders add constraint orders_source_check
  check (source in ('email', 'zuppler', 'test', 'phone', 'ezcater', 'ubereats', 'doordash'));
