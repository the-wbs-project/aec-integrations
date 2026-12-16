/**
 * AECI-2216 — the `/api/account/stack` routes on the REAL Worker
 * (`docs/MY_STACK_SPEC.md` §4, `waf-rate-limits.md` §6).
 *
 * Same technique as `vendor-threads.registration.spec.ts`: `requireAuth` is swapped for
 * a stub that seats a reader, and a refusing write limiter must answer 429 before the
 * handler. The key it saw carries the reader's user id, which proves it runs after the
 * guard. The four reads must never consult it.
 *
 * With `MY_STACK_ENABLED` anything but `"true"`, every route answers `404 NOT_FOUND`
 * before the guard and the limiter (AECI-2474), signed in or not, and the answer is
 * `private, no-store`. A signed-out caller gets the same answer as for a route that
 * does not exist.
 */

import type { MiddlewareHandler } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import worker from '../index';
import type { AuthzVariables } from '../lib/authz';
import { fakeExecutionContext } from '../test/helpers';

const READER = '00000000-0000-4000-8000-000000000101';
const ITEM = '00000000-0000-4000-8000-000000000030';
const GROUP = '00000000-0000-4000-8000-000000000031';

vi.mock('../lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authz')>();
  const stub =
    (): MiddlewareHandler<{ Bindings: Env; Variables: AuthzVariables }> => async (c, next) => {
      if (!c.req.header('authorization')) {
        return c.json({ error: { code: 'UNAUTHENTICATED', message: 'No session' } }, 401);
      }
      c.set('auth', {
        userId: READER,
        email: 'reader@example.test',
        role: 'reviewer',
        vendorId: null,
        entitlementTier: 'unclaimed',
        entitlement: null,
      });
      await next();
    };
  return { ...actual, requireAuth: stub };
});

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

const READS: ReadonlyArray<{ method: string; path: string }> = [
  { method: 'GET', path: '/api/account/stack' },
  { method: 'GET', path: '/api/account/stack/export' },
  // AECI-2217: the match set and the "Works with my stack" filter.
  { method: 'GET', path: `/api/account/stack/matches?product_ids=${ITEM}` },
  { method: 'GET', path: '/api/account/stack/products' },
  // AECI-2219: the sidebar's counts while the filter is on.
  { method: 'GET', path: '/api/account/stack/products/facets' },
];

const WRITES: ReadonlyArray<{ method: string; path: string }> = [
  { method: 'DELETE', path: '/api/account/stack' },
  { method: 'POST', path: '/api/account/stack/items' },
  { method: 'PATCH', path: `/api/account/stack/items/${ITEM}` },
  { method: 'DELETE', path: `/api/account/stack/items/${ITEM}` },
  { method: 'POST', path: '/api/account/stack/groups' },
  { method: 'PUT', path: '/api/account/stack/groups/order' },
  { method: 'PATCH', path: `/api/account/stack/groups/${GROUP}` },
  { method: 'DELETE', path: `/api/account/stack/groups/${GROUP}` },
  { method: 'POST', path: '/api/account/stack/notice-seen' },
  { method: 'PATCH', path: '/api/account/stack/settings' },
];

const ROUTES = [
  ...READS.map((r) => ({ ...r, write: false })),
  ...WRITES.map((w) => ({ ...w, write: true })),
];

function refusingLimiter(): RateLimit & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    limit: async ({ key }: { key: string }) => {
      keys.push(key);
      return { success: false };
    },
  };
}

type Switch = { MY_STACK_ENABLED?: string };
const ON: Switch = { MY_STACK_ENABLED: 'true' };

async function hit(
  method: string,
  path: string,
  limiter: RateLimit,
  authed = true,
  stack: Switch = ON,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://api${path}`, {
      method,
      body: method === 'GET' ? undefined : '{}',
      headers: {
        'content-type': 'application/json',
        ...(authed ? { authorization: 'Bearer test' } : {}),
      },
    }),
    { ENV: 'staging', WRITE_RATE_LIMIT: limiter, ...stack } as Env,
    fakeExecutionContext(),
  );
}

describe('My stack route registration', () => {
  it.each(WRITES)(
    '$method $path carries the write limiter, after the session guard',
    async ({ method, path }) => {
      const limiter = refusingLimiter();
      const res = await hit(method, path, limiter);
      expect(res.status).toBe(429);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(limiter.keys).toHaveLength(1);
      expect(limiter.keys[0]).toContain(READER);
    },
  );

  it.each(ROUTES)('$method $path needs a session', async ({ method, path }) => {
    const limiter = refusingLimiter();
    const res = await hit(method, path, limiter, false);
    expect(res.status).toBe(401);
    expect(limiter.keys).toEqual([]);
  });

  it.each(READS)('$method $path is never rate-limited', async ({ method, path }) => {
    const limiter = refusingLimiter();
    const res = await hit(method, path, limiter);
    // No D1 binding here, so the handler itself fails. What matters is that the
    // limiter was never asked, and that even the failure is private.
    expect(res.status).not.toBe(429);
    expect(res.status).not.toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(limiter.keys).toEqual([]);
  });
});

const OFF: ReadonlyArray<{ label: string; stack: Switch }> = [
  { label: '"false"', stack: { MY_STACK_ENABLED: 'false' } },
  { label: 'absent', stack: {} },
  { label: '"TRUE"', stack: { MY_STACK_ENABLED: 'TRUE' } },
];

const OFF_CASES = ROUTES.flatMap((route) => OFF.map((off) => ({ ...route, ...off })));

describe('MY_STACK_ENABLED release switch (AECI-2216)', () => {
  it.each(OFF_CASES)(
    '$method $path answers 404 when the switch is $label, before the limiter',
    async ({ method, path, stack }) => {
      const limiter = refusingLimiter();
      const res = await hit(method, path, limiter, true, stack);
      expect(res.status).toBe(404);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('NOT_FOUND');
      expect(limiter.keys).toEqual([]);
    },
  );
});

// AECI-2474: the switch runs before the session guard, so with it off a signed-out
// probe cannot tell a stack route from a route that does not exist.
describe('MY_STACK_ENABLED off, signed out (AECI-2474)', () => {
  it.each(OFF_CASES)(
    '$method $path answers the unknown-route 404 when the switch is $label',
    async ({ method, path, stack }) => {
      const limiter = refusingLimiter();
      const res = await hit(method, path, limiter, false, stack);
      const unknown = await hit(method, '/api/account/nope', limiter, false, stack);
      expect(res.status).toBe(404);
      expect(res.status).toBe(unknown.status);
      expect(res.headers.get('Cache-Control')).toBe(unknown.headers.get('Cache-Control'));
      const body = (await res.json()) as { error: { code: string; message: string } };
      const unknownBody = (await unknown.json()) as typeof body;
      expect(body.error).toEqual(unknownBody.error);
      expect(limiter.keys).toEqual([]);
    },
  );
});
