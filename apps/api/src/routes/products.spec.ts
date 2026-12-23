/**
 * GET /api/products (list + detail) on the Drizzle/D1 path (ADR 0016 / AECI-253).
 * Runs the real handlers against the in-memory D1 harness (`makeTestDb`): seed
 * real rows, assert real query + mapper output. Replaces the retired Prisma-mock
 * suite.
 *
 * NOTE: public visibility filtering (`promotion_status = 'promoted'`, the RLS
 * replacement) is added systematically in Phase 3 (AECI-254); these tests seed
 * promoted rows and exercise the mechanical query/hydration/sort/filter behavior.
 */

import {
  ProductDetailSchema,
  ProductPairResponseSchema,
  ProductsListResponseSchema,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attestations,
  claims,
  connectorCatalogs,
  connectorEvidencedPairs,
  connectorPairs,
  connectorStubMappings,
  connectorStubs,
  fieldOverrides,
  integrations,
  productAudiences,
  productCategories,
  productExtensions,
  productPhases,
  products,
  productTrades,
  productVendors,
  reviews,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyDataObjects,
  taxonomyPhases,
  taxonomyTrades,
  vendors,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createProductPairHandler } from './integrations';
import { createProductDetailHandler, createProductsListHandler } from './products';

// Valid UUIDs (the response schema validates `id` as a uuid; prod ids are real).
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

const listApp = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/products',
    handler: createProductsListHandler(t.factory),
  });
const detailApp = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/products/:slug',
    handler: createProductDetailHandler(t.factory),
  });
const pairApp = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/products/:slug/integrations/:otherSlug',
    handler: createProductPairHandler(t.factory),
  });
const get = (app: ReturnType<typeof listApp>, url: string) =>
  app.request(url, {}, TEST_ENV, fakeExecutionContext());

async function seedVendor(id: string, slug: string, name: string) {
  await t.db.insert(vendors).values({ id, slug, companyName: name, promotionStatus: 'promoted' });
}
async function seedProduct(
  id: string,
  slug: string,
  name: string,
  extra: Partial<typeof products.$inferInsert> = {},
) {
  await t.db.insert(products).values({ id, slug, name, promotionStatus: 'promoted', ...extra });
}

