/**
 * GET /api/health on Postgres (ADR 0065 §2.1, AECI-2635), against the local test
 * Postgres harness.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppPgClient, drizzleOver } from '../db/pg-client';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createHealthHandler, HEALTH_DB_ERROR, HEALTH_DB_TIMEOUT_MS } from './health';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => {
  try {
    t.dispose();
  } catch {
    /* already disposed by a test */
  }
});

const POSTHOG_ENV = {
  ...TEST_ENV,
  POSTHOG_PROJECT_KEY: 'phc_test_token',
  POSTHOG_HOST: 'https://us.i.posthog.com',
};

const app = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/health',
    handler: createHealthHandler(t.factory),
  });

describe('GET /api/health', () => {
  it('returns ok when the DB answers SELECT 1', async () => {
    const res = await app().request('/api/health', {}, TEST_ENV, fakeExecutionContext());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; db: string };
    expect(body.ok).toBe(true);
    expect(body.db).toBe('ok');
  });

  it('runs SELECT 1 on Postgres', async () => {
    const seen: string[] = [];
    const remove = t.onStatement((sql) => seen.push(sql));
    await app().request('/api/health', {}, TEST_ENV, fakeExecutionContext());
    remove();
    expect(seen).toEqual(['SELECT 1']);
  });

  it('returns 500 db:error when the query throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A statement listener that throws makes that statement fail (`test/d1.ts`).
    const remove = t.onStatement(() => {
      throw new Error('connection refused');
    });
    const res = await app().request('/api/health', {}, TEST_ENV, fakeExecutionContext());
    remove();
    vi.mocked(console.error).mockRestore();
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; db: string };
    expect(body.ok).toBe(false);
    expect(body.db).toBe('error');
  });

  it('returns 500 db:error when Postgres does not answer within the bound', async () => {
    vi.useFakeTimers();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const hanging = buildAppWithHandler({
      method: 'get',
      path: '/api/health',
      handler: createHealthHandler(
        () => ({ db: { execute: () => new Promise(() => undefined) } }) as never,
      ),
    });
    const pending = hanging.request('/api/health', {}, TEST_ENV, fakeExecutionContext());
    await vi.advanceTimersByTimeAsync(HEALTH_DB_TIMEOUT_MS + 1);
    const res = await pending;
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe(HEALTH_DB_ERROR);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('/api/health failed'),
      expect.objectContaining({ name: 'HealthTimeoutError' }),
    );
    errorLog.mockRestore();
    vi.useRealTimers();
  });

  it('returns 500 db:error when the Hyperdrive binding is missing', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const unbound = buildAppWithHandler({
      method: 'get',
      path: '/api/health',
      handler: createHealthHandler(() => {
        throw new Error('Hyperdrive binding `HYPERDRIVE` is not configured');
      }),
    });
    const res = await unbound.request('/api/health', {}, TEST_ENV, fakeExecutionContext());
    expect(res.status).toBe(500);
    errorLog.mockRestore();
  });

  it('returns a fixed error string, never the raw database message (AECI-2418)', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const raw = 'relation "secret_schema_name" does not exist';
    const failing = buildAppWithHandler({
      method: 'get',
      path: '/api/health',
      handler: createHealthHandler(
        () =>
          ({
            db: {
              execute: () => Promise.reject(new Error(raw)),
            },
          }) as never,
      ),
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    const ctx = fakeExecutionContext();
    const res = await failing.request('/api/health', {}, POSTHOG_ENV, ctx);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('secret_schema_name');
    expect((JSON.parse(text) as { error: string }).error).toBe(HEALTH_DB_ERROR);
    // The detail still reaches the operator through the error logs.
    expect(ctx.waitUntil).toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('/api/health failed'),
      expect.any(Error),
    );
    errorLog.mockRestore();
    vi.mocked(globalThis.fetch).mockRestore();
  });

  it('writes no log line of its own on success (AECI-2418)', async () => {
    const ctx = fakeExecutionContext();
    const log = vi.spyOn(console, 'log');
    // With a PostHog key set, so a log forward would reach `waitUntil`.
    const res = await app().request('/api/health', {}, POSTHOG_ENV, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    // The client's query log (`db/query-log.ts`) records every statement on every
    // route. Those lines are not the handler's, so they are left out of the check.
    const own = log.mock.calls.filter(
      ([line]) => !/DB Query/.test((line as { message?: string } | undefined)?.message ?? ''),
    );
    expect(own).toEqual([]);
    log.mockRestore();
  });
});
