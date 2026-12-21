/**
 * AECI-2601: the SQLite-only SQL ratchet in `scripts/check-sqlite-only-sql.mjs`.
 * Exercises the real scanner, so a broken pattern fails here, not silently in lint.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  BAN_DB_BATCH,
  BAN_SYNC_TEST_HANDLE,
  compareSyncHandle,
  compareToAllowlist,
  ERRORS_FILE,
  isScanned,
  isSyncHandleScanned,
  scanSource,
  SQLITE_ONLY_TOKENS,
  SYNC_HANDLE_ALLOWLIST,
  syncHandleLines,
} from '../scripts/check-sqlite-only-sql.mjs';

describe('SQLite-only SQL ratchet', () => {
  it('counts a banned token inside a sql template and a string', () => {
    const src = [
      "import { sql } from 'drizzle-orm';",
      'const a = sql`SELECT value FROM json_each(${col})`;',
      "const b = 'SELECT changes() AS n';",
    ].join('\n');
    expect(scanSource('src/lib/x.ts', src).tokens).toEqual({ json_each: 1, 'changes()': 1 });
  });

  it('ignores code and comments that name a token', () => {
    const src = [
      '// json_extract is banned outside the dialect module',
      'const res = c.json(body);',
      'const rowid = 1;',
    ].join('\n');
    expect(scanSource('src/lib/x.ts', src).tokens).toEqual({});
  });

  it('matches case-insensitively and across template spans', () => {
    const src = 'const q = sql`SELECT GROUP_CONCAT(${a}) FROM t ORDER BY name COLLATE  NOCASE`;';
    expect(scanSource('src/lib/x.ts', src).tokens).toEqual({
      group_concat: 1,
      'collate nocase': 1,
    });
  });

  it('counts D1 abort text in a regex, a string or a template (AECI-2606)', () => {
    const src = [
      'const a = /malformed JSON/i.test(text);',
      "const b = new RegExp('malformed  json|x', 'i');",
      'const c = `Malformed JSON: ${x}`;',
      '// malformed JSON in a comment is fine',
    ].join('\n');
    expect(scanSource('src/lib/x.ts', src).tokens).toEqual({ 'malformed JSON': 3 });
  });

  it('counts other tokens inside a regex literal too', () => {
    expect(scanSource('src/lib/x.ts', 'const r = /from json_each/;').tokens).toEqual({
      json_each: 1,
    });
  });

  it('fails a new use in a file with no allowlist entry', () => {
    expect(compareToAllowlist('src/lib/new.ts', { strftime: 1 }, undefined)).toHaveLength(1);
  });

  it('fails a file that grows past its entry, and one that shrank without the entry', () => {
    expect(compareToAllowlist('src/lib/a.ts', { json_each: 3 }, { json_each: 2 })[0]).toMatch(
      /dialect\.ts/,
    );
    expect(compareToAllowlist('src/lib/a.ts', { json_each: 1 }, { json_each: 2 })[0]).toMatch(
      /Shrink/,
    );
  });

  it('passes an allowlisted file that matches its entry', () => {
    expect(compareToAllowlist('src/lib/a.ts', { json_each: 2 }, { json_each: 2 })).toEqual([]);
  });

  it('skips specs, the test harness, declarations, the dialect module and db/batch.ts', () => {
    expect(isScanned('src/lib/a.ts')).toBe(true);
    expect(isScanned('src/lib/a.spec.ts')).toBe(false);
    expect(isScanned('src/test/harness.ts')).toBe(false);
    expect(isScanned('src/db/dialect.ts')).toBe(false);
    // AECI-2604: the abort helpers emit D1's `json()` abort and read `changes()`.
    expect(isScanned('src/db/batch.ts')).toBe(false);
    expect(isScanned('src/env.d.ts')).toBe(false);
  });

  it('finds db.batch calls, which AECI-2603 bans outside db/batch.ts', () => {
    const src = 'await db.batch([a]);\nawait this.db.batch([b]);\nsink.batch(points);';
    expect(scanSource('src/lib/x.ts', src).batchLines).toEqual([1, 2]);
    expect(BAN_DB_BATCH).toBe(true);
  });

  it('finds SQLite constraint error text in regex, string and template literals', () => {
    const src = [
      'if (/UNIQUE constraint failed: claims/.test(t)) return;',
      "if (t.includes('FOREIGN KEY constraint failed')) return;",
      'const re = new RegExp(`CHECK constraint failed: ${name}`);',
      '// a comment naming UNIQUE constraint failed is fine',
      "const ok = 'constraint holds';",
    ].join('\n');
    expect(scanSource('src/lib/x.ts', src).constraintTextLines).toEqual([1, 2, 3]);
    expect(ERRORS_FILE).toBe('src/db/errors.ts');
  });

  it('counts the JSON functions AECI-2608 added, and json_group_array apart from json_array', () => {
    const src =
      "const a = sql`json_set(m, '$.a', 1)`; const b = 'json_replace(x) json_remove(x) json_quote(x)';\n" +
      'const c = sql`json_group_array(distinct x)`;';
    expect(scanSource('src/lib/x.ts', src).tokens).toEqual({
      json_set: 1,
      json_replace: 1,
      json_remove: 1,
      json_quote: 1,
      json_group_array: 1,
    });
  });

  it('bans every token the issue lists', () => {
    expect(SQLITE_ONLY_TOKENS.map((t) => t.id).sort()).toEqual(
      [
        'json_each',
        'json_extract',
        'json_valid',
        'json_type',
        'json_object',
        'json_array',
        'json_set',
        'json_replace',
        'json_remove',
        'json_quote',
        'json_group_array',
        'json(',
        'group_concat',
        'strftime',
        'julianday',
        'changes()',
        'rowid',
        'sqlite_master',
        'ifnull',
        'collate nocase',
        'randomblob(',
        'hex(',
        'instr(',
        'random()',
        'malformed JSON',
      ].sort(),
    );
  });

  it('keeps the allowlist sorted JSON with positive counts', () => {
    const path = fileURLToPath(
      new URL('../scripts/sqlite-only-sql-allowlist.json', import.meta.url),
    );
    const list = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, number>>;
    for (const counts of Object.values(list)) {
      for (const n of Object.values(counts)) expect(n).toBeGreaterThan(0);
    }
  });
});

describe('synchronous test handle ratchet (AECI-2617)', () => {
  it('finds t.raw in any form, and the handle methods on any receiver', () => {
    const src = [
      "t.raw.prepare('SELECT 1').get();",
      't.raw',
      "  .prepare('SELECT 2')",
      '  .all();',
      "t.raw.exec('DELETE FROM x');",
      "t.raw.pragma('foreign_keys = OFF');",
      'vi.spyOn(t.raw, "prepare");',
      "other.raw.prepare('SELECT 3');",
      'db.raw.exec(seed);',
      'pre.raw.transaction(() => {})();',
    ].join('\n');
    expect(syncHandleLines('src/lib/x.spec.ts', src)).toEqual([1, 2, 5, 6, 7, 8, 9, 10]);
    expect(BAN_SYNC_TEST_HANDLE).toBe(true);
  });

  it('ignores the async API, drizzle sql.raw, Hono c.req.raw, comments and strings', () => {
    const src = [
      "await t.run('INSERT INTO x VALUES (?)', true);",
      'const q = sql.raw(text);',
      'const req = c.req.raw;',
      'const h = c.req.raw.headers;',
      '// t.raw.prepare is banned',
      "const doc = 't.raw.exec(sql)';",
      'const { raw } = opts;',
    ].join('\n');
    expect(syncHandleLines('src/lib/x.spec.ts', src)).toEqual([]);
  });

  it('reads specs and test helpers, and skips migration specs, the harness and shipped code', () => {
    expect(isSyncHandleScanned('src/lib/a.spec.ts')).toBe(true);
    expect(isSyncHandleScanned('src/routes/a.spec.ts')).toBe(true);
    expect(isSyncHandleScanned('src/test/performance-seed.ts')).toBe(true);
    expect(isSyncHandleScanned('src/test/migration-0055.spec.ts')).toBe(false);
    expect(isSyncHandleScanned('src/test/d1.ts')).toBe(false);
    expect(isSyncHandleScanned('src/lib/a.ts')).toBe(false);
    expect(isSyncHandleScanned('src/test/env.d.ts')).toBe(false);
  });

  it('fails a new use, and an allowlisted file that shrank without its entry', () => {
    expect(compareSyncHandle('src/lib/new.spec.ts', [12], undefined)[0]).toMatch(
      /src\/lib\/new\.spec\.ts:12: .*await t\.run/,
    );
    expect(compareSyncHandle('src/lib/a.spec.ts', [3, 4, 5], 2)).toHaveLength(1);
    expect(compareSyncHandle('src/lib/a.spec.ts', [3], 2)[0]).toMatch(/Shrink the entry to 1/);
    expect(compareSyncHandle('src/lib/a.spec.ts', [3, 4], 2)).toEqual([]);
    expect(compareSyncHandle('src/lib/clean.spec.ts', [], undefined)).toEqual([]);
  });

  it('allowlists only specs, each with a positive count', () => {
    for (const [rel, n] of Object.entries(SYNC_HANDLE_ALLOWLIST)) {
      expect(rel).toMatch(/\.spec\.ts$/);
      expect(n).toBeGreaterThan(0);
    }
  });
});
