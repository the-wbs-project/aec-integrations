/**
 * AECI-2217: the My stack match set and the "Works with my stack" filter
 * (`docs/MY_STACK_SPEC.md` §13, `API_CONTRACTS.md` §6.8a), against the in-memory D1
 * harness. The switch, the session guard and the limiter are pinned on the real Worker
 * in `my-stack.registration.spec.ts`.
 *
 * The acceptance tests: paging, sort and facets on the filter match `GET /api/products`;
 * retired and vetoed edges never count; no response carries a group label.
 */

import {
  ProductFacetsResponseSchema,
  ProductsListResponseSchema,
  StackMatchesResponseSchema,
  type ProductFacetsResponse,
  type ProductsListResponse,
  type StackMatchesResponse,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attestations,
  claims,
  connectorEvidencedPairs,
  integrations,
  productCategories,
  productVendors,
  products,
  profiles,
  stackGroups,
  stackItems,
  taxonomyCategories,
  taxonomyDataObjects,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import {
  createStackMatchesHandler,
  createStackProductFacetsHandler,
  createStackProductsHandler,
} from './my-stack';
import { createProductFacetsHandler } from './product-facets';
import { createProductsListHandler } from './products';

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ME = u(900);
const OTHER = u(901);

// The stack: S1 in group G1, S2 in group G2. SH is hidden, so it is not listed and may
// match nothing. SU is not promoted but not hidden, so its public page still shows it
// (AECI-2551). It joins the stack only in the test that saves it.
const S1 = u(1);
const S2 = u(2);
const SH = u(3);
const SU = u(4);
// The browse set.
const A = u(11); // A → S1, live, two vendors confirm its one flow
const B = u(12); // S2 – B, a live evidenced pair, no claims
const C = u(13); // C → S1, retired
const D = u(14); // S1 → D, vetoed
const E = u(15); // E → SH, the stack side is hidden
const F = u(16); // no edges
const G = u(17); // S1 → G and S2 – G, both live
const H = u(18); // H → OTHER's saved product only
const J = u(19); // J → SU, the stack side is not promoted (saved in one test only)
const CONNECTOR = u(20);
const OTHERS = u(21);

const G1 = u(31);
const G2 = u(32);
const G_OTHER = u(33);
const LABEL_1 = 'Preconstruction tools';
const LABEL_2 = 'Field tools';
const CAT = u(41);
const DATA_OBJECT = u(42);
const V1 = u(51);
const V2 = u(52);

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values([{ id: ME }, { id: OTHER }]);
  const p = (
    id: string,
    name: string,
    extra: Partial<typeof products.$inferInsert> = {},
  ): typeof products.$inferInsert => ({
    id,
    name,
    slug: name.toLowerCase().replaceAll(' ', '-'),
    promotionStatus: 'promoted',
    ...extra,
  });
  await t.db
    .insert(products)
    .values([
      p(S1, 'Stack One'),
      p(S2, 'stack Two'),
      p(SH, 'Stack Hidden', { hiddenAt: '2026-12-01T00:00:00.000Z' }),
      p(SU, 'Stack Draft', { promotionStatus: 'pending' }),
      p(A, 'alpha', { reviewCount: 3, createdAt: '2026-01-03T00:00:00.000Z' }),
      p(B, 'Bravo', { reviewCount: 9, createdAt: '2026-01-01T00:00:00.000Z' }),
      p(C, 'Charlie', { reviewCount: 5 }),
      p(D, 'Delta', { reviewCount: 6 }),
      p(E, 'Echo'),
      p(F, 'Foxtrot', { reviewCount: 7 }),
      p(G, 'golf', { reviewCount: 1, createdAt: '2026-01-02T00:00:00.000Z' }),
      p(H, 'Hotel'),
      p(J, 'Juliet'),
      p(CONNECTOR, 'Connector', { productRole: 'connector' }),
      p(OTHERS, 'Theirs'),
    ]);
  await t.db.insert(taxonomyCategories).values({ id: CAT, slug: 'cde', name: 'CDE' });
  await t.db.insert(productCategories).values([
    { productId: A, categoryId: CAT },
    { productId: G, categoryId: CAT },
    { productId: F, categoryId: CAT },
  ]);
  await t.db.insert(vendors).values([
    { id: V1, slug: 'v1', companyName: 'Vendor One' },
    { id: V2, slug: 'v2', companyName: 'Vendor Two' },
  ]);
  await t.db.insert(integrations).values([
    { id: u(61), sourceProductId: A, targetProductId: S1, name: 'A to S1' },
    { id: u(62), sourceProductId: S1, targetProductId: G, name: 'S1 to G' },
    {
      id: u(63),
      sourceProductId: C,
      targetProductId: S1,
      retiredAt: '2026-12-01T00:00:00.000Z',
    },
    { id: u(64), sourceProductId: S1, targetProductId: D, vetoedAt: '2026-12-01T00:00:00.000Z' },
    { id: u(65), sourceProductId: E, targetProductId: SH },
    { id: u(66), sourceProductId: H, targetProductId: OTHERS },
    { id: u(67), sourceProductId: J, targetProductId: SU },
  ]);
  await t.db.insert(connectorEvidencedPairs).values([
    { id: u(71), connectorProductId: CONNECTOR, productAId: S2, productBId: B },
    { id: u(72), connectorProductId: CONNECTOR, productAId: S2, productBId: G },
  ]);
  await t.db.insert(taxonomyDataObjects).values({ id: DATA_OBJECT, slug: 'rfi', name: 'RFI' });
  await t.db.insert(claims).values({
    id: u(81),
    integrationId: u(61),
    dataObjectId: DATA_OBJECT,
    direction: 'a_to_b',
  });
  await t.db.insert(attestations).values([
    { id: u(82), claimId: u(81), source: 'vendor_a', asserted: true, attestedByVendorId: V1 },
    { id: u(83), claimId: u(81), source: 'vendor_b', asserted: true, attestedByVendorId: V2 },
  ]);
  await t.db.insert(stackGroups).values([
    { id: G1, profileId: ME, label: LABEL_1, position: 0 },
    { id: G2, profileId: ME, label: LABEL_2, position: 1 },
    { id: G_OTHER, profileId: OTHER, label: 'Their group', position: 0 },
  ]);
  await t.db.insert(stackItems).values([
    { profileId: ME, productId: S1, groupId: G1 },
    { profileId: ME, productId: S2, groupId: G2 },
    { profileId: ME, productId: SH, groupId: null },
    { profileId: OTHER, productId: OTHERS, groupId: G_OTHER },
  ]);
});
afterEach(() => t.dispose());

