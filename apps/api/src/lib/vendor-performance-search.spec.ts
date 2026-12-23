/**
 * The Google section of the Performance report (AECI-940, `VENDOR_PERFORMANCE_SPEC.md`
 * §4.4 "As built, the search section") against the real-D1 harness: the figures, the
 * states, the two modes, the table page, the CSV and the query plans.
 */

import {
  PerformanceSearchPagesSchema,
  VendorPerformanceResponseSchema,
  type SearchEngineData,
  type VendorPerformanceSearchPagesQuery,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  integrations,
  pageViews,
  products,
  productVendors,
  searchConsoleDaily,
  searchConsolePulls,
  searchConsoleQueryWindows,
  searchConsoleWindowPulls,
  vendors,
  type SearchConsoleTopQuery,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { parseCsv } from '../test/performance-seed';
import { daysInWindow } from './admin-classification';
import { readVendorPerformance, readVendorPerformanceSearchPages } from './vendor-performance';
import { exportVendorPerformanceCsv } from './vendor-performance-export';
import {
  searchFiguresQuery,
  searchLedgerQuery,
  searchPhrasesQuery,
} from './vendor-performance-search';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-15T12:00:00.000Z');
const HOST = 'www.aecintegrations.com';
const AT = '2026-12-13T22:05:00.000Z';
/** A window whose every day, and every previous day, can be stored. */
const WEEK = { from: '2026-12-01', to: '2026-12-07' };
const PREV_FROM = '2026-11-24';

const V = u(1);
const W = u(2);
const P1 = u(11); // Alpha, V
const P2 = u(12); // Beta, V
const P3 = u(13); // Gamma, W

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: V, slug: 'vendor-v', companyName: 'Vendor V' },
    { id: W, slug: 'vendor-w', companyName: 'Vendor W' },
  ]);
  await t.db.insert(products).values([
    { id: P1, slug: 'alpha', name: 'Alpha', promotionStatus: 'promoted' },
    { id: P2, slug: 'beta', name: 'Beta', promotionStatus: 'promoted' },
    { id: P3, slug: 'gamma', name: 'Gamma', promotionStatus: 'promoted' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P1, vendorId: V },
    { productId: P2, vendorId: V },
    { productId: P3, vendorId: W },
  ]);
  await t.db.insert(pageViews).values({ path: '/', createdAt: '2026-01-01T00:00:00.000Z' });
});
afterEach(() => t.dispose());

type Entity = Partial<
  Pick<
    typeof searchConsoleDaily.$inferInsert,
    'productId' | 'vendorId' | 'pairProductAId' | 'pairProductBId'
  >
>;
const url = (path: string) => `https://${HOST}${path}`;
const ALPHA = { path: '/products/alpha', productId: P1 };
const BETA = { path: '/products/beta', productId: P2 };
const PROFILE = { path: '/vendors/vendor-v', vendorId: V };
const pairOf = (a: string, b: string, path: string) => ({
  path,
  pairProductAId: a < b ? a : b,
  pairProductBId: a < b ? b : a,
});
const ALPHA_GAMMA = pairOf(P1, P3, '/products/alpha/integrations/gamma');
const ALPHA_BETA = pairOf(P1, P2, '/products/alpha/integrations/beta');

async function shown(
  day: string,
  page: Entity & { path: string },
  impressions: number,
  clicks: number,
  position: number | null = 5,
  engine: 'google' | 'bing' = 'google',
) {
  const { path, ...entity } = page;
  await t.db.insert(searchConsoleDaily).values({
    day,
    engine,
    host: HOST,
    url: url(path),
    impressions,
    clicks,
    position,
    fetchedAt: AT,
    ...entity,
  });
}

async function pulled(days: readonly string[], fetchedAt = AT, truncated = false) {
  for (const day of days) {
    await t.db.insert(searchConsolePulls).values({
      engine: 'google',
      host: HOST,
      day,
      rows: 1,
      truncated,
      fetchedAt,
      source: 'weekly',
    });
  }
}

