/**
 * GET /api/taxonomy aggregate on the Drizzle/D1 path (ADR 0016 / AECI-253),
 * against the in-memory D1 harness (no TAXONOMY_KV → direct DB fallback).
 */

import { TaxonomyResponseSchema } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  productCategories,
  products,
  productTrades,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
} from '../db/schema';
import { computeTotalProducts } from '../lib/home-stats';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { recomputeTaxonomyCounts } from '../lib/taxonomy-counts';
import { createTaxonomyHandler } from './taxonomy';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

const app = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/taxonomy',
    // AECI-2257: stored counts. A fixture written straight to the DB is recounted
    // first, as every catalog writer does in its batch.
    handler: async (c) => {
      await recomputeTaxonomyCounts(t.db);
      return createTaxonomyHandler(t.factory)(c);
    },
  });

describe('GET /api/taxonomy', () => {
  it('returns the four facet lists ordered by display_order, with product counts', async () => {
    await t.db.insert(taxonomyCategories).values([
      { id: u(1), slug: 'zeta', name: 'Zeta', displayOrder: 90 },
      { id: u(2), slug: 'alpha', name: 'Alpha', displayOrder: 10 },
    ]);
    await t.db
      .insert(taxonomyAudiences)
      .values({ id: u(3), slug: 'arch', name: 'Arch', displayOrder: 10 });
    await t.db
      .insert(taxonomyPhases)
      .values({ id: u(4), slug: 'design', name: 'Design', displayOrder: 10 });
    await t.db.insert(taxonomyTrades).values([
      {
        id: u(5),
        slug: 'roofing',
        name: 'Roofing',
        description: 'Roof systems.',
        displayOrder: 90,
      },
      {
        id: u(6),
        slug: 'electrical',
        name: 'Electrical',
        description: 'Power distribution.',
        displayOrder: 10,
      },
    ]);
    await t.db
      .insert(products)
      .values({ id: u(11), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
    await t.db.insert(productCategories).values({ productId: u(11), categoryId: u(2) });
    await t.db.insert(productTrades).values({ productId: u(11), tradeId: u(6) });

    const res = await app().request('/api/taxonomy', {}, TEST_ENV, fakeExecutionContext());
    expect(res.status).toBe(200);
    const body = TaxonomyResponseSchema.parse(await res.json());

    // display_order ASC → alpha (10) before zeta (90)
    expect(body.categories.map((c) => c.slug)).toEqual(['alpha', 'zeta']);
    expect(body.categories.find((c) => c.slug === 'alpha')?.product_count).toBe(1);
    expect(body.categories.find((c) => c.slug === 'zeta')?.product_count).toBe(0);
    expect(body.audiences.map((a) => a.slug)).toEqual(['arch']);
    expect(body.phases.map((p) => p.slug)).toEqual(['design']);
    // AECI-541 — trades mirror the other three: display_order ASC, live counts,
    // and NO publication gate (roofing is listed at 0, well under the floor).
    expect(body.trades.map((x) => x.slug)).toEqual(['electrical', 'roofing']);
    expect(body.trades.find((x) => x.slug === 'electrical')?.product_count).toBe(1);
    expect(body.trades.find((x) => x.slug === 'roofing')?.product_count).toBe(0);
  });

  it('orders audiences A to Z by name, not by display_order (AECI-1243)', async () => {
    await t.db.insert(taxonomyAudiences).values([
      { id: u(1), slug: 'structural-engineer', name: 'Structural Engineer', displayOrder: 10 },
      { id: u(2), slug: 'architect', name: 'architect', displayOrder: 20 },
      { id: u(3), slug: 'bim-manager', name: 'BIM Manager', displayOrder: null },
    ]);
    const res = await app().request('/api/taxonomy', {}, TEST_ENV, fakeExecutionContext());
    const body = TaxonomyResponseSchema.parse(await res.json());
    expect(body.audiences.map((a) => a.slug)).toEqual([
      'architect',
      'bim-manager',
      'structural-engineer',
    ]);
  });

  it('returns total_products equal to home.total_products, hidden listings excluded (AECI-1773)', async () => {
    await t.db.insert(products).values([
      { id: u(11), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
      { id: u(12), slug: 'navisworks', name: 'Navisworks', promotionStatus: 'promoted' },
      {
        id: u(13),
        slug: 'hidden-one',
        name: 'Hidden One',
        promotionStatus: 'promoted',
        hiddenAt: '2026-11-01T00:00:00.000Z',
      },
    ]);
    const res = await app().request('/api/taxonomy', {}, TEST_ENV, fakeExecutionContext());
    const body = TaxonomyResponseSchema.parse(await res.json());
    expect(body.total_products).toBe(await computeTotalProducts(t.db));
    expect(body.total_products).toBe(2);
  });

  it('refetches a KV value cached in the old four-list shape and writes the new shape back', async () => {
    await t.db
      .insert(products)
      .values({ id: u(11), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
    const puts: Array<{ key: string; value: string }> = [];
    const kv = {
      get: async () => ({ categories: [], audiences: [], phases: [], trades: [] }),
      put: async (key: string, value: string) => {
        puts.push({ key, value });
      },
    } as unknown as KVNamespace;
    const res = await app().request(
      '/api/taxonomy',
      {},
      { ...TEST_ENV, TAXONOMY_KV: kv },
      fakeExecutionContext(),
    );
    const body = TaxonomyResponseSchema.parse(await res.json());
    expect(body.total_products).toBe(1);
    expect(puts).toHaveLength(1);
    expect(TaxonomyResponseSchema.parse(JSON.parse(puts[0]!.value)).total_products).toBe(1);
  });

  it('returns total_products 0 on an empty catalog', async () => {
    const res = await app().request('/api/taxonomy', {}, TEST_ENV, fakeExecutionContext());
    expect(TaxonomyResponseSchema.parse(await res.json()).total_products).toBe(0);
  });

  it('returns an empty trades list on a catalog with no trade vocabulary seeded', async () => {
    const res = await app().request('/api/taxonomy', {}, TEST_ENV, fakeExecutionContext());
    const body = TaxonomyResponseSchema.parse(await res.json());
    expect(body.trades).toEqual([]);
  });
});