function app(userId = ME) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('/api/account/*', async (c, next) => {
    c.set('auth', {
      userId,
      email: 'me@example.com',
      role: 'reviewer',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    await next();
  });
  a.get('/api/account/stack/matches', createStackMatchesHandler(t.factory) as never);
  a.get('/api/account/stack/products', createStackProductsHandler(t.factory) as never);
  a.get('/api/account/stack/products/facets', createStackProductFacetsHandler(t.factory) as never);
  a.get('/api/products', createProductsListHandler(t.factory) as never);
  a.get('/api/products/facets', createProductFacetsHandler(t.factory) as never);
  return a;
}

async function get(path: string, userId = ME): Promise<Response> {
  return app(userId).request(path, {}, TEST_ENV, fakeExecutionContext());
}

async function page(path: string, userId = ME): Promise<ProductsListResponse> {
  const res = await get(path, userId);
  expect(res.status, path).toBe(200);
  return ProductsListResponseSchema.parse(await res.json());
}

async function matches(ids: string[]): Promise<StackMatchesResponse> {
  const res = await get(`/api/account/stack/matches?product_ids=${ids.join(',')}`);
  expect(res.status).toBe(200);
  return StackMatchesResponseSchema.parse(await res.json());
}

const ids = (body: ProductsListResponse) => body.data.map((row) => row.id);

describe('GET /api/account/stack/products', () => {
  it('keeps only the products a live edge joins to a listed stack product', async () => {
    const body = await page('/api/account/stack/products?sort=name&perPage=100');
    // C (retired), D (vetoed), E (hidden stack side), J (SU is not saved), F (no
    // edge) and H (another account's stack) are out. So are S1 and S2: no edge joins
    // either to the rest of the stack.
    expect(ids(body)).toEqual([A, B, G]);
    expect(body.total).toBe(3);
  });

  it.each(['created', 'name', 'updated', 'rating', 'reviews'])(
    'pages and sorts exactly as GET /api/products does (sort=%s)',
    async (sort) => {
      const all = await page(`/api/products?sort=${sort}&perPage=100`);
      const keep = new Set([A, B, G]);
      const expected = ids(all).filter((id) => keep.has(id));

      const first = await page(`/api/account/stack/products?sort=${sort}&perPage=2&page=1`);
      const second = await page(`/api/account/stack/products?sort=${sort}&perPage=2&page=2`);
      expect([...ids(first), ...ids(second)]).toEqual(expected);
      expect(first.page).toBe(1);
      expect(second.page).toBe(2);
      expect(first.perPage).toBe(2);
      expect(first.total).toBe(3);
      expect(second.total).toBe(3);
      // The rows are the same rows the public list serves.
      for (const row of [...first.data, ...second.data]) {
        expect(row).toEqual(all.data.find((r) => r.id === row.id));
      }
    },
  );

  it('applies the facet filters exactly as GET /api/products does', async () => {
    const all = await page(`/api/products?category_id=${CAT}&sort=name`);
    expect(ids(all)).toEqual([A, F, G]);
    const filtered = await page(`/api/account/stack/products?category_id=${CAT}&sort=name`);
    expect(ids(filtered)).toEqual([A, G]);
    const bySlug = await page('/api/account/stack/products?category_slug=cde&sort=name');
    expect(ids(bySlug)).toEqual([A, G]);
    const searched = await page('/api/account/stack/products?search=olf');
    expect(ids(searched)).toEqual([G]);
  });

  it('scopes to one group, chosen by id', async () => {
    expect(ids(await page(`/api/account/stack/products?group_ids=${G1}&sort=name`))).toEqual([
      A,
      G,
    ]);
    expect(ids(await page(`/api/account/stack/products?group_ids=${G2}&sort=name`))).toEqual([
      B,
      G,
    ]);
  });

  it("answers 404 for a group that is not the caller's, and for an unknown one", async () => {
    for (const group of [G_OTHER, u(999), `${G1},${G_OTHER}`, `${G1},${u(999)}`]) {
      const res = await get(`/api/account/stack/products?group_ids=${group}`);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string; field?: string } };
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.field).toBe('group_ids');
    }
  });

  it('reads the session owner only, whatever the query names', async () => {
    const body = await page(`/api/account/stack/products?profile_id=${OTHER}&user_id=${OTHER}`);
    expect(ids(body)).not.toContain(H);
    expect(ids(await page('/api/account/stack/products', OTHER))).toEqual([H]);
  });

  it('is empty for an empty stack', async () => {
    const body = await page('/api/account/stack/products', u(902));
    expect(body.data).toEqual([]);
    expect(body.total).toBe(0);
  });

  it('refuses a bad browse param as GET /api/products does', async () => {
    expect((await get('/api/products?perPage=500')).status).toBe(400);
    expect((await get('/api/account/stack/products?perPage=500')).status).toBe(400);
  });
});

