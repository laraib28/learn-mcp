-- Search by meaning (book lessons 19.13 to 19.16): pgvector, the policy passages, and product
-- descriptions, all in the same database, under the same row-level security as every other table.
--
-- This file runs on every tenant database (npm run db:migrate:all), shared and dedicated. The
-- extension is per database, so each one gets its own copy of it here.
create extension if not exists vector;

-- One row per policy document of a company. Every key starts with org_id, like every other table.
create table public.policy_documents (
  org_id      text        not null check (org_id <> ''),
  document_id text        not null check (document_id ~ '^[a-z0-9][a-z0-9_-]*$'),
  title       text        not null check (btrim(title) <> ''),
  updated_at  timestamptz not null default now(),
  primary key (org_id, document_id)
);

-- One row per rule: the unit a search returns and an answer cites (document and line).
-- embedding is vector(1024) because bge-m3 returns 1,024 numbers; an insert with any other length
-- fails. embedding_model names the model that made it, so a search never compares vectors from two
-- different models.
create table public.policy_passages (
  org_id          text         not null check (org_id <> ''),
  document_id     text         not null,
  line            integer      not null check (line >= 1),
  content         text         not null check (btrim(content) <> ''),
  embedding       vector(1024) not null,
  embedding_model text         not null check (btrim(embedding_model) <> ''),
  primary key (org_id, document_id, line),
  -- The foreign key includes org_id, so a passage can only belong to its own company's document.
  foreign key (org_id, document_id) references public.policy_documents (org_id, document_id) on delete cascade
);

-- Product descriptions, one plain sentence each, and their embeddings (filled by npm run embed).
-- A product with no description (null) is simply not found by meaning.
alter table public.products add column description text check (description is null or btrim(description) <> '');
alter table public.products add column description_embedding vector(1024);

-- The same wall as every other table with an org_id (see 007): forced, so it applies to the owner
-- too, and with both USING (which rows a query may see, change or delete) and WITH CHECK (which
-- rows it may write). With no company set the setting is null, so nothing is seen or written.
alter table public.policy_documents enable row level security;
alter table public.policy_documents force row level security;
create policy tenant_isolation on public.policy_documents for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.policy_passages enable row level security;
alter table public.policy_passages force row level security;
create policy tenant_isolation on public.policy_passages for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The Worker reads policies and replaces a document's passages (add_policy_document, admins only,
-- checked by the tool). It can never delete a document or truncate a table.
grant select, insert, update on public.policy_documents to stockroom_app;
grant select, insert, delete on public.policy_passages to stockroom_app;
revoke truncate, references, trigger on public.policy_documents, public.policy_passages from public, stockroom_app, current_user;

-- One plain sentence for each sample product, matched by name in every company that has it.
-- products has forced row-level security, and this file sets no company, so it must run as a role
-- that is exempt from policies (Neon's owner role is; see 007). Otherwise the UPDATE would match
-- no rows and say nothing, so check first.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = current_user and (rolsuper or rolbypassrls)) then
    raise exception 'Run this migration as the owner role (it must bypass row-level security to describe every company''s products).';
  end if;
end $$;

update public.products p
   set description = d.description
  from (values
    ('Mineral Water 1.5L (6 pack)', 'Six 1.5 litre bottles of still drinking water, sold as one pack.'),
    ('Wheat Flour 10kg', 'A 10 kilogram bag of wheat flour for making rotis, bread and baking.'),
    ('Floor Cleaner 1L', 'A one litre bottle of liquid cleaner for mopping and disinfecting floors.'),
    ('Bath Soap (pack of 6)', 'Six bars of perfumed bath soap for washing hands and body.'),
    ('Shampoo 360ml', 'A 360 millilitre bottle of shampoo for washing hair.'),
    ('Red Lentils 1kg', 'One kilogram of dried red lentils for cooking dal and soups.'),
    ('Mango Juice 1L', 'A one litre carton of sweet mango fruit juice, served chilled.'),
    ('Sugar 5kg', 'A 5 kilogram bag of white granulated sugar for tea, drinks and sweets.'),
    ('Basmati Rice 5kg', 'A 5 kilogram bag of long grain basmati rice for biryani and pulao.'),
    ('Cooking Oil 3L', 'A three litre bottle of vegetable oil for frying and cooking.'),
    ('Toothpaste 150g', 'A 150 gram tube of fluoride toothpaste for cleaning teeth.'),
    ('Laundry Powder 2kg', 'A 2 kilogram bag of washing powder for cleaning clothes by hand or machine.'),
    ('Black Tea 950g', 'A 950 gram pack of loose black tea leaves for brewing tea.'),
    ('Dishwash Bar (pack of 12)', 'Twelve bars of dishwashing soap for scrubbing plates, pots and pans.')
  ) as d(name, description)
 where p.name = d.name;
