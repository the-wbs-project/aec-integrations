/**
 * Vitest globalSetup for the Postgres test harness (AECI-2623, ADR 0065 §7.1).
 *
 * Runs once per `vitest run`, in the main process. It starts one embedded Postgres, or
 * uses the server `AECI_TEST_PG_URL` names, and builds the baseline template database
 * from `migrations-pg/`. The template is named by a hash of the migrations and the locale
 * (`AECI_PG_LOCALE`), so a server reused across runs rebuilds it only when they change.
 * Each vitest worker clones the template once (`d1.ts`).
 *
 * Teardown drops this run's worker databases and stops the embedded server, which also
 * deletes its data directory. If setup fails after the server started, setup stops it
 * itself. If this process dies before teardown runs, the watchdog `startEmbeddedPg`
 * spawned stops the server, and the next run's start sweeps any data directory left
 * behind (`pg-server.ts`).
 */

import { randomUUID } from 'node:crypto';

import type { TestProject } from 'vitest/node';

import { pgLocale } from '../db/pg-locale';
import {
  dbName,
  ensureBaselineDatabase,
  externalTestPgUrl,
  migrationsFingerprint,
  schemaSignature,
  startEmbeddedPg,
  withAdmin,
  type RunningPg,
} from './pg-server';

declare module 'vitest' {
  export interface ProvidedContext {
    /** A connection URL for the test server, on its `postgres` database. */
    pgUrl: string;
    /** The baseline template database each worker clones. */
    pgTemplate: string;
    /** The prefix of this run's worker databases. */
    pgRunPrefix: string;
    /** The template's schema signature (`SCHEMA_SIGNATURE`). */
    pgSignature: string;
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
  const runPrefix = dbName(`aeci_t_${randomUUID().slice(0, 6)}`);
  try {
    const template = dbName(`aeci_tpl_${migrationsFingerprint(pgLocale())}`);
    await ensureBaselineDatabase(url, template, { isTemplate: true });
    project.provide('pgUrl', url);
    project.provide('pgTemplate', template);
    project.provide('pgRunPrefix', runPrefix);
    project.provide('pgSignature', await schemaSignature(url, template));
  } catch (error) {
    // Vitest runs no teardown when setup throws, so stop the server here.
    await server?.stop();
    throw error;
  }

  return async () => {
    if (server) {
      await server.stop();
      return;
    }
    await withAdmin(url, async (admin) => {
      const { rows } = await admin.query<{ datname: string }>(
        'SELECT datname FROM pg_database WHERE datname LIKE $1',
        [`${runPrefix}_%`],
      );
      for (const { datname } of rows) {
        await admin.query(`DROP DATABASE IF EXISTS ${dbName(datname)} WITH (FORCE)`);
      }
    });
  };
}
