/**
 * Vitest globalSetup for the Postgres integration lane (AECI-2634, ADR 0065 §2.3).
 *
 * Runs once per `pnpm test:integration:pg`, in the main process. It starts one embedded
 * Postgres, or uses the server `AECI_TEST_PG_URL` names (CI points it at the server the
 * `local-postgres` action starts). On that server it builds one fresh database from
 * `migrations-pg/`, under a name unique to this run, and hands the specs its URL.
 *
 * The specs reach that database only through the production client: `getDb(env)` with a
 * Hyperdrive-shaped `env.HYPERDRIVE.connectionString` (`harness.ts`). This file and the
 * harness's reset use plain `pg` clients for setup only.
 *
 * Teardown drops the database, and stops the embedded server, which deletes its data
 * directory. The watchdog `startEmbeddedPg` spawns covers a run that dies first.
 */

import { randomUUID } from 'node:crypto';

import type { TestProject } from 'vitest/node';

import {
  dbName,
  ensureBaselineDatabase,
  externalTestPgUrl,
  startEmbeddedPg,
  withAdmin,
  withDatabase,
  type RunningPg,
} from '../../test/pg-server';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The lane's database, migrated to the baseline. */
    pgIntegrationUrl: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const external = externalTestPgUrl();
  let server: RunningPg | null = null;
  let url: string;
  if (external) {
    url = external;
  } else {
    server = await startEmbeddedPg();
    url = server.url;
  }
  const name = dbName(`aeci_int_${randomUUID().slice(0, 8)}`);
  try {
    await ensureBaselineDatabase(url, name);
    project.provide('pgIntegrationUrl', withDatabase(url, name));
  } catch (error) {
    // Vitest runs no teardown when setup throws.
    await server?.stop();
    throw error;
  }

  return async () => {
    if (server) {
      await server.stop();
      return;
    }
    await withAdmin(url, async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    });
  };
}
