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
 * unless a database of that name already exists. Returns true when it built one.
 * Built under a temporary name and renamed, so a crash never leaves a half-built
 * template behind under the real name.
 */
export async function ensureBaselineDatabase(
  url: string,
  name: string,
  opts: { isTemplate?: boolean } = {},
): Promise<boolean> {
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
      for (const file of pgMigrationFiles()) {
        for (const stmt of pgMigrationStatements(file)) await client.query(stmt);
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

/**
 * Start a throwaway embedded Postgres on a free port, tuned for tests: no fsync, no
 * synchronous commit, no full-page writes. Its data directory is deleted on stop.
 */
export async function startEmbeddedPg(opts: { dataDir?: string } = {}): Promise<RunningPg> {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const port = await freePort();
  const dataDir = opts.dataDir ?? join(defaultDataRoot(), `aeci-pg-test-${process.pid}-${port}`);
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
  await server.initialise();
  await server.start();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    stop: async () => {
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
