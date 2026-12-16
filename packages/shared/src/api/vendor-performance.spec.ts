/**
 * AECI-940: the vendor Performance contract (`VENDOR_PERFORMANCE_SPEC.md` §4).
 *
 * What these pin: the vendor note set stays a subset of the admin set (§4.4); the two
 * floor modes cannot be half-applied (§2.4, §4.3); unknown stays distinct from zero
 * (§2.3 rule 7); and the table query takes the ruled offset/limit paging (§4.1).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AdminNoteCodeSchema } from './admin-panel';
import {
  FlooredCellSchema,
  VendorNoteCodeSchema,
  VendorPerformanceCompositionResponseSchema,
  VendorPerformancePairsQuerySchema,
  VendorPerformanceProductsQuerySchema,
  VendorPerformanceQuerySchema,
  VendorPerformanceResponseSchema,
  type VendorPerformanceResponse,
} from './vendor-performance';
import {
  CRAWL_DISPLAY_GROUPS,
  defaultTableDir,
  isBelowFloor,
  MAX_WINDOW_DAYS,
  planSuppression,
  SMALL_GROUP_FLOOR,
  TABLE_FIRST_ROWS,
  TABLE_STEP_ROWS,
} from './vendor-performance-rules';

const P1 = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Summit Model',
  slug: 'summit-model',
};
const P2 = { id: '22222222-2222-4222-8222-222222222222', name: 'Procore', slug: 'procore' };

const DAYS = ['2026-12-07', '2026-12-08', '2026-12-09'];
const PREV_DAYS = ['2026-12-04', '2026-12-05', '2026-12-06'];

/** A valid operator-mode response over a 3-day window. */
function operatorResponse(): VendorPerformanceResponse {
  return {
    floor_mode: 'operator',
    window: {
      from: '2026-12-07',
      to: '2026-12-09',
      days: 3,
      timezone: 'UTC',
      previous: { from: '2026-12-04', to: '2026-12-06' },
    },
    measurement: {
      started_at: '2026-09-01',
      earliest_available_day: '2026-09-01',
      classifier_version: 'tc-2026.12.1',
      claimed_at: null,
      last_refreshed_at: '2026-12-10T00:52:00.000Z',
      outbound_clicks: 'not_collected',
      outbound_clicks_from: null,
    },
    scope: { product: null, products: [P1] },
    totals: {
      profile_views: { current: 4, previous: 2 },
      product_views: { current: 30, previous: 0 },
      pair_views: { current: 9, previous: null },
      outbound_clicks: { unavailable: 'not_collected' },
      crawls: { current: 80, previous: 70 },
      assistant_fetches: { current: 3, previous: 1 },
    },
    series: [
      { day: DAYS[0]!, profile_views: 1, product_views: 10, pair_views: 3, outbound_clicks: null },
      { day: DAYS[1]!, unavailable: true, reason: 'degraded' },
      { day: DAYS[2]!, profile_views: 0, product_views: 0, pair_views: 0, outbound_clicks: null },
    ],
    previous_series: PREV_DAYS.map((day) => ({
      day,
      unavailable: true as const,
      reason: 'before_measurement' as const,
    })),
    products: {
      rows: [
        {
          product: P1,
          views: 30,
          pair_views: 9,
          outbound_clicks: null,
          previous: null,
        },
      ],
      total: 1,
      zero_activity: 0,
      offset: 0,
      limit: TABLE_FIRST_ROWS,
    },
    pairs: {
      rows: [
        {
          pair_key: `${P1.id}:${P2.id}`,
          products: [P1, P2],
          owns_both: false,
          relation: { tier: 'delivered', via: null },
          views: 9,
          crawls: 12,
          assistant_fetches: 1,
          outbound_clicks: null,
          previous: null,
        },
      ],
      total: 1,
      zero_activity: 4,
      offset: 0,
      limit: TABLE_FIRST_ROWS,
    },
    crawls: {
      groups: CRAWL_DISPLAY_GROUPS.map((group) => ({
        group,
        count: group === 'other' ? 60 : 5,
        crawlers: group === 'search_indexing' ? [{ bot_name: 'Googlebot', count: 5 }] : [],
      })),
    },
    other_crawlers: [
      { bot_name: 'Other bot', count: 40 },
      { bot_name: null, count: 20 },
    ],
    sources: {
      cells: [
        { key: 'google', count: 20, below_floor: false, complementary: false },
        { key: 'linkedin.com', count: 7, below_floor: false, complementary: true },
        { key: 'chatgpt.com', count: 3, below_floor: true, complementary: false },
      ],
      total: 30,
    },
    countries: { unavailable: 'small_sample', rows: 12 },
    search: { google: { unavailable: 'not_connected' }, bing: { unavailable: 'failed' } },
    suggestions: [
      {
        kind: 'empty_usefulness',
        product: P1,
        views: 2,
        href: '/vendor/summit/products/summit-model',
      },
    ],
    notes: [
      { code: 'classification_is_heuristic', severity: 'info', message: 'Heuristic.' },
      { code: 'small_group_suppressed', severity: 'info', message: 'Floored.' },
    ],
  };
}

