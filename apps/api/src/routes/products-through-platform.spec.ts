/**
 * GET /api/products/:slug — the module relation and the "Through {platform}" lane
 * (AECI-2344, `docs/STAGE_1_5_SPEC.md` §14.5, §14.8, §14.9, §14.11, §14.14).
 *
 * Runs the real handler over the in-memory D1 harness, seeded with the same files the
 * local D1 runs: `data-objects.sql`, then `product-relations-fixtures.sql`. That file's
 * header maps each fixture row to its lane outcome, and these tests hold it to that map.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ProductDetailSchema, type ProductDetail } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attestations,
  claims,
  fieldHides,
  fieldOverrides,
  integrations,
  products,
  taxonomyDataObjects,
} from '../db/schema';
import { apiCacheTags } from '../lib/api-cache';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createProductDetailHandler } from './products';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const KEYSTONE = id(2310);
const QUALITY = id(2311);
const SITECAM_ROW = id(2330);
const LEDGERLINE_ROW = id(2331);
const CLOSEOUT_ROW = id(2332);
const SIBLING_ROW = id(2335);

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  for (const file of ['data-objects.sql', 'product-relations-fixtures.sql']) {
    t.raw.exec(readFileSync(join(process.cwd(), 'seed', file), 'utf8'));
  }
});
afterEach(() => t.dispose());

const app = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/products/:slug',
    handler: createProductDetailHandler(t.factory),
  });

async function detail(slug: string): Promise<ProductDetail> {
  const res = await app().request(`/api/products/${slug}`, {}, TEST_ENV, fakeExecutionContext());
  expect(res.status).toBe(200);
  return ProductDetailSchema.parse(await res.json());
}

const laneIds = (p: ProductDetail) => p.integrations_through_platform.map((r) => r.id);

describe('the fixture family matches the seed header', () => {
  it('Quality & Safety: SiteCam and Closeout Hub, by partner name', async () => {
    const p = await detail('fixture-keystone-quality');
    expect(laneIds(p)).toEqual([CLOSEOUT_ROW, SITECAM_ROW]);
    // The sibling handoff is a direct row (ruling 13), never a shared one.
    expect(p.integrations_as_source.map((r) => r.id)).toEqual([SIBLING_ROW]);
  });

  it('Financials: Closeout Hub and LedgerLine ERP', async () => {
    const p = await detail('fixture-keystone-financials');
    expect(laneIds(p)).toEqual([CLOSEOUT_ROW, LEDGERLINE_ROW]);
    expect(p.integrations_as_target.map((r) => r.id)).toEqual([SIBLING_ROW]);
  });

  it('CrewBook (platform-wide data only) and DocuVault (no claims) match no module', async () => {
    for (const slug of ['fixture-keystone-quality', 'fixture-keystone-financials']) {
      const ids = laneIds(await detail(slug));
      expect(ids).not.toContain(id(2333));
      expect(ids).not.toContain(id(2334));
    }
  });

  it('frames each row relative to the record it is filed on', async () => {
    const p = await detail('fixture-keystone-quality');
    const sitecam = p.integrations_through_platform.find((r) => r.id === SITECAM_ROW)!;
    // SiteCam → Keystone, a_to_b: inbound to Keystone, the record it is filed on.
    expect(sitecam.filed_on.slug).toBe('fixture-keystone');
    expect(sitecam.context_direction).toBe('inbound');
    expect(sitecam.source.slug).toBe('fixture-sitecam');
    expect(sitecam.partner_vendor_name).toBe('Zz Fieldware Labs');
    expect(sitecam.data_objects.map((d) => d.slug)).toEqual(['photos']);
  });

  it('carries the module relation, the effective list and the platform list', async () => {
    const p = await detail('fixture-keystone-quality');
    expect(p.module_of?.slug).toBe('fixture-keystone');
    expect(p.modules).toEqual([]);
    expect(p.sibling_module_slugs).toEqual(['fixture-keystone-financials']);
    expect(p.data_objects_held.map((d) => d.slug).sort()).toEqual(
      ['daily-logs', 'inspections', 'photos', 'punch-lists'].sort(),
    );
    expect(p.platform_shared_data_objects.map((d) => d.slug).sort()).toEqual([
      'directory-contacts',
      'projects',
    ]);
  });

  it('the platform lists its modules A to Z and its own list, and has no lane', async () => {
    const p = await detail('fixture-keystone');
    expect(p.modules.map((m) => m.slug)).toEqual([
      'fixture-keystone-financials',
      'fixture-keystone-quality',
    ]);
    expect(p.module_of).toBeNull();
    expect(p.data_objects_held.map((d) => d.slug).sort()).toEqual([
      'directory-contacts',
      'projects',
    ]);
    expect(p.platform_shared_data_objects).toEqual([]);
    expect(p.integrations_through_platform).toEqual([]);
  });

  it('a partner page reads no family', async () => {
    const p = await detail('fixture-sitecam');
    expect(p.module_of).toBeNull();
    expect(p.modules).toEqual([]);
    expect(p.data_objects_held).toEqual([]);
    expect(p.integrations_through_platform).toEqual([]);
  });
});

describe('the lane rules (§14.8)', () => {
  it('hides a shared row when the module has a direct row to the same partner (ruling 10)', async () => {
    await t.db.insert(integrations).values({
      id: id(2390),
      sourceProductId: QUALITY,
      targetProductId: id(2320),
      mechanismKind: 'api',
    });
    expect(laneIds(await detail('fixture-keystone-quality'))).toEqual([CLOSEOUT_ROW]);
    // The sibling's page is worked out on its own and is unaffected.
    expect(laneIds(await detail('fixture-keystone-financials'))).toEqual([
      CLOSEOUT_ROW,
      LEDGERLINE_ROW,
    ]);
  });

  it('never matches on an unbacked vendor-added claim (step 6)', async () => {
    const [inspections] = await t.db
      .select({ id: taxonomyDataObjects.id })
      .from(taxonomyDataObjects)
      .where(eq(taxonomyDataObjects.slug, 'inspections'));
    await t.db.insert(claims).values({
      id: id(2391),
      integrationId: id(2334),
      dataObjectId: inspections!.id,
      direction: 'a_to_b',
      origin: 'vendor',
    });
    expect(laneIds(await detail('fixture-keystone-quality'))).not.toContain(id(2334));
    // Backed by AECi, the same claim qualifies.
    await t.db
      .update(claims)
      .set({ origin: 'aeci' })
      .where(eq(claims.id, id(2391)));
    await t.db.insert(attestations).values({
      id: id(2392),
      claimId: id(2391),
      source: 'aeci',
      asserted: true,
    });
    expect(laneIds(await detail('fixture-keystone-quality'))).toContain(id(2334));
  });

  it('leaves out a Convention A row (step 3) and a retired row (step 1)', async () => {
    await t.db
      .update(integrations)
      .set({ poweredByProductId: KEYSTONE })
      .where(eq(integrations.id, SITECAM_ROW));
    await t.db
      .update(integrations)
      .set({ retiredAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(integrations.id, CLOSEOUT_ROW));
    expect(laneIds(await detail('fixture-keystone-quality'))).toEqual([]);
  });

  it('a hidden platform is no family: no "Part of", no lane, no list', async () => {
    await t.db
      .update(products)
      .set({ hiddenAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(products.id, KEYSTONE));
    const p = await detail('fixture-keystone-quality');
    expect(p.module_of).toBeNull();
    expect(p.sibling_module_slugs).toEqual([]);
    expect(p.data_objects_held).toEqual([]);
    expect(p.integrations_through_platform).toEqual([]);
  });

  it('masks a shared row under an AECi value hide, as a direct row is masked', async () => {
    await t.db.insert(fieldHides).values({
      id: id(2393),
      entityType: 'integration',
      entityId: SITECAM_ROW,
      field: 'mechanism_name',
      reason: 'Checking it.',
      sourceUrl: 'https://example.com/source',
      receivedAt: '2026-12-01',
      setAt: '2026-12-01T00:00:00.000Z',
    });
    const p = await detail('fixture-keystone-quality');
    const row = p.integrations_through_platform.find((r) => r.id === SITECAM_ROW)!;
    expect(row.mechanism_name).toBeNull();
    expect(row.under_review).toEqual(['mechanism_name']);
  });
});

describe('corrections on a shared row (§14.10)', () => {
  it('carries an AECi correction on a lane row, as a direct row does', async () => {
    await t.db.insert(fieldOverrides).values({
      id: id(2394),
      entityType: 'integration',
      entityId: SITECAM_ROW,
      field: 'mechanism_name',
      value: 'Keystone App Marketplace',
      sourceUrl: 'https://example.com/correction',
      reason: 'Fixed the name.',
      setAt: '2026-12-01T00:00:00.000Z',
    });
    const p = await detail('fixture-keystone-quality');
    const row = p.integrations_through_platform.find((r) => r.id === SITECAM_ROW)!;
    expect(row.corrections).toEqual([
      {
        field: 'mechanism_name',
        date: '2026-12-01T00:00:00.000Z',
        source_url: 'https://example.com/correction',
        cleared: false,
      },
    ]);
    const other = p.integrations_through_platform.find((r) => r.id === CLOSEOUT_ROW)!;
    expect(other.corrections).toEqual([]);
  });
});

describe('counts do not move (§14.11)', () => {
  it('integration_count and the direct rows ignore shared rows', async () => {
    const p = await detail('fixture-keystone-quality');
    expect(p.integration_count).toBe(1);
    expect(p.integrations_as_source.length + p.integrations_as_target.length).toBe(1);
    expect(p.reachable_pair_count).toBe(0);
    expect(p.integrations_through_platform).toHaveLength(2);
  });
});

describe('the "Data it holds" caption (§14.14)', () => {
  const EDITED = '2026-11-30T00:00:00.000Z';

  it('names the vendor and the stamp while the list shows', async () => {
    await t.db
      .update(products)
      .set({ dataObjectsEditedAt: EDITED, dataObjectsSource: 'vendor' })
      .where(eq(products.id, QUALITY));
    const p = await detail('fixture-keystone-quality');
    expect(p.captions?.data_objects).toEqual({
      form: 'updated',
      vendor_names: ['Zz Keystone Software'],
      date: EDITED,
    });
  });

  it('is null without a vendor write, and on a product whose list is not shown', async () => {
    expect((await detail('fixture-keystone-quality')).captions?.data_objects).toBeNull();
    await t.db
      .update(products)
      .set({ dataObjectsEditedAt: EDITED })
      .where(eq(products.id, id(2320)));
    expect((await detail('fixture-sitecam')).captions?.data_objects).toBeNull();
  });
});

describe('an AECi data list correction (AECI-2353)', () => {
  const SET_AT = '2026-12-04T00:00:00.000Z';
  const QUALITY_LIST = ['daily-logs', 'inspections', 'photos', 'punch-lists'];
  const lockList = (entityId: string, value: string[]) =>
    t.db.insert(fieldOverrides).values({
      id: id(2395),
      entityType: 'product',
      entityId,
      field: 'data_object_slugs',
      value,
      sourceUrl: 'https://example.com/data-list',
      reason: 'Matched the vendor documentation.',
      setAt: SET_AT,
    });
  const listCorrection = (p: ProductDetail) =>
    p.captions?.corrections.find((c) => c.field === 'data_object_slugs');

  it('shows "Corrected by" while the stored list is the corrected set', async () => {
    await lockList(QUALITY, [...QUALITY_LIST].reverse());
    expect(listCorrection(await detail('fixture-keystone-quality'))).toEqual({
      field: 'data_object_slugs',
      date: SET_AT,
      source_url: 'https://example.com/data-list',
      cleared: false,
    });
  });

  it('shows nothing once the stored list has moved on', async () => {
    await lockList(QUALITY, ['photos']);
    expect(listCorrection(await detail('fixture-keystone-quality'))).toBeUndefined();
  });

  it('shows nothing on a product in no family', async () => {
    await lockList(id(2320), []);
    expect(listCorrection(await detail('fixture-sitecam'))).toBeUndefined();
  });
});

describe('cache tags (§14.12(a))', () => {
  it('the API response cache tags the family, every partner and every shared row partner', async () => {
    const p = await detail('fixture-keystone-quality');
    const tags = apiCacheTags(new URL('http://x/api/products/fixture-keystone-quality'), p)!;
    expect(tags).toEqual(
      expect.arrayContaining([
        'product:fixture-keystone',
        'product:fixture-keystone-financials',
        'product:fixture-sitecam',
        'product:fixture-closeout-hub',
      ]),
    );
  });
});

describe('query shape on D1 (§14.8 "Respect D1\'s limits")', () => {
  // The harness is better-sqlite3, which allows 32,766 bound parameters and 500
  // compound terms. D1 allows 100 and 5. A result-level test cannot fail on either, so
  // these read the emitted SQL (`docs/TESTING_STRATEGY.md` §6.3).
  it('every statement binds fewer than 100 parameters and uses no compound SELECT', async () => {
    const prepared: string[] = [];
    const prepare = t.raw.prepare.bind(t.raw);
    const spy = vi.spyOn(t.raw, 'prepare').mockImplementation((source: string) => {
      prepared.push(source);
      return prepare(source);
    });
    const batch = vi.spyOn(t.db, 'batch');
    await detail('fixture-keystone-quality');
    spy.mockRestore();
    expect(batch).toHaveBeenCalledTimes(1);
    const lane = prepared.filter((s) => s.includes('"product_data_objects"'));
    // The data-list read, the two lane sides, and the widened hide key's siblings.
    expect(lane.length).toBeGreaterThanOrEqual(3);
    const compound = /\b(union|intersect|except)\b/gi;
    for (const source of prepared) {
      expect((source.match(/\?/g) ?? []).length).toBeLessThan(100);
      // D1's SQLITE_MAX_COMPOUND_SELECT is 5 terms on every statement of the batch.
      expect((source.match(compound) ?? []).length + 1).toBeLessThanOrEqual(5);
    }
    // The family is `IN (subquery)`, never a compound SELECT (§14.8).
    for (const source of lane) expect(source).not.toMatch(compound);
  });
});
