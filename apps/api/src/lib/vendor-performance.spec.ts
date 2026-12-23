/**
 * The Performance reader (AECI-940) against the real-D1 harness: real migrations, real
 * rows, real predicates. Every response is parsed with the shared schema it claims.
 */

import {
  type FlooredBreakdown,
  PerformancePairsPageSchema,
  PerformanceProductsPageSchema,
  VendorNoteCodeSchema,
  VendorPerformanceResponseSchema,
  type VendorPerformanceResponse,
} from '@aeci/shared';
import { ARRIVAL_COVERAGE_METRIC, planSuppression } from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  connectorEvidencedPairs,
  integrations,
  metricsDaily,
  outboundClickDaily,
  outboundClickPulls,
  pageViews,
  products,
  productVendors,
  syncServicePairVetoes,
  vendors,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { automationClassFilterForWindow } from './admin-classification';
import {
  PAIR_ATTRIBUTION_STARTS_AT,
  SPA_ENTITY_ATTRIBUTION_SET_BY,
  SPA_ENTITY_ATTRIBUTION_STARTS_AT,
  crawlsWalkQuery,
  inAppNavigationNote,
  flooredBreakdown,
  readVendorPerformance,
  readVendorPerformancePairs,
  readVendorPerformanceProducts,
  viewsWalkQuery,
  type PerformanceTableQuery,
} from './vendor-performance';
import { exportVendorPerformanceCsv } from './vendor-performance-export';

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

