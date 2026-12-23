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
  PerformanceProductsPageSchema,
  PerformanceSearchPagesSchema,
  VendorNoteCodeSchema,
  VendorPerformanceCompositionResponseSchema,
  VendorPerformancePairsQuerySchema,
  VendorPerformanceProductsQuerySchema,
  VendorPerformanceQuerySchema,
  VendorPerformanceResponseSchema,
  type SearchEngineData,
  type VendorPerformanceResponse,
} from './vendor-performance';
import {
  CRAWL_DISPLAY_GROUPS,
  defaultTableDir,
  isBelowFloor,
  MAX_WINDOW_DAYS,
  MIN_HIDDEN_CELLS,
  MIN_HIDDEN_SUM,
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
      floor_mode: 'operator',
      total: 1,
      zero_activity: 0,
      unlisted: 0,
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
      floor_mode: 'operator',
      total: 1,
      zero_activity: 4,
      unlisted: 2,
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
    countries: { unavailable: 'small_sample', rows: 12, cause: 'too_few_views' },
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
    products: { ...rest.products, floor_mode: 'vendor' },
    pairs: { ...rest.pairs, floor_mode: 'vendor' },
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
        'outbound_clicks_truncated',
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
    // Two hidden cells summing to one under MIN_HIDDEN_SUM (rule N, read, never hard-coded).
    // Under the ruled sum (the floor) only floored cells can fall short: any complementary
    // cell is at least the floor on its own.
    const comp = MIN_HIDDEN_SUM - 3 - 1;
    const light = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'chatgpt.com', count: 3, below_floor: true, complementary: false },
      { key: 'linkedin.com', count: comp, below_floor: isBelowFloor(comp), complementary: false },
    ];
    const total = 23 + comp;
    expect(issues({ ...r, sources: { cells: light, total } })).toContain(rule);
    expect(
      issues({
        ...r,
        sources: {
          cells: light,
          total,
          small_sample: true,
          withheld_cause: 'protects_small_groups',
        },
      }),
    ).toEqual([]);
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
    expect(
      issues({
        ...r,
        sources: { ...lone, small_sample: true, withheld_cause: 'protects_small_groups' },
      }),
    ).toEqual([]);
    // The cause rides with the flag, never alone.
    expect(issues({ ...r, sources: { ...lone, small_sample: true } }).length).toBeGreaterThan(0);
  });

  it('says why a table is withheld from a vendor, one cause per message', () => {
    const v = vendorResponse();
    for (const cause of ['too_few_views', 'protects_small_groups'] as const) {
      expect(issues({ ...v, countries: { unavailable: 'small_sample', rows: 40, cause } })).toEqual(
        [],
      );
    }
    expect(issues({ ...v, countries: { unavailable: 'small_sample', rows: 40 } })).not.toEqual([]);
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
          withheld_cause: 'too_few_views',
        },
      }),
    ).toContain('A vendor never sees a small-sample table; it is withheld');
  });

  // Ruled 2026-12-16, P and Q: the "not on the public site" toggle.
  const unlistedRow = (unlisted: unknown) => ({
    product: P2,
    views: 4,
    pair_views: 0,
    outbound_clicks: null,
    previous: null,
    unlisted,
  });
  const page = (floor_mode: 'operator' | 'vendor', rows: unknown[]) => ({
    floor_mode,
    rows,
    total: rows.length,
    zero_activity: 0,
    unlisted: rows.length,
    offset: 0,
    limit: 25,
  });

  it('carries the reason on an operator unlisted row and refuses it on a vendor row', () => {
    const reasons = { reasons: ['product_hidden'] };
    expect(
      PerformanceProductsPageSchema.safeParse(page('operator', [unlistedRow(reasons)])).success,
    ).toBe(true);
    expect(PerformanceProductsPageSchema.safeParse(page('vendor', [unlistedRow({})])).success).toBe(
      true,
    );
    // The leaking shape: a reason in a vendor page.
    const leak = PerformanceProductsPageSchema.safeParse(page('vendor', [unlistedRow(reasons)]));
    expect(leak.success).toBe(false);
    expect(leak.error?.issues.map((i) => i.message)).toContain(
      'A vendor row never carries the reason it is unlisted',
    );
    // An operator row must say why.
    expect(
      PerformanceProductsPageSchema.safeParse(page('operator', [unlistedRow({})])).success,
    ).toBe(false);
    // No other key, and no empty reason list.
    expect(
      PerformanceProductsPageSchema.safeParse(page('vendor', [unlistedRow({ by: 'aeci' })]))
        .success,
    ).toBe(false);
    expect(
      PerformanceProductsPageSchema.safeParse(page('operator', [unlistedRow({ reasons: [] })]))
        .success,
    ).toBe(false);
    expect(
      PerformanceProductsPageSchema.safeParse(
        page('operator', [unlistedRow({ reasons: ['spam'] })]),
      ).success,
    ).toBe(false);
  });

  it('lists no unlisted row in the summary, and pins each table page to the report mode', () => {
    const o = operatorResponse();
    const marked = { ...o.products.rows[0]!, unlisted: { reasons: ['product_hidden'] } };
    expect(issues({ ...o, products: { ...o.products, rows: [marked] } })).toContain(
      'The summary lists no unlisted row',
    );
    expect(issues({ ...o, pairs: { ...o.pairs, floor_mode: 'vendor' } })).toContain(
      'A table page carries the report floor mode',
    );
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
      unlisted: 'exclude',
    });
    // The toggle (ruled 2026-12-16): off unless asked, and only the two words.
    expect(VendorPerformancePairsQuerySchema.parse({ unlisted: 'include' }).unlisted).toBe(
      'include',
    );
    expect(VendorPerformancePairsQuerySchema.safeParse({ unlisted: 'all' }).success).toBe(false);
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

