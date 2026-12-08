/**
 * Unit coverage for the Phase 5.4 `/auth/callback` handler (AECI-195):
 * return-path validation (no open redirect), the error → `/auth/login`
 * contract, code→session exchange, profile-ensure (idempotent on the API side;
 * retried, then FATAL here since AECI-770), and that session `Set-Cookie`
 * headers written during the exchange survive onto the redirect response.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebEnv } from '../../env';
import { ServerApiError, type ServerApiClient } from '../../server-api-client';
import { submitCount } from '../../server-posthog';
import {
  createAuthCallbackHandler,
  failedSignInCode,
  isTransientEnsureError,
  normalizeAuthMethod,
  PROFILE_ENSURE_ATTEMPTS,
  postSignInPath,
  sanitizeReturnPath,
  signInEvidenceHeaders,
  signInReturnPath,
  termsAcceptRedirect,
  termsAcceptSignInReturnPath,
  unwrapTermsAcceptPath,
  type AuthCallbackDeps,
} from './auth-callback';

// The callback emits the `aeci.auth.signin` count (AECI-206) via the shared
// transport; mock it so we can assert the per-branch metric/tags directly.
vi.mock('../../server-posthog', () => ({ submitCount: vi.fn() }));

const submitCountMock = vi.mocked(submitCount);

/** Fire-and-forget metrics ride `ctx.waitUntil`; the handler reads
 *  `c.executionCtx`, so the test app must provide one (matches admin-purge.spec). */
function fakeExecutionContext(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
    props: {},
    exports: {},
  } as unknown as ExecutionContext;
}

/** The `aeci.auth.signin` calls recorded this test, as `{ value, tags }`. */
function signinMetrics(): Array<{ value: number; tags: string[] }> {
  return submitCountMock.mock.calls
    .filter((call) => call[3] === 'aeci.auth.signin')
    .map((call) => ({ value: call[4] as number, tags: call[5] as string[] }));
}

beforeEach(() => {
  submitCountMock.mockClear();
});

describe('normalizeAuthMethod', () => {
  it.each([
    ['google', 'google'],
    ['microsoft', 'microsoft'],
    ['linkedin', 'linkedin'],
    ['magic_link', 'magic_link'],
    [null, 'unknown'],
    [undefined, 'unknown'],
    ['', 'unknown'],
    ['facebook', 'unknown'],
    ['azure', 'unknown'],
    ['linkedin_oidc', 'unknown'],
    ['Microsoft', 'unknown'],
  ])('maps %s → %s', (raw, expected) => {
    expect(normalizeAuthMethod(raw)).toBe(expected);
  });
});

// AECI-2251 (ruling D4): a provider sign-in that fails gets its own notice.
describe('failedSignInCode', () => {
  it.each([
    ['google', 'provider_failed'],
    ['microsoft', 'provider_failed'],
    ['linkedin', 'provider_failed'],
    ['magic_link', 'link_invalid'],
    ['unknown', 'link_invalid'],
  ] as const)('maps %s → %s', (method, expected) => {
    expect(failedSignInCode(method)).toBe(expected);
  });
});

describe('sanitizeReturnPath', () => {
  it('keeps plain same-origin paths', () => {
    expect(sanitizeReturnPath('/products/foo?tab=reviews')).toBe('/products/foo?tab=reviews');
  });

  it.each([
    [null, 'missing'],
    ['', 'empty'],
    ['https://evil.com/', 'absolute URL'],
    ['//evil.com/', 'scheme-relative'],
    ['/\\evil.com/', 'backslash-disguised scheme-relative'],
    ['evil.com/x', 'no leading slash'],
    ['/\t/evil.example', 'a tab browsers strip from Location (AECI-1637 review)'],
    ['/\n/evil.example', 'a newline'],
    ['/a\\b', 'a backslash anywhere'],
    ['/x\u007f', 'DEL'],
  ])('collapses %s (%s) to /', (raw, _label) => {
    expect(sanitizeReturnPath(raw)).toBe('/');
  });
});

