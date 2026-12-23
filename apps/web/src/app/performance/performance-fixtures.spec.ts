/**
 * AECI-941: the fixtures behind the preview route and the admin tab's sample data.
 *
 * Every state, in both modes, must parse under the real response schema. That schema
 * pins the floor-mode rules (no `other_crawlers` and no breakdown totals in the vendor
 * payload, exact counts with flags in the operator one), so a fixture cannot show a
 * page the reader could never produce. Zod is fine here: specs are not in the bundle.
 */
import { describe, expect, it } from 'vitest';

import {
  PerformancePairsPageSchema,
  PerformanceProductsPageSchema,
  PerformanceSearchPagesSchema,
  VendorPerformanceResponseSchema,
} from '@aeci/shared/api/vendor-performance';

import {
  FIXTURE_IN_APP_NAVIGATION_SINCE,
  FixturePerformanceSource,
  PERFORMANCE_FIXTURE_STATES,
  performanceFixture,
  performanceFixtureResponse,
} from './performance-fixtures';
import { PerformanceNoEntitlementError } from './performance-source';
import {
  addDays,
  changeOf,
  cleanQuery,
  isZeroActivity,
  periodOf,
  presetWindow,
  queryForPeriod,
  spanDays,
} from './performance-format';

const WITH_DATA = PERFORMANCE_FIXTURE_STATES.filter((s) => performanceFixture(s).world !== null);

describe('performance fixtures', () => {
  for (const state of WITH_DATA) {
    for (const mode of ['vendor', 'operator'] as const) {
      it(`${state} parses as a ${mode} response`, () => {
        const r = performanceFixtureResponse(state, mode);
        const parsed = VendorPerformanceResponseSchema.safeParse(r);
        expect(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3))).toBe(true);
        expect(r.floor_mode).toBe(mode);
      });
    }
  }

  it('never gives the vendor payload a floored number, a total or the Other breakdown', () => {
    for (const state of WITH_DATA) {
      const r = performanceFixtureResponse(state, 'vendor');
      expect(r.other_crawlers).toBeUndefined();
      for (const b of [r.sources, r.countries]) {
        if (!('cells' in b)) continue;
        expect(b.total).toBeUndefined();
        for (const c of b.cells) {
          // A hidden cell is its key alone; a shown cell carries no flag.
          if (c.count === null) expect(Object.keys(c).sort()).toEqual(['count', 'key']);
          else expect(c.below_floor || c.complementary).toBe(false);
        }
        const firstHidden = b.cells.findIndex((c) => c.count === null);
        if (firstHidden !== -1) {
          expect(b.cells.slice(firstHidden).every((c) => c.count === null)).toBe(true);
        }
      }
      // AECI-940: the in-app navigation seam reaches a vendor too.
      const seam = r.notes.some((n) => n.code === 'in_app_navigation_counted_from');
      expect(seam).toBe(r.window.previous.from < FIXTURE_IN_APP_NAVIGATION_SINCE);
      // Ruling X: no phrase reaches a vendor.
      expect('phrases' in r.search.google).toBe(false);
    }
  });

  it('gives the operator payload exact counts, flags and totals', () => {
    const r = performanceFixtureResponse('default', 'operator');
    expect(r.other_crawlers).toBeDefined();
    const sources = r.sources;
    expect('cells' in sources && sources.total).toBeTruthy();
    if ('cells' in sources) {
      expect(sources.cells.some((c) => c.count !== null && c.below_floor)).toBe(true);
    }
    expect(r.notes.find((n) => n.code === 'in_app_navigation_counted_from')?.params).toEqual({
      since: FIXTURE_IN_APP_NAVIGATION_SINCE,
    });
  });

  it('notes a window that starts before the records, with its measured days', () => {
    const note = performanceFixtureResponse('first', 'vendor').notes.find(
      (n) => n.code === 'window_partly_measured',
    );
    expect(note?.params).toMatchObject({ days: 30 });
    expect(Number(note?.params?.['measured_days'])).toBeLessThan(30);
  });

  it('the zero state is valid zero, and the default state is not', () => {
    expect(isZeroActivity(performanceFixtureResponse('zero', 'vendor').totals)).toBe(true);
    expect(isZeroActivity(performanceFixtureResponse('default', 'vendor').totals)).toBe(false);
  });

  it('pages the large tables, sorted and searched, against the contract', async () => {
    const source = new FixturePerformanceSource(performanceFixture('large'), 'vendor');
    const first = await source.table('products', {
      sort: 'name',
      dir: 'asc',
      offset: 10,
      limit: 25,
    });
    expect(PerformanceProductsPageSchema.safeParse(first).success).toBe(true);
    expect(first.rows).toHaveLength(25);
    const pairs = await source.table('pairs', {
      sort: 'views',
      dir: 'desc',
      offset: 0,
      limit: 10,
      q: 'zz-no-match',
    });
    expect(PerformancePairsPageSchema.safeParse(pairs).success).toBe(true);
    expect(pairs.rows).toHaveLength(0);
  });

  it('pages the Google pages table on from the summary, against the contract', async () => {
    const summary = performanceFixtureResponse('search-large', 'operator').search.google;
    if ('unavailable' in summary) throw new Error('not connected');
    const source = new FixturePerformanceSource(performanceFixture('search-large'), 'operator');
    const page = (offset: number, limit: number) =>
      source.table('search_pages', { sort: 'clicks', dir: 'desc', offset, limit });
    expect((await page(0, 10)).rows).toEqual(summary.pages.rows);
    const next = await page(10, 25);
    expect(PerformanceSearchPagesSchema.safeParse(next).success).toBe(true);
    expect(next.rows).toHaveLength(25);
    expect(next.total).toBe(summary.pages.total);
  });

  it('rejects the no-entitlement states with the connector flag', async () => {
    const plain = new FixturePerformanceSource(performanceFixture('noent'), 'vendor');
    const connector = new FixturePerformanceSource(performanceFixture('noent-connector'), 'vendor');
    await expect(plain.summary({})).rejects.toEqual(new PerformanceNoEntitlementError(false));
    await expect(connector.summary({})).rejects.toMatchObject({ connectorOnly: true });
  });
});

describe('performance format helpers', () => {
  it('ends every preset yesterday, UTC days inclusive', () => {
    expect(presetWindow(7, '2026-12-10')).toEqual({ from: '2026-12-03', to: '2026-12-09' });
    expect(spanDays('2026-12-03', '2026-12-09')).toBe(7);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('sends no dates for the 30-day default, so its URL stays bare', () => {
    expect(queryForPeriod({ product: 'p' }, 30, '2026-12-10')).toEqual({ product: 'p' });
    expect(periodOf({}, '2026-12-10')).toBe(30);
    expect(periodOf(presetWindow(90, '2026-12-10'), '2026-12-10')).toBe(90);
    expect(periodOf({ from: '2026-11-01', to: '2026-11-05' }, '2026-12-10')).toBe('custom');
  });

  it('drops half a date range', () => {
    expect(cleanQuery({ from: '2026-11-01' })).toEqual({});
  });

  it('states a change as absolute counts, never a percentage', () => {
    expect(changeOf(8, 3)).toEqual({ kind: 'more', diff: 5 });
    expect(changeOf(2, 5)).toEqual({ kind: 'fewer', diff: 3 });
    expect(changeOf(4, 4)).toEqual({ kind: 'same' });
    expect(changeOf(0, 0)).toEqual({ kind: 'none' });
    expect(changeOf(4, null)).toBeNull();
  });
});
