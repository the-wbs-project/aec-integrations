/**
 * AECI-2604: the abort helpers in `db/batch.ts` emit, on D1, the same SQL as the
 * hand-written guards they replaced. Each case builds the guard the old way and the
 * helper way, compares their `toSQL()`, and pins the exact text and parameters.
 *
 * The SQL comes from Drizzle's D1 client over a stub binding: `toSQL()` renders without
 * running anything. A short live section runs two guards on the SQLite harness to
 * show the abort still fires and `isAbortError` still reads it.
 */

import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ONE_ROW as ONE_ROW_FROM_CLAIMS } from '../lib/integration-claims';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  abortExpr,
  abortExprText,
  abortIf,
  abortIfChangeCountIsNot,
  abortIfNoChange,
  abortCase,
  type BatchTuple,
  isAbortError,
  ONE_ROW,
  runBatch,
} from './batch';
import type { Db } from './client';
import { integrations, products, schema } from './schema';

const db = drizzle({} as D1Database, { schema }) as unknown as Db;

/** The rendered statement, for comparing a helper with the guard it replaced. */
const render = (stmt: { toSQL: () => { sql: string; params: unknown[] } }) => stmt.toSQL();

describe('abort helpers emit the SQL of the guards they replaced', () => {
  it('abortIfNoChange, token bound', () => {
    const before = db
      .select({ guard: sql`CASE WHEN changes() = 0 THEN json(${'race-token'}) END` })
      .from(ONE_ROW);
    const after = abortIfNoChange(db, 'race-token');
    expect(render(after)).toEqual(render(before));
    expect(render(after)).toEqual({
      sql: 'select CASE WHEN changes() = 0 THEN json(?) END from (SELECT 1)',
      params: ['race-token'],
    });
  });

  it('abortIfNoChange, token inline', () => {
    const before = db
      .select({ guard: sql`CASE WHEN changes() = 0 THEN json('contest-not-open') END` })
      .from(ONE_ROW);
    const after = abortIfNoChange(db, 'contest-not-open', { inline: true });
    expect(render(after)).toEqual(render(before));
    expect(render(after)).toEqual({
      sql: "select CASE WHEN changes() = 0 THEN json('contest-not-open') END from (SELECT 1)",
      params: [],
    });
  });

  it('abortIfChangeCountIsNot', () => {
    const before = db
      .select({ guard: sql`CASE WHEN changes() <> ${3} THEN json(${'race-token'}) END` })
      .from(ONE_ROW);
    const after = abortIfChangeCountIsNot(db, 3, 'race-token');
    expect(render(after)).toEqual(render(before));
    expect(render(after)).toEqual({
      sql: 'select CASE WHEN changes() <> ? THEN json(?) END from (SELECT 1)',
      params: [3, 'race-token'],
    });
  });

  it('abortIf over a condition with a table, a column and a parameter', () => {
    const before = db
      .select({
        guard: sql`CASE WHEN NOT EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = ${'p1'}) THEN json(${'gone'}) END`,
      })
      .from(ONE_ROW);
    const after = abortIf(
      db,
      sql`NOT EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = ${'p1'})`,
      'gone',
    );
    expect(render(after)).toEqual(render(before));
    expect(render(after)).toEqual({
      sql: 'select CASE WHEN NOT EXISTS (SELECT 1 FROM "products" WHERE "id" = ?) THEN json(?) END from (SELECT 1)',
      params: ['p1', 'gone'],
    });
  });

  it('abortIf over a condition built elsewhere goes in as sql`${condition}`', () => {
    // A column inside a nested SQL keeps its table name; a top-level one loses it. The
    // old guard nested the condition, so the helper must too.
    const condition = sql`EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = ${'v1'})`;
    const before = db
      .select({ guard: sql`CASE WHEN ${condition} THEN json('license-still-live') END` })
      .from(sql`(SELECT 1)`);
    const after = abortIf(db, sql`${condition}`, 'license-still-live', { inline: true });
    expect(render(after)).toEqual(render(before));
    expect(render(after).sql).toBe(
      'select CASE WHEN EXISTS (SELECT 1 FROM "products" WHERE "products"."id" = ?) THEN json(\'license-still-live\') END from (SELECT 1)',
    );
    // Bare, its column would lose the table name: not the SQL D1 ran before.
    expect(render(abortIf(db, condition, 'license-still-live', { inline: true })).sql).not.toBe(
      render(before).sql,
    );
  });

  it('abortCase in a guard read FROM the guarded table', () => {
    const before = db
      .select({
        guard: sql`CASE WHEN ${integrations.retiredAt} IS NOT NULL THEN json('integration-retired') END`,
      })
      .from(integrations)
      .where(eq(integrations.id, 'i1'));
    const after = db
      .select({
        guard: abortCase(sql`${integrations.retiredAt} IS NOT NULL`, 'integration-retired', {
          inline: true,
        }),
      })
      .from(integrations)
      .where(eq(integrations.id, 'i1'));
    expect(render(after)).toEqual(render(before));
  });

  it('abortExpr inside a CASE laid out over several lines, both token forms', () => {
    const bound = (abort: ReturnType<typeof sql>) =>
      db
        .select({
          guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${products}
          WHERE ${products.id} = ${'p1'})
        THEN ${abort} END`,
        })
        .from(ONE_ROW);
    const beforeBound = db
      .select({
        guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${products}
          WHERE ${products.id} = ${'p1'})
        THEN json(${'race-token'}) END`,
      })
      .from(ONE_ROW);
    expect(render(bound(abortExpr('race-token')))).toEqual(render(beforeBound));

    const beforeInline = db
      .select({
        guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${products}
          WHERE ${products.id} = ${'p1'})
        THEN json('product-subscribed') END`,
      })
      .from(ONE_ROW);
    expect(render(bound(abortExpr('product-subscribed', { inline: true })))).toEqual(
      render(beforeInline),
    );
  });

  it('abortExpr as an unconditional guard over a filtered source', () => {
    const source = sql`(SELECT count(*) AS "n" FROM "audit_log") AS "ac"`;
    const before = db
      .select({ guard: sql`json(${'retention-race'})` })
      .from(source)
      .where(sql`"ac"."n" <> ${2}`);
    const after = db
      .select({ guard: abortExpr('retention-race') })
      .from(source)
      .where(sql`"ac"."n" <> ${2}`);
    expect(render(after)).toEqual(render(before));
    expect(render(after)).toEqual({
      sql: 'select json(?) from (SELECT count(*) AS "n" FROM "audit_log") AS "ac" where "ac"."n" <> ?',
      params: ['retention-race', 2],
    });
  });

  it('abortExprText for SQL built as a string', () => {
    const token = 'rename-precondition-changed';
    expect(`SELECT CASE WHEN 1 THEN ${abortExprText(token)} END;`).toBe(
      `SELECT CASE WHEN 1 THEN json('${token}') END;`,
    );
  });

  it('refuses an inline token that is not a plain word', () => {
    expect(() => abortExpr("x') OR (1", { inline: true })).toThrow(/cannot be written inline/);
    expect(() => abortExprText("it's")).toThrow(/cannot be written inline/);
  });

  it('ONE_ROW is the same object where `integration-claims` re-exports it', () => {
    expect(ONE_ROW_FROM_CLAIMS).toBe(ONE_ROW);
  });
});

describe('isAbortError', () => {
  const d1Error = (message: string) =>
    new Error(`D1_ERROR: ${message}`, { cause: new Error(message) });

  it('matches the D1 abort, wrapped or not, in any case', () => {
    expect(isAbortError(d1Error('malformed JSON: SQLITE_ERROR'))).toBe(true);
    expect(isAbortError(new Error('x', { cause: new Error('Malformed JSON') }))).toBe(true);
    expect(isAbortError({ message: 'malformed JSON' })).toBe(true);
  });

  it('reads a string, such as the output of a failed wrangler execute', () => {
    expect(isAbortError('✘ [ERROR] malformed JSON')).toBe(true);
    expect(isAbortError('✘ [ERROR] Authentication error')).toBe(false);
    expect(isAbortError('')).toBe(false);
  });

  it('matches a token in the text, one token or several', () => {
    expect(isAbortError(new Error('raised race-token'), 'race-token')).toBe(true);
    expect(isAbortError(new Error('flow-correction-x'), ['other', 'flow-correction-'])).toBe(true);
    expect(isAbortError(new Error('raised race-token'))).toBe(false);
  });

  it('does not match another failure', () => {
    expect(isAbortError(d1Error('UNIQUE constraint failed: products.slug'), 'race-token')).toBe(
      false,
    );
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
  });

  it('stops on a cause cycle', () => {
    const a = new Error('a') as Error & { cause?: unknown };
    const b = new Error('b', { cause: a });
    a.cause = b;
    expect(isAbortError(a)).toBe(false);
  });
});

describe('a guard aborts the batch on the SQLite harness', () => {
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

  it('abortIf passes when its condition is false', async () => {
    await runBatch(t.db, [
      abortIf(t.db, sql`NOT EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = 'p1')`, 'x'),
      t.db.update(products).set({ name: 'B' }).where(eq(products.id, 'p1')),
    ] as unknown as BatchTuple);
    expect((await t.db.select().from(products))[0]?.name).toBe('B');
  });
});
