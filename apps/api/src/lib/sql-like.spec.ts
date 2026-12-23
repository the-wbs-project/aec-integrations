/**
 * `lib/sql-like.ts` (AECI-2609, AECI-2621): the one case-insensitive `LIKE` and the two
 * escaped searches built on it. The SQL is pinned to `ilike`, because Postgres `LIKE`
 * keeps case, and the ASCII case fold is checked on Postgres.
 */

import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { products } from '../db/schema';
import { makeTestDb } from '../test/d1';
import { likeContains, likeInsensitive, likeStartsWith } from './sql-like';

const toSQL = (q: SQL) => {
  const { sql: text, params } = new PgDialect().sqlToQuery(q);
  return { sql: text, params };
};

/** Does `predicate`, with the column replaced by `value`, hold on Postgres? */
async function matches(predicate: SQL, value: string): Promise<boolean> {
  const { sql: text, params } = toSQL(sql`select ${predicate} as v`);
  const n = params.length + 1;
  const bound = text.replace('"products"."name"', `$${n}::text`);
  const t = await makeTestDb();
  const row = await t.get<{ v: boolean }>(bound, ...(params as string[]), value);
  return row?.v === true;
}

describe('sql-like', () => {
  it('likeInsensitive emits ilike with the pattern bound', () => {
    expect(toSQL(likeInsensitive(products.name, '%acme%'))).toEqual({
      sql: '"products"."name" ilike $1',
      params: ['%acme%'],
    });
  });

  it('likeContains and likeStartsWith keep their escaped SQL', () => {
    expect(toSQL(likeContains(products.name, '50%_off'))).toEqual({
      sql: `"products"."name" ilike $1 escape '\\'`,
      params: ['%50\\%\\_off%'],
    });
    expect(toSQL(likeStartsWith(products.name, 'Ac'))).toEqual({
      sql: `"products"."name" ilike $1 escape '\\'`,
      params: ['Ac%'],
    });
  });

  it('ignores ASCII case on Postgres', async () => {
    expect(await matches(likeInsensitive(products.name, '%acme%'), 'ACME Build')).toBe(true);
    expect(await matches(likeContains(products.name, 'acme'), 'The Acme Co')).toBe(true);
    expect(await matches(likeStartsWith(products.name, 'acme'), 'ACME')).toBe(true);
    expect(await matches(likeContains(products.name, '%'), 'no percent')).toBe(false);
    expect(await matches(likeContains(products.name, '50%_off'), '50%_OFF today')).toBe(true);
    expect(await matches(likeContains(products.name, '50%_off'), '50 percent off')).toBe(false);
  });
});
