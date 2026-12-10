-- Each company's own settings: one row per company, in that company's database. A company that
-- has never set them has no row, and a value never set is null: there is no shared default.
create table public.company_settings (
  org_id                  text primary key check (org_id <> ''),
  currency                text check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer check (fiscal_year_start_month between 1 and 12),
  sales_threshold         numeric(14, 2) check (sales_threshold >= 0),
  updated_at              timestamptz not null default now()
);

-- The same wall as every other table with an org_id.
alter table public.company_settings enable row level security;
alter table public.company_settings force row level security;
create policy tenant_isolation on public.company_settings for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The Worker may read, add and change settings, but never delete them. Whether the caller is an
-- admin is checked by the tool; row-level security keeps it to the caller's own company.
grant select, insert, update on public.company_settings to stockroom_app;
revoke truncate on public.company_settings from public, stockroom_app, current_user;
