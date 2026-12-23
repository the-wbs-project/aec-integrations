/**
 * AECI-2633 (DRAFT, AECI-2594 move): `scripts/pg-migrate.ts`, the Postgres migration runner
 * that replaces `scripts/d1-apply-migrations.sh`. Runs against a real local Postgres
 * (`src/test/script-pg-server.ts`) with the fixture migrations and seeds in
 * `scripts/fixtures/pg-migrate/`. No deployed database is reached.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { pgUrlEnvVar } from '../../scripts/lib/pg-script';
import {
  DEFAULT_MIGRATIONS_DIR,
  DEFAULT_SEED_DIR,
  isTransientPgError,
  main,
  parseMigrateArgs,
  REFERENCE_SEEDS,
  type Io,
} from '../../scripts/pg-migrate';
import {
  freePort,
  SCRIPT_PG_PASSWORD,
  startScriptPg,
  type ScriptPgServer,
} from '../test/script-pg-server';

const FIXTURE = resolve(__dirname, '../../scripts/fixtures/pg-migrate');
const MIGRATIONS = join(FIXTURE, 'migrations');
const SEEDS = join(FIXTURE, 'seed');
const LOCAL = pgUrlEnvVar('local', 'migrator');
const STAGING = pgUrlEnvVar('staging', 'migrator');

let pg: ScriptPgServer;
let dbCounter = 0;
const tmpDirs: string[] = [];

beforeAll(async () => {
  pg = await startScriptPg();
}, 120_000);
afterAll(async () => {
  await pg?.stop();
});
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

async function freshDb(): Promise<string> {
  const name = `migrate_spec_${++dbCounter}`;
  await pg.createDatabase(name);
  return name;
}

function io(env: Record<string, string | undefined>) {
  const out: string[] = [];
  const err: string[] = [];
  const sleep = vi.fn(async () => {});
  const value: Io = {
    log: (l) => out.push(l),
    error: (l) => err.push(l),
    sleep,
    env: { AECI_PG_MIGRATE_RETRY_BASE_SECONDS: '0', ...env },
    cwd: process.cwd(),
  };
  return { io: value, out, err, sleep, all: () => [...out, ...err].join('\n') };
}

const fixtureArgs = ['--migrations', MIGRATIONS, '--seed-dir', SEEDS];

async function tables(db: string): Promise<string[]> {
  const rows = await pg.query<{ t: string }>(
    `SELECT table_schema || '.' || table_name AS t FROM information_schema.tables
     WHERE table_schema IN ('public', 'drizzle') ORDER BY 1`,
    db,
  );
  return rows.map((r) => r.t);
}

describe('parseMigrateArgs', () => {
  it('defaults the folders, the migrator role and a dry run', () => {
    const r = parseMigrateArgs(['--env', 'staging']);
    expect(r).toMatchObject({
      ok: true,
      args: {
        tier: 'staging',
        role: 'migrator',
        envVar: STAGING,
        dryRun: true,
        migrationsDir: DEFAULT_MIGRATIONS_DIR,
        seedDir: DEFAULT_SEED_DIR,
        seeds: true,
      },
    });
    expect(DEFAULT_MIGRATIONS_DIR).toMatch(/apps\/api\/migrations-pg$/);
    expect(DEFAULT_SEED_DIR).toMatch(/apps\/api\/seed$/);
  });

  it('resolves relative folders against the given cwd', () => {
    const r = parseMigrateArgs(['--local', '--migrations=m', '--seed-dir', 's'], '/work');
    expect(r).toMatchObject({ ok: true, args: { migrationsDir: '/work/m', seedDir: '/work/s' } });
  });

  it('refuses --check with --apply, --create-database off local, and unknown flags', () => {
    expect(parseMigrateArgs(['--local', '--check', '--apply']).ok).toBe(false);
    expect(parseMigrateArgs(['--env', 'staging', '--create-database']).ok).toBe(false);
    expect(parseMigrateArgs(['--local', '--frobnicate']).ok).toBe(false);
  });

  it('applies the shared production guard', () => {
    expect(parseMigrateArgs(['--env', 'production', '--apply']).ok).toBe(false);
    expect(parseMigrateArgs(['--env', 'production', '--apply', '--allow-production']).ok).toBe(
      true,
    );
  });

  it('upserts the same three seeds the D1 script did, in its order', () => {
    expect(REFERENCE_SEEDS).toEqual(['taxonomy.sql', 'data-objects.sql', 'trades.sql']);
    const sh = readFileSync(
      resolve(__dirname, '../../../../scripts/d1-apply-migrations.sh'),
      'utf8',
    );
    const order = REFERENCE_SEEDS.map((s) => sh.indexOf(`--file=seed/${s}`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('isTransientPgError', () => {
  it('retries connection loss, restarts, overload and serialization failures', () => {
    for (const code of [
      'ECONNREFUSED',
      'ECONNRESET',
      '08006',
      '57P01',
      '53300',
      '40001',
      '40P01',
    ]) {
      expect(isTransientPgError(Object.assign(new Error('x'), { code }))).toBe(true);
    }
    expect(isTransientPgError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isTransientPgError(new Error('wrap', { cause: { code: 'ECONNREFUSED' } }))).toBe(true);
  });

  it('does not retry a SQL error, a bad login or a missing database', () => {
    for (const code of ['42601', '42P01', '28P01', '3D000', '23505']) {
      expect(isTransientPgError(Object.assign(new Error('x'), { code }))).toBe(false);
    }
  });
});

describe('main on a real Postgres', () => {
  it('dry run lists both pending migrations and writes nothing', async () => {
    const db = await freshDb();
    const t = io({ [LOCAL]: pg.url(db) });
    expect(await main(['--local', ...fixtureArgs], t.io)).toBe(0);
    expect(t.out).toContain('  pending: 0000_baseline');
    expect(t.out).toContain('  pending: 0001_trades');
    expect(t.all()).toMatch(/Dry run\. Nothing written/);
    expect(await tables(db)).toEqual([]);
  });

  it('--check exits 3 while migrations are pending and 0 once applied', async () => {
    const db = await freshDb();
    const env = { [LOCAL]: pg.url(db) };
    expect(await main(['--local', '--check', ...fixtureArgs], io(env).io)).toBe(3);
    expect(await main(['--local', '--apply', ...fixtureArgs], io(env).io)).toBe(0);
    const t = io(env);
    expect(await main(['--local', '--check', ...fixtureArgs], t.io)).toBe(0);
    expect(t.out).toContain('No migrations pending.');
  });

  it('--apply migrates, records the ledger and upserts the three seeds', async () => {
    const db = await freshDb();
    const t = io({ [LOCAL]: pg.url(db) });
    expect(await main(['--local', '--apply', ...fixtureArgs], t.io)).toBe(0);
    expect(await tables(db)).toEqual([
      'drizzle.__drizzle_migrations',
      'public.data_objects',
      'public.taxonomy_terms',
      'public.taxonomy_trades',
    ]);
    const ledger = await pg.query<{ created_at: string }>(
      'SELECT created_at::text FROM drizzle.__drizzle_migrations ORDER BY id',
      db,
    );
    expect(ledger.map((r) => r.created_at)).toEqual(['1766448000000', '1766534400000']);
    const counts = await pg.query<{ terms: string; objects: string; trades: string }>(
      `SELECT (SELECT count(*) FROM taxonomy_terms)::text AS terms,
              (SELECT count(*) FROM data_objects)::text AS objects,
              (SELECT count(*) FROM taxonomy_trades)::text AS trades`,
      db,
    );
    expect(counts[0]).toEqual({ terms: '2', objects: '2', trades: '1' });
    expect(t.out).toContain('Applied 2 migration(s).');
    expect(t.out.filter((l) => l.startsWith('Seeded '))).toEqual([
      'Seeded taxonomy.sql.',
      'Seeded data-objects.sql.',
      'Seeded trades.sql.',
    ]);
  });

  it('a second --apply applies nothing and the seeds converge to the same rows', async () => {
    const db = await freshDb();
    const env = { [LOCAL]: pg.url(db) };
    expect(await main(['--local', '--apply', ...fixtureArgs], io(env).io)).toBe(0);
    const before = await pg.query('SELECT slug, name FROM taxonomy_terms ORDER BY slug', db);
    const t = io(env);
    expect(await main(['--local', '--apply', ...fixtureArgs], t.io)).toBe(0);
    expect(t.out.some((l) => l.startsWith('Applied '))).toBe(false);
    expect(await pg.query('SELECT slug, name FROM taxonomy_terms ORDER BY slug', db)).toEqual(
      before,
    );
    const n = await pg.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations',
      db,
    );
    expect(n[0]!.n).toBe('2');
  });

  it('applies only a newly added migration', async () => {
    const db = await freshDb();
    const env = { [LOCAL]: pg.url(db) };
    const dir = mkdtempSync(join(tmpdir(), 'aeci-pg-migrate-'));
    tmpDirs.push(dir);
    cpSync(MIGRATIONS, dir, { recursive: true });
    const args = ['--local', '--apply', '--migrations', dir, '--seed-dir', SEEDS];
    expect(await main(args, io(env).io)).toBe(0);

    const journalPath = join(dir, 'meta/_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    journal.entries.push({
      idx: 2,
      version: '7',
      when: 1766620800000,
      tag: '0002_note',
      breakpoints: true,
    });
    writeFileSync(journalPath, JSON.stringify(journal));
    writeFileSync(
      join(dir, '0002_note.sql'),
      'ALTER TABLE "taxonomy_terms" ADD COLUMN "note" text;',
    );

    const t = io(env);
    expect(await main(['--local', '--check', '--migrations', dir, '--no-seeds'], t.io)).toBe(3);
    expect(t.out).toEqual(expect.arrayContaining(['  pending: 0002_note']));
    expect(t.out).not.toContain('  pending: 0000_baseline');
    expect(await main(args, io(env).io)).toBe(0);
    const cols = await pg.query<{ c: string }>(
      `SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'taxonomy_terms' AND column_name = 'note'`,
      db,
    );
    expect(cols).toHaveLength(1);
  });

  it('a SQL error fails at once, is not retried, and leaves no partial migration', async () => {
    const db = await freshDb();
    const dir = mkdtempSync(join(tmpdir(), 'aeci-pg-migrate-'));
    tmpDirs.push(dir);
    cpSync(MIGRATIONS, dir, { recursive: true });
    writeFileSync(
      join(dir, '0001_trades.sql'),
      'CREATE TABLE "ok_table" ("id" text);\n--> statement-breakpoint\nCREATE TABLE oops (;',
    );
    const t = io({ [LOCAL]: pg.url(db) });
    expect(await main(['--local', '--apply', '--migrations', dir, '--no-seeds'], t.io)).toBe(1);
    expect(t.sleep).not.toHaveBeenCalled();
    expect(t.all()).toMatch(/not retried/);
    // The migrator runs every pending migration in one transaction, so 0000 rolled back too.
    expect(await tables(db)).toEqual(['drizzle.__drizzle_migrations']);
  });

  it('retries a refused connection with backoff, then gives up', async () => {
    const port = await freePort();
    const cs = `postgres://postgres:${SCRIPT_PG_PASSWORD}@127.0.0.1:${port}/nowhere`;
    const t = io({
      [LOCAL]: cs,
      AECI_PG_MIGRATE_MAX_ATTEMPTS: '3',
      AECI_PG_MIGRATE_RETRY_BASE_SECONDS: '2',
    });
    expect(await main(['--local', '--apply', ...fixtureArgs], t.io)).toBe(1);
    expect(t.sleep.mock.calls).toEqual([[2000], [4000]]);
    expect(t.all()).toMatch(/Still failing after 3 attempts/);
    expect(t.all()).not.toContain(SCRIPT_PG_PASSWORD);
    expect(t.all()).not.toContain(cs);
  });

  it('never prints the connection string or its password', async () => {
    const db = await freshDb();
    const cs = pg.url(db);
    const t = io({ [LOCAL]: cs });
    expect(await main(['--local', '--apply', ...fixtureArgs], t.io)).toBe(0);
    const bad = io({ [LOCAL]: pg.url(db, { password: 'not-the-Pa55' }) });
    expect(await main(['--local', '--apply', ...fixtureArgs], bad.io)).toBe(1);
    for (const text of [t.all(), bad.all()]) {
      expect(text).not.toContain(SCRIPT_PG_PASSWORD);
      expect(text).not.toContain('not-the-Pa55');
      expect(text).not.toContain(`127.0.0.1:${pg.port}`);
    }
    expect(bad.all()).toContain(LOCAL);
  });

  it('refuses production without --allow-production before connecting', async () => {
    const t = io({});
    expect(await main(['--env', 'production', '--apply', ...fixtureArgs], t.io)).toBe(2);
    expect(t.err.join('\n')).toMatch(/--allow-production/);
  });

  it('names the missing env var', async () => {
    const t = io({});
    expect(await main(['--env', 'staging', ...fixtureArgs], t.io)).toBe(1);
    expect(t.err.join('\n')).toContain(STAGING);
  });

  it('fails on a missing seed file or a folder with no journal', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'aeci-pg-migrate-'));
    tmpDirs.push(empty);
    const env = { [LOCAL]: pg.url('postgres') };
    const a = io(env);
    expect(await main(['--local', '--migrations', MIGRATIONS, '--seed-dir', empty], a.io)).toBe(1);
    expect(a.err.join('\n')).toMatch(/Missing reference seed/);
    const b = io(env);
    expect(await main(['--local', '--migrations', empty, '--no-seeds'], b.io)).toBe(1);
    expect(b.err.join('\n')).toMatch(/Cannot read the migrations folder/);
  });

  it.each(['C', 'C.UTF-8'])(
    '--create-database creates the database once under AECI_PG_LOCALE=%s',
    async (locale) => {
      const name = `migrate_spec_created_${locale === 'C' ? 'libc' : 'builtin'}`;
      const env = { [LOCAL]: pg.url(name), AECI_PG_LOCALE: locale };
      const t = io(env);
      expect(await main(['--local', '--create-database', '--apply', ...fixtureArgs], t.io)).toBe(0);
      expect(t.out.some((l) => l.startsWith(`Created database "${name}"`))).toBe(true);
      const again = io(env);
      expect(
        await main(['--local', '--create-database', '--apply', ...fixtureArgs], again.io),
      ).toBe(0);
      expect(again.out).toContain(`Database "${name}" exists.`);
      const row = await pg.query<{ provider: string }>(
        `SELECT datlocprovider::text AS provider FROM pg_database WHERE datname = '${name}'`,
      );
      expect(row[0]!.provider).toBe(locale === 'C' ? 'c' : 'b');
    },
  );
});
