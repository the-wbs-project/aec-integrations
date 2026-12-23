/**
 * pg-migrate.ts: apply the app database's Postgres migrations, then upsert the three
 * reference seeds (AECI-2633, DRAFT for the AECI-2594 move, pending the go ruling AECI-2600).
 *
 * Replaces `scripts/d1-apply-migrations.sh` on every deployed tier once the flip lands. It
 * connects DIRECTLY as the migrator role (`AECI_PG_URL_<TIER>_MIGRATOR`, through
 * `scripts/lib/pg-script.ts`), never through Hyperdrive: Hyperdrive is the Worker's path, and
 * DDL wants one plain session (ADR 0065 §2.1).
 *
 * WHAT IT DOES
 *   1. Reads the Drizzle migrations folder (`meta/_journal.json` plus one `.sql` per entry).
 *   2. Takes a session advisory lock, so two runs on one database (a staging deploy and
 *      refresh-staging) apply one after the other, never interleaved.
 *   3. Lists the pending migrations exactly as the drizzle-orm migrator decides them: every
 *      journal entry whose `when` is later than the newest `created_at` in
 *      `drizzle.__drizzle_migrations`.
 *   4. With `--apply`: runs the `drizzle-orm/node-postgres` migrator (all pending
 *      migrations in one transaction), then each reference seed in its own transaction, in
 *      the order the D1 script used: `taxonomy.sql`, `data-objects.sql`, `trades.sql`. The
 *      seeds are idempotent upserts keyed on deterministic UUIDv5(slug) ids that never
 *      delete. Then it re-reads the ledger and fails if anything is still pending.
 *
 * RETRIES. A transient failure (a dropped or refused connection, a server restart,
 * too many connections, a serialization failure) retries the whole run, up to
 * `AECI_PG_MIGRATE_MAX_ATTEMPTS` (default 5) with a linear backoff of
 * `AECI_PG_MIGRATE_RETRY_BASE_SECONDS` x attempt (default 5). That is safe for the same
 * reason the D1 script's blanket retry was: the migration ledger makes a re-run apply only
 * what is pending, the migrations run in one transaction, and the seeds are upserts. Unlike
 * the D1 script it does NOT retry everything. A SQL error in a migration fails at once.
 *
 * DRY RUN BY DEFAULT. Without `--apply` it connects, lists what is pending and the seeds it
 * would run, and writes nothing. `--check` makes a dry run exit 3 when anything is pending:
 * `scripts/api-manual-deploy.sh` uses it as its pending-migrations guard.
 *
 * Usage (from the repo root):
 *   pnpm --filter @aeci/api db:migrate:pg -- --env staging
 *   pnpm --filter @aeci/api db:migrate:pg -- --env staging --apply
 *   pnpm --filter @aeci/api db:migrate:pg -- --env production --apply --allow-production
 *   pnpm --filter @aeci/api db:migrate:pg -- --env staging --check
 *   pnpm --filter @aeci/api db:migrate:pg -- --local --create-database --apply
 *
 * Flags:
 *   --env local|staging|demo|production (or --local)   the tier; picks the env var
 *   --apply                       write. Dry run otherwise
 *   --check                       dry run only: exit 3 when a migration is pending
 *   --allow-production            required for any production run, dry or not
 *   --migrations <dir>            the Drizzle migrations folder. Default apps/api/migrations-pg
 *   --seed-dir <dir>              the folder holding the three reference seeds. Default apps/api/seed
 *   --no-seeds                    migrations only
 *   --create-database             local tier only: create the database first if missing,
 *                                 with the locale from AECI_PG_LOCALE (CI's local-postgres action)
 *
 * Relative paths resolve against the current directory.
 *
 * Exit codes: 0 done (or nothing pending); 1 failed; 2 bad arguments; 3 `--check` found
 * pending migrations.
 *
 * See docs/migrations.md and docs/CICD_PLAN.md.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator';
import type pg from 'pg';

import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import {
  connectPg,
  createDatabaseSql,
  describePgTarget,
  parsePgScriptArgs,
  PgScriptError,
  pgLocale,
  redactedErrorMessage,
  resolvePgConnectionString,
  type PgScriptArgs,
} from './lib/pg-script';

const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_MIGRATIONS_DIR = join(API_DIR, 'migrations-pg');
export const DEFAULT_SEED_DIR = join(API_DIR, 'seed');

/** The three reference seeds, in the order `d1-apply-migrations.sh` applied them. */
export const REFERENCE_SEEDS = ['taxonomy.sql', 'data-objects.sql', 'trades.sql'] as const;

/** drizzle-orm's defaults for the node-postgres migrator. */
export const MIGRATIONS_SCHEMA = 'drizzle';
export const MIGRATIONS_TABLE = '__drizzle_migrations';

/** Session advisory lock key that serializes runners on one database. */
export const MIGRATE_LOCK_KEY = 2594_2633;

