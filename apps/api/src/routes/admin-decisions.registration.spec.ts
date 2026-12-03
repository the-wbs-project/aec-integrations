/**
 * AECI-1950 — admin writes that had no limiter are mounted on the REAL Worker with
 * `requireAdmin()` then `rateLimit('write')`, like the contest, protest and
 * early-unassign decisions already were: the decision PATCHes for claims,
 * corrections and product requests, then the claim note, the connector-catalogue
 * cutoff, AECi-side mapping authoring and the re-crawl Done. Their reads carry NO
 * limiter, and neither does `POST /api/admin/email/sends/search`, a read that
 * uses POST to keep the address out of the URL (`docs/waf-rate-limits.md` §6.2,
 * §6.3; ADR 0026).
 *
 * Same technique as `admin-reviews.registration.spec.ts`: `requireAdmin` is swapped
 * for a stub that signs an admin in, and a refusing write limiter must answer 429
 * before the handler. The key it saw carries the admin's user id, which proves it
 * runs after the guard. A GET must never consult it.
 */

import type { MiddlewareHandler } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import worker from '../index';
import type { AuthzVariables } from '../lib/authz';
import { fakeExecutionContext } from '../test/helpers';

const ADMIN_USER = '00000000-0000-4000-8000-000000000106';
const ID = '00000000-0000-4000-8000-000000000600';

vi.mock('../lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authz')>();
  const stub =
    (): MiddlewareHandler<{ Bindings: Env; Variables: AuthzVariables }> => async (c, next) => {
      if (!c.req.header('authorization')) {
        return c.json({ error: { code: 'UNAUTHENTICATED', message: 'No session' } }, 401);
      }
      c.set('auth', {
        userId: ADMIN_USER,
        email: 'admin@example.test',
        role: 'admin',
      } as AuthzVariables['auth']);
      await next();
    };
  return { ...actual, requireAdmin: stub };
});

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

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

async function hit(
  method: string,
  path: string,
  limiter: RateLimit,
  authed = true,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://api${path}`, {
      method,
      body: method === 'GET' || method === 'DELETE' ? undefined : '{"action":"reject"}',
      headers: {
        'content-type': 'application/json',
        ...(authed ? { authorization: 'Bearer test' } : {}),
      },
    }),
    { ENV: 'staging', WRITE_RATE_LIMIT: limiter } as Env,
    fakeExecutionContext(),
  );
}

const WRITES = [
  ['PATCH', `/api/admin/claims/${ID}`],
  ['PATCH', `/api/admin/requests/${ID}`],
  ['PATCH', `/api/admin/product-requests/${ID}`],
  ['PATCH', `/api/admin/claims/${ID}/notes`],
  ['PATCH', `/api/admin/connector-catalogs/${ID}`],
  ['PATCH', `/api/admin/connector-stub-mappings/${ID}`],
  ['DELETE', '/api/admin/reindex/1'],
] as const;

const READS = [
  '/api/admin/claims',
  `/api/admin/claims/${ID}`,
  '/api/admin/requests',
  '/api/admin/product-requests',
  '/api/admin/connector-catalogs',
  '/api/admin/reindex',
];

describe('admin write route registration (AECI-1950)', () => {
  it.each(WRITES)(
    '%s %s carries the write limiter, after the admin guard',
    async (method, path) => {
      const limiter = refusingLimiter();
      const res = await hit(method, path, limiter);
      expect(res.status).toBe(429);
      expect(limiter.keys).toHaveLength(1);
      expect(limiter.keys[0]).toContain(ADMIN_USER);
    },
  );

  it.each(WRITES)('%s %s never reaches the limiter without a session', async (method, path) => {
    const limiter = refusingLimiter();
    const res = await hit(method, path, limiter, false);
    expect(res.status).toBe(401);
    expect(limiter.keys).toEqual([]);
  });

  it.each(READS)('GET %s is never rate-limited', async (path) => {
    const limiter = refusingLimiter();
    const res = await hit('GET', path, limiter);
    // No D1 binding here, so the handler itself fails. What matters is that the
    // limiter was never asked.
    expect(res.status).not.toBe(429);
    expect(limiter.keys).toEqual([]);
  });

  it('POST /api/admin/email/sends/search is a read and is never rate-limited', async () => {
    const limiter = refusingLimiter();
    const res = await hit('POST', '/api/admin/email/sends/search', limiter);
    expect(res.status).not.toBe(429);
    expect(limiter.keys).toEqual([]);
  });
});
