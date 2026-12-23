# ADR 0065: App database on PlanetScale Postgres through Hyperdrive

- Status: **Proposed.** Nothing is built on main. Phase 1 ran on the branch `chris-walton-wbs/d1-to-planetscale-pg-prep`. The phase 2 flip is drafted on `chris-walton-wbs/pg-flip-draft`, which is not merged and not live. Production still runs on D1. The record moves to Accepted only at the go or no-go ruling (AECI-2600), after the spikes and the legal check.
- Date: 2026-12-21. Amended 2026-12-23 (AECI-2638): §2 records the design as built on the flip draft, and §7 records the results so far.
- Issue: AECI-2595 (this record). Epic AECI-2594, children AECI-2595 to AECI-2650.
- Rulings: Chris, 2026-12-21: plan a move off D1; PlanetScale Postgres is the pick; no HA until revenue; "no AWS or Google" means not buying from them directly, a vendor hosted there is fine; all work stays off main until he says so; production go-live is not before 2027-01-10.
- Supersedes at acceptance: ADR 0016, for the database path only. Supabase Auth (ADR 0015) is unchanged.
- Amends at acceptance: ADR 0021, ADR 0022, ADR 0023, ADR 0060 (see §8).
- Relates to: ADR 0026 (rate limits), ADR 0041 (page-view store); AECI-2256 (the crawler-burst epic), AECI-2263 (a second D1 database, overtaken by this record); `docs/migrations.md` §0; `docs/CICD_PLAN.md` §10a; `docs/LEGAL_IMPACT_REVIEW.md` §2.

## 1. Context

ADR 0016 moved the app database from Supabase Postgres to Cloudflare D1 in June 2026. The reasons were read latency and one less vendor. D1 has since cost us more than it saved.

### 1.1 The problems D1 caused or is suspected of

The repo records 17 problems since August 2026. Six were stalls or overloads in the last eight weeks: rows 9, 11 and 12 are stalls, rows 13, 14 and 16 are overloads.

| # | Date | Issue | What happened | D1's part |
|---|---|---|---|---|
| 1 | 2026-08-13 | AECI-580 | A `UNION ALL` of about 28 counts passed tests, then returned 500 on D1. D1 allows 5 compound-SELECT terms. The test harness allows 500 | D1 limit |
| 2 | 2026-08-13 | AECI-581 | Ops scripts reported 0 rows written after an upsert. D1 does not fill `meta.changes` for an upsert | D1 |
| 3 | 2026-08-14 | AECI-603, AECI-616 | Generated migrations would have deleted data. A drizzle-kit table rebuild met D1's missing `PRAGMA foreign_keys` | drizzle-kit SQLite on D1 |
| 4 | 2026-08-31 | AECI-721 | A table rebuild deleted every claim and attestation in a test copy. Production holds 1,697 of each. `DROP TABLE` fires `ON DELETE CASCADE` | SQLite on D1 |
| 5 | 2026-08 | AECI-302 | `inArray` lists that grow with data could fail. D1 allows far fewer bound parameters | D1 limit |
| 6 | 2026-08-27 | AECI-666, AECI-667 | Requests hung with no error. Unread fetch bodies used up the connection slots | Workers runtime, not D1 |
| 7 | 2026-10-04 to 05 | AECI-839 | Production D1 was created in APAC and had to move to ENAM. D1 fixes the region at creation | D1 |
| 8 | 2026-10-08 to 12 | AECI-839 | Replicas made p95 worse after 10 s idle. Asia paid about 850 ms per round trip for 2 to 9 ms of SQL | Partly D1 |
| 9 | 2026-10-28 09:36 | none filed | 11 requests waited up to 141 s | Suspected |
| 10 | 2026-10-28 04:00 | none filed | Page-view latency jumped during a Cloudflare network incident in Ashburn | Cloudflare network, not D1 |
| 11 | 2026-11-03 03:31 | none filed | Requests hung up to 102 s. D1 showed 0 queries for 2 minutes | Suspected |
| 12 | 2026-11-11 16:55 | AECI-1686 | Catalog reads waited 18 to 37 s, then released in the same millisecond. Cloudflare said requests could not reach the primary (case 02428986) | D1 |
| 13 | 2026-11-26 | AECI-2225 | The admin traffic filters ran 9 reads at once and failed on demo with `D1 DB is overloaded` | D1 |
| 14 | 2026-11-27 | AECI-2253 | A crawler swarm overloaded production D1: 222 API 5xx, 444 page views lost, about 200 real pages served as 404. D1 runs one query at a time per database | Our query cost, D1's ceiling |
| 15 | 2026-11-26 | AECI-1971 | A retention prune passed 87 tests and failed on D1. D1 caps expression depth at 100 | D1 limit |
| 16 | 2026-12-17 to 18 | AECI-2582 | The nightly rollup died with `D1 DB is overloaded`. 32 back-to-back batches used the 10-second budget | D1 |
| 17 | standing | none | D1 restores only 30 days back (Time Travel) | Platform limit |