async function phraseWindow(
  from: string,
  to: string,
  rows: { page: Entity & { path: string }; queries: SearchConsoleTopQuery[] }[],
) {
  await t.db.insert(searchConsoleWindowPulls).values({
    engine: 'google',
    host: HOST,
    windowStart: from,
    windowEnd: to,
    rows: rows.length,
    fetchedAt: AT,
    source: 'weekly',
  });
  for (const { page, queries } of rows) {
    const { path, ...entity } = page;
    await t.db.insert(searchConsoleQueryWindows).values({
      engine: 'google',
      host: HOST,
      url: url(path),
      windowStart: from,
      windowEnd: to,
      distinctQueries: queries.length,
      namedClicks: 0,
      namedImpressions: 0,
      topQueries: queries,
      fetchedAt: AT,
      ...entity,
    });
  }
}

async function report(
  query: Record<string, string> = {},
  mode: 'operator' | 'vendor' = 'operator',
) {
  const body = await readVendorPerformance(t.db, { vendorId: V, mode, query, now: NOW });
  const wire = JSON.parse(JSON.stringify(body)) as unknown;
  expect(wire).toEqual(body);
  return VendorPerformanceResponseSchema.parse(wire);
}

async function google(
  query: Record<string, string> = {},
  mode: 'operator' | 'vendor' = 'operator',
) {
  const g = (await report(query, mode)).search.google;
  if ('unavailable' in g) throw new Error(`google is ${g.unavailable}`);
  return g as SearchEngineData;
}

async function pagesOf(
  q: Partial<VendorPerformanceSearchPagesQuery> = {},
  mode: 'operator' | 'vendor' = 'operator',
) {
  return PerformanceSearchPagesSchema.parse(
    await readVendorPerformanceSearchPages(t.db, {
      vendorId: V,
      mode,
      query: {
        ...WEEK,
        sort: 'clicks',
        offset: 0,
        limit: 25,
        zero: 'exclude',
        unlisted: 'exclude',
        ...q,
      },
      now: NOW,
    }),
  );
}

const WEEK_DAYS = daysInWindow(WEEK.from, WEEK.to);
const BOTH_WEEKS = daysInWindow(PREV_FROM, WEEK.to);

describe('figures', () => {
  it('weights position by impressions and takes CTR from the sums', async () => {
    await pulled(WEEK_DAYS);
    await shown('2026-12-01', ALPHA, 1000, 10, 2);
    await shown('2026-12-02', ALPHA, 10, 5, 50);
    await shown('2026-12-02', PROFILE, 90, 0, null);
    const g = await google(WEEK);
    expect(g.totals).toMatchObject({ impressions: 1100, clicks: 15 });
    expect(g.totals!.ctr).toBeCloseTo(15 / 1100, 10);
    // (2 * 1000 + 50 * 10) / 1010. Not 26, the average of the daily averages. The row
    // with no position carries no weight.
    expect(g.totals!.position).toBeCloseTo(2500 / 1010, 10);
    expect(g.series[1]).toMatchObject({ day: '2026-12-02', impressions: 100, clicks: 5 });
    expect(g.pages.rows.map((r) => [r.url, r.clicks])).toEqual([
      [url('/products/alpha'), 15],
      [url('/vendors/vendor-v'), 0],
    ]);
  });

  it('never adds Bing rows to Google', async () => {
    await pulled(WEEK_DAYS);
    await shown('2026-12-01', ALPHA, 10, 1);
    await shown('2026-12-01', ALPHA, 500, 50, 1, 'bing');
    const r = await report(WEEK);
    expect(r.search.google).toMatchObject({ totals: { impressions: 10, clicks: 1 } });
    expect(r.search.bing).toEqual({ unavailable: 'not_connected' });
    expect(
      r.notes.filter((n) => n.code === 'search_console_not_connected').map((n) => n.params),
    ).toEqual([{ engine: 'bing' }]);
  });

  it('counts a pair of two owned products once in the vendor total, and once per product', async () => {
    await pulled(WEEK_DAYS);
    await shown('2026-12-01', ALPHA_BETA, 40, 4);
    await shown('2026-12-01', ALPHA, 7, 1);
    await shown('2026-12-01', PROFILE, 3, 0);
    expect((await google(WEEK)).totals).toMatchObject({ impressions: 50, clicks: 5 });
    // The product filter narrows the section: no profile, no other product.
    expect((await google({ ...WEEK, product: P1 })).totals).toMatchObject({ impressions: 47 });
    expect((await google({ ...WEEK, product: P2 })).totals).toMatchObject({ impressions: 40 });
  });

  it("leaves another vendor's pages out", async () => {
    await pulled(WEEK_DAYS);
    await shown('2026-12-01', { path: '/products/gamma', productId: P3 }, 99, 9);
    await shown('2026-12-01', { path: '/categories/bim' }, 99, 9);
    const g = await google(WEEK);
    expect(g.totals).toEqual({ impressions: 0, clicks: 0, ctr: null, position: null });
    expect(g.pages.total).toBe(0);
  });
});