async function facets(path: string): Promise<ProductFacetsResponse> {
  const res = await get(path);
  expect(res.status, path).toBe(200);
  return ProductFacetsResponseSchema.parse(await res.json());
}

const catCount = (body: ProductFacetsResponse) =>
  body.categories.find((term) => term.id === CAT)?.product_count;

describe('GET /api/account/stack/products/facets (AECI-2219)', () => {
  it('counts only the products the filtered list shows', async () => {
    // A, F and G carry CAT. F has no edge to the stack, so the filtered count is 2.
    expect(catCount(await facets('/api/products/facets'))).toBe(3);
    const body = await facets('/api/account/stack/products/facets');
    expect(catCount(body)).toBe(2);
    // Each count equals the filtered list's total under that term.
    const list = await page(`/api/account/stack/products?category_id=${CAT}`);
    expect(list.total).toBe(2);
  });

  it('lists the same terms in the same order as GET /api/products/facets', async () => {
    const all = await facets('/api/products/facets');
    const narrowed = await facets('/api/account/stack/products/facets');
    expect(narrowed.categories.map((term) => term.id)).toEqual(all.categories.map((t) => t.id));
    expect(narrowed.connector_kinds.map((k) => k.kind)).toEqual(
      all.connector_kinds.map((k) => k.kind),
    );
  });

  it('scopes to one group, chosen by id', async () => {
    // G1 holds S1: A and G match, both carry CAT. G2 holds S2: B and G, only G does.
    expect(catCount(await facets(`/api/account/stack/products/facets?group_ids=${G1}`))).toBe(2);
    expect(catCount(await facets(`/api/account/stack/products/facets?group_ids=${G2}`))).toBe(1);
  });

  it("answers 404 for a group that is not the caller's", async () => {
    const res = await get(`/api/account/stack/products/facets?group_ids=${G_OTHER}`);
    expect(res.status).toBe(404);
  });

  it('is private and carries no group label', async () => {
    const res = await get(`/api/account/stack/products/facets?group_ids=${G1}`);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const text = await res.text();
    for (const secret of [LABEL_1, LABEL_2, G1]) expect(text).not.toContain(secret);
  });
});