AECI-2587 (detail-page reads wait 2.5 to 7.5 s while each query runs in under 40 ms) is a related open defect, not a row above.

### 1.2 What the move must keep

- Every domain write keeps its `audit_log` row in the same atomic unit (ADR 0022).
- The `promote_jobs` ledger insert stays the first statement of the promote unit (ADR 0021).
- Case never decides an alphabetical order, and ids, slugs and timestamps order by byte (`docs/API_CONTRACTS.md` §3.2).
- The Worker guard stays the only authorization layer (`docs/AUTH_AND_RLS.md`).
- Every `/legal/*` sentence stays true, including "deleted data remains in our database backups for up to 30 days".

### 1.3 Size of the move, measured 2026-12-21

| Item | Count |
|---|---|
| Tables | 114 |
| `db.batch` call sites | about 250 in about 150 files |
| Abort sentinels inside batches | 114 in 65 files |
| SQLite error-text matchers | 37 in 27 files |
| `sql` template lines | 1,057 |
| SQLite-only tokens in shipped API string literals (AECI-2601 allowlist) | 359 in 93 files |
| Specs on the SQLite test harness | 415 of 599 |
| SQLite migrations to archive | 164 |
| Ops scripts in use that call `wrangler d1` | 17 |
| Doc lines naming D1 or SQLite | 2,564 in 228 files |

Main moves fast. In 30 days the schema grew from 91 to 114 tables and `sql` lines from 645 to 1,057. Each child issue re-measures its counts in its first step.

## 2. Decision

Items marked **as built** describe the flip draft branch (`chris-walton-wbs/pg-flip-draft`, AECI-2619 to AECI-2637). Items marked **open** wait for a ruling or a spike. Everything else is the plan of 2026-12-21.

### 2.1 Target

1. **PlanetScale Postgres** in AWS us-east-1, bought through the Cloudflare dashboard and billed on the Cloudflare invoice. The production API Worker is already placed at `aws:us-east-1`.
2. **One single-node cluster for production.** Start at PS-5 or PS-10. The size is recorded at the go ruling.
3. **One single-node cluster shared by staging and demo**, one database each. This is a proposal for Chris to rule on. Separate clusters cost 5 dollars more a month.
4. **No HA until revenue.** HA means a standby copy with automatic failover. It is turned on from the dashboard when the first paid invoice lands. Until then a primary failure is recovered by a point-in-time restore and a Hyperdrive repoint (§5, risk 7).
5. **Hyperdrive** is the only path from a Worker to the database. Query caching is off (`--caching-disabled`), because writes never invalidate it.
6. **Drizzle stays on its stable release**, with `drizzle-orm/node-postgres` and the `pg` driver (8.16.3 or later, under `nodejs_compat`). Postgres.js is not supported over Hyperdrive with Drizzle.
7. **Supabase stays for Auth only.** Moving auth is a separate project.
8. **Expected bill: 10 to 15 dollars a month.** Production PS-5 or PS-10 at 5 or 10 dollars, the shared non-production cluster at 5 dollars. Hyperdrive, storage under 10 GB, backups and egress cost nothing at our size.

### 2.2 Schema rulings

1. Timestamps stay ISO-8601 `text`, so serializers and the wire format do not change. `legal_versions.effective_at` holds epoch milliseconds and becomes `bigint`.
2. JSON-mode columns become `jsonb`, except a column whose text is hashed or compared byte for byte. That one stays `json`, because `jsonb` reorders keys.
3. Boolean-mode integers become `boolean`. `real` becomes `double precision`.
4. Autoincrement keys become integer identity columns.
5. Each database is created with a byte-order locale, so ids, slugs and timestamps order as they do today. Case-insensitive ordering stays in `apps/api/src/lib/collation.ts`, as `lower(col)`. **Open:** the locale is libc `LOCALE 'C'` or the built-in `C.UTF-8`, pending PlanetScale's answer (AECI-2596, §5.1). **As built:** the one setting is `AECI_PG_LOCALE` in `apps/api/src/db/pg-locale.ts`. It takes either value. Tooling defaults to `C` as a provisional test-only value. No column carries a `COLLATE` clause, and no test asserts non-ASCII case folding.
6. Every nullable sort states its NULL order, because SQLite sorts NULL first ascending and Postgres sorts it last.
7. Postgres starts from one baseline migration generated from the Postgres schema. The 164 SQLite migrations are archived read-only.