async function classify(pageViewId: number, cls: string, version: string, evaluatedAt: string) {
  const day = (
    (await t.get(
      `SELECT substr(created_at, 1, 10) AS d FROM page_views WHERE id = ?`,
      pageViewId,
    )) as { d: string }
  ).d;
  await t.run(
    `INSERT INTO page_view_classifications
         (page_view_id, class, reason_codes, classifier_version, evaluated_at,
          evidence_from, evidence_to, view_day, created_at)
       VALUES (?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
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
  unlisted: 'exclude',
  ...q,
});

async function productsPage(
  q: Partial<PerformanceTableQuery> & { sort?: 'views' | 'pair_views' | 'change' | 'name' } = {},
  vendorId = V,
  mode: 'operator' | 'vendor' = 'operator',
) {
  const body = await readVendorPerformanceProducts(t.db, {
    vendorId,
    mode,
    query: { sort: 'views', ...tableQuery(q), ...(q.sort ? { sort: q.sort } : {}) },
    now: NOW,
  });
  return PerformanceProductsPageSchema.parse(body);
}

async function pairsPage(
  q: Partial<PerformanceTableQuery> & { sort?: 'views' | 'crawls' | 'change' | 'name' } = {},
  mode: 'operator' | 'vendor' = 'operator',
) {
  const body = await readVendorPerformancePairs(t.db, {
    vendorId: V,
    mode,
    query: { sort: 'views', ...tableQuery(q), ...(q.sort ? { sort: q.sort } : {}) },
    now: NOW,
  });
  return PerformancePairsPageSchema.parse(body);
}

const pairPage = { path: '/products/:a/integrations/:b' };

/**
 * In-app navigations (`navigation = 'spa'`). The browser beacon sends
 * `{ route, navigation: 'spa' }`. Since AECI-940 (ruled 2026-12-16) ingest resolves a
 * product or vendor page's id from that path (`resolveEntity` in `page-view-ingest.ts`),
 * so a test that means a current SPA row adds the id. Without it the row is one written
 * before the change. The pair ids always came from the path.
 */
const spa = { navigation: 'spa' as const, writerProvenance: 'browser-spa' };
const spaProductPage = { ...spa, path: '/products/alpha', concretePath: '/products/alpha' };
const spaVendorPage = { ...spa, path: '/vendors/vendor-v', concretePath: '/vendors/vendor-v' };
const spaPairPage = {
  ...spa,
  path: '/products/alpha/integrations/gamma',
  concretePath: '/products/alpha/integrations/gamma',
};

/**
 * True when a vendor can work out a hidden cell of `b`, knowing at worst the hidden
 * cells' sum (`headline` minus the shown cells: a headline can equal the table's sum),
 * that each hidden cell counts 1 to the smallest shown cell, and that at least one is
 * below the floor of 5. Hidden cells carry no flag and sit in key order, so a cell is
 * pinned exactly when a single value fits any of them. A withheld table shows nothing.
 */
function vendorCanDerive(b: FlooredBreakdown, headline: number): boolean {
  if (!('cells' in b)) return false;
  const shown = b.cells.flatMap((c) => (c.count === null ? [] : [c.count]));
  const k = b.cells.length - shown.length;
  if (k === 0) return false;
  const sum = headline - shown.reduce((a, n) => a + n, 0);
  const max = shown.length > 0 ? Math.min(...shown) : sum;
  const fits = (j: number, s: number, needLow: boolean): boolean => {
    if (j === 0) return s === 0 && !needLow;
    for (let v = 1; v <= Math.min(max, s); v += 1) {
      if (fits(j - 1, s - v, needLow && v >= 5)) return true;
    }
    return false;
  };
  const values: number[] = [];
  for (let v = 1; v <= Math.min(max, sum); v += 1) {
    if (fits(k - 1, sum - v, v >= 5)) values.push(v);
  }
  return values.length <= 1;
}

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
    await classify(a1, 'unresolved', 'tc-1', '2026-12-02T00:45:00.000Z');
    await classify(a1, 'identified_automation', 'tc-2', '2026-12-03T00:45:00.000Z');
    const a2 = await view(IN, { productId: P1 });
    await classify(a2, 'suspected_automation', 'tc-1', '2026-12-02T00:45:00.000Z');
    await classify(a2, 'unresolved', 'tc-2', '2026-12-03T00:45:00.000Z');
    const a3 = await view(IN, { productId: P1 }); // no class row on a classified day: kept
    // Day B: classified on the old version only.
    const b1 = await view('2026-12-02', { productId: P1 });
    await classify(b1, 'suspected_automation', 'tc-1', '2026-12-03T00:40:00.000Z');
    // Day C: never classified, so counted unfiltered.
    await views(2, '2026-12-05', { productId: P1 });
    void a3;

    const r = await report();
    // a2, a3, and the two day-C views. a1 and b1 are automation on their day's latest.
    expect(r.totals.product_views.current).toBe(4);
    const codes = r.notes.map((n) => n.code);
    expect(codes).toContain('classification_is_heuristic');
    // Only day C: the empty unclassified days of the window are not counted. The note
    // names the days it counts against: the days with counted views (A and C), not
    // every calendar day of the two periods (AECI-941 follow-up).
    const unclassified = r.notes.find((n) => n.code === 'days_unclassified');
    expect(unclassified?.params).toEqual({ days: 1, days_with_views: 2 });
    expect(unclassified?.message).toMatch(/^1 of the 2 days with counted views /);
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
    await t.run('DELETE FROM page_views');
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
    // The window itself starts before the data: the totals cover 25 of its 30 days.
    expect(r.notes.find((n) => n.code === 'window_partly_measured')).toMatchObject({
      severity: 'warn',
      params: { measured_from: '2026-11-20', measured_days: 25, days: 30 },
    });
    expect(r.notes.find((n) => n.code === 'series_spans_degraded_days')?.params).toEqual({
      degraded_days: 1,
      requested: 60,
    });
  });

  it('compares no previous period that is only partly measured', async () => {
    // The data starts inside the previous period (2026-10-16 to 2026-11-14).
    await t.run('DELETE FROM page_views');
    await views(2, '2026-10-25', { productId: P1 });
    await views(3, IN, { productId: P1 });
    await views(1, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
    const r = await report();
    expect(r.measurement.started_at).toBe('2026-10-25');
    // Ten unmeasured days would read 2 as a real previous count: it is null instead.
    expect(r.totals.product_views).toEqual({ current: 3, previous: null });
    expect(r.totals.pair_views).toEqual({ current: 1, previous: null });
    expect(r.totals.crawls).toEqual({ current: 0, previous: null });
    expect(r.products.rows[0]!.previous).toBeNull();
    expect(r.pairs.rows[0]!.previous).toBeNull();
    expect((await productsPage()).rows[0]!.previous).toBeNull();
    expect((await pairsPage()).rows[0]!.previous).toBeNull();
    expect(r.previous_series.find((d) => d.day === '2026-10-24')).toMatchObject({
      reason: 'before_measurement',
    });
    expect(r.previous_series.find((d) => d.day === '2026-10-25')).toMatchObject({
      product_views: 2,
    });
    // The current window is whole, so no partial-window note.
    expect(r.notes.map((n) => n.code)).not.toContain('window_partly_measured');
  });

  it('treats the retention floor as the start of measurement', async () => {
    // A row older than the retention (the prune would delete it): measurement is still
    // bounded by the retention's oldest day, 2025-11-10.
    await view('2025-10-01', { productId: P1 });
    await views(2, '2025-11-12', { productId: P1 });
    // Window 2025-11-12..20; previous 2025-11-03..11 crosses the floor.
    const r = await report({ from: '2025-11-12', to: '2025-11-20' });
    expect(r.measurement.started_at).toBe('2025-10-01');
    expect(r.measurement.earliest_available_day).toBe('2025-11-10');
    expect(r.totals.product_views).toEqual({ current: 2, previous: null });
    expect(r.previous_series.find((d) => d.day === '2025-11-09')).toMatchObject({
      reason: 'before_measurement',
    });
    expect(r.notes.map((n) => n.code)).not.toContain('window_partly_measured');
    // A window starting on the floor itself is whole, with no previous period.
    const edge = await report({ from: '2025-11-10', to: '2025-11-20' });
    expect(edge.totals.product_views.previous).toBeNull();
    expect(edge.notes.map((n) => n.code)).not.toContain('window_partly_measured');
  });

  it('counts the last millisecond of `to` and nothing of the next day', async () => {
    await view(IN, { productId: P1, createdAt: '2026-12-14T23:59:59.999Z' });
    await view(IN, { productId: P1, createdAt: '2026-12-15T00:00:00.000Z' });
    await view(IN, { productId: P1, createdAt: '2026-11-15T00:00:00.000Z' });
    await view(IN, { productId: P1, createdAt: '2026-11-14T23:59:59.999Z' });
    const r = await report();
    expect(r.totals.product_views).toEqual({ current: 2, previous: 1 });
    expect(r.series.at(-1)).toMatchObject({ day: '2026-12-14', product_views: 1 });
    expect(r.series[0]).toMatchObject({ day: '2026-11-15', product_views: 1 });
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
    await t.run(`UPDATE vendors SET claim_ended_at = '2026-12-01T00:00:00.000Z' WHERE id = ?`, V);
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
    // SPA hops on a pair page, as ingest writes them: pair ids from the path, no
    // product id. They count as views and countries, never as sources.
    await views(3, IN, {
      ...spaPairPage,
      pairProductAId: P1,
      pairProductBId: P3,
      cfCountry: 'US',
      referrerSource: 'Direct',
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
    // FR (4) is floored; DE (6) joins it so the hidden pair sums to 10. Both show as
    // the key alone, last, in key order: nothing tells which is the floored one.
    expect(r.countries.cells).toEqual([
      { key: 'US', count: 23, below_floor: false, complementary: false },
      { key: 'DE', count: null },
      { key: 'FR', count: null },
    ]);
    // The headline equals the country sum, so a vendor knows DE + FR = 10.
    const headline = r.totals.product_views.current + r.totals.pair_views.current;
    expect(headline).toBe(33);
    expect(vendorCanDerive(r.countries, headline)).toBe(false);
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
    // the hidden pair in vendor mode.
    expect(r.totals.product_views.current + r.totals.pair_views.current).toBe(33);
    expect(r.notes.find((n) => n.code === 'small_group_suppressed')?.message).toContain(
      'A vendor sees the marked source and country cells as "Hidden for privacy"',
    );
  });

  it('withholds a small sample from a vendor and flags it for the operator', async () => {
    await views(6, IN, { productId: P1, cfCountry: 'US' });
    await views(3, IN, { productId: P1, cfCountry: 'DE' });
    const v = await report({}, 'vendor');
    expect(v.countries).toEqual({ unavailable: 'small_sample', rows: 9, cause: 'too_few_views' });
    const o = await report();
    expect(o.countries).toMatchObject({
      small_sample: true,
      withheld_cause: 'too_few_views',
      total: 9,
    });
  });

  it('never leaves exactly one floored cell with nothing to hide beside it', () => {
    const lone = new Map([['Google', 3]]);
    // Enough views, so the cause is the small group, and its message never asks for more views.
    expect(flooredBreakdown(lone, 'vendor', 40)).toEqual({
      unavailable: 'small_sample',
      rows: 40,
      cause: 'protects_small_groups',
    });
    expect(flooredBreakdown(lone, 'operator', 40)).toMatchObject({
      small_sample: true,
      withheld_cause: 'protects_small_groups',
      total: 3,
    });
  });

  /**
   * The four tables the AECI-940 review showed leaking under the first rule. Each is
   * read as a vendor would: the country sum is known (it equals the headline), and the
   * test asks whether any hidden count follows from it.
   */
  it.each([
    ['US 100, GB 1, DE 1', { US: 100, GB: 1, DE: 1 }],
    ['US 100, GB 2, DE 1', { US: 100, GB: 2, DE: 1 }],
    ['US 100, FR 5, GB 1', { US: 100, FR: 5, GB: 1 }],
    ['US 100, CA 5, FR 5, GB 2', { US: 100, CA: 5, FR: 5, GB: 2 }],
  ])('vendor mode: no hidden count can be worked out of %s', (_name, table) => {
    const counts = new Map(Object.entries(table));
    const headline = [...counts.values()].reduce((a, b) => a + b, 0);
    const v = flooredBreakdown(counts, 'vendor', headline);
    expect(vendorCanDerive(v, headline)).toBe(false);
    if ('cells' in v) {
      // No flags at all on a hidden cell, and hidden cells last in key order.
      const hidden = v.cells.filter((c) => c.count === null);
      expect(hidden.every((c) => Object.keys(c).sort().join() === 'count,key')).toBe(true);
      expect(hidden.map((c) => c.key)).toEqual(hidden.map((c) => c.key).sort());
      expect(v.cells.slice(-hidden.length)).toEqual(hidden);
    }
    // The operator keeps every exact count and the markers, flagged when withheld.
    const o = flooredBreakdown(counts, 'operator', headline);
    expect('cells' in o && o.cells.map((c) => c.count)).toEqual(
      [...counts.values()].sort((a, b) => b - a),
    );
    expect('cells' in o && o.total).toBe(headline);
    expect('cells' in o && o.small_sample === true).toBe(!('cells' in v));
  });

  /**
   * The four leak cases of the AECI-940 review, plus the coordinator's example, under
   * rule N as ruled 2026-12-16 (at least 2 hidden cells summing to at least the floor).
   * The expected shape is also checked against `planSuppression`, so the two cannot drift.
   */
  it.each([
    // Hidden sum 2 is under 5, and US is the only cell left to join: withheld.
    { table: { US: 100, GB: 1, DE: 1 }, shown: null },
    // Hidden sum 3 is under 5: withheld the same way.
    { table: { US: 100, GB: 2, DE: 1 }, shown: null },
    // GB 1 alone is one cell: FR 5 joins it, summing to 6.
    { table: { US: 100, FR: 5, GB: 1 }, shown: ['US'] },
    // GB 2 alone is one cell: FR, the later of the two 5s in key order, joins it.
    { table: { US: 100, CA: 5, FR: 5, GB: 2 }, shown: ['US', 'CA'] },
    // Three floored cells summing to 6 meet both thresholds: US shown, three hidden.
    { table: { US: 40, CA: 3, GB: 2, IN: 1 }, shown: ['US'] },
  ])('vendor mode hides the cells rule N asks for in $table', ({ table, shown }) => {
    const entries = Object.entries(table).sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]));
    const plan = planSuppression(entries.map(([, n]) => n));
    const v = flooredBreakdown(new Map(entries), 'vendor', 112);
    expect(plan.withhold).toBe(shown === null);
    if (shown === null) {
      expect(v).toEqual({ unavailable: 'small_sample', rows: 112, cause: 'protects_small_groups' });
      return;
    }
    const hidden = new Set([...plan.belowFloor, ...plan.complementary]);
    expect(entries.filter((_, i) => !hidden.has(i)).map(([key]) => key)).toEqual(shown);
    const shownCells = entries
      .filter((_, i) => !hidden.has(i))
      .map(([key, count]) => ({ key, count, below_floor: false, complementary: false }));
    const hiddenCells = entries
      .filter((_, i) => hidden.has(i))
      .map(([key]) => ({ key, count: null }))
      .sort((a, b) => compareText(a.key, b.key));
    expect(v).toEqual({ cells: [...shownCells, ...hiddenCells] });
  });
});

describe('partial failure', () => {
  it('returns the rest of the report when the crawl read throws', async () => {
    await views(2, IN, { productId: P1 });
    const stop = t.onStatement((source) => {
      if (source.includes('"is_bot" = true')) throw new Error('boom');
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
      stop();
      warn.mockRestore();
    }
  });
});

describe('in-app navigation (SPA), AECI-940', () => {
  it('counts SPA views of product and profile pages once they carry their ids', async () => {
    await views(2, IN, { productId: P1 }); // arrivals
    await views(1, IN, { path: '/vendors/:slug', vendorId: V });
    // As ingest writes them since AECI-940: the id resolved from the concrete path.
    await views(4, IN, { ...spaProductPage, productId: P1, referrerSource: 'Direct' });
    await views(3, IN, { ...spaVendorPage, vendorId: V, referrerSource: 'Direct' });
    await views(5, IN, { ...spaPairPage, pairProductAId: P1, pairProductBId: P3 });
    // Written before AECI-940: no id, so it counts for nobody until the backfill.
    await views(6, IN, spaProductPage);
    const r = await report();
    expect(r.totals.product_views.current).toBe(6);
    expect(r.totals.profile_views).toEqual({ current: 4, previous: 0 });
    expect(r.totals.pair_views.current).toBe(5);
    // Once each: an SPA product row has no pair ids, so it is never a pair view too.
    expect(r.products.rows.find((p) => p.product.id === P1)).toMatchObject({
      views: 6,
      pair_views: 5,
    });
    const day = r.series.find((d) => d.day === IN);
    expect(day && !('unavailable' in day) && [day.profile_views, day.product_views]).toEqual([
      4, 6,
    ]);
  });

  it('keeps sources to arrivals, while countries count every view', async () => {
    await views(10, IN, { productId: P1, referrerSource: 'Google', cfCountry: 'US' });
    await views(10, IN, {
      ...spaProductPage,
      productId: P1,
      referrerSource: 'Direct',
      cfCountry: 'US',
    });
    const r = await report();
    if (!('cells' in r.sources) || !('cells' in r.countries)) throw new Error('withheld');
    // The SPA rows' same-origin referrer reads Direct. Sources leave them out.
    expect(r.sources.cells.map((c) => [c.key, c.count])).toEqual([['Google', 10]]);
    expect(r.countries.cells.map((c) => [c.key, c.count])).toEqual([['US', 20]]);
  });

  it('states no seam while SPA_ENTITY_ATTRIBUTION_STARTS_AT is unset', async () => {
    await views(2, IN, { productId: P1 });
    for (const mode of ['operator', 'vendor'] as const) {
      const r = await report({}, mode);
      expect(r.notes.map((n) => n.code)).not.toContain('in_app_navigation_counted_from');
      expect(r.notes.map((n) => n.code)).not.toContain('views_exclude_in_app_navigation');
    }
  });

  it('dates the seam for a span that starts before it, in either mode', () => {
    // The default window's previous period starts 2026-10-16.
    const note = inAppNavigationNote('2026-10-16', '2026-12-17');
    expect(note).toMatchObject({
      code: 'in_app_navigation_counted_from',
      severity: 'info',
      params: { since: '2026-12-17' },
    });
    expect(note?.message).toContain('from 2026-12-17');
    // Both payloads accept it: it is in the vendor subset.
    expect(VendorNoteCodeSchema.safeParse(note?.code).success).toBe(true);
    expect(inAppNavigationNote('2026-12-17', '2026-12-17')).toBeNull();
    expect(inAppNavigationNote('2026-10-16', null)).toBeNull();
  });

  it('fails CI if the seam is still a placeholder after its set-by day', () => {
    const today = new Date().toISOString().slice(0, 10);
    if (SPA_ENTITY_ATTRIBUTION_STARTS_AT === null) {
      // SET AT DEPLOY: write the production deploy day into the constant.
      expect(
        today <= SPA_ENTITY_ATTRIBUTION_SET_BY,
        `SPA_ENTITY_ATTRIBUTION_STARTS_AT is still null after ${SPA_ENTITY_ATTRIBUTION_SET_BY}`,
      ).toBe(true);
    } else {
      expect(SPA_ENTITY_ATTRIBUTION_STARTS_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // The ruling is dated 2026-12-16, so the change cannot have shipped before it.
      expect(SPA_ENTITY_ATTRIBUTION_STARTS_AT >= '2026-12-16').toBe(true);
    }
  });
});

describe('review follow-ups', () => {
  it('sorts pairs by the displayed names, not by id order', async () => {
    const P5 = u(15);
    await t.db
      .insert(products)
      .values({ id: P5, slug: 'aardvark', name: 'aardvark', promotionStatus: 'promoted' });
    await t.db.insert(productVendors).values({ productId: P5, vendorId: V });
    await views(1, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P2 }); // Alpha + Beta
    // Gamma has the lower id, so id order would put it first and sort this pair last.
    await views(1, IN, { ...pairPage, pairProductAId: P3, pairProductBId: P5 });
    const names = async (dir: 'asc' | 'desc') =>
      (await pairsPage({ sort: 'name', dir })).rows.map((r) => r.pair_key);
    expect(await names('asc')).toEqual([`${P3}:${P5}`, `${P1}:${P2}`]);
    expect(await names('desc')).toEqual([`${P1}:${P2}`, `${P3}:${P5}`]);
  });

  it('puts rows with no previous figure last in a change sort, never as zero', async () => {
    await t.run('DELETE FROM page_views');
    // Measurement starts inside the window: no previous figure for any row.
    await views(3, IN, { productId: P2 });
    await views(1, IN, { productId: P1 });
    await views(2, IN, { ...pairPage, pairProductAId: P2, pairProductBId: P3 });
    await views(1, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
    for (const dir of ['asc', 'desc'] as const) {
      // Every change is unknown, so the name decides. As zeros, Beta would lead `desc`.
      expect((await productsPage({ sort: 'change', dir })).rows.map((r) => r.product.name)).toEqual(
        ['Alpha', 'Beta'],
      );
      expect((await pairsPage({ sort: 'change', dir })).rows.map((r) => r.pair_key)).toEqual([
        `${P1}:${P3}`,
        `${P2}:${P3}`,
      ]);
    }
  });

  it('words notes for the vendor in vendor mode', async () => {
    await views(20, IN, { productId: P1, cfCountry: 'US' });
    await views(6, IN, { productId: P1, cfCountry: 'DE' });
    await views(4, IN, { productId: P1, cfCountry: 'FR' });
    const v = await report({}, 'vendor');
    for (const n of v.notes) expect(n.message).not.toMatch(/\b(a|the) vendor\b/i);
    expect(v.notes.map((n) => n.code)).toContain('small_group_suppressed');
  });

  it('counts a pair row with one side unresolved for the vendor, but lists no pair', async () => {
    await views(2, IN, { ...pairPage, pairProductAId: P1, pairProductBId: null });
    await views(1, IN, { ...pairPage, pairProductAId: null, pairProductBId: P2 });
    const r = await report();
    expect(r.totals.pair_views.current).toBe(3);
    const row = (id: string) => r.products.rows.find((p) => p.product.id === id);
    expect(row(P1)?.pair_views).toBe(2);
    expect(row(P2)?.pair_views).toBe(1);
    expect(r.pairs.rows).toEqual([]);
    expect((await pairsPage()).total).toBe(0);
  });

  it('reads a vendor with no products: its profile only', async () => {
    const Z = u(4);
    await t.db.insert(vendors).values({ id: Z, slug: 'vendor-z', companyName: 'Vendor Z' });
    await views(2, IN, { path: '/vendors/:slug', vendorId: Z });
    await views(3, IN, { productId: P1 });
    const r = await report({}, 'operator', Z);
    expect(r.scope.products).toEqual([]);
    expect(r.totals.profile_views).toEqual({ current: 2, previous: 0 });
    expect(r.totals.product_views).toEqual({ current: 0, previous: 0 });
    expect(r.products).toMatchObject({ rows: [], total: 0, zero_activity: 0 });
    expect(r.pairs).toMatchObject({ rows: [], total: 0, zero_activity: 0 });
    expect(await productsPage({}, Z)).toMatchObject({ rows: [], total: 0 });
  });

  it('serves the table endpoints the same in vendor mode: no floor applies to them', async () => {
    await views(3, IN, { productId: P1 });
    await views(2, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
    await views(1, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3, isBot: true });
    // Only the floor_mode echo differs: neither table carries a floored cell.
    const same = <T extends { floor_mode: string }>(p: T) => ({ ...p, floor_mode: 'x' });
    expect(same(await productsPage({}, V, 'vendor'))).toEqual(
      same(await productsPage({}, V, 'operator')),
    );
    expect(same(await pairsPage({}, 'vendor'))).toEqual(same(await pairsPage({}, 'operator')));
  });

  it('narrows crawls to the picked product, pair pages included', async () => {
    const bot = { isBot: true, botName: 'Googlebot' };
    await views(2, IN, { productId: P1, ...bot });
    await views(3, IN, { productId: P2, ...bot });
    await views(1, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3, ...bot });
    await views(4, IN, { path: '/vendors/:slug', vendorId: V, ...bot });
    const r = await report({ product: P1 });
    expect(r.totals.crawls).toEqual({ current: 3, previous: 0 });
    if (!('groups' in r.crawls)) throw new Error('crawls failed');
    expect(r.crawls.groups[0]).toEqual({
      group: 'search_indexing',
      count: 3,
      crawlers: [{ bot_name: 'Googlebot', count: 3 }],
    });
    // Crawls are not activity, so the pair sits in the folded rows.
    const pairs = await pairsPage({ product: P1, zero: 'only' });
    expect(pairs.rows).toMatchObject([{ pair_key: `${P1}:${P3}`, crawls: 1 }]);
  });

  it('returns the rest of a vendor report when the breakdown read throws', async () => {
    await views(25, IN, { productId: P1 });
    const stop = t.onStatement((source) => {
      if (source.includes(`"navigation" = 'spa'`)) throw new Error('boom');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await report({}, 'vendor');
      expect(r.sources).toEqual({ unavailable: 'failed' });
      expect(r.countries).toEqual({ unavailable: 'failed' });
      expect(r.totals.product_views.current).toBe(25);
      const codes = r.notes.map((n) => n.code);
      expect(r.notes.find((n) => n.code === 'partial_failure')?.params).toEqual({
        section: 'breakdowns',
      });
      expect(codes).not.toContain('small_group_suppressed');
      expect(codes).not.toContain('referrer_source_is_unverified');
    } finally {
      stop();
      warn.mockRestore();
    }
  });
});

/**
 * The tables list only what the public site shows (ruled 2026-12-16, P and Q: off by
 * default, behind the "not on the public site" toggle; spec §4.4 "As built, the reader"). The pair page and the product page's Integrations list read
 * `liveIntegrationWhere` / `liveEvidencedPairWhere` (`routes/integrations.ts`): a row is
 * live when it is not retired, not vetoed by an endpoint vendor (AECI-2042) and touches
 * no hidden product as source, target or connector. A product page reads
 * `visibleProductWhere`. Each hidden state is seeded the way its write path leaves it,
 * with views in the window, and none of them may be listed or named. Their views stay
 * in the headline totals.
 */
describe('what the public site does not show', () => {
  const S = u(20); // Syncer: a visible Sync Service connector, W's
  const C = u(21); // Hidden Hub: a connector AECi hid
  const H = u(15); // Hushed: W's product, hidden
  const E = u(16); // Epsilon: W's product
  const Z = u(17); // Zeta: W's product
  const Y = u(18); // Eta: W's product
  const Q = u(19); // Quiet: V's own product, hidden
  const HIDDEN_AT = '2026-11-25T10:00:00.000Z';
  const VETOED_AT = '2026-11-26T10:00:00.000Z';

  async function seedHiddenStates() {
    await t.db.insert(products).values([
      { id: H, slug: 'hushed', name: 'Hushed', promotionStatus: 'promoted', hiddenAt: HIDDEN_AT },
      { id: E, slug: 'epsilon', name: 'Epsilon', promotionStatus: 'promoted' },
      { id: Z, slug: 'zeta', name: 'Zeta', promotionStatus: 'promoted' },
      { id: Y, slug: 'eta', name: 'Eta', promotionStatus: 'promoted' },
      { id: Q, slug: 'quiet', name: 'Quiet', promotionStatus: 'promoted', hiddenAt: HIDDEN_AT },
      {
        id: S,
        slug: 'syncer',
        name: 'Syncer',
        productRole: 'connector',
        connectorKind: 'sync_service',
        promotionStatus: 'promoted',
      },
      {
        id: C,
        slug: 'hidden-hub',
        name: 'Hidden Hub',
        productRole: 'connector',
        connectorKind: 'integration_platform',
        promotionStatus: 'promoted',
        hiddenAt: HIDDEN_AT,
      },
    ]);
    await t.db.insert(productVendors).values([
      { productId: H, vendorId: W },
      { productId: E, vendorId: W },
      { productId: Z, vendorId: W },
      { productId: Y, vendorId: W },
      { productId: S, vendorId: W },
      { productId: C, vendorId: W },
      { productId: Q, vendorId: V },
    ]);
    await t.db.insert(integrations).values([
      // 1. Retired by its owner, which is V: V's own doing.
      {
        id: 'i-retired',
        sourceProductId: P1,
        targetProductId: P3,
        builtByVendorId: V,
        retiredAt: '2026-11-20T00:00:00.000Z',
        retiredBy: 'owner',
      },
      // 2. A Sync Service row an endpoint vendor vetoed (AECI-2042).
      {
        id: 'i-vetoed',
        sourceProductId: P2,
        targetProductId: P3,
        poweredByProductId: S,
        mechanismKind: 'iPaaS',
        vetoedAt: VETOED_AT,
      },
      // 4. Live in itself, but the other endpoint is hidden.
      { id: 'i-hidden-end', sourceProductId: P2, targetProductId: H },
      // 7. Live in itself, but the vendor's own endpoint is hidden.
      { id: 'i-hidden-own', sourceProductId: P1, targetProductId: Q },
      // 8. Vetoed with no views: it must not count as a no-activity row either.
      {
        id: 'i-vetoed-quiet',
        sourceProductId: P4,
        targetProductId: E,
        poweredByProductId: S,
        mechanismKind: 'iPaaS',
        vetoedAt: VETOED_AT,
      },
      // Controls. A live edge with no docs link.
      { id: 'i-live', sourceProductId: P1, targetProductId: P4 },
      // A retired edge beside a live evidenced pair: the pair stays listed.
      {
        id: 'i-retired-beside-live',
        sourceProductId: P2,
        targetProductId: Z,
        retiredAt: '2026-11-20T00:00:00.000Z',
        retiredBy: 'aeci',
      },
    ]);
    await t.db.insert(connectorEvidencedPairs).values([
      // 3. A vetoed evidenced pair.
      {
        id: 'e-vetoed',
        productAId: P1,
        productBId: E,
        connectorProductId: S,
        direction: 'both',
        vetoedAt: VETOED_AT,
      },
      // 5. Live in itself, but its connector is hidden.
      {
        id: 'e-hidden-hub',
        productAId: P2,
        productBId: E,
        connectorProductId: C,
        direction: 'both',
      },
      // 6. Retired.
      {
        id: 'e-retired',
        productAId: P1,
        productBId: Z,
        connectorProductId: S,
        direction: 'both',
        retiredAt: '2026-11-20T00:00:00.000Z',
        retiredBy: 'aeci',
      },
      // Control: live, beside the retired `integrations` row.
      { id: 'e-live', productAId: P2, productBId: Z, connectorProductId: S, direction: 'both' },
    ]);
    await t.db.insert(syncServicePairVetoes).values([
      {
        integrationId: 'i-vetoed',
        connectorProductId: S,
        productAId: P2,
        productBId: P3,
        vendorId: V,
        vendorName: 'Vendor V',
        reason: 'We do not support this',
        reasonCode: 'not_supported',
        filedAt: VETOED_AT,
      },
      {
        evidencedPairId: 'e-vetoed',
        connectorProductId: S,
        productAId: P1,
        productBId: E,
        vendorId: V,
        vendorName: 'Vendor V',
        reason: 'We do not support this',
        reasonCode: 'not_supported',
        filedAt: VETOED_AT,
      },
      {
        integrationId: 'i-vetoed-quiet',
        connectorProductId: S,
        productAId: P4,
        productBId: E,
        vendorId: W,
        vendorName: 'Vendor W',
        reason: 'We do not support this',
        reasonCode: 'not_supported',
        filedAt: VETOED_AT,
      },
    ]);
    // Six views each, over every suggestion threshold, viewed before the state changed.
    for (const [a, b] of [
      [P1, P3],
      [P2, P3],
      [P1, E],
      [P2, H],
      [P2, E],
      [P1, Z],
      [P1, Q],
      [P1, P4],
    ] as const) {
      await views(6, IN, { ...pairPage, pairProductAId: a, pairProductBId: b });
    }
    await views(6, IN, { productId: Q }); // "How teams use it" is empty
    await views(1, IN, { ...pairPage, pairProductAId: P2, pairProductBId: Y }); // no edge at all
    await views(1, IN, { ...pairPage, pairProductAId: P2, pairProductBId: Z });
  }

  // By views, then the displayed name: Beta and Eta before Beta and Zeta.
  const LISTED = [`${P1}:${P4}`, `${P2}:${Y}`, `${P2}:${Z}`];
  const UNLISTED_NAMES = ['Gamma', 'Epsilon', 'Hushed', 'Hidden Hub', 'Quiet'];

  it('lists no pair that is retired, vetoed or touches a hidden product, and keeps the views', async () => {
    await seedHiddenStates();
    const r = await report();
    expect(r.pairs.rows.map((p) => p.pair_key)).toEqual(LISTED);
    expect(r.pairs).toMatchObject({ total: 3, zero_activity: 0 });
    expect(r.pairs.rows.find((p) => p.pair_key === `${P2}:${Z}`)?.relation).toEqual({
      tier: 'delivered',
      via: { id: S, name: 'Syncer', slug: 'syncer' },
    });
    expect(r.pairs.rows.find((p) => p.pair_key === `${P2}:${Y}`)?.relation.tier).toBeNull();
    // The headline still counts every view: 8 pairs x 6, plus 1 and 1.
    expect(r.totals.pair_views.current).toBe(50);
    expect(r.totals.product_views.current).toBe(6);

    const all = await pairsPage({ limit: 100 });
    expect(all.rows.map((p) => p.pair_key)).toEqual(LISTED);
    const zeros = await pairsPage({ zero: 'only', limit: 100 });
    expect(zeros).toMatchObject({ rows: [], total: 3, zero_activity: 0 });
    for (const name of UNLISTED_NAMES) {
      expect((await pairsPage({ q: name })).total).toBe(0);
    }
  });

  it('lists no hidden product of its own, refuses it as the filter, and keeps its views', async () => {
    await seedHiddenStates();
    const r = await report();
    expect(r.scope.products.map((p) => p.name)).toEqual(['Alpha', 'Beta', 'Delta']);
    const products = await productsPage({ limit: 100 });
    expect(products.rows.map((p) => p.product.name)).toEqual(['Alpha', 'Beta', 'Delta']);
    expect((await productsPage({ zero: 'only' })).rows).toEqual([]);
    // Alpha's pair views still count the hidden pairs it was viewed on.
    expect(products.rows.find((p) => p.product.id === P1)?.pair_views).toBe(30);
    await expect(report({ product: Q })).rejects.toMatchObject({ status: 404 });
  });

  it('suggests nothing about a hidden pair or product', async () => {
    await seedHiddenStates();
    const r = await report();
    const named = JSON.stringify(r.suggestions);
    for (const name of UNLISTED_NAMES) expect(named).not.toContain(name);
    // The live edge with no docs link still fires.
    expect(r.suggestions.map((s) => s.kind)).toEqual(['missing_docs_link']);
  });

  it('writes no hidden pair or product to the CSV, and says why the tables sum short', async () => {
    await seedHiddenStates();
    const { csv } = await exportVendorPerformanceCsv(t.db, {
      vendorId: V,
      mode: 'vendor',
      query: {},
      now: NOW,
    });
    for (const name of UNLISTED_NAMES) expect(csv).not.toContain(name);
    expect(csv).toMatch(/definition,,,unlisted,/);
    expect(csv).toContain('about,,,unlisted_rows,,excluded,,');
  });

  // ── The toggle (ruled 2026-12-16, P and Q) and its vendor-mode boundary ──
  //
  // Operator mode sees every unlisted pair with views, with its reasons:
  //   P1:P3 retired by V itself     P2:P3 vetoed by V       P1:E vetoed by V
  //   P1:Q  V's own product hidden  P2:H  W's product hidden
  //   P2:E  W's connector hidden    P1:Z  retired by AECi
  // Vendor mode sees only the first four: its own doing or its own record.
  const OPERATOR_UNLISTED: Record<string, string[]> = {
    [`${P1}:${P3}`]: ['retired'],
    [`${P2}:${P3}`]: ['vetoed'],
    [`${P1}:${E}`]: ['vetoed'],
    [`${P1}:${Q}`]: ['product_hidden'],
    [`${P2}:${H}`]: ['product_hidden'],
    [`${P2}:${E}`]: ['product_hidden'],
    [`${P1}:${Z}`]: ['retired'],
  };
  const VENDOR_UNLISTED = [`${P1}:${P3}`, `${P2}:${P3}`, `${P1}:${E}`, `${P1}:${Q}`];
  const NOT_FOR_VENDOR = ['Hushed', 'Hidden Hub'];

  it('operator: counts every unlisted pair with views, and lists each with its reasons when asked', async () => {
    await seedHiddenStates();
    const r = await report();
    // The summary never lists them, but carries the toggle's count.
    expect(r.pairs).toMatchObject({ floor_mode: 'operator', total: 3, unlisted: 7 });
    expect(r.pairs.rows.every((p) => p.unlisted === undefined)).toBe(true);

    const off = await pairsPage({ limit: 100 });
    expect(off).toMatchObject({ total: 3, unlisted: 7 });
    const on = await pairsPage({ limit: 100, unlisted: 'include' });
    expect(on).toMatchObject({ total: 10, unlisted: 7, zero_activity: 0 });
    const marked = Object.fromEntries(
      on.rows.flatMap((p) =>
        p.unlisted && 'reasons' in p.unlisted ? [[p.pair_key, p.unlisted.reasons]] : [],
      ),
    );
    expect(marked).toEqual(OPERATOR_UNLISTED);
    // The listed rows are unchanged and keep their relation. An unlisted row has none.
    for (const p of on.rows) {
      if (p.unlisted) expect(p.relation).toEqual({ tier: null, via: null });
    }
    expect(on.rows.filter((p) => !p.unlisted).map((p) => p.pair_key)).toEqual(LISTED);
    // The no-activity fold never gains an unlisted row (P4:E is vetoed with no views).
    expect(await pairsPage({ zero: 'only', unlisted: 'include' })).toMatchObject({
      rows: [],
      zero_activity: 0,
    });
  });

  it('operator: sort, search and paging treat the unlisted rows as rows of the same table', async () => {
    await seedHiddenStates();
    const byName = await pairsPage({ limit: 100, unlisted: 'include', sort: 'name' });
    const names = byName.rows.map((p) =>
      [p.products[0].name, p.products[1].name].sort(compareText).join(' / '),
    );
    expect(names).toEqual([...names].sort(compareText));
    // Paging walks the same order, with no repeat and no gap.
    const first = await pairsPage({ limit: 4, unlisted: 'include', sort: 'name' });
    const rest = await pairsPage({ offset: 4, limit: 25, unlisted: 'include', sort: 'name' });
    expect([...first.rows, ...rest.rows].map((p) => p.pair_key)).toEqual(
      byName.rows.map((p) => p.pair_key),
    );
    // Search narrows the toggle's count too: Gamma is on two unlisted pairs, none listed.
    expect(await pairsPage({ q: 'Gamma' })).toMatchObject({ total: 0, unlisted: 2 });
    const gamma = await pairsPage({ q: 'Gamma', unlisted: 'include' });
    expect(gamma.rows.map((p) => p.pair_key).sort()).toEqual([`${P1}:${P3}`, `${P2}:${P3}`]);
  });

  it('vendor: counts and lists only its own doing, with no reason and no other party named', async () => {
    await seedHiddenStates();
    const r = await report({}, 'vendor');
    expect(r.pairs).toMatchObject({ floor_mode: 'vendor', unlisted: VENDOR_UNLISTED.length });
    const on = await pairsPage({ limit: 100, unlisted: 'include' }, 'vendor');
    expect(on.unlisted).toBe(VENDOR_UNLISTED.length);
    const unlisted = on.rows.filter((p) => p.unlisted);
    expect(unlisted.map((p) => p.pair_key).sort()).toEqual([...VENDOR_UNLISTED].sort());
    for (const p of unlisted) expect(p.unlisted).toEqual({});
    const wire = JSON.stringify(on);
    for (const name of NOT_FOR_VENDOR) expect(wire).not.toContain(name);
    expect(wire).not.toContain('reasons');
    // A search for a name it may not see finds nothing, and counts nothing.
    for (const name of NOT_FOR_VENDOR) {
      expect(await pairsPage({ q: name, unlisted: 'include' }, 'vendor')).toMatchObject({
        rows: [],
        total: 0,
        unlisted: 0,
      });
    }
  });

  it('vendor: a pair another vendor also vetoed is not its own doing', async () => {
    await seedHiddenStates();
    await t.db.insert(syncServicePairVetoes).values({
      evidencedPairId: 'e-vetoed',
      connectorProductId: S,
      productAId: P1,
      productBId: E,
      vendorId: W,
      vendorName: 'Vendor W',
      reason: 'We do not support this',
      reasonCode: 'not_supported',
      filedAt: VETOED_AT,
    });
    const on = await pairsPage({ limit: 100, unlisted: 'include' }, 'vendor');
    expect(on.rows.some((p) => p.pair_key === `${P1}:${E}`)).toBe(false);
    expect(on.unlisted).toBe(VENDOR_UNLISTED.length - 1);
    // The operator still sees it, vetoed.
    const op = await pairsPage({ limit: 100, unlisted: 'include' });
    expect(op.rows.find((p) => p.pair_key === `${P1}:${E}`)?.unlisted).toEqual({
      reasons: ['vetoed'],
    });
  });

  it('vendor: a retire by the owner of record is its own only when it is that owner', async () => {
    await seedHiddenStates();
    await t.db
      .update(integrations)
      .set({ builtByVendorId: W })
      .where(eq(integrations.id, 'i-retired'));
    const on = await pairsPage({ limit: 100, unlisted: 'include' }, 'vendor');
    expect(on.rows.some((p) => p.pair_key === `${P1}:${P3}`)).toBe(false);
    expect(on.unlisted).toBe(VENDOR_UNLISTED.length - 1);
  });

  it('both modes: its own hidden product is a Products row behind the toggle', async () => {
    await seedHiddenStates();
    for (const mode of ['operator', 'vendor'] as const) {
      const r = await report({}, mode);
      expect(r.products).toMatchObject({ total: 3, unlisted: 1 });
      expect(r.products.rows.map((p) => p.product.name)).not.toContain('Quiet');
      const on = await productsPage({ limit: 100, unlisted: 'include' }, V, mode);
      expect(on).toMatchObject({ total: 4, unlisted: 1, zero_activity: 0 });
      const quiet = on.rows.find((p) => p.product.id === Q);
      expect(quiet?.views).toBe(6);
      expect(quiet?.unlisted).toEqual(mode === 'operator' ? { reasons: ['product_hidden'] } : {});
    }
    // Still never the product filter, and never a suggestion.
    await expect(report({ product: Q })).rejects.toMatchObject({ status: 404 });
  });

  it('none: a vendor with nothing unlisted counts zero, so the page renders no toggle', async () => {
    await views(3, IN, { productId: P1 });
    for (const mode of ['operator', 'vendor'] as const) {
      const r = await report({}, mode);
      expect(r.products.unlisted).toBe(0);
      expect(r.pairs.unlisted).toBe(0);
    }
  });

  it('never lists an unlisted pair on clicks alone; with a view it does, clicks in the CSV (AECI-940)', async () => {
    await seedHiddenStates();
    // Every day of both periods stored, and one delivered click on the vetoed P4:E page.
    const days: string[] = [];
    for (let d = '2026-10-16'; d <= '2026-12-14'; ) {
      days.push(d);
      d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    }
    const at = '2026-12-15T02:25:00.000Z';
    for (const day of days) {
      await t.db.insert(outboundClickPulls).values({
        day,
        rows: 0,
        clicks: 0,
        unattributed: 0,
        pulledAt: at,
        source: 'manual',
      });
    }
    await t.db.insert(outboundClickDaily).values({
      day: IN,
      sourceEntityType: 'pair',
      sourceKey: `${P4}:${E}`,
      ownerKey: V,
      linkOrigin: 'vendor',
      linkPurpose: 'docs',
      pairProductAId: P4,
      pairProductBId: E,
      ownerVendorId: V,
      clicks: 2,
      pulledAt: at,
    });
    const csvOp = async () =>
      (
        await exportVendorPerformanceCsv(t.db, {
          vendorId: V,
          mode: 'operator',
          query: { unlisted: 'include' },
          now: NOW,
        })
      ).csv;

    // Clicks are browser-reported and can be forged: they never make a row exist.
    const before = await pairsPage({ limit: 100, unlisted: 'include' });
    expect(before.rows.some((p) => p.pair_key === `${P4}:${E}`)).toBe(false);
    expect(await csvOp()).not.toContain(`${P4}:${E}`);

    // One counted view makes it a row by the views rules, and then its clicks show.
    await views(1, IN, { ...pairPage, pairProductAId: P4, pairProductBId: E });
    const after = await pairsPage({ limit: 100, unlisted: 'include' });
    expect(after.rows.find((p) => p.pair_key === `${P4}:${E}`)).toMatchObject({
      views: 1,
      outbound_clicks: { to_you: 2, shared: 0, elsewhere: 0 },
      unlisted: expect.anything(),
    });
    expect(await csvOp()).toContain(
      `pair,current,,outbound_clicks_to_you,${P4}:${E},Delta / Epsilon,2,`,
    );
  });

  it('writes the unlisted rows to the CSV only when asked, labelled, with reasons for the operator only', async () => {
    await seedHiddenStates();
    const csvOf = async (mode: 'operator' | 'vendor', unlisted: 'include' | 'exclude') =>
      (
        await exportVendorPerformanceCsv(t.db, {
          vendorId: V,
          mode,
          query: { unlisted },
          now: NOW,
        })
      ).csv;
    const opOff = await csvOf('operator', 'exclude');
    expect(opOff).not.toContain('public_site');
    const opOn = await csvOf('operator', 'include');
    expect(opOn).toContain('about,,,unlisted_rows,,included,,');
    expect(opOn).toContain(`product,current,,public_site,${Q},Quiet,,not_listed:product_hidden`);
    expect(opOn).toContain(
      `pair,current,,public_site,${P2}:${H},Beta / Hushed,,not_listed:product_hidden`,
    );
    expect(opOn).toContain(`pair,current,,public_site,${P1}:${Z},Alpha / Zeta,,not_listed:retired`);
    const vOn = await csvOf('vendor', 'include');
    expect(vOn).toContain(`product,current,,public_site,${Q},Quiet,,not_listed\r\n`);
    expect(vOn).toContain(`pair,current,,public_site,${P1}:${P3},Alpha / Gamma,,not_listed`);
    expect(vOn).not.toContain('not_listed:');
    for (const name of NOT_FOR_VENDOR) expect(vOn).not.toContain(name);
    expect(vOn).not.toContain('Zeta,,not_listed');
  });
});

describe('outbound clicks (§3.8)', () => {
  /** Ledger rows for every day of `[from, to]`: the export stored them. */
  async function ledgerRange(from: string, to: string) {
    const days: string[] = [];
    for (let d = from; d <= to; ) {
      days.push(d);
      d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    }
    await t.db.insert(outboundClickPulls).values(
      days.map((day) => ({
        day,
        rows: 0,
        clicks: 0,
        unattributed: 0,
        pulledAt: '2026-12-15T02:25:00.000Z',
        source: 'manual' as const,
      })),
    );
  }

  type Click = Partial<typeof outboundClickDaily.$inferInsert> & { day: string; clicks: number };
  let n = 0;
  async function click(c: Click) {
    n += 1;
    await t.db.insert(outboundClickDaily).values({
      sourceEntityType: c.pairProductAId ? 'pair' : c.vendorId ? 'vendor' : 'product',
      sourceKey: `k-${n}`,
      ownerKey: c.ownerVendorId ?? '',
      linkOrigin: 'vendor',
      linkPurpose: 'website',
      pulledAt: '2026-12-15T02:25:00.000Z',
      ownerVendorId: V,
      ...c,
    });
  }

  async function seedClicks() {
    await click({ day: IN, productId: P1, clicks: 3 });
    await click({ day: PREV, productId: P1, clicks: 2 });
    await click({ day: IN, vendorId: V, clicks: 1 });
    // A pair page with an owned endpoint: one click in each §3.2 bucket.
    const pair = { pairProductAId: P1, pairProductBId: P3 };
    await click({ day: IN, ...pair, clicks: 2 });
    await click({ day: IN, ...pair, ownerVendorId: W, linkOrigin: 'aeci', clicks: 1 });
    await click({ day: IN, ...pair, ownerVendorId: W, clicks: 4 });
    // W's own product page links to V: not one of V's pages, so not counted.
    await click({ day: IN, productId: P3, clicks: 5 });
    await views(1, IN, { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
  }

  it('fills the measure, the series, the rows and the comparison from stored days', async () => {
    await ledgerRange('2026-10-16', '2026-12-14');
    await seedClicks();
    const r = await report();
    expect(r.measurement.outbound_clicks).toBe('available');
    expect(r.measurement.outbound_clicks_from).toBe('2026-10-16');
    expect(r.totals.outbound_clicks).toEqual({ current: 6, previous: 2 });
    const day = (d: string) => r.series.find((x) => x.day === d) as { outbound_clicks: number };
    expect(day(IN).outbound_clicks).toBe(6);
    expect(day('2026-11-20').outbound_clicks).toBe(0); // stored, nobody clicked
    const alpha = r.products.rows.find((p) => p.product.id === P1)!;
    expect(alpha.outbound_clicks).toBe(3);
    expect(alpha.previous?.outbound_clicks).toBe(2);
    expect(r.pairs.rows[0]).toMatchObject({
      pair_key: `${P1}:${P3}`,
      outbound_clicks: { to_you: 2, shared: 1, elsewhere: 4 },
      previous: { outbound_clicks: { to_you: 0, shared: 0, elsewhere: 0 } },
    });
    expect(r.notes.map((x) => x.code)).not.toContain('outbound_clicks_partial');
    // The table endpoints read the same figures.
    expect((await productsPage()).rows.find((p) => p.product.id === P1)?.outbound_clicks).toBe(3);
    expect((await pairsPage()).rows[0]?.outbound_clicks).toEqual({
      to_you: 2,
      shared: 1,
      elsewhere: 4,
    });
  });

  it('leaves a day the export did not store unavailable, never zero, and notes the partial window', async () => {
    await ledgerRange('2026-12-01', '2026-12-14');
    await seedClicks();
    const r = await report();
    expect(r.measurement.outbound_clicks).toBe('available');
    expect(r.measurement.outbound_clicks_from).toBe('2026-12-01');
    // The previous period is not stored at all: no comparison.
    expect(r.totals.outbound_clicks).toEqual({ current: 6, previous: null });
    const day = (d: string) => r.series.find((x) => x.day === d) as { outbound_clicks: unknown };
    expect(day('2026-11-20').outbound_clicks).toBeNull();
    expect(day(IN).outbound_clicks).toBe(6);
    expect(r.products.rows.find((p) => p.product.id === P1)?.previous?.outbound_clicks).toBeNull();
    expect(r.notes.find((x) => x.code === 'outbound_clicks_partial')).toMatchObject({
      params: { days_collected: 14, days: 30, since: '2026-12-01' },
    });

    const { csv } = await exportVendorPerformanceCsv(t.db, {
      vendorId: V,
      mode: 'operator',
      query: {},
      now: NOW,
    });
    expect(csv).toContain('about,,,outbound_clicks_from,,2026-12-01,,');
    expect(csv).toContain('daily,current,2026-11-20,outbound_clicks,,,,not_collected');
    expect(csv).toContain(`daily,current,${IN},outbound_clicks,,,6,`);
  });

  it('reads not collected while no day of the window is stored, and says from when it is', async () => {
    await ledgerRange('2026-12-15', '2026-12-15');
    await seedClicks();
    const r = await report();
    expect(r.measurement.outbound_clicks).toBe('not_collected');
    expect(r.measurement.outbound_clicks_from).toBe('2026-12-15');
    expect(r.totals.outbound_clicks).toEqual({ unavailable: 'not_collected' });
    expect(r.series.every((d) => !('outbound_clicks' in d) || d.outbound_clicks === null)).toBe(
      true,
    );
  });

  it('creates no pair row from clicks on a pair with no edge and no views', async () => {
    await ledgerRange('2026-10-16', '2026-12-14');
    // P2 and P3 share no integration, and nobody viewed their pair page.
    await click({ day: IN, pairProductAId: P2, pairProductBId: P3, clicks: 9 });
    const r = await report();
    expect(r.pairs.rows.some((p) => p.pair_key === `${P2}:${P3}`)).toBe(false);
    const all = await pairsPage({ limit: 100, unlisted: 'include' });
    expect(all.rows.some((p) => p.pair_key === `${P2}:${P3}`)).toBe(false);
  });

  it('compares with the previous period only when both windows are fully stored', async () => {
    // The previous window is whole; the current one misses its last day.
    await ledgerRange('2026-10-16', '2026-12-13');
    await seedClicks();
    const r = await report();
    expect(r.totals.outbound_clicks).toEqual({ current: 6, previous: null });
    expect(r.products.rows.find((p) => p.product.id === P1)?.previous?.outbound_clicks).toBeNull();
    expect(r.pairs.rows[0]?.previous?.outbound_clicks).toBeNull();
    expect(r.notes.map((x) => x.code)).toContain('outbound_clicks_partial');
  });

  it('notes the days the export cut at the row cap', async () => {
    await ledgerRange('2026-10-16', '2026-12-14');
    await t.db
      .update(outboundClickPulls)
      .set({ truncated: true })
      .where(inArray(outboundClickPulls.day, ['2026-12-02', '2026-12-03']));
    const r = await report();
    expect(r.notes.find((x) => x.code === 'outbound_clicks_truncated')).toMatchObject({
      params: { days: 2 },
    });
    // A truncated day is still a stored day: the comparison stands.
    expect(r.totals.outbound_clicks).toMatchObject({ previous: 0 });
  });

  it('applies no floor to clicks in vendor mode: listing counts, like views', async () => {
    await ledgerRange('2026-10-16', '2026-12-14');
    await click({ day: IN, productId: P1, clicks: 1 });
    const r = await report({}, 'vendor');
    expect(r.totals.outbound_clicks).toEqual({ current: 1, previous: 0 });
    expect(r.products.rows.find((p) => p.product.id === P1)?.outbound_clicks).toBe(1);
  });
});

describe('query plans', () => {
  interface PlanNode {
    'Node Type': string;
    'Relation Name'?: string;
    'Index Name'?: string;
    Alias?: string;
    Plans?: PlanNode[];
  }
  /** Every node of the Postgres plan, as `Node Type on alias using index`. Sequential
   *  scans are priced out, as SQLite never chose one here: on a handful of test rows
   *  Postgres would otherwise scan every table, whatever indexes exist. */
  const plan = async (q: { toSQL: () => { sql: string; params: unknown[] } }) => {
    const { sql, params } = q.toSQL();
    // Background traffic that names no entity in scope, so the planner's statistics
    // look like a real table: the entity seeks are selective, a walk is not.
    await t.exec(`INSERT INTO page_views (path, created_at, is_bot)
      SELECT '/x', to_char(timestamp '2026-10-01' + g * interval '15 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), g % 2 = 0
        FROM generate_series(1, 20000) AS g;
      INSERT INTO page_view_classifications (page_view_id, class, reason_codes, classifier_version,
          evaluated_at, evidence_from, evidence_to, view_day, created_at)
        SELECT id, 'unresolved', '[]', 'tc-1', created_at, created_at, created_at,
          substr(created_at, 1, 10), created_at
          FROM page_views WHERE path = '/x';
      ANALYZE page_views; ANALYZE page_view_classifications;`);
    const rows = await t.transaction(async () => {
      await t.exec('SET LOCAL enable_seqscan = off');
      return t.all<{ 'QUERY PLAN': string }>(
        `EXPLAIN (FORMAT JSON) ${sql}`,
        ...(params as never[]),
      );
    });
    const out: string[] = [];
    const walk = (node: PlanNode) => {
      const on = node['Relation Name']
        ? ` on ${node['Relation Name']} ${node.Alias ?? ''}`.trimEnd()
        : '';
      const using = node['Index Name'] ? ` using ${node['Index Name']}` : '';
      out.push(`${node['Node Type']}${on}${using}`);
      for (const child of node.Plans ?? []) walk(child);
    };
    // The app's type parsers leave `json` as text.
    walk((JSON.parse(rows[0]!['QUERY PLAN']) as [{ Plan: PlanNode }])[0].Plan);
    return out.join('\n');
  };
  const scope = { vendorId: V, productIds: [P1, P2] };

  /** One index seek per arm of the entity union. */
  const SEEKS = [
    /Index (Only )?Scan on page_views pv_e\w* using page_views_vendor_idx/,
    /Index (Only )?Scan on page_views pv_e\w* using page_views_product_idx/,
    /Index (Only )?Scan on page_views pv_e\w* using page_views_pair_a_idx/,
    /Index (Only )?Scan on page_views pv_e\w* using page_views_pair_b_idx/,
  ];

  it('the views walk seeks the four entity indexes and fetches rows by primary key', async () => {
    const id = await view(IN, { productId: P1 });
    await classify(id, 'unresolved', 'tc-1', '2026-12-02T00:00:00.000Z');
    const classes = await automationClassFilterForWindow(t.db, '2026-10-16', '2026-12-14');
    const p = await plan(
      viewsWalkQuery(t.db, scope, classes.predicate, '2026-10-16', '2026-12-14'),
    );
    // The union drives; each entity row is then fetched by its primary key.
    expect(p).toContain('Index Scan on page_views page_views using page_views_pkey');
    for (const seek of SEEKS) expect(p).toMatch(seek);
    // Never the bot index: with HUMAN beside a plain OR, that walks every human row.
    expect(p).not.toContain('page_views_bot_idx');
    expect(p).toContain(
      'Index Scan on page_view_classifications pvc using page_view_classifications_view_version_idx',
    );
    expect(p).not.toMatch(/Seq Scan on page_views\b/);
  });

  it('the crawls walk takes the same four seeks, not the bot index', async () => {
    const p = await plan(
      crawlsWalkQuery(t.db, scope, {
        from: '2026-11-15',
        to: '2026-12-14',
        days: 30,
        prevFrom: '2026-10-16',
        prevTo: '2026-11-14',
        retentionFloor: '2025-11-10',
      }),
    );
    expect(p).toContain('Index Scan on page_views page_views using page_views_pkey');
    for (const seek of SEEKS) expect(p).toMatch(seek);
    expect(p).not.toContain('page_views_bot_idx');
    expect(p).not.toMatch(/Seq Scan on page_views\b/);
  });
});
