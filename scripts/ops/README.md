# scripts/ops: one-off operations, kept as history

Each dated folder here (`YYYY-MM-<topic>/`) is the record of one operation run against a
deployed database: the script, its README, and what it found. They were written for
Cloudflare D1. They shell out to `wrangler d1 execute` and emit SQLite SQL.

**Since the Postgres move (AECI-2594, ADR 0065) these folders are historical.** Do not
re-run one against a Postgres tier. Its SQL is SQLite (`INSERT OR IGNORE`, `json_extract`,
`strftime`, booleans as `1`/`0`), and it targets a D1 database, not Postgres. Read a
folder to learn what was done and why. To do the same thing again, use or write a script
in `apps/api/scripts/` on the shared helper `apps/api/scripts/lib/pg-script.ts`
(AECI-2636). It connects as a named role per tier, defaults to a dry run, and refuses
production without `--allow-production`.

## The exceptions

Two folders hold tools that still run. They are not one-offs.

| Folder | State |
|---|---|
| `2026-09-stranded-row-audit/` | **Live, ported.** `promote-strand-audit.yml` runs `audit.mjs` daily. It reads Postgres as the read-only role through `pg-reader.mjs` (AECI-2636). |
| `2026-09-retraction-consumer/` | **Live, ported.** The runbooks and the strand audit's failure text name `consume.mjs`. It connects through the audit's `pg-reader.mjs`: a dry run reads as the read-only role, `--apply` writes as the `app` role, and each delete batch is one transaction (AECI-2636). Its camelCase aliases are quoted, so `claimedAt` reaches `isVendorHeld`. `retraction-consumer-run.spec.ts` drives a dry run and an apply on the test database. Its README's "How to run it on Postgres" section has the commands. |

## The loose SQL files

`backfill-page-view-bots.sql` and `backfill-products-promoted-at.sql` are D1 SQL in origin.
`bot-classification.spec.ts` parses the first one as the classifier's reference, and runs it on
the Postgres test database. It writes `is_bot = true` and `false` since AECI-2636.
`backfill-products-promoted-at.sql` is still SQLite history.
