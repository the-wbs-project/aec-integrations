/**
 * `GET /api/vendor/products/:id/shared-integrations` (AECI-2345, `STAGE_1_5_SPEC.md`
 * §14.7b): the hidden-row warning and the save-time preview.
 *
 * Seeded with the same files as the local D1 (`data-objects.sql`, then
 * `product-relations-fixtures.sql`), whose header maps each row to its lane outcome. The
 * public lane over the same seed is pinned by `products-through-platform.spec.ts`, so
 * these tests hold the portal read to the same answers.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ProductDetailSchema, VendorSharedIntegrationsResponseSchema } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { connectorEvidencedPairs, integrations, productDataObjects, products } from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, buildAppWithHandler, fakeExecutionContext } from '../test/helpers';
import { createProductDetailHandler } from './products';
import { createVendorSharedIntegrationsHandler } from './vendor-shared-integrations';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const KEYSTONE_VENDOR = id(2300);
const KEYSTONE = id(2310);
const QUALITY = id(2311);
const SITECAM = id(2320);
const SITECAM_ROW = id(2330);
const LEDGERLINE_ROW = id(2331);
const CLOSEOUT_ROW = id(2332);

const SEAT: AuthzVariables['auth'] = {
  userId: id(9001),
  email: 'ops@keystone.test',
  role: 'vendor_admin',
  vendorId: KEYSTONE_VENDOR,
  entitlementTier: 'unclaimed',
  entitlement: null,
  licensedProductIds: [],
  licenses: [],
};

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  for (const file of ['data-objects.sql', 'product-relations-fixtures.sql']) {
    t.raw.exec(readFileSync(join(process.cwd(), 'seed', file), 'utf8'));
  }
});
afterEach(() => t.dispose());

async function read(productId: string, query = '') {
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.use('*', async (c, next) => {
    c.set('auth', SEAT);
    await next();
  });
  app.get(
    '/api/vendor/products/:id/shared-integrations',
    createVendorSharedIntegrationsHandler(t.factory),
  );
  const res = await app.request(
    `/api/vendor/products/${productId}/shared-integrations${query}`,
    {},
    TEST_ENV,
    fakeExecutionContext(),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = (await res.json()) as any;
  return { status: res.status, body };
}

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('the lane and the hidden rows (§14.7b)', () => {
  it('returns the lane as the public page shows it, and nothing hidden', async () => {
    const { status, body } = await read(QUALITY);
    expect(status).toBe(200);
    const parsed = VendorSharedIntegrationsResponseSchema.parse(body);
    expect(parsed.platform?.slug).toBe('fixture-keystone');
    expect(ids(parsed.shown)).toEqual([CLOSEOUT_ROW, SITECAM_ROW]);
    expect(parsed.hidden).toEqual([]);
    expect(parsed.preview).toBeNull();
    const sitecam = parsed.shown.find((r) => r.id === SITECAM_ROW)!;
    expect(sitecam.filed_on.slug).toBe('fixture-keystone');
    expect(sitecam.partner.slug).toBe('fixture-sitecam');
    expect(sitecam.data_objects).toEqual([{ slug: 'photos', name: expect.any(String) }]);
  });

  it('names a row a direct row hid, the record it is filed on and the row that hid it', async () => {
    await t.db.insert(integrations).values({
      id: id(2390),
      sourceProductId: QUALITY,
      targetProductId: SITECAM,
      mechanismKind: 'api',
    });
    const { body } = await read(QUALITY);
    expect(ids(body.shown)).toEqual([CLOSEOUT_ROW]);
    expect(body.hidden).toEqual([
      expect.objectContaining({
        id: SITECAM_ROW,
        filed_on: expect.objectContaining({ slug: 'fixture-keystone' }),
        partner: expect.objectContaining({ slug: 'fixture-sitecam' }),
        hidden_by_integration_id: id(2390),
      }),
    ]);
  });

  it('never names a hidden partner', async () => {
    await t.db
      .update(products)
      .set({ hiddenAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(products.id, SITECAM));
    const { body } = await read(QUALITY);
    expect(ids(body.shown)).toEqual([CLOSEOUT_ROW]);
    expect(JSON.stringify(body)).not.toContain('fixture-sitecam');
  });

  it('reads no family on a platform, and none under a hidden platform', async () => {
    expect((await read(KEYSTONE)).body).toEqual({
      platform: null,
      shown: [],
      hidden: [],
      preview: null,
    });
    await t.db
      .update(products)
      .set({ hiddenAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(products.id, KEYSTONE));
    const { body } = await read(QUALITY);
    expect(body.platform).toBeNull();
    expect(JSON.stringify(body)).not.toContain(KEYSTONE);
  });
});

describe('a direct row in the connector lane hides a shared row too (§14.8 step 7)', () => {
  it('agrees with the public page, so the two direct-row builders cannot drift', async () => {
    // Quality & Safety ↔ SiteCam as a connector-evidenced pair: a direct row on the
    // module from the other delivered-tier table. Canonical order: a < b.
    await t.db.insert(connectorEvidencedPairs).values({
      id: id(2391),
      connectorProductId: id(2321),
      productAId: QUALITY,
      productBId: SITECAM,
      name: 'Quality & Safety and SiteCam via LedgerLine',
      direction: 'a_to_b',
    });

    const { body } = await read(QUALITY);
    expect(ids(body.shown)).toEqual([CLOSEOUT_ROW]);
    expect(body.hidden).toEqual([
      expect.objectContaining({ id: SITECAM_ROW, hidden_by_integration_id: id(2391) }),
    ]);

    const res = await buildAppWithHandler({
      method: 'get',
      path: '/api/products/:slug',
      handler: createProductDetailHandler(t.factory),
    }).request('/api/products/fixture-keystone-quality', {}, TEST_ENV, fakeExecutionContext());
    const detail = ProductDetailSchema.parse(await res.json());
    expect(detail.integrations_through_platform.map((r) => r.id)).toEqual(ids(body.shown));
  });
});

describe('the save-time preview', () => {
  const stored = async () =>
    (
      await t.db
        .select({ id: productDataObjects.dataObjectId })
        .from(productDataObjects)
        .where(eq(productDataObjects.productId, QUALITY))
    ).length;

  it('lists the rows a staged list adds and drops, and writes nothing', async () => {
    const before = await stored();
    // Keep photos (SiteCam), drop punch-lists (Closeout Hub), add invoices-payments
    // (LedgerLine ERP, filed on the platform).
    const { status, body } = await read(QUALITY, '?data_object_slugs=photos,invoices-payments');
    expect(status).toBe(200);
    expect(body.preview.data_object_slugs).toEqual(['invoices-payments', 'photos']);
    expect(ids(body.preview.added)).toEqual([LEDGERLINE_ROW]);
    expect(ids(body.preview.removed)).toEqual([CLOSEOUT_ROW]);
    // The lane itself is still the stored list's.
    expect(ids(body.shown)).toEqual([CLOSEOUT_ROW, SITECAM_ROW]);
    expect(await stored()).toBe(before);
  });

  it('previews clearing the list', async () => {
    const { body } = await read(QUALITY, '?data_object_slugs=');
    expect(body.preview.added).toEqual([]);
    expect(ids(body.preview.removed)).toEqual([CLOSEOUT_ROW, SITECAM_ROW]);
  });

  it('ignores a platform-wide term, as readers do (§14.5)', async () => {
    const { body } = await read(QUALITY, '?data_object_slugs=photos,projects');
    expect(body.preview.data_object_slugs).toEqual(['photos']);
  });

  it('refuses an unknown or malformed slug', async () => {
    const unknown = await read(QUALITY, '?data_object_slugs=photos,not-a-term');
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.field).toBe('data_object_slugs');
    expect(unknown.body.error.details).toEqual({ reason: 'unknown', slugs: ['not-a-term'] });
    expect((await read(QUALITY, '?data_object_slugs=Not%20A%20Slug')).status).toBe(400);
  });
});

describe('connector endpoint rows (Convention A, AECI-2406)', () => {
  const FINANCIALS = id(2312);
  const FLOWBRIDGE_ROW = id(2336);
  const LINKMESH_ROW = id(2339);
  const FINANCIALS_LINKMESH_ROW = id(2360);

  it('shows a matched row with the connector as the partner, and warns on a hidden one', async () => {
    const { status, body } = await read(FINANCIALS);
    expect(status).toBe(200);
    const parsed = VendorSharedIntegrationsResponseSchema.parse(body);
    expect(ids(parsed.shown)).toEqual([CLOSEOUT_ROW, FLOWBRIDGE_ROW, LEDGERLINE_ROW]);
    expect(parsed.shown.find((r) => r.id === FLOWBRIDGE_ROW)).toEqual(
      expect.objectContaining({
        filed_on: expect.objectContaining({ slug: 'fixture-keystone' }),
        partner: expect.objectContaining({ slug: 'fixture-flowbridge' }),
        data_objects: [{ slug: 'budgets', name: expect.any(String) }],
      }),
    );
    // Financials' own LinkMesh row hides the platform's LinkMesh row (ruling 10).
    expect(parsed.hidden).toEqual([
      expect.objectContaining({
        id: LINKMESH_ROW,
        partner: expect.objectContaining({ slug: 'fixture-linkmesh' }),
        hidden_by_integration_id: FINANCIALS_LINKMESH_ROW,
      }),
    ]);
  });

  it('previews a connector endpoint row a staged list would add', async () => {
    const { body } = await read(QUALITY, '?data_object_slugs=photos,punch-lists,budgets');
    // Budgets brings FlowBridge and LedgerLine ERP, by partner name.
    expect(ids(body.preview.added)).toEqual([FLOWBRIDGE_ROW, LEDGERLINE_ROW]);
    expect(body.preview.added[0].partner.slug).toBe('fixture-flowbridge');
    expect(body.preview.removed).toEqual([]);
  });

  it('agrees with the public page on the module', async () => {
    const { body } = await read(FINANCIALS);
    const res = await buildAppWithHandler({
      method: 'get',
      path: '/api/products/:slug',
      handler: createProductDetailHandler(t.factory),
    }).request('/api/products/fixture-keystone-financials', {}, TEST_ENV, fakeExecutionContext());
    const detail = ProductDetailSchema.parse(await res.json());
    expect(detail.integrations_through_platform.map((r) => r.id)).toEqual(ids(body.shown));
  });
});
