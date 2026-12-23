/**
 * Vitest globalSetup for the agent's Postgres specs (AECI-2637).
 *
 * The same server apps/api's harness uses: one embedded Postgres per run (or the server
 * `AECI_TEST_PG_URL` names), and one template database built from the REAL
 * `apps/api/migrations-pg/`, so schema, foreign keys and CHECK constraints are real.
 * Each `makePgDb()` clones the template into a database of its own (`./pg.ts`).
 *
 * The server code is imported from `apps/api/src/test/pg-server.ts` rather than copied,
 * so its teardown guarantees (a watchdog, a sweep of orphaned data directories, a stop
 * that cannot hang) hold here too. `scripts/ci/lane-plan.mjs` records that read.
 */

import { join } from 'node:path';

import type { TestProject } from 'vitest/node';

import {
  dbName,
  ensureBaselineDatabase,
  migrationsFingerprint,
  startEmbeddedPg,
  type RunningPg,
} from '../../../api/src/test/pg-server';

declare module 'vitest' {
  export interface ProvidedContext {
    /** A connection URL for the test server, on its `postgres` database. */
    pgUrl: string;
    /** The template database each `makePgDb()` clones. */
    pgTemplate: string;
  }
}

/** vitest runs with cwd = apps/agent; the migrations live in the sibling api app. */
const MIGRATIONS_DIR = join(process.cwd(), '..', 'api', 'migrations-pg');

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const external = process.env.AECI_TEST_PG_URL;
  let server: RunningPg | null = null;
  const url = external ?? (server = await startEmbeddedPg()).url;
  try {
    const template = dbName(`aeci_agent_tpl_${migrationsFingerprint(undefined, MIGRATIONS_DIR)}`);
    await ensureBaselineDatabase(url, template, {
      isTemplate: true,
      migrationsDir: MIGRATIONS_DIR,
    });
    project.provide('pgUrl', url);
    project.provide('pgTemplate', template);
  } catch (error) {
    await server?.stop();
    throw error;
  }
  return async () => {
    await server?.stop();
  };
}
