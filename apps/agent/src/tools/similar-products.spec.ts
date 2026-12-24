import { describe, expect, it } from 'vitest';

import { similarProducts } from './similar-products';
import { makeApiStub } from '../test/api-stub';

/**
 * `related_products` as the API returns it. Deliberately NOT in any order this
 * tool could produce by sorting (not A to Z by name, slug, case or count), so a
 * tool that re-sorted would fail the order test.
 */
const RELATED = [
  { slug: 'zeta', name: 'zeta', integration_count: 1 },
  { slug: 'alpha', name: 'Alpha', integration_count: 9 },
  { slug: 'mid', name: 'Mid', integration_count: 4 },
].map((card) => ({
  id: `id-${card.slug}`,
  logo_url: null,
  product_role: 'application',
  connector_kind: null,
  vendor: { id: 'v', slug: 'acme', name: 'Acme Software' },
  review_count: 12,
  rating_overall_avg: 4.5,
  rating_onboarding_avg: 4.1,
  description: 'vendor text',
  ...card,
}));

function caller(stub: ReturnType<typeof makeApiStub>) {
  return { API: stub.fetcher as unknown as Fetcher };
}

describe('similar_products', () => {
  it("keeps the product page's order exactly (decided 2026-12-10)", async () => {
    // Guards: AECI-2489. The list is the page's "Similar products", built by
    // `relatedProductsQuery`. The tool reads it from the same payload and must
    // not re-sort it.
    const stub = makeApiStub(() => ({
      status: 200,
      body: { slug: 'bluebeam', name: 'Bluebeam', related_products: RELATED },
    }));
    const out = await similarProducts(caller(stub), { slug: 'bluebeam' });
    expect(stub.calls).toEqual(['/api/products/bluebeam']);
    if (!out.found) throw new Error('expected found');
    expect(out.products.map((p) => p.slug)).toEqual(RELATED.map((c) => c.slug));
    expect(out.count).toBe(3);
  });

  it('returns named fields only: no ratings, reviews or vendor text', async () => {
    const stub = makeApiStub(() => ({
      status: 200,
      body: { slug: 'bluebeam', name: 'Bluebeam', related_products: RELATED.slice(0, 1) },
    }));
    const out = await similarProducts(caller(stub), { slug: 'bluebeam' });
    if (!out.found) throw new Error('expected found');
    expect(out.products).toEqual([
      {
        slug: 'zeta',
        name: 'zeta',
        vendor_name: 'Acme Software',
        vendor_slug: 'acme',
        product_role: 'application',
        integration_count: 1,
      },
    ]);
    // AECI-2561: no id, logo or connector kind; the instruction names no use for them.
    expect(JSON.stringify(out)).not.toMatch(/rating|review|vendor text|logo|connector_kind|"id"/);
  });

  it('returns an empty list when the page shows none', async () => {
    const stub = makeApiStub(() => ({
      status: 200,
      body: { slug: 'lonely', name: 'Lonely', related_products: [] },
    }));
    expect(await similarProducts(caller(stub), { slug: 'lonely' })).toMatchObject({
      found: true,
      count: 0,
      products: [],
    });
  });

  it('reports a miss and releases the body (AECI-666)', async () => {
    const stub = makeApiStub(() => ({ status: 404, body: {} }));
    expect(await similarProducts(caller(stub), { slug: 'ghost' })).toEqual({
      found: false,
      slug: 'ghost',
      message: 'Not found.',
    });
    expect(stub.cancelled()).toBe(true);
  });
});
