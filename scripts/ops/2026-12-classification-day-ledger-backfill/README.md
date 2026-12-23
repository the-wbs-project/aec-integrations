# Classification-day ledger backfill (AECI-940)

Fills `page_view_classification_days` for days classified before migration 0160. Since 0160,
the traffic classification writer (`classifyDay` in
`apps/api/src/lib/traffic-classification-writer.ts`) stores one ledger row per day and
classifier version, in the same batch as the classification rows. This script writes the same
rows for the days that came before it (`DATABASE_SCHEMA.md` §9.7a).

**The answers are right before it runs.** `latestVersionPerDay`
(`apps/api/src/lib/admin-classification.ts`) falls back to scanning
`page_view_classifications` for a classified day with no ledger row. The backfill removes the
cost of that scan. It does not change a number on any surface.

**Run on the local D1 only in AECI-940** (2026-12-15). Not run on any deployed tier. Run it on
a tier after the API Worker that writes the ledger is live there.

Since AECI-2636 the script runs on Postgres. `run.sh` connects with `psql` as the app role. It
reads the connection string from `AECI_PG_URL_<TIER>_APP`, for example
`AECI_PG_URL_STAGING_APP`, and never prints it. Tiers are `local`, `staging`, `demo` and
`production`. Production needs `--allow-production`, for a dry run too.

```bash
scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env local
```

```bash
scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env staging --apply
```

```bash
scripts/ops/2026-12-classification-day-ledger-backfill/run.sh --env production --apply --allow-production
```

The first command is a dry run against the local Postgres database. The second writes staging,
the third production.

## What it does

- Walks the calendar from the oldest to the newest classified day, one index seek per day.
- Takes the 7 earliest classified days with no ledger row, and writes one row per day and
  version with the greatest `evaluated_at`. That is the value the writer stores.
- Repeats while `remaining.sql` finds a day left. It prints the row count Postgres reports for
  each chunk, and stops if a chunk writes nothing while `remaining.sql` still finds a day. 400
  days is about 58 chunks.
- Ends with `check.sql`, which lists every day and version of the last 35 days where the
  ledger and the classifications table disagree. No row is a pass.

## What it never does

- It writes only `page_view_classification_days`. It never touches the classifications or
  `page_views`, and never deletes.
- It skips a day that already has a ledger row. The writer stores every version of a day it
  touches, so such a day is complete.
- The upsert keeps the greater timestamp, so a run that races the nightly writer cannot move a
  row backwards. A re-run changes nothing.
- It writes no audit row. The ledger is derived (ADR 0022, 2026-12-15 amendment).

## Undo

The ledger is derived. Deleting its rows puts every day back on the reader's fallback, and the
next nightly run writes its own day again.

```bash
psql "$AECI_PG_URL_STAGING_APP" -X -v ON_ERROR_STOP=1 -c "DELETE FROM page_view_classification_days;"
```

## Files

| File | Role |
|---|---|
| `backfill.sql` | One chunk: the next 7 classified days with no ledger row. One statement. |
| `remaining.sql` | 1 while a day is left to write, else 0. Same day test as the write. |
| `projection.sql` | Days to backfill, classified days and ledger rows. The dry run. |
| `check.sql` | Disagreements between the ledger and the table over the last 35 days. |
| `run.sh` | Preflight, projection, `--apply` in chunks, projection after, parity check. |

`apps/api/src/lib/classification-day-ledger.spec.ts` runs the four SQL files against the
migrated test harness. It checks that the backfilled ledger equals the old scan, that a re-run
changes nothing, that a day the writer holds is skipped, and that `check.sql` reports drift.
`run.sh --apply` was run against a local D1 on 2026-12-15, over 20 seeded days, in 3 chunks,
and `check.sql` returned no row. The Postgres port (AECI-2636) is tested through the spec only.
The new `run.sh` has not run against a database.

The port swaps SQLite functions for Postgres ones and changes no result:

| D1 | Postgres |
|---|---|
| `date(day, '+1 day')` | `to_char(day::date + 1, 'YYYY-MM-DD')` |
| `date('now', '-35 days')` | `to_char((now() AT TIME ZONE 'UTC')::date - 35, 'YYYY-MM-DD')` |
| two-argument `max(a, b)` in the upsert | `GREATEST(a, b)` |
| `a IS NOT b` | `a IS DISTINCT FROM b` |
| `EXISTS (...)` as 1 or 0 | `(EXISTS (...))::int` |
