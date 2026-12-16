/**
 * `GET /api/vendor/integrations/:id/move-check` (AECI-2447 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.6).
 *
 * Real migrations on in-memory SQLite. The handler cells build their own Hono app.
 * The registration cells drive the REAL Worker with `requireVendor` swapped for a
 * stub and both limiter bindings refusing every call: a 200 with an untouched
 * limiter proves no limiter sits on the route (reads are never rate-limited).
 * The lanes themselves are `lib/integration-move.spec.ts`.
 */

import { IntegrationMoveCheckResponseSchema } from '@aeci/shared';
import { Hono, type MiddlewareHandler } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbContext } from '../db/client';
import {
  auditLog,
  connectorEvidencedPairs,
  integrations,
  productExtensions,
  productVendors,
  products,
  profiles,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import worker from '../index';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { createIntegrationMoveCheckHandler } from './vendor-integration-move-check';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const V_RIVETS = uuid(1);
const V_PROCORE = uuid(2);
const V_SAGE = uuid(3);
const V_OUTSIDER = uuid(4);

const P_PROCORE = uuid(10);
const P_PPF = uuid(11);
const P_RIVETS = uuid(13);
const P_SAGE = uuid(14);
const P_PENDING = uuid(15);
const P_HIDDEN = uuid(16);
const P_OUT = uuid(17);

const E_RIVETS = uuid(30);
const I_DIRECT = uuid(40); // PPF → Sage, owner Procore, claimed

const SEAT_USER = uuid(101);
const AUTH: AuthzVariables['auth'] = {
  userId: SEAT_USER,
  email: 'seat@example.test',
  role: 'vendor_admin',
  vendorId: V_RIVETS,
  entitlementTier: 'unclaimed',
  entitlement: null,
};
const as = (vendorId: string): AuthzVariables['auth'] => ({ ...AUTH, vendorId });

const holder: { ctx: DbContext | null } = { ctx: null };

vi.mock('../db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/client')>()),
  getDb: () => holder.ctx,
}));

vi.mock('../lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authz')>();
  const stub =
    (): MiddlewareHandler<{ Bindings: Env; Variables: AuthzVariables }> => async (c, next) => {
      if (!c.req.header('authorization')) {
        return c.json({ error: { code: 'UNAUTHENTICATED', message: 'No session' } }, 401);
      }
      c.set('auth', AUTH);
      await next();
    };
  return { ...actual, requireVendor: stub };
});

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  holder.ctx = t.dbCtx;
  await t.db.insert(vendors).values([
    { id: V_RIVETS, slug: 'rivets', companyName: 'Rivets Sync' },
    { id: V_PROCORE, slug: 'procore', companyName: 'Procore Technologies' },
    { id: V_SAGE, slug: 'sage', companyName: 'Sage' },
    { id: V_OUTSIDER, slug: 'outsider', companyName: 'Outsider' },
  ]);
  const promoted = { promotionStatus: 'promoted' } as const;
  await t.db.insert(products).values([
    { id: P_PROCORE, slug: 'procore', name: 'Procore', ...promoted },
    { id: P_PPF, slug: 'procore-pf', name: 'Procore Project Financials', ...promoted },
    {
      id: P_RIVETS,
      slug: 'rivets-sync',
      name: 'Rivets Sync',
      productRole: 'connector',
      connectorKind: 'sync_service',
      ...promoted,
    },
    { id: P_SAGE, slug: 'sage-300', name: 'Sage 300', ...promoted },
    { id: P_PENDING, slug: 'pending', name: 'Pending' },
    {
      id: P_HIDDEN,
      slug: 'hidden',
      name: 'Hidden',
      hiddenAt: '2026-12-01T00:00:00.000Z',
      ...promoted,
    },
    { id: P_OUT, slug: 'outside', name: 'Outside', ...promoted },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_PROCORE, vendorId: V_PROCORE },
    { productId: P_PPF, vendorId: V_PROCORE },
    { productId: P_RIVETS, vendorId: V_RIVETS },
    { productId: P_SAGE, vendorId: V_SAGE },
    { productId: P_OUT, vendorId: V_OUTSIDER },
  ]);
  await t.db
    .insert(productExtensions)
    .values({ productId: P_PPF, hostProductId: P_PROCORE, kind: 'module' });
  await t.db.insert(profiles).values({ id: SEAT_USER, role: 'vendor_admin', vendorId: V_RIVETS });
  await t.db.insert(connectorEvidencedPairs).values({
    id: E_RIVETS,
    connectorProductId: P_RIVETS,
    productAId: P_PPF,
    productBId: P_SAGE,
    direction: 'a_to_b',
    builtByVendorId: V_RIVETS,
    claimedAt: '2026-11-01T00:00:00.000Z',
  });
  await t.db.insert(integrations).values({
    id: I_DIRECT,
    sourceProductId: P_PPF,
    targetProductId: P_SAGE,
    mechanismKind: 'api',
    builtByVendorId: V_PROCORE,
    claimedAt: '2026-11-01T00:00:00.000Z',
  });
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth']) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.get('/api/vendor/integrations/:id/move-check', createIntegrationMoveCheckHandler(t.factory));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function read(
  auth: AuthzVariables['auth'],
  id: string,
  query = '',
): Promise<{ status: number; body: JsonBody; cacheControl: string | null }> {
  const res = await app(auth).request(
    `/api/vendor/integrations/${id}/move-check${query ? `?${query}` : ''}`,
    { method: 'GET' },
    TEST_ENV,
    fakeExecutionContext(),
  );
  return {
    status: res.status,
    body: (await res.json()) as JsonBody,
    cacheControl: res.headers.get('cache-control'),
  };
}

