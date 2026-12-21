/**
 * `getDb` D1 Sessions API wiring (AECI-250).
 *
 * The in-memory harness (`test/d1.ts`) has no real D1 session, so these unit-test
 * the behavioural contract against stub bindings: the anchor selection
 * (read-default `'first-unconstrained'`, write `'first-primary'`, bookmark
 * precedence), the `getBookmark()` proxy, and the `withSession`-less fallback.
 * The runtime-shape cast `drizzle(session as unknown as D1Database)` is a contract
 * against real D1 (validated in prod, not over better-sqlite3); here we assert the
 * Drizzle client still constructs into a usable shape over a session-like client.
 */

import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import { resetWriteFreezeCacheForTests, WriteFrozenError } from '../lib/write-freeze';
import { getDb } from './client';
import { runBatch } from './batch';
import { jobRuns } from './schema';

function stubSession(bookmark: string | null) {
  return {
    prepare: vi.fn(),
    batch: vi.fn(),
    getBookmark: vi.fn(() => bookmark),
  };
}

function envWithSession(session: ReturnType<typeof stubSession>) {
  const withSession = vi.fn((_anchor?: string) => session);
  const env = {
    ENV: 'staging',
    DB: { withSession },
  } as unknown as Env;
  return { env, withSession };
}

describe('getDb (AECI-250 Sessions API)', () => {
  it('throws loudly when the DB binding is missing', () => {
    expect(() => getDb({ ENV: 'staging' } as unknown as Env)).toThrow(/DB/);
  });

  it('defaults reads to the first-unconstrained anchor and proxies getBookmark()', () => {
    const { env, withSession } = envWithSession(stubSession('bk-out'));
    const ctx = getDb(env);
    expect(withSession).toHaveBeenCalledWith('first-unconstrained');
    expect(ctx.getBookmark()).toBe('bk-out');
    // The cast holds: Drizzle still builds a usable relational-query client.
    expect(typeof ctx.db.query).toBe('object');
  });

  it('anchors first-primary for write paths', () => {
    const { env, withSession } = envWithSession(stubSession(null));
    getDb(env, { constraint: 'first-primary' });
    expect(withSession).toHaveBeenCalledWith('first-primary');
  });

  it('resumes the inbound bookmark, which takes precedence over the constraint', () => {
    const { env, withSession } = envWithSession(stubSession(null));
    getDb(env, { bookmark: 'bk-99', constraint: 'first-primary' });
    expect(withSession).toHaveBeenCalledWith('bk-99');
  });

  it('falls back to the plain binding (getBookmark null) when withSession is absent', () => {
    const env = {
      ENV: 'staging',
      DB: { prepare: vi.fn(), batch: vi.fn() },
    } as unknown as Env;
    const ctx = getDb(env, { constraint: 'first-primary', bookmark: 'bk-1' });
    expect(ctx.getBookmark()).toBeNull();
    expect(typeof ctx.db.query).toBe('object');
  });
});

describe('getDb write freeze (AECI-2618)', () => {
  function frozenEnv(withSession: boolean) {
    resetWriteFreezeCacheForTests();
    const run = vi.fn();
    const batch = vi.fn();
    const client = {
      prepare: vi.fn(() => {
        const stmt = { bind: () => stmt, run, all: run, raw: run, first: run };
        return stmt;
      }),
      batch,
      getBookmark: () => null,
    };
    const kv = { get: vi.fn(async () => '{"reason":"drill"}') } as unknown as KVNamespace;
    const DB = withSession ? { withSession: () => client } : client;
    return { env: { ENV: 'staging', DB, TAXONOMY_KV: kv } as unknown as Env, run, batch };
  }

  it.each([
    ['a Sessions API session', true],
    ['the plain binding', false],
  ])('refuses writes through %s and never reaches D1', async (_label, withSession) => {
    const { env, run, batch } = frozenEnv(withSession);
    const { db } = getDb(env, { constraint: 'first-primary' });
    const row = { id: 'jr', job: 'stats' } as unknown as typeof jobRuns.$inferInsert;
    await expect(db.insert(jobRuns).values(row)).rejects.toMatchObject({
      cause: expect.any(WriteFrozenError),
    });
    await expect(runBatch(db, [db.insert(jobRuns).values(row)])).rejects.toBeInstanceOf(
      WriteFrozenError,
    );
    expect(run).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });
});
