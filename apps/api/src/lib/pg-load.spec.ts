/**
 * AECI-2641 (DRAFT, AECI-2594 move): `scripts/pg-load.ts` end to end on a real local
 * Postgres (`src/test/script-pg-server.ts`). No deployed database is reached.
 *
 * Two suites:
 *   - Edge cases, always on the fixture target `scripts/fixtures/pg-load/schema.sql` and the
 *     fixture export beside it: booleans, json against jsonb, identity sequences, FK order,
 *     NULL against the empty string, a U+0000 failure, invalid UTF-8 and type mismatches.
 *   - A full preflight, load and verify. When `apps/api/migrations-pg/` exists (the
 *     Postgres baseline, AECI-2619) the target is that baseline and the export is built
 *     from the archived D1 migrations (`migrations-sqlite-archive/`) plus the last SQLite
 *     seeds, frozen as a fixture in `scripts/fixtures/pg-load/sqlite-seeds/` (AECI-2630
 *     ported `seed/` to Postgres SQL). Until then it falls back to the fixture.
 *
 * `AECI_PG_LOAD_BENCH=1` adds a timed load of a synthetic export of about 170 MB.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { pgUrlEnvVar } from '../../scripts/lib/pg-script';
import { main, type Io } from '../../scripts/pg-load';
import { main as migrateMain } from '../../scripts/pg-migrate';
import { startScriptPg, type ScriptPgServer } from '../test/script-pg-server';

const API_DIR = resolve(__dirname, '../..');
const FIXTURE = join(API_DIR, 'scripts/fixtures/pg-load');
const BASELINE_DIR = join(API_DIR, 'migrations-pg');
const D1_MIGRATIONS_DIR = join(API_DIR, 'migrations-sqlite-archive');
const SQLITE_SEEDS_DIR = join(FIXTURE, 'sqlite-seeds');
/** The `db:seed:local` order the SQLite seeds were applied in, frozen with them. */
const SQLITE_SEED_ORDER = [
  'taxonomy.sql',
  'data-objects.sql',
  'trades.sql',
  'catalog.sql',
  'phase2-fixtures.sql',
  'auth-fixtures.sql',
  'connector-fixtures.sql',
  'sync-service-owner-fixtures.sql',
  'extension-fixtures.sql',
  'review-response-fixtures.sql',
  'review-update-fixtures.sql',
  'long-list-fixtures.sql',
  'product-relations-fixtures.sql',
  'connector-lists-fixtures.sql',
  'search-console-fixtures.sql',
  'taxonomy-counts.sql',
];
const LOCAL_RO = pgUrlEnvVar('local', 'readonly');
const LOCAL_MIGRATOR = pgUrlEnvVar('local', 'migrator');

let pg: ScriptPgServer;
let tmp: string;
let dbCounter = 0;

