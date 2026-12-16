/**
 * The vendor's data list on `PATCH /api/vendor/products/:id` (AECI-2345,
 * `STAGE_1_5_SPEC.md` §14.7), and the relation fields `VendorProduct` carries for it.
 *
 * Handler coverage with the session stubbed, as `vendor.spec.ts` does. The cases are
 * the §14.7 contract: Free-plan gate, the three refusals, the join write, the one-way
 * fence and its edit stamp, the audit row in the same batch, the purge and the mirror.
 */

import { DATA_OBJECT_VOCABULARY_SIZE } from '@aeci/shared';
import type { CachePurgeMessage } from '@aeci/shared/cache-purge';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  productDataObjects,
  productExtensions,
  productVendors,
  products,
  profiles,
  taxonomyDataObjects,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { createUpdateVendorProductHandler, createVendorMeHandler } from './vendor';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const VENDOR = uuid(1);
const PLATFORM_VENDOR = uuid(2);
const MODULE = uuid(10);
const PLATFORM = uuid(11);
const LONE = uuid(12);
const SIBLING = uuid(13);
const SEAT = uuid(100);
const DO_PROJECTS = uuid(300);
const DO_RFIS = uuid(301);
const DO_SUBMITTALS = uuid(302);
const DO_INSPECTIONS = uuid(303);

/** A Free seat: no license on any product, so only `unclaimed` capabilities. */
const FREE: AuthzVariables['auth'] = {
  userId: SEAT,
  email: 'ops@example.test',
  role: 'vendor_admin',
  vendorId: VENDOR,
  entitlementTier: 'unclaimed',
  entitlement: null,
  licensedProductIds: [],
  licenses: [],
};

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: VENDOR, slug: 'qs-co', companyName: 'QS Co', ownedAt: '2026-11-01T00:00:00.000Z' },
    { id: PLATFORM_VENDOR, slug: 'procore', companyName: 'Procore' },
  ]);
  await t.db.insert(products).values([
    { id: MODULE, slug: 'procore-quality-safety', name: 'Procore Quality & Safety' },
    { id: PLATFORM, slug: 'procore', name: 'Procore' },
    { id: LONE, slug: 'lone-tool', name: 'Lone Tool' },
    { id: SIBLING, slug: 'procore-financials', name: 'Procore Financials' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: MODULE, vendorId: VENDOR, isPrimary: true },
    { productId: LONE, vendorId: VENDOR, isPrimary: false },
    { productId: PLATFORM, vendorId: PLATFORM_VENDOR, isPrimary: true },
    { productId: SIBLING, vendorId: PLATFORM_VENDOR, isPrimary: false },
  ]);
  await t.db.insert(profiles).values({ id: SEAT, role: 'vendor_admin', vendorId: VENDOR });
  await t.db.insert(taxonomyDataObjects).values([
    { id: DO_PROJECTS, slug: 'projects', name: 'Projects', displayOrder: 10 },
    {
      id: DO_RFIS,
      slug: 'rfis',
      name: 'RFIs',
      displayOrder: 20,
      aliases: ['requests-for-information'],
    },
    { id: DO_SUBMITTALS, slug: 'submittals', name: 'Submittals', displayOrder: 30 },
    { id: DO_INSPECTIONS, slug: 'inspections', name: 'Inspections', displayOrder: 40 },
  ]);
  await t.db.insert(productExtensions).values([
    { productId: MODULE, hostProductId: PLATFORM, kind: 'module' },
    { productId: SIBLING, hostProductId: PLATFORM, kind: 'module' },
  ]);
  await t.db.insert(productDataObjects).values([
    { productId: PLATFORM, dataObjectId: DO_PROJECTS },
    { productId: MODULE, dataObjectId: DO_INSPECTIONS },
  ]);
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth']) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.get('/api/vendor/me', createVendorMeHandler(t.factory));
  a.patch('/api/vendor/products/:id', createUpdateVendorProductHandler(t.factory));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function call(path: string, init: RequestInit = {}, auth = FREE) {
  const send = vi.fn().mockResolvedValue(undefined);
  const ownershipSend = vi.fn().mockResolvedValue(undefined);
  const ownershipSendBatch = vi.fn().mockResolvedValue(undefined);
  const env = {
    ...TEST_ENV,
    REVIEW_APP_MIRROR_SCHEMA: '2',
    CACHE_PURGE_QUEUE: { send },
    OWNERSHIP_SYNC_QUEUE: { send: ownershipSend, sendBatch: ownershipSendBatch },
  } as unknown as Env;
  const execCtx = fakeExecutionContext();
  const res = await app(auth).request(path, init, env, execCtx);
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return {
    status: res.status,
    body: (await res.json()) as JsonBody,
    send,
    mirrored: ownershipSend.mock.calls.length + ownershipSendBatch.mock.calls.length,
  };
}

