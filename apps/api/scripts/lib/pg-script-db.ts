/**
 * pg-script-db.ts: a Drizzle `Db` for an ops script (AECI-2636, DRAFT for the AECI-2594
 * move, pending the go ruling AECI-2600).
 *
 * Some ops scripts call the same `src/lib` code the Worker runs, which takes a `Db` and
 * writes through `runBatch`. On D1 they built that `Db` with `drizzle-orm/sqlite-proxy`
 * over `wrangler d1 execute`. On Postgres they get the app's own client: an `AppPgClient`
 * (`src/db/pg-client.ts`) over one direct `pg` connection, so `runBatch`, its SERIALIZABLE
 * transaction, its retry and its abort guards behave exactly as they do in the Worker.
 *
 * Kept apart from `pg-script.ts` so a script that only runs raw SQL does not load the
 * schema. Importing this module also installs the app's type parsers (int8 and numeric as
 * numbers, json and jsonb as their text), so a script reads rows in the Worker's shape.
 *
 * It also turns off the Worker's per-statement start and finish log lines, which would
 * bury a script's report.
 *
 * The write freeze is not checked here. A script is an operator act, as a
 * `wrangler d1 execute` run was.
 */
import pg from 'pg';

import { AppPgClient, drizzleOver, type Db } from '../../src/db/pg-client';
import { silenceQueryLog } from '../../src/db/query-log';
import {
  describePgTarget,
  PgScriptError,
  redactedErrorMessage,
  resolvePgConnectionString,
  type ConnectOptions,
  type PgTarget,
} from './pg-script';

silenceQueryLog();

export interface ScriptDb {
  db: Db;
  /** The connection under `db`. It runs raw SQL too (`pgRows(client, …)`). */
  client: AppPgClient;
  end(): Promise<void>;
}

/** A `ScriptDb` over a client the caller already has (a spec passes the test database's). */
export function scriptDbOver(client: AppPgClient): ScriptDb {
  return { db: drizzleOver(client), client, end: () => client.end() };
}

/**
 * Connect to the target and return a `Db` over it. The first statement proves the
 * connection, so a bad string or a refused login fails here, scrubbed of the string.
 */
export async function openScriptDb(target: PgTarget, opts: ConnectOptions): Promise<ScriptDb> {
  const connectionString = resolvePgConnectionString(target, opts.env);
  const client = new AppPgClient(
    () =>
      new pg.Client({
        connectionString,
        application_name: opts.applicationName,
        connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 15_000,
      }),
  );
  try {
    await client.query('SELECT 1');
  } catch (err) {
    await client.end().catch(() => {});
    const wrapped = new PgScriptError(
      `Could not connect to ${describePgTarget(target)}: ${redactedErrorMessage(err, connectionString)}`,
    );
    (wrapped as Error & { cause?: unknown }).cause = err;
    throw wrapped;
  }
  return scriptDbOver(client);
}
