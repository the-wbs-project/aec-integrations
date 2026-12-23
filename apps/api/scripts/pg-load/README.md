# pg-load: D1 export to Postgres

> **Draft** for the AECI-2594 move (AECI-2641). Waits for the go ruling (AECI-2600). Loading
> real data waits for the legal check (AECI-2599).

`pnpm --filter @aeci/api ops:pg-load` copies a `wrangler d1 export` file into a Postgres app
database and proves the copy. It is an ops script, not a migration. The run order lives in
`docs/runbooks/postgres-cutover.md`. This page says what the tool does.

## Before you run it

- The target database must hold the Postgres baseline already. Apply it with
  `pnpm --filter @aeci/api db:migrate:pg -- --env <tier> --apply`.
- Load the tier's connection strings into the shell. The tool reads
  `AECI_PG_URL_<TIER>_<ROLE>` through `scripts/lib/pg-script.ts`. It never prints them.
- `preflight` and `verify` connect as `readonly`. `load` connects as `migrator`. `--role`
  overrides either.
- Production needs `--allow-production` on every subcommand, dry runs included.
- A relative `--export` path resolves against the directory you ran pnpm from.

## Subcommands

| Subcommand | Writes | What it does |
|---|---|---|
| `preflight` | nothing | Checks every source value against its target column with `typeof()`. Scans text for U+0000 and invalid UTF-8, in the file and in each value. Checks both sides hold the same tables and columns. Lists failing rows by table, column and primary key. Exit 1 on any failure |
| `load` | with `--apply` | Runs preflight and stops on any failure. Without `--apply` it prints the plan. With it, one transaction truncates every target table, COPYs each table in foreign-key order, and resets every identity and serial sequence past its table's highest key. Prints the time per table and the total |
| `verify` | nothing | Compares row counts and a checksum per table, export against Postgres. Then counts the rows that break each foreign key and CHECK on the target. `--d1-counts <file>` also compares the export with a live D1 count. Exit 1 on any mismatch |
| `d1-count-sql` | nothing | Prints the SQL that counts every exported table on D1. Run it with `wrangler d1 execute --json --command`, and pass the output to `verify --d1-counts` |

Exit codes: 0 clean, 1 failure or mismatch, 2 bad arguments.

## The target drives conversion

Column types, foreign keys, CHECKs and identity columns come from the target's catalog, not
from the Drizzle schema. Rules, in `convert.ts`:

| Target type | Source must be | Loaded as |
|---|---|---|
| `boolean` | integer 0 or 1 | `false` / `true` |
| `smallint`, `integer`, `bigint` | integer in the type's range | the number, exact past 2^53 |
| `real`, `double precision` | integer or real | the number |
| `json` | valid JSON text | the text, byte for byte |
| `jsonb` | valid JSON text with no `\u0000` escape | the text. Postgres re-encodes it |
| `bytea` | blob | the bytes |
| anything else | text | the text, unchanged |

A NULL needs a nullable column. Every text value must be valid UTF-8 without U+0000.
Nothing is coerced. A value that does not fit fails preflight, and someone fixes it in D1.

Generated (computed) columns are skipped. Views, triggers and virtual tables in the export
are listed as notes and not moved. D1 internals are skipped: `_cf_*`, `d1_migrations` and
`sqlite_sequence`. The identity sequences replace `sqlite_sequence`.

## The checksum

Each row becomes a JSON array of canonical values in the target's column order. Booleans
are `true`/`false`. NULL is `null`, distinct from `""`. Integers and floats are decimal
text. `json` is its raw text. `jsonb` is re-serialised with sorted keys. The row's SHA-256
is cut to 128 bits and added into the table's sum modulo 2^128. The sum ignores row order,
and a duplicated row still changes it. Both sides are hashed in this process from the same
converted shape, so a table matches when, and only when, it holds the same rows.

## Buffer tables

The loader copies buffer tables such as `indexnow_queue` and `gsc_recrawl_queue` like any
other table. It does not drain them. Draining conflicts with the write freeze, because the
freeze refuses the deletes a drain makes. So the rows travel with the load and `verify`
proves they arrived. The buffer's cron drains them on Postgres after the unfreeze.

## Speed

Measured 2026-12-23 on an Apple M2 Pro against a local Postgres 18 (`embedded-postgres`,
fsync off). The export was synthetic: 170.4 MB, 15 tables, 332,025 rows of mixed types.

| Step | Time |
|---|---|
| Parse the export into SQLite | 1.7 s |
| `load --apply`, preflight included | 7.1 s |
| of which truncate, COPY and sequence reset | 3.9 s |
| `verify` | 6.5 s |

A remote target adds network time. The October 2026 D1 export of 173 MB took 26 s on its
own. The demo rehearsal (AECI-2645) records the real figure.

## Tests

- `src/lib/pg-load-convert.spec.ts`: conversion, CSV encoding, checksum, load order, flags.
- `src/lib/pg-load.spec.ts`: preflight, load and verify on a real local Postgres. Fixtures
  are in `scripts/fixtures/pg-load/`. Once `apps/api/migrations-pg/` exists, its full-run
  case builds a SQLite database from the archived D1 migrations and the last SQLite seeds
  (frozen in `scripts/fixtures/pg-load/sqlite-seeds/`, because `seed/` is Postgres SQL
  now), and loads that into the real baseline instead.
- `AECI_PG_LOAD_BENCH=1` adds the timed load above.

## Not done

- `pscale import d1` was not tried. It needs a PlanetScale cluster, which does not exist yet.
  It is a follow-up: try it in a time box once AECI-2642 creates the staging database, and
  use it only if it passes this tool's `verify`.