describe('unknown is not zero', () => {
  it('tells a true zero, a gap, a waiting day and a day before collection apart', async () => {
    await pulled(['2026-12-02', '2026-12-03', '2026-12-05']);
    await shown('2026-12-02', ALPHA, 10, 1);
    const g = await google(WEEK);
    expect(g.series.map((d) => ('unavailable' in d ? d.reason : d.impressions))).toEqual([
      'before_collection',
      10,
      0,
      'missing',
      0,
      'waiting',
      'waiting',
    ]);
    expect(g.coverage).toEqual({
      stored_from: '2026-12-02',
      newest_day: '2026-12-05',
      days_stored: 3,
      days_waiting: 2,
      days_missing: 1,
      days_before_collection: 1,
      days_truncated: 0,
      previous_days_stored: 0,
    });
  });

  it('keeps rows of an unfinished pull out of every figure', async () => {
    await pulled(['2026-12-01', '2026-12-03']);
    await shown('2026-12-01', ALPHA, 10, 1);
    await shown('2026-12-02', ALPHA, 500, 50);
    const g = await google(WEEK);
    expect(g.totals).toMatchObject({ impressions: 10, clicks: 1 });
    expect(g.pages.rows[0]).toMatchObject({ impressions: 10, clicks: 1 });
  });

  it('has null totals, never zero, when no day of the window is stored', async () => {
    await pulled(['2026-11-01']);
    const g = await google(WEEK);
    expect(g.totals).toBeNull();
    expect(g.coverage).toMatchObject({ days_stored: 0, days_waiting: 7 });
  });

  it('compares only when every day of both windows is stored', async () => {
    await shown('2026-11-25', ALPHA, 20, 2);
    await shown('2026-12-02', ALPHA, 30, 3);
    await pulled(BOTH_WEEKS.slice(1));
    expect((await google(WEEK)).previous).toBeNull();
    await pulled(BOTH_WEEKS.slice(0, 1));
    expect((await google(WEEK)).previous).toMatchObject({ impressions: 20, clicks: 2 });
    // One missing day in the current window is enough to withhold it.
    await t.db.delete(searchConsolePulls).where(eq(searchConsolePulls.day, WEEK.to));
    expect((await google(WEEK)).previous).toBeNull();
  });

  it('counts the days cut at the row limit', async () => {
    await pulled(WEEK_DAYS.slice(1));
    await pulled(WEEK_DAYS.slice(0, 1), AT, true);
    expect((await google(WEEK)).coverage.days_truncated).toBe(1);
  });
});

describe('freshness and failure', () => {
  it('is stale past 8 days, with the note and the date', async () => {
    await pulled(WEEK_DAYS, '2026-12-07T11:59:00.000Z');
    const r = await report(WEEK);
    expect(r.search.google).toMatchObject({ stale: true });
    expect(r.notes.find((n) => n.code === 'search_console_stale')?.params).toEqual({
      engine: 'google',
      last_pulled_at: '2026-12-07',
    });
  });

  it('is fresh at exactly 8 days', async () => {
    await pulled(WEEK_DAYS, '2026-12-07T12:00:00.000Z');
    expect((await google(WEEK)).stale).toBe(false);
  });

  it('fails alone: the rest of the report stands', async () => {
    t.raw.exec('DROP TABLE search_console_daily');
    await pulled(WEEK_DAYS);
    const r = await report(WEEK);
    expect(r.search.google).toEqual({ unavailable: 'failed' });
    expect(r.notes.filter((n) => n.code === 'partial_failure').map((n) => n.params)).toEqual([
      { section: 'search' },
    ]);
    expect(r.series).toHaveLength(7);
  });

  it('a failed phrases read costs only the phrases', async () => {
    t.raw.exec('DROP TABLE search_console_window_pulls');
    await pulled(WEEK_DAYS);
    const r = await report(WEEK);
    expect(r.search.google).toMatchObject({ phrases: { unavailable: 'failed' } });
    expect(r.notes.find((n) => n.code === 'partial_failure')?.params).toEqual({
      section: 'search_phrases',
    });
    // A vendor's report never runs the read, so it has nothing to fail.
    const v = await report(WEEK, 'vendor');
    expect(v.notes.some((n) => n.code === 'partial_failure')).toBe(false);
  });
});

