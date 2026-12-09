# Business database migrations (Neon)

Numbered SQL files such as `001_create_staging.sql`, applied once and in order by `npm run db:migrate`.
Never edit a file that has run: add the next number. The `migrations/` folder beside `db/` is different: it is for the D1 sign-in database.