**As built (AECI-2619).** `apps/api/src/db/schema.ts` is on `drizzle-orm/pg-core`, 114 tables. The baseline is `apps/api/migrations-pg/0000_baseline.sql`. It also creates the VOLATILE plpgsql function `aeci_abort`, which raises SQLSTATE `AE001`. The SQLite migrations sit in `apps/api/migrations-sqlite-archive/` without their snapshots. Choices the build made:

- `promote_jobs.result` stays `json`, because its envelope is replayed byte for byte. Other JSON-mode columns are `jsonb`.
- `bigint` columns: `legal_versions.effective_at`, the three ASN columns, `product_versions.sort_key` and `ownership_sync_deliveries.record_version`. Each holds values past 2^31.
- Ten foreign keys and three composite primary keys get short explicit names under the 63-byte limit.
- The two boolean partial indexes compare with `true`. The three anchor CHECKs use `num_nonnulls(...) = 1`.
- `scripts/pg-baseline-check.ts` applies the migrations to an empty embedded Postgres, and the drift check runs it.
- The three `slug_redirects` rows that only the SQLite migrations 0039 and 0112 wrote now live in `seed/taxonomy.sql`.

### 2.3 Atomic writes

1. **`runBatch(db, stmts)` replaces `db.batch`.** It lives in `apps/api/src/db/batch.ts`. On D1 it passes straight through to `db.batch`. On Postgres it runs the statements in order inside one SERIALIZABLE transaction and returns the results by index.
2. **SERIALIZABLE, with retry.** D1 runs one write at a time, so check-then-write guards such as the live-license check and the ADR 0035 twin guard were safe for free. On Postgres they are safe only under SERIALIZABLE. `runBatch` retries the whole unit up to 3 times on SQLSTATE 40001 or 40P01.
3. **Abort sentinels become abort helpers.** Today a batch aborts by evaluating `json()` over an invalid token, and the caller matches the SQLite error text. The helpers in `apps/api/src/db/batch.ts` (`abortIf`, `abortIfNoChange` and their kin, AECI-2604) raise a named abort on either engine, and one `isAbortError` detector reads it.
4. **One error classifier** replaces SQLite error-text matching. It maps a unique, foreign-key, check or not-null failure to one shape, from SQLite text on D1 and from SQLSTATE on Postgres.
5. **Every domain write keeps its `audit_log` row in the same transaction.** ADR 0022 holds.
6. **The `promote_jobs` ledger insert stays the first statement of the promote transaction.** A replay trips the primary key, and the recorded result is returned. ADR 0021 holds.

**As built (AECI-2621).**

- `runBatch` has only the Postgres body. It sends `BEGIN ISOLATION LEVEL SERIALIZABLE`, runs the statements in order, and commits. On 40001 or 40P01 it runs the whole batch again, up to 3 retries after the first attempt.
- The abort helpers call `aeci_abort(token)`, which raises `AE001` with the guard token in the message. The row-count guards check `rowCount` in JS.
- `isAbortError` reads the SQLSTATE down the error's cause chain. It keeps the D1 rule that any abort matches any token. Five race detectors used to pass message text. They now pass the error, so a guard with another token is a 409 again, not a 500.
- `apps/api/src/db/errors.ts` reads SQLSTATE in `readLink()`: 23505 with the constraint name, 23503, 23514 and 23502.
- The transient-error classifier reads Postgres SQLSTATEs, for example 53300 "too many clients". The D1 "overloaded" text is no longer transient.

### 2.4 The dialect module

`apps/api/src/db/dialect.ts` holds every SQL construct that differs between SQLite and Postgres: JSON functions, dates, `group_concat`, comparisons, `LIKE`, `changes()`, table introspection and random values. Code outside it may not use a SQLite-only token. The lint ratchet from AECI-2601 enforces that, and its allowlist only shrinks.

**As built (AECI-2621).** The module holds Postgres bodies only. The ratchet (`check-sqlite-only-sql.mjs`) now bans every SQLite-only token outright, with no allowlist, and also bans `INDEXED BY`. Ports the lane found:

- Case-insensitive `LIKE` is `ILIKE`. Case folding is `lower()`.
- Scalar two-argument `min` and `max` go through `scalarMin`, `scalarMax` or `GREATEST`.
- An `INSERT ... SELECT` into an identity column draws `nextval`, because Postgres refuses NULL there.
- An endpoint read with OR'd `IN (subquery)` legs becomes `col = ANY (ARRAY(subquery))`, so each leg seeks its index (`docs/STAGE_1_5_SPEC.md` §14.8).
- D1 planner hints are gone: the unary plus on `mechanism_kind` and `INDEXED BY`.
- JSON true reads as the text `'true'`, not 1. Erasure clears an audit name with a JSON null and skips a JSON scalar.

