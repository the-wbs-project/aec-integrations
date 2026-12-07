import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from './auth.service';

/**
 * The provider seams in `AuthService` (AECI-2251 / AECI-2252): which OAuth
 * options each provider gets, and how each provider's `user_metadata` maps to
 * the session snapshot's photo and name. `@supabase/ssr` is mocked, so these
 * run in the Node unit lane with no network and no browser.
 */
const signInWithOAuth = vi.fn(async (_args: unknown) => ({ error: null as unknown }));
const getSession = vi.fn();

const createBrowserClient = vi.fn((_url: string, _key: string, _options?: unknown) => ({
  auth: { signInWithOAuth, getSession },
}));

vi.mock('@supabase/ssr', () => ({
  createBrowserClient: (url: string, key: string, options?: unknown) =>
    createBrowserClient(url, key, options),
}));

function session(userMetadata: Record<string, unknown>) {
  return {
    data: {
      session: { user: { id: 'u1', email: 'pm@example.com', user_metadata: userMetadata } },
    },
  };
}

beforeEach(() => {
  signInWithOAuth.mockClear();
  getSession.mockReset();
  createBrowserClient.mockClear();
  vi.stubGlobal('__AECI_SUPABASE__', { url: 'https://ref.supabase.co', anonKey: 'anon' });
  vi.stubGlobal('location', { origin: 'https://www.example.test' });
  vi.stubGlobal('document', { cookie: 'sb-ref-auth-token=x' });
});

afterEach(() => vi.unstubAllGlobals());

describe('AuthService browser client cookies (AECI-2419)', () => {
  it('writes the session cookie with Secure over HTTPS', async () => {
    vi.stubGlobal('location', { origin: 'https://www.example.test', protocol: 'https:' });
    await new AuthService().signInWithProvider('google', null);
    expect(createBrowserClient.mock.calls[0][2]).toEqual({ cookieOptions: { secure: true } });
  });

  it('leaves Secure off over plain http, for local dev', async () => {
    vi.stubGlobal('location', { origin: 'http://localhost:8788', protocol: 'http:' });
    await new AuthService().signInWithProvider('google', null);
    expect(createBrowserClient.mock.calls[0][2]).toEqual({ cookieOptions: { secure: false } });
  });
});

describe('AuthService.signInWithProvider', () => {
  it.each([
    ['google', 'google'],
    ['azure', 'microsoft'],
    ['linkedin_oidc', 'linkedin'],
  ] as const)('sends %s back through the callback tagged method=%s', async (provider, method) => {
    await new AuthService().signInWithProvider(provider, '/vendors/acme');
    const args = signInWithOAuth.mock.calls[0][0] as {
      provider: string;
      options: { redirectTo: string; scopes?: string };
    };
    expect(args.provider).toBe(provider);
    const redirect = new URL(args.options.redirectTo);
    expect(redirect.origin + redirect.pathname).toBe('https://www.example.test/auth/callback');
    expect(redirect.searchParams.get('method')).toBe(method);
    expect(redirect.searchParams.get('return')).toBe('/vendors/acme');
  });

  // The Privacy Policy promises `openid profile email` only. Supabase adds
  // `openid` for Azure; Google and LinkedIn take Supabase's defaults.
  it('asks Microsoft for email and profile, and adds no scopes for the others', async () => {
    const auth = new AuthService();
    await auth.signInWithProvider('azure', null);
    await auth.signInWithProvider('linkedin_oidc', null);
    await auth.signInWithProvider('google', null);
    const scopes = signInWithOAuth.mock.calls.map(
      (call) => (call[0] as { options: { scopes?: string } }).options.scopes,
    );
    expect(scopes).toEqual(['email profile', undefined, undefined]);
  });

  it('collapses a hostile return path to /', async () => {
    await new AuthService().signInWithProvider('linkedin_oidc', '//evil.example');
    const args = signInWithOAuth.mock.calls[0][0] as { options: { redirectTo: string } };
    expect(new URL(args.options.redirectTo).searchParams.get('return')).toBe('/');
  });

  it('throws when Supabase refuses before the redirect', async () => {
    signInWithOAuth.mockResolvedValueOnce({ error: new Error('provider is not enabled') });
    await expect(new AuthService().signInWithProvider('azure', null)).rejects.toThrow(
      'provider is not enabled',
    );
  });
});

describe('AuthService.sessionSnapshot provider metadata', () => {
  it('reads a Google photo and name (avatar_url, full_name)', async () => {
    getSession.mockResolvedValue(
      session({ avatar_url: 'https://lh3.googleusercontent.com/a/p', full_name: 'Pat Moore' }),
    );
    const snap = await new AuthService().sessionSnapshot();
    expect(snap.avatarUrl).toBe('https://lh3.googleusercontent.com/a/p');
    expect(snap.fullName).toBe('Pat Moore');
  });

  it('reads a LinkedIn photo and name (picture, name)', async () => {
    getSession.mockResolvedValue(
      session({ picture: 'https://media.licdn.com/dms/image/p', name: 'Pat Moore' }),
    );
    const snap = await new AuthService().sessionSnapshot();
    expect(snap.avatarUrl).toBe('https://media.licdn.com/dms/image/p');
    expect(snap.fullName).toBe('Pat Moore');
  });

  it('gives a Microsoft account its name and no photo', async () => {
    getSession.mockResolvedValue(
      session({ full_name: 'Pat Moore', name: 'Pat Moore', email: 'pm@example.com' }),
    );
    const snap = await new AuthService().sessionSnapshot();
    expect(snap.avatarUrl).toBeNull();
    expect(snap.fullName).toBe('Pat Moore');
  });
});
