import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit config (ADR 0065 §2.2, AECI-2619). Generates Postgres migration SQL from
 * `src/db/schema.ts` into `apps/api/migrations-pg/`. The first file there is the
 * baseline: the whole schema, plus the custom abort function appended by hand
 * (`aeci_abort`, `db/batch.ts`). Every later schema change is one more generated file.
 *
 * Drizzle is used here ONLY to GENERATE migrations. `generate` reads the TS schema and
 * needs no database, so there is no `dbCredentials`. Applying them is the job of the
 * migration runner (AECI-2633) and, in tests, the harness (`src/test/d1.ts`).
 *
 * The 164 SQLite migrations that built D1 are archived read-only in
 * `apps/api/migrations-sqlite-archive/`. Nothing applies them any more.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './migrations-pg',
  strict: true,
  verbose: true,
});