const patch = (id: string, body: unknown) =>
  call(`/api/vendor/products/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

const storedIds = async (productId: string) =>
  (
    await t.db
      .select({ id: productDataObjects.dataObjectId })
      .from(productDataObjects)
      .where(eq(productDataObjects.productId, productId))
  )
    .map((r) => r.id)
    .sort();

const row = async (id: string) =>
  (await t.db.select().from(products).where(eq(products.id, id)))[0];

describe('PATCH /api/vendor/products/:id: data_object_slugs (AECI-2345)', () => {
  it('replaces a module list on the Free plan, fences promote and stamps the edit', async () => {
    const { status, body, send, mirrored } = await patch(MODULE, {
      data_object_slugs: ['submittals', 'rfis'],
    });
    expect(status).toBe(200);
    expect(await storedIds(MODULE)).toEqual([DO_RFIS, DO_SUBMITTALS].sort());

    const stored = await row(MODULE);
    expect(stored?.dataObjectsSource).toBe('vendor');
    expect(stored?.dataObjectsEditedAt).toEqual(expect.any(String));

    // The echo carries the list in vocabulary order and the read-only relation.
    expect(body.product.data_object_slugs).toEqual(['rfis', 'submittals']);
    expect(body.product.module_of).toEqual({ id: PLATFORM, slug: 'procore', name: 'Procore' });
    expect(body.product.platform_shared_data_objects).toEqual([
      { slug: 'projects', name: 'Projects' },
    ]);

    // The audit row landed with the write, naming the before and after sets.
    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('product.updated');
    expect(audits[0]?.beforeState).toMatchObject({ data_object_slugs: ['inspections'] });
    expect(audits[0]?.afterState).toMatchObject({
      data_object_slugs: ['rfis', 'submittals'],
      dataObjectsSource: 'vendor',
    });

    // A list write purges the product itself (§14.12(c)).
    const tags = send.mock.calls.flatMap(([m]) => (m as CachePurgeMessage).tags);
    expect(tags).toContain('product:procore-quality-safety');

    // The record is owned, so the ownership mirror re-sends it (§14.4, ADR 0044).
    expect(mirrored).toBeGreaterThan(0);
  });

  it('resolves an alias to its term, as promote does', async () => {
    const { status } = await patch(MODULE, { data_object_slugs: ['requests-for-information'] });
    expect(status).toBe(200);
    expect(await storedIds(MODULE)).toEqual([DO_RFIS]);
  });

  it('clears the list with an empty array', async () => {
    expect((await patch(MODULE, { data_object_slugs: [] })).status).toBe(200);
    expect(await storedIds(MODULE)).toEqual([]);
    expect((await row(MODULE))?.dataObjectsSource).toBe('vendor');
  });

  it('fences an unchanged resend but keeps the edit stamp where it was', async () => {
    const { status } = await patch(MODULE, { data_object_slugs: ['inspections'] });
    expect(status).toBe(200);
    const stored = await row(MODULE);
    expect(stored?.dataObjectsSource).toBe('vendor');
    expect(stored?.dataObjectsEditedAt).toBeNull();
  });

  it('refuses a slug the vocabulary does not hold, and writes nothing', async () => {
    const { status, body } = await patch(MODULE, { data_object_slugs: ['rfis', 'not-a-term'] });
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.field).toBe('data_object_slugs');
    expect(body.error.details).toEqual({ reason: 'unknown', slugs: ['not-a-term'] });
    expect(await storedIds(MODULE)).toEqual([DO_INSPECTIONS]);
    expect((await row(MODULE))?.dataObjectsSource).toBeNull();
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it("refuses, on a module, a slug its platform's list holds", async () => {
    const { status, body } = await patch(MODULE, { data_object_slugs: ['projects', 'rfis'] });
    expect(status).toBe(400);
    expect(body.error.details).toEqual({ reason: 'platform_wide', slugs: ['projects'] });
    expect(await storedIds(MODULE)).toEqual([DO_INSPECTIONS]);
  });

  it('refuses a product in no family', async () => {
    const { status, body } = await patch(LONE, { data_object_slugs: ['rfis'] });
    expect(status).toBe(400);
    expect(body.error.field).toBe('data_object_slugs');
    expect(body.error.details).toEqual({ reason: 'no_family' });
    expect(await storedIds(LONE)).toEqual([]);
  });

  it('lets a product in no family clear a leftover list, and nothing more', async () => {
    // An unlink leaves the list stored (§14.7a). Orchestrator ruling on AECI-2345.
    await t.db.insert(productDataObjects).values({ productId: LONE, dataObjectId: DO_RFIS });
    const cleared = await patch(LONE, { data_object_slugs: [] });
    expect(cleared.status).toBe(200);
    expect(await storedIds(LONE)).toEqual([]);
    expect((await row(LONE))?.dataObjectsSource).toBe('vendor');

    // With nothing left to clear, `[]` is refused like any other list.
    const again = await patch(LONE, { data_object_slugs: [] });
    expect(again.status).toBe(400);
    expect(again.body.error.details).toEqual({ reason: 'no_family' });
  });

  it("lets a platform's own list hold any term", async () => {
    // The platform is the vendor's own product here, so it can edit it.
    await t.db
      .update(productVendors)
      .set({ vendorId: VENDOR })
      .where(eq(productVendors.productId, PLATFORM));
    const { status, body } = await patch(PLATFORM, { data_object_slugs: ['projects', 'rfis'] });
    expect(status).toBe(200);
    expect(await storedIds(PLATFORM)).toEqual([DO_PROJECTS, DO_RFIS].sort());
    expect(body.product.module_of).toBeNull();
    expect(body.product.modules.map((m: { slug: string }) => m.slug)).toEqual([
      'procore-financials',
      'procore-quality-safety',
    ]);
  });

  it('404s a product the vendor does not own before checking the list', async () => {
    const { status } = await patch(PLATFORM, { data_object_slugs: ['not-a-term'] });
    expect(status).toBe(404);
  });

  it('rejects a list longer than the vocabulary at the schema', async () => {
    const slugs = Array.from({ length: DATA_OBJECT_VOCABULARY_SIZE + 1 }, (_, i) => `term-${i}`);
    const { status, body } = await patch(MODULE, { data_object_slugs: slugs });
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('GET /api/vendor/me: the relation fields (AECI-2345)', () => {
  it('carries the list, the platform and its shared list on a module, and nothing on a lone product', async () => {
    const { status, body } = await call('/api/vendor/me');
    expect(status).toBe(200);
    const bySlug = new Map(body.products.map((p: JsonBody) => [p.slug, p]));
    expect(bySlug.get('procore-quality-safety')).toMatchObject({
      data_object_slugs: ['inspections'],
      module_of: { id: PLATFORM, slug: 'procore', name: 'Procore' },
      modules: [],
      platform_shared_data_objects: [{ slug: 'projects', name: 'Projects' }],
    });
    expect(bySlug.get('lone-tool')).toMatchObject({
      data_object_slugs: [],
      module_of: null,
      modules: [],
      platform_shared_data_objects: [],
    });
  });
});

describe('the relation fields never name a hidden product another vendor owns (AECI-2345)', () => {
  const ownPlatform = () =>
    t.db
      .update(productVendors)
      .set({ vendorId: VENDOR })
      .where(eq(productVendors.productId, PLATFORM));
  const hide = (id: string) =>
    t.db.update(products).set({ hiddenAt: '2026-11-30T00:00:00.000Z' }).where(eq(products.id, id));

  it("drops a hidden module another vendor owns from a platform owner's list", async () => {
    await ownPlatform();
    await hide(SIBLING);
    const { body } = await call('/api/vendor/me');
    const platform = body.products.find((p: JsonBody) => p.slug === 'procore');
    expect(platform.modules.map((m: JsonBody) => m.slug)).toEqual(['procore-quality-safety']);
    expect(JSON.stringify(body)).not.toContain('procore-financials');
  });

  it('keeps a hidden module the calling vendor owns', async () => {
    await ownPlatform();
    await hide(MODULE);
    const { body } = await call('/api/vendor/me');
    const platform = body.products.find((p: JsonBody) => p.slug === 'procore');
    expect(platform.modules.map((m: JsonBody) => m.slug)).toContain('procore-quality-safety');
  });

  it('drops a hidden platform another vendor owns from a module, with its shared list', async () => {
    await hide(PLATFORM);
    const { body } = await call('/api/vendor/me');
    const module = body.products.find((p: JsonBody) => p.slug === 'procore-quality-safety');
    expect(module).toMatchObject({ module_of: null, platform_shared_data_objects: [] });
    expect(JSON.stringify(body)).not.toContain(PLATFORM);

    // The write still applies the hidden platform's list, and the refusal does not name it.
    const refused = await patch(MODULE, { data_object_slugs: ['projects'] });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toEqual({ reason: 'platform_wide', slugs: ['projects'] });
    expect(refused.body.error.message).not.toContain('Procore');
    expect(JSON.stringify(refused.body)).not.toContain(PLATFORM);
  });
});