describe('signInReturnPath (AECI-1208)', () => {
  const u = (s: string) => new URL(s, 'https://www.aecintegrations.com');

  it('keeps the pathname alone when there is no arrival param', () => {
    expect(signInReturnPath(u('/vendor/acme'))).toBe('/vendor/acme');
  });

  it('carries the allowlisted arrival params and drops every other param', () => {
    expect(
      signInReturnPath(
        u('/vendor/acme?tab=x&utm_source=email&token=secret&utm_campaign=seat_invite&n=42'),
      ),
    ).toBe('/vendor/acme?utm_source=email&utm_campaign=seat_invite&n=42');
  });

  it('drops an invalid n or an oversized value rather than carrying it', () => {
    expect(signInReturnPath(u(`/admin?n=evil&utm_source=${'a'.repeat(101)}`))).toBe('/admin');
  });

  it('stays same-origin: a path that would read as scheme-relative collapses to /', () => {
    expect(
      signInReturnPath(u('https://www.aecintegrations.com//evil.com/x?utm_source=email')),
    ).toBe('/');
  });
});

type ExchangeResult = {
  data: { session: { access_token: string } | null };
  error: { message: string } | null;
};

function makeHarness(options: {
  exchange?: (code: string) => ExchangeResult;
  configured?: boolean;
  ensure?: ServerApiClient['request'];
}) {
  const exchangeCalls: string[] = [];
  const signOutCalls: unknown[] = [];
  const sleeps: number[] = [];
  const ensure =
    options.ensure ?? vi.fn().mockResolvedValue({ created: false } as never as Promise<never>);

  const deps: AuthCallbackDeps = {
    createClient: (c) => {
      if (options.configured === false) return null;
      // Mimic the @supabase/ssr cookie adapter: a successful exchange writes
      // session cookies through the Hono context.
      const client = {
        auth: {
          exchangeCodeForSession: async (code: string) => {
            exchangeCalls.push(code);
            const result = options.exchange?.(code) ?? {
              data: { session: { access_token: 'jwt-abc' } },
              error: null,
            };
            if (result.data.session) {
              setCookie(c, 'sb-test-auth-token', 'session-value', {
                httpOnly: true,
                secure: true,
                sameSite: 'Lax',
                path: '/',
              });
            }
            return result;
          },
          // Mimic `signOut({ scope: 'local' })`: the adapter expires the cookie.
          signOut: async (opts: unknown) => {
            signOutCalls.push(opts);
            setCookie(c, 'sb-test-auth-token', '', { path: '/', maxAge: 0 });
            return { error: null };
          },
        },
      };
      return client as unknown as SupabaseClient;
    },
    apiFor: () => ({ request: ensure }),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };

  const app = new Hono<{ Bindings: WebEnv }>();
  app.get('/auth/callback', createAuthCallbackHandler(deps));
  const request = (query: string, headers: Record<string, string> = {}) =>
    app.request(
      `/auth/callback${query}`,
      { headers },
      {} as unknown as WebEnv,
      fakeExecutionContext(),
    );
  return { request, exchangeCalls, ensure, signOutCalls, sleeps };
}

describe('signInEvidenceHeaders (AECI-1637)', () => {
  it('copies CF-Connecting-IP and User-Agent and nothing else', () => {
    const headers = new Headers({
      'cf-connecting-ip': '203.0.113.7',
      'user-agent': 'Mozilla/5.0 Test',
      cookie: 'sb-test-auth-token=secret',
      'x-forwarded-for': '198.51.100.1',
    });
    expect(signInEvidenceHeaders(headers)).toEqual({
      'cf-connecting-ip': '203.0.113.7',
      'user-agent': 'Mozilla/5.0 Test',
    });
  });

  it('leaves out a header the request lacks', () => {
    expect(signInEvidenceHeaders(new Headers())).toEqual({});
  });
});