describe('GET /api/products', () => {
  it('returns the paginated envelope with default sort (created DESC) + id tiebreak', async () => {
    await seedProduct(u(1), 'older', 'Older', { createdAt: '2026-01-01T00:00:00.000Z' });
    await seedProduct(u(2), 'newer', 'Newer', { createdAt: '2026-02-01T00:00:00.000Z' });

    const res = await get(listApp(), '/api/products');
    expect(res.status).toBe(200);
    const parsed = ProductsListResponseSchema.parse(await res.json());
    expect(parsed.page).toBe(1);
    expect(parsed.perPage).toBe(24);
    expect(parsed.total).toBe(2);
    expect(parsed.data.map((p) => p.slug)).toEqual(['newer', 'older']);
  });

  it('hydrates the primary vendor on each list row', async () => {
    await seedVendor(u(11), 'autodesk', 'Autodesk');
    await seedVendor(u(12), 'other', 'Other');
    await seedProduct(u(1), 'revit', 'Revit');
    await t.db
      .insert(productVendors)
      .values({ productId: u(1), vendorId: u(12), isPrimary: false });
    await t.db.insert(productVendors).values({ productId: u(1), vendorId: u(11), isPrimary: true });

    const parsed = ProductsListResponseSchema.parse(
      await (await get(listApp(), '/api/products')).json(),
    );
    expect(parsed.data[0]?.vendor).toMatchObject({ slug: 'autodesk', name: 'Autodesk' });
  });

  // AECI-2036 (STAGE_1_5_SPEC.md §13.13): the card carries the connector kind, and an
  // `application` row reads null even when a stale value is stored.
  it('carries connector_kind on each list row, null on an application', async () => {
    await seedProduct(u(1), 'rivets-sync', 'Rivets Sync', {
      productRole: 'connector',
      connectorKind: 'sync_service',
      createdAt: '2026-03-01T00:00:00.000Z',
    });
    await seedProduct(u(2), 'zapier', 'Zapier', {
      productRole: 'connector',
      createdAt: '2026-02-01T00:00:00.000Z',
    });
    await seedProduct(u(3), 'procore', 'Procore', {
      connectorKind: 'sync_service',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const parsed = ProductsListResponseSchema.parse(
      await (await get(listApp(), '/api/products')).json(),
    );
    expect(parsed.data.map((p) => [p.slug, p.connector_kind])).toEqual([
      ['rivets-sync', 'sync_service'],
      ['zapier', null],
      ['procore', null],
    ]);
  });

  // AECI-1662 — the "Connector type" filter. OR within the list, only a connector or
  // hybrid whose kind matches, and the sort is untouched.
  describe('?connector_kind=', () => {
    beforeEach(async () => {
      await seedProduct(u(1), 'zapier', 'Zapier', {
        productRole: 'connector',
        connectorKind: 'integration_platform',
      });
      await seedProduct(u(2), 'agave', 'agave', {
        productRole: 'connector',
        connectorKind: 'sync_service',
      });
      await seedProduct(u(3), 'anyware', 'AnyWare', {
        productRole: 'hybrid',
        connectorKind: 'sync_service',
      });
      await seedProduct(u(4), 'appxchange', 'AppXchange', { productRole: 'connector' });
      // A promote moved it to `application`; the stale stored kind must not match.
      await seedProduct(u(5), 'procore', 'Procore', { connectorKind: 'sync_service' });
    });

    const slugs = async (qs: string) => {
      const res = await get(listApp(), `/api/products${qs}`);
      expect(res.status).toBe(200);
      return ProductsListResponseSchema.parse(await res.json()).data.map((p) => p.slug);
    };

    it('filters to one kind, a connector or hybrid only', async () => {
      expect(await slugs('?connector_kind=sync_service&sort=name')).toEqual(['agave', 'anyware']);
      expect(await slugs('?connector_kind=integration_platform')).toEqual(['zapier']);
    });

    it('takes a comma-separated list, OR within it, in any order', async () => {
      const both = await slugs('?connector_kind=sync_service,integration_platform&sort=name');
      expect(both).toEqual(['agave', 'anyware', 'zapier']);
      expect(await slugs('?connector_kind=integration_platform,sync_service&sort=name')).toEqual(
        both,
      );
    });

    it('refuses an unknown or empty kind with a 400', async () => {
      for (const qs of ['?connector_kind=ipaas', '?connector_kind=,', '?connector_kind=Sync']) {
        expect((await get(listApp(), `/api/products${qs}`)).status).toBe(400);
      }
    });
  });

  it('returns a null vendor for a product with no vendor link', async () => {
    await seedProduct(u(1), 'revit', 'Revit');

    const parsed = ProductsListResponseSchema.parse(
      await (await get(listApp(), '/api/products')).json(),
    );
    expect(parsed.data[0]?.vendor).toBeNull();
  });

  it('paginates and sorts by name', async () => {
    for (const [i, n] of ['Charlie', 'Alpha', 'Bravo'].entries()) {
      await seedProduct(u(i + 1), n.toLowerCase(), n);
    }
    const parsed = ProductsListResponseSchema.parse(
      await (await get(listApp(), '/api/products?sort=name&perPage=2&page=1')).json(),
    );
    expect(parsed.data.map((p) => p.name)).toEqual(['Alpha', 'Bravo']);
    expect(parsed.total).toBe(3);
  });

  // AECI-2501: the My stack add box asks for `sort=name_prefix`. "rev" lists names that
  // start with it first, case-insensitive, then names that only contain it, each A to Z
  // then `id`. `sort=name` keeps its plain A to Z for every other caller.
  it('ranks name-prefix matches first with sort=name_prefix, and leaves sort=name alone', async () => {
    await seedProduct(u(1), 'pyrevit', 'pyRevit');
    await seedProduct(u(2), 'revit', 'Revit');
    await seedProduct(u(3), 'revizto', 'revizto');
    await seedProduct(u(4), 'aecrev', 'AEC Rev tools');
    await seedProduct(u(6), 'revit-b', 'REVIT');
    await seedProduct(u(5), 'other', 'Navisworks');
    const names = async (q: string) =>
      ProductsListResponseSchema.parse(
        await (await get(listApp(), `/api/products?${q}`)).json(),
      ).data.map((p) => p.name);

    expect(await names('search=rev&sort=name_prefix')).toEqual([
      'Revit',
      'REVIT',
      'revizto',
      'AEC Rev tools',
      'pyRevit',
    ]);
    // Unchanged for the other pickers and the browse pages.
    expect(await names('search=rev&sort=name')).toEqual([
      'AEC Rev tools',
      'pyRevit',
      'Revit',
      'REVIT',
      'revizto',
    ]);
    // With no text it is plain A to Z.
    expect(await names('sort=name_prefix')).toEqual(await names('sort=name'));
    // A typed `%` is literal in the prefix test: nothing starts with "%".
    expect(await names('search=%25&sort=name_prefix')).toEqual(await names('search=%25&sort=name'));
  });

  it('sorts by review count desc (Most reviewed)', async () => {
    await seedProduct(u(1), 'few', 'Few', { reviewCount: 3 });
    await seedProduct(u(2), 'many', 'Many', { reviewCount: 12 });
    await seedProduct(u(3), 'none', 'None', { reviewCount: 0 });

    const parsed = ProductsListResponseSchema.parse(
      await (await get(listApp(), '/api/products?sort=reviews')).json(),
    );
    expect(parsed.data.map((p) => p.slug)).toEqual(['many', 'few', 'none']);
  });

  // AECI-636 PR-B retired "Most integrations" (AECI-657's count sort). A
  // bookmarked `/products?sort=integrations` or a category page carrying it must
  // get the default order (created DESC), never a 400 and never a count order.
  it('treats the retired `sort=integrations` as the default sort, never an error', async () => {
    await seedProduct(u(1), 'older-many', 'Older many', {
      createdAt: '2026-01-01T00:00:00.000Z',
      integrationCount: 21,
    });
    await seedProduct(u(2), 'newer-none', 'Newer none', {
      createdAt: '2026-02-01T00:00:00.000Z',
      integrationCount: 0,
    });

    const res = await get(listApp(), '/api/products?sort=integrations');
    expect(res.status).toBe(200);
    const parsed = ProductsListResponseSchema.parse(await res.json());
    expect(parsed.data.map((p) => p.slug)).toEqual(['newer-none', 'older-many']);
  });

  it('still rejects a sort key that was never valid', async () => {
    const res = await get(listApp(), '/api/products?sort=integration');
    expect(res.status).toBe(400);
  });

  it('sorts by rating desc and ranks sub-5-review products last (Highest rated, §5.5 gate)', async () => {
    await seedProduct(u(1), 'good', 'Good', { reviewCount: 10, ratingOverallAvg: 4.0 });
    await seedProduct(u(2), 'best', 'Best', { reviewCount: 8, ratingOverallAvg: 4.8 });
    // 5.0 average but only 2 reviews — withheld by the §5.5 gate, so it ranks
    // last despite the highest raw average (statistically misleading otherwise).
    await seedProduct(u(3), 'hidden', 'Hidden', { reviewCount: 2, ratingOverallAvg: 5.0 });
    await seedProduct(u(4), 'ok', 'Ok', { reviewCount: 6, ratingOverallAvg: 3.0 });

    const parsed = ProductsListResponseSchema.parse(
      await (await get(listApp(), '/api/products?sort=rating')).json(),
    );
    expect(parsed.data.map((p) => p.slug)).toEqual(['best', 'good', 'ok', 'hidden']);
  });

  it('applies the §5.5 gate to list rows: withholds sub-5 averages, keeps ≥5', async () => {
    await seedProduct(u(1), 'shown', 'Shown', {
      reviewCount: 5,
      ratingOverallAvg: 4.2,
      ratingOnboardingAvg: 3.8,
    });
    await seedProduct(u(2), 'hidden', 'Hidden', {
      reviewCount: 4,
      ratingOverallAvg: 4.9,
      ratingOnboardingAvg: 4.7,
    });

    const parsed = ProductsListResponseSchema.parse(
      await (await get(listApp(), '/api/products?sort=name')).json(),
    );
    const bySlug = new Map(parsed.data.map((p) => [p.slug, p]));

    // ≥5 reviews → averages visible, so the card shows the same value the
    // detail page does.
    expect(bySlug.get('shown')?.rating_overall_avg).toBe(4.2);
    expect(bySlug.get('shown')?.rating_onboarding_avg).toBe(3.8);
    // <5 reviews → averages withheld (statistically misleading), but the
    // review_count itself stays truthful.
    expect(bySlug.get('hidden')?.rating_overall_avg).toBeNull();
    expect(bySlug.get('hidden')?.rating_onboarding_avg).toBeNull();
    expect(bySlug.get('hidden')?.review_count).toBe(4);
  });

  it('filters by category_id and by search', async () => {
    await seedProduct(u(1), 'revit', 'Revit');
    await seedProduct(u(2), 'autocad', 'AutoCAD');
    await t.db
      .insert(taxonomyCategories)
      .values({ id: u(21), slug: 'bim', name: 'BIM', displayOrder: 10 });
    await t.db.insert(productCategories).values({ productId: u(1), categoryId: u(21) });

    const byCat = ProductsListResponseSchema.parse(
      await (await get(listApp(), `/api/products?category_id=${u(21)}`)).json(),
    );
    expect(byCat.data.map((p) => p.slug)).toEqual(['revit']);

    const bySearch = ProductsListResponseSchema.parse(
      await (await get(listApp(), '/api/products?search=auto')).json(),
    );
    expect(bySearch.data.map((p) => p.slug)).toEqual(['autocad']);
  });

  // AECI-541 — `trade_id` is the fourth taxonomy dimension and carries the exact
  // AECI-223 semantics of the other three: OR within the dimension, AND across.
  describe('trade_id filtering (§5.5a)', () => {
    beforeEach(async () => {
      // accubid ∈ {electrical}; roofsnap ∈ {roofing}; procore ∈ {} (horizontal
      // platform — untagged by design); dual ∈ {electrical, roofing}.
      await seedProduct(u(1), 'accubid', 'Accubid');
      await seedProduct(u(2), 'roofsnap', 'RoofSnap');
      await seedProduct(u(3), 'procore', 'Procore');
      await seedProduct(u(4), 'dual', 'Dual Trade Tool');
      await t.db.insert(taxonomyTrades).values([
        {
          id: u(71),
          slug: 'electrical',
          name: 'Electrical',
          description: 'Power distribution.',
          displayOrder: 10,
        },
        {
          id: u(72),
          slug: 'roofing',
          name: 'Roofing',
          description: 'Roof systems.',
          displayOrder: 20,
        },
      ]);
      await t.db.insert(productTrades).values([
        { productId: u(1), tradeId: u(71) },
        { productId: u(2), tradeId: u(72) },
        { productId: u(4), tradeId: u(71) },
        { productId: u(4), tradeId: u(72) },
      ]);
    });

    const slugs = async (url: string) =>
      ProductsListResponseSchema.parse(await (await get(listApp(), url)).json())
        .data.map((p) => p.slug)
        .sort();

    it('filters to a single trade id', async () => {
      expect(await slugs(`/api/products?trade_id=${u(71)}`)).toEqual(['accubid', 'dual']);
    });

    it('ORs within the dimension for a comma-separated id list', async () => {
      expect(await slugs(`/api/products?trade_id=${u(71)},${u(72)}`)).toEqual([
        'accubid',
        'dual',
        'roofsnap',
      ]);
    });

    it('ANDs across dimensions when combined with another facet', async () => {
      await t.db
        .insert(taxonomyCategories)
        .values({ id: u(81), slug: 'estimating', name: 'Estimating', displayOrder: 10 });
      // Only accubid carries BOTH the electrical trade and the estimating category.
      await t.db.insert(productCategories).values([
        { productId: u(1), categoryId: u(81) },
        { productId: u(2), categoryId: u(81) },
      ]);

      expect(await slugs(`/api/products?trade_id=${u(71)}&category_id=${u(81)}`)).toEqual([
        'accubid',
      ]);
    });

    it('returns an empty page for a trade nothing carries, and the full list when omitted', async () => {
      await t.db.insert(taxonomyTrades).values({
        id: u(73),
        slug: 'paving-asphalt',
        name: 'Paving & Asphalt',
        description: 'Pavement.',
        displayOrder: 30,
      });
      const empty = ProductsListResponseSchema.parse(
        await (await get(listApp(), `/api/products?trade_id=${u(73)}`)).json(),
      );
      expect(empty.data).toEqual([]);
      expect(empty.total).toBe(0);

      // No `trade_id` → the untagged horizontal platform is still listed.
      expect(await slugs('/api/products')).toContain('procore');
    });

    it('rejects a malformed trade_id with a 400', async () => {
      expect((await get(listApp(), '/api/products?trade_id=not-a-uuid')).status).toBe(400);
    });
  });

  // AECI-1508 — the browse grid locks its own dimension by SLUG so the SSR
  // resolver can fetch the grid without waiting for the term's id. Same rows,
  // same order as the id filter, for all four dimensions.
  describe('{kind}_slug filtering (AECI-1508)', () => {
    const DIMENSIONS = [
      { kind: 'category', vocab: taxonomyCategories, join: productCategories, fk: 'categoryId' },
      { kind: 'audience', vocab: taxonomyAudiences, join: productAudiences, fk: 'audienceId' },
      { kind: 'phase', vocab: taxonomyPhases, join: productPhases, fk: 'phaseId' },
      { kind: 'trade', vocab: taxonomyTrades, join: productTrades, fk: 'tradeId' },
    ] as const;

    const list = async (url: string) =>
      ProductsListResponseSchema.parse(await (await get(listApp(), url)).json());

    beforeEach(async () => {
      // `b-tool` and `a-tool` carry the term; `other` does not. Names sort a→b
      // so `sort=name` proves the order matches the id filter's.
      await seedProduct(u(1), 'b-tool', 'B Tool');
      await seedProduct(u(2), 'a-tool', 'A Tool');
      await seedProduct(u(3), 'other', 'Other');
      for (const [i, d] of DIMENSIONS.entries()) {
        await t.db.insert(d.vocab).values({
          id: u(90 + i),
          slug: `term-${d.kind}`,
          name: `Term ${d.kind}`,
          description: 'Fixture term.',
          displayOrder: 10,
        });
        await t.db
          .insert(d.join)
          .values([
            { productId: u(1), [d.fk]: u(90 + i) } as never,
            { productId: u(2), [d.fk]: u(90 + i) } as never,
          ]);
      }
    });

    it.each(DIMENSIONS.map((d, i) => [d.kind, i] as const))(
      'a %s slug returns the same rows, order and total as its id',
      async (kind, i) => {
        const bySlug = await list(`/api/products?${kind}_slug=term-${kind}&sort=name`);
        const byId = await list(`/api/products?${kind}_id=${u(90 + i)}&sort=name`);
        expect(bySlug.data.map((p) => p.slug)).toEqual(['a-tool', 'b-tool']);
        expect(bySlug).toEqual(byId);
      },
    );

    it('returns an empty page for an unknown slug, never a 404', async () => {
      const res = await get(listApp(), '/api/products?category_slug=no-such-term');
      expect(res.status).toBe(200);
      const body = ProductsListResponseSchema.parse(await res.json());
      expect(body.data).toEqual([]);
      expect(body.total).toBe(0);
    });

    it('ANDs a slug with another dimension and with an id list on its own dimension', async () => {
      await t.db.insert(taxonomyTrades).values({
        id: u(99),
        slug: 'only-b',
        name: 'Only B',
        description: 'Fixture term.',
        displayOrder: 20,
      });
      await t.db.insert(productTrades).values({ productId: u(1), tradeId: u(99) });

      expect(
        (await list(`/api/products?category_slug=term-category&trade_id=${u(99)}`)).data.map(
          (p) => p.slug,
        ),
      ).toEqual(['b-tool']);
      expect(
        (await list(`/api/products?trade_slug=term-trade&trade_id=${u(99)}`)).data.map(
          (p) => p.slug,
        ),
      ).toEqual(['b-tool']);
    });

    it('rejects an empty slug with a 400', async () => {
      expect((await get(listApp(), '/api/products?phase_slug=')).status).toBe(400);
    });

    // AECI-2572 — the sidebar's multi-select by slug list, the names the page URL
    // carries. Same rows as the id list; OR within a dimension.
    it.each(DIMENSIONS.map((d, i) => [d.kind, i] as const))(
      'a %s slug list returns the same rows, order and total as its id list',
      async (kind, i) => {
        const bySlugs = await list(`/api/products?${kind}=term-${kind}&sort=name`);
        const byId = await list(`/api/products?${kind}_id=${u(90 + i)}&sort=name`);
        expect(bySlugs.data.map((p) => p.slug)).toEqual(['a-tool', 'b-tool']);
        expect(bySlugs).toEqual(byId);
      },
    );

    it('ORs the slugs within a dimension and skips an unknown one', async () => {
      await t.db.insert(taxonomyCategories).values({
        id: u(98),
        slug: 'only-other',
        name: 'Only Other',
        description: 'Fixture term.',
        displayOrder: 20,
      });
      await t.db.insert(productCategories).values({ productId: u(3), categoryId: u(98) });
      const both = await list('/api/products?category=only-other,term-category,no-such&sort=name');
      expect(both.data.map((p) => p.slug)).toEqual(['a-tool', 'b-tool', 'other']);
      expect((await list('/api/products?category=no-such')).total).toBe(0);
    });

    it('rejects an empty slug list with a 400', async () => {
      expect((await get(listApp(), '/api/products?trade=,')).status).toBe(400);
    });
  });
});

describe('GET /api/products/:slug', () => {
  it('sorts the sidebar facets: audiences by name, the rest by display_order (AECI-1242)', async () => {
    await seedProduct(u(1), 'cam', 'Cam');
    await t.db.insert(taxonomyCategories).values([
      { id: u(21), slug: 'field', name: 'Field Management', displayOrder: 30 },
      { id: u(22), slug: 'docs', name: 'Document Management', displayOrder: 20 },
      { id: u(23), slug: 'minted', name: 'Aardvark', displayOrder: null },
    ]);
    await t.db.insert(taxonomyAudiences).values([
      { id: u(31), slug: 'specialty', name: 'Specialty Contracting', displayOrder: 190 },
      { id: u(32), slug: 'foreman', name: 'Foreman / Field Supervisor', displayOrder: 270 },
      { id: u(33), slug: 'cm', name: 'construction Management', displayOrder: 50 },
    ]);
    await t.db.insert(taxonomyPhases).values([
      { id: u(41), slug: 'closeout', name: 'Closeout & Operations', displayOrder: 50 },
      { id: u(42), slug: 'construction', name: 'Construction', displayOrder: 40 },
      { id: u(43), slug: 'precon', name: 'Pre-Construction', displayOrder: 30 },
    ]);
    await t.db.insert(taxonomyTrades).values([
      { id: u(44), slug: 'roofing', name: 'Roofing', description: 'Roofs.', displayOrder: 20 },
      {
        id: u(45),
        slug: 'crane',
        name: 'Crane & Rigging',
        description: 'Lifts.',
        displayOrder: 10,
      },
    ]);
    await t.db
      .insert(productCategories)
      .values([21, 23, 22].map((n) => ({ productId: u(1), categoryId: u(n) })));
    await t.db
      .insert(productAudiences)
      .values([31, 32, 33].map((n) => ({ productId: u(1), audienceId: u(n) })));
    await t.db
      .insert(productPhases)
      .values([42, 41, 43].map((n) => ({ productId: u(1), phaseId: u(n) })));
    await t.db
      .insert(productTrades)
      .values([44, 45].map((n) => ({ productId: u(1), tradeId: u(n) })));

    const res = await get(detailApp(), '/api/products/cam');
    expect(res.status).toBe(200);
    const body = ProductDetailSchema.parse(await res.json());
    expect(body.categories.map((c) => c.slug)).toEqual(['docs', 'field', 'minted']);
    expect(body.audiences.map((a) => a.slug)).toEqual(['cm', 'foreman', 'specialty']);
    expect(body.phases.map((p) => p.slug)).toEqual(['precon', 'construction', 'closeout']);
    expect(body.trades.map((tr) => tr.slug)).toEqual(['crane', 'roofing']);
    expect(body.phases[0]).toEqual({ id: u(43), slug: 'precon', name: 'Pre-Construction' });
  });

  it('orders "How teams use it": audiences by name, phases by lifecycle, points as stored', async () => {
    await t.db.insert(taxonomyPhases).values([
      { id: u(41), slug: 'design', name: 'Design', displayOrder: 20 },
      { id: u(42), slug: 'construction', name: 'Construction', displayOrder: 40 },
      { id: u(43), slug: 'closeout-operations', name: 'Closeout & Operations', displayOrder: 50 },
    ]);
    await seedProduct(u(1), 'cam', 'Cam', {
      usefulness: {
        audiences: [
          { slug: 'specialty', name: 'Specialty Contracting', points: ['s1'] },
          { slug: 'foreman', name: 'Foreman / Field Supervisor', points: ['f2', 'f1'] },
          { slug: 'gc', name: 'General Contracting', points: ['g1'] },
        ],
        phases: [
          { slug: 'closeout-operations', name: 'Closeout & Operations', points: ['c1'] },
          { slug: 'design', name: 'Design', points: ['d2', 'd1'] },
          { slug: 'construction', name: 'Construction', points: ['k1'] },
        ],
      },
    });

    const res = await get(detailApp(), '/api/products/cam');
    expect(res.status).toBe(200);
    const { usefulness } = ProductDetailSchema.parse(await res.json());
    expect(usefulness!.audiences.map((a) => a.slug)).toEqual(['foreman', 'gc', 'specialty']);
    expect(usefulness!.phases.map((p) => p.slug)).toEqual([
      'design',
      'construction',
      'closeout-operations',
    ]);
    expect(usefulness!.audiences[0]!.points).toEqual(['f2', 'f1']);
    expect(usefulness!.phases[0]!.points).toEqual(['d2', 'd1']);
  });

  // AECI-1316: the page labels vendor-written "How teams use it" from this field.
  it('reads usefulness_source through: vendor when the vendor wrote it, null for AECi copy', async () => {
    const block = { audiences: [], phases: [{ slug: 'design', name: 'Design', points: ['d1'] }] };
    await seedProduct(u(1), 'cam', 'Cam', { usefulness: block, usefulnessSource: 'vendor' });
    await seedProduct(u(2), 'dex', 'Dex', { usefulness: block });

    const vendorBody = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/cam')).json(),
    );
    expect(vendorBody.usefulness_source).toBe('vendor');
    const aeciBody = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/dex')).json(),
    );
    expect(aeciBody.usefulness_source).toBeNull();
  });

  it('carries connector_kind on the detail payload (AECI-2036)', async () => {
    await seedProduct(u(1), 'agave', 'Agave', {
      productRole: 'hybrid',
      connectorKind: 'integration_platform',
    });
    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/agave')).json(),
    );
    expect(body.connector_kind).toBe('integration_platform');
  });

  it('hydrates detail: taxonomy + both integration sides + approved reviews only', async () => {
    await seedProduct(u(1), 'revit', 'Revit', { reviewCount: 5, ratingOverallAvg: 4.2 });
    await seedProduct(u(2), 'navisworks', 'Navisworks');
    await t.db
      .insert(taxonomyCategories)
      .values({ id: u(21), slug: 'bim', name: 'BIM', displayOrder: 10 });
    await t.db
      .insert(taxonomyAudiences)
      .values({ id: u(31), slug: 'arch', name: 'Architecture', displayOrder: 10 });
    await t.db
      .insert(taxonomyPhases)
      .values({ id: u(41), slug: 'design', name: 'Design', displayOrder: 20 });
    await t.db.insert(taxonomyTrades).values({
      id: u(42),
      slug: 'electrical',
      name: 'Electrical',
      description: 'Power distribution.',
      displayOrder: 10,
    });
    await t.db.insert(productCategories).values({ productId: u(1), categoryId: u(21) });
    await t.db.insert(productAudiences).values({ productId: u(1), audienceId: u(31) });
    await t.db.insert(productPhases).values({ productId: u(1), phaseId: u(41) });
    await t.db.insert(productTrades).values({ productId: u(1), tradeId: u(42) });
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2), mechanismKind: 'native' });
    await t.db.insert(reviews).values([
      {
        id: u(61),
        productId: u(1),
        ratingOverall: 5,
        ratingOnboarding: 4,
        title: 'Great',
        body: 'Yes',
        status: 'approved',
      },
      {
        id: u(62),
        productId: u(1),
        ratingOverall: 1,
        ratingOnboarding: 1,
        title: 'Pending',
        body: 'No',
        status: 'pending',
      },
    ]);

    const res = await get(detailApp(), '/api/products/revit');
    expect(res.status).toBe(200);
    const detail = ProductDetailSchema.parse(await res.json());
    expect(detail.categories.map((c) => c.slug)).toEqual(['bim']);
    expect(detail.audiences.map((a) => a.slug)).toEqual(['arch']);
    expect(detail.phases.map((p) => p.slug)).toEqual(['design']);
    expect(detail.trades.map((x) => x.slug)).toEqual(['electrical']);
    expect(detail.integrations_as_source.map((i) => i.id)).toEqual([u(51)]);
    // ≥5 approved reviews → averages visible; only the approved review is embedded.
    expect(detail.rating_overall_avg).toBe(4.2);
    expect(detail.reviews.map((r) => r.id)).toEqual([u(61)]);
  });

  it('returns trades: [] for an untagged horizontal platform (the sparse default, §5.5a)', async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await t.db.insert(taxonomyTrades).values({
      id: u(42),
      slug: 'electrical',
      name: 'Electrical',
      description: 'Power distribution.',
      displayOrder: 10,
    });

    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    expect(detail.trades).toEqual([]);
  });

  it('hydrates integrations_as_connector for a powered-by product (Stage 1.5 Addendum B)', async () => {
    await seedProduct(u(1), 'agave-erp-sync', 'Agave ERP Sync', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    // The connector is the mechanism, NOT an endpoint of the edge.
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(2),
      targetProductId: u(3),
      mechanismKind: 'marketplace-app',
      poweredByProductId: u(1),
    });

    const connector = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/agave-erp-sync')).json(),
    );
    // The powered edge lands in the connector bucket with both endpoints hydrated…
    expect(connector.integrations_as_connector.map((i) => i.id)).toEqual([u(51)]);
    expect(connector.integrations_as_connector[0]?.source.slug).toBe('procore');
    expect(connector.integrations_as_connector[0]?.target.slug).toBe('sage-intacct');
    // …and NOT in the endpoint buckets (the connector terminates neither side).
    expect(connector.integrations_as_source).toEqual([]);
    expect(connector.integrations_as_target).toEqual([]);

    // The endpoints see the edge only as an endpoint edge — their connector
    // bucket stays empty.
    const endpoint = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    expect(endpoint.integrations_as_source.map((i) => i.id)).toEqual([u(51)]);
    expect(endpoint.integrations_as_connector).toEqual([]);
  });

  it('unions connector-evidenced pairs into integrations_as_connector (AECI-721)', async () => {
    await seedProduct(u(1), 'agave-erp-sync', 'Agave ERP Sync', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    // Still-in-`integrations` powered edge (the pre-migration shape)…
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(2),
      targetProductId: u(3),
      mechanismKind: 'marketplace-app',
      poweredByProductId: u(1),
    });
    // …and one that has already MOVED to the delivered tier's other table. Both
    // must render in the same bucket: which table an edge lives in is a storage
    // question the connector's hub has no stake in.
    const [a, b] = [u(2), u(3)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(52),
      connectorProductId: u(1),
      productAId: a!,
      productBId: b!,
      direction: 'b_to_a',
      mechanismName: 'Agave ERP Sync',
    });

    const connector = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/agave-erp-sync')).json(),
    );
    expect(connector.integrations_as_connector.map((i) => i.id).sort()).toEqual(
      [u(51), u(52)].sort(),
    );

    const evidenced = connector.integrations_as_connector.find((i) => i.id === u(52));
    // `via` is the discriminant, and `mechanism_kind` is null BY CONSTRUCTION —
    // `connector_evidenced_pairs` has no such column, so a synthesised kind here
    // would be an invention.
    expect(evidenced?.via?.slug).toBe('agave-erp-sync');
    expect(evidenced?.mechanism_kind).toBeNull();
    // `b_to_a` is the one direction that swaps the canonical endpoints back —
    // exactly the information canonicalisation would otherwise discard.
    expect(evidenced?.source.id).toBe(b);
    expect(evidenced?.target.id).toBe(a);
    // Post-swap frame — see `orientEvidencedPair` (AECI-921).
    expect(evidenced?.direction).toBe('a_to_b');

    // The still-direct edge keeps `via: null`, so the two are distinguishable.
    expect(connector.integrations_as_connector.find((i) => i.id === u(51))?.via).toBeNull();
  });

  it('unions connector-evidenced pairs into the ENDPOINT buckets, oriented (AECI-713)', async () => {
    // The counterpart AECI-721 left out: it unioned the delivered tier into the
    // CONNECTOR's bucket but not into either endpoint's, so every migrated edge
    // vanished from both endpoints' Integrations tables while `integration_count`
    // kept counting it. §13.5's invariant is "regardless of which table holds them".
    await seedProduct(u(1), 'agave-erp-sync', 'Agave ERP Sync', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    const [a, b] = [u(2), u(3)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(52),
      connectorProductId: u(1),
      productAId: a!,
      productBId: b!,
      // `b_to_a`: the oriented source is B, so the row files into the SOURCE bucket
      // of whichever product B is — not of A, which is what bucketing on the
      // matched relation rather than on the orientation would have done.
      direction: 'b_to_a',
      mechanismName: 'Agave ERP Sync',
    });

    const bSlug = b === u(2) ? 'procore' : 'sage-intacct';
    const aSlug = bSlug === 'procore' ? 'sage-intacct' : 'procore';

    const fromB = ProductDetailSchema.parse(
      await (await get(detailApp(), `/api/products/${bSlug}`)).json(),
    );
    expect(fromB.integrations_as_source.map((i) => i.id)).toEqual([u(52)]);
    expect(fromB.integrations_as_target).toEqual([]);
    const rowB = fromB.integrations_as_source[0];
    expect(rowB?.via?.slug).toBe('agave-erp-sync');
    expect(rowB?.mechanism_kind).toBeNull();
    expect(rowB?.powered_by_product).toBeNull();
    expect(rowB?.context_direction).toBe('outbound');

    const fromA = ProductDetailSchema.parse(
      await (await get(detailApp(), `/api/products/${aSlug}`)).json(),
    );
    expect(fromA.integrations_as_target.map((i) => i.id)).toEqual([u(52)]);
    expect(fromA.integrations_as_source).toEqual([]);
    expect(fromA.integrations_as_target[0]?.context_direction).toBe('inbound');
  });

  it('frames an evidenced pair’s CLAIM direction in the canonical A/B frame, not the oriented one (AECI-713)', async () => {
    // The trap: `direction` and `claims.direction` are both A/B-relative, but the
    // rendered row is oriented, and on `b_to_a` those two frames are mirrored. Read
    // naively, a claim that flows A→B renders as outbound from A's page and
    // outbound from B's — the same arrow twice, pointing opposite ways in fact.
    await seedProduct(u(1), 'agave-erp-sync', 'Agave ERP Sync', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    const [a, b] = [u(2), u(3)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(52),
      connectorProductId: u(1),
      productAId: a!,
      productBId: b!,
      // Stored direction NULL, so the claim is the only signal — the §3.2 shape.
      direction: 'b_to_a',
    });
    await t.db
      .insert(taxonomyDataObjects)
      .values({ id: u(71), slug: 'drawings', name: 'Drawings' });
    await t.db.insert(claims).values({
      id: u(81),
      connectorEvidencedPairId: u(52),
      dataObjectId: u(71),
      direction: 'a_to_b', // flows A → B
    });

    const bSlug = b === u(2) ? 'procore' : 'sage-intacct';
    const aSlug = bSlug === 'procore' ? 'sage-intacct' : 'procore';

    // A is the origin of the flow, whichever way the row happens to be oriented.
    const fromA = ProductDetailSchema.parse(
      await (await get(detailApp(), `/api/products/${aSlug}`)).json(),
    );
    expect(fromA.integrations_as_target[0]?.context_direction).toBe('outbound');
    const fromB = ProductDetailSchema.parse(
      await (await get(detailApp(), `/api/products/${bSlug}`)).json(),
    );
    expect(fromB.integrations_as_source[0]?.context_direction).toBe('inbound');
  });

  it('hydrates powered_by_product on the endpoint embed (§13.4(1))', async () => {
    // The split key for a row that has NOT moved. Convention A is the population
    // that survives the migration: `powered_by` equal to one of the row's own
    // endpoints, which §13.2(a) keeps in the DIRECT lane.
    await seedProduct(u(1), 'aquifer', 'Aquifer', { productRole: 'connector' });
    await seedProduct(u(2), 'adp-workforce-now', 'ADP Workforce Now');
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(2),
      targetProductId: u(1),
      mechanismKind: 'iPaaS',
      poweredByProductId: u(1),
    });

    const endpoint = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/adp-workforce-now')).json(),
    );
    const row = endpoint.integrations_as_source[0];
    expect(row?.powered_by_product?.slug).toBe('aquifer');
    // Never both — `via` belongs to the other table (§13.4(1)).
    expect(row?.via).toBeNull();
  });

  it('sends a Convention-A self-referential edge in the powered bucket too (§13.4(2), AECI-2051)', async () => {
    // Review-side Convention A stores "product X ships a connector on platform C"
    // as ONE edge whose `powered_by` IS one of its own endpoints (Aquifer, Kroo).
    // §13.4(2) keeps the payload raw: the edge is in `integrations_as_target` AND
    // in `integrations_as_connector` on C's own page. The web layer drops it from
    // the powered section, and reads the raw list for the hero line, the meta
    // description and the section's hide rule. A filter here blanks all three.
    await seedProduct(u(1), 'aquifer', 'Aquifer', { productRole: 'connector' });
    await seedProduct(u(2), 'adp-workforce-now', 'ADP Workforce Now');
    await seedProduct(u(3), 'procore', 'Procore');
    await seedProduct(u(4), 'sage-intacct', 'Sage Intacct');
    await t.db.insert(integrations).values([
      {
        id: u(51),
        sourceProductId: u(2),
        targetProductId: u(1),
        mechanismKind: 'iPaaS',
        poweredByProductId: u(1), // the connector is also the TARGET
      },
      {
        id: u(53),
        sourceProductId: u(1),
        targetProductId: u(3),
        mechanismKind: 'iPaaS',
        poweredByProductId: u(1), // the connector is also the SOURCE
      },
      {
        // A third-party pair: the connector is neither endpoint.
        id: u(54),
        sourceProductId: u(3),
        targetProductId: u(4),
        mechanismKind: 'iPaaS',
        poweredByProductId: u(1),
      },
    ]);

    const connector = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/aquifer')).json(),
    );
    // The endpoint lane, where §13.2(a) keeps the self-references direct.
    expect(connector.integrations_as_target.map((i) => i.id)).toEqual([u(51)]);
    expect(connector.integrations_as_source.map((i) => i.id)).toEqual([u(53)]);
    // The raw powered list: both self-references and the third-party pair, once each.
    expect(connector.integrations_as_connector.map((i) => i.id).sort()).toEqual([
      u(51),
      u(53),
      u(54),
    ]);
    const self = connector.integrations_as_connector.find((i) => i.id === u(51));
    expect(self?.source.slug).toBe('adp-workforce-now');
    expect(self?.target.slug).toBe('aquifer');
  });

  it('derives the table Direction from claims when the row direction is null (§3.2 — regression: table matched "–" while the pair page said "Syncs both ways")', async () => {
    await seedProduct(u(1), 'egnyte', 'Egnyte'); // context product (integration source)
    await seedProduct(u(2), 'procore', 'Procore'); // the other endpoint (target)
    // The reported bug's shape: a mechanism row with NO stored direction column...
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    await t.db.insert(taxonomyDataObjects).values([
      { id: u(71), slug: 'drawings', name: 'Drawings' },
      { id: u(72), slug: 'rfis', name: 'RFIs' },
    ]);
    // ...but whose data_object claims all flow both ways (what the pair page reads).
    await t.db.insert(claims).values([
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'both' },
      { id: u(82), integrationId: u(51), dataObjectId: u(72), direction: 'both' },
    ]);

    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/egnyte')).json(),
    );
    const row = detail.integrations_as_source[0];
    // Stored row direction is still null (unchanged — the mapper never rewrites it)...
    expect(row?.direction).toBeNull();
    // ...but the effective, claims-aware context direction is 'both' — so the
    // table now shows the same ⇄ the pair page does, not an em-dash.
    expect(row?.context_direction).toBe('both');
  });

  it('carries the distinct data_object slugs on BOTH delivered-tier arms (AECI-711)', async () => {
    await seedProduct(u(1), 'egnyte', 'Egnyte');
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'agave-erp-sync', 'Agave ERP Sync', { productRole: 'connector' });
    await seedProduct(u(4), 'sage-intacct', 'Sage Intacct');
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    const [a, b] = [u(1), u(4)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(52),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
      direction: 'both',
      mechanismName: 'Agave ERP Sync',
    });
    await t.db.insert(taxonomyDataObjects).values([
      { id: u(71), slug: 'drawings', name: 'Drawings' },
      { id: u(72), slug: 'rfis', name: 'RFIs' },
    ]);
    await t.db.insert(claims).values([
      // The same object in two directions counts once (the AECI-1042 rule).
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' },
      { id: u(82), integrationId: u(51), dataObjectId: u(71), direction: 'b_to_a' },
      { id: u(83), integrationId: u(51), dataObjectId: u(72), direction: 'a_to_b' },
      { id: u(84), connectorEvidencedPairId: u(52), dataObjectId: u(72), direction: 'both' },
    ]);

    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/egnyte')).json(),
    );
    const all = [...detail.integrations_as_source, ...detail.integrations_as_target];
    const direct = all.find((i) => i.id === u(51));
    const evidenced = all.find((i) => i.id === u(52));
    expect([...(direct?.data_object_slugs ?? [])].sort()).toEqual(['drawings', 'rfis']);
    expect(evidenced?.data_object_slugs).toEqual(['rfis']);
  });

  it('serialises data_object_slugs as [] for an edge with no claims (AECI-711)', async () => {
    await seedProduct(u(1), 'egnyte', 'Egnyte');
    await seedProduct(u(2), 'procore', 'Procore');
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    const body = (await (await get(detailApp(), '/api/products/egnyte')).json()) as {
      integrations_as_source: Array<{ data_object_slugs: unknown }>;
    };
    expect(body.integrations_as_source[0]?.data_object_slugs).toEqual([]);
  });

  it('carries data_object_slugs on BOTH arms of integrations_as_connector (AECI-1080)', async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await seedProduct(u(2), 'sage-intacct', 'Sage Intacct');
    await seedProduct(u(3), 'agave-erp-sync', 'Agave ERP Sync', { productRole: 'connector' });
    await seedProduct(u(4), 'acumatica', 'Acumatica');
    await seedProduct(u(5), 'fieldwire', 'Fieldwire');
    // integrations arm: a third-party edge this connector powers.
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(1),
      targetProductId: u(2),
      mechanismKind: 'iPaaS',
      poweredByProductId: u(3),
    });
    // connector_evidenced_pairs arm, one with claims and one without.
    const [a, b] = [u(1), u(4)].sort();
    const [c, d] = [u(1), u(5)].sort();
    await t.db.insert(connectorEvidencedPairs).values([
      { id: u(52), connectorProductId: u(3), productAId: a!, productBId: b!, direction: 'b_to_a' },
      { id: u(53), connectorProductId: u(3), productAId: c!, productBId: d!, direction: null },
    ]);
    await t.db.insert(taxonomyDataObjects).values([
      { id: u(71), slug: 'drawings', name: 'Drawings' },
      { id: u(72), slug: 'rfis', name: 'RFIs' },
    ]);
    await t.db.insert(claims).values([
      // The same object in two directions counts once (the AECI-1042 rule).
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' },
      { id: u(82), integrationId: u(51), dataObjectId: u(71), direction: 'b_to_a' },
      { id: u(83), integrationId: u(51), dataObjectId: u(72), direction: 'a_to_b' },
      { id: u(84), connectorEvidencedPairId: u(52), dataObjectId: u(72), direction: 'a_to_b' },
    ]);

    const connector = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/agave-erp-sync')).json(),
    );
    const byId = (id: string) => connector.integrations_as_connector.find((i) => i.id === id);
    expect([...(byId(u(51))?.data_object_slugs ?? [])].sort()).toEqual(['drawings', 'rfis']);
    // A swapped (b_to_a) pair keeps its objects: an object has no orientation.
    expect(byId(u(52))?.data_object_slugs).toEqual(['rfis']);
    expect(byId(u(53))?.data_object_slugs).toEqual([]);
  });

  it("states a powered row's direction from its public flows, as the pair page does (QA pass on AECI-2035)", async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await seedProduct(u(2), 'sage-intacct', 'Sage Intacct');
    await seedProduct(u(3), 'agave-erp-sync', 'Agave ERP Sync', { productRole: 'connector' });
    await seedProduct(u(4), 'acumatica', 'Acumatica');
    await seedProduct(u(5), 'fieldwire', 'Fieldwire');
    // integrations arm: stored one way, but its flows run both ways.
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(1),
      targetProductId: u(2),
      mechanismKind: 'iPaaS',
      direction: 'a_to_b',
      poweredByProductId: u(3),
    });
    const [a, b] = [u(1), u(4)].sort();
    const [c, d] = [u(1), u(5)].sort();
    await t.db.insert(connectorEvidencedPairs).values([
      // Stored B to A, so the item is oriented with B as its source. Its one flow is
      // framed A to B, so it runs INTO the oriented source.
      { id: u(52), connectorProductId: u(3), productAId: a!, productBId: b!, direction: 'b_to_a' },
      // No flow: the stored direction stands.
      { id: u(53), connectorProductId: u(3), productAId: c!, productBId: d!, direction: 'a_to_b' },
    ]);
    await t.db.insert(taxonomyDataObjects).values([
      { id: u(71), slug: 'drawings', name: 'Drawings' },
      { id: u(72), slug: 'rfis', name: 'RFIs' },
    ]);
    await t.db.insert(claims).values([
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' },
      { id: u(82), integrationId: u(51), dataObjectId: u(72), direction: 'b_to_a' },
      { id: u(84), connectorEvidencedPairId: u(52), dataObjectId: u(72), direction: 'a_to_b' },
    ]);

    const body = (await (await get(detailApp(), '/api/products/agave-erp-sync')).json()) as {
      integrations_as_connector: Record<string, unknown>[];
    };
    // The removed field is not on the wire.
    expect(body.integrations_as_connector[0]).not.toHaveProperty('endpoint_categories');
    const connector = ProductDetailSchema.parse(body);
    const byId = (id: string) => connector.integrations_as_connector.find((i) => i.id === id);
    expect(byId(u(51))?.direction).toBe('both');
    expect(byId(u(52))?.source.id).toBe(b);
    expect(byId(u(52))?.direction).toBe('b_to_a');
    expect(byId(u(53))?.direction).toBe('a_to_b');
    // The endpoint row on Procore's page says the same of the same pair.
    const procore = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    const fromProcore = [...procore.integrations_as_source, ...procore.integrations_as_target];
    expect(fromProcore.find((i) => i.id === u(51))?.context_direction).toBe('both');

    // The connector wheel's marks: every endpoint its rows reach, and itself.
    expect(new Set(connector.wheel_marks?.map((m) => m.product_id))).toEqual(
      new Set([u(1), u(2), u(3), u(4), u(5)]),
    );
  });

  it('frames a one-way claim relative to the page product (outbound from source, inbound from target)', async () => {
    await seedProduct(u(1), 'egnyte', 'Egnyte');
    await seedProduct(u(2), 'procore', 'Procore');
    // source=egnyte, target=procore; a_to_b flows source→target.
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    await t.db
      .insert(taxonomyDataObjects)
      .values({ id: u(71), slug: 'drawings', name: 'Drawings' });
    await t.db
      .insert(claims)
      .values({ id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' });

    // Viewed from egnyte (the source) → outbound.
    const fromSource = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/egnyte')).json(),
    );
    expect(fromSource.integrations_as_source[0]?.context_direction).toBe('outbound');

    // Viewed from procore (the target) → inbound (the mirror), same claim.
    const fromTarget = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    expect(fromTarget.integrations_as_target[0]?.context_direction).toBe('inbound');
  });

  // §4.3: once every voting vendor denies a flow, it must stop steering the
  // table's arrow — otherwise the table keeps asserting a direction the pair
  // page has already struck through (the §7.1 drift bug, in the other direction).
  it('drops a refuted claim from the effective context direction', async () => {
    await seedProduct(u(1), 'egnyte', 'Egnyte');
    await seedProduct(u(2), 'procore', 'Procore');
    await t.db.insert(vendors).values({ id: u(91), companyName: 'Acme', slug: 'acme' });
    // Stored direction null, so the claims are the only signal.
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    await t.db.insert(taxonomyDataObjects).values([
      { id: u(71), slug: 'drawings', name: 'Drawings' },
      { id: u(72), slug: 'rfis', name: 'RFIs' },
    ]);
    await t.db.insert(claims).values([
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' },
      { id: u(82), integrationId: u(51), dataObjectId: u(72), direction: 'b_to_a' },
    ]);
    // The b_to_a claim is denied by the only vendor that voted on it. Without
    // the filter the two opposing claims would aggregate to 'both'.
    await t.db.insert(attestations).values({
      id: u(85),
      claimId: u(82),
      source: 'vendor_a',
      asserted: false,
      attestedByVendorId: u(91),
    });

    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/egnyte')).json(),
    );
    expect(detail.integrations_as_source[0]?.context_direction).toBe('outbound');
    // AECI-1140: the refuted claim leaves the depth axis too, as on the pair page.
    expect(detail.integrations_as_source[0]?.data_object_slugs).toEqual(['drawings']);
  });

  it('falls back to the stored row direction when every claim is refuted', async () => {
    await seedProduct(u(1), 'egnyte', 'Egnyte');
    await seedProduct(u(2), 'procore', 'Procore');
    await t.db.insert(vendors).values({ id: u(91), companyName: 'Acme', slug: 'acme' });
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(1),
      targetProductId: u(2),
      direction: 'both',
    });
    await t.db
      .insert(taxonomyDataObjects)
      .values({ id: u(71), slug: 'drawings', name: 'Drawings' });
    await t.db
      .insert(claims)
      .values({ id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' });
    await t.db.insert(attestations).values({
      id: u(85),
      claimId: u(81),
      source: 'vendor_a',
      asserted: false,
      attestedByVendorId: u(91),
    });

    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/egnyte')).json(),
    );
    // The a_to_b claim is gone, so the stored `bidirectional` wins.
    expect(detail.integrations_as_source[0]?.context_direction).toBe('both');
    expect(detail.integrations_as_source[0]?.data_object_slugs).toEqual([]);
  });

  // A retracted denial is a withdrawn assertion, not a live "no" — the claim
  // must go back to steering the arrow.
  it('ignores a retracted denial when computing the context direction', async () => {
    await seedProduct(u(1), 'egnyte', 'Egnyte');
    await seedProduct(u(2), 'procore', 'Procore');
    await t.db.insert(vendors).values({ id: u(91), companyName: 'Acme', slug: 'acme' });
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    await t.db
      .insert(taxonomyDataObjects)
      .values({ id: u(71), slug: 'drawings', name: 'Drawings' });
    await t.db
      .insert(claims)
      .values({ id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'both' });
    await t.db.insert(attestations).values({
      id: u(85),
      claimId: u(81),
      source: 'vendor_a',
      asserted: false,
      attestedByVendorId: u(91),
      retractedAt: '2026-08-14T00:00:00.000Z',
    });

    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/egnyte')).json(),
    );
    expect(detail.integrations_as_source[0]?.context_direction).toBe('both');
  });

  // AECI-1314: a vendor-added claim whose only Yes was cancelled has nobody behind
  // it. The pair page withholds it, so the product row must not count it or let it
  // steer the arrow (AECI-711: one rule for both).
  it('ignores an unbacked vendor-added claim on BOTH delivered-tier arms', async () => {
    await seedProduct(u(1), 'egnyte', 'Egnyte');
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'agave-erp-sync', 'Agave ERP Sync', { productRole: 'connector' });
    await seedProduct(u(4), 'sage-intacct', 'Sage Intacct');
    await t.db.insert(vendors).values({ id: u(91), companyName: 'Acme', slug: 'acme' });
    // Stored direction null, so the claims are the only signal.
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    const [a, b] = [u(1), u(4)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(52),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
      direction: 'a_to_b',
      mechanismName: 'Agave ERP Sync',
    });
    await t.db.insert(taxonomyDataObjects).values([
      { id: u(71), slug: 'drawings', name: 'Drawings' },
      { id: u(72), slug: 'rfis', name: 'RFIs' },
    ]);
    const vendorAdded = { origin: 'vendor', createdByVendorId: u(91) } as const;
    await t.db.insert(claims).values([
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' },
      // Without the filter these two would add RFIs and turn the arrow to 'both'.
      { id: u(82), integrationId: u(51), dataObjectId: u(72), direction: 'b_to_a', ...vendorAdded },
      {
        id: u(83),
        connectorEvidencedPairId: u(52),
        dataObjectId: u(72),
        direction: 'b_to_a',
        ...vendorAdded,
      },
    ]);
    await t.db.insert(attestations).values(
      [u(82), u(83)].map((claimId, i) => ({
        id: u(85 + i),
        claimId,
        source: 'vendor_a',
        asserted: true,
        attestedByVendorId: u(91),
        retractedAt: '2026-10-14T00:00:00.000Z',
      })),
    );

    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/egnyte')).json(),
    );
    const all = [...detail.integrations_as_source, ...detail.integrations_as_target];
    const direct = all.find((i) => i.id === u(51));
    const evidenced = all.find((i) => i.id === u(52));
    expect(direct?.data_object_slugs).toEqual(['drawings']);
    expect(direct?.context_direction).toBe('outbound');
    expect(evidenced?.data_object_slugs).toEqual([]);
  });

  it('withholds rating averages below the 5-review gate', async () => {
    await seedProduct(u(1), 'revit', 'Revit', { reviewCount: 4, ratingOverallAvg: 4.2 });
    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/revit')).json(),
    );
    expect(detail.rating_overall_avg).toBeNull();
  });

  it('404s an unknown slug', async () => {
    const res = await get(detailApp(), '/api/products/nope');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/products/:slug — partner categories, agreement, data-object names (AECI-1781)', () => {
  // Two vendor companies, so a claim can reach `confirmed` (two distinct voters).
  beforeEach(async () => {
    await t.db.insert(vendors).values([
      { id: u(91), companyName: 'Acme', slug: 'acme' },
      { id: u(92), companyName: 'Globex', slug: 'globex' },
    ]);
    await t.db.insert(taxonomyCategories).values([
      { id: u(21), slug: 'erp', name: 'ERP', displayOrder: 1 },
      { id: u(22), slug: 'accounting', name: 'accounting', displayOrder: 2 },
      { id: u(23), slug: 'field', name: 'Field Management', displayOrder: 3 },
      // No curated order: sorts last.
      { id: u(24), slug: 'bim', name: 'BIM', displayOrder: null },
    ]);
    await t.db.insert(taxonomyDataObjects).values([
      { id: u(71), slug: 'rfis', name: 'RFIs', displayOrder: 1 },
      { id: u(72), slug: 'drawings', name: 'drawings', displayOrder: 2 },
      { id: u(73), slug: 'invoices', name: 'Invoices', displayOrder: 3 },
      { id: u(74), slug: 'budgets', name: 'Budgets', displayOrder: null },
    ]);
  });

  const vote = (id: number, claimId: number, vendor: number, asserted = true) => ({
    id: u(id),
    claimId: u(claimId),
    source: vendor === 91 ? 'vendor_a' : 'vendor_b',
    asserted,
    attestedByVendorId: u(vendor),
  });

  const rows = async (slug: string) => {
    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), `/api/products/${slug}`)).json(),
    );
    const all = [...detail.integrations_as_source, ...detail.integrations_as_target];
    return (id: string) => all.find((i) => i.id === id);
  };

  it('carries all three on a direct row, in curated order, from the partner side in both buckets', async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await seedProduct(u(2), 'sage-intacct', 'Sage Intacct');
    await t.db.insert(productCategories).values([
      // The page product's own category must not leak onto the row.
      { productId: u(1), categoryId: u(23) },
      { productId: u(2), categoryId: u(21) },
      { productId: u(2), categoryId: u(22) },
      { productId: u(2), categoryId: u(24) },
    ]);
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    await t.db.insert(claims).values([
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' },
      { id: u(82), integrationId: u(51), dataObjectId: u(72), direction: 'a_to_b' },
      // The same object twice: named once.
      { id: u(83), integrationId: u(51), dataObjectId: u(71), direction: 'b_to_a' },
      { id: u(84), integrationId: u(51), dataObjectId: u(74), direction: 'a_to_b' },
    ]);
    // RFIs a_to_b confirmed by both, the others single-source: the row is single_source.
    await t.db
      .insert(attestations)
      .values([
        vote(1, 81, 91),
        vote(2, 81, 92),
        vote(3, 82, 91),
        vote(4, 83, 92),
        vote(5, 84, 91),
      ]);

    const fromSource = (await rows('procore'))(u(51));
    // Curated `display_order` first, NULLs last: not the A to Z order.
    expect(fromSource?.partner_categories).toEqual([
      { slug: 'erp', name: 'ERP' },
      { slug: 'accounting', name: 'accounting' },
      { slug: 'bim', name: 'BIM' },
    ]);
    expect(fromSource?.data_objects).toEqual([
      { slug: 'rfis', name: 'RFIs' },
      { slug: 'drawings', name: 'drawings' },
      { slug: 'budgets', name: 'Budgets' },
    ]);

    // The pair page lists the same objects in the same order (`compareClaims`).
    const pair = ProductPairResponseSchema.parse(
      await (await get(pairApp(), '/api/products/procore/integrations/sage-intacct')).json(),
    );
    const pairOrder = [...new Set(pair.mechanisms[0]!.claims.map((c) => c.data_object_slug))];
    expect(fromSource?.data_objects.map((o) => o.slug)).toEqual(pairOrder);
    expect(fromSource?.agreement).toBe('single_source');

    // From the other endpoint the partner is Procore.
    const fromTarget = (await rows('sage-intacct'))(u(51));
    expect(fromTarget?.partner_categories).toEqual([{ slug: 'field', name: 'Field Management' }]);
    expect(fromTarget?.agreement).toBe('single_source');
  });

  it('returns [] for a partner with no categories, and a null agreement with no claims', async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await seedProduct(u(2), 'bare', 'Bare');
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });

    const row = (await rows('procore'))(u(51));
    expect(row?.partner_categories).toEqual([]);
    expect(row?.data_objects).toEqual([]);
    expect(row?.agreement).toBeNull();
    expect(row?.partner_vendor_name).toBeNull();
    expect(row?.partner_vendor_slug).toBeNull();
  });

  it("names the partner's primary vendor, never the page product's (AECI-1720)", async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await seedProduct(u(2), 'sage-intacct', 'Sage Intacct');
    await t.db.insert(productVendors).values([
      { productId: u(1), vendorId: u(91), isPrimary: true },
      // A secondary vendor first in insert order: the primary still wins.
      { productId: u(2), vendorId: u(91), isPrimary: false },
      { productId: u(2), vendorId: u(92), isPrimary: true },
    ]);
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });

    expect((await rows('procore'))(u(51))?.partner_vendor_name).toBe('Globex');
    expect((await rows('sage-intacct'))(u(51))?.partner_vendor_name).toBe('Acme');
    // The same vendor's slug, for the page's `vendor:{slug}` Cache-Tag.
    expect((await rows('procore'))(u(51))?.partner_vendor_slug).toBe('globex');
    expect((await rows('sage-intacct'))(u(51))?.partner_vendor_slug).toBe('acme');
  });

  it('reads confirmed only when every claim is, and lets a conflict win', async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await seedProduct(u(2), 'sage-intacct', 'Sage Intacct');
    await seedProduct(u(3), 'acumatica', 'Acumatica');
    await t.db.insert(integrations).values([
      { id: u(51), sourceProductId: u(1), targetProductId: u(2) },
      { id: u(52), sourceProductId: u(1), targetProductId: u(3) },
    ]);
    await t.db.insert(claims).values([
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' },
      { id: u(82), integrationId: u(51), dataObjectId: u(72), direction: 'a_to_b' },
      { id: u(83), integrationId: u(52), dataObjectId: u(71), direction: 'a_to_b' },
      { id: u(84), integrationId: u(52), dataObjectId: u(72), direction: 'a_to_b' },
    ]);
    await t.db.insert(attestations).values([
      // u(51): both claims confirmed by two companies.
      vote(1, 81, 91),
      vote(2, 81, 92),
      vote(3, 82, 91),
      vote(4, 82, 92),
      // u(52): one confirmed, one where the two companies disagree.
      vote(5, 83, 91),
      vote(6, 83, 92),
      vote(7, 84, 91),
      vote(8, 84, 92, false),
    ]);

    const row = await rows('procore');
    expect(row(u(51))?.agreement).toBe('confirmed');
    expect(row(u(52))?.agreement).toBe('conflict');
  });

  it('skips a refuted claim in both the names and the agreement, as data_object_slugs does', async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await seedProduct(u(2), 'sage-intacct', 'Sage Intacct');
    await t.db
      .insert(integrations)
      .values({ id: u(51), sourceProductId: u(1), targetProductId: u(2) });
    await t.db.insert(claims).values([
      { id: u(81), integrationId: u(51), dataObjectId: u(71), direction: 'a_to_b' },
      { id: u(82), integrationId: u(51), dataObjectId: u(73), direction: 'a_to_b' },
    ]);
    // RFIs confirmed by both. Invoices denied by the only company that voted.
    await t.db
      .insert(attestations)
      .values([vote(1, 81, 91), vote(2, 81, 92), vote(3, 82, 91, false)]);

    const row = (await rows('procore'))(u(51));
    expect(row?.data_object_slugs).toEqual(['rfis']);
    expect(row?.data_objects).toEqual([{ slug: 'rfis', name: 'RFIs' }]);
    expect(row?.agreement).toBe('confirmed');
  });

  it('carries all three on a via row and on a powered_by row', async () => {
    await seedProduct(u(1), 'procore', 'Procore');
    await seedProduct(u(2), 'sage-intacct', 'Sage Intacct');
    await seedProduct(u(3), 'agave', 'Agave', { productRole: 'connector' });
    await seedProduct(u(4), 'acumatica', 'Acumatica');
    await t.db.insert(productCategories).values([
      { productId: u(2), categoryId: u(21) },
      { productId: u(4), categoryId: u(22) },
    ]);
    // Via: an evidenced pair. Procore is A, so the partner is B. `b_to_a` files the
    // row in Procore's target bucket.
    const [a, b] = [u(1), u(4)].sort();
    expect(b).toBe(u(4));
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(52),
      connectorProductId: u(3),
      productAId: a!,
      productBId: b!,
      direction: 'b_to_a',
      mechanismName: 'Agave Sync',
    });
    // Powered: an `integrations` row whose powered_by is neither endpoint.
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(2),
      targetProductId: u(1),
      mechanismKind: 'iPaaS',
      poweredByProductId: u(3),
    });
    await t.db.insert(claims).values([
      { id: u(81), integrationId: u(51), dataObjectId: u(73), direction: 'a_to_b' },
      { id: u(82), connectorEvidencedPairId: u(52), dataObjectId: u(72), direction: 'both' },
    ]);

    const row = await rows('procore');
    const powered = row(u(51));
    expect(powered?.powered_by_product?.id).toBe(u(3));
    expect(powered?.partner_categories).toEqual([{ slug: 'erp', name: 'ERP' }]);
    expect(powered?.data_objects).toEqual([{ slug: 'invoices', name: 'Invoices' }]);
    expect(powered?.agreement).toBe('unverified');

    const via = row(u(52));
    expect(via?.via?.id).toBe(u(3));
    expect(via?.partner_categories).toEqual([{ slug: 'accounting', name: 'accounting' }]);
    expect(via?.data_objects).toEqual([{ slug: 'drawings', name: 'drawings' }]);
    expect(via?.agreement).toBe('unverified');
  });

  // The other canonical slot: the page product sorts AFTER its partner, so it is
  // `product_b_id` and the partner is A (`evidencedPairsAsB`).
  it('reads the partner from slot A on a via row where the page product is B', async () => {
    await seedProduct(u(5), 'bluebeam', 'Bluebeam');
    await seedProduct(u(9), 'vista', 'Vista');
    await seedProduct(u(3), 'agave', 'Agave', { productRole: 'connector' });
    await t.db.insert(productCategories).values([
      // The page product's own category must not appear on the row.
      { productId: u(9), categoryId: u(23) },
      { productId: u(5), categoryId: u(21) },
      { productId: u(5), categoryId: u(22) },
    ]);
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(52),
      connectorProductId: u(3),
      productAId: u(5),
      productBId: u(9),
      direction: 'a_to_b',
      mechanismName: 'Agave Sync',
    });
    await t.db.insert(claims).values([
      { id: u(81), connectorEvidencedPairId: u(52), dataObjectId: u(72), direction: 'a_to_b' },
      { id: u(82), connectorEvidencedPairId: u(52), dataObjectId: u(71), direction: 'a_to_b' },
    ]);
    await t.db
      .insert(attestations)
      .values([vote(1, 81, 91), vote(2, 81, 92), vote(3, 82, 91), vote(4, 82, 92)]);

    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/vista')).json(),
    );
    // a_to_b from A (Bluebeam) files the row in Vista's target bucket.
    expect(detail.integrations_as_source).toEqual([]);
    const via = detail.integrations_as_target.find((i) => i.id === u(52));
    expect(via?.via?.id).toBe(u(3));
    expect(via?.source.id).toBe(u(5));
    expect(via?.partner_categories).toEqual([
      { slug: 'erp', name: 'ERP' },
      { slug: 'accounting', name: 'accounting' },
    ]);
    expect(via?.data_objects).toEqual([
      { slug: 'rfis', name: 'RFIs' },
      { slug: 'drawings', name: 'drawings' },
    ]);
    expect(via?.agreement).toBe('confirmed');
  });

  // No N+1: the fields ride nested relations of the one product read, so the batch
  // holds the same statements for 1 row as for 58.
  it('runs the same statements for a product with 1 integration as with 58', async () => {
    const statementsFor = async (slug: string) => {
      const prepared: string[] = [];
      const prepare = t.raw.prepare.bind(t.raw);
      const spy = vi.spyOn(t.raw, 'prepare').mockImplementation((source: string) => {
        prepared.push(source);
        return prepare(source);
      });
      const batch = vi.spyOn(t.db, 'batch');
      const res = await get(detailApp(), `/api/products/${slug}`);
      expect(res.status).toBe(200);
      expect(batch).toHaveBeenCalledTimes(1);
      const sent = batch.mock.calls[0]![0].length;
      spy.mockRestore();
      batch.mockRestore();
      return { sent, prepared: prepared.length };
    };

    await seedProduct(u(1), 'one', 'One');
    await seedProduct(u(2), 'many', 'Many');
    await seedProduct(u(3), 'partner', 'Partner');
    await t.db.insert(productCategories).values({ productId: u(3), categoryId: u(21) });
    await t.db
      .insert(integrations)
      .values({ id: u(500), sourceProductId: u(1), targetProductId: u(3) });
    for (let n = 0; n < 58; n++) {
      const partner = u(1000 + n);
      await seedProduct(partner, `p${n}`, `P${n}`);
      await t.db
        .insert(productCategories)
        .values({ productId: partner, categoryId: u(21 + (n % 3)) });
      await t.db
        .insert(integrations)
        .values({ id: u(2000 + n), sourceProductId: u(2), targetProductId: partner });
      await t.db.insert(claims).values({
        id: u(3000 + n),
        integrationId: u(2000 + n),
        dataObjectId: u(71),
        direction: 'a_to_b',
      });
    }

    const one = await statementsFor('one');
    const many = await statementsFor('many');
    expect(many).toEqual(one);
    // The response really carries the 58 rows, each with its partner's category.
    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/many')).json(),
    );
    expect(detail.integrations_as_source).toHaveLength(58);
    expect(detail.integrations_as_source.every((r) => r.partner_categories.length === 1)).toBe(
      true,
    );
    expect(detail.integrations_as_source.every((r) => r.data_objects.length === 1)).toBe(true);
  });
});

