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
        { key: 'linkedin.com', count: 6, below_floor: false, complementary: true },
        { key: 'chatgpt.com', count: 3, below_floor: true, complementary: false },
      ],
      total: 29,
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
      cells: [
        { key: 'google', count: 20, below_floor: false, complementary: false },
        { key: 'linkedin.com', count: null, below_floor: false, complementary: true },
        { key: 'chatgpt.com', count: null, below_floor: true, complementary: false },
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
        'pair_attribution_starts_at',
        'partial_failure',
        'referrer_source_is_unverified',
        'search_console_not_connected',
        'search_console_stale',
        'series_spans_degraded_days',
        'small_group_suppressed',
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
      { key: 'linkedin.com', count: null, below_floor: false, complementary: true },
      { key: 'chatgpt.com', count: 3, below_floor: true, complementary: false },
    ];
    expect(issues({ ...r, sources: { cells } })).toContain(
      'Vendor mode never sends a floored count',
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

  it('never hides exactly one cell (secondary suppression)', () => {
    const r = operatorResponse();
    const cells = [
      { key: 'google', count: 20, below_floor: false, complementary: false },
      { key: 'chatgpt.com', count: 3, below_floor: true, complementary: false },
    ];
    expect(issues({ ...r, sources: { cells, total: 23 } })).toContain(
      'A floored table never hides exactly one cell',
    );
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
    expect(issues({ ...r, series })).toContain('Null exactly while clicks are not collected');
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
      'A floored table never hides exactly one cell',
    );
    expect(issues({ ...r, sources: { ...lone, small_sample: true } })).toEqual([]);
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
      FlooredCellSchema.safeParse({ key: 'a', count: null, below_floor: true, complementary: true })
        .success,
    ).toBe(false);
  });

  it('refuses a null count on a cell that is not hidden', () => {
    expect(
      FlooredCellSchema.safeParse({
        key: 'a',
        count: null,
        below_floor: false,
        complementary: false,
      }).success,
    ).toBe(false);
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

describe('VendorPerformanceCompositionResponseSchema', () => {
  it('carries only the counted classes per day', () => {
    const ok = VendorPerformanceCompositionResponseSchema.safeParse({
      window: operatorResponse().window,
      days: [
        {
          day: DAYS[0],
          version: 'tc-2026.12.1',
          browser_with_human_evidence: 4,
          unresolved: 6,
          unclassified: 0,
        },
        { day: DAYS[1], unavailable: true, reason: 'degraded' },
        {
          day: DAYS[2],
          version: null,
          browser_with_human_evidence: 0,
          unresolved: 0,
          unclassified: 7,
        },
      ],
      totals: { browser_with_human_evidence: 4, unresolved: 6, unclassified: 7 },
      versions: [{ version: 'tc-2026.12.1', first_day: DAYS[0], last_day: DAYS[0], days: 1 }],
      notes: [],
    });
    expect(ok.success).toBe(true);
  });
});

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

  it('stays zod-free, so the lazy Performance route never loads zod', () => {
    const source = readFileSync(join(__dirname, 'vendor-performance-rules.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"]zod/);
    expect(source).not.toMatch(/^import (?!type)/m);
  });
});