/** The same response as the vendor would get it. */
function vendorResponse(): VendorPerformanceResponse {
  const r = operatorResponse();
  const { other_crawlers: _dropped, ...rest } = r;
  return {
    ...rest,
    floor_mode: 'vendor',
    sources: {
      // Hidden cells last, by key, with no flag.
      cells: [
        { key: 'google', count: 20, below_floor: false, complementary: false },
        { key: 'chatgpt.com', count: null },
        { key: 'linkedin.com', count: null },
      ],
    },
  };
}

function issues(value: unknown): string[] {
  const parsed = VendorPerformanceResponseSchema.safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
}

describe('VendorNoteCodeSchema', () => {
  it('is a subset of AdminNoteCodeSchema (§4.4)', () => {
    const admin = new Set<string>(AdminNoteCodeSchema.options);
    expect(VendorNoteCodeSchema.options.filter((c) => !admin.has(c))).toEqual([]);
  });

  it('carries every §4.4 minimum code, and the pending referrer code', () => {
    expect([...VendorNoteCodeSchema.options].sort()).toEqual(
      [
        'classification_is_heuristic',
        'classification_version_seam',
        'days_unclassified',
        'in_app_navigation_counted_from',
        'outbound_clicks_partial',
        'pair_attribution_starts_at',
        'partial_failure',
        'referrer_source_is_unverified',
        'search_console_not_connected',
        'search_console_stale',
        'series_spans_degraded_days',
        'small_group_suppressed',
        'window_partly_measured',
      ].sort(),
    );
  });

  it('refuses an operator-only code', () => {
    expect(VendorNoteCodeSchema.safeParse('internal_filter_applied').success).toBe(false);
    expect(VendorNoteCodeSchema.safeParse('classification_unresolved_share').success).toBe(false);
  });
});