### 2.5 Client

1. One `pg` client per invocation, created on first use, cached on the request context, and closed after background work ends. Never a pool, and never a client at global scope.
2. `count` and `sum` results parse to numbers in the client, because `pg` returns `bigint` and `numeric` as strings.
3. The write freeze (AECI-2618) is enforced in the client. A frozen tier refuses every write with `WRITE_FROZEN`, mapped to 503. On D1 the check sits in a wrapper around the binding that `getDb` hands Drizzle (`apps/api/src/db/write-freeze-guard.ts`). The switch is the `ops:write-freeze` key in `TAXONOMY_KV` (`docs/runbooks/write-freeze.md`).
4. Lint bans `pg` and `drizzle-orm/node-postgres` until this record is Accepted.

**As built (AECI-2620, AECI-2621).**

- `getDb` builds the client from `env.HYPERDRIVE.connectionString`. `withDbInvocation` scopes one lazy connection per invocation and closes it after `waitUntil` work settles. The four wrangler env blocks bind `HYPERDRIVE` with fake placeholder ids and turn on `nodejs_compat`.
- The wrapper in `apps/api/src/db/pg-client.ts` runs statements one at a time. Whether Hyperdrive passes pipelined queries is still open (§5.1).
- The client sets a 50-second `statement_timeout`, under Hyperdrive's 60-second limit. AECI-2597 must confirm Hyperdrive passes it through.
- All `int8` and `numeric` values parse to JS numbers, not only `count` and `sum`. `json` and `jsonb` come back as text for Drizzle to parse.
- The client strips U+0000 from string parameters.
- The write freeze check runs in the `pg` client, before any write, inside or outside `runBatch`. The check and the queue entry happen in one synchronous step, so a write cannot slip in while the check is pending.
- On the flip branch, lint allows `pg` and `drizzle-orm/node-postgres` and bans the D1 and SQLite drivers. Ops scripts under `scripts/` may also read `AECI_PG_URL_*` names. Lint refuses those names everywhere else.

### 2.6 What stays during the move

1. D1 limit workarounds stay in place until phase 4. They are harmless on Postgres.
2. The D1 query log, the Sessions API wiring and the bookmark header stay until the flip removes them.

**As built (AECI-2620).** The flip draft removes `withSession`, `bookmark-middleware.ts` and the promote bookmark plumbing. The limit workarounds (parameter chunking, `jsonEach`, compound-SELECT splits) are still in code for phase 4 (AECI-2648).

### 2.7 Where the work lives

1. **Nothing goes to main until Chris says so.** Preparation runs on `chris-walton-wbs/d1-to-planetscale-pg-prep`, which is rebased onto `origin/main` every hour. When main changes the schema, the affected child issues are re-measured and updated.
2. Spike code never merges.
3. **Production go-live is not before 2027-01-10**, even if the build is finished sooner. The production write freeze cannot start before that date.

### 2.8 Tooling as built on the flip draft

