-- ============================================================================
-- Migration 075: order revisions (ZS1)
-- ============================================================================
--
-- Brief docs/briefs/2026-12-01-zuppler-order-change-sync.md §ZS1 (Nick
-- 2026-12-01: "if we change something on a Zuppler order it changes on the
-- CRM ... ensure it's getting charged correctly").
--
-- Until now a Zuppler revision overwrote the order in place and the old
-- values went to console.log only. From here:
--
--   order_revisions      one row per REAL change (a no-op re-read writes
--                        nothing). id is the CRM's feed cursor
--                        (GET /api/crm/order-changes?since=<id>). before /
--                        after hold money fields, line_items and due_time
--                        only; diff names every changed field but never
--                        carries customer name, phone, email, address or the
--                        free-text notes. No customer PII in this table.
--   orders.revision      0 = never changed; the newest order_revisions.rev.
--   orders.last_change   { rev, at, source, detected_via, money_delta } of
--                        the newest revision, so the order list and detail
--                        carry it without a join.
--   orders.order_changed_at / order_change_summary / order_change_seen_at
--                        an item, modifier or due-time change while the
--                        kitchen still has the order: the tablet shows an
--                        "Order changed" bar and rings until somebody taps it
--                        (PATCH /api/orders/:id { change_seen: true }).
--                        Money-only changes never set these.
--   zuppler_hot_reads    when the poller's 2-minute hot re-read last loaded
--                        each Zuppler order (lib/zuppler-poll.ts). Its own
--                        table, not an orders column: the orders updated_at
--                        trigger would otherwise move every live order every
--                        100 s and every tablet would re-fetch it.
--
--   apply_order_revision(order, patch, revision)
--                        writes the order's changed columns AND its revision
--                        row in one transaction, numbering rev under the
--                        row lock. Service role only.
--
-- Additive. Nothing that selects specific order columns today reads these;
-- the tablet reads orders with select("*") and ignores keys it doesn't know.

create table if not exists order_revisions (
  id            bigint generated always as identity primary key,
  order_id      uuid not null references orders(id) on delete cascade,
  rev           integer not null,
  source        text not null check (source in ('zuppler', 'crm', 'phone')),
  detected_via  text not null check (detected_via in ('poll', 'reconcile', 'email', 'webhook', 'crm_edit', 'unknown')),
  before        jsonb not null default '{}'::jsonb,
  after         jsonb not null default '{}'::jsonb,
  diff          jsonb not null default '{}'::jsonb,
  -- cents per changed money field, after - before: {"tip": 200, "customer_total": 200}
  money_delta   jsonb not null default '{}'::jsonb,
  changed_by    text,
  reason        text,
  -- true when the kitchen was told (UPDATED slip + tablet bar/ring)
  kitchen       boolean not null default false,
  detected_at   timestamptz not null default now(),
  unique (order_id, rev)
);
create index if not exists order_revisions_order_idx on order_revisions (order_id, rev desc);
create index if not exists order_revisions_detected_idx on order_revisions (detected_at desc);
alter table order_revisions enable row level security;

comment on table order_revisions is
  'ZS1 (075): one row per real change to an order. id = the CRM feed cursor. No customer PII: before/after = money + line_items + due_time; diff names changed fields only for customer details and notes. Service role only.';

alter table orders
  add column if not exists revision integer not null default 0,
  add column if not exists last_change jsonb,
  add column if not exists order_changed_at timestamptz,
  add column if not exists order_change_summary text[],
  add column if not exists order_change_seen_at timestamptz;

comment on column orders.revision is 'ZS1 (075): newest order_revisions.rev for this order; 0 = never changed after it arrived.';
comment on column orders.last_change is 'ZS1 (075): { rev, at, source, detected_via, money_delta } of the newest revision; null = never changed.';
comment on column orders.order_changed_at is 'ZS1 (075): an item, modifier or due-time change reached the kitchen at this time (UPDATED slip + tablet bar). Money-only changes never set it.';
comment on column orders.order_change_summary is 'ZS1 (075): the short lines the UPDATED slip led with for the newest kitchen change.';
comment on column orders.order_change_seen_at is 'ZS1 (075): somebody at the restaurant tapped the "Order changed" bar. The bar shows (and the tablet rings) while this is null or older than order_changed_at.';

create table if not exists zuppler_hot_reads (
  order_uuid  text primary key,
  read_at     timestamptz not null default now()
);
alter table zuppler_hot_reads enable row level security;
comment on table zuppler_hot_reads is 'ZS1 (075): when the poller''s hot re-read last loaded each Zuppler order. Service role only.';

-- Hot re-read candidates: open Zuppler orders by due time.
create index if not exists orders_zuppler_hot_idx on orders (due_time)
  where source = 'zuppler' and cancelled_at is null;

-- The tablet clears the bar itself (session client under RLS), so this one
-- column joins 063's column-limited UPDATE grant, as 069 did for
-- customer_change_seen_at. scripts/test-orders-grants.ts pins it.
grant update (order_change_seen_at) on table orders to authenticated;

create or replace function apply_order_revision(p_order_id uuid, p_patch jsonb, p_revision jsonb)
returns integer
language plpgsql
set search_path = public
as $$
declare
  cur orders;
  nxt orders;
  v_rev integer;
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
begin
  select * into cur from orders where id = p_order_id for update;
  if not found then
    raise exception 'order % not found', p_order_id using errcode = 'P0002';
  end if;

  v_rev := coalesce(cur.revision, 0) + 1;

  -- The UPDATED slip reads raw_payload.last_update.summary; number it here,
  -- under the lock, so it always agrees with the revision row.
  if jsonb_typeof(v_patch -> 'raw_payload') = 'object' and (v_patch -> 'raw_payload') ? 'last_update' then
    v_patch := jsonb_set(v_patch, '{raw_payload,last_update,revision}', to_jsonb(v_rev));
  end if;

  -- Keys absent from the patch keep the current value.
  nxt := jsonb_populate_record(cur, v_patch);

  update orders set
    order_type           = nxt.order_type,
    due_time             = nxt.due_time,
    customer_name        = nxt.customer_name,
    customer_phone       = nxt.customer_phone,
    customer_email       = nxt.customer_email,
    customer_address     = nxt.customer_address,
    items                = nxt.items,
    line_items           = nxt.line_items,
    discounts            = nxt.discounts,
    items_total          = nxt.items_total,
    tax                  = nxt.tax,
    service_fee          = nxt.service_fee,
    delivery_fee         = nxt.delivery_fee,
    tip                  = nxt.tip,
    discount             = nxt.discount,
    surcharge            = nxt.surcharge,
    included_tax         = nxt.included_tax,
    hidden_fee           = nxt.hidden_fee,
    customer_total       = nxt.customer_total,
    payment_type         = nxt.payment_type,
    notes                = nxt.notes,
    money_variance       = nxt.money_variance,
    raw_payload          = nxt.raw_payload,
    order_changed_at     = nxt.order_changed_at,
    order_change_summary = nxt.order_change_summary,
    revision             = v_rev,
    last_change          = jsonb_build_object(
                             'rev', v_rev,
                             'at', now(),
                             'source', p_revision ->> 'source',
                             'detected_via', p_revision ->> 'detected_via',
                             'money_delta', coalesce(p_revision -> 'money_delta', '{}'::jsonb)
                           )
  where id = p_order_id;

  insert into order_revisions (order_id, rev, source, detected_via, before, after, diff, money_delta, changed_by, reason, kitchen)
  values (
    p_order_id,
    v_rev,
    p_revision ->> 'source',
    coalesce(p_revision ->> 'detected_via', 'unknown'),
    coalesce(p_revision -> 'before', '{}'::jsonb),
    coalesce(p_revision -> 'after', '{}'::jsonb),
    coalesce(p_revision -> 'diff', '{}'::jsonb),
    coalesce(p_revision -> 'money_delta', '{}'::jsonb),
    p_revision ->> 'changed_by',
    p_revision ->> 'reason',
    coalesce((p_revision ->> 'kitchen')::boolean, false)
  );

  return v_rev;
end;
$$;

revoke all on function apply_order_revision(uuid, jsonb, jsonb) from public, anon, authenticated;
