/**
 * The local seed chain (AECI-2409, ported to Postgres by AECI-2630).
 *
 * `db:seed:local` applies every seed file in one transaction, from the list in
 * `scripts/lib/local-seeds.mjs`. The per-file `db:seed:<name>:local` scripts stay for
 * reseeding by hand, so a new seed file is easy to add there and forget in the list. The
 * first block fails when that happens.
 *
 * The second block runs every one of the 18 seed files on the Postgres baseline, twice.
 * The second run must change nothing, apart from timestamps a seed computes from now (a
 * license that ends in 20 days), which move forward by exactly the time between the runs.
 * The three reference seeds, which every deploy applies, must change nothing at all.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { makeTestDb, type TestDb } from './test/d1';

const API_ROOT = join(__dirname, '..');
const SEED_DIR = join(API_ROOT, 'seed');
const pkg = JSON.parse(readFileSync(join(API_ROOT, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

interface LocalSeeds {
  LOCAL_SEED_FILES: string[];
  OPT_IN_SEED_FILES: string[];
  buildSeedSql: (seedDir: string, files?: string[]) => string;
}

let seeds: LocalSeeds;
beforeAll(async () => {
  // A variable path keeps tsc from resolving the `.mjs` module and its types here.
  const modulePath = join(API_ROOT, 'scripts', 'lib', 'local-seeds.mjs');
  seeds = (await import(modulePath)) as LocalSeeds;
});

describe('AECI-2409: the one-transaction local seed', () => {
  it('runs the seed, then the two grants', () => {
    expect(pkg.scripts['db:seed:local']).toBe(
      'tsx scripts/seed-local.ts && pnpm db:grant-admin:local && pnpm db:grant-vendor:local',
    );
  });

  it('lists every file a db:seed:<name>:local script applies, unless it is opt-in', () => {
    const scriptFiles = Object.entries(pkg.scripts)
      .filter(([name]) => /^db:seed:[a-z-]+:local$/.test(name))
      .map(([, cmd]) => cmd.match(/--file=seed\/([\w.-]+\.sql)/)?.[1])
      .filter((file): file is string => Boolean(file));
    expect(scriptFiles.length).toBeGreaterThan(10);
    const known = new Set([...seeds.LOCAL_SEED_FILES, ...seeds.OPT_IN_SEED_FILES]);
    expect(scriptFiles.filter((file) => !known.has(file))).toEqual([]);
  });

  it('names only files that exist, once each, with the counts last', () => {
    const files = seeds.LOCAL_SEED_FILES;
    expect(new Set(files).size).toBe(files.length);
    for (const file of files) expect(existsSync(join(SEED_DIR, file)), file).toBe(true);
    expect(files.at(-1)).toBe('taxonomy-counts.sql');
    expect(files).not.toContain('version-diff-fixtures.sql');
  });

  it('accounts for every file in seed/', () => {
    const listed = [...seeds.LOCAL_SEED_FILES, ...seeds.OPT_IN_SEED_FILES].sort();
    expect(listed).toEqual(
      readdirSync(SEED_DIR)
        .filter((f) => f.endsWith('.sql'))
        .sort(),
    );
    expect(listed).toHaveLength(18);
  });

  it('joins the real seed files in list order', () => {
    const sql = seeds.buildSeedSql(SEED_DIR);
    const markers = [...sql.matchAll(/^-- >>> seed\/(\S+)$/gm)].map((m) => m[1]);
    expect(markers).toEqual(seeds.LOCAL_SEED_FILES);
  });

  it('refuses a file whose last statement has no ";"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aeci-seed-'));
    writeFileSync(join(dir, 'a.sql'), 'INSERT INTO t VALUES (1);\n');
    writeFileSync(join(dir, 'b.sql'), 'INSERT INTO t VALUES (2)\n');
    expect(() => seeds.buildSeedSql(dir, ['a.sql', 'b.sql'])).toThrow(/seed\/b\.sql must end/);
    expect(seeds.buildSeedSql(dir, ['a.sql'])).toContain('INSERT INTO t VALUES (1);');
  });

  it('keeps every seed on Postgres syntax, reading the clock through now() only', () => {
    for (const file of readdirSync(SEED_DIR).filter((f) => f.endsWith('.sql'))) {
      const code = readFileSync(join(SEED_DIR, file), 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n');
      expect(code, file).not.toMatch(
        /\bstrftime\s*\(|\bINSERT\s+OR\s+(IGNORE|REPLACE)\b|\bjson_quote\s*\(/i,
      );
      // `scripts/seed-parity.ts` freezes now() to compare with SQLite. Another clock escapes it.
      expect(code, file).not.toMatch(/\b(current_timestamp|clock_timestamp|localtimestamp)\b/i);
    }
  });
});

// ─── On Postgres: every file applies, and a second run changes nothing ───────────────

/** Every seed file: the chain, then the opt-in files before the counts, which run last. */
function allSeedFiles(): string[] {
  const chain = seeds.LOCAL_SEED_FILES.filter((f) => f !== 'taxonomy-counts.sql');
  return [...chain, ...seeds.OPT_IN_SEED_FILES, 'taxonomy-counts.sql'];
}