| Area | As built | Issue |
|---|---|---|
| Test harness | A vitest `globalSetup` (`src/test/pg-global-setup.ts`) starts one embedded Postgres, or uses `AECI_TEST_PG_URL`. It builds a template database from `migrations-pg`. Each worker slot clones it once. `makeTestDb()` keeps its async API and signature. It deletes every row in reverse foreign-key order, resets identity sequences, and returns a production client. A spec that changes the schema gets a fresh clone. Race helpers go through `racingFactory` and `$client.exclusive`. A detached watchdog stops the server if vitest dies | AECI-2623, AECI-2624 |
| Migration specs | The 67 SQLite `migration-NNNN.spec.ts` files are deleted. `src/test/pg-migrations.spec.ts` runs `migrations-pg` through the runner on an empty database | AECI-2629 |
| Local dev | `dev:agent` and `dev:conductor` start one shared embedded Postgres server on demand and one database per workspace. Archiving a workspace drops its database (`scripts/conductor-archive.sh`) | AECI-2631 |
| Seeds | All 18 seed files are Postgres SQL and apply twice with no change. `seed-local`, `grant-local-admin` and `grant-local-vendor` run in one transaction | AECI-2630 |
| CI | `.github/actions/local-postgres` replaces `local-d1`. It starts `postgres:18`, creates the database under `AECI_PG_LOCALE`, and applies the baseline and seeds | AECI-2632 |
| Migration runner | `pnpm db:migrate:pg` (`apps/api/scripts/pg-migrate.ts`) replaces `d1-apply-migrations.sh` on the four deploy lanes. It connects as the migrator role, takes a session advisory lock, applies pending migrations, then upserts taxonomy, data objects and trades. Dry run by default. `--check` exits 3 when anything is pending | AECI-2633 |
| Ops scripts | `apps/api/scripts/lib/pg-script.ts` turns a tier and a role into a direct connection from `AECI_PG_URL_<TIER>_<ROLE>`. Roles are app, migrator and readonly. Production is refused without `--allow-production`. The ops scripts in use and the live `scripts/ops/` backfills are ported. The dated one-off folders are marked historical | AECI-2636 |
| Datatool | `apps/datatool` is deleted. `ops:tier-copy` copies a tier onto staging or demo with `pg_dump` and one `psql` transaction. Production is never a destination. `stack_*` rows are never copied, and log tables arrive empty. `ops:prune-integrations` and `ops:algolia-full-reindex` replace the other routes | AECI-2637 |
| Catalog agent | `apps/agent` reads through its own read-only Hyperdrive binding | AECI-2637 |
| Observability | `/api/health` probes Postgres with a 5-second bound and writes no query log on success. The admin system page reads size and row estimates from Postgres. The weekly `d1-insights` cron becomes `query-cost`, a `pg_stat_statements` watch with a provisional budget of 1,000 blocks per call. The public read plan check runs Postgres `EXPLAIN` | AECI-2635 |
| Retention floor | The 30-day floor in `lib/retention-prune.ts` stays, re-pointed from D1 Time Travel to a typo guard | AECI-2635 |
| Loader | `pnpm ops:pg-load` reads a `wrangler d1 export` and loads it with preflight, load and verify steps. A synthetic 170 MB export loads in 7.1 s locally | AECI-2641 |
| Runbooks | Drafted: `docs/runbooks/postgres-cutover.md`, `postgres-restore-repoint.md`, `d1-break-glass.md`, `write-freeze.md`. `api-manual-deploy.sh` accepts a fix from the last D1 tag through `AECI_BREAK_GLASS_TAG` | AECI-2618, AECI-2643 to AECI-2645 |

## 3. Phasing and the go or no-go gate

1. **Phase 0, the gate.** This record (AECI-2595), the test cluster (AECI-2596, Chris buys it), two spikes (AECI-2597, AECI-2598), the legal check (AECI-2599, Chris), and the go or no-go ruling (AECI-2600). If a spike hits a blocker, the move is shelved, not shipped.
2. **Phase 1, prepare while still on D1** (AECI-2601 to AECI-2618). Every SQLite-specific construct moves behind one module. Every change is behaviour-neutral unless its issue says otherwise. On the epic branch, not main.
3. **Phase 2, the flip** (AECI-2619 to AECI-2640). Swap the schema, client, dialect module, test harness, tooling and docs. The build is proven on a separate deploy (AECI-2644) before it merges anywhere.
4. **Phase 3, cutover** (AECI-2641 to AECI-2647). Staging first, then demo as the rehearsal, then production in a write freeze on or after 2027-01-10.
5. **Phase 4, after** (AECI-2648 to AECI-2650). Remove the D1 workarounds, delete D1 within 30 days, review at 30 days.

### 3.1 Gate criteria

The Worker spike (AECI-2597) is a blocker if any of these hold:

- No atomic batch shape keeps an audit row with its mutation.
- The guard batches show an invariant violation at every isolation level we can run.
- A burst of 1,500 uncached read sets in one minute on PS-10 returns an error or a request above 2.5 s.
- Read-set p95 is more than twice D1's and above 100 ms.
- Reads from a named entrypoint in a distant region are slower than D1 from the same region.

The harness spike (AECI-2598) is a blocker if any of these hold:

- The unit lane takes more than twice today's time on both PGlite and a Postgres container.
- PGlite disagrees with PlanetScale on ordering or error codes, and the container option is also too slow.

### 3.2 Constraints during the flip

- **Schema freeze.** No new tables or migrations merge to main during the flip week.
- **Promote freeze.** Once the flip is on main, main cannot be promoted to demo or production except by cutting over. The freeze lasts at most 7 days. Past that, the flip is reverted on main.
- **Hotfix path.** A production hotfix in that window ships through the break-glass D1 deploy that AECI-2643 proves.
- **Rollback.** Until D1 is deleted, rollback is a redeploy of the last D1 SHA. Writes made on Postgres after cutover are lost unless replayed. A rollback loses `agreement_acceptances` rows already in the locked R2 chain and Stripe-webhook subscription changes, so the cutover runbook (AECI-2645) sets a point of no return at the first write that cannot be replayed.

## 4. Consequences

### 4.1 What we gain

- Concurrent queries. D1 runs one query at a time per database, which is the ceiling behind rows 13, 14 and 16.
- Interactive transactions, real foreign-key control in migrations, and no table-rebuild cascade hazard (rows 3 and 4).
- No compound-SELECT, bound-parameter or expression-depth limits far below the test harness (rows 1, 5 and 15).
- A region we choose and can change, and a size we can resize in under 5 s.
- `pg_stat_statements` and Query Insights for slow-query work.

