/**
 * The Performance CSV (AECI-940, `VENDOR_PERFORMANCE_SPEC.md` §4.2) against the real-D1
 * harness. The file must say what the page says: every figure is checked against the
 * JSON read for the same query, in both floor modes.
 */

import {
  VendorPerformanceResponseSchema,
  type FlooredBreakdown,
  type VendorPerformanceResponse,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { products } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  IN,
  NOW,
  P1,
  P2,
  P3,
  PREV,
  V,
  makeViewWriter,
  pairPage,
  parseCsv,
  seedPerformanceWorld,
} from '../test/performance-seed';
import {
  flooredBreakdown,
  readPerformanceReport,
  readVendorPerformance,
  readVendorPerformanceProducts,
} from './vendor-performance';
import {
  PERFORMANCE_CSV_COLUMNS,
  buildPerformanceCsv,
  exportVendorPerformanceCsv,
  performanceCsvFilename,
} from './vendor-performance-export';

let t: TestDb;
let w: ReturnType<typeof makeViewWriter>;
beforeEach(async () => {
  t = await makeTestDb();
  await seedPerformanceWorld(t);
  w = makeViewWriter(t);
});
afterEach(() => t.dispose());

type Mode = 'operator' | 'vendor';

interface CsvRow {
  section: string;
  period: string;
  day: string;
  measure: string;
  key: string;
  label: string;
  value: string;
  marker: string;
}

async function exportRows(
  query: Record<string, string> = {},
  mode: Mode = 'operator',
): Promise<{ rows: CsvRow[]; csv: string; filename: string }> {
  const { csv, filename } = await exportVendorPerformanceCsv(t.db, {
    vendorId: V,
    mode,
    query,
    now: NOW,
  });
  const [header, ...body] = parseCsv(csv);
  expect(header).toEqual([...PERFORMANCE_CSV_COLUMNS]);
  const rows = body.map((cells) => {
    expect(cells).toHaveLength(PERFORMANCE_CSV_COLUMNS.length);
    return Object.fromEntries(
      PERFORMANCE_CSV_COLUMNS.map((c, i) => [c, cells[i]!]),
    ) as unknown as CsvRow;
  });
  return { rows, csv, filename };
}

async function json(query: Record<string, string> = {}, mode: Mode = 'operator') {
  const body = await readVendorPerformance(t.db, { vendorId: V, mode, query, now: NOW });
  return VendorPerformanceResponseSchema.parse(JSON.parse(JSON.stringify(body)));
}

const eqId = (id: string) => eq(products.id, id);

const num = (s: string) => (s === '' ? null : Number(s));

async function seedMix() {
  await w.views(4, IN, { productId: P1, cfCountry: 'US', referrerSource: 'Google' });
  await w.views(2, IN, { productId: P1, cfCountry: 'DE', referrerSource: 'Bing' });
  await w.views(3, '2026-12-03', { ...pairPage, pairProductAId: P1, pairProductBId: P3 });
  await w.views(2, IN, { path: '/vendors/:slug', vendorId: V });
  await w.views(5, PREV, { productId: P1 });
  await w.views(1, IN, { productId: P1, isBot: true, botName: 'Googlebot' });
  await w.views(1, IN, { productId: P1, isBot: true, botName: 'AhrefsBot' });
}

