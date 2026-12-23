/**
 * AECI-2601, AECI-2621: the SQLite-only SQL ban in `scripts/check-sqlite-only-sql.mjs`.
 * Exercises the real scanner, so a broken pattern fails here, not silently in lint.
 */
import { describe, expect, it } from 'vitest';

import {
  BAN_DB_BATCH,
  BAN_SYNC_TEST_HANDLE,
  compareSyncHandle,
  isScanned,
  NOT_APP_SQL,
  isSyncHandleScanned,
  scanSource,
  SQLITE_ONLY_TOKENS,
  SYNC_HANDLE_ALLOWLIST,
  syncHandleLines,
  tokenProblems,
} from '../scripts/check-sqlite-only-sql.mjs';

describe('SQLite-only SQL ban', () => {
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

  it('fails every use: there is no allowlist (AECI-2621)', () => {
    expect(tokenProblems('src/lib/new.ts', { strftime: 1, json_each: 2 })).toHaveLength(2);
    expect(tokenProblems('src/lib/new.ts', {})).toEqual([]);
  });

  it('skips specs, the test harness, declarations and files that hold no app SQL', () => {
    expect(isScanned('src/lib/a.ts')).toBe(true);
    expect(isScanned('src/lib/a.spec.ts')).toBe(false);
    expect(isScanned('src/test/harness.ts')).toBe(false);
    expect(isScanned('src/env.d.ts')).toBe(false);
    // Postgres since AECI-2621, so the dialect module and the batch module are read too.
    expect(isScanned('src/db/dialect.ts')).toBe(true);
    expect(isScanned('src/db/batch.ts')).toBe(true);
    // AECI-2635 deleted the D1 query-cost report, the one file that held no app SQL.
    expect(Object.keys(NOT_APP_SQL)).toEqual([]);
    expect(isScanned('src/lib/query-cost.ts')).toBe(true);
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
        'indexed by',
        'malformed JSON',
      ].sort(),
    );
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

  it('reads specs and test helpers, and skips the harness and shipped code', () => {
    expect(isSyncHandleScanned('src/lib/a.spec.ts')).toBe(true);
    expect(isSyncHandleScanned('src/routes/a.spec.ts')).toBe(true);
    expect(isSyncHandleScanned('src/test/performance-seed.ts')).toBe(true);
    // AECI-2629 deleted the SQLite migration specs, so a file of that name is read too.
    expect(isSyncHandleScanned('src/test/migration-0055.spec.ts')).toBe(true);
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

  it('allowlists no spec: every spec uses the async harness API (AECI-2652)', () => {
    expect(SYNC_HANDLE_ALLOWLIST).toEqual({});
  });
});