### 4.2 What we lose

- **30-day Time Travel.** PlanetScale keeps backups 2 days by default, with point-in-time restore from 2 days ago to 5 minutes ago. The docs and code that assume 30 days are re-pointed at the flip: `docs/environments.md`, `docs/CICD_PLAN.md` §6.2, `docs/runbooks/catalog.md`, `docs/runbooks/legal.md`, the `promote-to-prod.yml` failure summary, and the 30-day floor in `lib/retention-prune.ts`.
- **Read replicas and the Sessions API.** Production replication has been on since 2026-11-16. The flip removes `withSession`, `bookmark-middleware.ts` and the `x-d1-bookmark` header, which `docs/REVIEW_APP_PROMOTE_API.md` §2.2 names.
- **A binding that uses no connection slot.** About 60 `Promise.all` fan-outs over D1 become serial on one `pg` client unless pipelined.
- **No network hop per query.** Hyperdrive costs 1 to 3 ms per query near the database and 20 to 30 ms from a distant region.
- **Free single-writer isolation.** See §2.3 item 2.
- **D1 `meta` fields.** `size_after` feeds the admin system page and `served_by_*` feeds the D1 query log. AECI-2635 replaces them.
- **The `wrangler d1` tooling.** About 35 scripts and workflows, 17 of them ops scripts in use; per-workspace local SQLite files; the better-sqlite3 test harness at about 1 ms per test; the datatool's copy by `rowid`.
- **A near-zero bill.** D1 costs about 5 dollars inside the Workers plan.

### 4.3 Legal and help

- **Legal impact: `text`.** PlanetScale becomes a processor that stores personal data, hosted on AWS. AECI-2599 runs the check and blocks every load of real data. The 30-day backup sentence stays true only if every PlanetScale backup and the retained D1 copy are gone within 30 days, which AECI-2649 enforces.
- **Help impact: `none`.** No help page names the database, its host or a backup period.

## 5. Risks

1. **Port size.** About 250 batch sites and 1,057 `sql` lines, on a schema that grew 25 percent in a month. Mitigation: phase 1 shrinks the surface behind seams on the epic branch, the hourly rebase keeps it current, and the flip is one week.
2. **Concurrent writes.** Under READ COMMITTED two check-then-write guards can both pass. Mitigation: SERIALIZABLE with retry (§2.3), and the race specs in AECI-2634.
3. **The write freeze misses writers.** The activity middleware writes on GET, `GET /api/account` re-creates a profile row, and there are 136 `waitUntil` sites plus running Workflows. Mitigation: the freeze lives in the database client (§2.5 item 3).
4. **Data typing.** Epoch milliseconds need `bigint`. SQLite holds NUL bytes and invalid UTF-8, which Postgres rejects. `now()::text` formats differently, and `Date` parameters bind with an offset. Mitigation: the loader (AECI-2641) verifies every row and reports rejects.
5. **Promote freeze.** Mitigation: a 7-day cap, the break-glass deploy (AECI-2643), and a revert past the cap.
6. **Rollback loses non-replayable writes.** Mitigation: the point of no return in the cutover runbook.
7. **Single-node outage behaviour is not documented.** Uncached pages fail while the database is down. Mitigation: PITR restore plus a Hyperdrive repoint runbook, and HA at first revenue. AECI-2596 asks PlanetScale support what happens.
8. **Queues during an outage.** Audit rows fail together with their edit. Page views retry 20 times and then wait 4 days in a dead-letter queue. Most other queues drop work after 3 retries. AECI-2650 reviews this.
9. **Test fidelity.** PGlite allows one connection, so it cannot test races. Its collation behaviour is unverified. AECI-2598 decides the engine.
10. **Review tooling encodes D1 rules.** The plan-check skill, the self-review skill and the reviewer agents would raise false findings. AECI-2603 and AECI-2638 update them.

### 5.1 Open questions for the spikes and PlanetScale support

- What happens when a single node fails, and can a PITR restore run while it is down?
- Is there any single-node uptime commitment?
- Can a database use the `C` collation? Which locale may it use: libc `LOCALE 'C'`, or only the built-in `C.UTF-8`? **Open pending PlanetScale's answer** (Chris, 2026-12-21). Nothing is built that locks in either choice until it arrives.
- What maintenance restarts does a single node get, and how long are they?
- What `max_connections` does each size get?
- Does Hyperdrive pass `pg` pipelined queries?
- Does placement apply to queue consumers and Workflow steps?
- What happens to an open transaction when the invocation ends?

## 6. Alternatives rejected