describe('the CSV says what the JSON says', () => {
  it.each(['operator', 'vendor'] as const)(
    '%s mode: totals, daily series, products and pairs equal the JSON read',
    async (mode) => {
      await seedMix();
      const q = {};
      const [{ rows }, body] = await Promise.all([exportRows(q, mode), json(q, mode)]);

      // Totals, both periods.
      for (const key of Object.keys(body.totals) as (keyof typeof body.totals)[]) {
        const t0 = body.totals[key];
        const cur = rows.find(
          (r) => r.section === 'total' && r.measure === key && r.period === 'current',
        )!;
        const prev = rows.find(
          (r) => r.section === 'total' && r.measure === key && r.period === 'previous',
        )!;
        if ('current' in t0) {
          expect(num(cur.value), key).toBe(t0.current);
          expect(num(prev.value), key).toBe(t0.previous);
        } else {
          expect(cur.value, key).toBe('');
          expect(cur.marker, key).not.toBe('');
        }
      }

      // One row per day per measure, and each equals the series.
      const daily = rows.filter((r) => r.section === 'daily' && r.period === 'current');
      expect(daily).toHaveLength(body.series.length * 4);
      for (const d of body.series) {
        for (const m of [
          'profile_views',
          'product_views',
          'pair_views',
          'outbound_clicks',
        ] as const) {
          const row = daily.find((r) => r.day === d.day && r.measure === m)!;
          const want = 'unavailable' in d ? null : d[m];
          expect(num(row.value), `${d.day} ${m}`).toBe(want);
        }
      }
      // The daily rows add up to the totals.
      const sum = (m: string) =>
        daily.filter((r) => r.measure === m).reduce((a, r) => a + (num(r.value) ?? 0), 0);
      expect(sum('product_views')).toBe(
        'current' in body.totals.product_views ? body.totals.product_views.current : -1,
      );
      expect(sum('pair_views')).toBe(body.totals.pair_views.current);

      // Every product, zero-activity rows included, and every pair.
      const allProducts = await readVendorPerformanceProducts(t.db, {
        vendorId: V,
        mode,
        query: { sort: 'views', offset: 0, limit: 100, zero: 'exclude', unlisted: 'exclude' },
        now: NOW,
      });
      const productIds = new Set(rows.filter((r) => r.section === 'product').map((r) => r.key));
      expect(productIds).toEqual(new Set([P1, P2]));
      expect(allProducts.zero_activity).toBe(1);
      for (const p of allProducts.rows) {
        const v = rows.find(
          (r) =>
            r.section === 'product' &&
            r.key === p.product.id &&
            r.measure === 'views' &&
            r.period === 'current',
        )!;
        expect(num(v.value)).toBe(p.views);
      }
      const pairViews = rows.find(
        (r) => r.section === 'pair' && r.measure === 'views' && r.period === 'current',
      )!;
      expect(pairViews.key).toBe(`${P1}:${P3}`);
      expect(pairViews.label).toBe('Alpha / Gamma');
      expect(num(pairViews.value)).toBe(3);
    },
  );

  it('carries the window, measurement and every note code at the top', async () => {
    await seedMix();
    const [{ rows }, body] = await Promise.all([exportRows(), json()]);
    const firstData = rows.findIndex((r) => r.section === 'daily');
    const head = rows.slice(0, firstData);
    expect(head.every((r) => ['about', 'note', 'definition'].includes(r.section))).toBe(true);
    const about = (m: string) => head.find((r) => r.section === 'about' && r.measure === m)?.label;
    expect(about('window_from')).toBe(body.window.from);
    expect(about('window_to')).toBe(body.window.to);
    expect(about('timezone')).toBe('UTC');
    expect(about('measured_since')).toBe(body.measurement.started_at);
    expect(about('claimed_at')).toBe(body.measurement.claimed_at);
    expect(about('floor_mode')).toBe('operator');
    expect(head.filter((r) => r.section === 'note').map((r) => r.measure)).toEqual(
      body.notes.map((n) => n.code),
    );
    expect(head.some((r) => r.section === 'definition' && r.measure === 'crawl')).toBe(true);
  });

  it('narrows to a picked product the way the JSON does', async () => {
    await seedMix();
    const q = { product: P2 };
    const [{ rows, filename }, body] = await Promise.all([exportRows(q), json(q)]);
    expect(body.totals.profile_views).toEqual({ not_applicable: true });
    const profile = rows.filter((r) => r.section === 'total' && r.measure === 'profile_views');
    expect(profile.every((r) => r.value === '' && r.marker === 'not_applicable')).toBe(true);
    expect(rows.filter((r) => r.section === 'product').every((r) => r.key === P2)).toBe(true);
    expect(filename).toContain('-beta-');
  });
});

