/**
 * The Performance reader (AECI-940) against the real-D1 harness: real migrations, real
 * rows, real predicates. Every response is parsed with the shared schema it claims.
 */

import {
  PerformancePairsPageSchema,
  PerformanceProductsPageSchema,
  VendorPerformanceResponseSchema,
  type VendorPerformanceResponse,
} from '@aeci/shared';
import { ARRIVAL_COVERAGE_METRIC } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  integrations,
  metricsDaily,
  pageViews,
  products,
  productVendors,
  vendors,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { automationClassFilterForWindow } from './admin-classification';
import {
  PAIR_ATTRIBUTION_STARTS_AT,
  crawlsWalkQuery,
  flooredBreakdown,
  readVendorPerformance,
  readVendorPerformancePairs,
  readVendorPerformanceProducts,
  viewsWalkQuery,
  type PerformanceTableQuery,
} from './vendor-performance';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-15T12:00:00.000Z');
/** The default window: 2026-11-15 to 2026-12-14. Previous: 2026-10-16 to 2026-11-14. */
const IN = '2026-12-01';
const PREV = '2026-11-01';

const V = u(1); // the vendor under test
const W = u(2); // another vendor
const P1 = u(11); // Alpha, V
const P2 = u(12); // Beta, V
const P3 = u(13); // Gamma, W only
const P4 = u(14); // Delta, V and W (co-owned)

let t: TestDb;
let seq = 0;
beforeEach(async () => {
  t = await makeTestDb();
  seq = 0;
  await t.db.insert(vendors).values([
    { id: V, slug: 'vendor-v', companyName: 'Vendor V', ownedAt: '2026-11-20T08:00:00.000Z' },
    { id: W, slug: 'vendor-w', companyName: 'Vendor W' },
  ]);
  await t.db.insert(products).values([
    { id: P1, slug: 'alpha', name: 'Alpha', promotionStatus: 'promoted' },
    { id: P2, slug: 'beta', name: 'Beta', promotionStatus: 'promoted' },
    { id: P3, slug: 'gamma', name: 'Gamma', promotionStatus: 'promoted' },
    { id: P4, slug: 'delta', name: 'Delta', promotionStatus: 'promoted' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P1, vendorId: V },
    { productId: P2, vendorId: V },
    { productId: P3, vendorId: W },
    { productId: P4, vendorId: V, isPrimary: false },
    { productId: P4, vendorId: W },
  ]);
  // The platform's first row, so every window day here is measured.
  await view('2026-01-01', { path: '/' });
});
afterEach(() => t.dispose());

/** One human arrival on `day`, unique by minute. */
async function view(day: string, extra: Partial<typeof pageViews.$inferInsert> = {}) {
  seq += 1;
  const minute = String(seq % 60).padStart(2, '0');
  const hour = String(Math.floor(seq / 60) % 24).padStart(2, '0');
  const [row] = await t.db
    .insert(pageViews)
    .values({
      path: '/products/:slug',
      createdAt: `${day}T${hour}:${minute}:00.000Z`,
      isBot: false,
      userAgentHash: 'ua',
      cfAsn: 7713,
      navigation: 'arrival',
      referrerSource: 'Google',
      cfCountry: 'US',
      ...extra,
    })
    .returning({ id: pageViews.id });
  return row!.id;
}

async function views(n: number, day: string, extra: Partial<typeof pageViews.$inferInsert> = {}) {
  for (let i = 0; i < n; i += 1) await view(day, extra);
}

