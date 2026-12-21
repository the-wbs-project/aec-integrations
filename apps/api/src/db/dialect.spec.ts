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
  columnExistsQuery,
  groupConcat,
  isFalse,
  isNotTrue,
  isoTimestampNow,
  isoTimestampShift,
  isTrue,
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
  randomUuidV4,
  renderSqlText,
  scalarMax,
  scalarMin,
  tableDdlQuery,
  tableExistsQuery,
  tableRowEstimate,
  timestampInstant,
} from './dialect';
import { auditLog, pageViews } from './schema';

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

describe('dialect, AECI-2609 builders: toSQL matches the hand-written SQL', () => {
  it('isoTimestampShift inlines the stored format and binds the modifier', () => {
    expect(toSQL(isoTimestampShift(pageViews.createdAt, '-30 days'))).toEqual({
      sql: `strftime('%Y-%m-%dT%H:%M:%fZ', "page_views"."created_at", ?)`,
      params: ['-30 days'],
    });
  });

  it('groupConcat with a separator, with distinct, and bare', () => {
    expect(toSQL(groupConcat(sql`v.name`, { separator: ' | ' })).sql).toBe(
      `group_concat(v.name, ' | ')`,
    );
    expect(toSQL(groupConcat(sql`x`, { distinct: true })).sql).toBe('group_concat(distinct x)');
    expect(toSQL(groupConcat(sql`x`)).sql).toBe('group_concat(x)');
    expect(() => groupConcat(sql`x`, { separator: "'" })).toThrow(/unsafe group_concat/);
  });

  it('scalarMin and scalarMax', () => {
    expect(toSQL(scalarMin(sql`a`, sql`b`)).sql).toBe('min(a, b)');
    expect(toSQL(scalarMax('x', sql`excluded.p`))).toEqual({
      sql: 'max(?, excluded.p)',
      params: ['x'],
    });
  });

  it('the boolean comparisons keep `= 1` / `= 0`, so partial indexes still match', () => {
    expect(toSQL(isTrue(pageViews.isBot)).sql).toBe('"page_views"."is_bot" = 1');
    expect(toSQL(isFalse(sql`asserted`)).sql).toBe('asserted = 0');
    expect(toSQL(isNotTrue(pageViews.privacySignal)).sql).toBe(
      '"page_views"."privacy_signal" is not 1',
    );
  });

  it('randomUuidV4 is the hand-written uuid expression', () => {
    expect(toSQL(randomUuidV4()).sql).toBe(
      "lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))",
    );
  });
});

describe('dialect, AECI-2609 builders: run on SQLite', () => {
  const STORED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  it('isoTimestampShift returns the exact stored format, YYYY-MM-DDTHH:MM:SS.sssZ', () => {
    const stored = '2026-08-26T05:46:00.000Z';
    for (const [modifier, expected] of [
      ['-30 days', '2026-07-27T05:46:00.000Z'],
      ['+30 days', '2026-09-25T05:46:00.000Z'],
      ['+0 days', stored],
    ] as const) {
      const shifted = scalar(isoTimestampShift(stored, modifier));
      expect(shifted).toBe(expected);
      expect(shifted).toMatch(STORED);
    }
    expect(scalar(isoTimestampShift('2026-01-31T23:59:59.999Z', '+1 days'))).toBe(
      '2026-02-01T23:59:59.999Z',
    );
  });

  it('groupConcat, scalarMin and scalarMax', () => {
    expect(
      scalar(
        sql`(SELECT ${groupConcat(sql`value`, { separator: ' | ' })} FROM ${jsonEach('["a","b"]')})`,
      ),
    ).toBe('a | b');
    expect(scalar(scalarMin('b', 'a'))).toBe('a');
    expect(scalar(scalarMax('b', 'a'))).toBe('b');
    expect(scalar(scalarMin('b', sql`NULL`))).toBeNull();
  });

  it('randomUuidV4 makes a v4 uuid, a different one per row', () => {
    const one = scalar(randomUuidV4());
    expect(one).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const rows = scalar(
      sql`(SELECT count(DISTINCT u) FROM (SELECT ${randomUuidV4()} AS u FROM ${jsonEach('[1,2,3,4]')}))`,
    );
    expect(rows).toBe(4);
  });

  it('the portable rewrites agree with the SQLite forms they replaced', () => {
    // `IS` / `IS NOT` became `IS NOT DISTINCT FROM` / `IS DISTINCT FROM`.
    for (const [a, b] of [
      [sql`'x'`, sql`'x'`],
      [sql`'x'`, sql`'y'`],
      [sql`NULL`, sql`'x'`],
      [sql`NULL`, sql`NULL`],
    ]) {
      expect(scalar(sql`${a} IS NOT DISTINCT FROM ${b}`)).toBe(scalar(sql`${a} IS ${b}`));
      expect(scalar(sql`${a} IS DISTINCT FROM ${b}`)).toBe(scalar(sql`${a} IS NOT ${b}`));
    }
    // `ifnull` became `coalesce`.
    expect(scalar(sql`coalesce(NULL, '')`)).toBe(scalar(sql`ifnull(NULL, '')`));
    // `isNotTrue` replaced `coalesce(flag, 0) = 0` on a 0/1/NULL column.
    for (const v of [sql`0`, sql`1`, sql`NULL`]) {
      expect(scalar(isNotTrue(v))).toBe(scalar(sql`coalesce(${v}, 0) = 0`));
    }
  });
});

