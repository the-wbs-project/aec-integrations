# Database migrations

How to write, test, and ship a schema change in this repo.

> Draft for the Postgres flip (AECI-2594), pending the go ruling AECI-2600. Production runs on D1
> until the cutover (`docs/runbooks/postgres-cutover.md`). This document describes the flip
> branch.

> **The application database is PlanetScale Postgres through Hyperdrive, with Drizzle
> (ADR 0065).** The Worker reads and writes it through `getDb(env)`
> (`apps/api/src/db/client.ts`). The schema is authored in Drizzle pg-core
> (`apps/api/src/db/schema.ts`). drizzle-kit generates migrations into
> `apps/api/migrations-pg/`, and `apps/api/scripts/pg-migrate.ts` applies them.
> **[§0](#0-postgres--drizzle-the-workflow) is the only workflow for the app database.
> Start there.**
>
> **Everything below §0 (§§1 to 10) is the legacy Supabase-CLI workflow, kept as
> Supabase-Auth-project history.** It does not govern the app tables or the lead-capture
> tables (`feedback`, `mailing_list`). **Prisma is fully gone (AECI-278).**
> **`supabase/migrations/` is a single auth-only baseline**
> (`20260626000000_auth_only_baseline.sql`: a minimal `public.profiles` plus the
> `handle_new_user` / `handle_auth_user_delete` triggers on `auth.users`). The original 15
> migrations are archived under `supabase/archive/migrations/`. Reconciling the live shared
> Auth project's migration history with this baseline (`supabase migration repair`) is a
> manual decommission step the operator runs.

The legacy migration system below is **Supabase CLI**, scoped to the Supabase Auth project. The
app database's drift gate is the Drizzle check (`drift-check.yml`, AECI-264) in
[§0](#0-postgres--drizzle-the-workflow).

This document is the source of truth for the workflow. The constraints in [`AGENTS.md`](../AGENTS.md) ("Constraints that aren't negotiable") incorporate the rules below by reference.

---

## 0. Postgres + Drizzle: the workflow

The schema source of truth is `apps/api/src/db/schema.ts` (Drizzle pg-core). The flow is
**generate, apply, seed**. Each step runs from the repo root.

Generate the migration SQL into `apps/api/migrations-pg/` after editing `schema.ts`:

```bash
pnpm --filter @aeci/api db:generate
```

Apply it to this workspace's local Postgres database (`docs/local-dev.md` §1a):

```bash
pnpm --filter @aeci/api db:migrate:local
```

Seed local data. The seed set is idempotent:

```bash
pnpm --filter @aeci/api db:seed:local
```

`db:setup:local` creates the workspace database if it is missing, then migrates and seeds in one
step:

```bash
pnpm --filter @aeci/api db:setup:local
```

### 0.1 The Postgres rules

- **drizzle-kit generates, `pg-migrate.ts` applies.** `apps/api/drizzle.config.ts` sets
  `dialect: 'postgresql'` and `out: './migrations-pg'`. Never run `drizzle-kit migrate` or
  `push`. Commit the generated `.sql` file and its `meta/` snapshot and journal entry.
- **One baseline, then one file per change.** `0000_baseline.sql` holds the whole schema as of
  the flip, plus the hand-appended VOLATILE `aeci_abort` function that raises SQLSTATE `AE001`
  (`apps/api/src/db/batch.ts`). Every later schema change is one more generated file. Do not
  edit the baseline after it has run on a tier.
- **The runner.** `apps/api/scripts/pg-migrate.ts` (`db:migrate:pg`) connects directly as the
  `migrator` role from `AECI_PG_URL_<TIER>_MIGRATOR`, never through Hyperdrive. It takes a session
  advisory lock, so two runs on one database apply one after the other. It applies every pending
  migration with the `drizzle-orm/node-postgres` migrator in one transaction. Then it upserts the
  three reference seeds (`taxonomy.sql`, `data-objects.sql`, `trades.sql`), each in its own
  transaction. It re-reads the ledger and fails if anything is still pending. It retries a
  transient connection error up to 5 times. A SQL error fails at once. Dry run by default.
  `--check` exits 3 when anything is pending. Production needs `--allow-production`.
- **DDL is transactional.** A migration that fails part way leaves nothing behind, because the
  whole pending set runs in one transaction. There is no table recreate and no
  `ON DELETE CASCADE` hazard from a generated migration. A CHECK change is an
  `ALTER TABLE … DROP CONSTRAINT` and `ADD CONSTRAINT`. Still read every generated file before you
  commit it.
- **The ledger orders by time, not by name.** The migrator applies every journal entry whose
  `when` is later than the newest `created_at` in `drizzle.__drizzle_migrations`. A migration
  merged with an older `when` than one already applied on a tier is skipped silently. When two
  branches each add a migration, regenerate the later one on top of the merged `meta/` so its
  `when` is the newest. Renaming a file does not re-run it.
- **Names fit in 63 bytes.** Postgres cuts a longer identifier silently. Ten foreign keys and three
  composite primary keys in the baseline carry short explicit names for that reason. Give any new
  constraint or index a short explicit name when the generated one would pass 63 bytes.
- **No column-level `COLLATE`.** Case-insensitive ordering is `lower(col)` in
  `apps/api/src/lib/collation.ts`. The database locale is one setting, `AECI_PG_LOCALE`
  (`apps/api/src/db/pg-locale.ts`), with `C` and `C.UTF-8` both supported. **Which locale the
  deployed databases use is open, pending PlanetScale's answer on AECI-2596.** No migration may
  depend on either.
- **Type rules (ADR 0065 §2.2).** Timestamps stay ISO-8601 `text`. Booleans are `boolean`.
  JSON-mode columns are `jsonb`, except one whose text is replayed byte for byte, which stays
  `json` (`promote_jobs.result`). Autoincrement keys are identity columns. `real` is
  `double precision`. An integer that can pass 2^31 is `bigint`. Compare a boolean with `true`,
  never `1`, in a partial index or CHECK.
- **Reference data** (taxonomy, ADR 0008) lives in `apps/api/seed/taxonomy.sql` as idempotent
  upserts with deterministic UUIDv5 ids. The `data_object` vocabulary follows the same pattern in
  `apps/api/seed/data-objects.sql` (AECI-293; source of truth `docs/DATA_OBJECT_VOCABULARY.md`),
  as does the `trade` vocabulary in `apps/api/seed/trades.sql` (AECI-540; source of truth
  `docs/TRADES_VOCABULARY.md`, whose §8 states the UUIDv5 namespace verbatim). Each upsert writes
  only when a value differs. The local catalog fixture is `apps/api/seed/catalog.sql`. It is
  local only. Staging and production re-promote from the review app through `POST /api/promote`.
- **Per-tier apply** is wired into CI on all four lanes (`deploy.yml`, `refresh-staging.yml`,
  `promote-to-demo.yml`, `promote-to-prod.yml`). Each runs
  `pnpm exec tsx scripts/pg-migrate.ts --env <tier> --apply` from `apps/api`, with the tier's
  GitHub environment secret `AECI_PG_URL_<TIER>_MIGRATOR`. `scripts/d1-apply-migrations.sh` stays
  in the tree only for the D1 break-glass deploy (AECI-2643, `docs/runbooks/d1-break-glass.md`).
  No workflow calls it.
- **How a Postgres migration is tested.** CI applies the baseline plus every later migration to an
  empty database on each run, twice:

  1. **The unit lane's harness.** `apps/api/src/test/pg-global-setup.ts` starts a fresh
     embedded Postgres for each `vitest run` and builds the template database from
     `apps/api/migrations-pg/`, every file in order. Every API spec runs on a clone of it.
     A migration that does not apply fails the whole lane. CI sets no `AECI_TEST_PG_URL`,
     so nothing is reused between runs.
  2. **The real runner.** `apps/api/src/test/pg-migrations.spec.ts` applies the same folder
     to another empty database through `scripts/pg-migrate.ts`, the runner every tier uses.
     It fails when `meta/_journal.json` and the `.sql` files disagree, when a migration does
     not apply through the runner, when the ledger misses one, or when the schema differs
     from the harness template. Then `--check` must report nothing pending.

  The e2e job runs the same runner again, with the three reference seeds, through
  `.github/actions/local-postgres` before `dev:bound` boots.

  Test what a migration adds with an ordinary spec on the harness, which is always at the
  latest migration: assert the constraint, index, default or row it creates. A migration that
  moves or rewrites existing rows needs its own spec. Create an empty database, apply the
  migrations before it with `pgMigrationStatements` (`apps/api/src/test/pg-server.ts`), seed
  rows, apply the new migration, and assert that every row survives as intended.
- **The baseline check.** `apps/api/scripts/pg-baseline-check.ts` applies every migration to an
  empty embedded Postgres, under `AECI_PG_LOCALE`, and prints what it built. Run it with
  `pnpm --filter @aeci/api exec tsx scripts/pg-baseline-check.ts`. `drift-check.yml` runs it too.
- **Drift is CI-gated.** `.github/workflows/drift-check.yml` (AECI-264) fires on any PR touching
  `apps/api/src/db/schema.ts`, `apps/api/drizzle.config.ts` or `apps/api/migrations-pg/**`. It
  runs `db:generate` and fails if that leaves the tree dirty under `apps/api/migrations-pg/`. That
  means you edited `schema.ts` but did not generate and commit the migration. Fix it by running
  `db:generate` and committing the new files, `meta/` included. Then it applies every migration to
  an empty Postgres.
- **No RLS, no GRANTs to app roles in a migration, no triggers.** Authorization is app-layer
  (`docs/AUTH_AND_RLS.md`). `updated_at` is refreshed app-side (Drizzle `$onUpdate`), not by a
  trigger. The three database roles (`app`, `migrator`, `readonly`) are created per database by
  the cluster setup (AECI-2642), not by a migration.
- **The SQLite archive is history.** The 164 files in `apps/api/migrations-sqlite-archive/`
  built D1. Nothing in the API applies or tests them. AECI-2629 deleted the 67
  `migration-NNNN.spec.ts` files that replayed them, so the worked examples in §0.9 and §3.3a
  that cite those specs describe deleted files. `apps/api/src/lib/pg-load.spec.ts` still builds
  a D1-shaped SQLite source from the archive to test the one-time D1 to Postgres load
  (`ops:pg-load`, `docs/runbooks/postgres-cutover.md`).
- **There is no remote preview database (AECI-1268, 2026-10-10).** A PR's migration is checked
  by the unit tests and by the local apply. Staging is the first remote tier to receive it, on
  merge to `main`. Nothing applies a branch's migration to a remote database ahead of `main`.
  *History worth keeping.* From AECI-828 (2026-09-09) CI migrated the remote preview D1 on every
  push to `main`. Before that the rule was "apply it by hand on any migration-bearing PR", and it
  failed 14 times in a row: preview sat at `0015` against a repo head of `0029`, so
  `page_views.is_operator` did not exist and every surface downstream of it failed on preview
  while reading as a code bug on the PR. AECI-688 lost time to exactly that. A convention nobody
  executes is not a control, and that is why a job replaced it.

### 0.2 Every path that deploys the API Worker (AECI-2069)

Every path that ships API Worker code applies the tier's pending migrations first. The order is
load-bearing. Code that reads a new column or table fails every such query until the migration that
creates it has run. Postgres has no index hints, so a missing index slows a query but does not fail
it. On D1, `lib/seo-queue.ts` pinned `INDEXED BY page_views_crawl_path_idx` and failed outright
without it. The flip removed every `INDEXED BY`.

| Path | Trigger | Migrates before the API deploys? |
|---|---|---|
| `deploy.yml` `deploy-staging` | push to `main` | Yes. "Apply Postgres migrations (staging)", then "Deploy API", same job. A failed migrate stops the job. |
| `refresh-staging.yml` | dispatch, `main` only | Yes, since AECI-2069. Before that it deployed with no migrate step. Its `staging-refresh` environment needs its own copy of `AECI_PG_URL_STAGING_MIGRATOR`. |
| `promote-to-demo.yml` `deploy-demo-workers` | dispatch | Yes. "Apply Postgres migrations (demo)", then "Deploy API (demo)". |
| `promote-to-prod.yml` `deploy-prod-workers` | dispatch + approval | Yes. "Apply Postgres migrations (production)", then "Deploy API (production)". |
| `apps/api` `deploy:{staging,demo,production}` | manual | Yes, since AECI-2069, through `scripts/api-manual-deploy.sh`. It refuses a dirty tree or a HEAD not merged into `origin/main`, runs `apps/api/scripts/pg-migrate.ts --apply`, then refuses to deploy unless a separate `--check` run reports none pending. The operator's shell must export the tier's `AECI_PG_URL_<TIER>_MIGRATOR`. One exception (draft, AECI-2643): with `AECI_BREAK_GLASS_TAG` set, it accepts a fix branched from that tag and runs `scripts/d1-apply-migrations.sh` and the D1 ledger check instead (`docs/runbooks/d1-break-glass.md`). Tests: `scripts/api-manual-deploy.test.mjs`. The bare `deploy` and root `deploy:api` were removed. |
| PR preview | none | Retired (AECI-1268). No path deploys a branch's API Worker or applies a branch's migration to a remote database. |
| `wrangler rollback` (auto-rollback steps, failure runbooks) | failure | Not needed. It ships older code, and §3.2 keeps older code valid on the newer schema. |
| `scripts/ops/2026-09-wbs-account-move/{cutover,deploy-rehearsal}.sh` | one-off, finished | No. Historical. Do not reuse them as a deploy path. |

A new deploy path must call `apps/api/scripts/pg-migrate.ts --apply` (AECI-2633) before its
`wrangler deploy` of `apps/api`. Add it to this table.

**No replica lag.** Postgres has one primary and no read replicas (ADR 0065 §2.1), so a read
sees a migration as soon as the migrate step commits. The D1 replica-lag residual is gone with the
Sessions API (AECI-2620).

### 0.3 Operating notes

- The same scripts run from the repo root without the filter as `pnpm db:generate`, `pnpm db:migrate:local`, `pnpm db:seed:local` and `pnpm db:setup:local`. `db:setup:local` creates the workspace database, migrates, then seeds.
- `apps/api`'s `dev` and `dev:preview` scripts run `pnpm db:setup:local` before booting `wrangler dev`, so a dev boot always starts against a migrated and seeded local database. `db:setup:local` runs `apps/api/scripts/local-pg.ts setup`, which starts the shared local Postgres server if needed and creates the workspace database first (AECI-2631, `docs/local-dev.md` §1a).
- `db:seed:local` applies every seed file in one Postgres transaction (`apps/api/scripts/seed-local.ts`, AECI-2409, AECI-2630). The files and their order are in `apps/api/scripts/lib/local-seeds.mjs`. A new seed file goes in that list as well as getting its own `db:seed:<name>:local` script. `src/seed-local-ci.spec.ts` fails when it is missing, and also when the set does not apply twice without change.
- CI's e2e lane uses `.github/actions/local-postgres`. It starts a Postgres container, creates the database under `AECI_PG_LOCALE`, and applies the baseline and the reference seeds with `apps/api/scripts/pg-migrate.ts` before boot (AECI-2632, `docs/CICD_PLAN.md` §3.1).
- `db:migrate:local` runs `apps/api/scripts/pg-migrate.ts --local --apply` through `local-pg.ts migrate`. It never prompts, so a boot under `pnpm --parallel` cannot hang on a hidden confirmation.
- `pnpm --filter @aeci/api db:psql:local` opens `psql` on the workspace database. `db:reset:local` drops and rebuilds it.
- The retired Supabase-CLI, `prisma migrate` and `prisma db pull` workflow no longer applies to the app DB.

### 0.9 History: the D1 rules until the flip

The subsections below governed the SQLite migrations on D1, now archived in
`apps/api/migrations-sqlite-archive/`. They are kept as the record of why the move happened
(ADR 0065 §1.1 rows 3 and 4). They do not apply to `apps/api/migrations-pg/`. They apply again
only to a break-glass fix from the last D1 tag (`docs/runbooks/d1-break-glass.md`). File paths
under `migrations/` below now live under `migrations-sqlite-archive/`.

#### ⚠️ When drizzle-kit wants to recreate a table, hand-author the ALTERs instead

SQLite cannot `ALTER` a CHECK constraint, so drizzle-kit answers **any check-constraint change**
(and PK/notnull/type changes, and FKs added to existing columns) with a full **table recreate**:

```sql
PRAGMA foreign_keys=OFF;
CREATE TABLE `__new_claims` ( … );
INSERT INTO `__new_claims`(…) SELECT … FROM `claims`;
DROP TABLE `claims`;
ALTER TABLE `__new_claims` RENAME TO `claims`;
PRAGMA foreign_keys=ON;
```

**Never ship that on D1.** Three independent reasons, seen for real on AECI-603:

1. When the recreate accompanies new columns, the generated `INSERT … SELECT` lists the **new**
   column names but reads from the **old** table — the statement errors out immediately.
2. **D1 does not support `PRAGMA foreign_keys = on|off`** (only `defer_foreign_keys`), so the
   guard around the drop does nothing there.
3. With foreign keys enforced, `DROP TABLE` performs an implicit `DELETE FROM` and **fires
   `ON DELETE CASCADE` on every child row**. Dropping `claims` would have deleted every
   `attestations` row in the database.

Also note: `ALTER TABLE … ADD COLUMN` with a Drizzle `.references()` emits a bare
`REFERENCES <table>(id)` and **silently drops the `ON DELETE` clause**. This one has now bitten
twice (AECI-603, AECI-607) and it is the quieter of the two failures: the migration *applies
cleanly*, and the wrong behaviour only shows up the first time someone deletes a parent row. Treat
any generated `ADD COLUMN … REFERENCES` as wrong by default, and **pin the intended behaviour with
a test** — `apps/api/src/test/d1.spec.ts` runs the real migration files, so a case asserting the
child column goes NULL (or cascades, or is rejected) is what stops a future regeneration from
quietly reverting it.

**The workflow when you hit this:** run `db:generate` as normal (you want its `meta/` snapshot and
journal entry), then **replace the SQL body** with equivalent additive statements — SQLite accepts
a column-level CHECK and a full FK clause on `ADD COLUMN`:

```sql
ALTER TABLE `claims` ADD `origin` text DEFAULT 'aeci' NOT NULL CONSTRAINT "claims_origin_check" CHECK("origin" IN ('aeci', 'vendor'));
ALTER TABLE `claims` ADD `created_by_vendor_id` text REFERENCES vendors(id) ON DELETE SET NULL;
```

This does not break the drift gate: drizzle-kit diffs `schema.ts` against
`meta/NNNN_snapshot.json`, never the database, so leaving the generated snapshot untouched keeps
`db:generate` a no-op. **Verify by re-running it and confirming `git status --porcelain` is clean**,
and leave a header comment in the migration saying it is hand-authored and why
(`0021_lyrical_leper_queen.sql` and `0022_slim_iron_lad.sql` are the references — those were
`0016`/`0017` until the AECI-750 renumber below).
`0003_gray_eternity.sql` is the lighter precedent — a hand-appended backfill after the generated
statement. `0040_wealthy_the_professor.sql` is the most recent one and the clearest single-statement
example: one nullable `profiles` column with a CHECK, where the generated recreate would have
`DROP TABLE profiles` and NULL `reviews.reviewer_id` on every row. `apps/api/src/test/migration-0040.spec.ts`
is the tripwire that fails if the body is ever regenerated.

**What does NOT recreate (checked on AECI-2343, `0147_product_relations.sql`).** A new column with
a Drizzle `enum` and a `.default()` (`text('kind', { enum: [...] }).notNull().default('extension')`)
and a new partial unique index (`uniqueIndex(...).on(...).where(sql\`...\`)`) on an existing table
generate a bare `ALTER TABLE … ADD … DEFAULT … NOT NULL` and a `CREATE UNIQUE INDEX … WHERE`. The
enum emits no CHECK, so there is nothing to recreate. A new table whose FK points at a vocabulary
with `onDelete: 'restrict'` is a plain `CREATE TABLE`, but it adds a RESTRICT child to that
vocabulary: pin the vocabulary's inbound FKs in `d1.spec.ts`, as `taxonomy_data_objects` now is.

#### Renumbering a migration (parallel epic branches)

Two long-lived epic branches that each add a migration will each generate the **same** next index,
because drizzle-kit numbers from the journal it can see. `aeci-514` and `aeci-515` both produced a
`0006_*.sql`; they collide at the `stage-2` merge and the second one in has to move. Renumbering is
three coordinated renames:

1. `migrations/NNNN_<name>.sql` → `MMMM_<name>.sql`
2. `migrations/meta/NNNN_snapshot.json` → `meta/MMMM_snapshot.json`
3. the matching `_journal.json` entry's `idx` **and** `tag`

**Leaving a gap is safe**, and is worth doing pre-emptively when you know a collision is coming —
AECI-607 shipped as `0008` to leave `0007` free for exactly that reconciliation. Verified: wrangler
applies unapplied migrations in filename order (gaps are irrelevant; it tracks applied names in
`d1_migrations`), the test harness sorts `*.sql`, and drizzle-kit reads `_journal.json` rather than
the file sequence, so `db:generate` still reports "No schema changes". Keep `_journal.json` in
drizzle's exact format — no trailing newline; it is `.prettierignore`d for that reason.

##### ⚠️ The three-rename recipe only holds for a SAME-GENERATION collision

It assumes both migrations were generated against the **same** parent snapshot — two branches both
sitting at `0006` off a shared `0005`. Then the snapshot content is already correct and only its
*name* is wrong.

**Across a multi-migration gap it is wrong, and silently so.** A drizzle snapshot is the FULL schema
state after its migration, so an epic's `0006_snapshot.json` describes "`0005` + this epic's change"
— it knows nothing about the ten migrations the other branch added meanwhile. Rename it to `0016`
and the newest snapshot in the chain is missing half the schema; the next `db:generate` diffs
`schema.ts` against it, decides every one of those tables is new, and `drift-check.yml` fails. The
files also *collide by name* (`meta/0006_snapshot.json` exists on both sides), so this shows up as a
real git conflict rather than a clean rename.

**What to do instead — regenerate the snapshot, keep the body.** This is the §0 hand-authored-body
workflow above, run once per migration being renumbered. AECI-619 did exactly this for
`0006`→`0016` and `0008`→`0017` (both moved again at AECI-750 — they are now `0021` and `0022`):

1. Resolve `schema.ts` to the merged union, and stash a copy.
2. Delete the epic's `NNNN_*.sql` + `meta/NNNN_snapshot.json`; take the other branch's `meta/`
   (snapshots + `_journal.json`) wholesale.
3. Edit `schema.ts` down to the state *after the first* renumbered migration only (reverse-apply the
   later migration's schema commit: `git show <sha> -- apps/api/src/db/schema.ts | git apply -R`).
4. `pnpm --filter @aeci/api db:generate`. **Keep its `meta/` snapshot and journal entry; discard the
   SQL body it wrote** and drop the original hand-authored body in its place. Rename the file to
   preserve the original slug and set the journal entry's `tag` to match, so as-built notes and
   `d1_migrations` stay legible.
5. Restore the full `schema.ts` and repeat for the second migration.
6. Re-run `db:generate` and confirm it reports "No schema changes" with nothing unstaged.

**Renumber before the migration is applied anywhere remote**; once a tier has recorded the old
filename, renaming it makes the migration re-run.

##### Repairing a tier that already recorded the old filename

If you are past that point (AECI-619 was — the remote preview D1 `aeci-app-preview` had applied
`0006_lyrical_leper_queen.sql` on 2026-08-14), do **not** let `migrations apply` re-run the renamed
file: the `ALTER`s would hit existing columns and error. Rename the ledger rows instead, then apply. *The commands below are the AECI-619 record against
the remote preview D1, which was retired on 2026-10-10 (AECI-1268). For a live tier, substitute its
D1 name and `--env <tier>`.*

```bash
cd apps/api
# 1. Point the recorded names at the new filenames. Same migration, same applied_at.
npx wrangler d1 execute aeci-app-preview --env preview --remote --command \
  "UPDATE d1_migrations SET name='0016_lyrical_leper_queen.sql' WHERE name='0006_lyrical_leper_queen.sql'"
npx wrangler d1 execute aeci-app-preview --env preview --remote --command \
  "UPDATE d1_migrations SET name='0017_slim_iron_lad.sql' WHERE name='0008_slim_iron_lad.sql'"

# 2. Now only genuinely-unapplied migrations run.
npx wrangler d1 migrations apply aeci-app-preview --env preview --remote

# 3. Confirm the ledger matches the files on disk.
npx wrangler d1 execute aeci-app-preview --env preview --remote --command \
  "SELECT name FROM d1_migrations ORDER BY id"
```

Wrangler compares recorded **names** against the `*.sql` filenames, so ordering in `d1_migrations`
is cosmetic — a migration applied out of sequence (the epic's, before the other branch's back-fill)
is fine as long as the two sets do not touch the same objects. Check that before you apply: for
AECI-619, `main`'s `0010`–`0015` touched `promote_jobs` / `metrics_daily` / `job_runs` /
`page_views` / `products.promoted_at` / `feedback` / `mailing_list` and never `claims` or
`attestations`, so the inversion was inert.

##### AECI-750 — the second, larger renumber (`0016`–`0022` → `0021`–`0027`)

The `main → stage-2` reconcile hit the same collision at **seven** migrations instead of two.
`main` had independently taken `0016`–`0020` and **those are applied in production**, so `main`
keeps its numbers and `stage-2`'s seven move up:

| was (`stage-2`) | now | | was (`stage-2`) | now |
|---|---|---|---|---|
| `0016_lyrical_leper_queen` | `0021` | | `0020_sad_the_professor` | `0025` |
| `0017_slim_iron_lad` | `0022` | | `0021_overconfident_selene` | `0026` |
| `0018_chilly_joseph` | `0023` | | `0022_powerful_killraven` | `0027` |
| `0019_easy_sandman` | `0024` | | | |

**The step-3 reverse-apply loop was not needed, and here is the test for when you can skip it.**
That loop exists to reconstruct each intermediate schema state. It is only skippable when the two
migration sets touch **disjoint objects**, which was checkable directly: `main`'s `0016`–`0020` add
seven columns and two indexes to `page_views` and create `asn_registry`, and **nothing else**;
`stage-2`'s seven touch `claims` / `attestations` / `integrations` / `connector_*` / `vendor_*` /
`profiles` / `products` and — verified against every snapshot — never touched `page_views` after
`0015`. So each `stage-2` snapshot could be recomposed by grafting `main`'s `page_views` and
`asn_registry` table definitions onto it and re-chaining `id`/`prevId`, with no schema-state
replay. Confirm the graft the same way as always: `db:generate` must report *"No schema changes"*.

Two things this also fixed for free: `meta/0006_snapshot.json` (dropped by `8ea629ce`, leaving
`0007_snapshot.json` pointing at a `prevId` with no file) came back with `main`'s `meta/`, and the
journal's seven re-stamped `when` values restored monotonicity — the originals interleave, because
four of `stage-2`'s seven predate `main`'s `0016`.

**Verify the bodies, not just the gate.** All seven SQL bodies are byte-identical to their
originals apart from an appended renumber note; the check that matters is that the *executable*
statements hash identically with comments stripped:

```bash
git show origin/stage-2:apps/api/migrations/0022_powerful_killraven.sql \
  | grep -v '^--' | shasum -a256
grep -v '^--' apps/api/migrations/0027_powerful_killraven.sql | shasum -a256
```

**DONE on remote `aeci-app-preview` — 2026-09-09, AECI-828 (that database was retired 2026-10-10, AECI-1268).** It was the last tier still
recording the old names, because nothing migrated it. (`aeci-app-stage2` was the other one; it
was repaired 2026-09-03 and the tier has since been deleted entirely — AECI-808.) The census
found exactly **two** stray rows, not seven — preview had only ever applied two of the renumbered
set, on 2026-08-14:

| recorded name | rewritten to |
|---|---|
| `0016_lyrical_leper_queen.sql` | `0021_lyrical_leper_queen.sql` |
| `0017_slim_iron_lad.sql` | `0022_slim_iron_lad.sql` |

That is the whole reason the census comes first: the generic seven-pair loop below would have
reported `changes: 0` on five of its pairs, which is correct behaviour and not a failure. The
schema confirmed the ledger was truthful before the rewrite — `claims.origin` and
`product_versions` were both already present, so these were renames to record, not migrations to
re-run. Full run record: `scripts/ops/2026-09-preview-d1-catchup/README.md`.

**Kept because the procedure is the reusable part.** **No data is at risk**: the next
`d1-apply-migrations.sh` simply fails, loudly, on the first renamed file rather than doing
anything destructive. Census first, then rewrite — **descending**, so no intermediate name
collides with one still in use (`0021`/`0022` are both an old name *and* a new name in this
set):

Two things learned running this on `stage2`, both of which apply here: the tier may have only
**some** of the seven applied, so an `UPDATE` legitimately reporting `changes: 0` is not a
failure — read the counts rather than assuming. And `aeci-app-preview`'s census may differ from
stage2's anyway; it already carries the AECI-619 rename. *The block below targets the retired
remote preview D1 and is kept as the reusable procedure. Substitute a live tier's D1 name and
`--env <tier>`.*

```bash
cd apps/api
npx wrangler d1 execute aeci-app-preview --env preview --remote --command \
  "SELECT name FROM d1_migrations ORDER BY id"

for pair in \
  0022_powerful_killraven:0027_powerful_killraven \
  0021_overconfident_selene:0026_overconfident_selene \
  0020_sad_the_professor:0025_sad_the_professor \
  0019_easy_sandman:0024_easy_sandman \
  0018_chilly_joseph:0023_chilly_joseph \
  0017_slim_iron_lad:0022_slim_iron_lad \
  0016_lyrical_leper_queen:0021_lyrical_leper_queen ; do
  npx wrangler d1 execute aeci-app-preview --env preview --remote --command \
    "UPDATE d1_migrations SET name='${pair##*:}.sql' WHERE name='${pair%%:*}.sql'"
done

npx wrangler d1 migrations apply aeci-app-preview --env preview --remote
npx wrangler d1 execute aeci-app-preview --env preview --remote --command \
  "SELECT name FROM d1_migrations ORDER BY id"
```

**staging / demo / production need nothing**: they only ever recorded
`main`'s `0016`–`0020`, whose numbers are unchanged. The out-of-order apply that follows (stage-2's
seven were applied before `main`'s back-fill) is inert by the same disjoint-objects check above.

##### AECI-2035, the Sync Services epic (`0129`–`0132` → `0130`–`0133`, 2026-11-26)

`main` took `0129_lyrical_dragon_man` (AECI-1913, one partial index on `vendor_requests`) while the
epic held `0129`–`0132`. `main` keeps its number. The epic's four moved up one, slugs kept:
`0130_heavy_ender_wiggin`, `0131_vengeful_texas_twister`, `0132_brown_banshee`, `0133_conscious_payback`.
The sets were disjoint (the epic never touched `vendor_requests`), so each epic snapshot was grafted:
`main`'s `vendor_requests` definition copied in, `prevId` re-chained onto `main`'s `0129`, and each
snapshot's diff from its parent checked to equal the epic's original diff. The SQL bodies are
byte-identical. `db:generate` reports no changes. No remote tier had applied the epic's migrations, so
no `d1_migrations` row needed renaming.

AECI-2192 (`0134_shocking_xorn` → `0135_shocking_xorn`, 2026-11-26): `main` took `0134_crawl_path_index`
(AECI-818, one partial index on `page_views`). Disjoint sets again. `db:generate` on `main`'s `meta/` wrote a
byte-identical body, so its snapshot was kept, the slug restored, and the body left untouched. No remote tier had applied it.

AECI-932, the Insights batch (`0156`–`0159` → `0159`–`0162`, 2026-12-16): `main` took `0156_drop_review_app_curation_columns`,
`0157_drop_verified_work_email` and `0158_drop_crunchbase_url` (AECI-1660, AECI-1533, AECI-2516). Those are hand-written
`DROP COLUMN` files whose snapshots equal `0155`'s schema. The batch's four moved up three, slugs kept:
`0159_page_views_bot_purpose`, `0160_classification_day_ledger`, `0161_search_console_tables`,
`0162_search_console_window_pulls`. Each was regenerated with `db:generate --name` on `main`'s `meta/`, from the
batch's `schema.ts` at the commit that added it. All four bodies came out byte-identical, and each new snapshot equals
the batch original apart from `id` and `prevId`. No remote tier had applied the batch's migrations.

##### Reserved numbers

**Settled — nothing is reserved.** `aeci-515` (Paid Tiers) generated `vendor_entitlements`
(AECI-609) as `0006_easy_sandman.sql`, colliding with `main`'s `0006_crazy_lockheed.sql`. AECI-622
first renumbered it to `0018`, which **also** collided once the AECI-514 epic landed (`0016`/`0017`
plus `0018_chilly_joseph`). It was then **`0019_easy_sandman.sql`**, renumbered at the
`stage-2 → aeci-515` merge by the regenerate-the-snapshot procedure above — and is now
**`0024_easy_sandman.sql`**, renumbered a third time by AECI-750.

That is three times this line went stale while being read as authoritative, which is the point worth
keeping: **check `apps/api/migrations/` rather than trusting a number written in prose.** The
regenerated body was verified byte-identical to the hand-authored original and emitted no
destructive statements — the check that matters, given the generator has previously re-emitted
`DROP TABLE claims` when a snapshot chain was renamed rather than regenerated.

#### Read replication (D1 Sessions API, AECI-250; removed by the flip, AECI-2620)

*History.* The flip removed `withSession`, `bookmark-middleware.ts` and the `x-d1-bookmark`
header. Postgres has no read replicas. Until the flip, the Worker read and wrote D1 through the
**Sessions API**: `getDb(env, opts?)`
(`apps/api/src/db/client.ts`) wraps `env.DB.withSession(anchor)`. Reads use the
`'first-unconstrained'` anchor (served by the nearest replica — the read-latency
win); write handlers anchor `'first-primary'` and round-trip the `x-d1-bookmark`
header (inbound via `writeDb(c, dbFor)`, outbound via `bookmark-middleware.ts`) so
read-your-writes holds. This is **API-Worker-internal** — no schema/migration
change and no `wrangler.jsonc` change.

- **Enabling the win is an ops step, not code.** Read replication is turned on
  **per-database** in the Cloudflare dashboard (D1 → *your db* → Settings → Enable
  Read Replication) or the REST API (`read_replication: {"mode": "auto"}`). Enable
  it on the **staging + production** D1s; the code is inert-safe before that
  (`withSession` serves from primary when no replicas exist).
- **Current state (2026-11-16):** on for production. It was off from the AECI-839 placement (2026-10-12) until then, and
  was turned back on as a backup for primary stalls (AECI-1686, `docs/runbooks/alerts.md`). Staging is off.
- **Local dev / tests are single-DB.** `wrangler dev`'s local SQLite and the
  in-memory test harness have no `withSession`, so `getDb` falls back to the plain
  binding (`getBookmark()` → `null`); read-your-writes is automatic there. The
  perf win is **prod-only** and appears only after the per-database flip above.


---

> **⚠️ Legacy — Supabase-CLI workflow (Supabase Auth project only).**
> Sections §§1–10 below predate the D1 cut-over of June 2026. They **do not apply to the app
> database** (see [§0](#0-postgres--drizzle-the-workflow)), nor to the
> `feedback` / `mailing_list` lead-capture tables (app tables since AECI-257), and
> Prisma is no longer involved anywhere (AECI-278). They are retained only as a
> record of the Supabase **Auth** project's migration history; the live
> `supabase/migrations/` is the single auth-only baseline, with the originals archived
> under `supabase/archive/migrations/`.

## 1. When to write a migration

Write a migration when any of these change in Postgres:

- A table, column, index, constraint, trigger, or sequence.
- A function, view, or extension.
- An RLS policy, PostgREST GRANT, or `is_admin()`/`is_active_user()`-style helper. As of AECI-87 the whole authorization surface lives in numbered migrations (see [§5](#5-rls-and-the-public-schema)); there is no separate apply step.
- A row in a config-shaped table that staging and production must both have (rare). Taxonomy vocabulary → the code-managed reference file `apps/api/seed/taxonomy.sql` (ADR 0008), applied by `apps/api/scripts/pg-migrate.ts` as a seed, not a migration; other curator content → the review app's promote push (`docs/DATABASE_SCHEMA.md` §13).

**Don't** write a migration for:

- Local test fixtures or seed data — those are the Postgres seed SQL under `apps/api/seed/` (applied locally via `pnpm db:seed:local`, whose final steps are the grant scripts, AECI-765). Cross-environment reference data (e.g. the taxonomy vocabulary) is `apps/api/seed/taxonomy.sql`, which *is* applied to every environment by `apps/api/scripts/pg-migrate.ts` (ADR 0008).
- One-off data backfills — use a script under `apps/api/scripts/` and run it explicitly per environment.
- Anything the review app owns (curator-managed content; vendors, products, integrations, reviews — see `docs/DATABASE_SCHEMA.md` §13). *(Taxonomy is no longer in this set — it's code-managed reference data per ADR 0008.)*

---

## 2. File naming

Migration files are named `YYYYMMDDHHMMSS_short_description.sql`. Generate the timestamp via the CLI rather than hand-typing it:

```bash
pnpm db:new add_vendor_logo_column
```

This produces `supabase/migrations/<utc-timestamp>_add_vendor_logo_column.sql` (empty). The CLI uses UTC. Don't rename the file after creation — the timestamp is the migration's identity in the `supabase_migrations.schema_migrations` history table.

`short_description` is snake_case, ≤6 words, describes the *what* (`add_vendor_logo_column`, `drop_unused_reviews_index`), not the why (the why belongs in a comment block at the top of the file).

---

## 3. Authoring rules

These constraints are non-negotiable.

### 3.1 Forward-only

No `down.sql`. No rollback migrations. If a migration is wrong:

- Catch it in the PR review.
- If it landed in staging and broke something, write a *new* migration that fixes it forward.
- Never edit a migration after it's been merged.

### 3.2 Backward-compatible during expand/contract

If the live API code can't tolerate the schema after the migration applies but before the new code deploys (and CI applies migrations *before* code deploys — see `docs/CICD_PLAN.md` §5), break the change into phases:

1. **Expand** migration — add the new column / table / column nullable.
2. Code change — start reading the new shape while still tolerating the old.
3. **Backfill** migration or script (if needed).
4. Code change — switch writes to the new shape.
5. **Contract** migration — drop the old column / constraint.

Each migration must leave the DB in a state the previously-deployed Worker code can still run against.

**Dropping a column is always two phases with Drizzle, even when no code reads it.** Drizzle names every column a table declares in each `SELECT` it builds, and in each `INSERT` (it sends `null` for an unset one). So the deployed Worker "reads" a column for as long as its `schema.ts` declares it. Phase one removes the column from `schema.ts` and ships the generated migration hand-edited to a no-op, so the snapshot moves and drift-check passes. Phase two is a `drizzle-kit generate --custom` migration holding the real `DROP COLUMN`, merged only after phase one is live on every tier. Otherwise the window between migrate and deploy, and any rollback, fails every query on the table. AECI-1397 is the worked example: `0093_absent_black_bolt.sql` (the no-op, guarded by `src/test/migration-0093.spec.ts`) and `0094` (the drops of `vendor_requests.plan_interest` and `listing_requests.plan_interest`). AECI-1258 is the second: `0096_motionless_captain_cross.sql` (no-op, `migration-0096.spec.ts`) stops declaring `reviews.verified_work_email`, and AECI-1533 shipped the drop as `0157_drop_verified_work_email.sql` (tripwire `migration-0157.spec.ts`). The `0097` in the 0096 file and spec comments predates the renumbering. AECI-534 is the third: `0110_acoustic_mastermind.sql` (no-op, `migration-0110.spec.ts`) stops declaring `products.has_api_docs`. Chris approved the drop on the issue on 2026-11-11 (§3.3), and `0117_drop_has_api_docs.sql` ships it (tripwire `migration-0117.spec.ts`; `migration-0110.spec.ts` stays, because it runs only up to `0110`). `has_api_docs` has no index, FK or CHECK, and drizzle-kit generated a plain `DROP COLUMN` for it with no `__new_products` recreate. AECI-533 is the fourth, and the widest: `0111_daily_giant_girl.sql` (no-op, `migration-0111.spec.ts`) stops declaring 16 review-app curation columns on `products` and `vendors`, and AECI-1660 shipped the drop as `0156_drop_review_app_curation_columns.sql`: sixteen plain `DROP COLUMN`s, no recreate (tripwire `migration-0156.spec.ts`). It left `research_status`, `priority_tier` and `google_trends_index` declared, because each carries a CHECK or an index and would force the `products` recreate §3.3a warns about. AECI-2513 is the fifth: `0155_stop_declaring_crunchbase_url.sql` (no-op, `migration-0155.spec.ts`) stops declaring `vendors.crunchbase_url`, and AECI-2516 shipped the drop as `0158_drop_crunchbase_url.sql` (tripwire `migration-0158.spec.ts`). Every phase-one tripwire stays, because each runs only up to its own migration.

### 3.3 Destructive changes require explicit approval

`DROP TABLE`, `DROP COLUMN`, type-narrowing (`varchar(255)` → `varchar(64)`), `ADD COLUMN ... NOT NULL` without a backfill, and any change that loses data without a migration path — these require explicit approval in the issue **before** you write the SQL. Not in the PR. In the issue.

### 3.3a Dropping a column — or changing a CHECK — on SQLite/D1 forces a table recreate

*History.* This section governed the archived SQLite migrations on D1. Postgres alters a CHECK or drops a column in place, inside the migration transaction (§0.1). It is kept as the record behind ADR 0065 §1.1 rows 3 and 4, and for a break-glass fix from the last D1 tag.

SQLite refuses `ALTER TABLE … DROP COLUMN` when the column carries an **index** or appears in a **`FOREIGN KEY`** clause. It has no `ALTER TABLE … ALTER CONSTRAINT` at all, so **widening or narrowing a `CHECK` takes the same path** even though nothing is being dropped. drizzle-kit handles it by emitting a `__new_<table>` copy-and-rename instead of a `DROP COLUMN`, which on a large table is a full row copy — D1 bills rows *written*, and there is no undo.

Three rules when you hit this, all learned from `migrations/0014_careful_absorbing_man.sql` (AECI-585, the first table recreate in this repo — every `ALTER` before it is an `ADD`):

1. **Replace the pragma.** drizzle-kit wraps the swap in `PRAGMA foreign_keys=OFF` / `=ON`. That is **not** the lever D1 supports — [D1's migrations docs](https://developers.cloudflare.com/d1/reference/migrations/) specify `PRAGMA defer_foreign_keys = true`, which holds for the surrounding transaction and resets on commit (so it needs no matching re-enable). Regenerating the file reintroduces the wrong pragma; re-apply the edit and say so in a comment at the top of the migration.
2. **Check the copy lists the PK explicitly.** For an `AUTOINCREMENT` PK, an implicit copy would reassign ids. Anything paginating on `(created_at, id)` then repeats or skips rows.
3. **Verify against non-empty data, not just a fresh DB.** Apply to a seeded local D1 and assert the row count and `MAX(id)` before and after. A recreate that "applies cleanly" to an empty table proves nothing.

**A fourth rule the CHECK case adds: check for cascade children before trusting the generated order.** `DROP TABLE` performs an implicit DELETE that **fires** foreign-key actions, and `PRAGMA defer_foreign_keys` defers violation *reporting*, not cascade *actions*. `0027_powerful_killraven.sql` (AECI-721) is the worked example of the dangerous case — two levels of cascade below `integrations`, and the generated order would have destroyed 1,697 claims and 1,697 attestations. `0032_mute_gateway.sql` (AECI-906, a `connector_pairs.surface` widening) is the worked example of the safe one: **nothing holds an FK into `connector_pairs`**, its three FKs all point outward, and dropping a child fires nothing on its parents. `0081_daffy_vision.sql` (AECI-1357) is the plainest leaf-drop precedent: a bare `DROP TABLE` of `vendor_plan_pricing`, which nothing referenced, guarded by `migration-0081.spec.ts`. `0082_lying_paper_doll.sql` (AECI-1358, 2026-10-17) is the second: a bare `DROP TABLE` of `vendor_entitlements`. Nothing referenced it, and its three outward FKs (`vendors` CASCADE, `profiles` SET NULL, `vendor_requests` NO ACTION) fire nothing on their parents. `migration-0082.spec.ts` guards it and proves the vendor, grantor, claim and audit rows survive. `0091_smooth_falcon.sql` (AECI-1403, 2026-10-27) is the third: a bare `DROP TABLE` of `plan_inquiries`, with no FK in or out, guarded by `migration-0091.spec.ts`. `0094_drop_plan_interest.sql` (AECI-1397, 2026-10-28) is the first plain `ALTER TABLE … DROP COLUMN`. Neither `plan_interest` column had an index, FK, CHECK or UNIQUE, so SQLite rewrote rows in place and ran no `DROP TABLE`. The SET NULL children (`agreement_acceptances` on both tables, and the `vendor_requests` duplicate self-FK) kept every link. `migration-0094.spec.ts` guards it, and `d1.spec.ts` pins both tables' inbound FKs. The test that decides which case you are in is one query. `apps/api/src/test/d1.spec.ts` runs it as an assertion at **HEAD**, which is the only place it can catch a child added later — `migration-0032.spec.ts` asserts the same thing against the schema as `0032` left it, so it records history and can never fail on a future child:

```sql
SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
  AND m.name NOT LIKE 'sqlite_%'
  AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f WHERE f."table" = '<the table>');
```

**Run that query; do not reuse yesterday's answer.** `connector_pairs` had no cascade children on the morning of 2026-09-13 and had one by the evening: **AECI-891** added `claims.connector_pair_id` with `ON DELETE cascade`, which also puts `attestations` two levels below it. So `0032`'s cheap recreate is not precedent for the next one on that table. AECI-891's own migration, **`0033_solid_nightcrawler.sql`**, is a second `claims` recreate in the dangerous class — roughly **1,872 claims and 1,872 attestations** in production, `attestations` cascading from `claims` — and it carries both through `__carry_*` tables exactly as `0027` does.

**`integrations` gained a second cascade child on 2026-09-18.** AECI-1008's `0043_needy_hobgoblin.sql` added `integration_field_challenges.integration_id` with `ON DELETE CASCADE`. So a recreate of `integrations` now empties that table as well as `claims` → `attestations`. `apps/api/src/test/d1.spec.ts` asserts the child list.

**And a third on 2026-09-22.** AECI-1007's `0045_ambitious_carlie_cooper.sql` added `integration_vendor_links.integration_id`, also `ON DELETE CASCADE`: each endpoint vendor's own listing and docs links. A recreate of `integrations` in drizzle-kit's generated order would delete every one of them, so it needs a carry table like the contests do. The same `d1.spec.ts` list now names three children.

**`profiles` gained a cascade child on 2026-10-01.** AECI-1204's `0055_boring_hardball.sql` added
`notification_preferences.profile_id` with `ON DELETE CASCADE`. A recreate of `profiles` in
drizzle-kit's generated order deletes every row there, which wipes every seat's nudge mute. A
wiped mute does not fail loudly. It starts emailing seats that opted out. Carry the table through
the recreate. `d1.spec.ts` pins the cascade children of `profiles`. Run the query above anyway.
`DATABASE_SCHEMA.md` §9.10, ADR 0038.

**And two more on 2026-10-13.** AECI-1296's `0071_green_lilith.sql` added `profile_details.profile_id`
and `profile_audiences.profile_id`, both `ON DELETE CASCADE`: the "About you" onboarding answers.
A recreate of `profiles` in generated order would delete them all, so carry both tables like
`notification_preferences`. `profile_audiences.audience_id` also cascades from
`taxonomy_audiences`, so a recreate of that table now empties people's audience picks as well as
`product_audiences`. `DATABASE_SCHEMA.md` §7.1a.

**`products` gained a SET NULL child on 2026-10-14, and its null is commercial state.** AECI-1350's
`0073` added `licenses.assigned_product_id` with `ON DELETE SET NULL`. Elsewhere a SET NULL child
loses a pointer or an attribution. Here the null means "this subscription covers no product". A
drizzle-kit recreate of `products` in generated order would unassign every subscription without an
error. After AECI-1355 (the E1.6 switch-over) a product's plan resolves from its assigned subscription,
so that recreate would remove Managed from every product. Carry `licenses.assigned_product_id`
through any `products` recreate. The product-retraction lane does not rely on this SET NULL
either: it NULLs the column explicitly with a `license.unassigned` audit row (AECI-1350). `d1.spec.ts` pins every inbound FK of `products`, SET NULL and
NO ACTION included. `DATABASE_SCHEMA.md` §8.6c.

**`claims` gained a SET NULL child, and `profiles` a fourth cascade child, on 2026-10-29.** AECI-1534's
`0100_claim_threads.sql` added the private row threads (`DATABASE_SCHEMA.md` §8.10). `claim_threads.claim_id`
is `ON DELETE SET NULL`, so a recreate of `claims` in generated order would cut every thread from its row
without an error. `claim_thread_messages` and `claim_thread_reads` both cascade from `claim_threads`, so a
recreate of that table deletes every message. That is why its three CHECKs are hand-written column
constraints, guarded by `migration-0100.spec.ts`. `claim_thread_reads.profile_id` also cascades from
`profiles`. Carry each of these through the matching recreate. `d1.spec.ts` pins all four lists.

**`claims` gained a second cascade child on 2026-11-24.** AECI-2039's `0131_vengeful_texas_twister.sql`
added `claim_owner_answers` (`DATABASE_SCHEMA.md` §5a.2a), a plain `CREATE TABLE`. Its `claim_id` is
`ON DELETE CASCADE`, so a recreate of `claims` now empties it as well as `attestations`. Carry both. It
exists because a fourth `attestations.source` value would have been a CHECK change on `attestations`, which is
this section's dangerous case. `d1.spec.ts` pins the `claims` child list.

**`claims` gained a third cascade child, and a second SET NULL child, on 2026-11-26.** AECI-2139's
`0138_tense_franklin_richards.sql` added `claim_aeci_corrections` (`DATABASE_SCHEMA.md` §5a.2c), a plain
`CREATE TABLE` with two indexes and no CHECK. Its `claim_id` is `ON DELETE CASCADE` and its
`replacement_claim_id` is `ON DELETE SET NULL`, so a recreate of `claims` empties it. Carry it. It exists
because a new `claims.origin` or `attestations.source` value would have been a CHECK change on a cascade
parent. `retract-product` names it behind a table flag (`claimAeciCorrectionsTable`), the 0131 convention for a
table a later migration added. Since AECI-2612 the flag comes from the Drizzle schema, and the CLI's preflight read
proves the tier has the table. `d1.spec.ts` pins the `claims` child list.

**Both edge tables and `claims` gained children on 2026-11-24.** AECI-2042's `0132_brown_banshee.sql`
added `sync_service_pair_contests` (CASCADE from `integrations`, `connector_evidenced_pairs` and `claims`) and
`sync_service_pair_vetoes` (SET NULL from both edge tables, CASCADE from `products`), two plain `CREATE TABLE`s,
and `vetoed_at` on both edge tables, two plain `ADD COLUMN`s (`DATABASE_SCHEMA.md` §5a.2b). A recreate of either
edge table now deletes every report and detaches every veto, so carry both. They exist because a new
`integration_field_challenges.field` value would have been a CHECK change on a cascade child. `d1.spec.ts` pins
all three child lists.

**`products` gained a derived cascade child on 2026-12-06.** AECI-2262's `0148_page_view_product_daily.sql`
added `page_view_product_daily` (`DATABASE_SCHEMA.md` §9.18) and its ledger, two plain `CREATE TABLE`s. Its
`product_id` is `ON DELETE CASCADE`, so a recreate of `products` empties it. Nothing is lost for good: the
rollup is rebuilt from `page_views`. The nightly `traffic-classify` run restores the last 32 days. Older days
come back through the traffic classification backfill, which rebuilds each day it touches.


**`profiles` gained two cascade children, and `products` a third, on 2026-12-09.** AECI-2216's
`0152_my_stack.sql` added My stack (`DATABASE_SCHEMA.md` §7.5): `stack_groups` and `stack_items`, two plain
`CREATE TABLE`s, and two plain `ADD COLUMN`s on `profiles` with no CHECK. Both tables' `profile_id` is
`ON DELETE CASCADE`, and so is `stack_items.product_id`. A recreate of `profiles` or `products` in
generated order would delete every reader's saved list, and nothing rebuilds it. Carry both tables through
either recreate. `stack_items.group_id` cascades from `stack_groups` too. `d1.spec.ts` pins the `profiles`
and `products` child lists.

**`products` and `vendors` gained SET NULL children on 2026-12-15.** AECI-936's
`0161_search_console_tables.sql` added four plain `CREATE TABLE`s (`DATABASE_SCHEMA.md` §9.20 to §9.23).
Three of them carry `product_id`, `pair_product_a_id`, `pair_product_b_id` and `vendor_id`, all
`ON DELETE SET NULL`. A recreate of `products` or `vendors` in generated order keeps every row and NULLs
those columns. The rows are the only copy of what Google and Bing reported, so that matters, but the URL
stays and `lib/search-console-url-entity.ts` can fill the columns again. Re-resolve them after any recreate
of either parent. `d1.spec.ts` pins the `products` list and the clause on each table.
`0162_search_console_window_pulls.sql` added one more plain `CREATE TABLE`, the window ledger
(`DATABASE_SCHEMA.md` §9.24). It has no foreign key, so no recreate reaches it.
`0163_outbound_click_daily.sql` added two plain `CREATE TABLE`s, `outbound_click_daily` and its day ledger
`outbound_click_pulls` (`DATABASE_SCHEMA.md` §9.25 and §9.26, AECI-940). `outbound_click_daily` carries
`product_id`, `pair_product_a_id`, `pair_product_b_id`, `vendor_id` and `owner_vendor_id`, all
`ON DELETE SET NULL`, so a recreate of `products` or `vendors` in generated order keeps every row and NULLs
those columns. The raw `source_key` and `owner_key` columns survive, so the ids can be filled again. The ledger
has no foreign key. `d1.spec.ts` pins the clause.
**The contest table itself was rebuilt on 2026-09-23, safely.** AECI-1092's `0050_rainy_puma.sql` rebuilt `integration_field_challenges` to give it a second, nullable anchor (`evidenced_pair_id`) and a sum-form exactly-one CHECK. That is `0032`'s safe case: nothing holds an FK into the contest table, so its DROP fires nothing. The generated file still needed four hand edits: the D1 pragma, an explicit-column copy (the generated `INSERT … SELECT` read the new column from the old table), and the two column-level protest CHECKs from `0047`, which drizzle-kit cannot see and dropped. The copy also carries AECI-989's `owner_seat_lapsed_at` (main's `0048`) on both sides, so a stamped contest keeps its stamp. `src/test/migration-0050.spec.ts` guards all of it, and `d1.spec.ts` now pins the contest table's empty child list. The rebuild also made the contest table a leaf cascade child of `connector_evidenced_pairs`, so the next recreate of that table must carry contests as well as `claims` → `attestations`. `d1.spec.ts` pins that list too.

**`reviews` gained its first cascade child on 2026-10-02.** AECI-1175's `0058_last_typhoid_mary.sql` added `review_responses.review_id` with `ON DELETE CASCADE`, for vendor replies to reviews. The next recreate of `reviews` in drizzle-kit's generated order would delete every reply, so it needs a carry table. `d1.spec.ts` pins the list, and pins `review_responses` itself as childless.

**`reviews` gained a second cascade child on 2026-11-06.** AECI-1613's `0108_melted_landau.sql` added `review_updates.review_id` with `ON DELETE CASCADE`, for reviewer updates to published reviews. So a recreate of `reviews` must now carry both `review_responses` and `review_updates` through carry tables, or it deletes every reply and every update. `0108` itself is a pure `CREATE TABLE`, and its status CHECK is a hand-written column constraint, the AECI-1005 pattern below, guarded by `migration-0108.spec.ts`. `d1.spec.ts` pins the two-child list, and pins `review_updates` as childless.

**`reviews` was rebuilt for the first time on 2026-11-09, with both children carried.** AECI-1643's `0109_curvy_richard_fisk.sql` widens `reviews_status_check` to admit `removed` and adds `removed_at` and `removal_reason`. It is the dangerous class, one level deep: the generated order keeps every review and deletes every reply and every update (measured in `migration-0109.spec.ts`, not assumed). The committed file follows `0033`: carry `reviews`, `review_responses` and `review_updates` into `__carry_*` tables, empty both children explicitly, drop and create `reviews`, restore all three with explicit column lists, drop the carries. It has two more hand edits. The generated `INSERT … SELECT` read the two new columns from the old table, and the generated table silently dropped `verified_work_email`, which `0096` stopped declaring but whose phase-two drop (AECI-1533) had not shipped. `0109` carries that column verbatim. AECI-1533 later dropped it in `0157` as a plain `DROP COLUMN`. Earlier text here said `reviews` was rebuilt in `0027`. It was not: `0027` rebuilt `integrations`. `migration-0109.spec.ts` asserts conservation of all three tables on seeded data, the widened CHECK, the unchanged unique index, both cascades and both hand-written child CHECKs.

**`reviews` was rebuilt a second time on 2026-12-03, on the `0109` recipe.** AECI-2339's `0146_mixed_squirrel_girl.sql` widens `reviews_status_check` to admit `withdrawn` and adds `withdrawn_at` and `withdrawal_note`, for a withdrawal at the reviewer's request (ruling 83). The risk is the same as `0109`: the generated order keeps every review and deletes every reply and every update. The committed file carries `reviews`, `review_responses` and `review_updates` through `__carry_*` tables, empties both children, drops and creates `reviews`, restores all three with explicit column lists and drops the carries. The two new columns restore as `NULL`. `verified_work_email` is carried verbatim, because its drop (AECI-1533) had still not shipped. It shipped later as `0157`. `migration-0146.spec.ts` is `migration-0109.spec.ts` moved forward. It asserts conservation of all three tables, that the generated order is the hazard, that `withdrawn` is accepted and an unknown status is refused, that the unique index still ignores only `archived`, and that both cascades and both child CHECKs survive.

**The alternative to a CHECK recreate: a hand-written COLUMN constraint on an added column (AECI-1005).** `0044_slippery_edwin_jarvis.sql` adds `integrations.claimed_at`, `origin` and `retired_at` as three plain `ADD COLUMN`s, and `origin` needed a closed vocabulary (`'aeci' | 'vendor'`). SQLite accepts a `CHECK` on `ALTER TABLE … ADD COLUMN` and verifies it against existing rows, so the constraint went into the migration by hand as `origin text DEFAULT 'aeci' NOT NULL CONSTRAINT "integrations_origin_check" CHECK (…)`. It is **deliberately absent from `schema.ts`**: a table-level `check()` there is what makes drizzle-kit render a recreate, and a recreate of `integrations` is the dangerous class above. Two costs come with it. drizzle-kit cannot see the constraint, so its snapshot does not record it; and the next recreate of `integrations` that drizzle-kit generates from `schema.ts` would silently drop it. `src/test/migration-0044.spec.ts` asserts the constraint is still in the live DDL, so that drop fails CI instead of shipping. Use this pattern for a new closed-vocabulary column on a table with cascade children; it does not help with narrowing a CHECK that already exists. **AECI-1046 used it a second time**: `0046_absurd_ozymandias.sql` adds `integrations.retired_by text CONSTRAINT "integrations_retired_by_check" CHECK ("retired_by" IN ('owner', 'aeci'))`. A NULL passes the CHECK, so existing rows need no value, and no backfill was written. `src/test/migration-0046.spec.ts` asserts both hand-written constraints are in the live DDL. **AECI-1088 used it on a second table**: `0049_majestic_mentallo.sql` adds the same four ownership columns to `connector_evidenced_pairs`, a cascade parent of `claims` and, through them, of `attestations`. It is four plain `ADD COLUMN`s, with `origin` carrying `CONSTRAINT "connector_evidenced_pairs_origin_check"` and `retired_by` carrying `CONSTRAINT "connector_evidenced_pairs_retired_by_check"`, both by hand and neither in `schema.ts`. drizzle-kit emitted no recreate for it. `src/test/migration-0049.spec.ts` is the tripwire: it asserts the file is four `ADD COLUMN`s, that a seeded pair keeps its claim and attestation across the migration, and that both constraints are in the live DDL.

**A fifth rule, from the third one of these: a loud failure can hide a quiet one.** `0034_sloppy_dakota_north.sql` (AECI-921, the `integrations.direction` CHECK moving to `a_to_b | b_to_a | both`) is the second recreate of `integrations` and sits in the same dangerous class as `0027` — same table, same two-level `integrations` → `claims` → `attestations` cascade. What is new is the failure ordering, measured 2026-09-14:

| What you apply | Result |
| -- | -- |
| the generated file, unedited | **aborts** on `integrations_direction_check` — the copy's straight `SELECT "direction"` carries `one-way` into a CHECK that no longer admits it. Nothing lost. |
| the generated file with only the backfill `CASE` added | applies clean, `integrations` keeps every row, **`claims` and `attestations` are emptied** |

So the abort is not the hazard. It is a tripwire in front of the hazard, and the obvious repair — drop the `CASE` into the generated `INSERT` and move on — is the one that steps over it. Two corollaries: a CHECK change that also needs a value backfill will always fail loudly on non-empty data first, so never read that abort as "the recreate is safe once the data is fixed"; and an empty database hides both halves, which is rule 3 again. `apps/api/src/test/migration-0034.spec.ts` guards the committed order by conservation.

Splitting the work into two migrations — one additive (`ADD COLUMN`s, trivially safe) and one destructive (the recreate) — also keeps drizzle-kit from prompting for add-vs-rename disambiguation, which needs a TTY it does not have under `pnpm`.

#### Operating notes (moved from CLAUDE.md, 2026-09-23)

- **`0027_powerful_killraven.sql`'s statement order is a data-loss control.** The `integrations` → `claims` → `attestations` cascade is two levels deep, and `PRAGMA defer_foreign_keys` does not defer cascade actions. Regenerating that file destroys 1,697 claims and 1,697 attestations.
- **`src/test/migration-0027.spec.ts` is what catches a regenerated `0027`, with one limit.** It applies the committed order and asserts conservation. It does not itself reproduce the generated order.
- **`0033_solid_nightcrawler.sql` (AECI-891) showed the loss is asymmetric.** Measured there, the generated order destroys every `attestations` row and zero claims, because claims are copied to `__new_claims` before the drop. That is what makes the loss quiet: the table you changed looks intact.
- **`0033` voided `0032`'s all-clear.** `connector_pairs` now has a cascade child, so the next recreate of that table is two levels deep. The guard that watches for new children lives in `apps/api/src/test/d1.spec.ts`, not in `migration-0032.spec.ts`, whose assertion is pinned to a pre-`0033` schema and can never fail.

### 3.4 Idempotency where cheap

Prefer `CREATE INDEX IF NOT EXISTS`, `DROP POLICY IF EXISTS ... CREATE POLICY ...`, `CREATE OR REPLACE FUNCTION`. Postgres migrations don't *have* to be idempotent (the migration system tracks what ran), but idempotent SQL is easier to recover from when something goes wrong mid-apply.

### 3.5 (removed) Keep `schema.prisma` in sync

No longer applies. Prisma was removed entirely (AECI-278): there is no `apps/api/prisma/schema.prisma`, no `pnpm db:pull`, and no `docs/prisma.md`. The app database's schema source of truth is the Drizzle schema (`apps/api/src/db/schema.ts`), with drift gated by `drift-check.yml`. See [§0](#0-postgres--drizzle-the-workflow).

---

## 4. Local test loop (auth-only Supabase project)

The **app-DB** local loop is §0 (Postgres + Drizzle). This section covers the **auth-only**
Supabase project (`supabase/migrations/`) — it holds no application tables (those live
in the app database, ADR 0016, ADR 0065); its local stack issues real GoTrue tokens + a JWKS endpoint for the
auth integration spec.

```bash
# One-time: start local stack (Postgres + GoTrue + PostgREST + Storage + Studio)
pnpm db:start

# Create a new auth migration file
pnpm db:new add_auth_profile_trigger

# Open the new file under supabase/migrations/, write the SQL.

# Reset local DB to a clean state, apply ALL auth migrations + seed.sql
# (the auth-only baseline carries no GRANT/RLS surface — see §5)
pnpm db:reset

# Smoke-test the auth/JWKS integration spec against the now-baselined local stack
pnpm --filter @aeci/api test:integration
```

A migration is "ready" when `pnpm db:reset` applies it without errors *from scratch* (not just on top of the previous state), and the integration suite still passes.

---

## 5. RLS and the `public` schema

As of AECI-87, the **entire** PostgREST authorization surface lives in
`supabase/migrations/`, so `supabase db push` / `db reset` apply it to every
environment — there is no separate apply step:

- **`20260525064254_capture_rls_auto_enable.sql`** owns the `ensure_rls` event trigger and `public.rls_auto_enable()` function — they make every newly-created public table RLS-enabled by default.
- **`20260602051513_rls_grants_and_policies.sql`** owns the policy bodies, the PostgREST GRANTs, and the `public.is_admin()` / `public.is_active_user()` helpers. It is idempotent (`DROP POLICY IF EXISTS` + `CREATE POLICY`, `CREATE OR REPLACE FUNCTION`, idempotent REVOKE/GRANT).

This GRANT/RLS surface, and its `scripts/verify-rls.sql` verifier, were **removed with the
Postgres-app-DB decommission (AECI-278)** — the app tables live in the app database, which has no
PostgREST/GRANT/RLS, and the GRANT/RLS migrations were archived under
`supabase/archive/migrations/`. The historical three-layer model is in `docs/AUTH_AND_RLS.md`
§1 (§§5–6 there are flagged historical). App-table authorization is now app-layer only
(ADR 0016 §4).

---

## 6. Commit + PR rules

Single PR contains:

- The migration file(s) under `supabase/migrations/` (auth-only, for the Supabase Auth project).
- Any corresponding update to `docs/DATABASE_SCHEMA.md` (the source of truth for table inventory and column intent).

(The former GRANT/RLS-migration and `schema.prisma`-sync requirements no longer apply — Postgres GRANT/RLS and Prisma were removed in AECI-278.)

PR review verifies these are all aligned. CI applies the migration to staging at merge-to-main; production application requires a separate approval (see `docs/CICD_PLAN.md` §5 — wiring deferred to AECI-71).

---

## 7. What does not belong in a migration

- **Seed data**: for the app DB, the local Postgres seed SQL under `apps/api/seed/` (applied via `pnpm db:seed:local`, which also runs the grant scripts, AECI-765). (`supabase/seed.sql` is now Supabase-Auth-project-local only.)
- **Reference data** (applied to *all* environments): the taxonomy vocabulary lives in `apps/api/seed/taxonomy.sql`, the Stage 1.5 `data_object` vocabulary in `apps/api/seed/data-objects.sql`, and the `trade` vocabulary in `apps/api/seed/trades.sql` (all idempotent upserts). Locally they apply via `pnpm db:seed:taxonomy:local` / `pnpm db:seed:data-objects:local` / `pnpm db:seed:trades:local`. On deploy and promote, `apps/api/scripts/pg-migrate.ts --apply` runs each seed in its own transaction after the migrations (AECI-2633). See ADR 0008.
- **Curator-managed data**: vendors, products, integrations, reviews come in via `POST /api/promote` (`docs/DATABASE_SCHEMA.md` §13).
- **One-off backfills**: write a script (`apps/api/scripts/<name>.ts`), run it explicitly per environment. Keep migrations declarative.
- **RLS policies**: see §5.

---

## 8. CI / CD

For the **app database** this is the live story, not this legacy section. CI applies migrations with `apps/api/scripts/pg-migrate.ts` on merge to `main` (**staging**, in the `deploy-staging` job), on a `refresh-staging` dispatch (**staging**), on demo promote (**demo**) and on prod approval (**production**). The per-path table is §0.2. See [§0](#0-postgres--drizzle-the-workflow) and `docs/CICD_PLAN.md` §5.

The legacy `supabase db push` flow described here applied to the Postgres app schema and is retired (AECI-278). Any remaining Supabase **Auth** baseline reconciliation is the manual `supabase migration repair` decommission step (§10), not a CI auto-apply.

---

## 9. Connection URLs

The former two-URL split (`DATABASE_URL` / `DIRECT_URL`) is **gone** — Prisma Accelerate was retired and Prisma removed entirely (AECI-278). The API Worker reaches the app database through its `HYPERDRIVE` binding (`env.HYPERDRIVE.connectionString`). There is no `prisma://` URL and no `DATABASE_URL`. Ops scripts and the migration runner connect directly with `AECI_PG_URL_<TIER>_<ROLE>` (`apps/api/scripts/lib/pg-script.ts`). Those strings are never printed. See `docs/DATABASE_SCHEMA.md` §1a.

For the retained **Supabase Auth** project, the Supabase CLI (when used for the auth-only baseline / `migration repair`) authenticates via the linked project; its link state lives under `supabase/.temp/` and is gitignored.

---

## 10. Common pitfalls

- **Editing a migration after merge.** Never. Write a new forward migration.
- **Reaching for Prisma / `schema.prisma` / `pnpm db:pull`.** Gone (AECI-278). The app schema is the Drizzle schema (`apps/api/src/db/schema.ts`); run `pnpm --filter @aeci/api db:generate` after editing it and commit the generated `apps/api/migrations-pg/*`. See [§0](#0-postgres--drizzle-the-workflow).
- **Running `supabase migration repair`.** For the shared Supabase **Auth** project, reconciling its live migration history with the new auth-only baseline is a deliberate, coordinated decommission step (AECI-278) — don't repair against the shared project ad hoc.
