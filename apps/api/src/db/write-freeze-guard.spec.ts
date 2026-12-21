/**
 * AECI-2618: the write freeze in the database client. A write statement, alone or in a
 * `runBatch`, asks the freeze check first and never reaches D1 on a frozen tier. Reads
 * never ask. Drives real Drizzle (`drizzle-orm/d1`) over a stub D1 binding, because the
 * in-memory harness does not go through `getDb`.
 */

import { ApiErrorCode } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import { errorHandler } from '../errors';
import { WriteFrozenError } from '../lib/write-freeze';
import { runBatch } from './batch';
import { jobRuns, schema } from './schema';
import { guardWrites, isWriteSql, type WriteCheck } from './write-freeze-guard';

function stubBinding() {
  const executed: string[] = [];
  const statement = (sql: string): D1PreparedStatement => {
    const stmt = {
      bind: () => stmt,
      run: vi.fn(async () => {
        executed.push(sql);
        return { results: [], success: true, meta: {} };
      }),
      all: vi.fn(async () => {
        executed.push(sql);
        return { results: [], success: true, meta: {} };
      }),
      raw: vi.fn(async () => {
        executed.push(sql);
        return [];
      }),
      first: vi.fn(async () => {
        executed.push(sql);
        return null;
      }),
    };
    return stmt as unknown as D1PreparedStatement;
  };
  const batchCalls: D1PreparedStatement[][] = [];
  const binding = {
    prepare: vi.fn((sql: string) => statement(sql)),
    batch: vi.fn(async (stmts: D1PreparedStatement[]) => {
      batchCalls.push(stmts);
      return stmts.map(() => ({ results: [], success: true, meta: {} }));
    }),
  };
  return { binding, executed, batchCalls };
}

const frozen: WriteCheck = () => {
  throw new WriteFrozenError({ retryAfterSeconds: 120 });
};

function dbOver(check: WriteCheck) {
  const stub = stubBinding();
  const db = drizzle(guardWrites(stub.binding as never, check) as unknown as D1Database, {
    schema,
  });
  return { db, ...stub };
}

const jobRunRow = {
  job: 'stats',
  startedAt: '2026-12-21T00:00:00.000Z',
  outcome: 'ok',
} as unknown as typeof jobRuns.$inferInsert;

describe('isWriteSql', () => {
  it.each([
    ['select * from products', false],
    ['  SELECT 1', false],
    ['pragma table_info(products)', false],
    ['explain query plan select 1', false],
    ['with x as (select 1) select * from x', false],
    ['insert into job_runs values (1)', true],
    ['update products set name = ?', true],
    ['delete from page_views', true],
    ['replace into t values (1)', true],
    ['with x as (select 1) insert into t select * from x', true],
    ['with x as (select 1) delete from t where id in (select * from x)', true],
    ['create table t (id)', true],
    ['', true],
  ])('%s → %s', (sql, write) => {
    expect(isWriteSql(sql)).toBe(write);
  });
});

describe('guardWrites', () => {
  it('lets a read run without asking the check', async () => {
    const check = vi.fn(frozen);
    const { db, executed } = dbOver(check);
    await db.select().from(jobRuns).where(eq(jobRuns.id, 1));
    expect(check).not.toHaveBeenCalled();
    expect(executed).toHaveLength(1);
  });

  it('refuses an insert, update and delete on a frozen tier and never runs them', async () => {
    const { db, executed } = dbOver(frozen);
    for (const query of [
      db.insert(jobRuns).values(jobRunRow),
      db.update(jobRuns).set({ outcome: 'failed' }).where(eq(jobRuns.id, 1)),
      db.delete(jobRuns).where(eq(jobRuns.id, 1)),
    ]) {
      // Drizzle wraps the refusal in a DrizzleQueryError; the cause is the freeze.
      await expect(query).rejects.toMatchObject({ cause: expect.any(WriteFrozenError) });
    }
    expect(executed).toEqual([]);
  });

  it('refuses a runBatch holding a write, before D1 sees any statement', async () => {
    const { db, batchCalls } = dbOver(frozen);
    await expect(
      runBatch(db, [db.select().from(jobRuns), db.insert(jobRuns).values(jobRunRow)]),
    ).rejects.toBeInstanceOf(WriteFrozenError);
    expect(batchCalls).toEqual([]);
  });

  it('lets a read-only runBatch through, passing D1 the native statements', async () => {
    const { db, binding, batchCalls } = dbOver(frozen);
    await runBatch(db, [db.select().from(jobRuns), db.select().from(jobRuns)]);
    expect(batchCalls).toHaveLength(1);
    const prepared = await Promise.all(binding.prepare.mock.results.map((r) => r.value));
    for (const stmt of batchCalls[0]!) expect(prepared).toContain(stmt);
  });

  it('waits for an async check, then runs the write when not frozen', async () => {
    const check = vi.fn(() => Promise.resolve());
    const { db, executed } = dbOver(check);
    await db.insert(jobRuns).values(jobRunRow);
    expect(check).toHaveBeenCalledTimes(1);
    expect(executed).toHaveLength(1);
  });

  it('runs a write at once when the check answers synchronously', async () => {
    const { db, batchCalls } = dbOver(() => undefined);
    await runBatch(db, [db.insert(jobRuns).values(jobRunRow)]);
    expect(batchCalls).toHaveLength(1);
  });
});

describe('errorHandler and a refused write', () => {
  it('answers 503 WRITE_FROZEN with Retry-After when the refusal is wrapped by Drizzle', async () => {
    const { db } = dbOver(frozen);
    const app = new Hono<{ Bindings: Env }>();
    app.onError(errorHandler());
    app.get('/api/account', async (c) => {
      await db.insert(jobRuns).values(jobRunRow);
      return c.json({ ok: true });
    });
    const res = await app.request('/api/account', {}, { ENV: 'staging' } as Env);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('120');
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe(ApiErrorCode.WRITE_FROZEN);
  });
});
