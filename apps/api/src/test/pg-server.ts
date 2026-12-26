/**
 * The local Postgres server for tests and tooling (AECI-2623, ADR 0065 §7.1).
 *
 * One server per test run: the vitest globalSetup (`pg-global-setup.ts`) starts an
 * embedded Postgres (native binaries from the `embedded-postgres` package, no Docker), or
 * reuses the server named by `AECI_TEST_PG_URL`. It builds one baseline template
 * database from `apps/api/migrations-pg/`, and each vitest worker clones that template
 * once (`d1.ts`).
 *
 * Node only. Never imported by Worker code.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import pg from 'pg';

import { createDatabaseOptions, INITDB_FLAGS, pgLocale, type PgLocale } from '../db/pg-locale';

/** The Postgres migration folder. cwd is the `apps/api` package when vitest runs. */
export const PG_MIGRATIONS_DIR = join(process.cwd(), 'migrations-pg');

/** The Postgres migration files, in apply order. */
export function pgMigrationFiles(dir = PG_MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

/** One migration's statements, split on Drizzle's `--> statement-breakpoint` marker. */
export function pgMigrationStatements(file: string, dir = PG_MIGRATIONS_DIR): string[] {
  return readFileSync(join(dir, file), 'utf8')
    .split('--> statement-breakpoint')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** A short hash of every migration file and the locale, to name a template that matches. */
export function migrationsFingerprint(
  locale: PgLocale = pgLocale(),
  dir = PG_MIGRATIONS_DIR,
): string {
  const h = createHash('sha256').update(locale);
  for (const f of pgMigrationFiles(dir)) h.update(f).update(readFileSync(join(dir, f)));
  return h.digest('hex').slice(0, 12);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * The server `AECI_TEST_PG_URL` names, or undefined when it is unset. The test setups
 * create, migrate and drop databases on that server, so it must be on this machine. A
 * URL whose host is not loopback (localhost, 127.0.0.1, ::1) is refused, so a stray
 * variable can never point the harness at a shared or deployed database.
 */
export function externalTestPgUrl(raw = process.env.AECI_TEST_PG_URL): string | undefined {
  if (!raw) return undefined;
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    throw new Error('AECI_TEST_PG_URL is not a valid URL');
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `AECI_TEST_PG_URL must name a loopback host (localhost, 127.0.0.1 or ::1), not "${host}". ` +
        'The test harness creates and drops databases on that server.',
    );
  }
  return raw;
}

/** `url` with its database swapped for `database`. */
export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

const SAFE_DB_NAME = /^[a-z_][a-z0-9_]*$/;

/** A database name checked to be a plain identifier, so it can be written into DDL. */
export function dbName(name: string): string {
  if (!SAFE_DB_NAME.test(name)) throw new Error(`unsafe database name ${name}`);
  return name;
}

/** Run `fn` with a client on the server's `postgres` database, then close it. */
export async function withAdmin<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: withDatabase(url, 'postgres') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Create `name` with the configured locale and apply every Postgres migration to it,
 * unless a database of that name already exists. `migrationsDir` defaults to this
 * package's `migrations-pg/`; `apps/agent`'s test setup passes the path from its own cwd. Returns true when it built one.
 * Built under a temporary name and renamed, so a crash never leaves a half-built
 * template behind under the real name.
 */
export async function ensureBaselineDatabase(
  url: string,
  name: string,
  opts: { isTemplate?: boolean; migrationsDir?: string } = {},
): Promise<boolean> {
  const dir = opts.migrationsDir ?? PG_MIGRATIONS_DIR;
  dbName(name);
  return withAdmin(url, async (admin) => {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (exists.rowCount) return false;
    const building = dbName(`${name}_b${process.pid}`.slice(0, 63));
    await admin.query(`DROP DATABASE IF EXISTS ${building}`);
    await admin.query(`CREATE DATABASE ${building} ${createDatabaseOptions()}`);
    const client = new pg.Client({ connectionString: withDatabase(url, building) });
    await client.connect();
    try {
      for (const file of pgMigrationFiles(dir)) {
        for (const stmt of pgMigrationStatements(file, dir)) await client.query(stmt);
      }
      await client.query('ANALYZE');
    } finally {
      await client.end();
    }
    try {
      await admin.query(`ALTER DATABASE ${building} RENAME TO ${name}`);
    } catch (error) {
      // Another run built it first. Keep theirs.
      await admin.query(`DROP DATABASE IF EXISTS ${building}`);
      if ((error as { code?: string }).code !== '42P04') throw error;
      return false;
    }
    if (opts.isTemplate) await admin.query(`ALTER DATABASE ${name} WITH IS_TEMPLATE true`);
    return true;
  });
}

/**
 * A digest of the public schema: every column of every table and index, every
 * constraint and every function. The test harness compares a worker's database with the
 * template's to notice a spec that changed the schema.
 */
export const SCHEMA_SIGNATURE = `SELECT
  (SELECT coalesce(sum(hashtext(c.relname || ':' || a.attname || ':' || a.atttypid::text || ':' || a.attnotnull::text)), 0)
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped)::text
  || ':' || (SELECT coalesce(sum(hashtext(conname)), 0) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public')::text
  || ':' || (SELECT coalesce(sum(hashtext(proname)), 0) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public')::text
  AS signature`;

/** The schema signature of one database. */
export async function schemaSignature(url: string, database: string): Promise<string> {
  const client = new pg.Client({ connectionString: withDatabase(url, database) });
  await client.connect();
  try {
    const { rows } = await client.query<{ signature: string }>(SCHEMA_SIGNATURE);
    return rows[0]!.signature;
  } finally {
    await client.end();
  }
}

/** A free TCP port on this machine. */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

/** Where a throwaway server keeps its data: the repo's `.context/tmp` when there is one. */
export function defaultDataRoot(): string {
  const repoContext = resolve(process.cwd(), '..', '..', '.context', 'tmp');
  return existsSync(resolve(repoContext, '..')) ? repoContext : tmpdir();
}

export interface RunningPg {
  url: string;
  stop(): Promise<void>;
}

const DATA_DIR_PREFIX = 'aeci-pg-test-';

/** True when a process with `pid` is alive (or alive under another user). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The postmaster's pid from a data directory's `postmaster.pid`, or null. */
function postmasterPid(dataDir: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(join(dataDir, 'postmaster.pid'), 'utf8'), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Stop the postmaster that owns `dataDir`, if one is running: SIGINT (fast shutdown),
 * then SIGKILL if it is still up after `graceMs`. Its backends exit on their own once
 * the postmaster is gone.
 */
async function killPostmaster(dataDir: string, graceMs = 5000): Promise<void> {
  const pid = postmasterPid(dataDir);
  if (pid === null || !isAlive(pid)) return;
  try {
    process.kill(pid, 'SIGINT');
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone between the check and the kill.
    }
  }
}

/**
 * Clear what an earlier run left behind under `root`: a data directory whose owning
 * process (the pid in its name) is dead. Its postmaster, if still up, is stopped first.
 * A directory whose owner is alive belongs to a run in progress and is left alone.
 */
export async function sweepOrphanedServers(root = defaultDataRoot()): Promise<void> {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = new RegExp(`^${DATA_DIR_PREFIX}(\\d+)-\\d+$`).exec(entry);
    if (!match) continue;
    const owner = Number(match[1]);
    if (owner === process.pid || isAlive(owner)) continue;
    const dir = join(root, entry);
    await killPostmaster(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A detached shell that outlives this process. When this process dies without running
 * its teardown (SIGKILL, a crash, a `process.exit` that skips async hooks), the shell
 * stops the postmaster and deletes its data directory. `stop()` kills the shell first.
 * Not on Windows, which has no `/bin/sh`.
 */
function spawnWatchdog(dataDir: string): ChildProcess | null {
  if (process.platform === 'win32') return null;
  const script = [
    'owner="$1"; dir="$2"',
    'while kill -0 "$owner" 2>/dev/null; do sleep 1; done',
    'pid=$(head -n 1 "$dir/postmaster.pid" 2>/dev/null)',
    'if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then',
    '  kill -INT "$pid" 2>/dev/null',
    '  i=0; while [ $i -lt 50 ] && kill -0 "$pid" 2>/dev/null; do sleep 0.1; i=$((i+1)); done',
    '  kill -KILL "$pid" 2>/dev/null',
    'fi',
    'rm -rf "$dir"',
  ].join('\n');
  const child = spawn('/bin/sh', ['-c', script, 'aeci-pg-watchdog', String(process.pid), dataDir], {
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', () => {});
  child.unref();
  return child;
}

/**
 * Start a throwaway embedded Postgres on a free port, tuned for tests: no fsync, no
 * synchronous commit, no full-page writes. Its data directory is deleted on stop.
 *
 * Teardown is made reliable three ways (AECI-2624): `stop()` never hangs (SIGKILL after
 * a grace period) and runs at most once; a detached watchdog stops the server if this
 * process dies without calling `stop()`; and each start first sweeps data directories
 * whose owner process is dead.
 */
export async function startEmbeddedPg(opts: { dataDir?: string } = {}): Promise<RunningPg> {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  if (!opts.dataDir) await sweepOrphanedServers();
  const port = await freePort();
  const dataDir =
    opts.dataDir ?? join(defaultDataRoot(), `${DATA_DIR_PREFIX}${process.pid}-${port}`);
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(join(dataDir, '..'), { recursive: true });
  const server = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: 'postgres',
    password: 'postgres',
    authMethod: 'password',
    persistent: false,
    initdbFlags: [...INITDB_FLAGS],
    postgresFlags: [
      '-c',
      'fsync=off',
      '-c',
      'synchronous_commit=off',
      '-c',
      'full_page_writes=off',
      '-c',
      'max_connections=300',
      '-c',
      'shared_buffers=128MB',
    ],
    onLog: () => {},
    onError: () => {},
  });
  let watchdog: ChildProcess | null = null;
  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      if (watchdog?.pid && isAlive(watchdog.pid)) {
        try {
          watchdog.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
      // The library's stop waits for the process to exit with no time limit. Give it a
      // grace period, then kill the postmaster by the pid in its data directory.
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'timeout'>((r) => {
        timer = setTimeout(() => r('timeout'), 10_000);
        timer.unref();
      });
      const outcome = await Promise.race([
        server.stop().then(
          () => 'stopped' as const,
          () => 'failed' as const,
        ),
        timedOut,
      ]);
      clearTimeout(timer);
      if (outcome !== 'stopped') await killPostmaster(dataDir, 2000);
      rmSync(dataDir, { recursive: true, force: true });
    })());
  try {
    await server.initialise();
    watchdog = spawnWatchdog(dataDir);
    await server.start();
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    stop,
  };
}