function classify(pageViewId: number, cls: string, version: string, evaluatedAt: string) {
  const day = (
    t.raw
      .prepare(`SELECT substr(created_at, 1, 10) AS d FROM page_views WHERE id = ?`)
      .get(pageViewId) as { d: string }
  ).d;
  t.raw
    .prepare(
      `INSERT INTO page_view_classifications
         (page_view_id, class, reason_codes, classifier_version, evaluated_at,
          evidence_from, evidence_to, view_day, created_at)
       VALUES (?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      pageViewId,
      cls,
      version,
      evaluatedAt,
      `${day}T00:00:00.000Z`,
      `${day}T00:00:00.000Z`,
      day,
      evaluatedAt,
    );
}

async function report(
  query: Record<string, string> = {},
  mode: 'operator' | 'vendor' = 'operator',
  vendorId = V,
): Promise<VendorPerformanceResponse> {
  const body = await readVendorPerformance(t.db, { vendorId, mode, query, now: NOW });
  // Every response parses under the contract, and survives a JSON round trip unchanged.
  const wire = JSON.parse(JSON.stringify(body)) as unknown;
  expect(wire).toEqual(body);
  return VendorPerformanceResponseSchema.parse(wire);
}

const tableQuery = (q: Partial<PerformanceTableQuery> = {}): PerformanceTableQuery => ({
  offset: 0,
  limit: 25,
  zero: 'exclude',
  ...q,
});

async function productsPage(
  q: Partial<PerformanceTableQuery> & { sort?: 'views' | 'pair_views' | 'change' | 'name' } = {},
  vendorId = V,
) {
  const body = await readVendorPerformanceProducts(t.db, {
    vendorId,
    mode: 'operator',
    query: { sort: 'views', ...tableQuery(q), ...(q.sort ? { sort: q.sort } : {}) },
    now: NOW,
  });
  return PerformanceProductsPageSchema.parse(body);
}

async function pairsPage(
  q: Partial<PerformanceTableQuery> & { sort?: 'views' | 'crawls' | 'name' } = {},
) {
  const body = await readVendorPerformancePairs(t.db, {
    vendorId: V,
    mode: 'operator',
    query: { sort: 'views', ...tableQuery(q), ...(q.sort ? { sort: q.sort } : {}) },
    now: NOW,
  });
  return PerformancePairsPageSchema.parse(body);
}

const pairPage = { path: '/products/:a/integrations/:b' };

describe('counting rules', () => {
  it('counts a pair once in the vendor total and once per owned endpoint (owns both)', async () => {
    await views(3, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P2 });
    const r = await report();
    expect(r.totals.pair_views).toEqual({ current: 3, previous: 0 });
    const row = (id: string) => r.products.rows.find((p) => p.product.id === id);
    expect(row(P1)?.pair_views).toBe(3);
    expect(row(P2)?.pair_views).toBe(3);
    expect(r.pairs.rows).toHaveLength(1);
    expect(r.pairs.rows[0]).toMatchObject({ pair_key: `${P1}:${P2}`, owns_both: true, views: 3 });
    // The series counts the pair once too.
    const day = r.series.find((d) => d.day === IN);
    expect(day && !('unavailable' in day) && day.pair_views).toBe(3);
  });

  it('merges both URL orientations into one pair row', async () => {
    await views(2, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
    // A row stored in the other order (pre-canonical or hand-written) is the same pair.
    await views(1, IN, { ...pairPage, pairProductAId: P3, pairProductBId: P1 });
    const r = await report();
    expect(r.pairs.rows).toHaveLength(1);
    expect(r.pairs.rows[0]).toMatchObject({ pair_key: `${P1}:${P3}`, owns_both: false, views: 3 });
    expect(r.pairs.rows[0]!.products.map((p) => p.id)).toEqual([P1, P3]);
  });

  it('counts a co-owned product for each owner', async () => {
    await views(2, IN, { productId: P4 });
    const v = await report({}, 'operator', V);
    const w = await report({}, 'operator', W);
    expect(v.totals.product_views.current).toBe(2);
    expect(w.totals.product_views.current).toBe(2);
    expect(v.scope.products.map((p) => p.name)).toEqual(['Alpha', 'Beta', 'Delta']);
  });

  it('separates profile, product and pair views, and leaves other vendors out', async () => {
    await views(4, IN, { path: '/vendors/:slug', vendorId: V });
    await views(2, IN, { productId: P1 });
    await views(5, IN, { productId: P3 }); // W's product
    await views(1, IN, { path: '/vendors/:slug', vendorId: W });
    const r = await report();
    expect(r.totals.profile_views).toEqual({ current: 4, previous: 0 });
    expect(r.totals.product_views).toEqual({ current: 2, previous: 0 });
    expect(r.totals.pair_views).toEqual({ current: 0, previous: 0 });
  });

  it('excludes owner visits and operator rows, and keeps NULL flags', async () => {
    await views(1, IN, { productId: P1, isOwnerVisit: true });
    // Its own visitor pair: an operator row also retro-excludes every row on its pair.
    await views(1, IN, { productId: P1, isOperator: true, userAgentHash: 'op-ua' });
    await views(1, IN, { productId: P1, path: '/admin/vendors/:id' });
    await views(1, IN, { productId: P1, isOwnerVisit: null, isOperator: null });
    await views(1, IN, { productId: P1, isOwnerVisit: false, isOperator: false });
    const r = await report();
    expect(r.totals.product_views.current).toBe(2);
  });

  it('counts the previous window as absolute counts', async () => {
    await views(2, PREV, { productId: P1 });
    await views(5, IN, { productId: P1 });
    const r = await report();
    expect(r.totals.product_views).toEqual({ current: 5, previous: 2 });
    expect(r.products.rows[0]).toMatchObject({ views: 5, previous: { views: 2 } });
  });
});

describe('classes (§2.3 rule 1)', () => {
  it("drops automation on each day's latest version and keeps unclassified days", async () => {
    // Day A: classified twice. The latest version decides.
    const a1 = await view(IN, { productId: P1 });
    classify(a1, 'unresolved', 'tc-1', '2026-12-02T00:45:00.000Z');
    classify(a1, 'identified_automation', 'tc-2', '2026-12-03T00:45:00.000Z');
    const a2 = await view(IN, { productId: P1 });
    classify(a2, 'suspected_automation', 'tc-1', '2026-12-02T00:45:00.000Z');
    classify(a2, 'unresolved', 'tc-2', '2026-12-03T00:45:00.000Z');
    const a3 = await view(IN, { productId: P1 }); // no class row on a classified day: kept
    // Day B: classified on the old version only.
    const b1 = await view('2026-12-02', { productId: P1 });
    classify(b1, 'suspected_automation', 'tc-1', '2026-12-03T00:40:00.000Z');
    // Day C: never classified, so counted unfiltered.
    await views(2, '2026-12-05', { productId: P1 });
    void a3;

    const r = await report();
    // a2, a3, and the two day-C views. a1 and b1 are automation on their day's latest.
    expect(r.totals.product_views.current).toBe(4);
    const codes = r.notes.map((n) => n.code);
    expect(codes).toContain('classification_is_heuristic');
    // Only day C: the empty unclassified days of the window are not counted.
    expect(r.notes.find((n) => n.code === 'days_unclassified')?.params).toEqual({ days: 1 });
    expect(r.notes.find((n) => n.code === 'classification_version_seam')?.params).toEqual({
      from_version: 'tc-1',
      to_version: 'tc-2',
      changed_on: IN,
    });
    expect(r.measurement.classifier_version).toBe('tc-2');
  });

  it('has no classifier version when no day in the window is classified', async () => {
    await views(1, IN, { productId: P1 });
    const r = await report();
    expect(r.measurement.classifier_version).toBeNull();
    expect(r.notes.map((n) => n.code)).not.toContain('classification_version_seam');
  });
});

describe('the product filter', () => {
  it('narrows everything but profile views, which are not applicable', async () => {
    await views(3, IN, { path: '/vendors/:slug', vendorId: V });
    await views(2, IN, { productId: P1 });
    await views(4, IN, { productId: P2 });
    await views(1, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
    await views(6, IN, { ...pairPage, pairProductAId: P2, pairProductBId: P3 });
    await views(1, IN, { path: '/vendors/:slug', vendorId: V, isBot: true, botName: 'Googlebot' });
    await views(2, IN, { productId: P1, isBot: true, botName: 'Googlebot' });
    const r = await report({ product: P1 });
    expect(r.scope.product?.id).toBe(P1);
    expect(r.totals.profile_views).toEqual({ not_applicable: true });
    expect(r.totals.product_views.current).toBe(2);
    expect(r.totals.pair_views.current).toBe(1);
    expect(r.products.rows.map((p) => p.product.id)).toEqual([P1]);
    expect(r.pairs.rows.map((p) => p.pair_key)).toEqual([`${P1}:${P3}`]);
    // The profile page's crawl is out too.
    expect('current' in r.totals.crawls && r.totals.crawls.current).toBe(2);
    for (const d of r.series) if (!('unavailable' in d)) expect(d.profile_views).toBeNull();
  });

  it("is 404 for another vendor's product and for an unknown id (AECI-520)", async () => {
    await expect(report({ product: P3 })).rejects.toMatchObject({ status: 404 });
    await expect(report({ product: u(999) })).rejects.toMatchObject({ status: 404 });
  });

  it('is 404 for an unknown vendor', async () => {
    await expect(report({}, 'operator', u(998))).rejects.toMatchObject({ status: 404 });
  });
});

describe('windows', () => {
  it('defaults to the last 30 complete UTC days and the 30 before them', async () => {
    const r = await report();
    expect(r.window).toEqual({
      from: '2026-11-15',
      to: '2026-12-14',
      days: 30,
      timezone: 'UTC',
      previous: { from: '2026-10-16', to: '2026-11-14' },
    });
    expect(r.series).toHaveLength(30);
    expect(r.previous_series).toHaveLength(30);
  });

  it('refuses a window ending today, and one starting before the retention', async () => {
    await expect(report({ from: '2026-12-10', to: '2026-12-15' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(report({ from: '2025-11-09', to: '2025-11-20' })).rejects.toMatchObject({
      status: 400,
    });
    // The retention's oldest day is allowed.
    await expect(report({ from: '2025-11-10', to: '2025-11-20' })).resolves.toBeDefined();
  });

  it('shows a day before measurement or a degraded day as unavailable, never zero', async () => {
    t.raw.prepare('DELETE FROM page_views').run();
    await views(1, '2026-11-20', { productId: P1 });
    await t.db
      .insert(metricsDaily)
      .values({ day: '2026-11-25', metric: ARRIVAL_COVERAGE_METRIC, value: 0.4 });
    const r = await report();
    expect(r.measurement.started_at).toBe('2026-11-20');
    expect(r.series.find((d) => d.day === '2026-11-19')).toEqual({
      day: '2026-11-19',
      unavailable: true,
      reason: 'before_measurement',
    });
    expect(r.series.find((d) => d.day === '2026-11-25')).toEqual({
      day: '2026-11-25',
      unavailable: true,
      reason: 'degraded',
    });
    // A measured day with no views is a real zero.
    expect(r.series.find((d) => d.day === '2026-11-21')).toMatchObject({ product_views: 0 });
    // No day of the previous window was measured: no comparison at all.
    expect(r.totals.product_views).toEqual({ current: 1, previous: null });
    expect(r.products.rows[0]!.previous).toBeNull();
    expect(r.notes.find((n) => n.code === 'series_spans_degraded_days')?.params).toEqual({
      degraded_days: 1,
      requested: 60,
    });
  });

  it('notes the pair attribution boundary only when a window reaches past it', async () => {
    expect((await report()).notes.map((n) => n.code)).not.toContain('pair_attribution_starts_at');
    // The previous window of 2026-10-15..29 starts 2026-09-30, before the boundary.
    const early = await report({ from: '2026-10-15', to: '2026-10-29' });
    expect(early.notes.find((n) => n.code === 'pair_attribution_starts_at')?.params).toEqual({
      since: PAIR_ATTRIBUTION_STARTS_AT,
    });
  });

  it('reads the claim date from owned_at, and null once the claim ended', async () => {
    expect((await report()).measurement.claimed_at).toBe('2026-11-20');
    t.raw
      .prepare(`UPDATE vendors SET claim_ended_at = '2026-12-01T00:00:00.000Z' WHERE id = ?`)
      .run(V);
    expect((await report()).measurement.claimed_at).toBeNull();
    expect((await report({}, 'operator', W)).measurement.claimed_at).toBeNull();
  });

  it('never invents outbound clicks or search figures', async () => {
    const r = await report();
    expect(r.measurement.outbound_clicks).toBe('not_collected');
    expect(r.totals.outbound_clicks).toEqual({ unavailable: 'not_collected' });
    expect(r.search).toEqual({
      google: { unavailable: 'not_connected' },
      bing: { unavailable: 'not_connected' },
    });
    expect(r.suggestions).toEqual([]);
    expect(r.notes.map((n) => n.code)).toContain('search_console_not_connected');
  });
});

describe('tables', () => {
  /** Vendor X with 30 products, every one viewed twice: a 30-way tie. */
  async function seedTies(): Promise<string> {
    const X = u(3);
    await t.db.insert(vendors).values({ id: X, slug: 'vendor-x', companyName: 'Vendor X' });
    // Names whose case and order disagree with byte order.
    const names = Array.from({ length: 30 }, (_, i) =>
      i % 2 === 0
        ? `product ${String(i).padStart(2, '0')}`
        : `Product ${String(i).padStart(2, '0')}`,
    );
    for (const [i, name] of names.entries()) {
      const id = u(100 + i);
      await t.db.insert(products).values({ id, slug: `p-${i}`, name, promotionStatus: 'promoted' });
      await t.db.insert(productVendors).values({ productId: id, vendorId: X });
      await views(2, IN, { productId: id });
    }
    return X;
  }

  it('pages through a tie with no row repeated or skipped', async () => {
    const X = await seedTies();
    const first = await productsPage({ offset: 0, limit: 10 }, X);
    const more = await productsPage({ offset: 10, limit: 25 }, X);
    const ids = [...first.rows, ...more.rows].map((r) => r.product.id);
    expect(first.total).toBe(30);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
    // The tie breaks on the name, case-insensitively, then the id.
    const names = [...first.rows, ...more.rows].map((r) => r.product.name);
    expect(names).toEqual(
      names.map((n) => n).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase(), 'en')),
    );
  });

  it('sorts by each key, ending on the name', async () => {
    await views(3, IN, { productId: P2 });
    await views(1, IN, { productId: P1 });
    await views(1, IN, { productId: P4 });
    await views(2, PREV, { productId: P4 });
    await views(2, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
    const order = async (sort: 'views' | 'pair_views' | 'change' | 'name', dir?: 'asc' | 'desc') =>
      (await productsPage({ sort, ...(dir ? { dir } : {}) })).rows.map((r) => r.product.name);
    expect(await order('views')).toEqual(['Beta', 'Alpha', 'Delta']);
    expect(await order('views', 'asc')).toEqual(['Alpha', 'Delta', 'Beta']);
    expect(await order('pair_views')).toEqual(['Alpha', 'Beta', 'Delta']);
    // Change: Beta +3, Alpha +1, Delta -1.
    expect(await order('change')).toEqual(['Beta', 'Alpha', 'Delta']);
    expect(await order('name')).toEqual(['Alpha', 'Beta', 'Delta']);
    expect(await order('name', 'desc')).toEqual(['Delta', 'Beta', 'Alpha']);
  });

  it('searches by product name, and by either name for a pair', async () => {
    await views(1, IN, { productId: P1 });
    await views(1, IN, { productId: P2 });
    await views(1, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
    await views(1, IN, { ...pairPage, pairProductAId: P2, pairProductBId: P4 });
    expect((await productsPage({ q: 'ALP' })).rows.map((r) => r.product.name)).toEqual(['Alpha']);
    expect((await pairsPage({ q: 'gam' })).rows.map((r) => r.pair_key)).toEqual([`${P1}:${P3}`]);
    expect((await pairsPage({ q: 'Beta' })).rows.map((r) => r.pair_key)).toEqual([`${P2}:${P4}`]);
  });

  it('folds rows with no activity and counts them apart', async () => {
    await views(1, IN, { productId: P1 });
    // A catalog edge with no views is a zero-activity pair; crawls are not activity.
    await t.db.insert(integrations).values({ id: 'i1', sourceProductId: P2, targetProductId: P3 });
    await views(3, IN, {
      ...pairPage,
      pairProductAId: P2,
      pairProductBId: P3,
      isBot: true,
      botName: 'Googlebot',
    });
    const page = await productsPage();
    expect(page).toMatchObject({ total: 1, zero_activity: 2 });
    expect(page.rows.map((r) => r.product.name)).toEqual(['Alpha']);
    const zeros = await productsPage({ zero: 'only' });
    expect(zeros.rows.map((r) => r.product.name)).toEqual(['Beta', 'Delta']);
    const pairs = await pairsPage({ zero: 'only' });
    expect(pairs).toMatchObject({ total: 0, zero_activity: 1 });
    expect(pairs.rows[0]).toMatchObject({
      pair_key: `${P2}:${P3}`,
      crawls: 3,
      relation: { tier: 'delivered', via: null },
    });
  });
});

describe('crawls', () => {
  it('groups through the display list, with retired and unlisted labels in Other', async () => {
    const bot = (botName: string | null, n: number, extra = {}) =>
      views(n, IN, { productId: P1, isBot: true, botName, ...extra });
    await bot('Googlebot', 3);
    await bot('Bingbot', 1);
    await bot('ChatGPT-User (OpenAI)', 2);
    await bot('OpenAI', 4); // a retired merged label
    await bot('AhrefsBot', 2);
    await bot(null, 1);
    await bot('Googlebot', 5, { isOperator: true, userAgentHash: 'op-ua' }); // internal: out
    await views(2, PREV, { productId: P1, isBot: true, botName: 'GPTBot (OpenAI)' });
    const r = await report();
    if (!('groups' in r.crawls)) throw new Error('crawls failed');
    const g = Object.fromEntries(r.crawls.groups.map((x) => [x.group, x]));
    expect(g.search_indexing).toEqual({
      group: 'search_indexing',
      count: 4,
      crawlers: [
        { bot_name: 'Googlebot', count: 3 },
        { bot_name: 'Bingbot', count: 1 },
      ],
    });
    expect(g.assistant_fetch?.count).toBe(2);
    expect(g.ai_training?.count).toBe(0);
    expect(g.other).toEqual({ group: 'other', count: 7, crawlers: [] });
    expect(r.other_crawlers).toEqual([
      { bot_name: 'OpenAI', count: 4 },
      { bot_name: 'AhrefsBot', count: 2 },
      { bot_name: null, count: 1 },
    ]);
    expect(r.totals.crawls).toEqual({ current: 13, previous: 2 });
    expect(r.totals.assistant_fetches).toEqual({ current: 2, previous: 0 });
    // Crawls never count as views.
    expect(r.totals.product_views.current).toBe(0);
  });
});

describe('floor modes', () => {
  async function seedBreakdowns() {
    // 30 counted views: US 20, DE 6, FR 4. Sources: Google 22, Bing 8 (arrivals).
    await views(20, IN, { productId: P1, cfCountry: 'US', referrerSource: 'Google' });
    await views(6, IN, { productId: P1, cfCountry: 'DE', referrerSource: 'Bing' });
    await views(2, IN, { productId: P1, cfCountry: 'FR', referrerSource: 'Google' });
    await views(2, IN, { productId: P1, cfCountry: 'FR', referrerSource: 'Bing' });
    // SPA hops count as views and countries, never as sources.
    await views(3, IN, {
      productId: P1,
      cfCountry: 'US',
      referrerSource: 'Direct',
      navigation: 'spa',
    });
    await views(1, IN, { productId: P1, cfCountry: 'US', isBot: true, botName: 'AhrefsBot' });
  }

  it('vendor mode: no other_crawlers key, no totals, nulls below the floor, a complementary cell', async () => {
    await seedBreakdowns();
    const r = await report({}, 'vendor');
    expect('other_crawlers' in r).toBe(false);
    expect(JSON.stringify(r)).not.toContain('other_crawlers');
    expect(JSON.stringify(r)).not.toContain('AhrefsBot');
    if (!('cells' in r.countries) || !('cells' in r.sources)) throw new Error('withheld');
    expect('total' in r.countries).toBe(false);
    expect('total' in r.sources).toBe(false);
    expect(r.countries.cells).toEqual([
      { key: 'US', count: 23, below_floor: false, complementary: false },
      // FR is the lone floored cell, so DE (the smallest other) is hidden beside it.
      { key: 'DE', count: null, below_floor: false, complementary: true },
      { key: 'FR', count: null, below_floor: true, complementary: false },
    ]);
    const hidden = r.countries.cells.filter((c) => c.count === null);
    expect(hidden.length).not.toBe(1);
    expect(r.sources.cells.map((c) => [c.key, c.count])).toEqual([
      ['Google', 22],
      ['Bing', 8],
    ]);
    expect(r.notes.map((n) => n.code)).toContain('small_group_suppressed');
  });

  it('operator mode: exact counts, the same flags, totals and other_crawlers', async () => {
    await seedBreakdowns();
    const r = await report();
    expect(r.other_crawlers).toEqual([{ bot_name: 'AhrefsBot', count: 1 }]);
    if (!('cells' in r.countries)) throw new Error('withheld');
    expect(r.countries).toEqual({
      cells: [
        { key: 'US', count: 23, below_floor: false, complementary: false },
        { key: 'DE', count: 6, below_floor: false, complementary: true },
        { key: 'FR', count: 4, below_floor: true, complementary: false },
      ],
      total: 33,
    });
    // The country total equals the headline views: the §2.4 subtraction case, closed by
    // the complementary cell in vendor mode.
    expect(r.totals.product_views.current).toBe(33);
  });

  it('withholds a small sample from a vendor and flags it for the operator', async () => {
    await views(6, IN, { productId: P1, cfCountry: 'US' });
    await views(3, IN, { productId: P1, cfCountry: 'DE' });
    const v = await report({}, 'vendor');
    expect(v.countries).toEqual({ unavailable: 'small_sample', rows: 9 });
    const o = await report();
    expect(o.countries).toMatchObject({ small_sample: true, total: 9 });
  });

  it('never leaves exactly one floored cell with nothing to hide beside it', () => {
    const lone = new Map([['Google', 3]]);
    expect(flooredBreakdown(lone, 'vendor', 40)).toEqual({ unavailable: 'small_sample', rows: 40 });
    expect(flooredBreakdown(lone, 'operator', 40)).toMatchObject({ small_sample: true, total: 3 });
    // Two floored cells protect each other.
    const two = new Map([
      ['Google', 3],
      ['Bing', 2],
      ['Direct', 30],
    ]);
    const cells = flooredBreakdown(two, 'vendor', 40);
    expect('cells' in cells && cells.cells.filter((c) => c.count === null)).toHaveLength(2);
  });
});

describe('partial failure', () => {
  it('returns the rest of the report when the crawl read throws', async () => {
    await views(2, IN, { productId: P1 });
    const prepare = t.raw.prepare.bind(t.raw);
    const spy = vi.spyOn(t.raw, 'prepare').mockImplementation((source: string) => {
      if (source.includes('"is_bot" = 1')) throw new Error('boom');
      return prepare(source);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await report();
      expect(r.crawls).toEqual({ unavailable: 'failed' });
      expect(r.other_crawlers).toEqual({ unavailable: 'failed' });
      expect(r.totals.crawls).toEqual({ unavailable: 'failed' });
      expect(r.totals.product_views.current).toBe(2);
      expect(r.notes.find((n) => n.code === 'partial_failure')?.params).toEqual({
        section: 'crawls',
      });
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });
});

describe('query plans', () => {
  const plan = (q: { toSQL: () => { sql: string; params: unknown[] } }) => {
    const { sql, params } = q.toSQL();
    return (t.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map((r) => r.detail)
      .join('\n');
  };
  const scope = { vendorId: V, productIds: [P1, P2] };

  const SEEKS = [
    'SEARCH pv_e USING COVERING INDEX page_views_vendor_idx (vendor_id=? AND created_at>? AND created_at<?)',
    'SEARCH pv_e USING COVERING INDEX page_views_product_idx (product_id=? AND created_at>? AND created_at<?)',
    'SEARCH pv_e USING COVERING INDEX page_views_pair_a_idx (pair_product_a_id=? AND created_at>? AND created_at<?)',
    'SEARCH pv_e USING COVERING INDEX page_views_pair_b_idx (pair_product_b_id=? AND created_at>? AND created_at<?)',
  ];

  it('the views walk seeks the four entity indexes and fetches rows by rowid', async () => {
    const id = await view(IN, { productId: P1 });
    classify(id, 'unresolved', 'tc-1', '2026-12-02T00:00:00.000Z');
    const classes = await automationClassFilterForWindow(t.db, '2026-10-16', '2026-12-14');
    const p = plan(viewsWalkQuery(t.db, scope, classes.predicate, '2026-10-16', '2026-12-14'));
    // The union drives; each entity row is then fetched by rowid.
    expect(p).toMatch(/SCAN e\nSEARCH page_views USING INTEGER PRIMARY KEY \(rowid=\?\)/);
    for (const seek of SEEKS) expect(p).toContain(seek);
    // Never the bot index: with HUMAN beside a plain OR, that walks every human row.
    expect(p).not.toContain('page_views_bot_idx');
    expect(p).toContain(
      'SEARCH pvc USING INDEX page_view_classifications_view_version_idx (page_view_id=? AND classifier_version=?)',
    );
    expect(p).not.toMatch(/SCAN page_views\b/);
  });

  it('the crawls walk takes the same four seeks, not the bot index', () => {
    const p = plan(
      crawlsWalkQuery(t.db, scope, {
        from: '2026-11-15',
        to: '2026-12-14',
        days: 30,
        prevFrom: '2026-10-16',
        prevTo: '2026-11-14',
        retentionFloor: '2025-11-10',
      }),
    );
    expect(p).toContain('SEARCH page_views USING INTEGER PRIMARY KEY (rowid=?)');
    for (const seek of SEEKS) expect(p).toContain(seek);
    expect(p).not.toContain('page_views_bot_idx');
    expect(p).not.toMatch(/SCAN page_views\b/);
  });
});
