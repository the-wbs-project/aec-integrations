/**
 * The dialect builders added when the string-built SQL files were ported (ADR 0065 §2.4):
 * AECI-2611 (`lib/legal-retention-prune.ts`). Kept apart from `dialect.spec.ts` so parallel
 * ports do not collide. Each `toSQL` case pins the SQL a builder emits on SQLite to the SQL
 * its call sites wrote by hand, and the `runs` cases execute it on the harness engine.
 */

import Database from 'better-sqlite3';
import { sql, type SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';

import { jsonArrayLength, jsonEachAt } from './dialect';

const toSQL = (q: SQL) => {
  const { sql: text, params } = new SQLiteSyncDialect().sqlToQuery(q);
  return { sql: text, params };
};

/** Run one scalar SELECT of `expr` on a fresh in-memory SQLite. */
function scalar(expr: SQL): unknown {
  const { sql: text, params } = toSQL(sql`select ${expr} as v`);
  const db = new Database(':memory:');
  try {
    return (db.prepare(text).get(...(params as unknown[])) as { v: unknown }).v;
  } finally {
    db.close();
  }
}

describe('dialect, AECI-2611 builders: toSQL matches the hand-written SQL', () => {
  it('jsonEachAt inlines a literal path and binds a wrapped one', () => {
    expect(toSQL(sql`SELECT 1 FROM ${jsonEachAt(sql`c.doc`, '$.acceptance_ids')} "j"`)).toEqual({
      sql: `SELECT 1 FROM json_each(c.doc, '$.acceptance_ids') "j"`,
      params: [],
    });
    expect(toSQL(jsonEachAt(sql`c.doc`, sql`${'$.acceptance_ids'}`))).toEqual({
      sql: 'json_each(c.doc, ?)',
      params: ['$.acceptance_ids'],
    });
  });

  it('jsonEachAt refuses a path literal that could close the quote', () => {
    expect(() => jsonEachAt(sql`c.doc`, "$.a') OR (1")).toThrow(/unsafe JSON path/);
  });

  it('jsonArrayLength with and without a path', () => {
    expect(toSQL(jsonArrayLength(sql`c.doc`)).sql).toBe('json_array_length(c.doc)');
    expect(toSQL(jsonArrayLength(sql`c.doc`, sql`${'$.ids'}`))).toEqual({
      sql: 'json_array_length(c.doc, ?)',
      params: ['$.ids'],
    });
  });
});

describe('dialect, AECI-2611 builders: run on SQLite', () => {
  it('jsonEachAt walks the array at the path', () => {
    const doc = JSON.stringify({ acceptance_ids: ['a', 'b', 'c'] });
    expect(
      scalar(sql`(SELECT group_concat(value) FROM ${jsonEachAt(doc, '$.acceptance_ids')})`),
    ).toBe('a,b,c');
  });

  it('jsonArrayLength counts the array at the path, and is NULL with no array there', () => {
    const doc = JSON.stringify({ ids: [1, 2], other: 'x' });
    expect(scalar(jsonArrayLength(doc, '$.ids'))).toBe(2);
    expect(scalar(jsonArrayLength('[1,2,3]'))).toBe(3);
    expect(scalar(jsonArrayLength(doc, '$.missing'))).toBeNull();
  });
});
