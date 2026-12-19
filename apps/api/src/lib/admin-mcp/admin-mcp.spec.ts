/**
 * The admin MCP server (AECI-2574, ADR 0064) against the in-memory D1 harness.
 *
 * What these tests hold in place:
 *
 *  1. Only the allowed clients may receive tokens, and only the MCP and OAuth paths go
 *     through the provider.
 *  2. The endpoint answers only POST, needs a caller on the token, and checks in D1 on
 *     every call that the caller is still an active admin.
 *  3. `create_claim_offer` makes the same offer as the admin form: one offer row, one
 *     audit row naming the admin with source `admin-mcp`, and the link once.
 *  4. Every refusal comes back as a tool error with its code, and writes nothing.
 *  5. Off on a tier, the paths reach the Hono app and 404.
 */

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditLog, claimOffers, profiles, vendors } from '../../db/schema';
import type { Env } from '../../env';
import { makeTestDb, type TestDb } from '../../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../../test/helpers';
import type { resolveClaimantIdentity } from '../claimant-identity';
import { adminMcpEnabled, isAdminMcpPath, isAllowedRedirectUri, oauthOrigin } from './config';
import { handleAdminMcpRequest } from './dispatch';
import { createAdminMcpHandler, toolError } from './server';

const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
const PARENTED_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const READER_ID = '55555555-5555-4555-8555-555555555555';
const EMAIL = 'pat@acme.example';

type Resolver = typeof resolveClaimantIdentity;
const resolveClear: Resolver = vi.fn<Resolver>(async () => ({
  outcome: 'invited',
  userId: '77777777-7777-4777-8777-777777777777',
  email: EMAIL,
  profile: null,
}));

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: VENDOR_ID, slug: 'acme', companyName: 'Acme', website: 'https://acme.example' },
    {
      id: PARENTED_ID,
      slug: 'subco',
      companyName: 'SubCo',
      website: 'https://subco.example',
      parentCompany: 'Parent Inc',
    },
  ]);
  await t.db.insert(profiles).values([
    { id: ADMIN_ID, role: 'admin' },
    { id: READER_ID, role: 'reviewer' },
  ]);
});
afterEach(() => t.dispose());

function env(): Env {
  return { ...TEST_ENV, PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };
}

function ctxFor(userId: string | null): ExecutionContext {
  const ctx = fakeExecutionContext();
  (ctx as unknown as { props: unknown }).props = userId ? { userId } : {};
  return ctx;
}

let rpcId = 0;
function rpc(method: string, params: unknown = {}, httpMethod = 'POST'): Request {
  return new Request('https://www.aecintegrations.com/api/mcp/admin', {
    method: httpMethod,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body:
      httpMethod === 'POST'
        ? JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params })
        : undefined,
  });
}

async function call(req: Request, userId: string | null = ADMIN_ID) {
  const handler = createAdminMcpHandler(t.factory, resolveClear);
  return handler.fetch(req, env(), ctxFor(userId));
}

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

async function createOffer(args: Record<string, unknown>, userId = ADMIN_ID) {
  const res = await call(
    rpc('tools/call', { name: 'create_claim_offer', arguments: args }),
    userId,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: ToolResult };
  return body.result;
}

const errorOf = (r: ToolResult) => JSON.parse(r.content[0]!.text) as { code: string };

describe('config', () => {
  it('allows only the Claude, Conductor and loopback redirect hosts', () => {
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('https://claude.com/cb')).toBe(true);
    expect(isAllowedRedirectUri('https://api.conductor.build/oauth/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://localhost:33418/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://claude.ai/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://evil.example/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://claude.ai.evil.example/cb')).toBe(false);
    expect(isAllowedRedirectUri(42)).toBe(false);
  });

  it('routes only the MCP, OAuth and discovery paths through the provider', () => {
    for (const p of [
      '/api/mcp/admin',
      '/api/oauth/authorize',
      '/api/oauth/token',
      '/api/oauth/register',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/api/mcp/admin',
    ]) {
      expect(isAdminMcpPath(p)).toBe(true);
    }
    expect(isAdminMcpPath('/api/admin/oauth/consent')).toBe(false);
    expect(isAdminMcpPath('/api/mcp/admin/extra')).toBe(false);
    expect(isAdminMcpPath('/api/mcp')).toBe(false);
    expect(isAdminMcpPath('/api/health')).toBe(false);
  });

  it('is on only for "true", and publishes https except on loopback', () => {
    expect(adminMcpEnabled({ ADMIN_MCP_ENABLED: 'true' })).toBe(true);
    expect(adminMcpEnabled({ ADMIN_MCP_ENABLED: 'TRUE' })).toBe(false);
    expect(adminMcpEnabled({})).toBe(false);
    expect(oauthOrigin('http://www.aecintegrations.com/api/mcp/admin')).toBe(
      'https://www.aecintegrations.com',
    );
    expect(oauthOrigin('http://localhost:8790/api/mcp/admin')).toBe('http://localhost:8790');
  });
});

