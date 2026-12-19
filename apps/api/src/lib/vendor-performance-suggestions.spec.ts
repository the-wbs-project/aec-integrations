/**
 * "Worth a look" (AECI-940, `VENDOR_PERFORMANCE_SPEC.md` §5.2 item 6) against the real-D1
 * harness. Each of the three rules fires at its threshold and not one below it, and the
 * summary carries the same list, with the same figures, in both floor modes.
 */

import {
  MAX_SUGGESTIONS,
  SUGGEST_MIN_MECHANISM_CLICKS,
  SUGGEST_MIN_MECHANISM_VIEWS,
  SUGGEST_MIN_PAIR_VIEWS,
  SUGGEST_MIN_PRODUCT_VIEWS,
  VendorPerformanceResponseSchema,
  type PerformanceProductRef,
  type PerformanceSuggestion,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attestations,
  claims,
  connectorEvidencedPairs,
  integrations,
  integrationVendorLinks,
  products,
  taxonomyDataObjects,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  IN,
  NOW,
  P1,
  P2,
  P3,
  V,
  makeViewWriter,
  pairPage,
  seedPerformanceWorld,
  u,
} from '../test/performance-seed';
import { readVendorPerformance } from './vendor-performance';
import {
  pickSuggestions,
  suggestionCandidates,
  usefulnessIsEmpty,
  type SuggestionInputs,
} from './vendor-performance-suggestions';

const I1 = u(101);
const ZAP = u(14);
const KEY = `${P1}:${P3}`;
const DO = u(201);

const ALPHA = { id: P1, name: 'Alpha', slug: 'alpha' };
const BETA = { id: P2, name: 'Beta', slug: 'beta' };
const GAMMA = { id: P3, name: 'Gamma', slug: 'gamma' };
const ZAPIER = { id: ZAP, name: 'Zapier', slug: 'zapier' };

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await seedPerformanceWorld(t);
  await t.db
    .insert(products)
    .values({ id: ZAP, slug: 'zapier', name: 'Zapier', promotionStatus: 'promoted' });
  await t.db.insert(taxonomyDataObjects).values({ id: DO, slug: 'perf-test-rfis', name: 'RFIs' });
});
afterEach(() => t.dispose());

function inputs(over: Partial<SuggestionInputs> = {}): SuggestionInputs {
  return {
    vendorId: V,
    vendorSlug: 'vendor-v',
    owned: [ALPHA, BETA],
    scopeIds: [P1, P2],
    picked: null,
    refs: new Map<string, PerformanceProductRef>([
      [P1, ALPHA],
      [P2, BETA],
      [P3, GAMMA],
      [ZAP, ZAPIER],
    ]),
    pairViews: new Map(),
    productViews: new Map(),
    pairClicks: null,
    ...over,
  };
}

const pairViews = (views: number) => new Map([[KEY, { a: P1, b: P3, views }]]);

async function kinds(over: Partial<SuggestionInputs>) {
  return (await suggestionCandidates(t.db, inputs(over))).map((c) => c.suggestion);
}

async function edge(extra: Partial<typeof integrations.$inferInsert> = {}) {
  await t.db.insert(integrations).values({
    id: I1,
    sourceProductId: P1,
    targetProductId: P3,
    mechanismKind: 'native',
    ...extra,
  });
}

async function claim() {
  const [row] = await t.db
    .insert(claims)
    .values({ integrationId: I1, dataObjectId: DO, direction: 'a_to_b' })
    .returning({ id: claims.id });
  return row!.id;
}

describe('unconfirmed_flows', () => {
  it(`fires at ${SUGGEST_MIN_PAIR_VIEWS} pair views with a claim the vendor has not answered`, async () => {
    await edge({ docsUrl: 'https://docs.test/a' });
    await claim();
    const got = await kinds({ pairViews: pairViews(SUGGEST_MIN_PAIR_VIEWS) });
    expect(got).toEqual([
      {
        kind: 'unconfirmed_flows',
        pair_key: KEY,
        products: [ALPHA, GAMMA],
        views: SUGGEST_MIN_PAIR_VIEWS,
        unconfirmed: 1,
        href: `/vendor/vendor-v/products/alpha/integrations/${I1}`,
      },
    ]);
  });

  it('does not fire one view below the threshold', async () => {
    await edge({ docsUrl: 'https://docs.test/a' });
    await claim();
    expect(await kinds({ pairViews: pairViews(SUGGEST_MIN_PAIR_VIEWS - 1) })).toEqual([]);
  });

  it('does not fire once the vendor answered, by asserting or by denying', async () => {
    await edge({ docsUrl: 'https://docs.test/a' });
    const id = await claim();
    await t.db
      .insert(attestations)
      .values({ claimId: id, source: 'vendor_a', asserted: false, attestedByVendorId: V });
    expect(await kinds({ pairViews: pairViews(50) })).toEqual([]);
  });

  it('leaves out a connector-powered row: nobody may attest it', async () => {
    await edge({ docsUrl: 'https://docs.test/a', poweredByProductId: ZAP });
    await claim();
    expect(await kinds({ pairViews: pairViews(50) })).toEqual([]);
  });
});