describe('createAuthCallbackHandler', () => {
  it('forwards the IP address and browser on the ensure call, for the Terms acceptance (AECI-1637)', async () => {
    const { request, ensure } = makeHarness({});
    await request('?code=pkce-123', {
      'cf-connecting-ip': '203.0.113.7',
      'user-agent': 'Mozilla/5.0 Test',
    });
    expect(ensure).toHaveBeenCalledWith('/api/auth/profile/ensure', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer jwt-abc',
        'cf-connecting-ip': '203.0.113.7',
        'user-agent': 'Mozilla/5.0 Test',
      },
    });
  });

  it('exchanges the code, ensures the profile with the fresh bearer, and 303s to return', async () => {
    const { request, exchangeCalls, ensure } = makeHarness({});
    const res = await request('?code=pkce-123&return=%2Fproducts%2Ffoo');

    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/products/foo');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(exchangeCalls).toEqual(['pkce-123']);
    // Session cookies written during the exchange survive the redirect.
    expect(res.headers.get('Set-Cookie')).toContain('sb-test-auth-token=session-value');
    expect(ensure).toHaveBeenCalledWith('/api/auth/profile/ensure', {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-abc' },
    });
  });

  it('carries the arrival params in return through to the final redirect (AECI-1208)', async () => {
    const { request } = makeHarness({});
    const back = '/vendor/acme?utm_source=email&utm_campaign=seat_invite&n=42';
    const res = await request(
      `?code=pkce-123&method=magic_link&return=${encodeURIComponent(back)}`,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(back);
  });

  it('keeps the arrival params on the error bounce back to /auth/login (AECI-1208)', async () => {
    const { request } = makeHarness({
      exchange: () => ({ data: { session: null }, error: { message: 'expired' } }),
    });
    const back = '/vendor?utm_source=email&n=7';
    const res = await request(`?code=stale&return=${encodeURIComponent(back)}`);
    expect(res.headers.get('Location')).toBe(
      `/auth/login?error=link_invalid&return=${encodeURIComponent(back)}`,
    );
  });

  it('defaults the redirect to / when return is absent', async () => {
    const { request } = makeHarness({});
    const res = await request('?code=pkce-123');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/');
  });

  it('collapses an open-redirect return target to /', async () => {
    const { request } = makeHarness({});
    const res = await request(`?code=pkce-123&return=${encodeURIComponent('//evil.com/')}`);
    expect(res.headers.get('Location')).toBe('/');
  });

  it('redirects to /auth/login with link_invalid when the code exchange fails', async () => {
    const { request } = makeHarness({
      exchange: () => ({ data: { session: null }, error: { message: 'expired' } }),
    });
    const res = await request('?code=stale&return=%2Fproducts%2Ffoo');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(
      `/auth/login?error=link_invalid&return=${encodeURIComponent('/products/foo')}`,
    );
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('redirects to /auth/login with link_invalid on a provider error param', async () => {
    const { request, exchangeCalls } = makeHarness({});
    const res = await request('?error=access_denied&error_description=expired');
    expect(res.headers.get('Location')).toBe('/auth/login?error=link_invalid');
    expect(exchangeCalls).toHaveLength(0);
  });

  // AECI-2251 (ruling D4): both failure branches send provider_failed for an OAuth method.
  it.each(['google', 'microsoft', 'linkedin'])(
    'redirects a %s error param to provider_failed, without exchanging',
    async (method) => {
      const { request, exchangeCalls } = makeHarness({});
      const res = await request(
        `?error=access_denied&error_description=denied&method=${method}&return=%2Fproducts%2Ffoo`,
      );
      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toBe(
        `/auth/login?error=provider_failed&return=${encodeURIComponent('/products/foo')}`,
      );
      expect(exchangeCalls).toHaveLength(0);
    },
  );

  it.each(['google', 'microsoft', 'linkedin'])(
    'redirects a failed %s code exchange to provider_failed',
    async (method) => {
      const { request } = makeHarness({
        exchange: () => ({ data: { session: null }, error: { message: 'no email' } }),
      });
      const res = await request(`?code=pkce-123&method=${method}`);
      expect(res.headers.get('Location')).toBe('/auth/login?error=provider_failed');
    },
  );

  it('keeps link_invalid for a failed emailed link on both branches', async () => {
    const failing = makeHarness({
      exchange: () => ({ data: { session: null }, error: { message: 'expired' } }),
    });
    const exchanged = await failing.request('?code=stale&method=magic_link');
    expect(exchanged.headers.get('Location')).toBe('/auth/login?error=link_invalid');
    const { request } = makeHarness({});
    const errored = await request('?error=access_denied&method=magic_link');
    expect(errored.headers.get('Location')).toBe('/auth/login?error=link_invalid');
  });

  it('redirects to /auth/login with missing_code when no code is present', async () => {
    const { request } = makeHarness({});
    const res = await request('');
    expect(res.headers.get('Location')).toBe('/auth/login?error=missing_code');
  });

  it('redirects to /auth/login with auth_not_configured when env is unprovisioned', async () => {
    const { request } = makeHarness({ configured: false });
    const res = await request('?code=pkce-123');
    expect(res.headers.get('Location')).toBe('/auth/login?error=auth_not_configured');
  });
});

/** The `aeci.auth.profile_ensure` tags recorded this test. */
function ensureMetrics(): string[][] {
  return submitCountMock.mock.calls
    .filter((call) => call[3] === 'aeci.auth.profile_ensure')
    .map((call) => call[5] as string[]);
}

const apiError = (status: number) =>
  new ServerApiError({ status, code: 'X', message: `status ${status}` });

describe('first sign-in goes through /welcome (AECI-1296)', () => {
  const created = () => vi.fn().mockResolvedValue({ created: true } as never as Promise<never>);

  it('sends a just-created profile to /welcome with next=<return>', async () => {
    const { request } = makeHarness({ ensure: created() });
    const res = await request('?code=pkce-123&return=%2Fproducts%2Ffoo%3Fview%3Dtable');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/welcome?next=%2Fproducts%2Ffoo%3Fview%3Dtable');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Set-Cookie')).toContain('sb-test-auth-token=session-value');
  });

  it('sends a just-created profile with no return to bare /welcome', async () => {
    const { request } = makeHarness({ ensure: created() });
    const res = await request('?code=pkce-123');
    expect(res.headers.get('Location')).toBe('/welcome');
  });

  it('does not divert a seat invitee from the invite accept page', async () => {
    const { request } = makeHarness({ ensure: created() });
    const back = '/vendor/invite/tok-123?utm_source=email';
    const res = await request(`?code=pkce-123&return=${encodeURIComponent(back)}`);
    expect(res.headers.get('Location')).toBe(back);
  });

  it('cleans an open-redirect return before it becomes next', async () => {
    const { request } = makeHarness({ ensure: created() });
    const res = await request(`?code=pkce-123&return=${encodeURIComponent('//evil.com/')}`);
    expect(res.headers.get('Location')).toBe('/welcome');
  });

  it('leaves a returning user on their return path', async () => {
    const { request } = makeHarness({});
    const res = await request('?code=pkce-123&return=%2Faccount');
    expect(res.headers.get('Location')).toBe('/account');
  });
});