const REFERENCE_SEEDS = ['taxonomy.sql', 'data-objects.sql', 'trades.sql'];

/** Run `files` in one transaction. Returns that transaction's now(), in the stored format. */
async function applyInOneTransaction(t: TestDb, files: readonly string[]): Promise<string> {
  await t.exec('BEGIN');
  try {
    for (const file of files) {
      try {
        await t.exec(readFileSync(join(SEED_DIR, file), 'utf8'));
      } catch (err) {
        throw new Error(`seed/${file}: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
    }
    const row = await t.get<{ now: string }>(
      `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
    );
    await t.exec('COMMIT');
    return row!.now;
  } catch (err) {
    await t.exec('ROLLBACK');
    throw err;
  }
}

type Snapshot = Map<string, Map<string, Record<string, unknown>>>;

/** Every row of every table, keyed by table, then by its primary key. */
async function snapshot(t: TestDb): Promise<Snapshot> {
  const keys = await t.all<{ table_name: string; cols: string[] }>(
    `SELECT tc.table_name, array_agg(kcu.column_name::text ORDER BY kcu.ordinal_position) AS cols
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_schema = tc.constraint_schema AND kcu.constraint_name = tc.constraint_name
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'PRIMARY KEY'
      GROUP BY tc.table_name`,
  );
  const out: Snapshot = new Map();
  for (const { table_name: table, cols } of keys) {
    // As text: the app client may hand jsonb back unparsed, so parse it here either way.
    const rows = await t.all<{ j: string }>(`SELECT to_jsonb(x)::text AS j FROM "${table}" x`);
    const byKey = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      const j = JSON.parse(row.j) as Record<string, unknown>;
      byKey.set(JSON.stringify(cols.map((c) => j[c])), j);
    }
    out.set(table, byKey);
  }
  return out;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The differences between two snapshots, except a timestamp that moved forward by exactly
 * `shiftMs`. Pass 0 to allow no difference at all.
 */
function differences(before: Snapshot, after: Snapshot, shiftMs: number): string[] {
  const out: string[] = [];
  for (const [table, rows] of after) {
    const old = before.get(table) ?? new Map<string, Record<string, unknown>>();
    for (const key of rows.keys()) if (!old.has(key)) out.push(`${table} ${key}: new row`);
    for (const [key, was] of old) {
      const now = rows.get(key);
      if (!now) {
        out.push(`${table} ${key}: row gone`);
        continue;
      }
      for (const col of Object.keys(was)) {
        const a = was[col];
        const b = now[col];
        if (JSON.stringify(a) === JSON.stringify(b)) continue;
        const shifted =
          shiftMs > 0 &&
          typeof a === 'string' &&
          typeof b === 'string' &&
          ISO.test(a) &&
          ISO.test(b) &&
          Date.parse(b) - Date.parse(a) === shiftMs;
        if (!shifted) {
          out.push(`${table} ${key} ${col}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
        }
      }
    }
  }
  return out;
}

describe('AECI-2630: the seeds on Postgres', () => {
  it('applies all 18 files, and a second run moves only now-relative timestamps', async () => {
    const t = await makeTestDb();
    const files = allSeedFiles();
    expect(files).toHaveLength(18);

    const first = await applyInOneTransaction(t, files);
    const before = await snapshot(t);
    const filled = [...before.values()].filter((rows) => rows.size > 0).length;
    expect(filled).toBeGreaterThan(40);
    // The three redirects the SQLite migrations carried (AECI-978, AECI-979).
    expect(before.get('slug_redirects')?.size).toBe(3);

    // A clear gap, so a timestamp that moved cannot pass for one that did not.
    await new Promise((r) => setTimeout(r, 20));
    const second = await applyInOneTransaction(t, files);
    expect(Date.parse(second)).toBeGreaterThan(Date.parse(first));
    const after = await snapshot(t);
    expect(differences(before, after, Date.parse(second) - Date.parse(first))).toEqual([]);
  }, 60_000);

  it('the three reference seeds change nothing at all on a second run', async () => {
    const t = await makeTestDb();
    await applyInOneTransaction(t, REFERENCE_SEEDS);
    const before = await snapshot(t);
    await new Promise((r) => setTimeout(r, 20));
    await applyInOneTransaction(t, REFERENCE_SEEDS);
    expect(differences(before, await snapshot(t), 0)).toEqual([]);
  }, 60_000);
});