describe('unknown is not zero', () => {
  it('leaves an unmeasured day and a not-collected click blank, with a marker', async () => {
    // A fresh world whose first row is inside the window: earlier days are unmeasured.
    t.dispose();
    t = await makeTestDb();
    await seedPerformanceWorld(t, '2026-12-01');
    w = makeViewWriter(t);
    await w.views(2, '2026-12-02', { productId: P1 });
    const { rows } = await exportRows();
    const early = rows.filter(
      (r) => r.section === 'daily' && r.period === 'current' && r.day === '2026-11-20',
    );
    expect(early).toHaveLength(4);
    expect(early.every((r) => r.value === '' && r.marker === 'before_measurement')).toBe(true);
    const measured = rows.find(
      (r) => r.section === 'daily' && r.day === '2026-12-05' && r.measure === 'product_views',
    )!;
    expect(measured).toMatchObject({ value: '0', marker: '' });
    const clicks = rows.find(
      (r) => r.section === 'daily' && r.day === '2026-12-05' && r.measure === 'outbound_clicks',
    )!;
    expect(clicks).toMatchObject({ value: '', marker: 'not_collected' });
    // The previous period was not measured: blank, never 0.
    const prev = rows.find(
      (r) => r.section === 'total' && r.measure === 'product_views' && r.period === 'previous',
    )!;
    expect(prev).toMatchObject({ value: '', marker: 'not_measured' });
    expect(
      rows
        .filter((r) => r.section === 'product' && r.period === 'previous')
        .every((r) => r.value === '' && r.marker === 'not_measured'),
    ).toBe(true);
  });
});

describe('floor modes', () => {
  async function seedBreakdowns() {
    // 30 counted views: US 20, DE 6, FR 4 (the reader spec's table).
    await w.views(20, IN, { productId: P1, cfCountry: 'US', referrerSource: 'Google' });
    await w.views(6, IN, { productId: P1, cfCountry: 'DE', referrerSource: 'Bing' });
    await w.views(4, IN, { productId: P1, cfCountry: 'FR', referrerSource: 'Bing' });
    await w.views(1, IN, { productId: P1, isBot: true, botName: 'AhrefsBot' });
  }

  it('vendor mode: hidden cells are blank and marked, no totals, no Other rows', async () => {
    await seedBreakdowns();
    const [{ rows, csv }, body] = await Promise.all([exportRows({}, 'vendor'), json({}, 'vendor')]);
    expect(csv).not.toContain('AhrefsBot');
    expect(rows.some((r) => r.section === 'other_crawler')).toBe(false);
    expect(
      rows.some((r) => ['source', 'country'].includes(r.section) && r.measure === 'total'),
    ).toBe(false);
    const countries = rows.filter((r) => r.section === 'country');
    expect(countries.map((r) => [r.key, r.value, r.marker])).toEqual([
      ['US', '20', ''],
      ['DE', '', 'hidden'],
      ['FR', '', 'hidden'],
    ]);
    // Exactly the JSON cells, so the CSV can leak nothing the page does not.
    if (!('cells' in body.countries)) throw new Error('withheld');
    expect(countries.map((r) => [r.key, num(r.value)])).toEqual(
      body.countries.cells.map((c) => [c.key, c.count]),
    );
    expect(
      rows.find((r) => r.section === 'definition' && r.measure === 'sources_and_countries')?.label,
    ).toContain('"Hidden for privacy"');
  });

  it('operator mode: exact counts with the markers, the totals and the Other rows', async () => {
    await seedBreakdowns();
    const { rows } = await exportRows();
    expect(
      rows.filter((r) => r.section === 'country').map((r) => [r.measure, r.key, r.value, r.marker]),
    ).toEqual([
      ['views', 'US', '20', ''],
      ['views', 'DE', '6', 'complementary'],
      ['views', 'FR', '4', 'below_floor'],
      ['total', '', '30', ''],
    ]);
    // The definition names what a vendor sees on a marked cell, as the page marker does.
    const def = rows.find(
      (r) => r.section === 'definition' && r.measure === 'sources_and_countries',
    )?.label;
    expect(def).toContain('a vendor sees as "Hidden for privacy"');
    expect(def).toContain('below_floor');
    expect(def).toContain('complementary');
    expect(rows.find((r) => r.section === 'other_crawler')).toMatchObject({
      label: 'AhrefsBot',
      value: '1',
    });
  });

  /**
   * The four tables the AECI-940 review showed leaking under the first suppression rule
   * (the reader spec's leak cases). The vendor file must hold exactly what the vendor
   * JSON holds: withheld tables carry one marker row and no count, and a shown table's
   * hidden cells carry no count.
   */
  it.each([
    ['US 100, GB 1, DE 1', { US: 100, GB: 1, DE: 1 }],
    ['US 100, GB 2, DE 1', { US: 100, GB: 2, DE: 1 }],
    ['US 100, FR 5, GB 1', { US: 100, FR: 5, GB: 1 }],
    ['US 100, CA 5, FR 5, GB 2', { US: 100, CA: 5, FR: 5, GB: 2 }],
  ])('vendor mode leaks no hidden cell of %s', async (_name, table) => {
    await w.views(25, IN, { productId: P1 });
    const report = await readPerformanceReport(t.db, {
      vendorId: V,
      mode: 'vendor',
      query: {},
      now: NOW,
    });
    const counts = new Map(Object.entries(table));
    const headline = [...counts.values()].reduce((a, b) => a + b, 0);
    const countries: FlooredBreakdown = flooredBreakdown(counts, 'vendor', headline);
    const body: VendorPerformanceResponse = { ...report.body, countries };
    VendorPerformanceResponseSchema.parse(body);
    const csv = buildPerformanceCsv({ ...report, body });
    const rows = parseCsv(csv).filter((r) => r[0] === 'country');
    if ('cells' in countries) {
      expect(rows.map((r) => [r[4], num(r[6]!)])).toEqual(
        countries.cells.map((c) => [c.key, c.count]),
      );
      const hidden = countries.cells.filter((c) => c.count === null).map((c) => c.key);
      for (const key of hidden) {
        const row = rows.find((r) => r[4] === key)!;
        expect(row[6]).toBe('');
        expect(row[7]).toBe('hidden');
      }
    } else {
      // Enough views: withheld to protect small groups, its own marker (ruled 2026-12-16).
      expect(rows).toEqual([
        ['country', 'current', '', 'views', '', '', '', 'withheld_small_groups'],
      ]);
    }
    // No hidden count appears anywhere in the country rows.
    for (const [key, n] of counts) {
      const shown = rows.find((r) => r[4] === key);
      if (shown && shown[6] !== '') expect(Number(shown[6])).toBe(n);
    }
    expect(rows.some((r) => r[3] === 'total')).toBe(false);
  });
});

