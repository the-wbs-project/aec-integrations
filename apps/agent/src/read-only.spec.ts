import { readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { readSourceWithoutComments } from './test/source-scan';

/**
 * The agent Worker writes nothing to D1 (AECI-2486).
 *
 * Since AECI-2486 the `DB` binding points at the PRODUCTION app database on
 * every tier, and in local dev too (`remote: true`). D1 has no read-only
 * binding, so the binding itself could write. This scan is the guard: no
 * statement that writes, changes the schema or runs raw multi-statement SQL may
 * appear in the source that reads D1.
 *
 * Comments are stripped first. The docblocks explain the rule in the same
 * words the scan looks for.
 */

/** Directories whose non-spec `.ts` files are scanned. `src/tools/` is the one
 *  the issue names; `lib` and `routes` also hold D1 reads. */
const DIRECTORIES = ['tools', 'lib', 'routes'] as const;

/** SQL that writes data or schema, matched as whole upper-case words. */
const WRITE_SQL =
  /\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|DROP|ALTER|TRUNCATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX)\b/;

/** D1 calls that run more than one statement or raw SQL. Both are write paths
 *  in practice and neither is needed for a read. */
const MULTI_STATEMENT = /\.(batch|exec)\s*\(/;

function sourceFiles(): { name: string; url: URL }[] {
  return DIRECTORIES.flatMap((dir) =>
    readdirSync(new URL(`./${dir}/`, import.meta.url))
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
      .map((file) => ({
        name: `${dir}/${file}`,
        url: new URL(`./${dir}/${file}`, import.meta.url),
      })),
  );
}

describe('the agent Worker is read-only on D1', () => {
  const files = sourceFiles();

  it('scans the tools, with something to scan', () => {
    // Guards: an empty glob would make every assertion below pass vacuously.
    expect(files.map((f) => f.name)).toContain('tools/find-products.ts');
    expect(files.map((f) => f.name)).toContain('tools/count-integrations.ts');
  });

  it.each(sourceFiles())('$name contains no write SQL', ({ url }) => {
    expect(readSourceWithoutComments(url)).not.toMatch(WRITE_SQL);
  });

  it.each(sourceFiles())('$name runs no batch or exec', ({ url }) => {
    expect(readSourceWithoutComments(url)).not.toMatch(MULTI_STATEMENT);
  });

  it('the patterns catch a write when one is there', () => {
    // The control: proves the regexes are not too narrow to fire.
    expect("db.prepare('UPDATE products SET name = ?')").toMatch(WRITE_SQL);
    expect("db.prepare('DELETE FROM products')").toMatch(WRITE_SQL);
    expect('await db.batch([stmt])').toMatch(MULTI_STATEMENT);
    expect("db.exec('DROP TABLE x')").toMatch(MULTI_STATEMENT);
  });
});