// AECI-2564: several ticked groups, "any" or "all", and the reader's own "Most matches".
// G1 holds S1 and G2 holds S2. A works with S1 only, B with S2 only, G with both.
describe('several groups, any or all (AECI-2564)', () => {
  const G3 = u(34); // holds only SH, which is hidden: no listed product
  const G4 = u(35); // holds nothing
  beforeEach(async () => {
    await t.db.insert(stackGroups).values([
      { id: G3, profileId: ME, label: 'Hidden only', position: 2 },
      { id: G4, profileId: ME, label: 'Empty', position: 3 },
    ]);
    await t.db.insert(stackItems).values({ profileId: ME, productId: SH, groupId: G3 });
  });

  const list = (query: string) => page(`/api/account/stack/products?sort=name&${query}`);

  it('any is the union of the ticked groups, and is the default', async () => {
    expect(ids(await list(`group_ids=${G1},${G2}&group_match=any`))).toEqual([A, B, G]);
    expect(ids(await list(`group_ids=${G1},${G2}`))).toEqual([A, B, G]);
  });

  it('all needs a match in each ticked group', async () => {
    const body = await list(`group_ids=${G1},${G2}&group_match=all`);
    expect(ids(body)).toEqual([G]);
    expect(body.total).toBe(1);
  });

  it('with one group, all is that group', async () => {
    expect(ids(await list(`group_ids=${G1}&group_match=all`))).toEqual([A, G]);
  });

  it('a product in two ticked groups satisfies both', async () => {
    // S1 is saved in G2 as well, so A (which works with S1) is in each group.
    await t.db.insert(stackItems).values({ profileId: ME, productId: S1, groupId: G2 });
    expect(ids(await list(`group_ids=${G1},${G2}&group_match=all`))).toEqual([A, G]);
    expect(ids(await list(`group_ids=${G1},${G2}&group_match=any`))).toEqual([A, B, G]);
  });

  it('a ticked group with no listed product never empties all on its own', async () => {
    expect(ids(await list(`group_ids=${G1},${G3}&group_match=all`))).toEqual([A, G]);
    expect(ids(await list(`group_ids=${G1},${G4},${G2}&group_match=all`))).toEqual([G]);
    // Only empty groups ticked: nothing matches, either way.
    expect(ids(await list(`group_ids=${G3},${G4}&group_match=all`))).toEqual([]);
    expect(ids(await list(`group_ids=${G3}`))).toEqual([]);
  });

  it('the facet counts follow the scope and the mode', async () => {
    const count = async (query: string) =>
      catCount(await facets(`/api/account/stack/products/facets?${query}`));
    // CAT is on A, F and G. F matches nothing.
    expect(await count(`group_ids=${G1},${G2}`)).toBe(2);
    expect(await count(`group_ids=${G1},${G2}&group_match=all`)).toBe(1);
    // And each equals the filtered list's total under the term.
    const all = await list(`group_ids=${G1},${G2}&group_match=all&category_id=${CAT}`);
    expect(all.total).toBe(1);
  });

  it('takes 1 to 20 ids, de-duplicated, and any or all only', async () => {
    const many = Array.from({ length: 21 }, (_, i) => u(500 + i)).join(',');
    for (const query of [
      `group_ids=${many}`,
      'group_ids=',
      'group_ids=,,',
      `group_ids=${'x'.repeat(101)}`,
      `group_ids=${G1},${G2}&group_match=every`,
      'stack_sort=rating',
    ]) {
      const res = await get(`/api/account/stack/products?${query}`);
      expect(res.status, query).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_FAILED',
      );
    }
    // A repeated id is one group: 20 distinct ids and a repeat is within the cap.
    expect(ids(await list(`group_ids=${G1},${G1},${G2}&group_match=all`))).toEqual([G]);
  });

  it('the public list refuses the scope and sort it does not know', async () => {
    // Non-strict: the public list ignores the stack params rather than reading them.
    const all = await page('/api/products?sort=name&perPage=100');
    const withParams = await page(
      `/api/products?sort=name&perPage=100&group_ids=${G1}&group_match=all&stack_sort=matches`,
    );
    expect(ids(withParams)).toEqual(ids(all));
    // And `matches` is no public sort.
    expect((await get('/api/products?sort=matches')).status).toBe(400);
  });
});

