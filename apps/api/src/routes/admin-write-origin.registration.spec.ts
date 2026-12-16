/**
 * AECI-2361 (`docs/AUTH_AND_RLS.md` §4.6). Every admin write sits behind
 * `requireNonForgeableWrite()`, registered once on the root app in `index.ts` (AECI-2375).
 * `write-origin.registration.spec.ts` sweeps the writes on every other router.
 *
 * The route list is read from `index.ts` itself, so a write added later is swept
 * without anyone editing this file. Each one is hit on the REAL Worker with the shape a
 * cross-site form sends: the session cookie, `text/plain`, and a foreign `Origin`. The
 * guard must answer 403 before `requireAdmin()` runs, so the stub below counts calls.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { MiddlewareHandler } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import worker from '../index';
import type { AuthzVariables } from '../lib/authz';
import { SAME_ORIGIN_REQUIRED_MESSAGE } from '../lib/same-origin';
import { fakeExecutionContext } from '../test/helpers';

const guardCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('../lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authz')>();
  const stub = (): MiddlewareHandler<{ Bindings: Env; Variables: AuthzVariables }> => async (c) => {
    guardCalls.count += 1;
    // Reaching the admin guard is the pass signal. Stop here, before any handler.
    return c.json({ reached: 'requireAdmin' }, 418);
  };
  return { ...actual, requireAdmin: stub };
});

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

const SOURCE = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8');
const ID = '00000000-0000-4000-8000-000000000611';
const SELF = 'https://www.aecintegrations.com';

const WRITES = [
  ...SOURCE.matchAll(/authAdmin\.(post|put|patch|delete)\(\s*'(\/api\/admin\/[^']+)'/g),
].map(([, method, path]) => ({
  method: method!.toUpperCase(),
  path: path!.replace(/:[A-Za-z]+/g, ID),
}));

function hit(method: string, path: string, headers: Record<string, string>): Promise<Response> {
  return worker.fetch(
    new Request(`${SELF}${path}`, { method, body: '{"note":"x"}', headers }),
    { ENV: 'staging' } as Env,
    fakeExecutionContext(),
  );
}

const COOKIE = { cookie: 'sb-test-auth-token=base64-e30' };

describe('admin write origin guard registration', () => {
  beforeEach(() => {
    guardCalls.count = 0;
  });

  it('finds the admin writes in index.ts', () => {
    expect(WRITES.length).toBeGreaterThan(50);
  });

  it('registers no /api/admin write outside the admin router', () => {
    const owners = new Set(
      [...SOURCE.matchAll(/(\w+)\.(?:post|put|patch|delete|all|on)\(\s*['`]\/api\/admin/g)].map(
        (m) => m[1],
      ),
    );
    expect([...owners]).toEqual(['authAdmin']);
  });

  it.each(WRITES)(
    '$method $path refuses a cross-site text/plain post',
    async ({ method, path }) => {
      const res = await hit(method, path, {
        ...COOKIE,
        origin: 'https://evil.aecintegrations.com',
        'content-type': 'text/plain',
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: { code: 'FORBIDDEN', message: SAME_ORIGIN_REQUIRED_MESSAGE },
      });
      expect(guardCalls.count).toBe(0);
    },
  );

  it.each(WRITES)(
    '$method $path refuses a cookie post with no Origin unless it is JSON',
    async ({ method, path }) => {
      const res = await hit(method, path, { ...COOKIE, 'content-type': 'text/plain' });
      expect(res.status).toBe(403);
      expect(guardCalls.count).toBe(0);
    },
  );

  it.each([
    ['same-origin text/plain', { ...COOKIE, origin: SELF, 'content-type': 'text/plain' }],
    [
      'same-origin multipart',
      { ...COOKIE, origin: SELF, 'content-type': 'multipart/form-data; boundary=x' },
    ],
    ['JSON with no Origin', { ...COOKIE, 'content-type': 'application/json' }],
    ['JSON with a charset', { ...COOKIE, 'content-type': 'application/json; charset=utf-8' }],
    ['a Bearer token', { authorization: 'Bearer t', 'content-type': 'text/plain' }],
    ['no cookie at all', { 'content-type': 'text/plain' }],
  ])('lets %s through to the admin guard', async (_label, headers) => {
    const res = await hit('POST', `/api/admin/users/${ID}/erase`, headers);
    expect(res.status).toBe(418);
    expect(guardCalls.count).toBe(1);
  });

  it('refuses JSON from a foreign Origin', async () => {
    const res = await hit('POST', `/api/admin/users/${ID}/erase`, {
      ...COOKIE,
      origin: 'https://evil.aecintegrations.com',
      'content-type': 'application/json',
    });
    expect(res.status).toBe(403);
    expect(guardCalls.count).toBe(0);
  });

  it('refuses a JSON look-alike content type', async () => {
    const res = await hit('POST', `/api/admin/users/${ID}/erase`, {
      ...COOKIE,
      'content-type': 'application/jsonx',
    });
    expect(res.status).toBe(403);
  });

  it('leaves admin reads alone', async () => {
    const res = await worker.fetch(
      new Request(`${SELF}/api/admin/summary`, {
        headers: { ...COOKIE, origin: 'https://evil.aecintegrations.com' },
      }),
      { ENV: 'staging' } as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(418);
  });
});