const q = (from: string, to: string) => `from_product_id=${from}&to_product_id=${to}`;

describe('GET /api/vendor/integrations/:id/move-check — the answer', () => {
  it('answers the Rivets Sync move with lane 1, its status and its outcome', async () => {
    const res = await read(AUTH, E_RIVETS, q(P_PPF, P_PROCORE));
    expect(res.status).toBe(200);
    const body = IntegrationMoveCheckResponseSchema.parse(res.body);
    expect(body.lane).toBe(1);
    expect(body.reason).toBeNull();
    expect(body.status).toMatchObject({
      anchor: 'evidenced_pair',
      delivery: 'sync_service',
      caller_role: 'owner',
      same_company: true,
      in_family: true,
      duplicates: [],
      destination_vetoed: false,
      frame_reversed: false,
      to_product: { id: P_PROCORE, name: 'Procore', slug: 'procore' },
    });
    expect(body.outcome?.rekeyed).toEqual([{ item: 'pair_address', count: null }]);
  });

  it('answers the row’s own facts with no products named', async () => {
    const res = await read(AUTH, E_RIVETS);
    expect(res.status).toBe(200);
    const body = IntegrationMoveCheckResponseSchema.parse(res.body);
    expect(body.lane).toBeNull();
    expect(body.outcome).toBeNull();
    expect(body.status.products.a.id).toBe(P_PPF);
  });

  it('answers an endpoint vendor with lane 4, not_owner', async () => {
    const res = await read(as(V_SAGE), E_RIVETS, q(P_PPF, P_PROCORE));
    expect(res.status).toBe(200);
    expect([res.body.lane, res.body.reason]).toEqual([4, 'not_owner']);
  });

  it('is a private read: no-store, and no audit row', async () => {
    const res = await read(AUTH, E_RIVETS, q(P_PPF, P_PROCORE));
    expect(res.cacheControl).toBe('private, no-store');
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe('GET /api/vendor/integrations/:id/move-check — 404', () => {
  it('an unknown id', async () => {
    expect((await read(AUTH, uuid(999))).status).toBe(404);
  });

  it('a row the caller neither owns nor has an endpoint on, the same as an unknown id', async () => {
    const res = await read(as(V_OUTSIDER), E_RIVETS, q(P_PPF, P_PROCORE));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(res.body.error.details).toEqual({ resource: 'integration', id: E_RIVETS });
    // The Sync Service's vendor holds no endpoint of a row it does not own.
    expect((await read(AUTH, I_DIRECT)).status).toBe(404);
  });

  it('a from product that is not an endpoint', async () => {
    expect((await read(AUTH, E_RIVETS, q(P_OUT, P_PROCORE))).status).toBe(404);
  });

  it('a new product that is unknown, not promoted or hidden', async () => {
    expect((await read(AUTH, E_RIVETS, q(P_PPF, uuid(998)))).status).toBe(404);
    expect((await read(AUTH, E_RIVETS, q(P_PPF, P_PENDING))).status).toBe(404);
    expect((await read(AUTH, E_RIVETS, q(P_PPF, P_HIDDEN))).status).toBe(404);
  });

  it('an endpoint owner changing its own side to a product it does not hold', async () => {
    expect((await read(as(V_PROCORE), I_DIRECT, q(P_PPF, P_OUT))).status).toBe(404);
    expect((await read(as(V_PROCORE), I_DIRECT, q(P_PPF, P_PROCORE))).status).toBe(200);
  });
});

describe('GET /api/vendor/integrations/:id/move-check — 400', () => {
  it('a new product equal to either endpoint or to the connector', async () => {
    expect((await read(AUTH, E_RIVETS, q(P_PPF, P_SAGE))).status).toBe(400);
    expect((await read(AUTH, E_RIVETS, q(P_PPF, P_PPF))).status).toBe(400);
    expect((await read(AUTH, E_RIVETS, q(P_PPF, P_RIVETS))).status).toBe(400);
  });

  it('one product without the other, a malformed id, and an unknown key', async () => {
    expect((await read(AUTH, E_RIVETS, `from_product_id=${P_PPF}`)).status).toBe(400);
    expect((await read(AUTH, E_RIVETS, `to_product_id=${P_PROCORE}`)).status).toBe(400);
    expect((await read(AUTH, E_RIVETS, q(P_PPF, 'not-a-uuid'))).status).toBe(400);
    expect((await read(AUTH, E_RIVETS, `${q(P_PPF, P_PROCORE)}&lane=1`)).status).toBe(400);
  });
});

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

describe('GET /api/vendor/integrations/:id/move-check — registration', () => {
  const path = `/api/vendor/integrations/${E_RIVETS}/move-check?${q(P_PPF, P_PROCORE)}`;

  it('answers 200 on the real Worker with every limiter refusing, and never asks one', async () => {
    const write = refusingLimiter();
    const token = refusingLimiter();
    const res = await worker.fetch(
      new Request(`https://api${path}`, { headers: { authorization: 'Bearer test' } }),
      { ENV: 'staging', WRITE_RATE_LIMIT: write, TOKEN_RATE_LIMIT: token } as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(((await res.json()) as JsonBody).lane).toBe(1);
    expect(write.keys).toEqual([]);
    expect(token.keys).toEqual([]);
  });

  it('is behind the vendor guard', async () => {
    const res = await worker.fetch(
      new Request(`https://api${path}`),
      { ENV: 'staging' } as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(401);
  });
});