describe('VendorPerformanceResponseSchema', () => {
  it('accepts a valid operator response and a valid vendor response', () => {
    expect(issues(operatorResponse())).toEqual([]);
    expect(issues(vendorResponse())).toEqual([]);
  });

  it('never lets the vendor payload carry other_crawlers or a breakdown total', () => {
    expect(issues({ ...vendorResponse(), other_crawlers: [] })).toContain(
      'The vendor payload never carries other_crawlers',
    );
    const r = vendorResponse();
    expect(
      issues({ ...r, sources: { ...(r.sources as { cells: unknown[] }), total: 29 } }),
    ).toContain('No total beside floored cells in the vendor payload');
  });

  it('never lets the vendor payload carry a floored count', () => {
    const r = vendorResponse();
    const cells = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'chatgpt.com', count: 3, below_floor: true, complementary: false },
      { key: 'linkedin.com', count: null },
    ];
    expect(issues({ ...r, sources: { cells } })).toContain(
      'Vendor mode never sends a floored or complementary cell with its count',
    );
  });

  it('never lets a vendor tell a floored cell from a complementary one', () => {
    const r = vendorResponse();
    // The old shape: a null count with its flag. The flag is the leak.
    const flagged = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'chatgpt.com', count: null, below_floor: true, complementary: false },
      { key: 'linkedin.com', count: null, below_floor: false, complementary: true },
    ];
    expect(issues({ ...r, sources: { cells: flagged } }).length).toBeGreaterThan(0);
    // Hidden cells in size order, not key order, would leak their ranks.
    const bySize = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'linkedin.com', count: null },
      { key: 'chatgpt.com', count: null },
    ];
    expect(issues({ ...r, sources: { cells: bySize } })).toContain(
      'Vendor mode orders the hidden cells by key',
    );
    // A hidden cell between shown ones.
    const between = [
      { key: 'chatgpt.com', count: null },
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'linkedin.com', count: null },
    ];
    expect(issues({ ...r, sources: { cells: between } })).toContain(
      'Vendor mode lists the hidden cells after every cell it shows',
    );
    // One hidden cell, or nothing shown.
    const lone = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'chatgpt.com', count: null },
    ];
    expect(issues({ ...r, sources: { cells: lone } })).toContain(
      'A vendor table hides no cell or at least 2',
    );
    const all = [
      { key: 'chatgpt.com', count: null },
      { key: 'linkedin.com', count: null },
    ];
    expect(issues({ ...r, sources: { cells: all } })).toContain(
      'A vendor table that would hide every cell is withheld',
    );
  });

  it('requires exact counts, the totals and other_crawlers in operator mode', () => {
    const { other_crawlers: _o, ...noOther } = operatorResponse();
    expect(issues(noOther)).toContain('The operator payload carries other_crawlers');
    const r = operatorResponse();
    expect(
      issues({
        ...r,
        sources: {
          cells: [{ key: 'google', count: null, below_floor: true, complementary: false }],
          total: 1,
        },
      }),
    ).toContain('Operator mode always sends the exact count');
  });

  it('holds the operator table to the suppression rule unless flagged small_sample', () => {
    const r = operatorResponse();
    const rule =
      'The cells a vendor would not see fail the suppression rule; the table is withheld from it';
    const one = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'chatgpt.com', count: 3, below_floor: true, complementary: false },
    ];
    expect(issues({ ...r, sources: { cells: one, total: 23 } })).toContain(rule);
    // Two hidden cells summing to 9, under the 10 the rule asks for.
    const light = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'linkedin.com', count: 6, below_floor: false, complementary: true },
      { key: 'chatgpt.com', count: 3, below_floor: true, complementary: false },
    ];
    expect(issues({ ...r, sources: { cells: light, total: 29 } })).toContain(rule);
    expect(issues({ ...r, sources: { cells: light, total: 29, small_sample: true } })).toEqual([]);
  });

  it('refuses a complementary cell with nothing to protect', () => {
    const r = operatorResponse();
    const cells = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'bing', count: 7, below_floor: false, complementary: true },
    ];
    expect(issues({ ...r, sources: { cells, total: 27 } })).toContain(
      'A complementary cell protects a below-floor cell; there is none',
    );
  });

  it('marks profile views not applicable exactly while a product is picked', () => {
    const r = operatorResponse();
    expect(issues({ ...r, scope: { ...r.scope, product: P1 } })).toContain(
      'Profile views are not applicable exactly while a product is picked',
    );
  });

  it('keeps clicks unavailable exactly while they are not collected', () => {
    const r = operatorResponse();
    expect(
      issues({ ...r, totals: { ...r.totals, outbound_clicks: { current: 0, previous: 0 } } }),
    ).toContain('Clicks are unavailable exactly while not collected');
    // A measured day may not report zero clicks while clicks are not collected.
    const series = r.series.map((d) => ('unavailable' in d ? d : { ...d, outbound_clicks: 0 }));
    expect(issues({ ...r, series })).toContain('Null on every day while clicks are not collected');
    // Once collected, a day the export has not stored may be null, and the first stored
    // day is required.
    const collected = {
      ...r,
      measurement: { ...r.measurement, outbound_clicks: 'available' as const },
      totals: { ...r.totals, outbound_clicks: { current: 0, previous: null } },
    };
    expect(issues(collected)).toContain('Collected clicks have a first stored day');
    expect(
      issues({
        ...collected,
        measurement: { ...collected.measurement, outbound_clicks_from: '2026-12-01' },
      }),
    ).toEqual([]);
  });

  it('keeps an unmeasured day a gap, never a zero', () => {
    const r = operatorResponse();
    // A gap with figures is not a valid entry of either shape's intent.
    expect(
      issues({ ...r, series: [...r.series.slice(0, 2), { day: DAYS[2], unavailable: false }] })
        .length,
    ).toBeGreaterThan(0);
    expect(issues({ ...r, series: r.series.slice(0, 2) })).toContain(
      'One series entry per window day',
    );
  });

  it('never names a crawler inside Other', () => {
    const r = operatorResponse();
    const groups = (r.crawls as { groups: { group: string; crawlers: unknown[] }[] }).groups.map(
      (g) => (g.group === 'other' ? { ...g, crawlers: [{ bot_name: 'AhrefsBot', count: 4 }] } : g),
    );
    expect(issues({ ...r, crawls: { groups } }).length).toBeGreaterThan(0);
  });

  it('caps suggestions at three', () => {
    const r = operatorResponse();
    const s = r.suggestions[0]!;
    expect(issues({ ...r, suggestions: [s, s, s, s] }).length).toBeGreaterThan(0);
  });

  it('accepts a failed section beside the rest of the report', () => {
    const r = operatorResponse();
    expect(
      issues({
        ...r,
        totals: {
          ...r.totals,
          crawls: { unavailable: 'failed' },
          assistant_fetches: { unavailable: 'failed' },
        },
        crawls: { unavailable: 'failed' },
        other_crawlers: { unavailable: 'failed' },
        notes: [
          ...r.notes,
          {
            code: 'partial_failure',
            severity: 'warn',
            message: 'x',
            params: { section: 'crawls' },
          },
        ],
      }),
    ).toEqual([]);
  });
});