Prices are per month, quoted 2026-12-21. "With HA" means a standby with automatic failover.

| Option | Cheapest | With HA | Why not |
|---|---|---|---|
| **Stay on D1** | about 5 dollars, inside the Workers plan | none in this sense | The 17 problems in §1.1. One query at a time per database, hard limits below the test harness, and stalls we cannot diagnose |
| **SQLite in Durable Objects** | 5 to 10 dollars | none | D1 is built on it. The 2026-11-11 stall was in this layer. ADR 0023 declined Durable Objects. It is the same platform that stalled |
| **Turso** | 5 dollars | 25 dollars, HA not confirmed | The smallest port, because it keeps the SQLite dialect and a D1-like batch. It keeps the table-rebuild cascade hazard, its concurrency and latency are unknown, and Supabase announced on 2026-10-02 that it is buying Turso |
| **Azure Database for PostgreSQL Flexible** | 16 dollars (B1ms) | 267 dollars (zone-redundant D2ds_v5) | The first pick under the strict "no AWS or Google underneath" reading. After Chris clarified the rule it costs more for HA with no advantage. Burstable has no HA, replicas or PgBouncer |
| **Neon** | about 19 dollars | about 165 dollars, no standby | Owned by Databricks. Multi-AZ storage only, no standby copy. Retired its Azure regions on 2026-04-07 |
| **Supabase Postgres** | 25 dollars | about 130 dollars, HA not confirmed | Point-in-time restore costs 100 dollars a month per 7 days kept. We left it in June over read latency, though that path ran through Prisma Accelerate, not Hyperdrive |
| PlanetScale MySQL | 39 dollars (PS-10 HA) | same | The same port size with a weaker fit. Hyperdrive bans multi-statement queries and prepared statements on MySQL |
| Crunchy Bridge, Tiger Data, Aiven, DigitalOcean, Akamai | 9 to 30 dollars | 37 to 180 dollars | No advantage over PlanetScale on price, Cloudflare integration or HA price |

**Picked: PlanetScale Postgres through Cloudflare.** 5 dollars single node, 15 to 50 dollars with HA. It is bought and billed through Cloudflare, Hyperdrive supports it as a first-class origin, and HA is a dashboard switch when revenue arrives.

## 7. Spike results

AECI-2597 has not run. At the go ruling (AECI-2600) this section records the production cluster size, the batch shape, the test and local-dev engines, the isolation level and retry rule, and the freeze windows.

### 7.1 AECI-2598 local harness spike (2026-12-21, local half only)

The spike recorded 16,198 statements from 20 specs (752 tests) and ported all 114 tables from `schema.ts` to Postgres DDL. It replayed them on PGlite 0.6.3 and on a native Postgres 18.7 server. No container was used. The PlanetScale comparison waits for the test cluster (AECI-2596).

| Engine | Full API unit lane vs today |
|---|---|
| Postgres server, one database per vitest worker | 1.16x to 1.37x |
| PGlite | 2.40x to 2.67x |

The 2x blocker in §3.1 is not hit, because the server option stays under it. Only `DELETE` reset (4.2 ms per test) and rollback reset (under 0.1 ms) are cheap enough to run per test. A database per spec file costs 1.68x to 2.12x.

Proposed for the go ruling. These are not decided.

1. The test engine is a Postgres server, not PGlite. PGlite returns `bigint` as a JS number where `pg` returns a string, so a PGlite suite would pass code that breaks in production. It also holds about 650 MB per instance.
2. Reset is `DELETE` per test, so `runBatch` keeps real SERIALIZABLE commits. Rollback reset is opt-in for read-only specs.
3. Tests and production use the same `drizzle-orm/node-postgres` driver. `runBatch` retries up to 3 times on 40001 or 40P01.
4. Local dev uses one shared Postgres server per machine, with one database per workspace and per test worker.
5. Race specs (AECI-2634) open two `pg` clients with a barrier. The spike showed a licence count-then-insert race that breaks under READ COMMITTED and REPEATABLE READ and holds under SERIALIZABLE with retry.

Findings for the port:

- §2.2 says the `C` collation but does not say how `lower()` treats non-ASCII letters. `LOCALE 'C'` matches SQLite today. The built-in `C.UTF-8` keeps byte order but folds all Unicode case. **Open pending PlanetScale's answer** on AECI-2596. Chris ruled on 2026-12-21 to wait for it before choosing. No code, baseline DDL or test harness may lock in either locale until then.
- Ten foreign-key names exceed Postgres's 63-byte limit and would be cut silently. The baseline gives them short names.
- Five constraints need rewriting. Two partial indexes compare a boolean to `1`. Three anchor checks add booleans and become `num_nonnulls(...) = 1`.
- 87% of the recorded statements ran on Postgres unchanged. The failures are the SQLite-only forms Phase 1 already fenced.

