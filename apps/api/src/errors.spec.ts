/**
 * `errorHandler()` — the canonical `docs/API_CONTRACTS.md` §3.3 envelope plus the
 * `logClientErrors` observability opt-in used by the review-app promote endpoint
 * (`docs/REVIEW_APP_PROMOTE_API.md` §6). The Datadog transport is mocked so we can
 * assert exactly which errors are logged, at which level, with which detail.
 */

import { ApiErrorCode } from '@aeci/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logToPosthog } from './posthog';
import type { Env } from './env';
import { ApiError, errorHandler } from './errors';
import { fakeExecutionContext } from './test/helpers';

vi.mock('./posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));

const ENV: Env = { ENV: 'staging' };

/** Build an app whose single route throws `err`, wired to `errorHandler(opts)`. */
function appThatThrows(err: unknown, opts?: Parameters<typeof errorHandler>[0]) {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(errorHandler(opts));
  app.get('/boom', () => {
    throw err;
  });
  return app;
}

function request(app: Hono<{ Bindings: Env }>) {
  return app.request('/boom', {}, ENV, fakeExecutionContext());
}

/** The single `logToPosthog` event payload (4th arg) of the most recent call. */
function lastLogEvent(): Record<string, unknown> {
  const calls = vi.mocked(logToPosthog).mock.calls;
  return calls[calls.length - 1]![3] as Record<string, unknown>;
}

beforeEach(() => {
  vi.mocked(logToPosthog).mockClear();
});

describe('errorHandler — default (client errors are silent)', () => {
  it('renders an ApiError envelope without logging a 4xx to Datadog', async () => {
    const res = await request(
      appThatThrows(new ApiError(400, ApiErrorCode.VALIDATION_FAILED, 'bad input', { field: 'x' })),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string }; trace_id: string };
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.trace_id).toBeTruthy();
    expect(logToPosthog).not.toHaveBeenCalled();
  });

  it('still logs an unknown error as a 500 (existing behavior)', async () => {
    const res = await request(appThatThrows(new Error('kaboom')));

    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INTERNAL_ERROR');
    expect(logToPosthog).toHaveBeenCalledTimes(1);
    expect(lastLogEvent()).toMatchObject({ level: 'error', message: 'Unhandled error: kaboom' });
  });

  it("surfaces a D1-style error's `cause` chain in the 500 log (the real SQLite reason)", async () => {
    // A D1 batch rejection wraps the underlying SQLite failure as `err.cause`; the
    // bare `.message` drops it, so the log must flatten the chain to be diagnosable.
    const d1Err = new Error('D1_ERROR: batch failed', {
      cause: new Error('SQLITE_CONSTRAINT: UNIQUE constraint failed: products.slug'),
    });
    const res = await request(appThatThrows(d1Err));

    expect(res.status).toBe(500);
    const event = lastLogEvent();
    expect(event).toMatchObject({
      level: 'error',
      message: 'Unhandled error: D1_ERROR: batch failed',
    });
    expect(String(event.cause)).toContain(
      'SQLITE_CONSTRAINT: UNIQUE constraint failed: products.slug',
    );
  });

  it('answers a transient platform error with 503 DEPENDENCY_FAILURE (AECI-2472)', async () => {
    // A Postgres server out of connections (SQLSTATE 53300), as `pg` reports it.
    const overloaded = Object.assign(new Error('sorry, too many clients already'), {
      code: '53300',
    });
    const res = await request(appThatThrows(overloaded));

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('DEPENDENCY_FAILURE');
    expect(body.error.message).not.toContain('too many clients');
    expect(lastLogEvent()).toMatchObject({
      level: 'error',
      message: 'Transient platform error: sorry, too many clients already',
    });
  });

  it('finds a transient platform error in the cause chain', async () => {
    const res = await request(
      appThatThrows(new Error('D1_ERROR', { cause: new Error('Network connection lost.') })),
    );

    expect(res.status).toBe(503);
  });

  it('omits `cause` when the error has none', async () => {
    await request(appThatThrows(new Error('plain')));
    expect(lastLogEvent()).not.toHaveProperty('cause');
  });
});