describe('AECI-940 reader states', () => {
  it('lets the operator see a table a vendor would see withheld, flagged small_sample', () => {
    const r = operatorResponse();
    const lone = {
      cells: [{ key: 'google', count: 3, below_floor: true, complementary: false }],
      total: 3,
    };
    // One hidden cell with nothing beside it: valid only with the flag.
    expect(issues({ ...r, sources: lone })).toContain(
      'The cells a vendor would not see fail the suppression rule; the table is withheld from it',
    );
    expect(issues({ ...r, sources: { ...lone, small_sample: true } })).toEqual([]);
  });

  it('carries the in-app navigation seam to a vendor and refuses the retired code', () => {
    // Ruled 2026-12-16: the operator-only `views_exclude_in_app_navigation` became the
    // vendor-safe `in_app_navigation_counted_from`, so both payloads accept it.
    const note = {
      code: 'in_app_navigation_counted_from' as const,
      severity: 'info' as const,
      message: 'x',
      params: { since: '2026-12-17' },
    };
    const o = operatorResponse();
    expect(issues({ ...o, notes: [...o.notes, note] })).toEqual([]);
    const v = vendorResponse();
    expect(issues({ ...v, notes: [...v.notes, note] })).toEqual([]);
    expect(VendorNoteCodeSchema.safeParse('views_exclude_in_app_navigation').success).toBe(false);
    expect(AdminNoteCodeSchema.safeParse('views_exclude_in_app_navigation').success).toBe(false);
  });

  it('never sends small_sample to a vendor: the table is withheld instead', () => {
    const r = vendorResponse();
    expect(
      issues({
        ...r,
        sources: {
          cells: [{ key: 'google', count: 20, below_floor: false, complementary: false }],
          small_sample: true,
        },
      }),
    ).toContain('A vendor never sees a small-sample table; it is withheld');
  });

  it('fails the crawl totals exactly when the crawl section fails', () => {
    const r = operatorResponse();
    expect(issues({ ...r, totals: { ...r.totals, crawls: { unavailable: 'failed' } } })).toContain(
      'Crawl totals fail exactly when the crawl section fails',
    );
  });
});