describe('missing_docs_link', () => {
  it(`fires at ${SUGGEST_MIN_MECHANISM_VIEWS} views while clicks are not collected`, async () => {
    await edge();
    const got = await kinds({ pairViews: pairViews(SUGGEST_MIN_MECHANISM_VIEWS) });
    expect(got).toEqual([
      {
        kind: 'missing_docs_link',
        pair_key: KEY,
        products: [ALPHA, GAMMA],
        via: null,
        outbound_clicks: null,
        views: SUGGEST_MIN_MECHANISM_VIEWS,
        href: `/vendor/vendor-v/products/alpha/integrations/${I1}`,
      },
    ]);
  });

  it('does not fire one view below the threshold', async () => {
    await edge();
    expect(await kinds({ pairViews: pairViews(SUGGEST_MIN_MECHANISM_VIEWS - 1) })).toEqual([]);
  });

  it("does not fire when the row or the vendor's side has a docs link", async () => {
    await edge({ docsUrl: 'https://docs.test/row' });
    expect(await kinds({ pairViews: pairViews(50) })).toEqual([]);
    await t.db.update(integrations).set({ docsUrl: null }).where(eq(integrations.id, I1));
    await t.db
      .insert(integrationVendorLinks)
      .values({ integrationId: I1, productId: P1, kind: 'docs', url: 'https://docs.test/side' });
    expect(await kinds({ pairViews: pairViews(50) })).toEqual([]);
  });

  it('fires when only the other side has a docs link', async () => {
    await edge();
    await t.db
      .insert(integrationVendorLinks)
      .values({ integrationId: I1, productId: P3, kind: 'docs', url: 'https://docs.test/theirs' });
    expect((await kinds({ pairViews: pairViews(50) })).map((s) => s.kind)).toEqual([
      'missing_docs_link',
    ]);
  });

  it('names the connector of a pair reached through one', async () => {
    await t.db.insert(connectorEvidencedPairs).values({
      connectorProductId: ZAP,
      productAId: P1,
      productBId: P3,
    });
    const [s] = await kinds({ pairViews: pairViews(SUGGEST_MIN_MECHANISM_VIEWS) });
    expect(s).toMatchObject({
      kind: 'missing_docs_link',
      via: ZAPIER,
      href: '/vendor/vendor-v/products/alpha/integrations',
    });
  });

  it(`fires on ${SUGGEST_MIN_MECHANISM_CLICKS} delivered click once clicks are collected`, async () => {
    await edge();
    const at = await kinds({
      pairViews: pairViews(1),
      pairClicks: new Map([[KEY, SUGGEST_MIN_MECHANISM_CLICKS]]),
    });
    expect(at).toMatchObject([{ kind: 'missing_docs_link', outbound_clicks: 1, views: 1 }]);
    const below = await kinds({
      pairViews: pairViews(50),
      pairClicks: new Map([[KEY, SUGGEST_MIN_MECHANISM_CLICKS - 1]]),
    });
    expect(below).toEqual([]);
  });

  it('falls back to views only on the window days the click export has not stored', async () => {
    await edge();
    // No stored click, but enough views on days with no stored clicks: views stand in.
    const fallback = await kinds({
      pairViews: pairViews(50),
      pairClicks: new Map([[KEY, 0]]),
      pairViewsWithoutClicks: new Map([[KEY, SUGGEST_MIN_MECHANISM_VIEWS]]),
    });
    expect(fallback).toMatchObject([{ kind: 'missing_docs_link', outbound_clicks: 0 }]);
    // Views on the stored days do not stand in: those days have a real click count.
    const stored = await kinds({
      pairViews: pairViews(50),
      pairClicks: new Map([[KEY, 0]]),
      pairViewsWithoutClicks: new Map([[KEY, SUGGEST_MIN_MECHANISM_VIEWS - 1]]),
    });
    expect(stored).toEqual([]);
  });
});