beforeAll(async () => {
  pg = await startScriptPg();
  tmp = mkdtempSync(join(process.env.AECI_PG_TEST_TMPDIR || tmpdir(), 'aeci-pg-load-'));
}, 120_000);
afterAll(async () => {
  await pg?.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function envFor(db: string): Record<string, string> {
  return { [LOCAL_RO]: pg.url(db), [LOCAL_MIGRATOR]: pg.url(db) };
}

async function run(argv: string[], db: string, extraEnv: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    log: (l) => out.push(l),
    error: (l) => err.push(l),
    env: { ...envFor(db), ...extraEnv },
    cwd: tmp,
    now: () => performance.now(),
  };
  const code = await main(argv, io);
  return { code, out, err, all: [...out, ...err].join('\n') };
}

async function fixtureDb(): Promise<string> {
  const name = `pg_load_${++dbCounter}`;
  await pg.createDatabase(name);
  await pg.query(readFileSync(join(FIXTURE, 'schema.sql'), 'utf8'), name);
  return name;
}

function writeExport(name: string, sql: string): string {
  const path = join(tmp, name);
  writeFileSync(path, sql);
  return path;
}

const goodExport = () => readFileSync(join(FIXTURE, 'export.sql'), 'utf8');
const badRows = () => readFileSync(join(FIXTURE, 'export-bad-rows.sql'), 'utf8');

async function counts(db: string): Promise<Record<string, number>> {
  const rows = await pg.query<{ t: string; n: string }>(
    `SELECT 'vendors' AS t, count(*)::text AS n FROM vendors UNION ALL
     SELECT 'audit_log', count(*)::text FROM audit_log UNION ALL
     SELECT 'products', count(*)::text FROM products UNION ALL
     SELECT 'categories', count(*)::text FROM categories UNION ALL
     SELECT 'notes', count(*)::text FROM notes`,
    db,
  );
  return Object.fromEntries(rows.map((r) => [r.t, Number(r.n)]));
}

const LOADED = { vendors: 3, audit_log: 3, products: 4, categories: 3, notes: 3 };

describe('pg-load on the fixture target', () => {
  it('preflight passes a clean export and skips the D1 internal tables', async () => {
    const db = await fixtureDb();
    const file = writeExport('good.sql', goodExport());
    const r = await run(['preflight', '--local', '--export', file], db);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.all).toContain('Preflight clean: 5 tables, 16 rows checked.');
    expect(r.all).not.toContain('d1_migrations');
    expect(r.all).not.toContain('_cf_KV');
  });

  it('load is a dry run without --apply and writes nothing', async () => {
    const db = await fixtureDb();
    const file = writeExport('good.sql', goodExport());
    const r = await run(['load', '--local', '--export', file], db);
    expect(r.code).toBe(0);
    expect(r.all).toContain('Dry run. Nothing written.');
    const plan = r.out
      .filter((l) => /^ {2}\w+: \d+ rows$/.test(l))
      .map((l) => l.trim().split(':')[0]);
    expect(plan.indexOf('vendors')).toBeLessThan(plan.indexOf('audit_log'));
    expect(plan.indexOf('vendors')).toBeLessThan(plan.indexOf('products'));
    expect(await counts(db)).toEqual({
      vendors: 0,
      audit_log: 0,
      products: 0,
      categories: 0,
      notes: 0,
    });
  });

  it('loads, converts by target type, resets identity sequences, verifies, and reloads cleanly', async () => {
    const db = await fixtureDb();
    const file = writeExport('good.sql', goodExport());
    const load = await run(['load', '--local', '--export', file, '--apply'], db);
    expect(load.err).toEqual([]);
    expect(load.code).toBe(0);
    expect(load.all).toMatch(/Loaded 16 rows into 5 tables in [\d.]+ s\. Reset 2 sequence\(s\)\./);
    expect(load.all).toMatch(/ {2}audit_log: 3 rows in [\d.]+ s/);
    expect(await counts(db)).toEqual(LOADED);

    // Booleans from 0/1, bigint exact past 2^53, integer into double precision.
    const products = await pg.query<Record<string, string | boolean | number | null>>(
      `SELECT id, is_active, views::text AS views, rating, settings::text AS settings FROM products ORDER BY id`,
      db,
    );
    expect(products).toEqual([
      {
        id: 'p1',
        is_active: true,
        views: '9007199254740993',
        rating: 4.5,
        settings: '{"a": 1, "b": 2}',
      },
      { id: 'p2', is_active: false, views: '0', rating: null, settings: '[]' },
      { id: 'p3', is_active: true, views: '12', rating: 4, settings: '{}' },
      { id: 'p4', is_active: true, views: '1', rating: 0.1, settings: '{"n": 1500}' },
    ]);
    // json keeps its bytes, newline and quotes included. jsonb is re-encoded.
    const audit = await pg.query<{ id: string; payload: string }>(
      `SELECT id::text AS id, payload::text AS payload FROM audit_log ORDER BY id`,
      db,
    );
    expect(audit.map((a) => a.payload)).toEqual([
      '{"b":1, "a":[1,2]}',
      '{}',
      '{"note":"line one\\nline two",\n "quote":"say \\"hi\\""}',
    ]);
    // NULL stays NULL, the empty string stays empty, CRLF survives.
    const notes = await pg.query<{ body: string | null }>(
      `SELECT body FROM notes ORDER BY vendor_id, seq`,
      db,
    );
    expect(notes.map((n) => n.body)).toEqual(['', null, 'tab\tand\r\nnewline']);
    const vendors = await pg.query<{ name: string; profile: string | null }>(
      `SELECT name, profile::text AS profile FROM vendors ORDER BY id`,
      db,
    );
    expect(vendors).toEqual([
      { name: 'Acme, "Inc."', profile: '{"a": {"x": null, "y": true}, "z": 1}' },
      { name: '', profile: null },
      { name: 'Ünïcode café ☕', profile: 'null' },
    ]);

    // Sequences sit past each table's highest key.
    const next = await pg.query<{ id: string }>(
      `INSERT INTO audit_log (action, payload, created_at) VALUES ('x', '{}', 'now') RETURNING id::text AS id`,
      db,
    );
    expect(next[0]!.id).toBe('8');
    const cat = await pg.query<{ id: number }>(
      `INSERT INTO categories (slug) VALUES ('new') RETURNING id`,
      db,
    );
    expect(cat[0]!.id).toBe(11);
    await pg.query(`DELETE FROM audit_log WHERE id = 8; DELETE FROM categories WHERE id = 11`, db);

    const verify = await run(['verify', '--local', '--export', file], db);
    expect(verify.err).toEqual([]);
    expect(verify.code).toBe(0);
    expect(verify.all).toContain('ok   5 foreign keys and CHECKs hold on the target');
    expect(verify.all).toContain('VERIFY CLEAN.');

    // A rerun truncates and reloads: same rows, no duplicates, still clean.
    const again = await run(['load', '--local', '--export', file, '--apply'], db);
    expect(again.code).toBe(0);
    expect(await counts(db)).toEqual(LOADED);
    expect((await run(['verify', '--local', '--export', file], db)).code).toBe(0);
  }, 60_000);

  it('verify catches a changed row, a missing row and broken constraints', async () => {
    const db = await fixtureDb();
    const file = writeExport('good.sql', goodExport());
    expect((await run(['load', '--local', '--export', file, '--apply'], db)).code).toBe(0);

    await pg.query(`UPDATE vendors SET is_verified = false WHERE id = 'v1'`, db);
    await pg.query(`UPDATE notes SET body = NULL WHERE vendor_id = 'v1' AND seq = 1`, db);
    await pg.query(`DELETE FROM categories WHERE id = 10`, db);
    // Constraints added NOT VALID, so existing rows can break them.
    await pg.query(
      `ALTER TABLE products ADD CONSTRAINT products_views_small CHECK (views < 100) NOT VALID`,
      db,
    );
    await pg.query(
      `INSERT INTO vendors (id, name, created_at) VALUES ('orphan-parent', 'x', 'now')`,
      db,
    );
    await pg.query(
      `ALTER TABLE vendors ADD COLUMN buddy text;
       UPDATE vendors SET buddy = 'nobody' WHERE id = 'orphan-parent';
       ALTER TABLE vendors ADD CONSTRAINT vendors_buddy_fk FOREIGN KEY (buddy) REFERENCES vendors (id) NOT VALID`,
      db,
    );

    const r = await run(['verify', '--local', '--export', file], db);
    expect(r.code).toBe(1);
    expect(r.all).toMatch(/FAIL notes: export 3 rows [0-9a-f]{32}, Postgres 3 rows/);
    expect(r.all).toMatch(/FAIL categories: export 3 rows [0-9a-f]{32}, Postgres 2 rows/);
    expect(r.all).toContain('FAIL vendors: the export lacks column(s) buddy');
    expect(r.all).toContain('FAIL check products_views_small on products: 1 row(s) break it');
    expect(r.all).toContain('FAIL foreign key vendors_buddy_fk on vendors: 1 row(s) break it');
    expect(r.all).toContain('VERIFY FAILED');
  }, 60_000);

  it('preflight reports every bad value by table, column and key, and load refuses', async () => {
    const db = await fixtureDb();
    const good = writeExport('good.sql', goodExport());
    expect((await run(['load', '--local', '--export', good, '--apply'], db)).code).toBe(0);

    const bad = writeExport('bad.sql', `${goodExport()}\n${badRows()}`);
    const pre = await run(['preflight', '--local', '--export', bad], db);
    expect(pre.code).toBe(1);
    expect(pre.err).toEqual(
      expect.arrayContaining([
        'FAIL notes.body: invalid UTF-8: 1 row(s): vendor_id=v2,seq=2',
        'FAIL products.is_active: boolean out of range: 2: 1 row(s): id=p10',
        'FAIL products.rank: type mismatch: text into int4: 1 row(s): id=p9',
        'FAIL products.settings: invalid JSON: 1 row(s): id=p10',
        'FAIL vendors.name: contains U+0000: 1 row(s): id=v9',
      ]),
    );
    expect(pre.all).toContain('Preflight FAILED: 0 schema problem(s), 5 failing value group(s).');

    const load = await run(['load', '--local', '--export', bad, '--apply'], db);
    expect(load.code).toBe(1);
    expect(load.all).toContain('Load refused: preflight failed. The target was not touched.');
    expect(await counts(db)).toEqual(LOADED);
  }, 60_000);

  it('preflight fails on a table or column only one side has, and on bad bytes in the file', async () => {
    const db = await fixtureDb();
    await pg.query(
      `CREATE TABLE extra (id text PRIMARY KEY); ALTER TABLE notes ADD COLUMN mood text`,
      db,
    );
    const sql = Buffer.concat([
      Buffer.from(`${goodExport()}\nCREATE TABLE stray (id TEXT);\nINSERT INTO stray VALUES('`),
      Buffer.from([0xff]),
      Buffer.from(`');\n`),
    ]);
    const file = join(tmp, 'mismatch.sql');
    writeFileSync(file, sql);
    const r = await run(['preflight', '--local', '--export', file], db);
    expect(r.code).toBe(1);
    expect(r.err).toEqual(
      expect.arrayContaining([
        'FAIL table stray: in the export, missing on the target',
        'FAIL table extra: on the target, missing in the export',
        'FAIL column notes.mood: on the target, missing in the export',
      ]),
    );
    expect(r.all).toMatch(/FAIL export file: invalid UTF-8 at line \d+, byte \d+/);
  });

  it('verify --d1-counts compares the export with a live D1 recount', async () => {
    const db = await fixtureDb();
    const file = writeExport('good.sql', goodExport());
    expect((await run(['load', '--local', '--export', file, '--apply'], db)).code).toBe(0);

    const sql = await run(['d1-count-sql', '--local', '--export', file], db);
    expect(sql.code).toBe(0);
    expect(sql.all).toContain('(SELECT count(*) FROM "vendors") AS "vendors"');

    const wranglerJson = (vendors: number) =>
      JSON.stringify([
        {
          results: [{ audit_log: 3, categories: 3, notes: 3, products: 4, vendors }],
          success: true,
        },
      ]);
    writeExport('d1-same.json', wranglerJson(3));
    writeExport('d1-drift.json', wranglerJson(4));
    const same = await run(
      ['verify', '--local', '--export', file, '--d1-counts', 'd1-same.json'],
      db,
    );
    expect(same.code).toBe(0);
    expect(same.all).toContain('ok   live D1 row counts equal the export for all 5 tables');
    const drift = await run(
      ['verify', '--local', '--export', file, '--d1-counts', 'd1-drift.json'],
      db,
    );
    expect(drift.code).toBe(1);
    expect(drift.all).toContain('FAIL vendors: export 3 rows, live D1 now 4');
  }, 60_000);

  it('refuses production without --allow-production and never prints the connection string', async () => {
    const db = await fixtureDb();
    const file = writeExport('good.sql', goodExport());
    const r = await run(['verify', '--env', 'production', '--export', file], db);
    expect(r.code).toBe(2);
    expect(r.all).toContain('--allow-production');

    const bad = await run(['preflight', '--local', '--export', file], db, {
      [LOCAL_RO]: pg.url(db, { password: 'wrong-s3cret-pw' }),
    });
    expect(bad.code).toBe(1);
    expect(bad.all).not.toContain('wrong-s3cret-pw');
  });
});