describe('dialect, AECI-2614 table introspection: the SQL the call sites wrote by hand', () => {
  it('tableRowEstimate is two rowid edge probes, 0 on an empty table', () => {
    expect(toSQL(tableRowEstimate('page_views'))).toEqual({
      sql: 'coalesce((SELECT max(rowid) FROM "page_views") - (SELECT min(rowid) FROM "page_views") + 1, 0)',
      params: [],
    });
  });

  it('the CLI probes are byte-identical to the constants they replace', () => {
    expect(tableExistsQuery('licenses')).toBe(
      `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'licenses';`,
    );
    expect(tableDdlQuery('audit_log')).toBe(
      `SELECT "sql" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'audit_log';`,
    );
    expect(columnExistsQuery('taxonomy_categories', 'product_count')).toBe(
      `SELECT "name" FROM pragma_table_info('taxonomy_categories') WHERE "name" = 'product_count';`,
    );
  });

  it('answers on a real database', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, c TEXT)');
    const get = (q: string) => db.prepare(q).all();
    expect(get(tableExistsQuery('t'))).toEqual([{ name: 't' }]);
    expect(get(tableExistsQuery('missing'))).toEqual([]);
    expect(get(tableDdlQuery('t'))).toEqual([
      { sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, c TEXT)' },
    ]);
    expect(get(columnExistsQuery('t', 'c'))).toEqual([{ name: 'c' }]);
    expect(get(columnExistsQuery('t', 'nope'))).toEqual([]);
    const estimate = () => {
      const { sql: text, params } = toSQL(sql`select ${tableRowEstimate('t')} as n`);
      return (db.prepare(text).get(...params) as { n: number }).n;
    };
    expect(estimate()).toBe(0);
    db.exec("INSERT INTO t (c) VALUES ('a'), ('b'), ('c')");
    expect(estimate()).toBe(3);
    db.close();
  });

  it('refuses an identifier that could carry SQL', () => {
    expect(() => tableExistsQuery("x' OR '1'='1")).toThrow(/unsafe identifier/);
    expect(() => tableRowEstimate('page_views"; DROP TABLE x; --')).toThrow(/unsafe identifier/);
    expect(() => columnExistsQuery('t', 'C')).toThrow(/unsafe identifier/);
  });
});

describe('dialect, AECI-2612 builders: the SQL the retract lanes wrote by hand', () => {
  it('renderSqlText writes every bound value in as an escaped literal', () => {
    expect(renderSqlText(sql`SELECT 1 FROM "t" WHERE "id" = ${"a'b"} AND "n" = ${3};`)).toBe(
      `SELECT 1 FROM "t" WHERE "id" = 'a''b' AND "n" = 3;`,
    );
    // Nested SQL renders inline too.
    const inner = sql`"slug" = ${'box-2'}`;
    expect(renderSqlText(sql`SELECT "id" FROM "products" WHERE ${inner} LIMIT 1;`)).toBe(
      `SELECT "id" FROM "products" WHERE "slug" = 'box-2' LIMIT 1;`,
    );
  });

  it('timestampInstant and isoTimestampNow', () => {
    expect(toSQL(timestampInstant(sql`x."ends_at"`)).sql).toBe('julianday(x."ends_at")');
    expect(toSQL(isoTimestampNow()).sql).toBe(`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`);
  });

  it('run on SQLite', () => {
    expect(scalar(timestampInstant('2026-01-02T00:00:00.000Z'))).toBe(2461042.5);
    expect(scalar(timestampInstant('not a date'))).toBeNull();
    expect(scalar(isoTimestampNow())).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});