describe('empty_usefulness', () => {
  it(`fires at ${SUGGEST_MIN_PRODUCT_VIEWS} views of a product with an empty field`, async () => {
    const got = await kinds({ productViews: new Map([[P1, SUGGEST_MIN_PRODUCT_VIEWS]]) });
    expect(got).toEqual([
      {
        kind: 'empty_usefulness',
        product: ALPHA,
        views: SUGGEST_MIN_PRODUCT_VIEWS,
        href: '/vendor/vendor-v/products/alpha/audiences',
      },
    ]);
  });

  it('does not fire one view below the threshold, or on a filled field', async () => {
    expect(await kinds({ productViews: new Map([[P1, SUGGEST_MIN_PRODUCT_VIEWS - 1]]) })).toEqual(
      [],
    );
    await t.db
      .update(products)
      .set({
        usefulness: {
          audiences: [{ slug: 'gc', name: 'General contractors', points: ['Daily logs'] }],
          phases: [],
        },
      })
      .where(eq(products.id, P1));
    expect(await kinds({ productViews: new Map([[P1, 50]]) })).toEqual([]);
  });

  it('reads null, unreadable and group-less values as empty', () => {
    expect(usefulnessIsEmpty(null)).toBe(true);
    expect(usefulnessIsEmpty({ nonsense: 1 })).toBe(true);
    expect(usefulnessIsEmpty({ audiences: [], phases: [] })).toBe(true);
    expect(
      usefulnessIsEmpty({ audiences: [], phases: [{ slug: 'x', name: 'X', points: ['p'] }] }),
    ).toBe(false);
  });

  it('respects the product filter', async () => {
    const got = await kinds({
      productViews: new Map([[P1, 50]]),
      scopeIds: [P2],
      picked: BETA,
    });
    expect(got).toEqual([]);
  });
});

describe('picking at most three', () => {
  const s = (kind: PerformanceSuggestion['kind'], rank: number, id: string) => ({
    kind,
    rank,
    name: id,
    id,
    suggestion: { kind, id } as unknown as PerformanceSuggestion,
  });

  it('takes one of each kind first, then the next largest of each', () => {
    const picked = pickSuggestions([
      s('empty_usefulness', 9, 'u1'),
      s('unconfirmed_flows', 5, 'f1'),
      s('unconfirmed_flows', 50, 'f2'),
      s('missing_docs_link', 1, 'd1'),
    ]);
    expect(picked.map((p) => (p as unknown as { id: string }).id)).toEqual(['f2', 'd1', 'u1']);
    const flows = pickSuggestions([
      s('unconfirmed_flows', 1, 'a'),
      s('unconfirmed_flows', 3, 'b'),
      s('unconfirmed_flows', 2, 'c'),
      s('unconfirmed_flows', 4, 'd'),
    ]);
    expect(flows).toHaveLength(MAX_SUGGESTIONS);
    expect(flows.map((p) => (p as unknown as { id: string }).id)).toEqual(['d', 'b', 'c']);
  });
});

describe('in the summary', () => {
  it('cites the window figures the page shows, the same in both floor modes', async () => {
    const w = makeViewWriter(t);
    await edge();
    await claim();
    await w.views(SUGGEST_MIN_PAIR_VIEWS, IN, {
      ...pairPage,
      pairProductAId: P1,
      pairProductBId: P3,
    });
    await w.views(SUGGEST_MIN_PRODUCT_VIEWS, IN, { productId: P2 });
    const op = VendorPerformanceResponseSchema.parse(
      await readVendorPerformance(t.db, { vendorId: V, mode: 'operator', query: {}, now: NOW }),
    );
    expect(op.suggestions.map((x) => x.kind)).toEqual([
      'unconfirmed_flows',
      'missing_docs_link',
      'empty_usefulness',
    ]);
    const flows = op.suggestions[0]!;
    if (flows.kind !== 'unconfirmed_flows') throw new Error('order');
    expect(flows.views).toBe(op.pairs.rows.find((r) => r.pair_key === KEY)!.views);
    const empty = op.suggestions[2]!;
    if (empty.kind !== 'empty_usefulness') throw new Error('order');
    expect(empty.views).toBe(op.products.rows.find((r) => r.product.id === P2)!.views);
    const vendor = VendorPerformanceResponseSchema.parse(
      await readVendorPerformance(t.db, { vendorId: V, mode: 'vendor', query: {}, now: NOW }),
    );
    expect(vendor.suggestions).toEqual(op.suggestions);
  });

  it('returns the rest of the report, with a note, when the suggestions read throws', async () => {
    const w = makeViewWriter(t);
    await w.views(SUGGEST_MIN_PRODUCT_VIEWS, IN, { productId: P1 });
    const prepare = t.raw.prepare.bind(t.raw);
    const spy = vi.spyOn(t.raw, 'prepare').mockImplementation((source: string) => {
      if (source.includes('"usefulness"')) throw new Error('boom');
      return prepare(source);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await readVendorPerformance(t.db, {
        vendorId: V,
        mode: 'operator',
        query: {},
        now: NOW,
      });
      expect(r.suggestions).toEqual([]);
      expect(r.totals.product_views.current).toBe(SUGGEST_MIN_PRODUCT_VIEWS);
      expect(r.notes.find((n) => n.code === 'partial_failure')?.params).toEqual({
        section: 'suggestions',
      });
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });
});
