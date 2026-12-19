/**
 * The admin MCP sign-in, end to end (AECI-2574, ADR 0064): a client registers, the
 * admin approves on the consent API, the client trades the code for a token, and the
 * token calls a tool. The real OAuth library runs over an in-memory KV.
 *
 * What these tests hold in place:
 *
 *  1. Registration refuses a redirect host outside the allow-list.
 *  2. Authorize redirects to the admin consent page with a handle and a binding cookie.
 *  3. Only the browser holding that cookie can answer, and an approval writes one
 *     `admin_mcp.grant_approved` audit row naming the admin.
 *  4. The token reaches `/api/mcp/admin`. No token, or a deny, gets no access.
 *  5. The consent API answers 404 where the server is off.
 */

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditLog, profiles } from '../../db/schema';
import type { Env } from '../../env';
import { errorHandler } from '../../errors';
import { makeTestDb, type TestDb } from '../../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../../test/helpers';
import type { AuthzVariables } from '../authz';
import {
  createAdminOAuthConsentDecisionHandler,
  createAdminOAuthConsentViewHandler,
} from './consent-routes';
import { handleAdminMcpRequest } from './dispatch';
import type { FetchHandler } from './provider';
import { createAdminMcpHandler } from './server';

const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const ORIGIN = 'https://www.aecintegrations.com';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function memoryKv(): KVNamespace {
  const store = new Map<string, { value: string; expires: number | null }>();
  const live = (key: string) => {
    const hit = store.get(key);
    if (!hit) return null;
    if (hit.expires !== null && hit.expires <= Date.now()) {
      store.delete(key);
      return null;
    }
    return hit;
  };
  return {
    async get(key: string, type?: string | { type?: string }) {
      const hit = live(key);
      if (!hit) return null;
      const kind = typeof type === 'string' ? type : type?.type;
      return kind === 'json' ? JSON.parse(hit.value) : hit.value;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number; expiration?: number }) {
      const expires = opts?.expirationTtl
        ? Date.now() + opts.expirationTtl * 1000
        : opts?.expiration
          ? opts.expiration * 1000
          : null;
      store.set(key, { value, expires });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string }) {
      const keys = [...store.keys()]
        .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
        .filter((k) => live(k))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

let t: TestDb;
let kv: KVNamespace;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values({ id: ADMIN_ID, role: 'admin' });
  kv = memoryKv();
});
afterEach(() => t.dispose());

function env(enabled = 'true'): Env {
  return { ...TEST_ENV, ADMIN_MCP_ENABLED: enabled, OAUTH_KV: kv, PUBLIC_SITE_URL: ORIGIN };
}

