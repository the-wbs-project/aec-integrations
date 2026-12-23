/**
 * GET /api/health on the Drizzle/D1 path (ADR 0016 / AECI-253), against the
 * in-memory D1 harness.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppPgClient, drizzleOver } from '../db/pg-client';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createHealthHandler, HEALTH_DB_ERROR } from './health';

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

  it('returns 500 db:error when the query throws', async () => {
    // A client whose connection is closed: the SELECT 1 throws. The worker's shared
    // connection stays open for the next test, so a closed client stands in for it.
    const closed = new AppPgClient(() => {
      throw new Error('connection closed');
    });
    await closed.end();
    const res = await buildAppWithHandler({
      method: 'get',
      path: '/api/health',
      handler: createHealthHandler(() => ({ db: drizzleOver(closed) })),
    }).request('/api/health', {}, TEST_ENV, fakeExecutionContext());
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; db: string };
    expect(body.ok).toBe(false);
    expect(body.db).toBe('error');
  });

  it('returns a fixed error string, never the raw D1 message (AECI-2418)', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const raw = 'D1_ERROR: no such table: secret_schema_name';
    const failing = buildAppWithHandler({
      method: 'get',
      path: '/api/health',
      handler: createHealthHandler(
        () =>
          ({
            db: {
              run: () => Promise.reject(new Error(raw)),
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

  it('writes no log line on success (AECI-2418)', async () => {
    const ctx = fakeExecutionContext();
    const log = vi.spyOn(console, 'log');
    // With a PostHog key set, so a log forward would reach `waitUntil`.
    const res = await app().request('/api/health', {}, POSTHOG_ENV, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
