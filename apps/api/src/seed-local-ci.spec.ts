/**
 * AECI-2409: `db:seed:local` applies every seed file in one wrangler call, from
 * the list in `scripts/lib/local-seeds.mjs`. Before, the list was a chain of
 * `db:seed:<name>:local` scripts in package.json. Those per-file scripts stay
 * for reseeding by hand, so a new seed file is easy to add there and forget in
 * the list. This file fails when that happens.
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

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
  // A variable path keeps tsc from resolving the untyped `.mjs` module.
  const modulePath = join(API_ROOT, 'scripts', 'lib', 'local-seeds.mjs');
  seeds = (await import(modulePath)) as LocalSeeds;
});

describe('AECI-2409: the one-call local seed', () => {
  it('runs the one-call seed, then the two grants', () => {
    expect(pkg.scripts['db:seed:local']).toBe(
      'node scripts/seed-local.mjs && pnpm db:grant-admin:local && pnpm db:grant-vendor:local',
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
});
