/**
 * A throwaway Postgres server for the ops-script specs (AECI-2636 / AECI-2633, DRAFT for
 * the AECI-2594 move). One server per spec file, from the `embedded-postgres` native
 * binaries, on a free port, with its data in a temp folder that `stop()` deletes.
 *
 * Not the app test harness: that one is `src/test/d1.ts` and is ported separately. This only
 * backs `scripts/lib/pg-script.ts` and `scripts/pg-migrate.ts`, which need a real server to
 * prove connect, retry and migrate behaviour.
 *
 * `AECI_PG_TEST_TMPDIR` moves the data folder (a workspace's gitignored `.context/tmp/`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import EmbeddedPostgres from 'embedded-postgres';

export const SCRIPT_PG_USER = 'postgres';
export const SCRIPT_PG_PASSWORD = 'script-pg-s3cret';

export interface ScriptPgServer {
  port: number;
  /** A connection string for `database` on this server. */
  url(database: string, opts?: { user?: string; password?: string }): string;
  /** Create a database with the server's default locale. */
  createDatabase(name: string): Promise<void>;
  /** Run SQL on `database` (default `postgres`) and return the rows. */
  query<T extends Record<string, unknown>>(sql: string, database?: string): Promise<T[]>;
  stop(): Promise<void>;
}

/** A TCP port nobody is listening on right now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export interface ScriptPgOptions {
  /** Extra `postgres -c` settings, e.g. `['shared_preload_libraries=pg_stat_statements']`. */
  settings?: string[];
}

export async function startScriptPg(opts: ScriptPgOptions = {}): Promise<ScriptPgServer> {
  const port = await freePort();
  const dir = mkdtempSync(join(process.env.AECI_PG_TEST_TMPDIR || tmpdir(), 'aeci-script-pg-'));
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, 'data'),
    port,
    user: SCRIPT_PG_USER,
    password: SCRIPT_PG_PASSWORD,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: [
      '-c',
      'fsync=off',
      '-c',
      'synchronous_commit=off',
      '-c',
      'full_page_writes=off',
      ...(opts.settings ?? []).flatMap((setting) => ['-c', setting]),
    ],
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();

  const url: ScriptPgServer['url'] = (database, opts = {}) =>
    `postgres://${encodeURIComponent(opts.user ?? SCRIPT_PG_USER)}:${encodeURIComponent(
      opts.password ?? SCRIPT_PG_PASSWORD,
    )}@127.0.0.1:${port}/${database}`;

  return {
    port,
    url,
    createDatabase: (name) => server.createDatabase(name),
    async query<T extends Record<string, unknown>>(sql: string, database = 'postgres') {
      const client = server.getPgClient(database, '127.0.0.1');
      await client.connect();
      try {
        return (await client.query(sql)).rows as T[];
      } finally {
        await client.end();
      }
    },
    async stop() {
      try {
        await server.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
