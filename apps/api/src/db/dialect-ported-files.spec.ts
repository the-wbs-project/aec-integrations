/**
 * The dialect builders added when the string-built SQL files were ported (ADR 0065 §2.4):
 * AECI-2611 (`lib/legal-retention-prune.ts`) and AECI-2613 (`lib/metrics-backfill.ts`,
 * `lib/rename-slug.ts`, `lib/traffic-shadow.ts`). Kept apart from `dialect.spec.ts` so parallel
 * ports do not collide. Each `toSQL` case pins the Postgres SQL a builder emits, and the
 * `runs` cases execute it on the harness's Postgres (AECI-2624).
 */

import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { makeTestDb } from '../test/d1';

import {
  containsText,
  isNotTrue,
  isoTimestampShift,
  isTrue,
  jsonArrayLength,
  jsonEachAt,
  sqlText,
} from './dialect';

const toSQL = (q: SQL) => {
  const { sql: text, params } = new PgDialect().sqlToQuery(q);
  return { sql: text, params };
};

/** Run one scalar SELECT of `expr` on the harness's Postgres. */
async function scalar(expr: SQL): Promise<unknown> {
  const t = await makeTestDb();
  const { sql: text, params } = toSQL(sql`select ${expr} as v`);
  return (await t.get<{ v: unknown }>(text, ...params))?.v;
}

describe('dialect, AECI-2611 builders: toSQL pins the Postgres SQL', () => {
  it('jsonEachAt inlines a literal path and binds a wrapped one', () => {
    expect(toSQL(sql`SELECT 1 FROM ${jsonEachAt(sql`c.doc`, '$.acceptance_ids')} "j"`)).toEqual({
      sql: `SELECT 1 FROM jsonb_array_elements_text(jsonb_path_query_first((c.doc)::jsonb, 'strict $.acceptance_ids'::jsonpath, '{}'::jsonb, true)) "j"`,
      params: [],
    });
    expect(toSQL(jsonEachAt(sql`c.doc`, sql`${'$.acceptance_ids'}`))).toEqual({
      sql: `jsonb_array_elements_text(jsonb_path_query_first((c.doc)::jsonb, ('strict ' || $1)::jsonpath, '{}'::jsonb, true))`,
      params: ['$.acceptance_ids'],
    });
  });

  it('jsonEachAt refuses a path literal that could close the quote', () => {
    expect(() => jsonEachAt(sql`c.doc`, "$.a') OR (1")).toThrow(/unsafe JSON path/);
  });

  it('jsonArrayLength with and without a path', () => {
    expect(toSQL(jsonArrayLength(sql`c.doc`)).sql).toBe(
      `(CASE WHEN (c.doc)::jsonb IS NULL THEN NULL WHEN jsonb_typeof((c.doc)::jsonb) = 'array' THEN jsonb_array_length((c.doc)::jsonb) ELSE 0 END)`,
    );
    const withPath = toSQL(jsonArrayLength(sql`c.doc`, sql`${'$.ids'}`));
    expect(withPath.sql).toContain(
      `jsonb_array_length(jsonb_path_query_first((c.doc)::jsonb, ('strict ' || $3)::jsonpath, '{}'::jsonb, true))`,
    );
    // The path is bound once per place the value is read: the NULL test, the type test
    // and the length.
    expect(withPath.params).toEqual(['$.ids', '$.ids', '$.ids']);
  });
});

describe('dialect, AECI-2611 builders: run on Postgres', () => {
  it('jsonEachAt walks the array at the path', async () => {
    const doc = JSON.stringify({ acceptance_ids: ['a', 'b', 'c'] });
    expect(
      await scalar(
        sql`(SELECT string_agg(value, ',') FROM ${jsonEachAt(doc, '$.acceptance_ids')})`,
      ),
    ).toBe('a,b,c');
  });

  it('jsonEachAt yields no rows when the path is absent', async () => {
    const doc = JSON.stringify({ other: ['a'] });
    expect(
      await scalar(sql`(SELECT count(*) FROM ${jsonEachAt(doc, '$.acceptance_ids')})::int`),
    ).toBe(0);
  });

  it('jsonArrayLength counts the array at the path, and is NULL with no array there', async () => {
    const doc = JSON.stringify({ ids: [1, 2], other: 'x' });
    expect(await scalar(sql`${jsonArrayLength(doc, '$.ids')}::int`)).toBe(2);
    expect(await scalar(sql`${jsonArrayLength('[1,2,3]')}::int`)).toBe(3);
    expect(await scalar(jsonArrayLength(doc, '$.missing'))).toBeNull();
  });
});

describe("dialect, AECI-2613 builders: the ops scripts' SQL text", () => {
  it('sqlText renders raw operands to Postgres text with no bound values', () => {
    expect(sqlText(containsText(sql.raw('"url"'), sql.raw("'/vendors/acme'")))).toBe(
      `strpos("url", '/vendors/acme') > 0`,
    );
    expect(sqlText(isTrue(sql.raw('op."is_operator"')))).toBe('op."is_operator" = true');
    expect(sqlText(isNotTrue(sql.raw('"is_bot"')))).toBe('"is_bot" IS NOT TRUE');
    expect(
      sqlText(isoTimestampShift(sql.raw('page_views."created_at"'), sql.raw("'-7 days'"))),
    ).toBe(
      `to_char(((CASE WHEN pg_input_is_valid(page_views."created_at", 'timestamptz') THEN (page_views."created_at")::timestamptz END) + ('-7 days')::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    );
  });

  it('sqlText refuses a bound value, which the text could not carry', () => {
    expect(() => sqlText(containsText(sql.raw('"url"'), '/vendors/acme'))).toThrow(
      /cannot render 1 bound value/,
    );
  });

  it('containsText matches a substring, case-sensitive, with no pattern characters', async () => {
    expect(await scalar(containsText(sql`'/products/acme/x'`, sql`'/products/acme'`))).toBe(true);
    expect(await scalar(containsText(sql`'/products/ACME'`, sql`'/products/acme'`))).toBe(false);
    expect(await scalar(containsText(sql`'/products/a_me'`, sql`'a%'`))).toBe(false);
  });

  it('the shifted timestamp runs and compares as text with stored timestamps', async () => {
    const shifted = await scalar(
      isoTimestampShift(sql.raw("'2026-03-08T00:00:00.000Z'"), sql.raw("'-7 days'")),
    );
    expect(shifted).toBe('2026-03-01T00:00:00.000Z');
  });
});