describe('FlooredCellSchema', () => {
  it('ties below_floor to the count', () => {
    expect(
      FlooredCellSchema.safeParse({ key: 'a', count: 4, below_floor: false, complementary: false })
        .success,
    ).toBe(false);
    expect(
      FlooredCellSchema.safeParse({ key: 'a', count: 5, below_floor: true, complementary: false })
        .success,
    ).toBe(false);
  });

  it('refuses a cell both below the floor and complementary', () => {
    expect(
      FlooredCellSchema.safeParse({ key: 'a', count: 3, below_floor: true, complementary: true })
        .success,
    ).toBe(false);
  });

  it('takes a hidden cell as its key alone, with no flag', () => {
    expect(FlooredCellSchema.safeParse({ key: 'a', count: null }).success).toBe(true);
    for (const flags of [
      { below_floor: true, complementary: false },
      { below_floor: false, complementary: true },
      { below_floor: false, complementary: false },
    ]) {
      expect(FlooredCellSchema.safeParse({ key: 'a', count: null, ...flags }).success).toBe(false);
    }
  });
});

describe('VendorPerformanceQuerySchema', () => {
  it('defaults to no window and accepts a full 400-day window', () => {
    expect(VendorPerformanceQuerySchema.parse({})).toEqual({});
    expect(
      VendorPerformanceQuerySchema.safeParse({ from: '2025-11-11', to: '2026-12-15' }).success,
    ).toBe(true);
  });

  it(`refuses a window over ${MAX_WINDOW_DAYS} days, a reversed window, and a lone bound`, () => {
    expect(
      VendorPerformanceQuerySchema.safeParse({ from: '2025-11-10', to: '2026-12-15' }).success,
    ).toBe(false);
    expect(
      VendorPerformanceQuerySchema.safeParse({ from: '2026-12-10', to: '2026-12-09' }).success,
    ).toBe(false);
    expect(VendorPerformanceQuerySchema.safeParse({ from: '2026-12-10' }).success).toBe(false);
  });

  it('refuses a product id that is not a uuid', () => {
    expect(VendorPerformanceQuerySchema.safeParse({ product: 'summit-model' }).success).toBe(false);
  });
});

