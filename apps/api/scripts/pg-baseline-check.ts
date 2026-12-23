/**
 * Apply every Postgres migration to an empty database and print what it built
 * (AECI-2619). Starts a throwaway embedded Postgres, or uses `AECI_TEST_PG_URL` when set.
 * The database is created with the locale from `AECI_PG_LOCALE` (`src/db/pg-locale.ts`).
 *
 *   pnpm --filter @aeci/api exec tsx scripts/pg-baseline-check.ts
 *
 * Exits non-zero when a statement fails.
 */

import pg from 'pg';

import { pgLocale } from '../src/db/pg-locale';
import {
  ensureBaselineDatabase,
  startEmbeddedPg,
  withAdmin,
  withDatabase,
  type RunningPg,
} from '../src/test/pg-server';

async function main(): Promise<void> {
  const external = process.env.AECI_TEST_PG_URL;
  const server: RunningPg = external
    ? { url: external, stop: async () => {} }
    : await startEmbeddedPg();
  const name = `aeci_baseline_check_${process.pid}`;
  try {
    const started = Date.now();
    await ensureBaselineDatabase(server.url, name);
    console.log(`locale ${pgLocale()}: migrations applied in ${Date.now() - started} ms`);
    const client = new pg.Client({ connectionString: withDatabase(server.url, name) });
    await client.connect();
    try {
      const one = async (text: string) => (await client.query(text)).rows;
      console.table(
        await one(
          `SELECT datcollate, datctype, datlocprovider, datlocale FROM pg_database WHERE datname = current_database()`,
        ),
      );
      console.table(
        await one(`SELECT
          (SELECT count(*)::int FROM information_schema.tables WHERE table_schema = 'public') AS tables,
          (SELECT count(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
             WHERE n.nspname = 'public' AND contype = 'f') AS foreign_keys,
          (SELECT count(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
             WHERE n.nspname = 'public' AND contype = 'c') AS checks,
          (SELECT count(*)::int FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE n.nspname = 'public' AND i.indpred IS NOT NULL) AS partial_indexes,
          (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND proname = 'aeci_abort' AND provolatile = 'v') AS abort_fn`),
      );
      try {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        await client.query('SELECT CASE WHEN true THEN aeci_abort($1) END', ['baseline-check']);
        throw new Error('aeci_abort did not raise');
      } catch (error) {
        const e = error as { code?: string; message?: string };
        if (e.code !== 'AE001') throw error;
        console.log(`aeci_abort raised ${e.code}: ${e.message}`);
        await client.query('ROLLBACK');
      }
    } finally {
      await client.end();
    }
  } finally {
    await withAdmin(server.url, (admin) => admin.query(`DROP DATABASE IF EXISTS ${name}`)).catch(
      () => {},
    );
    await server.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
