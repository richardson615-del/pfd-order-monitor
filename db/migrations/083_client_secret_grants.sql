-- ============================================================================
-- Migration 083: stored passwords, device keys and mailbox tokens are not
-- readable with a restaurant's session
-- ============================================================================
--
-- CORRECTS MIGRATION 027, which had no effect. It revoked SELECT on two COLUMNS
-- of restaurant_users while anon and authenticated still held SELECT on the
-- whole TABLE (Supabase's default grant). In Postgres a table grant covers
-- every column, and revoking a column that was never granted by itself changes
-- nothing. The pattern that works is 063's: take the table privilege away,
-- then grant back named columns.
--
-- The same default grant, with a select policy that admits the restaurant's own
-- rows, applied to three more tables:
--   restaurant_users   the stored tablet password
--   print_devices      device_key, the printer's credential
--   print_jobs         document, which can be a printed login ticket
--   monitored_inboxes  the Gmail tokens and IMAP password
--
-- What is read with a signed-in session (not the service role), checked
-- 2026-12-21 over app/, lib/, components/ and middleware.ts:
--   restaurant_users   restaurant_id (selected) and auth_user_id (filtered on),
--                      lib/authz.ts getCurrentUserRestaurantIds()
--   the other three    nothing; every read is supabaseAdmin()
--
-- Those same two columns are what 002's policies on print_devices and
-- print_jobs look up in restaurant_users.
--
-- Not affected:
--   - service_role (supabaseAdmin) and the table owner: not named here.
--   - is_admin() and belongs_to_restaurant(): SECURITY DEFINER, so the policies
--     on orders, restaurants, messages, menus and statements still work.
--   - Realtime: supabase_realtime publishes only orders (db/schema.sql), whose
--     policy goes through those two functions.
--   - Views: this schema has none.
--
-- A new column on these tables is NOT readable by a client until a migration
-- grants it, which is the point. If a column was missed here, that read fails
-- with "permission denied for table ..." (42501): add
--   grant select (<column>) on table <table> to authenticated;
-- rather than rolling back.
--
-- ROLLBACK (makes the secrets readable again; last resort):
--   grant select on table restaurant_users, print_devices, print_jobs,
--     monitored_inboxes to anon, authenticated;
--
-- Safe to run twice: revoking a table privilege also clears its column grants,
-- and the one grant is then given again.

revoke select on table restaurant_users, print_devices, print_jobs, monitored_inboxes
  from public, anon, authenticated;

grant select (restaurant_id, auth_user_id) on table restaurant_users to authenticated;

-- 027 looked right and did nothing, so this one checks the result. A failure
-- rolls the migration back and stops the deploy.
do $$
declare
  r text;
  c record;
begin
  foreach r in array array['anon', 'authenticated'] loop
    for c in
      select k.relname, a.attname
        from pg_attribute a
        join pg_class k on k.oid = a.attrelid
       where k.oid in ('restaurant_users'::regclass, 'print_devices'::regclass, 'print_jobs'::regclass, 'monitored_inboxes'::regclass)
         and a.attnum > 0 and not a.attisdropped
         and has_column_privilege(r, k.oid, a.attnum, 'SELECT')
    loop
      if not (r = 'authenticated' and c.relname = 'restaurant_users' and c.attname in ('restaurant_id', 'auth_user_id')) then
        raise exception '083: % can still read %.%', r, c.relname, c.attname;
      end if;
    end loop;
  end loop;
  if not (has_column_privilege('authenticated', 'restaurant_users', 'restaurant_id', 'SELECT')
      and has_column_privilege('authenticated', 'restaurant_users', 'auth_user_id', 'SELECT')) then
    raise exception '083: authenticated cannot read restaurant_users.restaurant_id / auth_user_id; every tablet would lose its restaurant';
  end if;
end $$;

comment on column restaurant_users.password_current is
  'The tablet password in plain text, so the CRM can show it again rather than forcing a reset. Service role only: anon and authenticated hold no SELECT on this table except restaurant_id and auth_user_id (migration 083; 027''s column revoke had no effect). RLS alone does NOT protect it, because restaurant_users has a select policy that admits restaurant members. Never used for PFD staff or admin accounts.';
comment on table print_devices is
  'Service role only since migration 083: device_key is a credential. A client-read column needs a grant in a new migration.';
comment on table print_jobs is
  'Service role only since migration 083: document can hold a printed login. A client-read column needs a grant in a new migration.';
comment on table monitored_inboxes is
  'Service role only since migration 083: it holds mailbox tokens. A client-read column needs a grant in a new migration.';