describe('postSignInPath', () => {
  it('is the identity for an existing profile', () => {
    expect(postSignInPath('/vendor/acme', false)).toBe('/vendor/acme');
  });

  it('never wraps /welcome in itself', () => {
    expect(postSignInPath('/welcome', true)).toBe('/welcome');
    expect(postSignInPath('/welcome?next=%2Fx', true)).toBe('/welcome?next=%2Fx');
  });

  it('sends a new account on a claim offer straight back to it (AECI-2443)', () => {
    expect(postSignInPath('/claims/offer?token=tok-1', true)).toBe('/claims/offer?token=tok-1');
    expect(postSignInPath('/claims/offer', true)).toBe('/claims/offer');
    // A look-alike path is still diverted.
    expect(postSignInPath('/claims/offers', true)).toBe('/welcome?next=%2Fclaims%2Foffers');
  });
});

describe('the Terms tick box (AECI-1637, ruling 53)', () => {
  const boxed = (version: unknown) =>
    vi.fn().mockResolvedValue({
      created: false,
      terms_acceptance: { version },
    } as never as Promise<never>);

  it('sends a reader with a pending box to /auth/terms, keeping the return as next', async () => {
    const { request } = makeHarness({ ensure: boxed('1.2') });
    const res = await request('?code=pkce-123&return=%2Faccount');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/auth/terms?version=1.2&next=%2Faccount');
    expect(res.headers.get('Set-Cookie')).toContain('sb-test-auth-token=session-value');
  });

  it('a bare return becomes a bare box page', async () => {
    const { request } = makeHarness({ ensure: boxed('1.2') });
    const res = await request('?code=pkce-123');
    expect(res.headers.get('Location')).toBe('/auth/terms?version=1.2');
  });

  it('an ordinary sign-in (terms_acceptance null) shows no box', async () => {
    const ensure = vi
      .fn()
      .mockResolvedValue({ created: false, terms_acceptance: null } as never as Promise<never>);
    const { request } = makeHarness({ ensure });
    const res = await request('?code=pkce-123&return=%2Faccount');
    expect(res.headers.get('Location')).toBe('/account');
  });

  it('a malformed version is ignored rather than carried', async () => {
    const { request } = makeHarness({ ensure: boxed('1.2"><script>') });
    const res = await request('?code=pkce-123&return=%2Faccount');
    expect(res.headers.get('Location')).toBe('/account');
  });

  it('a return that is already the box page keeps its original next (no double wrap)', async () => {
    const { request } = makeHarness({ ensure: boxed('1.2') });
    const stale = '/auth/terms?version=1.2&next=%2Fvendor%2Finvite%2Ftok-1';
    const res = await request(`?code=pkce-123&return=${encodeURIComponent(stale)}`);
    expect(res.headers.get('Location')).toBe(
      '/auth/terms?version=1.2&next=%2Fvendor%2Finvite%2Ftok-1',
    );
  });

  it('unwrapTermsAcceptPath', () => {
    expect(unwrapTermsAcceptPath('/account')).toBe('/account');
    expect(unwrapTermsAcceptPath('/auth/terms')).toBe('/');
    expect(unwrapTermsAcceptPath('/auth/terms?version=1.2&next=%2Fx%3Fa%3D1')).toBe('/x?a=1');
    expect(unwrapTermsAcceptPath('/auth/terms?next=%2F%2Fevil.com')).toBe('/');
    expect(unwrapTermsAcceptPath('/auth/terms?next=%2Fauth%2Fterms')).toBe('/');
    // Nothing is waiting any more: the stale return still lands on its destination.
    expect(termsAcceptRedirect('/auth/terms?version=1.2&next=%2Fx', null)).toBe('/x');
  });

  it('an encoded tab inside a box-page next never becomes an off-site Location (BLOCKER fix)', async () => {
    const stale = '/auth/terms?next=%2F%09%2Fevil.example';
    expect(unwrapTermsAcceptPath(stale)).toBe('/');
    const { request } = makeHarness({});
    const res = await request(`?code=pkce-123&return=${encodeURIComponent(stale)}`);
    expect(res.headers.get('Location')).toBe('/');
    // And on the callback's own return, decoded once by URLSearchParams.
    const direct = await makeHarness({}).request('?code=pkce-123&return=%2F%09%2Fevil.example');
    expect(direct.headers.get('Location')).toBe('/');
  });

  it('termsAcceptSignInReturnPath returns to the carried destination, never the box page', () => {
    const u = (x: string) => new URL(x, 'https://www.aecintegrations.com');
    expect(
      termsAcceptSignInReturnPath(u('/auth/terms?version=1.2&next=%2Fvendor%2Finvite%2Ftok-1')),
    ).toBe('/vendor/invite/tok-1');
    expect(termsAcceptSignInReturnPath(u('/auth/terms?version=1.2'))).toBe('/');
    expect(termsAcceptSignInReturnPath(u('/auth/terms?next=%2F%09%2Fevil.example'))).toBe('/');
    expect(termsAcceptSignInReturnPath(u('/auth/terms?next=%2F%2Fevil.example'))).toBe('/');
  });

  it('termsAcceptRedirect wraps the post-sign-in path', () => {
    expect(termsAcceptRedirect('/welcome?next=%2Fx', '1.2')).toBe(
      '/auth/terms?version=1.2&next=%2Fwelcome%3Fnext%3D%252Fx',
    );
    expect(termsAcceptRedirect('/x', null)).toBe('/x');
    expect(termsAcceptRedirect('/x', '')).toBe('/x');
  });
});

