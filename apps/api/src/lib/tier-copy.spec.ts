/**
 * AECI-2637 (DRAFT, AECI-2594 move): the tier copy (`scripts/tier-copy.ts`) between two
 * local databases on the test run's embedded Postgres. No deployed database is reached.
 *
 * The end-to-end suite needs `pg_dump`, `pg_restore` and `psql` at the server's major
 * version or later on PATH (libpq 18). Without them it is skipped, and says so. The pure
 * suites always run.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';

import { pgUrlEnvVar } from '../../scripts/lib/pg-script';
import {
  assertTocExcludes,
  COPY_DESTINATIONS,
  LOG_TABLES,
  libpqEnv,
  logTablesEmptySql,
  parseTierCopyArgs,
  parseTocDataEntries,
  pgDumpArgs,
  preflightProblems,
  PRODUCTION_DEST_REFUSED,
  runTierCopy,
  toolMajor,
  truncateSql,
  type SchemaState,
  type TierCopyArgs,
} from '../../scripts/lib/tier-copy';
import { main } from '../../scripts/tier-copy';
import { dbName, withAdmin, withDatabase } from '../test/pg-server';

describe('parseTierCopyArgs', () => {
  it('refuses production as the destination, whatever else is passed', () => {
    for (const argv of [
      ['--source', 'staging', '--dest', 'production'],
      ['--source', 'staging', '--dest=production', '--apply', '--allow-production'],
    ]) {
      expect(parseTierCopyArgs(argv)).toEqual({ ok: false, error: PRODUCTION_DEST_REFUSED });
    }
    expect(COPY_DESTINATIONS).not.toContain('production');
  });

  it('needs --allow-production to read production, and a different destination', () => {
    const noFlag = parseTierCopyArgs(['--source', 'production', '--dest', 'staging']);
    expect(noFlag.ok).toBe(false);
    const same = parseTierCopyArgs(['--source', 'demo', '--dest', 'demo']);
    expect(same).toEqual({ ok: false, error: 'The source and the destination are the same.' });
    const ok = parseTierCopyArgs([
      '--source',
      'production',
      '--dest',
      'staging',
      '--allow-production',
    ]);
    expect(ok).toEqual({
      ok: true,
      args: {
        source: 'production',
        dest: 'staging',
        sourceEnvVar: pgUrlEnvVar('production', 'readonly'),
        destEnvVar: pgUrlEnvVar('staging', 'migrator'),
        allowProduction: true,
        dryRun: true,
      },
    });
  });

  it('writes only with --apply, and rejects unknown arguments', () => {
    const apply = parseTierCopyArgs(['--source=staging', '--dest=demo', '--apply']);
    expect(apply.ok && apply.args.dryRun).toBe(false);
    expect(parseTierCopyArgs(['--source', 'staging', '--dest', 'demo', '--force']).ok).toBe(false);
    expect(parseTierCopyArgs(['--dest', 'demo']).ok).toBe(false);
  });

  it('the CLI exits 1 on a production destination and never reads an env var', async () => {
    const errors: string[] = [];
    const code = await main(
      ['--source', 'staging', '--dest', 'production', '--apply'],
      {},
      () => {},
      (l) => errors.push(l),
    );
    expect(code).toBe(1);
    expect(errors).toEqual([PRODUCTION_DEST_REFUSED]);
  });

  it('the CLI names a missing env var without a value', async () => {
    const errors: string[] = [];
    const code = await main(
      ['--source', 'staging', '--dest', 'demo'],
      {},
      () => {},
      (l) => errors.push(l),
    );
    expect(code).toBe(1);
    expect(errors[0]).toContain(pgUrlEnvVar('staging', 'readonly'));
  });
});

describe('dump arguments and the TOC gate', () => {
  it('excludes every log table and every stack_* table by pattern', () => {
    const args = pgDumpArgs('/tmp/x.dump');
    for (const t of LOG_TABLES) expect(args).toContain(`--exclude-table-data=public.${t}`);
    expect(args).toContain('--exclude-table-data=public.stack_*');
    expect(args).toContain('--data-only');
    expect(args.join(' ')).not.toContain('postgres://');
  });

  it('parses TABLE DATA entries and refuses stack or log data', () => {
    const listing = [
      ';',
      '; Archive created at 2026-12-23',
      '4321; 0 16390 TABLE DATA public vendors postgres',
      '4322; 0 16391 TABLE DATA public products -',
      '4323; 0 0 SEQUENCE SET public page_views_id_seq postgres',
    ].join('\n');
    const entries = parseTocDataEntries(listing);
    expect(entries).toEqual([
      { schema: 'public', table: 'vendors' },
      { schema: 'public', table: 'products' },
    ]);
    expect(() => assertTocExcludes(entries)).not.toThrow();
    expect(() =>
      assertTocExcludes([...entries, { schema: 'public', table: 'stack_items' }]),
    ).toThrow(/stack_items/);
    expect(() => assertTocExcludes([{ schema: 'public', table: 'page_views' }])).toThrow(
      /log table/,
    );
  });

  it('maps a URL to libpq variables and refuses an unknown parameter', () => {
    expect(libpqEnv('postgres://u%40x:p%2Fw@db.example:6432/app?sslmode=verify-full')).toEqual({
      PGHOST: 'db.example',
      PGPORT: '6432',
      PGUSER: 'u@x',
      PGPASSWORD: 'p/w',
      PGDATABASE: 'app',
      PGSSLMODE: 'verify-full',
    });
    expect(() => libpqEnv('postgres://u:secretpw@h/d?weird=1')).toThrow(/weird/);
    expect(() => libpqEnv('postgres://u:secretpw@h/d?weird=1')).not.toThrow(/secretpw/);
  });

  it('builds the SQL around the replay', () => {
    expect(truncateSql(['b', 'a'])).toContain(
      'TRUNCATE TABLE\n  public."a",\n  public."b"\nRESTART IDENTITY;',
    );
    const verify = logTablesEmptySql(['audit_log', 'stack_items', 'vendors']);
    expect(verify).toContain('public."audit_log"');
    expect(verify).not.toContain('stack_items');
    expect(toolMajor('pg_dump (PostgreSQL) 18.4')).toBe(18);
    expect(toolMajor('nope')).toBeNull();
  });

  it('preflight reports a ledger or table-set mismatch', () => {
    const base: SchemaState = {
      tables: ['a', 'b'],
      migrations: { count: 2, last: '100' },
      serverVersionNum: 180000,
    };
    expect(preflightProblems(base, base)).toEqual([]);
    const behind = { ...base, migrations: { count: 1, last: '50' } };
    expect(preflightProblems(base, behind)[0]).toMatch(/migration ledgers differ/);
    const extra = { ...base, tables: ['a', 'b', 'c'] };
    expect(preflightProblems(base, extra)).toEqual(['Tables only on the destination: c.']);
  });
});

function toolsReady(): boolean {
  for (const tool of ['pg_dump', 'pg_restore', 'psql']) {
    const r = spawnSync(tool, ['--version'], { encoding: 'utf8' });
    const major = r.status === 0 ? toolMajor(r.stdout) : null;
    if (major === null || major < 18) return false;
  }
  return true;
}

const TOOLS = toolsReady();
if (!TOOLS) {
  console.warn(
    'tier-copy.spec: libpq 18 tools are not on PATH, so the end-to-end copy is skipped.',
  );
}

describe.skipIf(!TOOLS)('runTierCopy end to end on two local databases', () => {
  const url = inject('pgUrl');
  const template = inject('pgTemplate');
  const suffix = randomUUID().slice(0, 6);
  const sourceDb = dbName(`aeci_tc_src_${suffix}`);
  const destDb = dbName(`aeci_tc_dst_${suffix}`);
  let source: pg.Client;
  let dest: pg.Client;
  const NOW = '2026-12-23T00:00:00.000Z';

  async function seedTier(c: pg.Client, tag: string) {
    await c.query(`INSERT INTO profiles (id, created_at, updated_at) VALUES ($1, $2, $2)`, [
      `p-${tag}`,
      NOW,
    ]);
    await c.query(
      `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)`,
      [`v-${tag}`, `vendor-${tag}`, `Vendor ${tag}`, NOW],
    );
    await c.query(
      `INSERT INTO stack_groups (id, profile_id, label, position, created_at, updated_at)
       VALUES ($1, $2, 'My stack', 0, $3, $3)`,
      [`sg-${tag}`, `p-${tag}`, NOW],
    );
    await c.query(`INSERT INTO page_views (path, created_at) VALUES ('/products/:slug', $1)`, [
      NOW,
    ]);
    await c.query(
      `INSERT INTO audit_log (id, actor_type, action, created_at) VALUES ($1, 'system', 'test', $2)`,
      [`a-${tag}`, NOW],
    );
    // A self-referencing key. pg_dump warns that a data-only dump has no safe load order
    // for it, but a self-reference is safe: the whole table is one COPY, and Postgres
    // checks a non-deferrable foreign key at the end of the statement, not per row.
    // One statement, referencing row first: the key is checked at the end of the
    // statement, and the table's physical order (the dump's order) puts the reference
    // ahead of its target.
    await c.query(
      `INSERT INTO vendor_requests
         (id, kind, target_type, target_id, submitter_email, body, created_at, duplicate_of_request_id)
       VALUES ($1, 'claim', 'vendor', $3, 'a@example.com', 'b', $4, $2),
              ($2, 'claim', 'vendor', $3, 'a@example.com', 'b', $4, NULL)`,
      [`vr-a-${tag}`, `vr-b-${tag}`, `v-${tag}`, NOW],
    );
  }

  async function count(c: pg.Client, table: string): Promise<number> {
    const r = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table}`);
    return r.rows[0]!.n;
  }

  function args(over: Partial<TierCopyArgs> = {}): TierCopyArgs {
    return {
      source: 'staging',
      dest: 'demo',
      sourceEnvVar: 'unused',
      destEnvVar: 'unused',
      allowProduction: false,
      dryRun: false,
      ...over,
    };
  }

  function conns() {
    return {
      source: { client: source, connectionString: withDatabase(url, sourceDb) },
      dest: { client: dest, connectionString: withDatabase(url, destDb) },
    };
  }

  beforeAll(async () => {
    await withAdmin(url, async (admin) => {
      await admin.query(`CREATE DATABASE ${sourceDb} TEMPLATE ${dbName(template)}`);
      await admin.query(`CREATE DATABASE ${destDb} TEMPLATE ${dbName(template)}`);
    });
    source = new pg.Client({ connectionString: withDatabase(url, sourceDb) });
    dest = new pg.Client({ connectionString: withDatabase(url, destDb) });
    await source.connect();
    await dest.connect();
    await seedTier(source, 'src');
    await seedTier(dest, 'dst');
  }, 60_000);

  afterAll(async () => {
    await source?.end();
    await dest?.end();
    await withAdmin(url, async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS ${sourceDb} WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS ${destDb} WITH (FORCE)`);
    });
  });

  it('a dry run writes nothing', async () => {
    const report = await runTierCopy(args({ dryRun: true }), conns(), { log: () => {} });
    expect(report.dryRun).toBe(true);
    expect(report.stackTables).toEqual(expect.arrayContaining(['stack_groups', 'stack_items']));
    expect(report.copied.map((r) => r.table)).not.toContain('stack_groups');
    expect(report.copied.map((r) => r.table)).not.toContain('page_views');
    const v = await dest.query<{ id: string }>('SELECT id FROM vendors');
    expect(v.rows).toEqual([{ id: 'v-dst' }]);
  });

  it('refuses production as the destination before it reads anything', async () => {
    await expect(
      runTierCopy(args({ dest: 'production' as TierCopyArgs['dest'] }), conns(), {
        log: () => {},
      }),
    ).rejects.toThrow(/PRODUCTION_WRITE_REFUSED/);
    expect(await count(dest, 'vendors')).toBe(1);
  });

  it('copies the catalog, leaves stack_* and log tables empty, and keeps the source', async () => {
    const lines: string[] = [];
    const report = await runTierCopy(args(), conns(), { log: (l) => lines.push(l) });

    const vendors = await dest.query<{ id: string }>('SELECT id FROM vendors ORDER BY id');
    expect(vendors.rows).toEqual([{ id: 'v-src' }]);
    // The source's physical order, which the dump follows, has the reference first.
    const physical = await source.query('SELECT id FROM vendor_requests ORDER BY ctid');
    expect(physical.rows.map((r) => r.id)).toEqual(['vr-a-src', 'vr-b-src']);
    const dupes = await dest.query(
      'SELECT id, duplicate_of_request_id AS d FROM vendor_requests ORDER BY id',
    );
    expect(dupes.rows).toEqual([
      { id: 'vr-a-src', d: 'vr-b-src' },
      { id: 'vr-b-src', d: null },
    ]);
    // The replay never drops a key.
    const fk = await dest.query(
      `SELECT 1 FROM pg_constraint WHERE conname = 'vendor_requests_duplicate_of_fk'`,
    );
    expect(fk.rowCount).toBe(1);
    const profiles = await dest.query<{ id: string }>('SELECT id FROM profiles ORDER BY id');
    expect(profiles.rows).toEqual([{ id: 'p-src' }]);

    // Saved software lists: the source's row is not copied, the destination's is gone.
    expect(await count(dest, 'stack_groups')).toBe(0);
    expect(await count(dest, 'stack_items')).toBe(0);
    // Log tables arrive empty.
    for (const t of LOG_TABLES) expect(await count(dest, t)).toBe(0);
    // The source is untouched.
    expect(await count(source, 'stack_groups')).toBe(1);
    expect(await count(source, 'page_views')).toBe(1);
    expect(await count(source, 'audit_log')).toBe(1);

    expect(report.moved).toEqual([]);
    expect(report.copied.find((r) => r.table === 'vendors')).toMatchObject({
      sourceRows: 1,
      destRows: 1,
    });
    expect(lines.join('\n')).not.toContain('postgres://');
  }, 60_000);

  it('a second copy is idempotent and a log table takes new rows', async () => {
    await runTierCopy(args(), conns(), { log: () => {} });
    expect(await count(dest, 'vendors')).toBe(1);
    const r = await dest.query<{ id: number }>(
      `INSERT INTO page_views (path, created_at) VALUES ('/', $1) RETURNING id`,
      [NOW],
    );
    // The dump carries each sequence's position, log tables' too, so an id never repeats one
    // the source handed out.
    expect(r.rows[0]!.id).toBeGreaterThanOrEqual(2);
    await dest.query('DELETE FROM page_views');
  }, 60_000);

  it('the CLI runs the copy end to end from the two env vars, and prints no secret', async () => {
    await dest.query(
      `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('v-cli', 'v-cli', 'CLI', $1, $1)`,
      [NOW],
    );
    const lines: string[] = [];
    const env = {
      [pgUrlEnvVar('staging', 'readonly')]: withDatabase(url, sourceDb),
      [pgUrlEnvVar('demo', 'migrator')]: withDatabase(url, destDb),
    };
    const code = await main(
      ['--source', 'staging', '--dest', 'demo', '--apply'],
      env,
      (l) => lines.push(l),
      (l) => lines.push(l),
    );
    expect(code).toBe(0);
    expect((await dest.query('SELECT id FROM vendors ORDER BY id')).rows).toEqual([
      { id: 'v-src' },
    ]);
    const password = new URL(url).password;
    expect(lines.join('\n')).not.toContain(password);
  }, 60_000);

  it('refuses when the migration ledgers differ, and writes nothing', async () => {
    await dest.query('CREATE SCHEMA IF NOT EXISTS drizzle');
    await dest.query(
      'CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)',
    );
    await dest.query(`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('x', 1)`);
    try {
      await expect(runTierCopy(args(), conns(), { log: () => {} })).rejects.toThrow(
        /migration ledgers differ/,
      );
    } finally {
      await dest.query('DROP SCHEMA drizzle CASCADE');
    }
  });
});
