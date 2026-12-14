-- The connector role: the one the Worker signs in as, through Hyperdrive. The owner role runs
-- migrations; this role can read the business tables and add orders, and nothing else.
--
-- It is made in SQL (005), never in the Neon console or API. A role made there joins
-- neon_superuser, which has BYPASSRLS and would skip every row-level security policy.
-- 005 creates it without a password; set one by hand on each branch:
--   alter role stockroom_app with login password '<a long random password>';

-- Check it, do not trust it. Neon does not let the owner change a role's superuser, replication or
-- BYPASSRLS attributes (ALTER ROLE fails with "permission denied"), so this file cannot fix a role
-- made some other way. It refuses to go on instead: drop the role and let 005 create it again.
do $$
begin
  if exists (
    select 1 from pg_roles
     where rolname = 'stockroom_app'
       and (rolsuper or rolbypassrls or rolcreatedb or rolcreaterole or rolreplication)
  ) then
    raise exception 'stockroom_app has a powerful attribute (superuser, BYPASSRLS, CREATEDB, CREATEROLE or REPLICATION). It was probably made in the Neon console. Drop it and re-run 005 so it is created in SQL.';
  end if;
end $$;

-- It may not create objects.
revoke create on schema public from stockroom_app;

-- Write access is exactly what create_order needs: add an order and its lines. There is no
-- update, delete or truncate, so a bug in a tool cannot rewrite or empty a table. (Identity
-- columns need no separate sequence grant.)
grant insert on public.orders, public.order_items to stockroom_app;
revoke truncate, references, trigger on all tables in schema public, staging from stockroom_app;