describe('profile-ensure is retried, then fatal (AECI-770)', () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    return () => error.mockRestore();
  });

  it('retries a transient failure and completes the sign-in when a later attempt succeeds', async () => {
    const ensure = vi
      .fn()
      .mockRejectedValueOnce(new Error('Worker "aeci-api" not found'))
      .mockRejectedValueOnce(apiError(503))
      // `created: false` keeps this case about the retry. The first-sign-in
      // diversion to /welcome (AECI-1296) has its own cases below.
      .mockResolvedValue({ created: false });
    const { request, signOutCalls, sleeps } = makeHarness({ ensure });
    const res = await request('?code=pkce-123&method=magic_link&return=%2Fvendor');

    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/vendor');
    expect(res.headers.get('Set-Cookie')).toContain('sb-test-auth-token=session-value');
    expect(ensure).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([200, 600]);
    expect(signOutCalls).toHaveLength(0);
    expect(ensureMetrics()).toEqual([['source:auth-callback', 'outcome:ok', 'attempts:3']]);
    expect(signinMetrics()).toEqual([{ value: 1, tags: ['method:magic_link', 'outcome:success'] }]);
  });

  it('signs out and redirects to profile_unavailable when every attempt fails', async () => {
    const ensure = vi.fn().mockRejectedValue(apiError(503));
    const { request, signOutCalls } = makeHarness({ ensure });
    const res = await request('?code=pkce-123&method=google&return=%2Faccount');

    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(
      `/auth/login?error=profile_unavailable&return=${encodeURIComponent('/account')}`,
    );
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    // No usable session is handed out: the cookie the exchange set is expired.
    expect(signOutCalls).toEqual([{ scope: 'local' }]);
    expect(res.headers.get('Set-Cookie')).toMatch(/sb-test-auth-token=;.*Max-Age=0/);
    expect(ensure).toHaveBeenCalledTimes(PROFILE_ENSURE_ATTEMPTS);
    expect(ensureMetrics()).toEqual([
      ['source:auth-callback', 'outcome:failed', `attempts:${PROFILE_ENSURE_ATTEMPTS}`],
    ]);
    expect(signinMetrics()).toEqual([
      { value: 1, tags: ['method:google', 'outcome:failed', 'reason:profile_unavailable'] },
    ]);
    expect(error).toHaveBeenCalled();
  });

  it('does not retry a 4xx, and still fails closed', async () => {
    const ensure = vi.fn().mockRejectedValue(apiError(401));
    const { request, sleeps } = makeHarness({ ensure });
    const res = await request('?code=pkce-123');

    expect(res.headers.get('Location')).toBe('/auth/login?error=profile_unavailable');
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    expect(ensureMetrics()).toEqual([['source:auth-callback', 'outcome:failed', 'attempts:1']]);
  });

  it.each([
    [new Error('binding not connected'), true],
    [apiError(500), true],
    [apiError(503), true],
    [apiError(401), false],
    [apiError(429), false],
  ])('classifies %s as transient=%s', (err, expected) => {
    expect(isTransientEnsureError(err)).toBe(expected);
  });
});

