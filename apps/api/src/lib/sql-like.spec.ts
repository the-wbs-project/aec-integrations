/**
 * `lib/sql-like.ts` (AECI-2609): the one case-insensitive `LIKE` and the two escaped
 * searches built on it. The SQL is pinned to what the call sites emitted before, and the
 * case fold is checked on SQLite.
 */

import Database from 'better-sqlite3';
import { like, sql, type SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';

import { products } from '../db/schema';
import { likeContains, likeInsensitive, likeStartsWith } from './sql-like';

const toSQL = (q: SQL) => {
  const { sql: text, params } = new SQLiteSyncDialect().sqlToQuery(q);
  return { sql: text, params };
};

function matches(predicate: SQL, value: string): boolean {
  const { sql: text, params } = toSQL(sql`select ${predicate} as v`);
  const db = new Database(':memory:');
  try {
    const bound = text.replace('"products"."name"', '?');
    return (db.prepare(bound).get(value, ...(params as unknown[])) as { v: number }).v === 1;
  } finally {
    db.close();
  }
}

describe('sql-like', () => {
  it('likeInsensitive emits what Drizzle like() emitted at the search call sites', () => {
    expect(toSQL(likeInsensitive(products.name, '%acme%'))).toEqual(
      toSQL(like(products.name, '%acme%')),
    );
    expect(toSQL(likeInsensitive(products.name, '%acme%'))).toEqual({
      sql: '"products"."name" like ?',
      params: ['%acme%'],
    });
  });

  it('likeContains and likeStartsWith keep their escaped SQL', () => {
    expect(toSQL(likeContains(products.name, '50%_off'))).toEqual({
      sql: `"products"."name" like ? escape '\\'`,
      params: ['%50\\%\\_off%'],
    });
    expect(toSQL(likeStartsWith(products.name, 'Ac'))).toEqual({
      sql: `"products"."name" like ? escape '\\'`,
      params: ['Ac%'],
    });
  });

  it('ignores ASCII case on SQLite', () => {
    expect(matches(likeInsensitive(products.name, '%acme%'), 'ACME Build')).toBe(true);
    expect(matches(likeContains(products.name, 'acme'), 'The Acme Co')).toBe(true);
    expect(matches(likeStartsWith(products.name, 'acme'), 'ACME')).toBe(true);
    expect(matches(likeContains(products.name, '%'), 'no percent')).toBe(false);
  });
});