// ─── Full load: the real baseline when it exists, the fixture until then ─────────────

/** A `wrangler d1 export`-shaped dump of a SQLite database: DDL, then one INSERT per row. */
function dumpLikeWrangler(db: Database.Database): string {
  const lines = ['PRAGMA defer_foreign_keys=TRUE;'];
  const tables = db
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid`,
    )
    .all() as { name: string; sql: string }[];
  for (const t of tables) {
    lines.push(`${t.sql};`);
    const cols = (db.prepare(`PRAGMA table_info("${t.name}")`).all() as { name: string }[]).map(
      (c) => c.name,
    );
    if (cols.length === 0) continue;
    const select = `SELECT 'INSERT INTO "${t.name}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES(' || ${cols
      .map((c) => `quote("${c}")`)
      .join(` || ',' || `)} || ');' AS s FROM "${t.name}"`;
    for (const r of db.prepare(select).all() as { s: string }[]) lines.push(r.s);
  }
  return `${lines.join('\n')}\n`;
}

function baselineExport(): string {
  const db = new Database(':memory:');
  try {
    for (const f of readdirSync(D1_MIGRATIONS_DIR)
      .filter((n) => n.endsWith('.sql'))
      .sort()) {
      db.exec(readFileSync(join(D1_MIGRATIONS_DIR, f), 'utf8'));
    }
    for (const f of SQLITE_SEED_ORDER) db.exec(readFileSync(join(SQLITE_SEEDS_DIR, f), 'utf8'));
    return dumpLikeWrangler(db);
  } finally {
    db.close();
  }
}

const useBaseline = existsSync(BASELINE_DIR) && existsSync(D1_MIGRATIONS_DIR);

describe(`pg-load full run on ${useBaseline ? 'the Postgres baseline (migrations-pg)' : 'the fixture (no migrations-pg yet)'}`, () => {
  it('preflight, load and verify are clean', async () => {
    const name = `pg_load_full_${++dbCounter}`;
    let file: string;
    if (useBaseline) {
      await pg.createDatabase(name);
      const log: string[] = [];
      const code = await migrateMain(
        ['--local', '--apply', '--no-seeds', '--migrations', BASELINE_DIR],
        {
          log: (l) => log.push(l),
          error: (l) => log.push(l),
          sleep: async () => {},
          env: { [LOCAL_MIGRATOR]: pg.url(name) },
          cwd: API_DIR,
        },
      );
      expect(code, log.join('\n')).toBe(0);
      file = writeExport('baseline.sql', baselineExport());
    } else {
      await pg.createDatabase(name);
      await pg.query(readFileSync(join(FIXTURE, 'schema.sql'), 'utf8'), name);
      file = writeExport('full.sql', goodExport());
    }
    const pre = await run(['preflight', '--local', '--export', file], name);
    expect(pre.code, pre.all).toBe(0);
    const load = await run(['load', '--local', '--export', file, '--apply'], name);
    expect(load.code, load.all).toBe(0);
    const verify = await run(['verify', '--local', '--export', file], name);
    expect(verify.code, verify.all).toBe(0);
    expect(verify.all).toContain('VERIFY CLEAN.');
    if (useBaseline) {
      // A real run, not an empty one: the seeded catalog crosses into the baseline.
      const loaded = /Loaded (\d+) rows into (\d+) tables/.exec(load.all);
      expect(loaded, load.all).not.toBeNull();
      expect(Number(loaded![1])).toBeGreaterThan(500);
      expect(Number(loaded![2])).toBeGreaterThan(100);
    }
  }, 300_000);
});

// ─── Timing: a synthetic export of about production size ────────────────────────────

const BENCH = process.env.AECI_PG_LOAD_BENCH === '1';

/** 15 tables of mixed types, one INSERT per row like wrangler, about `targetMb` MB. */
function syntheticExport(path: string, targetMb: number): { pgDdl: string; rows: number } {
  const ddl: string[] = [];
  const sqlite: string[] = ['PRAGMA defer_foreign_keys=TRUE;'];
  const parts: string[] = [];
  const pad = 'x'.repeat(300);
  let rows = 0;
  const perTable = Math.round((targetMb * 1e6) / 15 / 512);
  for (let t = 0; t < 15; t++) {
    const name = `t${String(t).padStart(2, '0')}`;
    const parent = t > 0 ? `t${String(t - 1).padStart(2, '0')}` : null;
    ddl.push(
      `CREATE TABLE ${name} (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, parent_id bigint${
        parent ? ` REFERENCES ${parent} (id)` : ''
      }, slug text NOT NULL, flag boolean NOT NULL, score double precision, hits bigint NOT NULL, meta jsonb, raw json, body text, created_at text NOT NULL);`,
    );
    sqlite.push(
      `CREATE TABLE ${name} (id integer PRIMARY KEY AUTOINCREMENT, parent_id integer, slug text NOT NULL, flag integer NOT NULL, score real, hits integer NOT NULL, meta text, raw text, body text, created_at text NOT NULL);`,
    );
    for (let i = 1; i <= perTable; i++) {
      const parentId = parent ? String(((i - 1) % perTable) + 1) : 'NULL';
      const meta =
        i % 7 === 0 ? 'NULL' : `'{"k":${i},"tags":["a","b"],"nested":{"z":true,"y":"it''s"}}'`;
      const body = i % 11 === 0 ? 'NULL' : `'${pad.slice(0, 200 + (i % 100))} row ${i} café'`;
      parts.push(
        `INSERT INTO "${name}" ("id","parent_id","slug","flag","score","hits","meta","raw","body","created_at") VALUES(${i},${parentId},'${name}-slug-${i}',${i % 2},${i % 5 === 0 ? 'NULL' : (i / 7).toString()},${i * 1000003},${meta},'{"b":${i}, "a":"${name}"}',${body},'2026-12-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z');`,
      );
      rows++;
    }
  }
  writeFileSync(path, `${sqlite.join('\n')}\n${parts.join('\n')}\n`);
  return { pgDdl: ddl.join('\n'), rows };
}

describe.skipIf(!BENCH)('pg-load timing', () => {
  it('loads a synthetic export of about 170 MB', async () => {
    const file = join(tmp, 'synthetic.sql');
    const { pgDdl, rows } = syntheticExport(file, 170);
    const name = `pg_load_bench_${++dbCounter}`;
    await pg.createDatabase(name);
    await pg.query(pgDdl, name);
    const load = await run(['load', '--local', '--export', file, '--apply'], name);
    expect(load.code, load.all).toBe(0);
    const verify = await run(['verify', '--local', '--export', file], name);
    expect(verify.code, verify.all).toBe(0);
    process.stderr.write(
      `BENCH rows=${rows}\n${load.out.filter((l) => /Export:|Loaded|Total|Preflight/.test(l)).join('\n')}\n${verify.out.filter((l) => /Export:|Total/.test(l)).join('\n')}\n`,
    );
  }, 1_200_000);
});