describe('GET /api/products/:slug — related products', () => {
  beforeEach(async () => {
    await t.db.insert(taxonomyCategories).values([
      { id: u(21), slug: 'field', name: 'Field Management', displayOrder: 1 },
      { id: u(22), slug: 'docs', name: 'Document Management', displayOrder: 2 },
      { id: u(23), slug: 'other', name: 'Other', displayOrder: 3 },
    ]);
    const at = (day: number) => `2026-09-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    await seedProduct(u(1), 'page', 'Page', { createdAt: at(1) });
    // Eight products share a category with the page product. Two share BOTH,
    // and must still appear once. Names mix case on purpose: a BINARY order would
    // put every capital first. u(4) and u(5) tie under NOCASE, so `id ASC` decides
    // them. Timestamps rise with the id, so a newest-first order would differ.
    const names: Record<number, string> = {
      2: 'delta',
      3: 'Alpha',
      4: 'beta',
      5: 'Beta',
      6: 'Gamma',
      7: 'eSUB',
      8: 'Zeta',
      9: 'charlie',
    };
    // The other sortable fields are scrambled, so no order on one of them, either
    // way, gives the expected six (a sort by integration count passed before).
    const scrambled: Record<number, [number, number, number, number]> = {
      // n: [integrationCount, reviewCount, ratingOverallAvg, updatedAt day]
      2: [5, 2, 3, 7],
      3: [1, 6, 1, 2],
      4: [9, 1, 5, 9],
      5: [3, 8, 2, 3],
      6: [7, 4, 4, 5],
      7: [2, 7, 2, 8],
      8: [8, 3, 5, 4],
      9: [4, 5, 4, 6],
    };
    for (let n = 2; n <= 9; n++) {
      const [integrationCount, reviewCount, ratingOverallAvg, updated] = scrambled[n]!;
      await seedProduct(u(n), `p${n}`, names[n]!, {
        createdAt: at(n),
        updatedAt: at(updated),
        integrationCount,
        reviewCount,
        ratingOverallAvg,
      });
    }
    await seedProduct(u(10), 'elsewhere', 'Elsewhere', { createdAt: at(20) });
    await seedProduct(u(11), 'bare', 'Bare', { createdAt: at(21) });
    await t.db
      .insert(productCategories)
      .values([
        { productId: u(1), categoryId: u(21) },
        { productId: u(1), categoryId: u(22) },
        ...[2, 3, 4, 5, 6].map((n) => ({ productId: u(n), categoryId: u(21) })),
        ...[2, 7, 8, 9].map((n) => ({ productId: u(n), categoryId: u(22) })),
        { productId: u(10), categoryId: u(23) },
      ]);
  });

  const related = async (slug: string) =>
    ProductDetailSchema.parse(await (await get(detailApp(), `/api/products/${slug}`)).json())
      .related_products;

  it('lists the first 6 sharing a category, A to Z by name whatever the case, id breaking ties, self excluded', async () => {
    expect((await related('page')).map((p) => p.id)).toEqual([u(3), u(4), u(5), u(9), u(2), u(7)]);
  });

  it('is empty for a product with no category', async () => {
    expect(await related('bare')).toEqual([]);
  });

  it('never lists a product that shares no category', async () => {
    expect((await related('elsewhere')).map((p) => p.id)).toEqual([]);
  });
});

describe('GET /api/products/:slug — one D1 round trip (AECI-1507)', () => {
  it('runs every read inside a single db.batch', async () => {
    await seedProduct(u(1), 'revit', 'Revit');
    // Every statement better-sqlite3 prepares OUTSIDE the batch shim is a second
    // round trip in production.
    let inBatch = false;
    const outside: string[] = [];
    const prepare = t.raw.prepare.bind(t.raw);
    vi.spyOn(t.raw, 'prepare').mockImplementation((source: string) => {
      if (!inBatch) outside.push(source);
      return prepare(source);
    });
    const runBatch = t.db.batch.bind(t.db);
    const batch = vi.spyOn(t.db, 'batch').mockImplementation(async (stmts) => {
      inBatch = true;
      try {
        return await runBatch(stmts);
      } finally {
        inBatch = false;
      }
    });

    const res = await get(detailApp(), '/api/products/revit');
    expect(res.status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(outside).toEqual([]);
  });

  it('404s an unknown slug from the batch result', async () => {
    const batch = vi.spyOn(t.db, 'batch');
    const res = await get(detailApp(), '/api/products/nope');
    expect(res.status).toBe(404);
    expect(batch).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/products/:slug — extensions (AECI-710 / §13.3b)', () => {
  // Revit hosts two add-ins; `augmenta` is also built within a second host so
  // the extension side carries more than one row. Names are mixed-case on
  // purpose: the sort is `textAsc`, so case must not decide the order.
  beforeEach(async () => {
    await seedVendor(u(90), 'autodesk', 'Autodesk');
    await seedProduct(u(1), 'revit', 'Revit', { integrationCount: 0 });
    await t.db.insert(productVendors).values({ productId: u(1), vendorId: u(90), isPrimary: true });
    await seedProduct(u(2), 'ideatura', 'ideatura');
    await seedProduct(u(3), 'augmenta', 'Augmenta');
    await seedProduct(u(4), 'forma', 'Forma');
    await seedProduct(u(5), 'unrelated', 'Unrelated');
    await t.db.insert(productExtensions).values([
      { productId: u(2), hostProductId: u(1) },
      { productId: u(3), hostProductId: u(1) },
      { productId: u(3), hostProductId: u(4) },
    ]);
  });

  it('lists the products built within a host, sorted case-insensitively by name', async () => {
    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/revit')).json(),
    );
    expect(detail.extensions.map((p) => p.slug)).toEqual(['augmenta', 'ideatura']);
    expect(detail.extension_of).toEqual([]);
  });

  // AECI-2343 (`STAGE_1_5_SPEC.md` §14.3): a module row is not an extension. Unscoped,
  // it would render as "Built within" on both pages.
  it('leaves a module row out of both extension lists', async () => {
    await t.db
      .insert(productExtensions)
      .values({ productId: u(5), hostProductId: u(1), kind: 'module' });
    const host = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/revit')).json(),
    );
    expect(host.extensions.map((p) => p.slug)).toEqual(['augmenta', 'ideatura']);
    const module = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/unrelated')).json(),
    );
    expect(module.extension_of).toEqual([]);
  });

  it('lists the hosts an extension is built within, as full list rows', async () => {
    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/augmenta')).json(),
    );
    expect(detail.extension_of.map((p) => p.slug)).toEqual(['forma', 'revit']);
    expect(detail.extension_of.find((p) => p.slug === 'revit')?.vendor?.slug).toBe('autodesk');
    expect(detail.extensions).toEqual([]);
  });

  it('never enters the integration lists or the integration count', async () => {
    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/revit')).json(),
    );
    expect(detail.integration_count).toBe(0);
    expect(detail.integrations_as_source).toEqual([]);
    expect(detail.integrations_as_target).toEqual([]);
    expect(detail.integrations_as_connector).toEqual([]);
  });

  it('is empty in both directions for a product with no extension rows', async () => {
    const detail = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/unrelated')).json(),
    );
    expect(detail.extension_of).toEqual([]);
    expect(detail.extensions).toEqual([]);
  });
});

describe('GET /api/products/:slug — field captions (AECI-1614)', () => {
  const EDITED = '2026-06-01T00:00:00.000Z';
  const ENDED = '2026-09-01T00:00:00.000Z';
  const read = async (slug = 'revit') => {
    const text = await (await get(detailApp(), `/api/products/${slug}`)).text();
    return { text, body: ProductDetailSchema.parse(JSON.parse(text)) };
  };
  async function seedOwned(extra: Partial<typeof products.$inferInsert> = {}) {
    await seedVendor(u(90), 'acme', 'Acme');
    await seedProduct(u(1), 'revit', 'Revit', { description: 'Text', ...extra });
    await t.db.insert(productVendors).values({ productId: u(1), vendorId: u(90), isPrimary: true });
  }

  it('shows no caption without a vendor write, even on a vendor-maintained product', async () => {
    await seedOwned({ maintainedBy: 'vendor', lastReviewedAt: EDITED });
    const { body } = await read();
    expect(body.captions).toEqual({
      description: null,
      profile: null,
      usefulness: null,
      managed: null,
      data_objects: null,
      corrections: [],
    });
  });

  it('renders "updated" and "until" from the stamps and the mirror', async () => {
    await seedOwned({
      descriptionEditedAt: EDITED,
      managedEditedAt: EDITED,
      managedEndedAt: ENDED,
    });
    const { body, text } = await read();
    expect(body.captions?.description).toEqual({
      form: 'updated',
      vendor_names: ['Acme'],
      date: EDITED,
    });
    expect(body.captions?.managed).toEqual({ form: 'until', vendor_names: ['Acme'], date: ENDED });
    // The raw mirror and stamps never leave the mapper.
    expect(text).not.toMatch(/managed_ended_at|managedEndedAt|EditedAt|edited_at|planEndedAt/);
  });

  // AECI-2198: the description group holds the summary too.
  it('captions the description group for a summary with no description', async () => {
    await seedOwned({
      description: null,
      summary: 'One line.',
      descriptionEditedAt: EDITED,
    });
    const { body } = await read();
    expect(body.description).toBeNull();
    expect(body.summary).toBe('One line.');
    expect(body.captions?.description).toEqual({
      form: 'updated',
      vendor_names: ['Acme'],
      date: EDITED,
    });
  });

  it('reads a NULL summary through as null', async () => {
    await seedOwned();
    const { body } = await read();
    expect(body.summary).toBeNull();
  });

  it('shows "updated" on both tables, a connector row with no plan included (AECI-1663)', async () => {
    await seedOwned();
    await seedProduct(u(2), 'other', 'Other');
    await seedProduct(u(3), 'agave', 'Agave', { productRole: 'connector' });
    await t.db
      .update(vendors)
      .set({ planEndedAt: ENDED })
      .where(eq(vendors.id, u(90)));
    await t.db.insert(integrations).values({
      id: u(10),
      sourceProductId: u(1),
      targetProductId: u(2),
      mechanismKind: 'native',
      builtByVendorId: u(90),
      claimedAt: EDITED,
      vendorEditedAt: EDITED,
    });
    const [a, b] = [u(1), u(2)].sort() as [string, string];
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(11),
      productAId: a,
      productBId: b,
      connectorProductId: u(3),
      builtByVendorId: u(90),
      claimedAt: EDITED,
      vendorEditedAt: EDITED,
    });
    const { body } = await read();
    const rows = [...body.integrations_as_source, ...body.integrations_as_target];
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(u(10))?.caption).toEqual({
      form: 'updated',
      vendor_names: ['Acme'],
      date: EDITED,
    });
    expect(byId.get(u(11))?.via?.slug).toBe('agave');
    // Ruling 14: a connector row stays editable on Free, so its caption never reads
    // "until", whatever the owner's plan-end mirror says.
    expect(byId.get(u(11))?.caption).toEqual({
      form: 'updated',
      vendor_names: ['Acme'],
      date: EDITED,
    });
  });

  it('shows row and facet corrections after a lift, and hides private fields', async () => {
    await seedOwned({ website: 'https://right.example' });
    await seedProduct(u(2), 'other', 'Other');
    await t.db.insert(integrations).values({
      id: u(10),
      sourceProductId: u(1),
      targetProductId: u(2),
      mechanismKind: 'native',
      docsUrl: 'https://docs.example',
    });
    const common = {
      reason: 'SECRET-REASON',
      internalNote: 'SECRET-NOTE',
      setBy: 'SECRET-ADMIN',
      setAt: EDITED,
    };
    await t.db.insert(fieldOverrides).values([
      {
        ...common,
        id: u(50),
        entityType: 'product',
        entityId: u(1),
        field: 'website',
        value: 'https://right.example',
        sourceUrl: 'https://source.example',
        liftedAt: ENDED,
        liftReason: 'SECRET-LIFT',
      },
      {
        ...common,
        id: u(51),
        entityType: 'product',
        entityId: u(1),
        field: 'trade_slugs',
        value: [],
      },
      {
        ...common,
        id: u(52),
        entityType: 'integration',
        entityId: u(10),
        field: 'docs_url',
        value: 'https://docs.example',
      },
    ]);
    const { body, text } = await read();
    expect(text).not.toContain('SECRET');
    expect(body.captions?.corrections).toEqual([
      // An emptied facet is a removal (AECI-1628).
      { field: 'trade_slugs', date: EDITED, source_url: null, cleared: true },
      { field: 'website', date: EDITED, source_url: 'https://source.example', cleared: false },
    ]);
    expect(body.integrations_as_source[0]?.corrections).toEqual([
      { field: 'docs_url', date: EDITED, source_url: null, cleared: false },
    ]);
  });

  it('reads the logo and the contest-only row fields against their live value (AECI-1628)', async () => {
    await seedOwned({ logoUrl: 'https://logo.example/mark.png' });
    await seedProduct(u(2), 'other', 'Other');
    await t.db.insert(integrations).values({
      id: u(10),
      sourceProductId: u(1),
      targetProductId: u(2),
      mechanismKind: 'native',
      website: 'https://row.example',
      mechanismUrl: null,
    });
    const common = { reason: 'R', setAt: EDITED, liftedAt: EDITED, liftReason: 'record-only' };
    await t.db.insert(fieldOverrides).values([
      {
        ...common,
        id: u(50),
        entityType: 'product',
        entityId: u(1),
        field: 'logo_url',
        value: 'https://logo.example/mark.png',
        sourceUrl: 'https://brand.example/kit',
      },
      {
        ...common,
        id: u(51),
        entityType: 'integration',
        entityId: u(10),
        field: 'website',
        value: 'https://row.example',
      },
      {
        ...common,
        id: u(52),
        entityType: 'integration',
        entityId: u(10),
        field: 'mechanism_url',
        value: 'https://was.example',
      },
    ]);
    const { body } = await read();
    expect(body.captions?.corrections).toEqual([
      {
        field: 'logo_url',
        date: EDITED,
        source_url: 'https://brand.example/kit',
        cleared: false,
      },
    ]);
    // `website` matches its live column. `mechanism_url` was set to a value the row no
    // longer holds, so it shows nothing: before AECI-1628 both read a live NULL.
    expect(body.integrations_as_source[0]?.corrections).toEqual([
      { field: 'website', date: EDITED, source_url: null, cleared: false },
    ]);
  });
});

describe('GET /api/products/:slug — maintenance marker (AECI-616)', () => {
  it('reports the unreviewed baseline: AECi attribution with no date', async () => {
    await seedProduct(u(1), 'revit', 'Revit');

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/revit')).json(),
    );
    // `null` here is the honest reading, not missing data — nothing was backfilled
    // from `created_at` / `updated_at` / `promoted_at`, deliberately.
    expect(body.maintenance).toEqual({ maintained_by: 'aeci', last_reviewed_at: null });
  });

  it('surfaces a real review date without touching updated_at', async () => {
    const reviewed = '2026-03-04T00:00:00.000Z';
    await seedProduct(u(1), 'revit', 'Revit', { lastReviewedAt: reviewed });

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/revit')).json(),
    );
    expect(body.maintenance).toEqual({ maintained_by: 'aeci', last_reviewed_at: reviewed });
    expect(body.updated_at).not.toBe(reviewed);
  });

  it('reports the VENDOR branch once a vendor save has taken the record (AECI-981)', async () => {
    // The state `PATCH /api/vendor/products/:id` now writes. This is the read half
    // of the defect: the marker rendered `AEC Integrations maintained` after a
    // vendor save, because nothing ever set this column on `products`.
    const updated = '2026-09-16T00:00:00.000Z';
    await seedProduct(u(1), 'revit', 'Revit', {
      maintainedBy: 'vendor',
      lastReviewedAt: updated,
    });

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/revit')).json(),
    );
    expect(body.maintenance).toEqual({ maintained_by: 'vendor', last_reviewed_at: updated });
  });
});

describe('GET /api/products/:slug — the reachable tier (AECI-892 / §13.7)', () => {
  const CATALOG = 'cat-kroo';

  /**
   * A reachable pair between two products through one connector's catalogue.
   *
   * `surface: 'derived'` on purpose. All 669 pairs upstream materialised for Kroo
   * Connector and Trimble AppXchange carry that value, so a `curated` filter
   * leaking into this count reports the two largest catalogues we hold as
   * reaching nothing — silently, because the response is still a 200 with a
   * number in it.
   */
  async function seedReach(pageId: string, partnerId: string, connectorId: string) {
    await t.db.insert(connectorCatalogs).values({
      id: CATALOG,
      connectorProductId: connectorId,
      connectorAuthorship: 'platform',
    });
    for (const id of ['stub-page', 'stub-partner']) {
      await t.db.insert(connectorStubs).values({
        id,
        catalogId: CATALOG,
        slug: id,
        label: id,
        firstSeenAt: '2026-09-01T00:00:00.000Z',
        lastSeenAt: '2026-09-13T00:00:00.000Z',
      });
    }
    await t.db.insert(connectorStubMappings).values([
      {
        id: 'map-page',
        stubId: 'stub-page',
        catalogId: CATALOG,
        productId: pageId,
        status: 'mapped',
        decidedBy: 'chris',
      },
      {
        id: 'map-partner',
        stubId: 'stub-partner',
        catalogId: CATALOG,
        productId: partnerId,
        status: 'mapped',
        decidedBy: 'chris',
      },
    ]);
    await t.db.insert(connectorPairs).values({
      id: 'pair-1',
      catalogId: CATALOG,
      stubAId: 'stub-page',
      stubBId: 'stub-partner',
      surface: 'derived',
      firstSeenAt: '2026-09-01T00:00:00.000Z',
      lastSeenAt: '2026-09-13T00:00:00.000Z',
    });
  }

  it('is 0 for a product with no connector data at all', async () => {
    await seedProduct(u(1), 'revit', 'Revit');
    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/revit')).json(),
    );
    expect(body.reachable_pair_count).toBe(0);
  });

  it('reports reach for a product whose only connector-delivered edge was RETIRED', async () => {
    // The regression AECI-892 exists for, in the state AECI-889 leaves behind.
    //
    // I24 retires an `integrations` row that is also a reachable pair in the same
    // connector's catalogue. Before this change the page simply lost the answer:
    // `routeIntegrationLane` reads `via` and `powered_by_product`, both
    // delivered-tier, so the "Via {connector}" group emptied and nothing replaced
    // it. 110 Zapier rows are queued behind exactly this.
    await seedProduct(u(1), 'kroo-connector', 'Kroo Connector', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    await seedReach(u(2), u(3), u(1));

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    // Zero delivered edges — the retired row is gone from both tables.
    expect(body.integrations_as_source).toEqual([]);
    expect(body.integrations_as_target).toEqual([]);
    // And the reach survives.
    expect(body.reachable_pair_count).toBe(1);
  });

  it('excludes a partner already delivered by an `integrations` row, in EITHER orientation', async () => {
    // "N MORE pairs" has to mean more. Half of the two-table, two-orientation
    // rule; the other half is the next test.
    await seedProduct(u(1), 'kroo-connector', 'Kroo Connector', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    await seedReach(u(2), u(3), u(1));
    // Page product is the TARGET, partner the source: the orientation a naive
    // `source = page AND target = partner` check misses.
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(3),
      targetProductId: u(2),
      mechanismKind: 'api',
    });

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    expect(body.integrations_as_target).toHaveLength(1);
    expect(body.reachable_pair_count).toBe(0);
  });

  it('excludes a partner already delivered by a `connector_evidenced_pairs` row', async () => {
    // The half AECI-882's consumer lost: the delivered tier spans TWO tables.
    // A single-table exclusion reports this page as having one more reachable
    // pair than it has, and reports nothing anywhere.
    await seedProduct(u(1), 'kroo-connector', 'Kroo Connector', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    await seedReach(u(2), u(3), u(1));
    const [a, b] = [u(2), u(3)].sort();
    await t.db.insert(connectorEvidencedPairs).values({
      id: u(52),
      connectorProductId: u(1),
      productAId: a!,
      productBId: b!,
      direction: 'b_to_a',
      mechanismName: 'Kroo Connector',
    });

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    expect(
      [...body.integrations_as_source, ...body.integrations_as_target].map((i) => i.id),
    ).toEqual([u(52)]);
    expect(body.reachable_pair_count).toBe(0);
  });

  it('counts a reachable partner that is delivered to a DIFFERENT product', async () => {
    // The exclusion is per-page, not global. A partner with delivered edges
    // elsewhere is still only reachable from here.
    await seedProduct(u(1), 'kroo-connector', 'Kroo Connector', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore');
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    await seedProduct(u(4), 'acumatica', 'Acumatica');
    await seedReach(u(2), u(3), u(1));
    await t.db.insert(integrations).values({
      id: u(51),
      sourceProductId: u(3),
      targetProductId: u(4),
      mechanismKind: 'api',
    });

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    expect(body.reachable_pair_count).toBe(1);
  });

  it('leaves `integration_count` alone — reachable NEVER counts (§13.5)', async () => {
    await seedProduct(u(1), 'kroo-connector', 'Kroo Connector', { productRole: 'connector' });
    await seedProduct(u(2), 'procore', 'Procore', { integrationCount: 0 });
    await seedProduct(u(3), 'sage-intacct', 'Sage Intacct');
    await seedReach(u(2), u(3), u(1));

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/procore')).json(),
    );
    expect(body.reachable_pair_count).toBe(1);
    expect(body.integration_count).toBe(0);
  });
});

describe('GET /api/products/:slug — vendor facts line (AECI-1310)', () => {
  it('carries only what the display rule allows', async () => {
    const vendorId = '00000000-0000-4000-8000-000000000a20';
    const productId = '00000000-0000-4000-8000-000000000a21';
    await t.db.insert(vendors).values({
      id: vendorId,
      slug: 'line-co',
      companyName: 'Line Co',
      companySize: '11-50',
      companySizeSourceUrl: 'https://line.example/about',
      ownershipType: 'nonprofit',
    });
    await t.db.insert(products).values({ id: productId, slug: 'line-tool', name: 'Line Tool' });
    await t.db.insert(productVendors).values({ productId, vendorId, isPrimary: true });

    const body = ProductDetailSchema.parse(
      await (await get(detailApp(), '/api/products/line-tool')).json(),
    );
    expect(body.vendor_facts).toEqual({ company_size: '11-50', ownership_type: null });
  });
});