describe('"Most matches with my stack" (AECI-2564)', () => {
  const sorted = (query: string) =>
    page(`/api/account/stack/products?stack_sort=matches&perPage=100&${query}`);

  it('puts the most stack products first, then the name ignoring case, then the id', async () => {
    // G works with S1 and S2 (2). A ("alpha") and B ("Bravo") with one each: "alpha"
    // sorts first ignoring case, where a binary order would put "Bravo" first.
    expect(ids(await sorted(''))).toEqual([G, A, B]);
  });

  it('replaces sort, whatever sort says', async () => {
    for (const sort of ['created', 'name', 'rating', 'reviews', 'updated']) {
      expect(ids(await sorted(`sort=${sort}`)), sort).toEqual([G, A, B]);
    }
  });

  it('breaks a tie on the same name by id, and pages cleanly', async () => {
    const T1 = u(91);
    const T2 = u(92);
    await t.db.insert(products).values([
      { id: T2, name: 'Alpha', slug: 'alpha-two', promotionStatus: 'promoted' },
      { id: T1, name: 'ALPHA', slug: 'alpha-one', promotionStatus: 'promoted' },
    ]);
    await t.db.insert(integrations).values([
      { id: u(68), sourceProductId: T2, targetProductId: S1 },
      { id: u(69), sourceProductId: S1, targetProductId: T1 },
    ]);
    const expected = [G, A, T1, T2, B];
    expect(ids(await sorted(''))).toEqual(expected);
    const paged: string[] = [];
    for (let n = 1; n <= 3; n++) {
      const body = await page(`/api/account/stack/products?stack_sort=matches&perPage=2&page=${n}`);
      expect(body.total).toBe(5);
      paged.push(...ids(body));
    }
    expect(paged).toEqual(expected);
  });

  it('counts a stack product once, across both arms and both directions', async () => {
    // A second edge to S1 from G, the other way round: G still counts S1 once.
    await t.db.insert(integrations).values({ id: u(70), sourceProductId: G, targetProductId: S1 });
    expect(ids(await sorted(''))).toEqual([G, A, B]);
    // A gains S2 through an evidenced pair: A and G tie at 2, "alpha" before "golf".
    await t.db
      .insert(connectorEvidencedPairs)
      .values({ id: u(73), connectorProductId: CONNECTOR, productAId: S2, productBId: A });
    expect(ids(await sorted(''))).toEqual([A, G, B]);
  });

  it('counts within the scope and the mode', async () => {
    // Within G2 only S2 counts, so B and G tie at 1: "Bravo" before "golf".
    expect(ids(await sorted(`group_ids=${G2}`))).toEqual([B, G]);
    expect(ids(await sorted(`group_ids=${G1},${G2}`))).toEqual([G, A, B]);
    expect(ids(await sorted(`group_ids=${G1},${G2}&group_match=all`))).toEqual([G]);
  });

  it('never counts a retired, vetoed or hidden edge', async () => {
    // C (retired), D (vetoed) and E (hidden stack side) are not even in the list.
    const body = await sorted('');
    for (const id of [C, D, E]) expect(ids(body)).not.toContain(id);
  });

  it('the facets take no sort and count the same either way', async () => {
    const plain = await facets('/api/account/stack/products/facets');
    const sortedFacets = await facets('/api/account/stack/products/facets?stack_sort=matches');
    expect(sortedFacets).toEqual(plain);
  });
});

