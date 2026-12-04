-- ============================================================================
-- Migration 078: who acknowledged an order (EA1)
-- ============================================================================
--
-- Brief docs/briefs/2026-12-04-equipment-accuracy.md EA1 / U2. accepted_at
-- says WHEN the kitchen acknowledged an order; nothing said WHERE. The
-- Equipment page needs that fact to say "opened in the app" instead of
-- guessing from delivered orders.
--
--   orders.accepted_via  stamped with accepted_at, never rewritten:
--     tablet       the restaurant dashboard (cookie session), Accept or Ready
--     partner_app  the PFD Partner phone app (Bearer session), Accept or Ready
--     box          GOT IT on an order box (066)
--     printer      PRINT on an Eatabit (print/epson accept)
--     crm          reserved: no CRM action stamps accepted_at today
--   null = acknowledged before this migration, or not yet.
--
-- The tablet and the phone write it through the user's own session, so it is
-- granted like 069 / 075: one column, authenticated only. Additive.

alter table orders
  add column if not exists accepted_via text
    check (accepted_via in ('tablet', 'partner_app', 'box', 'printer', 'crm'));

grant update (accepted_via) on table orders to authenticated;

comment on column orders.accepted_via is
  'EA1 (078): where accepted_at was stamped - tablet | partner_app | box | printer | crm. Null = before 078 or not acknowledged.';
