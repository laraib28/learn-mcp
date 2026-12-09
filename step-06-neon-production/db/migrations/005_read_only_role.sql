-- The role the Worker connects as: it can read the sales data and nothing else. Migrations and
-- seeding keep using the owner. A mistake or an attack in the Worker can then not change data.
--
-- The role is created without a password, so none is ever written in this repository. Give it
-- one by hand in Neon's SQL editor, on each branch the Worker will use:
--   alter role stockroom_app with login password '<a long random password>';
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_app') then
    create role stockroom_app nologin;
  end if;
end $$;

grant usage on schema public, staging to stockroom_app;
grant select on
  public.customers, public.categories, public.products, public.orders, public.order_items,
  staging.flat_sales
  to stockroom_app;