/** The Worker as the SSR passthrough reaches it: MCP paths first, else the consent API. */
function worker(e: Env = env()) {
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.use('/api/admin/*', async (c, next) => {
    c.set('auth', {
      userId: ADMIN_ID,
      email: 'admin@aeci.test',
      role: 'admin',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    await next();
  });
  app.get('/api/admin/oauth/consent', createAdminOAuthConsentViewHandler());
  app.post('/api/admin/oauth/consent', createAdminOAuthConsentDecisionHandler(t.factory));
  app.all('*', (c) => c.json({ error: { code: 'NOT_FOUND' } }, 404));
  const appFetch = (req: Request, en: Env, ctx: ExecutionContext) => app.fetch(req, en, ctx);
  const mcp = createAdminMcpHandler(t.factory) as FetchHandler;
  return (req: Request) => {
    const path = new URL(req.url).pathname;
    const ctx = fakeExecutionContext();
    return path.startsWith('/api/admin/')
      ? appFetch(req, e, ctx)
      : handleAdminMcpRequest(req, e, ctx, appFetch, mcp);
  };
}

async function pkce() {
  const verifier = 'v'.repeat(43) + crypto.randomUUID().replace(/-/g, '');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return { verifier, challenge };
}

async function register(fetcher: ReturnType<typeof worker>, redirect = REDIRECT) {
  return fetcher(
    new Request(`${ORIGIN}/api/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    }),
  );
}

/** Register, authorize and return what the consent page and the token call need. */
async function startSignIn(fetcher: ReturnType<typeof worker>) {
  const reg = await register(fetcher);
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const { verifier, challenge } = await pkce();
  const q = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-1',
    resource: `${ORIGIN}/api/mcp/admin`,
  });
  const auth = await fetcher(new Request(`${ORIGIN}/api/oauth/authorize?${q}`));
  expect(auth.status).toBe(302);
  const location = new URL(auth.headers.get('Location')!, ORIGIN);
  expect(location.pathname).toMatch(/^\/admin\/oauth\/consent\/[^/]+$/);
  const handle = decodeURIComponent(location.pathname.split('/').pop()!);
  const cookie = auth.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  return { client_id, verifier, handle, cookie };
}

function decide(
  fetcher: ReturnType<typeof worker>,
  handle: string,
  decision: string,
  cookie?: string,
) {
  return fetcher(
    new Request(`${ORIGIN}/api/admin/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify({ handle, decision }),
    }),
  );
}

function listTools(fetcher: ReturnType<typeof worker>, token?: string) {
  return fetcher(
    new Request(`${ORIGIN}/api/mcp/admin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  );
}

describe('admin MCP sign-in', () => {
  it('refuses to register a redirect host outside the allow-list', async () => {
    const res = await register(worker(), 'https://evil.example/cb');
    expect(res.status).toBe(400);
  });

  it('publishes the discovery documents', async () => {
    const res = await worker()(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { authorization_endpoint: string; token_endpoint: string };
    expect(meta.authorization_endpoint).toBe(`${ORIGIN}/api/oauth/authorize`);
    expect(meta.token_endpoint).toBe(`${ORIGIN}/api/oauth/token`);
  });

  it('never lets a shared cache store a discovery document or an authorize redirect', async () => {
    const fetcher = worker();
    for (const path of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/api/mcp/admin',
    ]) {
      const res = await fetcher(new Request(`${ORIGIN}${path}`));
      expect(res.headers.get('Cache-Control'), path).toMatch(/no-store|private/);
    }
    const reg = await register(fetcher);
    const { client_id } = (await reg.json()) as { client_id: string };
    // A valid client and redirect with an unsupported response type: the library
    // answers with a redirect back to the client carrying `state`.
    const q = new URLSearchParams({
      response_type: 'token',
      client_id,
      redirect_uri: REDIRECT,
      state: 'st-err',
    });
    const res = await fetcher(new Request(`${ORIGIN}/api/oauth/authorize?${q}`));
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toContain('state=st-err');
  });

  it('approves, records the admin, issues a token that reaches the tools', async () => {
    const fetcher = worker();
    const { client_id, verifier, handle, cookie } = await startSignIn(fetcher);

    const view = await fetcher(new Request(`${ORIGIN}/api/admin/oauth/consent?handle=${handle}`));
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({ client_name: 'Claude', redirect_host: 'claude.ai' });

    const approved = await decide(fetcher, handle, 'approve', cookie);
    expect(approved.status).toBe(200);
    const redirect = new URL(((await approved.json()) as { redirect_to: string }).redirect_to);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('st-1');
    const code = redirect.searchParams.get('code')!;

    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'admin_mcp.grant_approved'));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorId).toBe(ADMIN_ID);
    expect(audits[0]!.entityId).toBe(client_id);

    const token = await fetcher(
      new Request(`${ORIGIN}/api/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT,
          client_id,
          code_verifier: verifier,
          resource: `${ORIGIN}/api/mcp/admin`,
        }),
      }),
    );
    expect(token.status).toBe(200);
    const { access_token } = (await token.json()) as { access_token: string };

    expect((await listTools(fetcher)).status).toBe(401);
    const tools = await listTools(fetcher, access_token);
    expect(tools.status).toBe(200);
    const body = (await tools.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((x) => x.name)).toEqual([
      'create_claim_offer',
      'reindex_status',
      'reindex_next',
      'reindex_submissions',
      'reindex_mark_done',
      'reindex_record_quota_stop',
    ]);
  });

  it('refuses an answer from a browser without the binding cookie', async () => {
    const fetcher = worker();
    const { handle } = await startSignIn(fetcher);
    const res = await decide(fetcher, handle, 'approve');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'OAUTH_CONSENT_INVALID',
    );
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('a deny returns an error to the client and records nothing', async () => {
    const fetcher = worker();
    const { handle, cookie } = await startSignIn(fetcher);
    const res = await decide(fetcher, handle, 'deny', cookie);
    expect(res.status).toBe(200);
    const redirect = new URL(((await res.json()) as { redirect_to: string }).redirect_to);
    expect(redirect.searchParams.get('error')).toBe('access_denied');
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('a handle works once', async () => {
    const fetcher = worker();
    const { handle, cookie } = await startSignIn(fetcher);
    expect((await decide(fetcher, handle, 'approve', cookie)).status).toBe(200);
    expect((await decide(fetcher, handle, 'approve', cookie)).status).toBe(400);
  });

  it('the consent API is 404 and the MCP paths reach the app where the server is off', async () => {
    const fetcher = worker(env('false'));
    const view = await fetcher(new Request(`${ORIGIN}/api/admin/oauth/consent?handle=x`));
    expect(view.status).toBe(404);
    expect((await register(fetcher)).status).toBe(404);
    expect((await listTools(fetcher, 'anything')).status).toBe(404);
  });
});

vi.setConfig({ testTimeout: 15_000 });
