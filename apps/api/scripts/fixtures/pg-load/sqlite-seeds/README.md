# The last SQLite seeds: a pg-load test fixture

These 16 files are `apps/api/seed/*.sql` as they stood in SQLite SQL, before AECI-2630
ported the seeds to Postgres. They are copied from `main` at `d33817add` (the AECI-2654
category included), with one later change: the AECI-2610 `NULLS LAST` in
`review-update-fixtures.sql`.

- `src/lib/pg-load.spec.ts` applies them, in the order its `SQLITE_SEED_ORDER` names, on
  top of the archived D1 migrations (`migrations-sqlite-archive/`). That builds a SQLite
  database shaped like a production D1 export, which the spec loads into the Postgres
  baseline and verifies.
- They are a frozen fixture. Nothing applies them to a real database. Do not edit them to
  follow a seed change: `apps/api/seed/` is the seed now.
- `pnpm db:seed-parity -- --sqlite-seed-dir scripts/fixtures/pg-load/sqlite-seeds` compares
  them with the Postgres seeds without reading git history.