describe('GET /api/account/stack/matches', () => {
  it('names the stack products each page product integrates with, with the agreement', async () => {
    const unknown = u(998);
    const body = await matches([G, A, B, C, D, E, F, J, unknown]);
    const byId = new Map(body.data.map((row) => [row.product_id, row.matches]));
    expect(body.data.map((row) => row.product_id)).toEqual([G, A, B, C, D, E, F, J, unknown]);
    // Two distinct vendors affirm A → S1's one flow.
    expect(byId.get(A)).toEqual([
      { product: { id: S1, name: 'Stack One', slug: 'stack-one' }, agreement: 'confirmed' },
    ]);
    // No claim on the edge: nothing to agree on.
    expect(byId.get(B)).toEqual([
      { product: { id: S2, name: 'stack Two', slug: 'stack-two' }, agreement: null },
    ]);
    // Both arms count, in name order (case-blind).
    expect(byId.get(G)!.map((m) => m.product.id)).toEqual([S1, S2]);
    // Retired, vetoed, hidden stack side, a product not on the list, no edge, unknown id:
    // nothing.
    for (const id of [C, D, E, F, J, unknown]) expect(byId.get(id)).toEqual([]);
  });

  it('counts a saved product that is not promoted but not hidden (AECI-2551)', async () => {
    // The public page shows it, so the stack lists it and it matches like any other.
    await t.db.insert(stackItems).values({ profileId: ME, productId: SU, groupId: null });
    const body = await matches([J]);
    expect(body.data[0]!.matches.map((m) => m.product.id)).toEqual([SU]);
    expect(ids(await page('/api/account/stack/products?sort=name&perPage=100'))).toContain(J);
  });

  it('matches a stack product against the rest of the stack', async () => {
    await t.db
      .insert(integrations)
      .values({ id: u(68), sourceProductId: S2, targetProductId: S1, name: 'S2 to S1' });
    const body = await matches([S1, S2]);
    expect(body.data.map((row) => row.matches.map((m) => m.product.id))).toEqual([[S2], [S1]]);
  });

  it('never counts a retired or a vetoed edge, even beside a live one', async () => {
    await t.db.insert(integrations).values([
      { id: u(69), sourceProductId: S2, targetProductId: C, vetoedAt: '2026-12-02T00:00:00.000Z' },
      { id: u(70), sourceProductId: D, targetProductId: S2, retiredAt: '2026-12-02T00:00:00.000Z' },
    ]);
    const body = await matches([C, D]);
    expect(body.data.every((row) => row.matches.length === 0)).toBe(true);
    const filtered = await page('/api/account/stack/products?perPage=100');
    expect(ids(filtered)).not.toContain(C);
    expect(ids(filtered)).not.toContain(D);
  });

  // AECI-2468: the three match rules the header of `lib/my-stack-matches.ts` states and
  // no test held.
  describe('a saved product that only powers an edge matches nothing', () => {
    const POWERED = u(73);
    const SAVER = u(903);
    beforeEach(async () => {
      // SAVER's whole stack is the connector. It powers both evidenced pairs (S2 – B,
      // S2 – G) and one direct integration (F → H). It is an endpoint of none of them.
      await t.db.insert(profiles).values({ id: SAVER });
      await t.db.insert(stackItems).values({ profileId: SAVER, productId: CONNECTOR });
      await t.db.insert(integrations).values({
        id: POWERED,
        sourceProductId: F,
        targetProductId: H,
        poweredByProductId: CONNECTOR,
        name: 'F to H via Connector',
      });
    });

    it('in the match set', async () => {
      // The edges are live: the same integration matches for a stack that holds an end.
      await t.db.insert(stackItems).values({ profileId: ME, productId: H, groupId: null });
      const mine = await matches([F]);
      expect(mine.data[0]!.matches.map((m) => m.product.id)).toEqual([H]);

      const res = await get(
        `/api/account/stack/matches?product_ids=${[S2, B, G, F, H, CONNECTOR].join(',')}`,
        SAVER,
      );
      expect(res.status).toBe(200);
      const body = StackMatchesResponseSchema.parse(await res.json());
      expect(body.data).toHaveLength(6);
      for (const row of body.data) expect(row.matches, row.product_id).toEqual([]);
    });

    it('in the filtered list and its facets', async () => {
      const body = await page('/api/account/stack/products?perPage=100', SAVER);
      expect(body.data).toEqual([]);
      expect(body.total).toBe(0);
      const res = await get('/api/account/stack/products/facets', SAVER);
      expect(res.status).toBe(200);
      const counts = ProductFacetsResponseSchema.parse(await res.json());
      expect(counts.categories.every((term) => term.product_count === 0)).toBe(true);
    });
  });

  describe('a self-edge matches nothing', () => {
    const SOLO = u(904);
    beforeEach(async () => {
      // Both tables forbid a self-edge by CHECK. The match rule must not lean on that,
      // so the rows go in with the checks dropped. SOLO's whole stack is S1. Postgres
      // cannot switch a CHECK off, so the two are dropped. The schema then differs from
      // the template, and the next `makeTestDb` clones a fresh database.
      await t.db.insert(profiles).values({ id: SOLO });
      await t.db.insert(stackItems).values({ profileId: SOLO, productId: S1 });
      await t.exec(
        `ALTER TABLE integrations DROP CONSTRAINT integrations_distinct_endpoints_check;
         ALTER TABLE connector_evidenced_pairs DROP CONSTRAINT connector_evidenced_pairs_canonical_order;`,
      );
      await t.run(
        `INSERT INTO integrations (id, source_product_id, target_product_id, name, created_at, updated_at)
           SELECT ?, ?, ?, 'S1 to S1', created_at, updated_at FROM integrations WHERE id = ?`,
        u(74),
        S1,
        S1,
        u(61),
      );
      await t.run(
        `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, created_at, updated_at)
           SELECT ?, connector_product_id, ?, ?, created_at, updated_at FROM connector_evidenced_pairs WHERE id = ?`,
        u(75),
        S1,
        S1,
        u(71),
      );
    });

    it('the rows exist, on both arms', async () => {
      const n = async (table: string, a: string, b: string) =>
        (
          (await t.get(
            `SELECT count(*) AS n FROM ${table} WHERE ${a} = ? AND ${b} = ?`,
            S1,
            S1,
          )) as { n: number }
        ).n;
      expect(await n('integrations', 'source_product_id', 'target_product_id')).toBe(1);
      expect(await n('connector_evidenced_pairs', 'product_a_id', 'product_b_id')).toBe(1);
    });

    it('in the match set', async () => {
      const res = await get(`/api/account/stack/matches?product_ids=${S1}`, SOLO);
      expect(res.status).toBe(200);
      const body = StackMatchesResponseSchema.parse(await res.json());
      expect(body.data).toEqual([{ product_id: S1, matches: [] }]);
    });

    it('in the filtered list: the saved product does not list itself', async () => {
      // A and G still match S1 through their real edges. S1 does not match S1.
      const body = await page('/api/account/stack/products?sort=name&perPage=100', SOLO);
      expect(ids(body)).toEqual([A, G]);
    });
  });

  describe('an edge whose connector is hidden does not count', () => {
    const POWERED = u(76);
    beforeEach(async () => {
      // F → S1, powered by the connector. The connector also powers S2 – B and S2 – G.
      await t.db.insert(integrations).values({
        id: POWERED,
        sourceProductId: F,
        targetProductId: S1,
        poweredByProductId: CONNECTOR,
        name: 'F to S1 via Connector',
      });
    });

    it('counts while the connector is listed, and stops when it is hidden', async () => {
      const partners = async (id: string) =>
        (await matches([id])).data[0]!.matches.map((m) => m.product.id);
      expect(await partners(F)).toEqual([S1]);
      expect(await partners(B)).toEqual([S2]);
      expect(await partners(G)).toEqual([S1, S2]);
      expect(ids(await page('/api/account/stack/products?sort=name&perPage=100'))).toEqual([
        A,
        B,
        F,
        G,
      ]);

      await t.db
        .update(products)
        .set({ hiddenAt: '2026-12-02T00:00:00.000Z' })
        .where(eq(products.id, CONNECTOR));

      // Both arms: the powered integration and the two evidenced pairs are gone. G
      // keeps S1 through its direct edge, which no connector powers.
      expect(await partners(F)).toEqual([]);
      expect(await partners(B)).toEqual([]);
      expect(await partners(G)).toEqual([S1]);
      expect(ids(await page('/api/account/stack/products?sort=name&perPage=100'))).toEqual([A, G]);
    });
  });

  it('de-duplicates the ids and keeps their order', async () => {
    const body = await matches([A, A, ` ${B} `]);
    expect(body.data.map((row) => row.product_id)).toEqual([A, B]);
  });

  it('takes 1 to 100 ids', async () => {
    expect((await get('/api/account/stack/matches')).status).toBe(400);
    expect((await get('/api/account/stack/matches?product_ids=,')).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => u(5000 + i)).join(',');
    expect((await get(`/api/account/stack/matches?product_ids=${many}`)).status).toBe(400);
    const hundred = Array.from({ length: 100 }, (_, i) => u(5000 + i));
    hundred[0] = A;
    const body = await matches(hundred);
    expect(body.data).toHaveLength(100);
    expect(body.data[0]!.matches.map((m) => m.product.id)).toEqual([S1]);
  });
});

