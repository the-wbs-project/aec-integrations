/**
 * The dialect module's builders (ADR 0065 §2.4). Each `toSQL` case pins the SQL a
 * builder emits on SQLite to the SQL its call sites wrote by hand before the builder
 * existed, so moving a site behind the builder changes no query. The `runs` cases
 * execute the SQL on the better-sqlite3 harness engine.
 */

import Database from 'better-sqlite3';
import { sql, type SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';

import {
  jsonArray,
  jsonEach,
  jsonExtract,
  jsonGroupArray,
  jsonObject,
  jsonQuote,
  jsonRemove,
  jsonReplace,
  jsonSet,
  jsonType,
  jsonValid,
  jsonValue,
} from './dialect';
import { auditLog } from './schema';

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

describe('dialect, AECI-2608 JSON builders: toSQL matches the hand-written SQL', () => {
  it('jsonEach binds a JSON string and inlines SQL', () => {
    expect(toSQL(sql`x IN (SELECT value FROM ${jsonEach('["a"]')})`)).toEqual({
      sql: 'x IN (SELECT value FROM json_each(?))',
      params: ['["a"]'],
    });
    expect(toSQL(jsonEach(sql`e.doc`)).sql).toBe('json_each(e.doc)');
  });

  it('jsonExtract inlines a literal path, binds a wrapped one, and accepts an expression', () => {
    expect(toSQL(jsonExtract(auditLog.metadata, '$.vendorId'))).toEqual({
      sql: `json_extract("audit_log"."metadata", '$.vendorId')`,
      params: [],
    });
    expect(toSQL(jsonExtract(auditLog.metadata, sql`${'$.batchId'}`))).toEqual({
      sql: 'json_extract("audit_log"."metadata", ?)',
      params: ['$.batchId'],
    });
    expect(toSQL(jsonExtract('{}', sql`'$."' || substr(x, 1, 10) || '"'`)).sql).toBe(
      `json_extract(?, '$."' || substr(x, 1, 10) || '"')`,
    );
  });

  it('jsonExtract refuses a path literal that could close the quote', () => {
    expect(() => jsonExtract(auditLog.metadata, "$.a') OR (1")).toThrow(/unsafe JSON path/);
  });

  it('jsonValid and jsonType', () => {
    expect(toSQL(jsonValid(auditLog.afterState)).sql).toBe('json_valid("audit_log"."after_state")');
    expect(toSQL(jsonType(auditLog.afterState)).sql).toBe('json_type("audit_log"."after_state")');
    expect(toSQL(jsonType(auditLog.metadata, sql`${'$.note'}`))).toEqual({
      sql: 'json_type("audit_log"."metadata", ?)',
      params: ['$.note'],
    });
  });

  it('jsonObject inlines keys and binds or inlines values', () => {
    expect(
      toSQL(jsonObject({ kind: 'thread.closed', claimId: sql`c."id"`, closedReason: sql`'x'` })),
    ).toEqual({
      sql: `json_object('kind', ?, 'claimId', c."id", 'closedReason', 'x')`,
      params: ['thread.closed'],
    });
    expect(() => jsonObject({ "a'": 1 })).toThrow(/unsafe JSON object key/);
  });

  it('jsonArray, jsonGroupArray, jsonQuote and jsonValue', () => {
    expect(toSQL(jsonArray(sql`a`, sql`b`, sql`c`)).sql).toBe('json_array(a, b, c)');
    expect(toSQL(jsonGroupArray(sql`je.key`)).sql).toBe('json_group_array(je.key)');
    expect(toSQL(jsonGroupArray(sql`x`, { distinct: true })).sql).toBe(
      'json_group_array(distinct x)',
    );
    expect(toSQL(jsonQuote(sql`CASE f WHEN 'a' THEN t."a" END`)).sql).toBe(
      `json_quote(CASE f WHEN 'a' THEN t."a" END)`,
    );
    expect(toSQL(jsonValue(sql`x`)).sql).toBe('json(x)');
  });

  it('jsonSet, jsonReplace and jsonRemove', () => {
    expect(
      toSQL(
        jsonSet(sql`m`, [
          ['$.cause', 'c'],
          ['$.claimId', sql`t."id"`],
        ]),
      ),
    ).toEqual({
      sql: `json_set(m, '$.cause', ?, '$.claimId', t."id")`,
      params: ['c'],
    });
    expect(toSQL(jsonSet(sql`m`, [[sql`${'$.a'}`, 'h']]))).toEqual({
      sql: 'json_set(m, ?, ?)',
      params: ['$.a', 'h'],
    });
    expect(toSQL(jsonReplace(sql`m`, sql`${'$.name'}`, sql`NULL`))).toEqual({
      sql: 'json_replace(m, ?, NULL)',
      params: ['$.name'],
    });
    expect(toSQL(jsonRemove(sql`m`, [sql`${'$.a'}`, sql`${'$.b'}`]))).toEqual({
      sql: 'json_remove(m, ?, ?)',
      params: ['$.a', '$.b'],
    });
  });
});

describe('dialect, AECI-2608 JSON builders: run on SQLite', () => {
  it('reads, builds and edits JSON', () => {
    expect(scalar(jsonExtract('{"a":{"b":7}}', '$.a.b'))).toBe(7);
    expect(scalar(jsonValid('not json'))).toBe(0);
    expect(scalar(jsonType('{"a":"x"}', '$.a'))).toBe('text');
    expect(scalar(jsonObject({ a: sql`1`, b: jsonValue('{"c":2}') }))).toBe('{"a":1,"b":{"c":2}}');
    expect(scalar(jsonArray(sql`1`, 'x'))).toBe('[1,"x"]');
    expect(scalar(jsonSet('{"a":1}', [['$.b', sql`2`]]))).toBe('{"a":1,"b":2}');
    expect(scalar(jsonReplace('{"a":1}', '$.z', sql`2`))).toBe('{"a":1}');
    expect(scalar(jsonRemove('{"a":1,"b":2}', ['$.a']))).toBe('{"b":2}');
    expect(scalar(jsonQuote('x'))).toBe('"x"');
    expect(scalar(sql`(SELECT ${jsonGroupArray(sql`value`)} FROM ${jsonEach('[3,1,2]')})`)).toBe(
      '[3,1,2]',
    );
  });
});
