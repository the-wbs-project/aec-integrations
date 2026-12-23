/**
 * AECI-2604, AECI-2621: `runBatch` and the abort helpers in `db/batch.ts` on Postgres.
 *
 * The SQL section renders each helper with Drizzle's `node-postgres` client over a stub
 * connection (`toSQL()` runs nothing) and pins the text. The live section runs guards
 * and transactions on the Postgres harness: an abort rolls the batch back, a passing guard
 * lets it commit, and `isAbortError` reads the `AE001` the abort function raises.
 */

import { eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTestDb, type TestDb } from '../test/d1';
import {
  ABORT_SQLSTATE,
  abortCase,
  abortExpr,
  abortExprText,
  abortIf,
  abortIfChangeCountIsNot,
  abortIfNoChange,
  BatchAbortError,
  type BatchTuple,
  ChangeCountGuard,
  isAbortError,
  isSerializationFailure,
  MAX_BATCH_RETRIES,
  ONE_ROW,
  runBatch,
} from './batch';
import { AppPgClient, drizzleOver } from './client';
import { integrations, products } from './schema';

const db = drizzleOver(new AppPgClient(() => ({}) as pg.Client));

const render = (stmt: { toSQL: () => { sql: string; params: unknown[] } }) => stmt.toSQL();

describe('abort helpers', () => {
  it('abortIf selects the guard FROM one row, with the token bound', () => {
    const stmt = abortIf(
      db,
      sql`NOT EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = ${'p1'})`,
      'gone',
    );
    expect(render(stmt)).toEqual({
      sql: 'select CASE WHEN NOT EXISTS (SELECT 1 FROM "products" WHERE "id" = $1) THEN aeci_abort($2::text) END from (SELECT 1)',
      params: ['p1', 'gone'],
    });
  });

  it('abortIf with an inline token writes it into the SQL text', () => {
    const condition = sql`EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = ${'v1'})`;
    expect(render(abortIf(db, sql`${condition}`, 'license-still-live', { inline: true }))).toEqual({
      sql: 'select CASE WHEN EXISTS (SELECT 1 FROM "products" WHERE "products"."id" = $1) THEN aeci_abort(\'license-still-live\') END from (SELECT 1)',
      params: ['v1'],
    });
  });

  it('abortCase reads FROM the guarded table', () => {
    const stmt = db
      .select({
        guard: abortCase(sql`${integrations.retiredAt} IS NOT NULL`, 'integration-retired', {
          inline: true,
        }),
      })
      .from(integrations)
      .where(eq(integrations.id, 'i1'));
    expect(render(stmt).sql).toBe(
      'select CASE WHEN "retired_at" IS NOT NULL THEN aeci_abort(\'integration-retired\') END from "integrations" where "integrations"."id" = $1',
    );
  });

  it('abortExpr and abortExprText', () => {
    expect(render(db.select({ g: abortExpr('race-token') }).from(ONE_ROW))).toEqual({
      sql: 'select aeci_abort($1::text) from (SELECT 1)',
      params: ['race-token'],
    });
    expect(abortExprText('rename-precondition-changed')).toBe(
      "aeci_abort('rename-precondition-changed')",
    );
  });

  it('refuses an inline token that is not a plain word', () => {
    expect(() => abortExpr("x') OR (1", { inline: true })).toThrow(/cannot be written inline/);
    expect(() => abortExprText("it's")).toThrow(/cannot be written inline/);
  });

  it('abortIfNoChange and abortIfChangeCountIsNot are row-count guards, not SQL', () => {
    const none = abortIfNoChange(db, 'race-token');
    expect(none).toBeInstanceOf(ChangeCountGuard);
    expect(none.accepts(0)).toBe(false);
    expect(none.accepts(2)).toBe(true);
    const three = abortIfChangeCountIsNot(db, 3, 'race-token');
    expect(three.accepts(3)).toBe(true);
    expect(three.accepts(2)).toBe(false);
  });
});