describe('logos follow the public card rule (AECI-2510)', () => {
  const CLAIMED_LOGO = 'https://logo.example/claimed.png';
  const UNCLAIMED_LOGO = 'https://logo.example/unclaimed.png';
  const STACK_LOGO = 'https://logo.example/stack-one.png';

  beforeEach(async () => {
    // V1 holds a live claim. V2 never claimed.
    await t.db
      .update(vendors)
      .set({ ownedAt: '2026-11-01T00:00:00.000Z' })
      .where(eq(vendors.id, V1));
    await t.db.insert(productVendors).values([
      { productId: A, vendorId: V1, isPrimary: true },
      { productId: G, vendorId: V2, isPrimary: true },
      { productId: S1, vendorId: V1, isPrimary: true },
    ]);
    await t.db.update(products).set({ logoUrl: CLAIMED_LOGO }).where(eq(products.id, A));
    await t.db.update(products).set({ logoUrl: UNCLAIMED_LOGO }).where(eq(products.id, G));
    await t.db.update(products).set({ logoUrl: STACK_LOGO }).where(eq(products.id, S1));
  });

  const logos = (body: ProductsListResponse) =>
    Object.fromEntries(body.data.map((row) => [row.id, row.logo_url]));

  it('the filtered browse shows a claimed logo and hides an unclaimed one', async () => {
    const byId = logos(await page('/api/account/stack/products?sort=name&perPage=100'));
    expect(byId[A]).toBe(CLAIMED_LOGO);
    expect(byId[G]).toBeNull();
  });

  it('the add box results (sort=name_prefix) do the same', async () => {
    const byId = logos(await page('/api/products?search=a&sort=name_prefix&perPage=100'));
    expect(byId[A]).toBe(CLAIMED_LOGO);
    const golf = logos(await page('/api/products?search=golf&sort=name_prefix'));
    expect(golf[G]).toBeNull();
  });

  it('the matches carry no logo at all, claimed or not', async () => {
    const res = await get(`/api/account/stack/matches?product_ids=${[A, G].join(',')}`);
    const text = await res.text();
    for (const logo of [CLAIMED_LOGO, UNCLAIMED_LOGO, STACK_LOGO]) expect(text).not.toContain(logo);
    expect(text).not.toContain('logo_url');
  });
});

describe('§5: no response carries a group label', () => {
  it('holds for both endpoints, grouped or not', async () => {
    const paths = [
      '/api/account/stack/products?perPage=100',
      `/api/account/stack/products?group_ids=${G1}`,
      `/api/account/stack/products?group_ids=${G2}`,
      `/api/account/stack/products?group_ids=${G1},${G2}&group_match=all&stack_sort=matches`,
      `/api/account/stack/products/facets?group_ids=${G1},${G2}&group_match=all`,
      `/api/account/stack/matches?product_ids=${[A, B, G].join(',')}`,
    ];
    for (const path of paths) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('Cache-Control'), path).toBe('private, no-store');
      const text = await res.text();
      for (const secret of [LABEL_1, LABEL_2, 'Their group']) {
        expect(text, path).not.toContain(secret);
      }
      // The matches carry no group id either.
      if (path.includes('matches')) {
        for (const group of [G1, G2]) expect(text).not.toContain(group);
      }
    }
  });
});