describe('the operator phrases', () => {
  const q = (query: string, clicks: number, impressions: number, position: number | null = 4) => ({
    query,
    clicks,
    impressions,
    position,
  });

  it('reads the newest overlapping windows, each on its own', async () => {
    await pulled(WEEK_DAYS);
    // Ends the day before the window: no overlap.
    await phraseWindow('2026-11-03', '2026-11-30', [
      { page: ALPHA, queries: [q('too old', 9, 9)] },
    ]);
    await phraseWindow('2026-11-06', '2026-12-03', [
      { page: ALPHA, queries: [q('alpha sync', 2, 100, 3), q('zed', 2, 10)] },
      { page: PROFILE, queries: [q('alpha sync', 1, 50, 9)] },
      // Both products owned: two arms match this row and it must count once.
      { page: ALPHA_BETA, queries: [q('alpha beta', 5, 20)] },
    ]);
    await phraseWindow('2026-11-13', '2026-12-10', []);
    const { phrases } = await google(WEEK);
    expect(phrases).toEqual({
      windows_total: 2,
      windows: [
        { from: '2026-11-13', to: '2026-12-10', phrases: [] },
        {
          from: '2026-11-06',
          to: '2026-12-03',
          phrases: [
            { query: 'alpha beta', clicks: 5, impressions: 20, position: 4, pages: 1 },
            { query: 'alpha sync', clicks: 3, impressions: 150, position: 5, pages: 2 },
            { query: 'zed', clicks: 2, impressions: 10, position: 4, pages: 1 },
          ],
        },
      ],
    });
  });

  it('never reach a vendor, in the body, the notes or the CSV', async () => {
    await pulled(WEEK_DAYS);
    await phraseWindow('2026-11-06', '2026-12-03', [
      { page: ALPHA, queries: [q('secret phrase', 2, 100)] },
    ]);
    const r = await report(WEEK, 'vendor');
    expect(JSON.stringify(r)).not.toContain('secret phrase');
    expect(r.search.google).not.toHaveProperty('phrases');
    const csv = async (mode: 'operator' | 'vendor') =>
      (await exportVendorPerformanceCsv(t.db, { vendorId: V, mode, query: WEEK, now: NOW })).csv;
    expect(await csv('operator')).toContain('secret phrase');
    expect(await csv('vendor')).not.toContain('phrase');
  });
});

