-- Where each company's data lives. The tenant router reads this from the SHARED database before
-- it runs a company's query. The same file runs on dedicated databases too, so every database
-- has the same design; the copy there is simply never read.
--
-- A company with no row is on the shared tier, so a new sign-up needs nothing here.
-- Rows are added by a person with the owner role (npm run db:tenant), never by the Worker.
create table public.tenants (
  org_id           text primary key check (org_id <> ''),
  tier             text not null check (tier in ('shared', 'enterprise')),
  -- The name of the Hyperdrive binding in wrangler.jsonc, never a connection string.
  database_binding text not null check (database_binding ~ '^HYPERDRIVE(_[A-Z0-9]+)*$'),
  -- Shared companies use the shared binding, and only they do.
  check ((tier = 'shared') = (database_binding = 'HYPERDRIVE'))
);

-- The same wall as every other table with an org_id: a company can only read its own row.
alter table public.tenants enable row level security;
alter table public.tenants force row level security;
create policy tenant_isolation on public.tenants for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The Worker may read it and nothing else: it can never move a company to another database.
grant select on public.tenants to stockroom_app;
revoke truncate on public.tenants from public, stockroom_app, current_user;
