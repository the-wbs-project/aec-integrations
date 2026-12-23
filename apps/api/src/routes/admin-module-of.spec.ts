/**
 * AECI-2343 — `PUT /api/admin/products/:id/module-of` (`STAGE_1_5_SPEC.md` §14.7a).
 *
 * Mounted bare behind a stub session, as `admin-connector-kind.spec.ts` does. The guard
 * and the limiter are `index.ts`'s; `admin-module-of.registration.spec.ts` pins them.
 */
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditLog, productExtensions, products, profiles } from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createAdminSetModuleOfHandler } from './admin-module-of';

vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = uuid(1);
const PLATFORM = uuid(10);
const PLATFORM_2 = uuid(11);
const MODULE_A = uuid(20);
const MODULE_B = uuid(21);
const LONER = uuid(30);
const HIDDEN = uuid(40);

const AUTH: AuthzVariables['auth'] = {
  userId: ADMIN,
  email: 'admin@example.com',
  role: 'admin',
  vendorId: null,
  entitlementTier: 'unclaimed',
  entitlement: null,
};

let t: TestDb;
let env: Env;
let send: ReturnType<typeof vi.fn>;

function app() {
  const hono = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  hono.onError(errorHandler());
  hono.use('*', async (c, next) => {
    c.set('auth', AUTH);
    await next();
  });
  hono.put('/api/admin/products/:id/module-of', createAdminSetModuleOfHandler(t.factory));
  return hono;
}

async function put(id: string, body: unknown) {
  const ctx = fakeExecutionContext();
  const res = await app().request(
    `https://example.com/api/admin/products/${id}/module-of`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    env,
    ctx,
  );
  await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map(([p]) => p));
  return res;
}

const platformOf = async (id: string) =>
  (
    await t.db
      .select({ host: productExtensions.hostProductId })
      .from(productExtensions)
      .where(and(eq(productExtensions.productId, id), eq(productExtensions.kind, 'module')))
  ).map((r) => r.host);

const purgedTags = () => send.mock.calls.flatMap(([m]) => (m as { tags: string[] }).tags).sort();

beforeEach(async () => {
  t = await makeTestDb();
  send = vi.fn().mockResolvedValue(undefined);
  env = { ...TEST_ENV, CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'] };
  await t.db.insert(profiles).values({ id: ADMIN, role: 'admin' });
  await t.db.insert(products).values([
    { id: PLATFORM, slug: 'keystone', name: 'Keystone' },
    { id: PLATFORM_2, slug: 'forma', name: 'Forma' },
    { id: MODULE_A, slug: 'keystone-quality', name: 'Keystone Quality' },
    { id: MODULE_B, slug: 'keystone-financials', name: 'Keystone Financials' },
    { id: LONER, slug: 'loner', name: 'Loner' },
    { id: HIDDEN, slug: 'hidden-platform', name: 'Hidden', hiddenAt: '2026-01-01T00:00:00Z' },
  ]);
  await t.db
    .insert(productExtensions)
    .values({ productId: MODULE_B, hostProductId: PLATFORM, kind: 'module' });
});
afterEach(() => t.dispose());

describe('PUT /api/admin/products/:id/module-of', () => {
  it('links a product with its audit row in the same batch and purges both families', async () => {
    const res = await put(MODULE_A, { platform_product_id: PLATFORM });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: MODULE_A,
      platform_product_id: PLATFORM,
      changed: true,
    });
    expect(await platformOf(MODULE_A)).toEqual([PLATFORM]);

    const rows = await t.db.select().from(auditLog);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'product.module_linked',
      entityType: 'product',
      entityId: MODULE_A,
      productId: MODULE_A,
      actorId: ADMIN,
      beforeState: { moduleOf: null },
      afterState: { moduleOf: PLATFORM },
      metadata: { source: 'admin-panel', platformId: PLATFORM },
    });
    // The product, the platform and the sibling (§14.12(c)).
    expect(purgedTags()).toEqual([
      'product:keystone',
      'product:keystone-financials',
      'product:keystone-quality',
    ]);
  });

  it('moves a module to another platform and purges the old family and the new', async () => {
    const res = await put(MODULE_B, { platform_product_id: PLATFORM_2 });
    expect(res.status).toBe(200);
    expect(await platformOf(MODULE_B)).toEqual([PLATFORM_2]);
    expect(purgedTags()).toEqual([
      'product:forma',
      'product:keystone',
      'product:keystone-financials',
    ]);
  });

  it('clears the link with null and audits the platform it left', async () => {
    const res = await put(MODULE_B, { platform_product_id: null });
    expect(res.status).toBe(200);
    expect(await platformOf(MODULE_B)).toEqual([]);
    const [row] = await t.db.select().from(auditLog);
    expect(row).toMatchObject({
      action: 'product.module_unlinked',
      beforeState: { moduleOf: PLATFORM },
      afterState: { moduleOf: null },
      metadata: { platformId: PLATFORM },
    });
  });

  it('writes, audits and purges nothing when the link is already as asked', async () => {
    for (const [id, platform] of [
      [MODULE_B, PLATFORM],
      [LONER, null],
    ] as const) {
      const res = await put(id, { platform_product_id: platform });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { changed: boolean }).changed).toBe(false);
    }
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown platform', LONER, uuid(99), 'platform_not_found'],
    ['a hidden platform', LONER, HIDDEN, 'platform_not_found'],
    ['the product itself', LONER, LONER, 'self'],
    ['a platform that is itself a module', LONER, MODULE_B, 'platform_is_module'],
    ['a product that has modules', PLATFORM, PLATFORM_2, 'product_has_modules'],
  ])('refuses %s with 409 and writes nothing', async (_l, id, platform, reason) => {
    const res = await put(id, { platform_product_id: platform });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: { code: 'MODULE_LINK_REFUSED', details: { reason } },
    });
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a pair already held as an extension: one pair holds one kind', async () => {
    await t.db.insert(productExtensions).values({ productId: LONER, hostProductId: PLATFORM });
    const res = await put(LONER, { platform_product_id: PLATFORM });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: { details: { reason: 'pair_is_extension' } },
    });
    expect(await platformOf(LONER)).toEqual([]);
  });

  it('refuses when the platform became a module between the read and the batch', async () => {
    const original = t.db.$client.exclusive.bind(t.db.$client);
    vi.spyOn(t.db.$client, 'exclusive').mockImplementationOnce(async (queries) => {
      await t.db
        .insert(productExtensions)
        .values({ productId: PLATFORM_2, hostProductId: PLATFORM, kind: 'module' });
      return original(queries);
    });
    const res = await put(LONER, { platform_product_id: PLATFORM_2 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: { details: { reason: 'platform_is_module' } },
    });
    expect(await platformOf(LONER)).toEqual([]);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('404s an unknown product and 400s a body that is not a UUID or null', async () => {
    expect((await put(uuid(98), { platform_product_id: PLATFORM })).status).toBe(404);
    expect((await put(LONER, { platform_product_id: 'procore' })).status).toBe(400);
    expect((await put(LONER, { platform: PLATFORM })).status).toBe(400);
  });
});