describe('errorHandler — logClientErrors (review-app-promote observability)', () => {
  const opts = { logClientErrors: true, source: 'review-app-promote' } as const;

  it('logs a 4xx ApiError at warn with code/field/details + the response trace_id', async () => {
    const res = await request(
      appThatThrows(
        new ApiError(400, ApiErrorCode.VALIDATION_FAILED, 'duplicate ref', {
          field: 'vendors.0.ref',
          details: { hint: 'refs must be unique' },
        }),
        opts,
      ),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { trace_id: string };
    expect(logToPosthog).toHaveBeenCalledTimes(1);
    expect(lastLogEvent()).toMatchObject({
      level: 'warn',
      source: 'review-app-promote',
      code: 'VALIDATION_FAILED',
      // `http_status`, not `status` — the transport clobbers a `status` key with
      // the log level, so the numeric HTTP status is carried under `http_status`.
      http_status: 400,
      field: 'vendors.0.ref',
      details: { hint: 'refs must be unique' },
      method: 'GET',
      // The logged trace_id is the SAME one the caller receives in the envelope.
      trace_id: body.trace_id,
    });
  });

  it('logs a thrown ZodError as a 400 VALIDATION_FAILED carrying the issues', async () => {
    let zodErr: unknown;
    try {
      z.object({ name: z.string() }).parse({});
    } catch (e) {
      zodErr = e;
    }

    const res = await request(appThatThrows(zodErr, opts));

    expect(res.status).toBe(400);
    expect(logToPosthog).toHaveBeenCalledTimes(1);
    const event = lastLogEvent();
    expect(event).toMatchObject({ level: 'warn', code: 'VALIDATION_FAILED', http_status: 400 });
    expect((event.details as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
  });

  it('logs a 409 SLUG_CONFLICT at warn (client-resolvable, not a server fault)', async () => {
    const res = await request(
      appThatThrows(new ApiError(409, ApiErrorCode.SLUG_CONFLICT, 'retry'), opts),
    );

    expect(res.status).toBe(409);
    expect(lastLogEvent()).toMatchObject({
      level: 'warn',
      code: 'SLUG_CONFLICT',
      http_status: 409,
    });
  });

  it('logs an ApiError-carried 5xx at error level', async () => {
    const res = await request(
      appThatThrows(new ApiError(503, ApiErrorCode.INTERNAL_ERROR, 'down'), opts),
    );

    expect(res.status).toBe(503);
    expect(lastLogEvent()).toMatchObject({ level: 'error', http_status: 503 });
  });

  it('stamps `source` onto the unknown-500 log too', async () => {
    const res = await request(appThatThrows(new Error('kaboom'), opts));

    expect(res.status).toBe(500);
    expect(logToPosthog).toHaveBeenCalledTimes(1);
    expect(lastLogEvent()).toMatchObject({
      level: 'error',
      source: 'review-app-promote',
      message: 'Unhandled error: kaboom',
    });
  });
});

describe('Retry-After (AECI-773)', () => {
  it('renders `retryAfterSeconds` as the header, leaving the §3.3 envelope untouched', async () => {
    // `docs/API_CONTRACTS.md` §4.1 has promised this on 429 since Phase 2.8 and
    // nothing ever sent it — `ApiError` had no header channel until AECI-773.
    const res = await request(
      appThatThrows(
        new ApiError(429, ApiErrorCode.RATE_LIMITED, 'slow down', { retryAfterSeconds: 60 }),
      ),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');

    const body = (await res.json()) as { error: Record<string, unknown>; trace_id: string };
    expect(body.error).toEqual({ code: 'RATE_LIMITED', message: 'slow down' });
    expect(typeof body.trace_id).toBe('string');
  });

  it('emits NO Retry-After when the field is absent', async () => {
    // The regression guard against a default sneaking in.
    const res = await request(
      appThatThrows(new ApiError(409, ApiErrorCode.SLUG_CONFLICT, 'taken')),
    );

    expect(res.status).toBe(409);
    expect(res.headers.get('Retry-After')).toBeNull();
  });

  it('rounds up and never emits a useless `Retry-After: 0`', async () => {
    const res = await request(
      appThatThrows(
        new ApiError(429, ApiErrorCode.RATE_LIMITED, 'slow down', { retryAfterSeconds: 0 }),
      ),
    );

    expect(res.headers.get('Retry-After')).toBe('1');
  });
});