### 7.2 The flip draft on local Postgres (2026-12-23)

The flip draft (`chris-walton-wbs/pg-flip-draft`, tip `ec89d69c8`) runs the full flip lane green on local embedded Postgres: **14,992 tests, 0 failures.** Nothing has run against PlanetScale or Hyperdrive.

The lane found production faults that tests on SQLite could not see. Each is fixed on the branch. Examples: Postgres has no unary plus on text, so every strong twin match failed. `to_jsonb(NULL)` has no type, so every account erasure returned 500. Scalar `max(a, b)` does not exist, so the activity upsert and the legal retention prune failed. Four data-quality checks used `char()`, `trim(x, chars)` or an invalid GROUP BY. Readers with no `ORDER BY` flaked under the `DELETE` reset, because Postgres returns heap order.

Decisions agents made on the branch. Chris has not ruled on these.

1. The connection wrapper runs statements one at a time, with no pipelining.
2. All `int8` and `numeric` values parse to JS numbers. `json` and `jsonb` come back as text.
3. The client strips U+0000 from string parameters.
4. The client sets a 50-second `statement_timeout`.
5. `isAbortError` keeps the D1 rule that any abort matches any token.
6. `promote_jobs.result` stays `json`. Five more columns are `bigint` (§2.2).
7. The page-view archive still writes booleans as 0 or 1. A `jsonb` column now archives as a JSON value, where D1 wrote a string. Readers of archive days from both sides of the cutover must accept both.
8. Test reset also resets identity sequences. A schema-changing spec gets a fresh clone.
9. The 67 SQLite migration specs are deleted, not ported.
10. The query-cost budget is 1,000 blocks per call, provisional.
11. The 30-day retention floor stays, as a typo guard.
12. The public read plan check prices out sequential scans, hash joins and merge joins on background rows, then fails on any surviving scan of a watched table.
13. `ops:prune-integrations` now recomputes the stored taxonomy term counts in its batch. The datatool prune never did.
14. `ops:tier-copy` never copies `stack_*` rows and leaves log tables empty.
15. The break-glass deploy is an exception in `api-manual-deploy.sh` keyed on `AECI_BREAK_GLASS_TAG`.
16. CI runs the `postgres:18` image. Local dev and tests run `embedded-postgres`.

### 7.3 Unresolved

| Item | Waits on |
|---|---|
| The database locale, libc `C` or built-in `C.UTF-8` | PlanetScale's answer, AECI-2596 |
| The Worker spike: batch shape, burst, p95 and distant-region reads on PlanetScale | AECI-2597 |
| Harness agreement with PlanetScale on ordering and error codes | AECI-2596, AECI-2598 |
| Production cluster size, and whether staging and demo share a cluster | Chris, AECI-2600 |
| The §5.1 questions: single-node failure, uptime, maintenance restarts, `max_connections`, pipelining, placement, open transactions at invocation end | PlanetScale support, AECI-2597 |
| Whether Hyperdrive passes `statement_timeout` | AECI-2597 |
| Role privileges for app, migrator and readonly. No repo migration creates them | AECI-2646 |
| Whether `wrangler deploy` needs a Hyperdrive grant on the deploy token | AECI-2644 |
| `promote-to-prod.yml` does not list the production migrator secret in its required-secrets check, so a missing secret fails at the migrate step | AECI-2633 |
| Ops scripts and CI jobs that connect through `pg-script.ts` skip the client's write freeze | AECI-2645 |
| No tool replaces the datatool's hand edit of a vendor lockout | Chris |
| When a child issue goes Done on a batch branch (`docs/CICD_PLAN.md` §10a) | Chris |
| The legal check before any real data loads | AECI-2599 |
| The go or no-go ruling | AECI-2600 |

## 8. Amendments due at acceptance

| ADR | Amendment |
|---|---|
| 0016 | Superseded for the database path. Supabase Auth stays |
| 0021 | Promote runs in one Postgres transaction through `runBatch`. The ledger insert stays first. A replay trips the primary key as before |
| 0022 | The audit row rides the same `runBatch` transaction. The consolidated exempt list is unchanged |
| 0023 | No change to the no-sockets ruling. The `GET /api/vendor/updates` cursor stays one atomic unit of seven SELECTs, now through `runBatch`, and "one D1 round trip per poll" becomes one transaction on the request's client |
| 0060 | "D1 runs one query at a time per database" is no longer the reason for the read model. The Workers Cache layer stays on its own merit |

AECI-2638 wrote each amendment into its ADR on the flip draft, dated 2026-12-23. Each takes effect when the flip merges. AGENTS.md is edited on the flip draft too, so main keeps the D1 text until then.
