# Business database migrations (Neon)

Numbered SQL files such as `001_create_staging.sql`, applied once and in order by `npm run db:migrate`.
Never edit a file that has run: add the next number. The `migrations/` folder beside `db/` is different: it is for the D1 sign-in database.

## Row-level security and your SQL

From migration 007 every table with an `org_id` column has forced row-level security. A statement that reads or writes business rows (a seed, a data fix, a backfill) must first say which company it acts for, in the same transaction:

```sql
begin;
select set_config('app.tenant_id', '<company id>', true);
-- ... your statements ...
commit;
```

A new table needs its own `enable`, `force` and `tenant_isolation` policy in the migration that creates it.