describe('VendorPerformanceCompositionResponseSchema (ruled 2026-12-16)', () => {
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
 * The counts a vendor cannot rule out for one hidden cell. What it may know, at worst: the hidden
 * cells' count `k` and sum `sum` (a headline can equal the table's sum), that each
 * counts 1 to `max` (the smallest shown cell), and that at least one is below the
 * floor. Hidden cells carry no flag and sit in key order, so they are interchangeable:
 * one is pinned exactly when a single value fits any of them.
 */
function possibleValues(k: number, sum: number, max: number): number[] {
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
  return values;
}

/** True when a vendor who knows `k`, `sum` and `max` can name one hidden cell's count. */
function derivable(k: number, sum: number, max: number): boolean {
  return possibleValues(k, sum, max).length <= 1;
}

describe('vendor-performance-rules', () => {
  it('holds the ruled and default values', () => {
    expect(SMALL_GROUP_FLOOR).toBe(5);
    // Rule N, ruled 2026-12-16: the hidden sum is the floor itself.
    expect(MIN_HIDDEN_CELLS).toBe(2);
    expect(MIN_HIDDEN_SUM).toBe(SMALL_GROUP_FLOOR);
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

  /**
   * The rule N thresholds (ruled 2026-12-16) live in `MIN_HIDDEN_CELLS` and
   * `MIN_HIDDEN_SUM`, so this test reads the constants and checks the rule's shape over every small table:
   * nothing hidden without a floored cell; else at least `MIN_HIDDEN_CELLS` hidden summing
   * to at least `MIN_HIDDEN_SUM`, made of the floored cells plus the smallest shown cells,
   * with no extra cell beyond the one that met both; else the table is withheld.
   */
  it('hides at least MIN_HIDDEN_CELLS cells summing to at least MIN_HIDDEN_SUM, adding the smallest shown cells', () => {
    const tables: number[][] = [];
    const grow = (t: number[]) => {
      if (t.length > 0) tables.push([100, ...t]);
      if (t.length === 4) return;
      for (let n = 1; n <= (t.at(-1) ?? 12); n += 1) grow([...t, n]);
    };
    grow([]);
    for (const counts of tables) {
      const plan = planSuppression(counts);
      const floored = counts.flatMap((n, i) => (isBelowFloor(n) ? [i] : []));
      expect(plan.belowFloor).toEqual(floored);
      if (floored.length === 0) {
        expect(plan).toEqual({ belowFloor: [], complementary: [], withhold: false });
        continue;
      }
      // Complementary cells are the smallest shown cells, smallest first.
      const shownSmallestFirst = counts
        .map((n, i) => [n, i] as const)
        .filter(([n]) => !isBelowFloor(n))
        .reverse()
        .map(([, i]) => i);
      expect(plan.complementary).toEqual(shownSmallestFirst.slice(0, plan.complementary.length));
      const hidden = [...plan.belowFloor, ...plan.complementary];
      const sum = hidden.reduce((a, i) => a + counts[i]!, 0);
      const meets = hidden.length >= MIN_HIDDEN_CELLS && sum >= MIN_HIDDEN_SUM;
      expect(plan.withhold).toBe(!meets || hidden.length === counts.length);
      if (meets && plan.complementary.length > 0) {
        // Minimal: without the last cell added, the thresholds were not yet met.
        const before = hidden.slice(0, -1);
        const beforeSum = before.reduce((a, i) => a + counts[i]!, 0);
        expect(before.length >= MIN_HIDDEN_CELLS && beforeSum >= MIN_HIDDEN_SUM).toBe(false);
      }
    }
    // Hiding enough hides everything: withheld.
    expect(planSuppression([4, 3]).withhold).toBe(true);
  });

  /**
   * Rule N, ruled 2026-12-16: at least MIN_HIDDEN_CELLS hidden, summing to at least the
   * floor. Under the earlier sum of 10 this test asserted that no hidden cell was ever
   * derivable. That was never true in general: k hidden cells of 1 summing to k pin every
   * one of them, at ten cells under the old rule and at five under the new one. The old
   * test only reached four small cells, so it never met the case. The property that
   * holds, checked here over six small cells: a hidden count is pinned exactly when every
   * hidden cell is 1, and a pinned or narrowed cell is always below the floor.
   */
  it('pins a hidden cell only when every hidden cell is 1, over every small table', () => {
    // Every descending table of up to six cells of 1..12, plus a large first cell.
    const tables: number[][] = [];
    const grow = (t: number[]) => {
      if (t.length > 0) tables.push([60, ...t]);
      if (t.length === 6) return;
      for (let n = 1; n <= (t.at(-1) ?? 12); n += 1) grow([...t, n]);
    };
    grow([]);
    let checked = 0;
    let pinned = 0;
    for (const counts of tables) {
      const plan = planSuppression(counts);
      if (plan.withhold) continue;
      const hiddenIdx = [...plan.belowFloor, ...plan.complementary];
      if (hiddenIdx.length === 0) continue;
      const shown = counts.filter((_, i) => !hiddenIdx.includes(i));
      const sum = hiddenIdx.reduce((a, i) => a + counts[i]!, 0);
      const values = possibleValues(hiddenIdx.length, sum, Math.min(...shown));
      expect(values.length === 1).toBe(sum === hiddenIdx.length);
      // Whatever a vendor can narrow a hidden cell to, a value below the floor stays in it.
      expect(values.some((v) => isBelowFloor(v))).toBe(true);
      if (values.length === 1) {
        expect(values).toEqual([1]);
        pinned += 1;
      }
      checked += 1;
    }
    expect(checked).toBeGreaterThan(1000);
    // The all-ones case is reached: five cells of 1 hide five cells summing to 5.
    expect(pinned).toBeGreaterThan(0);
    expect(planSuppression([60, 1, 1, 1, 1, 1])).toEqual({
      belowFloor: [1, 2, 3, 4, 5],
      complementary: [],
      withhold: false,
    });
    // The check has teeth. Two cells summing to 2 are both 1. Summing to 3, either is 1 or 2.
    expect(derivable(2, 2, 100)).toBe(true);
    expect(derivable(2, 3, 100)).toBe(false);
  });

  /** The four leak cases of the AECI-940 review, with their outputs under the ruled sum. */
  it.each([
    // Hidden sum 2 is under 5: the only other cell would join, so the table is withheld.
    { counts: [100, 1, 1], plan: { belowFloor: [1, 2], complementary: [0], withhold: true } },
    // Hidden sum 3 is under 5: the same.
    { counts: [100, 2, 1], plan: { belowFloor: [1, 2], complementary: [0], withhold: true } },
    // One floored cell: FR 5 joins it, summing to 6. US shown.
    { counts: [100, 5, 1], plan: { belowFloor: [2], complementary: [1], withhold: false } },
    // GB 2 plus one FR or CA 5, summing to 7. US and the other 5 shown.
    { counts: [100, 5, 5, 2], plan: { belowFloor: [3], complementary: [2], withhold: false } },
    // {US 40, CA 3, GB 2, IN 1}: three floored cells summing to 6. US shown.
    { counts: [40, 3, 2, 1], plan: { belowFloor: [1, 2, 3], complementary: [], withhold: false } },
  ])('plans $counts under the ruled sum', ({ counts, plan }) => {
    expect(planSuppression(counts)).toEqual(plan);
  });

  it('stays zod-free, so the lazy Performance route never loads zod', () => {
    const source = readFileSync(join(__dirname, 'vendor-performance-rules.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"]zod/);
    expect(source).not.toMatch(/^import (?!type)/m);
  });
});

describe('the search section', () => {
  const figures = { impressions: 100, clicks: 4, ctr: 0.04, position: 8.2 };

  function connected(mode: 'operator' | 'vendor'): SearchEngineData {
    return {
      totals: figures,
      previous: null,
      series: [
        { day: DAYS[0]!, ...figures },
        { day: DAYS[1]!, unavailable: true, reason: 'missing' },
        { day: DAYS[2]!, unavailable: true, reason: 'waiting' },
      ],
      coverage: {
        stored_from: '2026-07-05',
        newest_day: DAYS[0]!,
        days_stored: 1,
        days_waiting: 1,
        days_missing: 1,
        days_before_collection: 0,
        days_truncated: 0,
        previous_days_stored: 3,
      },
      last_pulled_at: '2026-12-10T22:05:00.000Z',
      stale: false,
      pages: {
        floor_mode: mode,
        rows: [
          {
            url: 'https://www.aecintegrations.com/products/summit-model',
            entity: { type: 'product', product: P1 },
            ...figures,
          },
        ],
        total: 1,
        zero_activity: 0,
        unlisted: 0,
        offset: 0,
        limit: TABLE_FIRST_ROWS,
      },
      ...(mode === 'operator'
        ? {
            phrases: {
              windows: [
                {
                  from: '2026-11-13',
                  to: '2026-12-10',
                  phrases: [
                    { query: 'summit sync', impressions: 9, clicks: 1, position: 3, pages: 1 },
                  ],
                },
              ],
              windows_total: 1,
            },
          }
        : {}),
    };
  }
  const bing = { unavailable: 'not_connected' as const };
  const operator = (g: SearchEngineData = connected('operator')) => ({
    ...operatorResponse(),
    search: { google: g, bing },
  });
  const vendor = (g: unknown = connected('vendor')) => ({
    ...vendorResponse(),
    search: { google: g, bing },
  });

  it('accepts a connected engine in both modes', () => {
    expect(issues(operator())).toEqual([]);
    expect(issues(vendor())).toEqual([]);
  });

  it('refuses phrases in a vendor response, wherever they ride (ruling X)', () => {
    const phrases = connected('operator').phrases;
    expect(issues(vendor({ ...connected('vendor'), phrases }))).not.toEqual([]);
    expect(
      issues(vendor({ ...connected('vendor'), phrases: { unavailable: 'failed' } })),
    ).not.toEqual([]);
    const g = connected('vendor');
    const rows = [{ ...g.pages.rows[0]!, top_queries: [{ query: 'summit sync' }] }];
    expect(issues(vendor({ ...g, pages: { ...g.pages, rows } }))).not.toEqual([]);
    expect(PerformanceSearchPagesSchema.safeParse({ ...g.pages, rows }).success).toBe(false);
  });

  it('requires phrases, even failed ones, in an operator response', () => {
    const { phrases: _p, ...without } = connected('operator');
    expect(issues(operator(without))).not.toEqual([]);
    expect(issues(operator({ ...without, phrases: { unavailable: 'failed' } }))).toEqual([]);
  });

  it('refuses a comparison unless both windows are complete', () => {
    expect(issues(operator({ ...connected('operator'), previous: figures }))).toContain(
      'A comparison needs every day of both windows stored',
    );
  });

  it('refuses totals with no stored day, and coverage that does not add up', () => {
    const g = connected('operator');
    expect(issues(operator({ ...g, totals: null }))).toContain(
      'Totals are null exactly when no day of the window is stored',
    );
    expect(issues(operator({ ...g, coverage: { ...g.coverage, days_missing: 0 } }))).toContain(
      'Every window day is stored or has one gap reason',
    );
  });

  it('opens a position sort at the top and counts high to low', () => {
    expect(defaultTableDir('position')).toBe('asc');
    expect(defaultTableDir('clicks')).toBe('desc');
  });
});