describe('aeci.auth.signin metric (AECI-206)', () => {
  it('emits outcome:success tagged by method on a successful exchange', async () => {
    const { request } = makeHarness({});
    await request('?code=pkce-123&method=google&return=%2Faccount');
    expect(signinMetrics()).toEqual([{ value: 1, tags: ['method:google', 'outcome:success'] }]);
  });

  it('emits outcome:failed reason:link_invalid (method preserved) on a failed exchange', async () => {
    const { request } = makeHarness({
      exchange: () => ({ data: { session: null }, error: { message: 'expired' } }),
    });
    await request('?code=stale&method=magic_link');
    expect(signinMetrics()).toEqual([
      { value: 1, tags: ['method:magic_link', 'outcome:failed', 'reason:link_invalid'] },
    ]);
  });

  it('emits reason:link_invalid on an error param for an emailed link', async () => {
    const { request } = makeHarness({});
    await request('?error=access_denied&method=magic_link');
    expect(signinMetrics()).toEqual([
      { value: 1, tags: ['method:magic_link', 'outcome:failed', 'reason:link_invalid'] },
    ]);
  });

  it.each(['google', 'microsoft', 'linkedin'])(
    'emits reason:provider_failed on an error param for %s (AECI-2251)',
    async (method) => {
      const { request } = makeHarness({});
      await request(`?error=access_denied&method=${method}`);
      expect(signinMetrics()).toEqual([
        { value: 1, tags: [`method:${method}`, 'outcome:failed', 'reason:provider_failed'] },
      ]);
    },
  );

  it.each(['microsoft', 'linkedin'])(
    'emits outcome:success tagged method:%s (AECI-2251)',
    async (method) => {
      const { request } = makeHarness({});
      await request(`?code=pkce-123&method=${method}`);
      expect(signinMetrics()).toEqual([
        { value: 1, tags: [`method:${method}`, 'outcome:success'] },
      ]);
    },
  );

  it('emits reason:missing_code with method:unknown when no method hint is present', async () => {
    const { request } = makeHarness({});
    await request('');
    expect(signinMetrics()).toEqual([
      { value: 1, tags: ['method:unknown', 'outcome:failed', 'reason:missing_code'] },
    ]);
  });

  it('emits reason:auth_not_configured when the env is unprovisioned', async () => {
    const { request } = makeHarness({ configured: false });
    await request('?code=pkce-123&method=magic_link');
    expect(signinMetrics()).toEqual([
      { value: 1, tags: ['method:magic_link', 'outcome:failed', 'reason:auth_not_configured'] },
    ]);
  });
});