describe('POST /api/mcp/admin', () => {
  it('answers 405 to anything but POST', async () => {
    const res = await call(rpc('tools/list', {}, 'GET'));
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });

  it('answers 401 when the token carries no caller', async () => {
    const res = await call(rpc('tools/list'), null);
    expect(res.status).toBe(401);
  });

  it('answers 403 when the caller is not an admin, checked on every call', async () => {
    expect((await call(rpc('tools/list'), READER_ID)).status).toBe(403);
    expect((await call(rpc('tools/list'))).status).toBe(200);
    await t.db
      .update(profiles)
      .set({ bannedAt: '2026-12-17T00:00:00.000Z' })
      .where(eq(profiles.id, ADMIN_ID));
    expect((await call(rpc('tools/list'))).status).toBe(403);
  });

  it('lists every tool', async () => {
    const res = await call(rpc('tools/list'));
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((x) => x.name)).toEqual([
      'create_claim_offer',
      'reindex_status',
      'reindex_next',
      'reindex_submissions',
      'reindex_mark_done',
      'reindex_record_quota_stop',
    ]);
  });
});

describe('create_claim_offer', () => {
  it('makes the offer by slug, with the admin and the admin-mcp source on the audit row', async () => {
    const result = await createOffer({
      vendor: 'acme',
      email: 'Pat@Acme.example',
      mode: 'queue',
      basis: 'us',
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as {
      link: string;
      offer: { email: string; mode: string; created_by: string };
      vendor: { slug: string };
    };
    expect(out.link).toMatch(/^https:\/\/www\.aecintegrations\.com\/claims\/offer\?token=/);
    expect(out.offer.email).toBe(EMAIL);
    expect(out.offer.created_by).toBe(ADMIN_ID);
    expect(out.vendor.slug).toBe('acme');

    const rows = await t.db.select().from(claimOffers);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.createdBy).toBe(ADMIN_ID);
    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'claim_offer.created'));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorId).toBe(ADMIN_ID);
    expect((audits[0]!.metadata as { source: string }).source).toBe('admin-mcp');
  });

  it('finds the vendor by id too', async () => {
    const result = await createOffer({
      vendor: VENDOR_ID,
      email: EMAIL,
      mode: 'approve',
      basis: 'contacted',
    });
    expect(result.isError).toBeFalsy();
  });

  it('refuses an unknown vendor and writes nothing', async () => {
    const result = await createOffer({ vendor: 'nope', email: EMAIL, mode: 'queue', basis: 'us' });
    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe('NOT_FOUND');
    expect(await t.db.select().from(claimOffers)).toHaveLength(0);
  });

  it('refuses a parented vendor without parent_ack, then accepts it with', async () => {
    const refused = await createOffer({
      vendor: 'subco',
      email: EMAIL,
      mode: 'queue',
      basis: 'us',
    });
    expect(errorOf(refused).code).toBe('CLAIM_OFFER_PARENT_UNACKNOWLEDGED');
    expect(await t.db.select().from(claimOffers)).toHaveLength(0);
    const ok = await createOffer({
      vendor: 'subco',
      email: EMAIL,
      mode: 'queue',
      basis: 'us',
      parent_ack: true,
    });
    expect(ok.isError).toBeFalsy();
  });

  it('refuses a second live offer for the same address', async () => {
    await createOffer({ vendor: 'acme', email: EMAIL, mode: 'queue', basis: 'us' });
    const again = await createOffer({ vendor: 'acme', email: EMAIL, mode: 'queue', basis: 'us' });
    expect(errorOf(again).code).toBe('CLAIM_OFFER_EXISTS');
    expect(await t.db.select().from(claimOffers)).toHaveLength(1);
  });

  it('refuses an invalid email as a validation error', async () => {
    const result = await createOffer({
      vendor: 'acme',
      email: 'not-an-email',
      mode: 'queue',
      basis: 'us',
    });
    expect(result.isError).toBe(true);
    expect(await t.db.select().from(claimOffers)).toHaveLength(0);
  });
});

describe('toolError', () => {
  it('hides an unexpected failure behind INTERNAL_ERROR', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = toolError(new Error('D1_ERROR: no such column secret_col'));
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    const text = (result.content[0] as { text: string }).text;
    expect(JSON.parse(text).code).toBe('INTERNAL_ERROR');
    expect(text).not.toContain('secret_col');
    spy.mockRestore();
  });
});

describe('handleAdminMcpRequest', () => {
  it('rate-limits client registration per IP', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const res = await handleAdminMcpRequest(
      new Request('https://www.aecintegrations.com/api/oauth/register', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json' },
        body: '{}',
      }),
      {
        ...env(),
        ADMIN_MCP_ENABLED: 'true',
        OAUTH_KV: {} as KVNamespace,
        TOKEN_RATE_LIMIT: { limit },
      } as unknown as Env,
      fakeExecutionContext(),
      vi.fn(),
    );
    expect(res.status).toBe(429);
    expect(limit).toHaveBeenCalledOnce();
  });

  it('hands every path to the app when the server is off', async () => {
    const appFetch = vi.fn(async () => new Response('nf', { status: 404 }));
    const res = await handleAdminMcpRequest(
      rpc('tools/list'),
      { ...env(), ADMIN_MCP_ENABLED: 'false' },
      fakeExecutionContext(),
      appFetch,
    );
    expect(res.status).toBe(404);
    expect(appFetch).toHaveBeenCalledOnce();
  });

  it('answers 503 when on but the OAuth store is not bound', async () => {
    const appFetch = vi.fn();
    const res = await handleAdminMcpRequest(
      rpc('tools/list'),
      { ...env(), ADMIN_MCP_ENABLED: 'true', OAUTH_KV: undefined },
      fakeExecutionContext(),
      appFetch,
    );
    expect(res.status).toBe(503);
    expect(appFetch).not.toHaveBeenCalled();
  });
});
