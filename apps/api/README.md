# @aeci/api

> Draft for the Postgres flip (AECI-2594), pending the go ruling AECI-2600. Production runs on D1
> until the cutover (`docs/runbooks/postgres-cutover.md`).

Private Cloudflare Worker exposing the AEC Integrations API. It reads and writes the application
database, PlanetScale Postgres, through its `HYPERDRIVE` binding with Drizzle's `node-postgres`
driver over `pg` (ADR 0065, `docs/DATABASE_SCHEMA.md`, `AGENTS.md` "Constraints").

It is reached only over a Cloudflare service binding: the SSR Worker's `env.API`, and the landing
Worker's `env.API` for lead capture. It has no public ingress.

## Constraints (do not break)

- The app DB is **Drizzle over `pg` through the `HYPERDRIVE` binding**. Get the client with
  `getDb(env)` (`src/db/client.ts`). There is one lazy connection per invocation, scoped by
  `withDbInvocation` and closed after `waitUntil` work settles. No pool and no module-scope client.
- **Atomic writes go through `runBatch`** (`src/db/batch.ts`). It runs the statements in one
  SERIALIZABLE transaction and retries the whole unit up to 3 times on SQLSTATE 40001 or 40P01.
  Every state-changing write emits its `audit_log` (+ `workflow_transitions`) row into the same
  batch with the `src/lib/audit.ts` builders (the §26.1 invariant). The forwards run post-commit
  in `ctx.waitUntil`.
- Guards abort a batch with the helpers in `src/db/batch.ts`. They call the `aeci_abort` function,
  which raises SQLSTATE `AE001`, and `isAbortError` reads it. Constraint failures are classified
  by SQLSTATE in `src/db/errors.ts`.
- `nodejs_compat` is on, because `pg` needs sockets, `Buffer` and `AsyncLocalStorage`.
- Supabase is retained for **Auth only**: JWKS user-JWT verification
  (`src/lib/user-auth.ts`) and the Admin-API split-identity seams
  (`src/lib/supabase-admin.ts`). No app data lives in Supabase.

## Local development

Local dev uses one shared embedded Postgres server per machine and one database per workspace
(`scripts/local-pg.ts`, `docs/local-dev.md` §1a). `pnpm dev:agent` starts the server on demand,
creates the workspace database, migrates and seeds it. Migrations are generated from
`src/db/schema.ts` with drizzle-kit into `migrations-pg/` and applied with
`scripts/pg-migrate.ts` (`docs/migrations.md` §0).

```bash
cp .dev.vars.example .dev.vars
pnpm install
pnpm dev:agent
```

`pnpm dev:agent` prints the port pair it chose. `GET /api/health` on the API port returns
`200 { ok: true, db: "ok", latencyMs: <int> }`.

After editing `src/db/schema.ts`, run `pnpm --filter @aeci/api db:generate` to write a new
migration under `migrations-pg/`, then `pnpm --filter @aeci/api db:migrate:local`. See
`docs/migrations.md`.

## Tests

```bash
pnpm --filter @aeci/api typecheck
pnpm --filter @aeci/api test:unit
pnpm --filter @aeci/api test:coverage
```

Handler specs run against a real Postgres. A vitest globalSetup starts one embedded server, or
uses `AECI_TEST_PG_URL`, and builds a baseline template database from `migrations-pg/`. Each
worker clones it once. `makeTestDb()` in `src/test/d1.ts` (the file kept its old name) deletes
every row in reverse foreign-key order before each test. Unit-test conventions live in
`docs/UNIT_TESTING_GUIDE.md`.

## Deploy

```bash
# Staging / demo / production
pnpm --filter @aeci/api deploy:staging
pnpm --filter @aeci/api deploy:demo
pnpm --filter @aeci/api deploy:production
```

Each script runs `scripts/api-manual-deploy.sh <env>` (AECI-2069). CI is the normal path.
These scripts are the manual fallback. The wrapper refuses to deploy unless:

1. the working tree is clean and HEAD is already merged into `origin/main`, so no unmerged
   migration reaches a shared remote database;
2. `scripts/pg-migrate.ts --apply` applied the tier's migrations and reference seeds, as the
   migrator role from `AECI_PG_URL_<TIER>_MIGRATOR`;
3. `scripts/pg-migrate.ts --check` then reports no pending migrations.

The order matters: code that reads a new column or index fails every query until the migration
that creates it has run. The one exception is the draft break-glass path for a fix from the last
D1 tag (`AECI_BREAK_GLASS_TAG`, `docs/runbooks/d1-break-glass.md`). The full list of deploy paths is `docs/migrations.md` §0
"Every path that deploys the API Worker".

The top-level wrangler block is the local-dev config (no `--env`), so there is no bare
`deploy` script. AECI-2069 removed it and the root `deploy:api` that called it. The per-PR
preview tier was retired 2026-10-10 (AECI-1268). Each env block binds its own `HYPERDRIVE`
config. The ids are fake placeholders until the clusters exist (AECI-2646). Locally, wrangler
reads `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, which `dev:agent` exports.
Environment topology + the Worker secret set live in `docs/environments.md`.

## Layout

```
src/
  index.ts              Hono app, route registration only
  env.ts                Env type binding (incl. the `HYPERDRIVE` binding)
  db/
    client.ts           getDb(env), withDbInvocation: the per-invocation client
    pg-client.ts        AppPgClient: one lazy pg connection, write freeze, query log
    batch.ts            runBatch (SERIALIZABLE, 3 retries) and the AE001 abort helpers
    errors.ts           SQLSTATE constraint classifier
    dialect.ts          every SQL construct kept behind one module
    pg-locale.ts        the one database locale setting (AECI_PG_LOCALE, open)
    schema.ts           Drizzle pg-core schema: source of truth for the app DB
  lib/
    audit.ts            auditInsert / workflowTransitionInsert batch builders
    drizzle-helpers.ts  shared read configs + mappers
  http.ts               json / noContent (BigInt-safe)
  routes/               one factory per endpoint (injectable DbFactory for tests)
  test/
    d1.ts               Postgres harness: makeTestDb over the worker's template clone
migrations-pg/          drizzle-kit-generated Postgres SQL, applied by scripts/pg-migrate.ts
migrations-sqlite-archive/  the 164 D1 migrations, read-only history
```
