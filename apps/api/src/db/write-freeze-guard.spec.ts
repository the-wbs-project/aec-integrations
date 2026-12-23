/**
 * AECI-2618, AECI-2621: the write freeze in the database client. A write statement, alone
 * or in a `runBatch`, asks the freeze check first and never reaches Postgres on a frozen
 * tier. Reads never ask. Drives real Drizzle over an `AppPgClient` whose `pg.Client` is a
 * stub that records each statement.
 */

import { ApiErrorCode } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import { errorHandler } from '../errors';
import { WriteFrozenError } from '../lib/write-freeze';
import { runBatch } from './batch';
import { AppPgClient, drizzleOver } from './client';
import { jobRuns } from './schema';
import { isWriteSql, type WriteCheck } from './write-freeze-guard';

/** A stub `pg.Client`: connects at once and answers every statement with no rows. */
function stubPgClient() {
  const executed: string[] = [];
  const client = {
    connect: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    on: vi.fn(),
    query: vi.fn(async (config: { text: string }) => {
      executed.push(config.text);
      return { rows: [], rowCount: 0, command: '', fields: [], oid: 0 };
    }),
  };
  return { client: client as unknown as pg.Client, executed };
}

const frozen: WriteCheck = () => {
  throw new WriteFrozenError({ retryAfterSeconds: 120 });
};

function dbOver(check: WriteCheck) {
  const stub = stubPgClient();
  const db = drizzleOver(new AppPgClient(() => stub.client, check));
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
    ['explain select 1', false],
    ['show statement_timeout', false],
    ['begin isolation level serializable', false],
    ['commit', false],
    ['rollback', false],
    ['with x as (select 1) select * from x', false],
    ['insert into job_runs values (1)', true],
    ['update products set name = $1', true],
    ['delete from page_views', true],
    ['with x as (select 1) insert into t select * from x', true],
    ['with x as (select 1) delete from t where id in (select * from x)', true],
    ['with x as (delete from t returning id) select * from x', true],
    ['create table t (id int)', true],
    ['', true],
  ])('%s → %s', (sql, write) => {
    expect(isWriteSql(sql)).toBe(write);
  });
});

describe('the client write freeze', () => {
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

  it('refuses a runBatch holding a write and rolls the transaction back', async () => {
    const { db, executed } = dbOver(frozen);
    await expect(
      runBatch(db, [db.select().from(jobRuns), db.insert(jobRuns).values(jobRunRow)]),
    ).rejects.toMatchObject({ cause: expect.any(WriteFrozenError) });
    expect(executed.some((s) => /^insert/i.test(s))).toBe(false);
    expect(executed.at(-1)).toMatch(/^rollback/i);
  });

  it('lets a read-only runBatch through during a freeze', async () => {
    const { db, executed } = dbOver(frozen);
    await runBatch(db, [db.select().from(jobRuns), db.select().from(jobRuns)]);
    expect(executed[0]).toMatch(/^begin/i);
    expect(executed.at(-1)).toMatch(/^commit/i);
  });

  it('waits for an async check, then runs the write when not frozen', async () => {
    const check = vi.fn(() => Promise.resolve());
    const { db, executed } = dbOver(check);
    await db.insert(jobRuns).values(jobRunRow);
    expect(check).toHaveBeenCalledTimes(1);
    expect(executed).toHaveLength(1);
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