describe('the pages table', () => {
  beforeEach(async () => {
    await pulled(WEEK_DAYS);
    await shown('2026-12-01', ALPHA, 100, 4, 8);
    await shown('2026-12-01', { path: '/products/alpha-old', productId: P1 }, 200, 4, 2);
    await shown('2026-12-01', BETA, 50, 9, null);
    await shown('2026-12-01', PROFILE, 5, 0, 30);
    await shown('2026-12-01', ALPHA_GAMMA, 60, 4, 12);
  });

  const names = (rows: { url: string }[]) => rows.map((r) => r.url.replace(url(''), ''));

  it('sorts by clicks then impressions, one row per address', async () => {
    const page = await pagesOf();
    expect(names(page.rows)).toEqual([
      '/products/beta',
      '/products/alpha-old',
      '/products/alpha',
      '/products/alpha/integrations/gamma',
      '/vendors/vendor-v',
    ]);
    expect(page.rows[4]!.entity).toEqual({
      type: 'vendor',
      vendor: { id: V, name: 'Vendor V', slug: 'vendor-v' },
    });
    expect(page).toMatchObject({ total: 5, zero_activity: 0, unlisted: 0 });
  });

  it('opens position at the top and keeps a page with no position last', async () => {
    expect(names((await pagesOf({ sort: 'position' })).rows)).toEqual([
      '/products/alpha-old',
      '/products/alpha',
      '/products/alpha/integrations/gamma',
      '/vendors/vendor-v',
      '/products/beta',
    ]);
    const desc = await pagesOf({ sort: 'position', dir: 'desc' });
    expect(names(desc.rows).at(-1)).toBe('/products/beta');
  });

  it('pages without a repeat or a skip, and searches either product name', async () => {
    const all = names((await pagesOf()).rows);
    const steps = [
      ...(await pagesOf({ limit: 2 })).rows,
      ...(await pagesOf({ offset: 2, limit: 3 })).rows,
    ];
    expect(names(steps)).toEqual(all);
    expect(names((await pagesOf({ q: 'GAM' })).rows)).toEqual([
      '/products/alpha/integrations/gamma',
    ]);
    expect((await pagesOf({ zero: 'only' })).rows).toEqual([]);
  });

  it('marks a page off the public site for the operator, and hides the other side from a vendor', async () => {
    await t.db.insert(integrations).values({
      id: 'i-1',
      sourceProductId: P1,
      targetProductId: P3,
      integrationType: 'native',
    } as typeof integrations.$inferInsert);
    await t.db
      .update(products)
      .set({ hiddenAt: '2026-12-10T00:00:00.000Z' })
      .where(eq(products.id, P3));
    const op = await pagesOf({ unlisted: 'include' });
    expect(op).toMatchObject({ total: 5, unlisted: 1 });
    expect(op.rows.find((r) => r.entity.type === 'pair')?.unlisted).toEqual({
      reasons: ['product_hidden'],
    });
    expect((await pagesOf()).total).toBe(4);
    const vendor = await pagesOf({ unlisted: 'include' }, 'vendor');
    expect(vendor).toMatchObject({ total: 4, unlisted: 0 });
    expect(JSON.stringify(vendor)).not.toContain('gamma');
    // Its figures still count in the totals.
    expect((await google(WEEK, 'vendor')).totals).toMatchObject({ impressions: 415 });
  });

  it('shows a vendor exact small numbers: the §2.4 floor is not for page totals', async () => {
    const v = await google(WEEK, 'vendor');
    expect(v.pages.rows.find((r) => r.entity.type === 'vendor')).toMatchObject({
      impressions: 5,
      clicks: 0,
    });
  });

  it('writes the same figures to the CSV', async () => {
    const { csv } = await exportVendorPerformanceCsv(t.db, {
      vendorId: V,
      mode: 'operator',
      query: WEEK,
      now: NOW,
    });
    const rows = parseCsv(csv);
    const value = (section: string, day: string, measure: string, key: string) =>
      rows.find(
        (r) =>
          r[0] === section &&
          r[1] === 'current' &&
          r[2] === day &&
          r[3] === measure &&
          r[4] === key,
      );
    expect(value('search', '', 'impressions', 'google')?.[6]).toBe('415');
    expect(value('search', '2026-12-02', 'clicks', 'google')?.[6]).toBe('0');
    expect(value('search_page', '', 'position', url('/products/alpha'))?.[6]).toBe('8');
    expect(value('search_page', '', 'position', url('/products/beta'))?.slice(6)).toEqual([
      '',
      'no_position',
    ]);
    expect(value('search', '', 'impressions', 'bing')?.slice(6)).toEqual(['', 'not_connected']);
  });
});

describe('query plans', () => {
  const scope = { vendorId: V, productIds: [P1, P2] };
  const explain = (sql: string, params: unknown[]) =>
    (t.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map((r) => r.detail)
      .join('\n');
  const planOf = (q: ReturnType<typeof searchFiguresQuery>) => {
    const { sql, params } = t.db.select().from(q).toSQL();
    return explain(sql.replace(/^select\s+from\s+/i, ''), params);
  };

  it('seeks the four 0161 entity indexes and scans no search table', () => {
    const p = planOf(searchFiguresQuery(scope, PREV_FROM, WEEK.to, WEEK.from));
    for (const [index, col] of [
      ['vendor', 'vendor_id'],
      ['product', 'product_id'],
      ['pair_a', 'pair_product_a_id'],
      ['pair_b', 'pair_product_b_id'],
    ]) {
      expect(p).toContain(
        `USING INDEX search_console_daily_${index}_idx (${col}=? AND day>? AND day<?)`,
      );
    }
    expect(p).not.toMatch(/SCAN search_console/);
  });

  it('reads the phrases and the ledger by index too', () => {
    const p = planOf(searchPhrasesQuery(scope, '2026-12-01', '2026-12-28'));
    for (const index of ['vendor', 'product', 'pair_a', 'pair_b']) {
      expect(p).toContain(`USING INDEX search_console_query_windows_${index}_idx`);
    }
    expect(p).not.toMatch(/SCAN search_console/);
    const { sql, params } = searchLedgerQuery(t.db, PREV_FROM, WEEK.to).toSQL();
    expect(explain(sql, params)).toMatch(/SEARCH search_console_pulls USING (COVERING )?INDEX/);
  });
});
