/**
 * AECI-2375 (`docs/AUTH_AND_RLS.md` §4.6). `requireNonForgeableWrite()` is registered once
 * on the root app in `index.ts`, so it runs ahead of every router and every route's guard.
 *
 * The route list is read from `index.ts` and `internal-indexnow.ts`, so a write added later,
 * on any router, is swept without anyone editing this file. Each one is hit on the REAL
 * Worker with the shape a cross-site form sends: the session cookie, `text/plain`, and a
 * foreign `Origin`. The guard must answer 403 before any auth guard runs, so the guard stubs
 * below count calls.
 *
 * The pass cases pin what the real site and the machine callers send: the SPA's JSON with
 * the browser's own `Origin`, the SSR arrival's JSON with no `Origin`, a same-origin
 * multipart logo upload, and the cookieless webhooks, one-click unsubscribes and Bearer
 * callers. `admin-write-origin.registration.spec.ts` covers the admin writes.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { MiddlewareHandler } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import worker from '../index';
import { SAME_ORIGIN_REQUIRED_MESSAGE } from '../lib/same-origin';
import { fakeExecutionContext } from '../test/helpers';

const guardCalls = vi.hoisted(() => ({ count: 0, last: '' }));

function stubGuard(name: string): () => MiddlewareHandler {
  return () => async (c) => {
    guardCalls.count += 1;
    guardCalls.last = name;
    // Reaching an auth guard is the pass signal. Stop here, before any handler.
    return c.json({ reached: name }, 418);
  };
}

vi.mock('../lib/authz', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/authz')>()),
  requireAuth: stubGuard('requireAuth'),
  requireAdmin: stubGuard('requireAdmin'),
  requireVendor: stubGuard('requireVendor'),
}));

vi.mock('../lib/user-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/user-auth')>()),
  requireUserAuth: stubGuard('requireUserAuth'),
}));

vi.mock('../lib/review-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/review-auth')>()),
  requireReviewAppAuth: stubGuard('requireReviewAppAuth'),
  requireIndexNowRunnerAuth: stubGuard('requireIndexNowRunnerAuth'),
}));

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

function source(file: string): string {
  return readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
}

const INDEX = source('../index.ts');
const ID = '00000000-0000-4000-8000-000000002375';
const SELF = 'https://www.aecintegrations.com';
const EVIL = 'https://evil.aecintegrations.com';
const COOKIE = { cookie: 'sb-test-auth-token=base64-e30' };

function writesIn(text: string): { owner: string; method: string; path: string }[] {
  return [...text.matchAll(/(\w+)\.(post|put|patch|delete)\(\s*'(\/api\/[^']+)'/g)].map(
    ([, owner, method, path]) => ({
      owner: owner!,
      method: method!.toUpperCase(),
      path: path!.replace(/:[A-Za-z]+/g, ID),
    }),
  );
}

const WRITES = [...writesIn(INDEX), ...writesIn(source('./internal-indexnow.ts'))];

function hit(
  method: string,
  path: string,
  headers: Record<string, string>,
  body: BodyInit = '{"note":"x"}',
  base = SELF,
): Promise<Response> {
  return worker.fetch(
    new Request(`${base}${path}`, { method, body, headers }),
    { ENV: 'staging' } as Env,
    fakeExecutionContext(),
  );
}

async function isOriginRefusal(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  const body = (await res.json()) as { error?: { message?: string } };
  return body.error?.message === SAME_ORIGIN_REQUIRED_MESSAGE;
}

describe('write origin guard registration (every router)', () => {
  beforeEach(() => {
    guardCalls.count = 0;
    guardCalls.last = '';
  });

  it('finds the writes on every router', () => {
    const owners = new Set(WRITES.map((w) => w.owner));
    for (const owner of [
      'app',
      'phase28',
      'reviewPromote',
      'authUser',
      'authReviews',
      'authAccount',
      'authActivity',
      'authAdmin',
      'authVendor',
      'authSeatInvites',
      'router',
    ]) {
      expect(owners).toContain(owner);
    }
    expect(WRITES.length).toBeGreaterThan(150);
  });

  it('registers the guard once, on the root app, ahead of every route', () => {
    const registrations = [
      ...INDEX.matchAll(/(\w+)\.use\(\s*'([^']+)',\s*requireNonForgeableWrite/g),
    ];
    expect(registrations.map(([, owner, path]) => `${owner} ${path}`)).toEqual(['app /api/*']);
    const at = registrations[0]!.index!;
    const firstRoute = INDEX.search(/\w+\.(get|post|put|patch|delete|all)\(\s*'\/api\//);
    expect(at).toBeLessThan(firstRoute);
  });

  it.each(WRITES)(
    '$method $path ($owner) refuses a cross-site text/plain post',
    async ({ method, path }) => {
      const res = await hit(method, path, {
        ...COOKIE,
        origin: EVIL,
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
    '$method $path ($owner) refuses a cookie post with no Origin unless it is JSON',
    async ({ method, path }) => {
      const res = await hit(method, path, { ...COOKIE, 'content-type': 'text/plain' });
      expect(await isOriginRefusal(res)).toBe(true);
      expect(guardCalls.count).toBe(0);
    },
  );

  describe('the real site and the machine callers pass', () => {
    it.each([
      ['PATCH', '/api/account', 'requireAuth'],
      ['DELETE', '/api/account', 'requireAuth'],
      ['POST', '/api/auth/terms/accept', 'requireAuth'],
      ['POST', '/api/activity/arrival', 'requireAuth'],
      ['POST', '/api/reviews', 'requireAuth'],
      ['POST', `/api/seat-invites/${ID}/accept`, 'requireAuth'],
      ['POST', `/api/vendor/proposals/${ID}/decline`, 'requireVendor'],
    ])('the SPA: %s %s, JSON with its own Origin', async (method, path, guard) => {
      const res = await hit(method, path, {
        ...COOKIE,
        origin: SELF,
        'content-type': 'application/json',
      });
      expect(res.status).toBe(418);
      expect(guardCalls.last).toBe(guard);
    });

    it('the SPA: a bodyless same-origin post with no content type', async () => {
      const res = await hit('DELETE', '/api/account', { ...COOKIE, origin: SELF }, '');
      expect(res.status).toBe(418);
    });

    it('the vendor logo upload: same-origin multipart', async () => {
      const res = await hit('POST', '/api/vendor/logo', {
        ...COOKIE,
        origin: SELF,
        'content-type': 'multipart/form-data; boundary=x',
      });
      expect(res.status).toBe(418);
      expect(guardCalls.last).toBe('requireVendor');
    });

    it('the profile ensure from /auth/callback: Bearer, no cookie', async () => {
      const res = await hit('POST', '/api/auth/profile/ensure', { authorization: 'Bearer t' }, '');
      expect(res.status).toBe(418);
      expect(guardCalls.last).toBe('requireUserAuth');
    });

    it.each([
      ['POST', '/api/promote', 'requireReviewAppAuth'],
      ['POST', '/api/promote/connector-catalog', 'requireReviewAppAuth'],
      ['POST', '/api/internal/indexnow/batch', 'requireIndexNowRunnerAuth'],
    ])('the machine caller: %s %s with a Bearer token', async (method, path, guard) => {
      const res = await hit(method, path, {
        authorization: 'Bearer t',
        'content-type': 'text/plain',
      });
      expect(res.status).toBe(418);
      expect(guardCalls.last).toBe(guard);
    });

    // These reach their handler, which fails on the bare test env. Any answer but the
    // origin refusal proves the guard let the request through.
    it.each([
      ['Stripe webhook', '/api/webhooks/stripe', { 'content-type': 'application/json' }],
      ['Linear webhook', '/api/webhooks/linear', { 'content-type': 'application/json' }],
      ['Resend webhook', '/api/webhooks/resend', { 'content-type': 'application/json' }],
      [
        'RFC 8058 one-click unsubscribe',
        '/api/unsubscribe?token=t',
        { 'content-type': 'application/x-www-form-urlencoded' },
      ],
      [
        'RFC 8058 one-click nudge mute',
        '/api/notifications/nudges/mute?token=t',
        { 'content-type': 'application/x-www-form-urlencoded' },
      ],
    ])('the cookieless %s', async (_label, path, headers) => {
      const res = await hit('POST', path, headers, 'List-Unsubscribe=One-Click');
      expect(await isOriginRefusal(res)).toBe(false);
    });

    it.each([
      '/api/page-views',
      '/api/page-views/turnstile',
      '/api/page-views/browser-evidence',
      '/api/feedback',
      '/api/subscribe',
      '/api/requests/claim',
      '/api/requests/correction',
      '/api/requests/listing',
      '/api/requests/confirm',
    ])('a signed-in visitor on the SPA: POST %s, JSON with its own Origin', async (path) => {
      const res = await hit('POST', path, {
        ...COOKIE,
        origin: SELF,
        'content-type': 'application/json',
      });
      expect(await isOriginRefusal(res)).toBe(false);
    });

    it("the SSR Worker's arrival page view: cookie, JSON, no Origin, service-binding URL", async () => {
      const res = await hit(
        'POST',
        '/api/page-views',
        { ...COOKIE, 'content-type': 'application/json' },
        '{}',
        'https://api',
      );
      expect(await isOriginRefusal(res)).toBe(false);
    });
  });

  it.each(['/api/requests/claim', '/api/requests/listing', '/api/page-views', '/api/feedback'])(
    'refuses a signed-in cross-site JSON post to %s',
    async (path) => {
      const res = await hit('POST', path, {
        ...COOKIE,
        origin: EVIL,
        'content-type': 'application/json',
      });
      expect(await isOriginRefusal(res)).toBe(true);
    },
  );

  it('leaves reads alone', async () => {
    const res = await worker.fetch(
      new Request(`${SELF}/api/vendor/me`, { headers: { ...COOKIE, origin: EVIL } }),
      { ENV: 'staging' } as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(418);
  });
});
