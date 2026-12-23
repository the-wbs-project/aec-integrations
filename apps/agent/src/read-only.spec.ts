import { readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { WRITE_SQL } from './lib/read-only-d1';
import { readSourceWithoutComments } from './test/source-scan';

/**
 * The agent Worker writes nothing to D1 (AECI-2486, AECI-2667).
 *
 * Since AECI-2486 the `DB` binding points at the PRODUCTION app database on
 * every tier, and in local dev too (`remote: true`). D1 has no read-only
 * binding, so the binding itself could write. Two guards stand in for one:
 * this source scan, and the runtime wrapper in `src/lib/read-only-d1.ts`
 * (tested in its own spec).
 *
 * The scan reads every non-spec `.ts` file under `src/`, except the test
 * helpers in `src/test/` (the D1 shim seeds fixtures with INSERTs) and the
 * eval suite in `src/evals/` (it seeds the dry run's shim and never deploys).
 * The write pattern is case-insensitive, so a lower-case `insert into` is
 * caught too.
 *
 * Comments are stripped first. The docblocks explain the rule in the same
 * words the scan looks for.
 */

/** Directories under `src/` whose files are not scanned. */
const EXCLUDED_DIRECTORIES = ['test', 'evals'] as const;

/** D1 calls that run more than one statement or raw SQL. Both are write paths
 *  in practice and neither is needed for a read. */
const MULTI_STATEMENT = /\.(batch|exec)\s*\(/;

const SRC = fileURLToPath(new URL('./', import.meta.url));

function walk(relative: string): string[] {
  return readdirSync(SRC + relative).flatMap((entry) => {
    const path = relative ? `${relative}/${entry}` : entry;
    if (statSync(SRC + path).isDirectory()) {
      return relative === '' && (EXCLUDED_DIRECTORIES as readonly string[]).includes(entry)
        ? []
        : walk(path);
    }
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') && !path.endsWith('.d.ts')
      ? [path]
      : [];
  });
}

function sourceFiles(): { name: string; url: URL }[] {
  return walk('').map((name) => ({ name, url: new URL(`./${name}`, import.meta.url) }));
}

describe('the agent Worker is read-only on D1', () => {
  const files = sourceFiles();
  const names = files.map((f) => f.name);

  it('scans every source directory, with something to scan', () => {
    // Guards: an empty glob would make every assertion below pass vacuously,
    // and a missed directory would leave its D1 reads unchecked.
    for (const name of [
      'app.ts',
      'access.ts',
      'agents/catalog.ts',
      'tools/find-products.ts',
      'tools/count-integrations.ts',
      'lib/corpus.ts',
      'lib/stack.ts',
      'routes/reindex.ts',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('leaves out only the test helpers and the eval suite', () => {
    expect(names.some((name) => name.startsWith('test/'))).toBe(false);
    expect(names.some((name) => name.startsWith('evals/'))).toBe(false);
    expect(names.some((name) => name.endsWith('.spec.ts'))).toBe(false);
  });

  it.each(sourceFiles())('$name contains no write SQL', ({ url }) => {
    expect(readSourceWithoutComments(url)).not.toMatch(WRITE_SQL);
  });

  it.each(sourceFiles())('$name runs no batch or exec', ({ url }) => {
    expect(readSourceWithoutComments(url)).not.toMatch(MULTI_STATEMENT);
  });

  it('the patterns catch a write when one is there, in any case', () => {
    // The control: proves the regexes are not too narrow to fire.
    for (const sql of [
      "db.prepare('UPDATE products SET name = ?')",
      "db.prepare('update products set name = ?')",
      "db.prepare('Delete From products')",
      "db.prepare('insert into products (id) values (?)')",
      "db.prepare('INSERT OR REPLACE INTO products VALUES (?)')",
      "db.prepare('replace into products values (?)')",
      "db.prepare('drop table products')",
      "db.prepare('create index i on products (slug)')",
      "db.prepare('alter table products add column x')",
      "db.prepare('pragma foreign_keys = off')",
      "db.prepare(`attach database 'x' as y`)",
      "db.prepare('vacuum')",
      "db.prepare('SELECT 1 ON CONFLICT DO NOTHING')",
    ]) {
      expect(sql).toMatch(WRITE_SQL);
    }
    expect('await db.batch([stmt])').toMatch(MULTI_STATEMENT);
    expect("db.exec('DROP TABLE x')").toMatch(MULTI_STATEMENT);
  });

  it('the write pattern does not fire on ordinary code and prose', () => {
    // Guards: a scan that fires on English cannot be case-insensitive and pass.
    for (const text of [
      "value.replace(/x/g, '')",
      'open.delete(id)',
      "app.route('/admin', reindexRoutes)",
      "'Rebuild the corpus. Then reindex it.'",
      "'what could replace X'",
      'SELECT p.updated_at, p.deleted_at FROM products p',
    ]) {
      expect(text).not.toMatch(WRITE_SQL);
    }
  });
});