describe('table queries', () => {
  it('page by offset and limit, 25 rows by default, 100 at most', () => {
    expect(VendorPerformanceProductsQuerySchema.parse({})).toEqual({
      sort: 'views',
      offset: 0,
      limit: TABLE_STEP_ROWS,
      zero: 'exclude',
    });
    const next = VendorPerformancePairsQuerySchema.parse({
      offset: '10',
      limit: '25',
      sort: 'assistant_fetches',
      dir: 'asc',
      q: '  revit ',
      zero: 'only',
    });
    expect(next).toMatchObject({ offset: 10, limit: 25, q: 'revit', zero: 'only' });
    expect(VendorPerformancePairsQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });

  it('take only their own table sort keys', () => {
    expect(VendorPerformanceProductsQuerySchema.safeParse({ sort: 'crawls' }).success).toBe(false);
    expect(VendorPerformancePairsQuerySchema.safeParse({ sort: 'pair_views' }).success).toBe(false);
  });

  it('check the window the same way as the summary', () => {
    expect(VendorPerformancePairsQuerySchema.safeParse({ from: '2026-12-10' }).success).toBe(false);
  });
});

describe('VendorPerformanceCompositionResponseSchema (PENDING RULING 2026-12-15)', () => {
  function composition() {
    return {
      floor_mode: 'operator' as const,
      window: operatorResponse().window,
      candidates: 25,
      reasons: [
        { reason: 'counted' as const, rows: 17, arrival: 15, spa: 2 },
        { reason: 'internal' as const, rows: 3, arrival: 3, spa: 0 },
        { reason: 'owner_visit' as const, rows: 1, arrival: 1, spa: 0 },
        { reason: 'identified_automation' as const, rows: 2, arrival: 2, spa: 0 },
        { reason: 'suspected_automation' as const, rows: 2, arrival: 1, spa: 1 },
      ],
      navigation: { arrival: 22, spa: 3 },
      days: [
        {
          day: DAYS[0]!,
          version: 'tc-2026.12.1',
          browser_with_human_evidence: 4,
          unresolved: 6,
          unclassified: 0,
          unclassified_day: 0,
        },
        { day: DAYS[1]!, unavailable: true as const, reason: 'degraded' as const },
        {
          day: DAYS[2]!,
          version: null,
          browser_with_human_evidence: 0,
          unresolved: 0,
          unclassified: 0,
          unclassified_day: 7,
        },
      ],
      totals: {
        browser_with_human_evidence: 4,
        unresolved: 6,
        unclassified: 0,
        unclassified_day: 7,
      },
      classified_days: 1,
      unclassified_days: 2,
      versions: [{ version: 'tc-2026.12.1', first_day: DAYS[0]!, last_day: DAYS[0]!, days: 1 }],
      notes: [],
    };
  }

  it('parses when every split sums to its whole', () => {
    const ok = VendorPerformanceCompositionResponseSchema.safeParse(composition());
    expect(ok.success, JSON.stringify(ok.error?.issues)).toBe(true);
  });

  it('is never a vendor response', () => {
    expect(
      VendorPerformanceCompositionResponseSchema.safeParse({
        ...composition(),
        floor_mode: 'vendor',
      }).success,
    ).toBe(false);
  });

  it('refuses reasons that do not sum to the candidates, or come out of order', () => {
    const c = composition();
    expect(
      VendorPerformanceCompositionResponseSchema.safeParse({ ...c, candidates: 26 }).success,
    ).toBe(false);
    expect(
      VendorPerformanceCompositionResponseSchema.safeParse({
        ...c,
        reasons: [...c.reasons].reverse(),
      }).success,
    ).toBe(false);
    expect(
      VendorPerformanceCompositionResponseSchema.safeParse({
        ...c,
        navigation: { arrival: 22, spa: 2 },
      }).success,
    ).toBe(false);
  });

  it('refuses class counts that do not sum to the counted rows', () => {
    const c = composition();
    expect(
      VendorPerformanceCompositionResponseSchema.safeParse({
        ...c,
        totals: { ...c.totals, unresolved: 7 },
      }).success,
    ).toBe(false);
  });
});

describe('the report never carries the composition', () => {
  it.each(['operator', 'vendor'] as const)('%s mode refuses a composition key', (mode) => {
    const r = mode === 'operator' ? operatorResponse() : vendorResponse();
    expect(VendorPerformanceResponseSchema.safeParse(r).success).toBe(true);
    expect(
      VendorPerformanceResponseSchema.safeParse({ ...r, composition: { candidates: 1 } }).success,
    ).toBe(false);
  });
});

describe('suggestions', () => {
  it('a missing docs link cites the pair views while clicks are not collected', () => {
    const r = operatorResponse();
    const products = [P1, P2] as [typeof P1, typeof P2];
    const ok = VendorPerformanceResponseSchema.safeParse({
      ...r,
      suggestions: [
        {
          kind: 'missing_docs_link',
          pair_key: `${P1.id}:${P2.id}`,
          products,
          via: null,
          outbound_clicks: null,
          views: 12,
          href: '/vendor/v/products/summit-model/integrations',
        },
      ],
    });
    expect(ok.success, JSON.stringify(ok.error?.issues)).toBe(true);
  });
});

/**
 * True when a vendor can work out a hidden cell. What it may know, at worst: the hidden
 * cells' count `k` and sum `sum` (a headline can equal the table's sum), that each
 * counts 1 to `max` (the smallest shown cell), and that at least one is below the
 * floor. Hidden cells carry no flag and sit in key order, so they are interchangeable:
 * one is pinned exactly when a single value fits any of them.
 */
function derivable(k: number, sum: number, max: number): boolean {
  // fits(j, s, low): j cells in [1, max] sum to s, and `low` says one must be below 5.
  const memo = new Map<string, boolean>();
  const fits = (j: number, s: number, low: boolean): boolean => {
    if (j === 0) return s === 0 && !low;
    const key = `${j}:${s}:${low}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let ok = false;
    for (let v = 1; v <= Math.min(max, s) && !ok; v += 1) {
      ok = fits(j - 1, s - v, low && !isBelowFloor(v));
    }
    memo.set(key, ok);
    return ok;
  };
  const values: number[] = [];
  for (let v = 1; v <= Math.min(max, sum); v += 1) {
    if (fits(k - 1, sum - v, !isBelowFloor(v))) values.push(v);
  }
  return values.length <= 1;
}

describe('vendor-performance-rules', () => {
  it('holds the ruled and default values', () => {
    expect(SMALL_GROUP_FLOOR).toBe(5);
    expect(TABLE_FIRST_ROWS).toBe(10);
    expect(TABLE_STEP_ROWS).toBe(25);
    expect(MAX_WINDOW_DAYS).toBe(400);
    expect(CRAWL_DISPLAY_GROUPS.at(-1)).toBe('other');
  });

  it('floors below 5 and sorts names A to Z, counts high to low', () => {
    expect(isBelowFloor(4)).toBe(true);
    expect(isBelowFloor(5)).toBe(false);
    expect(defaultTableDir('name')).toBe('asc');
    expect(defaultTableDir('views')).toBe('desc');
  });

  it('hides at least two cells summing to at least 10, adding the smallest shown cells', () => {
    expect(planSuppression([100, 20, 8])).toEqual({
      belowFloor: [],
      complementary: [],
      withhold: false,
    });
    // One floored cell: the smallest shown cells join it until the sum reaches 10.
    expect(planSuppression([100, 20, 6, 5, 3])).toEqual({
      belowFloor: [4],
      complementary: [3, 2],
      withhold: false,
    });
    // Two floored cells summing to 9: one more joins them.
    expect(planSuppression([100, 5, 4, 4, 1])).toEqual({
      belowFloor: [2, 3, 4],
      complementary: [1],
      withhold: false,
    });
    // Hiding enough hides everything: withheld.
    expect(planSuppression([4, 3]).withhold).toBe(true);
    expect(planSuppression([100, 1, 1]).withhold).toBe(true);
  });

  it('never leaves a vendor a hidden cell it can work out, over every small table', () => {
    // Every descending table of up to four cells of 1..12, plus a large first cell.
    const tables: number[][] = [];
    const grow = (t: number[]) => {
      if (t.length > 0) tables.push([60, ...t]);
      if (t.length === 4) return;
      for (let n = 1; n <= (t.at(-1) ?? 12); n += 1) grow([...t, n]);
    };
    grow([]);
    let checked = 0;
    for (const counts of tables) {
      const plan = planSuppression(counts);
      if (plan.withhold) continue;
      const hiddenIdx = [...plan.belowFloor, ...plan.complementary];
      if (hiddenIdx.length === 0) continue;
      const shown = counts.filter((_, i) => !hiddenIdx.includes(i));
      const sum = hiddenIdx.reduce((a, i) => a + counts[i]!, 0);
      expect(derivable(hiddenIdx.length, sum, Math.min(...shown))).toBe(false);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(100);
    // The check has teeth. {US 100, GB 1, DE 1} under the old rule hid two cells with a
    // known sum of 2, so both are 1. {US 100, GB 2, DE 1} hid two cells summing to 3.
    // The sum alone fits 1 and 2 either way round. The old position and flags leaked it.
    expect(derivable(2, 2, 100)).toBe(true);
    expect(derivable(2, 3, 100)).toBe(false);
  });

  it('stays zod-free, so the lazy Performance route never loads zod', () => {
    const source = readFileSync(join(__dirname, 'vendor-performance-rules.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"]zod/);
    expect(source).not.toMatch(/^import (?!type)/m);
  });
});