describe('isAbortError', () => {
  const pgAbort = (token: string) =>
    Object.assign(new Error(token), { code: ABORT_SQLSTATE, severity: 'ERROR' });

  it('matches AE001 on the cause chain, with or without a token', () => {
    const wrapped = new Error('Failed query', { cause: pgAbort('race-token') });
    expect(isAbortError(wrapped)).toBe(true);
    expect(isAbortError(wrapped, 'race-token')).toBe(true);
    expect(isAbortError(wrapped, ['other', 'race-'])).toBe(true);
    // The D1 rule, kept: any guard's abort matches any token.
    expect(isAbortError(wrapped, 'other')).toBe(true);
    expect(isAbortError(new Error('raised race-token'), 'race-token')).toBe(true);
    expect(isAbortError(new Error('raised race-token'), 'other')).toBe(false);
    expect(isAbortError(new BatchAbortError('race-token'), 'race-token')).toBe(true);
  });

  it('reads a string that names AE001', () => {
    expect(isAbortError('ERROR: AE001 race-token', 'race-token')).toBe(true);
    expect(isAbortError('ERROR: authentication failed')).toBe(false);
    expect(isAbortError('ERROR: authentication failed', 'race-token')).toBe(false);
    expect(isAbortError('')).toBe(false);
  });

  it('does not match another failure, and stops on a cause cycle', () => {
    expect(isAbortError(Object.assign(new Error('dup'), { code: '23505' }))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    const a = new Error('a') as Error & { cause?: unknown };
    a.cause = new Error('b', { cause: a });
    expect(isAbortError(a)).toBe(false);
  });

  it('reads 40001 and 40P01 as serialization failures', () => {
    expect(isSerializationFailure(new Error('x', { cause: { code: '40001' } }))).toBe(true);
    expect(isSerializationFailure({ code: '40P01' })).toBe(true);
    expect(isSerializationFailure({ code: '23505' })).toBe(false);
    expect(MAX_BATCH_RETRIES).toBe(3);
  });
});

describe('runBatch on the Postgres harness', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
    await t.db.insert(products).values({ id: 'p1', slug: 'a', name: 'A' });
  });
  afterEach(() => t.dispose());

  it('abortIfNoChange rolls the batch back when the UPDATE matched nothing', async () => {
    const error = await runBatch(t.db, [
      t.db.update(products).set({ name: 'B' }).where(eq(products.id, 'gone')),
      abortIfNoChange(t.db, 'race-token'),
      t.db.insert(products).values({ id: 'p2', slug: 'b', name: 'B' }),
    ] as unknown as BatchTuple).catch((e: unknown) => e);
    expect(isAbortError(error, 'race-token')).toBe(true);
    expect(await t.db.select().from(products)).toHaveLength(1);
  });

  it('an aeci_abort guard rolls back the writes before it', async () => {
    const error = await runBatch(t.db, [
      t.db.insert(products).values({ id: 'p2', slug: 'b', name: 'B' }),
      abortIf(t.db, sql`EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = 'p1')`, 'x-y'),
    ] as unknown as BatchTuple).catch((e: unknown) => e);
    expect(isAbortError(error, 'x-y')).toBe(true);
    expect(await t.db.select().from(products)).toHaveLength(1);
  });

  it('abortIf passes when its condition is false, and the batch commits', async () => {
    const [, updated] = await runBatch(t.db, [
      abortIf(t.db, sql`NOT EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = 'p1')`, 'x'),
      t.db
        .update(products)
        .set({ name: 'B' })
        .where(eq(products.id, 'p1'))
        .returning({ id: products.id }),
    ] as const);
    expect(updated).toEqual([{ id: 'p1' }]);
    expect((await t.db.select().from(products))[0]?.name).toBe('B');
  });

  it('leaves the client usable after a failed batch', async () => {
    await runBatch(t.db, [
      t.db.insert(products).values({ id: 'p1', slug: 'dup', name: 'Dup' }),
    ]).catch(() => {});
    expect(await t.db.select().from(products)).toHaveLength(1);
  });
});