describe('formula injection', () => {
  it.each([
    ['=HYPERLINK("http://x.test","y")'],
    ['+SUM(1,2)'],
    ['-1+2'],
    ['@cmd'],
    ['\tTabbed'],
    ['\rReturn'],
  ])('a product named %j is written as text', async (name) => {
    await t.db.update(products).set({ name }).where(eqId(P2));
    const { rows } = await exportRows();
    const label = rows.find((r) => r.section === 'product' && r.key === P2)!.label;
    expect(label).toBe(`'${name}`);
  });

  it('quotes commas, quotes and line breaks', async () => {
    await t.db.update(products).set({ name: 'Alpha, "the one"\nand more' }).where(eqId(P2));
    const { csv, rows } = await exportRows();
    expect(csv).toContain('"Alpha, ""the one""\nand more"');
    expect(rows.find((r) => r.section === 'product' && r.key === P2)!.label).toBe(
      'Alpha, "the one"\nand more',
    );
  });
});

describe('the file name', () => {
  it('keeps only lowercase letters, digits and dashes', async () => {
    const report = await readPerformanceReport(t.db, {
      vendorId: V,
      mode: 'operator',
      query: {},
      now: NOW,
    });
    const name = performanceCsvFilename({
      ...report,
      scope: { ...report.scope, vendorSlug: 'Evil"; filename=x.exe\r\n' },
    });
    expect(name).toMatch(/^[a-z0-9.-]+$/);
    expect(name).toBe(
      'aec-integrations-performance-evil-filename-x-exe-2026-11-15-to-2026-12-14.csv',
    );
  });
});
