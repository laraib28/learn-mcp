-- Row-level security: the database itself keeps each company's rows apart, so one forgotten
-- "where org_id = ..." in a tool cannot show a company another's data (book lessons 19.8, 19.9).
--
-- Every table with an org_id column gets the same two things:
--   * ENABLE ROW LEVEL SECURITY, and FORCE it, so the policy applies to the table's owner too.
--   * One policy for ALL roles and ALL commands (not only the connector role):
--       USING      which rows a query may see, change or delete
--       WITH CHECK which rows a query may write
--     Both say org_id = current_setting('app.tenant_id', true). When no company is set the
--     setting is null (or an empty string after a transaction ends), and org_id can be neither,
--     so a query with no company sees nothing and writes nothing: it fails closed.
--
-- The company is set by the server with set_config('app.tenant_id', $1, true) inside each
-- transaction (src/db.ts, forTenant), never for the whole connection: Hyperdrive and Neon share
-- real connections between requests, and a session-level setting would leak to the next caller.
--
-- A table found by the loop is covered, so a table added by an earlier file cannot be forgotten.
-- Tables added later need their own ENABLE, FORCE and policy in the same migration that creates
-- them; test/db/matrix.test.ts fails if one is missing.
do $$
declare
  t record;
begin
  for t in
    select tb.table_schema as schema_name, tb.table_name
      from information_schema.tables tb
      join information_schema.columns c
        on c.table_schema = tb.table_schema and c.table_name = tb.table_name and c.column_name = 'org_id'
     where tb.table_type = 'BASE TABLE' and tb.table_schema in ('public', 'staging')
  loop
    execute format('alter table %I.%I enable row level security', t.schema_name, t.table_name);
    execute format('alter table %I.%I force row level security', t.schema_name, t.table_name);
    execute format('drop policy if exists tenant_isolation on %I.%I', t.schema_name, t.table_name);
    execute format(
      'create policy tenant_isolation on %I.%I for all to public
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))',
      t.schema_name, t.table_name);
  end loop;
end $$;

-- Gaps row-level security does not cover (book lesson 19.10).
--
-- TRUNCATE ignores row-level security and would empty every company's rows at once. Neither the
-- connector role nor the owner (the role running this file) keeps the right; PUBLIC never had it.
revoke truncate on all tables in schema public, staging from public, stockroom_app, current_user;
