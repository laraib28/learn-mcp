-- Each company's playbook: the facts the company-playbook skill shows the model (sales targets,
-- product terms and sign-off steps). One row per company, in that company's database. A company
-- that has never set one has no row, and its skill says so: there is no shared default.
--
-- The three columns hold plain data the admin typed, as JSON lists. They are never run, parsed as
-- instructions or put into a query. The skill shows them as quoted data (src/playbook.ts).
-- The size limits are repeated here, so a tool that forgets to check them still cannot store a book.
create table public.company_playbook (
  org_id         text primary key check (org_id <> ''),
  sales_targets  jsonb not null default '[]' check (jsonb_typeof(sales_targets) = 'array' and jsonb_array_length(sales_targets) <= 12),
  product_terms  jsonb not null default '[]' check (jsonb_typeof(product_terms) = 'array' and jsonb_array_length(product_terms) <= 20),
  sign_off_steps jsonb not null default '[]' check (jsonb_typeof(sign_off_steps) = 'array' and jsonb_array_length(sign_off_steps) <= 8),
  updated_at     timestamptz not null default now()
);

-- The same wall as every other table with an org_id.
alter table public.company_playbook enable row level security;
alter table public.company_playbook force row level security;
create policy tenant_isolation on public.company_playbook for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The Worker may read, add and change a playbook, but never delete one. Whether the caller is an
-- admin is checked by the tool; row-level security keeps it to the caller's own company.
grant select, insert, update on public.company_playbook to stockroom_app;
revoke truncate on public.company_playbook from public, stockroom_app, current_user;
