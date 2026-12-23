/**
 * The dialect module's builders (ADR 0065 §2.4). Each `toSQL` case pins the Postgres SQL a
 * builder emits, so a change to a builder shows up here before it reaches a call site. The
 * `runs` cases execute the SQL on the harness's Postgres (AECI-2624). The SQLite bodies and
 * the better-sqlite3 runs went with the flip (AECI-2621).
 */

import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { makeTestDb, type TestDb } from '../test/d1';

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
  safeTimestamp,
  scalarMax,
  scalarMin,
  tableDdlQuery,
  tableExistsQuery,
  tableRowEstimate,
  timestampInstant,
  typed,
} from './dialect';
import { auditLog, pageViews } from './schema';

const toSQL = (q: SQL) => {
  const { sql: text, params } = new PgDialect().sqlToQuery(q);
  return { sql: text, params };
};

/** Run one scalar SELECT of `expr` on the harness's Postgres. */
async function scalar(expr: SQL, t?: TestDb): Promise<unknown> {
  const db = t ?? (await makeTestDb());
  const { sql: text, params } = toSQL(sql`select ${expr} as v`);
  return (await db.get<{ v: unknown }>(text, ...params))?.v;
}

/** Parse a JSON result, which reaches JS as text (the client parses no JSON). */
const parsed = async (expr: SQL, t: TestDb) => JSON.parse((await scalar(expr, t)) as string);

const STRICT = (path: string) => `'strict ${path}'::jsonpath`;
const ISO_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

describe('dialect, operand typing', () => {
  it('typed casts a bound JS value by its type and passes SQL through', () => {
    expect(toSQL(typed('s'))).toEqual({ sql: '$1::text', params: ['s'] });
    expect(toSQL(typed(3))).toEqual({ sql: '$1::bigint', params: [3] });
    expect(toSQL(typed(1.5))).toEqual({ sql: '$1::double precision', params: [1.5] });
    expect(toSQL(typed(true))).toEqual({ sql: '$1::boolean', params: [true] });
    expect(toSQL(typed({ a: 1 }))).toEqual({ sql: '$1::jsonb', params: ['{"a":1}'] });
    expect(toSQL(typed(null))).toEqual({ sql: 'NULL', params: [] });
    expect(toSQL(typed(sql`x`))).toEqual({ sql: 'x', params: [] });
  });

  it('safeTimestamp is NULL for text that does not parse, as SQLite date functions were', async () => {
    expect(toSQL(safeTimestamp(sql`x`)).sql).toBe(
      `(CASE WHEN pg_input_is_valid(x, 'timestamptz') THEN (x)::timestamptz END)`,
    );
    const t = await makeTestDb();
    expect(await scalar(sql`${safeTimestamp('not a date')} IS NULL`, t)).toBe(true);
    expect(await scalar(sql`${safeTimestamp('2026-01-02T00:00:00.000Z')} IS NULL`, t)).toBe(false);
  });
});