const APPLICATION_NAME = 'aeci-pg-migrate';

/** Connection-level SQLSTATEs and classes worth a retry. */
const TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '53300', // too_many_connections
  '55P03', // lock_not_available
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);
const TRANSIENT_NODE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
const TRANSIENT_MESSAGES = [
  /Connection terminated/i,
  /connection timeout/i,
  /timeout expired/i,
  /server closed the connection unexpectedly/i,
];

/** True when `err` (or any error on its `cause` chain) is a failure a retry can clear. */
export function isTransientPgError(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (TRANSIENT_SQLSTATES.has(code) || code.startsWith('08')) return true;
      if (TRANSIENT_NODE_CODES.has(code)) return true;
    }
    const message = e instanceof Error ? e.message : '';
    if (TRANSIENT_MESSAGES.some((re) => re.test(message))) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

export interface MigrateArgs extends PgScriptArgs {
  check: boolean;
  migrationsDir: string;
  seedDir: string;
  seeds: boolean;
  createDatabase: boolean;
}

export type MigrateParse = { ok: true; args: MigrateArgs } | { ok: false; error: string };

export function parseMigrateArgs(argv: readonly string[], cwd = process.cwd()): MigrateParse {
  const base = parsePgScriptArgs(argv, { role: 'migrator', supportsDryRun: true });
  if (!base.ok) return base;
  let check = false;
  let migrationsDir = DEFAULT_MIGRATIONS_DIR;
  let seedDir = DEFAULT_SEED_DIR;
  let seeds = true;
  let createDatabase = false;
  const rest = base.args.rest;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const [flag, inline] = a.includes('=')
      ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]
      : [a, undefined];
    const value = (): string | undefined => inline ?? rest[++i];
    if (a === '--check') check = true;
    else if (a === '--no-seeds') seeds = false;
    else if (a === '--create-database') createDatabase = true;
    else if (flag === '--migrations') {
      const v = value();
      if (!v) return { ok: false, error: '--migrations needs a folder.' };
      migrationsDir = resolve(cwd, v);
    } else if (flag === '--seed-dir') {
      const v = value();
      if (!v) return { ok: false, error: '--seed-dir needs a folder.' };
      seedDir = resolve(cwd, v);
    } else return { ok: false, error: `Unknown argument "${a}".` };
  }
  if (check && !base.args.dryRun) {
    return { ok: false, error: '--check is a dry run. Do not pass --apply with it.' };
  }
  if (createDatabase && base.args.tier !== 'local') {
    return {
      ok: false,
      error:
        '--create-database is for the local tier only. An operator creates deployed databases.',
    };
  }
  return {
    ok: true,
    args: { ...base.args, rest: [], check, migrationsDir, seedDir, seeds, createDatabase },
  };
}

export interface LedgerState {
  /** Journal entries the migrator would apply, in journal order. */
  pending: MigrationMeta[];
  /** Rows in the ledger. */
  appliedCount: number;
}

/** Read the ledger and compute what is pending, with the drizzle migrator's own rule. */
export async function readLedger(
  client: pg.Client,
  migrations: readonly MigrationMeta[],
): Promise<LedgerState> {
  const reg = await client.query<{ t: string | null }>(`SELECT to_regclass($1) AS t`, [
    `"${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}"`,
  ]);
  if (!reg.rows[0]?.t) return { pending: [...migrations], appliedCount: 0 };
  const res = await client.query<{ n: string; last: string | null }>(
    `SELECT count(*)::text AS n, max(created_at)::text AS last FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}"`,
  );
  const last = res.rows[0]?.last == null ? null : Number(res.rows[0].last);
  return {
    pending: migrations.filter((m) => last === null || last < m.folderMillis),
    appliedCount: Number(res.rows[0]?.n ?? 0),
  };
}

export interface Io {
  log: (line: string) => void;
  error: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
}

const defaultIo: Io = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  env: process.env,
  cwd: process.cwd(),
};

function positiveInt(raw: string | undefined, fallback: number, allowZero = false): number {
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isInteger(n) && (allowZero ? n >= 0 : n > 0) ? n : fallback;
}

function journalTag(m: MigrationMeta, journal: readonly { when: number; tag: string }[]): string {
  return journal.find((e) => e.when === m.folderMillis)?.tag ?? String(m.folderMillis);
}

async function ensureDatabase(args: MigrateArgs, io: Io): Promise<void> {
  const connectionString = resolvePgConnectionString(args, io.env);
  const name = decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ''));
  if (!name) throw new PgScriptError(`${args.envVar} names no database.`);
  const locale = pgLocale(io.env);
  const sql = createDatabaseSql(name, locale);
  const admin = await connectPg(args, {
    env: io.env,
    applicationName: APPLICATION_NAME,
    database: 'postgres',
  });
  try {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount) {
      io.log(`Database "${name}" exists.`);
      return;
    }
    await admin.query(sql);
    io.log(`Created database "${name}" with locale ${locale}.`);
  } finally {
    await admin.end().catch(() => {});
  }
}

async function runSeed(client: pg.Client, path: string): Promise<void> {
  const text = readFileSync(path, 'utf8');
  await client.query('BEGIN');
  try {
    // No parameters, so `pg` sends the simple query protocol, which runs a file of
    // several statements in one round trip.
    await client.query(text);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/** One attempt: connect, lock, read the ledger, and (with --apply) migrate and seed. */
async function attempt(
  args: MigrateArgs,
  io: Io,
  migrations: readonly MigrationMeta[],
  journal: readonly { when: number; tag: string }[],
  seedPaths: readonly string[],
): Promise<number> {
  const client = await connectPg(args, { env: io.env, applicationName: APPLICATION_NAME });
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATE_LOCK_KEY]);
    const before = await readLedger(client, migrations);
    io.log(
      `Ledger: ${before.appliedCount} applied, ${before.pending.length} pending of ${migrations.length} in the folder.`,
    );
    for (const m of before.pending) io.log(`  pending: ${journalTag(m, journal)}`);

    if (args.dryRun) {
      if (seedPaths.length)
        io.log(`Would then upsert seeds: ${seedPaths.map((p) => p.split('/').pop()).join(', ')}.`);
      if (args.check && before.pending.length > 0) {
        io.error(`${before.pending.length} migration(s) pending on ${args.tier}.`);
        return 3;
      }
      io.log(
        args.check
          ? 'No migrations pending.'
          : 'Dry run. Nothing written. Re-run with --apply to write.',
      );
      return 0;
    }

    if (before.pending.length > 0) {
      await migrate(drizzle(client), {
        migrationsFolder: args.migrationsDir,
        migrationsSchema: MIGRATIONS_SCHEMA,
        migrationsTable: MIGRATIONS_TABLE,
      });
      io.log(`Applied ${before.pending.length} migration(s).`);
    }
    for (const path of seedPaths) {
      await runSeed(client, path);
      io.log(`Seeded ${path.split('/').pop()}.`);
    }
    const after = await readLedger(client, migrations);
    if (after.pending.length > 0) {
      io.error(
        `${after.pending.length} migration(s) still pending after the run. Check the journal's "when" values: the migrator skips an entry older than the newest one applied.`,
      );
      return 1;
    }
    io.log(`Schema current on ${args.tier}: ${after.appliedCount} migration(s) in the ledger.`);
    return 0;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATE_LOCK_KEY]).catch(() => {});
    await client.end().catch(() => {});
  }
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  const parsed = parseMigrateArgs(argv, io.cwd);
  if (!parsed.ok) {
    io.error(parsed.error);
    return 2;
  }
  const args = parsed.args;

  let migrations: MigrationMeta[];
  let journal: { when: number; tag: string }[];
  try {
    migrations = readMigrationFiles({ migrationsFolder: args.migrationsDir });
    journal = (
      JSON.parse(readFileSync(join(args.migrationsDir, 'meta/_journal.json'), 'utf8')) as {
        entries: { when: number; tag: string }[];
      }
    ).entries;
  } catch (err) {
    io.error(
      `Cannot read the migrations folder ${args.migrationsDir}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
  const seedPaths = args.seeds ? REFERENCE_SEEDS.map((f) => join(args.seedDir, f)) : [];
  const missing = seedPaths.filter((p) => !existsSync(p));
  if (missing.length) {
    io.error(`Missing reference seed file(s): ${missing.join(', ')}.`);
    return 1;
  }

  io.log(`Target: ${describePgTarget(args)}${args.dryRun ? ' (dry run)' : ''}`);
  io.log(`Migrations: ${args.migrationsDir}`);

  const maxAttempts = positiveInt(io.env.AECI_PG_MIGRATE_MAX_ATTEMPTS, 5);
  const baseSeconds = positiveInt(io.env.AECI_PG_MIGRATE_RETRY_BASE_SECONDS, 5, true);

  let connectionString: string;
  try {
    connectionString = resolvePgConnectionString(args, io.env);
  } catch (err) {
    io.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  for (let n = 1; ; n++) {
    try {
      if (args.createDatabase && !args.dryRun) await ensureDatabase(args, io);
      return await attempt(args, io, migrations, journal, seedPaths);
    } catch (err) {
      const message = redactedErrorMessage(err, connectionString);
      if (!isTransientPgError(err)) {
        io.error(`Failed (not retried, the error is not transient): ${message}`);
        return 1;
      }
      if (n >= maxAttempts) {
        io.error(`Still failing after ${maxAttempts} attempts: ${message}`);
        return 1;
      }
      const wait = baseSeconds * n;
      io.error(
        `Attempt ${n}/${maxAttempts} hit a transient error: ${message}. Retrying in ${wait}s.`,
      );
      await io.sleep(wait * 1000);
    }
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      // Every connection error is scrubbed inside main. This prints only the message.
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