describe('dialect, AECI-2608 JSON builders: toSQL pins the Postgres SQL', () => {
  it('jsonEach binds a JSON string and inlines SQL', () => {
    expect(toSQL(sql`x IN (SELECT value FROM ${jsonEach('["a"]')})`)).toEqual({
      sql: 'x IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))',
      params: ['["a"]'],
    });
    expect(toSQL(jsonEach(sql`e.doc`)).sql).toBe('jsonb_array_elements_text((e.doc)::jsonb)');
  });

  it('jsonExtract inlines a literal path, binds a wrapped one, and reads text', () => {
    expect(toSQL(jsonExtract(auditLog.metadata, '$.vendorId'))).toEqual({
      sql: `(jsonb_path_query_first(("audit_log"."metadata")::jsonb, ${STRICT('$.vendorId')}, '{}'::jsonb, true) #>> '{}')`,
      params: [],
    });
    expect(toSQL(jsonExtract(auditLog.metadata, sql`${'$.batchId'}`))).toEqual({
      sql: `(jsonb_path_query_first(("audit_log"."metadata")::jsonb, ('strict ' || $1)::jsonpath, '{}'::jsonb, true) #>> '{}')`,
      params: ['$.batchId'],
    });
  });

  it('jsonExtract refuses a path literal that could close the quote', () => {
    expect(() => jsonExtract(auditLog.metadata, "$.a') OR (1")).toThrow(/unsafe JSON path/);
  });

  it('jsonValid and jsonType', () => {
    expect(toSQL(jsonValid(auditLog.afterState)).sql).toBe('(("audit_log"."after_state") IS JSON)');
    expect(toSQL(jsonValid('x'))).toEqual({ sql: '($1::text IS JSON)', params: ['x'] });
    const type = toSQL(jsonType(auditLog.afterState)).sql;
    expect(type).toMatch(/^\(CASE jsonb_typeof\(\("audit_log"\."after_state"\)::jsonb\)/);
    expect(type).toContain(`WHEN 'string' THEN 'text'`);
  });

  it('jsonObject inlines keys and binds typed values or inlines SQL', () => {
    expect(
      toSQL(jsonObject({ kind: 'thread.closed', claimId: sql`c."id"`, closedReason: sql`'x'` })),
    ).toEqual({
      sql: `jsonb_build_object('kind', $1::text, 'claimId', c."id", 'closedReason', 'x')`,
      params: ['thread.closed'],
    });
    expect(() => jsonObject({ "a'": 1 })).toThrow(/unsafe JSON object key/);
  });

  it('jsonArray, jsonGroupArray, jsonQuote and jsonValue', () => {
    expect(toSQL(jsonArray(sql`a`, sql`b`, sql`c`)).sql).toBe('jsonb_build_array(a, b, c)');
    expect(toSQL(jsonGroupArray(sql`je.key`)).sql).toBe(`coalesce(jsonb_agg(je.key), '[]'::jsonb)`);
    expect(toSQL(jsonGroupArray(sql`x`, { distinct: true })).sql).toBe(
      `coalesce(jsonb_agg(distinct x), '[]'::jsonb)`,
    );
    expect(toSQL(jsonQuote(sql`t."a"`)).sql).toBe('to_jsonb(t."a")');
    expect(toSQL(jsonValue(sql`x`)).sql).toBe('(x)::jsonb');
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
      sql: `jsonb_set(jsonb_set((m)::jsonb, '{"cause"}'::text[], to_jsonb($1::text), true), '{"claimId"}'::text[], to_jsonb(t."id"), true)`,
      params: ['c'],
    });
    const bound = toSQL(jsonSet(sql`m`, [[sql`${'$.a'}`, 'h']]));
    expect(bound.params).toEqual(['$.a', 'h']);
    expect(bound.sql).toMatch(/^jsonb_set\(\(m\)::jsonb, array_remove\(regexp_split_to_array\(/);
    // A JS null writes JSON null, as SQLite's json_replace(…, NULL) did.
    expect(toSQL(jsonReplace(sql`m`, '$.name', null))).toEqual({
      sql: `jsonb_set((m)::jsonb, '{"name"}'::text[], 'null'::jsonb, false)`,
      params: [],
    });
    expect(toSQL(jsonRemove(sql`m`, ['$.a', '$.b'])).sql).toBe(
      `(((m)::jsonb #- '{"a"}'::text[]) #- '{"b"}'::text[])`,
    );
  });
});

describe('dialect, AECI-2608 JSON builders: run on Postgres', () => {
  it('reads, builds and edits JSON', async () => {
    const t = await makeTestDb();
    // JSON reads come back as text: the client parses no JSON (`db/client.ts`).
    expect(await scalar(jsonExtract('{"a":{"b":7}}', '$.a.b'), t)).toBe('7');
    expect(await scalar(jsonExtract('{"a":{"b":7}}', '$.a.z'), t)).toBeNull();
    expect(await scalar(jsonExtract('{"a":"x"}', sql`${'$.a'}`), t)).toBe('x');
    expect(await scalar(jsonValid('not json'), t)).toBe(false);
    expect(await scalar(jsonValid('{"a":1}'), t)).toBe(true);
    expect(await scalar(jsonType('{"a":"x"}', '$.a'), t)).toBe('text');
    expect(await scalar(jsonType('{"a":2}', '$.a'), t)).toBe('integer');
    expect(await scalar(jsonType('{"a":2.5}', '$.a'), t)).toBe('real');
    expect(await scalar(jsonType('{"a":true}', '$.a'), t)).toBe('true');
    expect(await scalar(jsonType('{"a":[1]}', '$.a'), t)).toBe('array');
    expect(await scalar(jsonType('{"a":1}', '$.missing'), t)).toBeNull();
    // `jsonb` prints `{"a": 1}` with a space and orders keys by length then bytes, so the
    // built documents are compared parsed.
    expect(await parsed(jsonObject({ a: sql`1`, b: jsonValue('{"c":2}') }), t)).toEqual({
      a: 1,
      b: { c: 2 },
    });
    expect(await parsed(jsonArray(sql`1`, 'x'), t)).toEqual([1, 'x']);
    expect(await parsed(jsonSet('{"a":1}', [['$.b', sql`2`]]), t)).toEqual({ a: 1, b: 2 });
    expect(await parsed(jsonReplace('{"a":1}', '$.z', sql`2`), t)).toEqual({ a: 1 });
    expect(await parsed(jsonReplace('{"a":1}', '$.a', null), t)).toEqual({ a: null });
    expect(await parsed(jsonRemove('{"a":1,"b":2}', ['$.a']), t)).toEqual({ b: 2 });
    expect(await scalar(jsonQuote('x'), t)).toBe('"x"');
    expect(
      await scalar(sql`(SELECT ${jsonGroupArray(sql`value::int`)} FROM ${jsonEach('[3,1,2]')})`, t),
    ).toBe('[3, 1, 2]');
    // An empty group is `[]`, as SQLite's json_group_array gave, not NULL.
    expect(
      await scalar(sql`(SELECT ${jsonGroupArray(sql`value`)} FROM ${jsonEach('[]')})`, t),
    ).toBe('[]');
  });
});

describe('dialect, AECI-2609 builders: toSQL pins the Postgres SQL', () => {
  it('isoTimestampShift writes the stored format and binds the modifier', () => {
    expect(toSQL(isoTimestampShift(pageViews.createdAt, '-30 days'))).toEqual({
      sql: `to_char(((CASE WHEN pg_input_is_valid("page_views"."created_at", 'timestamptz') THEN ("page_views"."created_at")::timestamptz END) + ($1::text)::interval) AT TIME ZONE 'UTC', ${ISO_FORMAT})`,
      params: ['-30 days'],
    });
  });

  it('groupConcat with a separator, with distinct, and bare', () => {
    expect(toSQL(groupConcat(sql`v.name`, { separator: ' | ' })).sql).toBe(
      `string_agg((v.name)::text, ' | ')`,
    );
    expect(toSQL(groupConcat(sql`x`, { distinct: true })).sql).toBe(
      `string_agg(distinct (x)::text, ',')`,
    );
    expect(toSQL(groupConcat(sql`x`)).sql).toBe(`string_agg((x)::text, ',')`);
    expect(() => groupConcat(sql`x`, { separator: "'" })).toThrow(/unsafe groupConcat/);
  });

  it('scalarMin and scalarMax keep the SQLite NULL rule by hand', () => {
    expect(toSQL(scalarMin(sql`a`, sql`b`)).sql).toBe(
      '(CASE WHEN a IS NULL OR b IS NULL THEN NULL ELSE least(a, b) END)',
    );
    expect(toSQL(scalarMax('x', sql`excluded.p`))).toEqual({
      sql: '(CASE WHEN $1::text IS NULL OR excluded.p IS NULL THEN NULL ELSE greatest($2::text, excluded.p) END)',
      params: ['x', 'x'],
    });
  });

  it('the boolean comparisons say `= true` / `= false`, so the partial indexes match', () => {
    expect(toSQL(isTrue(pageViews.isBot)).sql).toBe('"page_views"."is_bot" = true');
    expect(toSQL(isFalse(sql`asserted`)).sql).toBe('asserted = false');
    expect(toSQL(isNotTrue(pageViews.privacySignal)).sql).toBe(
      '"page_views"."privacy_signal" IS NOT TRUE',
    );
  });

  it('randomUuidV4 is gen_random_uuid as text', () => {
    expect(toSQL(randomUuidV4()).sql).toBe('gen_random_uuid()::text');
  });
});

describe('dialect, AECI-2609 builders: run on Postgres', () => {
  const STORED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  it('isoTimestampShift returns the exact stored format, YYYY-MM-DDTHH:MM:SS.sssZ', async () => {
    const t = await makeTestDb();
    const stored = '2026-08-26T05:46:00.000Z';
    for (const [modifier, expected] of [
      ['-30 days', '2026-07-27T05:46:00.000Z'],
      ['+30 days', '2026-09-25T05:46:00.000Z'],
      ['+0 days', stored],
    ] as const) {
      const shifted = await scalar(isoTimestampShift(stored, modifier), t);
      expect(shifted).toBe(expected);
      expect(shifted).toMatch(STORED);
    }
    expect(await scalar(isoTimestampShift('2026-01-31T23:59:59.999Z', '+1 days'), t)).toBe(
      '2026-02-01T23:59:59.999Z',
    );
    expect(await scalar(isoTimestampShift('not a date', '+1 days'), t)).toBeNull();
  });

  it('groupConcat, scalarMin and scalarMax', async () => {
    const t = await makeTestDb();
    expect(
      await scalar(
        sql`(SELECT ${groupConcat(sql`value`, { separator: ' | ' })} FROM ${jsonEach('["a","b"]')})`,
        t,
      ),
    ).toBe('a | b');
    expect(
      await scalar(
        sql`(SELECT ${groupConcat(sql`value`, { distinct: true })} FROM ${jsonEach('["a","a","b"]')})`,
        t,
      ),
    ).toBe('a,b');
    expect(await scalar(scalarMin('b', 'a'), t)).toBe('a');
    expect(await scalar(scalarMax('b', 'a'), t)).toBe('b');
    expect(await scalar(scalarMin('b', sql`NULL::text`), t)).toBeNull();
    expect(await scalar(scalarMax(sql`NULL::text`, 'b'), t)).toBeNull();
  });

  it('randomUuidV4 makes a v4 uuid, a different one per row', async () => {
    const t = await makeTestDb();
    const one = await scalar(randomUuidV4(), t);
    expect(one).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const rows = await scalar(
      sql`(SELECT count(DISTINCT u)::int FROM (SELECT ${randomUuidV4()} AS u FROM ${jsonEach('[1,2,3,4]')}) s)`,
      t,
    );
    expect(rows).toBe(4);
  });

  it('the boolean tests and the distinctness operators keep the SQLite truth tables', async () => {
    const t = await makeTestDb();
    // `IS` / `IS NOT` became `IS NOT DISTINCT FROM` / `IS DISTINCT FROM`.
    for (const [a, b, same] of [
      [sql`'x'`, sql`'x'`, true],
      [sql`'x'`, sql`'y'`, false],
      [sql`NULL::text`, sql`'x'`, false],
      [sql`NULL::text`, sql`NULL::text`, true],
    ] as const) {
      expect(await scalar(sql`${a} IS NOT DISTINCT FROM ${b}`, t)).toBe(same);
      expect(await scalar(sql`${a} IS DISTINCT FROM ${b}`, t)).toBe(!same);
    }
    // `isNotTrue` replaced `coalesce(flag, 0) = 0`: false and NULL are both "not true".
    for (const [v, isT, isF, notT] of [
      [sql`true`, true, false, false],
      [sql`false`, false, true, true],
      [sql`NULL::boolean`, null, null, true],
    ] as const) {
      expect(await scalar(isTrue(v), t)).toBe(isT);
      expect(await scalar(isFalse(v), t)).toBe(isF);
      expect(await scalar(isNotTrue(v), t)).toBe(notT);
    }
  });
});

describe('dialect, AECI-2614 table introspection', () => {
  it('tableRowEstimate reads the planner estimate, never NULL', () => {
    expect(toSQL(tableRowEstimate('page_views'))).toEqual({
      sql: `coalesce((SELECT greatest(reltuples, 0)::bigint FROM pg_class WHERE oid = to_regclass('page_views')), 0)`,
      params: [],
    });
  });

  it('the CLI probes read information_schema for the current schema', () => {
    expect(tableExistsQuery('licenses')).toBe(
      `SELECT table_name AS "name" FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'licenses';`,
    );
    expect(tableDdlQuery('audit_log')).toBe(
      `SELECT string_agg('"' || column_name || '"', ' ' ORDER BY ordinal_position) AS "sql" FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'audit_log' HAVING count(*) > 0;`,
    );
    expect(columnExistsQuery('taxonomy_categories', 'product_count')).toBe(
      `SELECT column_name AS "name" FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'taxonomy_categories' AND column_name = 'product_count';`,
    );
  });

  it('answers on a real database', async () => {
    const t = await makeTestDb();
    // A scratch table changes the schema signature, so the harness clones a fresh
    // database for the next test if the DROP below never runs.
    await t.run('CREATE TABLE dialect_probe (id integer PRIMARY KEY, c text)');
    try {
      expect(await t.all(tableExistsQuery('dialect_probe'))).toEqual([{ name: 'dialect_probe' }]);
      expect(await t.all(tableExistsQuery('missing'))).toEqual([]);
      expect(await t.all(tableDdlQuery('dialect_probe'))).toEqual([{ sql: '"id" "c"' }]);
      expect(await t.all(tableDdlQuery('missing'))).toEqual([]);
      expect(await t.all(columnExistsQuery('dialect_probe', 'c'))).toEqual([{ name: 'c' }]);
      expect(await t.all(columnExistsQuery('dialect_probe', 'nope'))).toEqual([]);
      const estimate = async () => Number(await scalar(tableRowEstimate('dialect_probe'), t));
      // Never analyzed: reltuples is -1, which reads 0.
      expect(await estimate()).toBe(0);
      await t.run("INSERT INTO dialect_probe (id, c) VALUES (1, 'a'), (2, 'b'), (3, 'c')");
      await t.run('ANALYZE dialect_probe');
      expect(await estimate()).toBe(3);
      expect(Number(await scalar(tableRowEstimate('no_such_table'), t))).toBe(0);
    } finally {
      await t.run('DROP TABLE IF EXISTS dialect_probe');
    }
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
    expect(toSQL(timestampInstant(sql`x."ends_at"`)).sql).toBe(
      `extract(epoch from (CASE WHEN pg_input_is_valid(x."ends_at", 'timestamptz') THEN (x."ends_at")::timestamptz END))`,
    );
    expect(toSQL(isoTimestampNow()).sql).toBe(
      `to_char((clock_timestamp()) AT TIME ZONE 'UTC', ${ISO_FORMAT})`,
    );
  });

  it('run on Postgres', async () => {
    const t = await makeTestDb();
    const instant = async (ts: string) => Number(await scalar(timestampInstant(ts), t));
    // Epoch seconds: a number that orders by instant, as SQLite's julianday did.
    expect(await instant('2026-01-02T00:00:00.000Z')).toBe(
      Date.parse('2026-01-02T00:00:00.000Z') / 1000,
    );
    expect(await instant('2026-01-02T00:00:00.000+07:00')).toBeLessThan(
      await instant('2026-01-02T00:00:00.000Z'),
    );
    expect(await scalar(timestampInstant('not a date'), t)).toBeNull();
    expect(await scalar(isoTimestampNow(), t)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
  });
});
