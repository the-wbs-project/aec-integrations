import { z } from 'zod';

import { AdminNoteCodeSchema, AdminNoteSchema } from './admin-panel';
import { compareText } from '../text-sort';
import { LinkRefSchema } from './common';
import {
  COMPOSITION_REASONS,
  CRAWL_DISPLAY_GROUPS,
  DEFAULT_TABLE_SORT,
  isBelowFloor,
  MAX_SUGGESTIONS,
  MIN_HIDDEN_CELLS,
  MIN_HIDDEN_SUM,
  MAX_WINDOW_DAYS,
  PAIR_TABLE_SORTS,
  PRODUCT_TABLE_SORTS,
  SEARCH_DAY_GAP_REASONS,
  SEARCH_PAGE_SORTS,
  SEARCH_PHRASE_WINDOWS_MAX,
  SEARCH_PHRASES_PER_WINDOW,
  DEFAULT_SEARCH_PAGE_SORT,
  SECONDARY_SUPPRESSION,
  TABLE_MAX_LIMIT,
  TABLE_STEP_ROWS,
  UNLISTED_MODES,
  UNLISTED_REASONS,
  WITHHELD_CAUSES,
} from './vendor-performance-rules';

/**
 * The vendor Performance report's wire contract (AECI-940).
 * Source of truth: `docs/VENDOR_PERFORMANCE_SPEC.md` §4 (semantics, with the §1.1
 * rulings of 2026-12-10 and 2026-12-15), `docs/API_CONTRACTS.md` §6.10 (shapes).
 *
 *   GET /api/admin/vendors/:id/performance              summary, first rows of each table
 *   GET /api/admin/vendors/:id/performance/products     one page of the Products table
 *   GET /api/admin/vendors/:id/performance/pairs        one page of the Integrations table
 *   GET /api/admin/vendors/:id/performance/search-pages one page of the Google pages table
 *   GET /api/admin/vendors/:id/performance/export       CSV, same query as the summary
 *   GET /api/admin/vendors/:id/performance/composition  operator only, views by class
 *
 * The vendor twins (`GET /api/vendor/performance...`) wait for the handoff (§1.2) and
 * take the same query and the same payload with `floor_mode: 'vendor'`.
 *
 * **One reader, one branch.** The reader takes a floor mode. `vendor` applies the
 * §2.4 floor (a floored cell's `count` is null), leaves out the source and country
 * totals and leaves out `other_crawlers` and the search phrases. `operator` returns
 * exact counts, marks the cells a vendor would not see, and adds the rest (§4.3).
 *
 * **Unknown is a state, not zero (§2.3 rule 7).** A day the report cannot measure is
 * `{ day, unavailable: true, reason }`, never a zero day. Outbound clicks come from the
 * daily PostHog export (`outbound_click_daily`, §3.8). A day the export has not stored
 * is unavailable for clicks: its click figure is null, never zero. With no stored day
 * in the window, `measurement.outbound_clicks` reads `not_collected` and every click
 * figure is null. A section whose source failed is
 * `{ unavailable: 'failed' }` beside a `partial_failure` note.
 *
 * **Every number is a count of rows** after the §2.3 rules. No distinct-visitor figure
 * exists on this contract. Classes are a filter only: the vendor payload never carries
 * a class count, a per-row class or a reason code (`ADMIN_PANEL_SPEC.md` §13 D19(g)).
 * The class split lives only in the operator-only composition response.
 *
 * The Angular page imports values from `./vendor-performance-rules` and only types from
 * here, so the lazy route never loads zod.
 */

// ─── Shared pieces ──────────────────────────────────────────────────────────

/** A `YYYY-MM-DD` UTC day. */
const UtcDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

const CountSchema = z.number().int().nonnegative();

/** Whole UTC days from `from` to `to`, both inclusive. */
function spanDays(from: string, to: string): number {
  return (
    Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1
  );
}

/**
 * The report's caveat codes: the vendor-safe subset of `AdminNoteCodeSchema`
 * (§4.4). Built with `extract`, so a code missing from the admin enum fails to
 * compile, and `vendor-performance.spec.ts` asserts the subset at runtime too.
 */
export const VendorNoteCodeSchema = AdminNoteCodeSchema.extract([
  'classification_is_heuristic',
  'days_unclassified',
  'classification_version_seam',
  'series_spans_degraded_days',
  'search_console_not_connected',
  'search_console_stale',
  'pair_attribution_starts_at',
  'small_group_suppressed',
  'partial_failure',
  // PENDING RULING 2026-12-15: §4.4 proposes it for the vendor subset; not ruled.
  // Delete this line if Chris rules it operator-only.
  'referrer_source_is_unverified',
  // Ruled 2026-12-16 (ruling T): vendors see the "partly measured" warning.
  'window_partly_measured',
  // AECI-940, ruled 2026-12-16: the day in-app navigation began to count toward product
  // and profile views. It replaced the operator-only `views_exclude_in_app_navigation`.
  'in_app_navigation_counted_from',
  'outbound_clicks_partial',
  'outbound_clicks_truncated',
]);
export type VendorNoteCode = z.infer<typeof VendorNoteCodeSchema>;

/**
 * Every code the report emits. Since the 2026-12-16 ruling the report has no
 * operator-only code: the one it had, `views_exclude_in_app_navigation`, became the
 * vendor-safe `in_app_navigation_counted_from`, so the two sets are the same.
 */
export const PerformanceNoteCodeSchema = VendorNoteCodeSchema;
export type PerformanceNoteCode = z.infer<typeof PerformanceNoteCodeSchema>;

/**
 * One caveat. The `AdminNote` shape with the code narrowed, so the operator console
 * and the vendor page describe a bias in the same words. `message` is an untranslated
 * fallback; the page renders prose from `code` and `params`. In vendor mode the
 * message never addresses the operator.
 */
export const VendorNoteSchema = AdminNoteSchema.extend({ code: PerformanceNoteCodeSchema });
export type VendorNote = z.infer<typeof VendorNoteSchema>;

/** A product as the report names it. */
export const PerformanceProductRefSchema = LinkRefSchema;
export type PerformanceProductRef = z.infer<typeof PerformanceProductRefSchema>;

// ─── Query ──────────────────────────────────────────────────────────────────

/**
 * The summary, export and composition query (§4.1). `from` and `to` are UTC days,
 * **both inclusive**, sent together or not at all. Neither means the last
 * `DEFAULT_WINDOW_DAYS` complete days. The span is at most `MAX_WINDOW_DAYS`.
 *
 * Two checks need today's date, so the reader makes them, not this schema: `to` must
 * be a complete day (before today, UTC), and `from` must be inside the `page_views`
 * retention. Both fail with 400 `VALIDATION_FAILED`.
 *
 * `product` is an owned product id. A product the vendor does not own is 404 (the
 * AECI-520 rule), so the response never confirms another vendor's product exists.
 */
const windowQueryShape = {
  from: UtcDaySchema.optional(),
  to: UtcDaySchema.optional(),
  product: z.string().uuid().optional(),
};

function checkWindowQuery(
  q: { from?: string | undefined; to?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if ((q.from === undefined) !== (q.to === undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: [q.from === undefined ? 'from' : 'to'],
      message: 'Send from and to together, or neither',
    });
    return;
  }
  if (q.from === undefined || q.to === undefined) return;
  const days = spanDays(q.from, q.to);
  if (!Number.isFinite(days) || days < 1) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must not be before from' });
  } else if (days > MAX_WINDOW_DAYS) {
    ctx.addIssue({
      code: 'custom',
      path: ['from'],
      message: `The window is at most ${MAX_WINDOW_DAYS} days`,
    });
  }
}

export const VendorPerformanceQuerySchema = z
  .object(windowQueryShape)
  .superRefine(checkWindowQuery);
export type VendorPerformanceQuery = z.infer<typeof VendorPerformanceQuerySchema>;

/**
 * Whether a table, or the CSV, lists the rows not on the public site (ruled 2026-12-16,
 * P and Q). `exclude`, the default, lists only what the public site shows. `include` adds
 * the unlisted rows with activity, each marked. Off unless asked.
 */
export const UnlistedModeSchema = z.enum(UNLISTED_MODES);

/** The CSV export: the summary query, plus whether to write the unlisted rows (§4.2). */
export const VendorPerformanceExportQuerySchema = z
  .object({ ...windowQueryShape, unlisted: UnlistedModeSchema.default('exclude') })
  .superRefine(checkWindowQuery);
export type VendorPerformanceExportQuery = z.infer<typeof VendorPerformanceExportQuerySchema>;

/** Whether the table lists rows with activity (`exclude`, the default) or only rows without. */
export const PerformanceZeroModeSchema = z.enum(['exclude', 'only']);
export type PerformanceZeroMode = z.infer<typeof PerformanceZeroModeSchema>;

/**
 * The paging half of a table query (§1.1 amendment point 1).
 *
 * **Offset and limit, not `PageQuerySchema` (ruled departure, `API_CONTRACTS.md` §3.1).**
 * The page shows 10 rows, then 25 more per step: rows 1-10, 11-35, 36-60. Those
 * boundaries are not pages of any one fixed size, so `page`/`perPage` would either
 * re-fetch rows the page already holds or make the page trim. The summary returns the
 * first 10; each "Show 25 more" asks for `offset` = rows held, `limit` = 25.
 *
 * `dir` is optional: counts default to high-to-low and `name` to A-to-Z
 * (`defaultTableDir`). Every sort ends on a stable tiebreaker (`name` under `textAsc`,
 * then the product id or `pair_key`), so a step never repeats or skips a row. `q` narrows by name, on the
 * server. A pair matches when either product's name does.
 */
const tablePageQuery = {
  dir: z.enum(['asc', 'desc']).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(TABLE_MAX_LIMIT).default(TABLE_STEP_ROWS),
  q: z.string().trim().min(1).max(100).optional(),
  zero: PerformanceZeroModeSchema.default('exclude'),
  unlisted: UnlistedModeSchema.default('exclude'),
};

/** `GET .../performance/products`. With `product`, the table holds that product only. */
export const VendorPerformanceProductsQuerySchema = z
  .object({
    ...windowQueryShape,
    sort: z.enum(PRODUCT_TABLE_SORTS).default(DEFAULT_TABLE_SORT),
    ...tablePageQuery,
  })
  .superRefine(checkWindowQuery);
export type VendorPerformanceProductsQuery = z.infer<typeof VendorPerformanceProductsQuerySchema>;

/** `GET .../performance/pairs`. With `product`, the pairs that include that product. */
export const VendorPerformancePairsQuerySchema = z
  .object({
    ...windowQueryShape,
    sort: z.enum(PAIR_TABLE_SORTS).default(DEFAULT_TABLE_SORT),
    ...tablePageQuery,
  })
  .superRefine(checkWindowQuery);
export type VendorPerformancePairsQuery = z.infer<typeof VendorPerformancePairsQuerySchema>;

/**
 * `GET .../performance/search-pages`. One row per URL Google reported. `q` matches the
 * page's product or company names. Google reports only pages it showed, so no row is
 * ever without activity: `zero: 'only'` returns an empty page.
 */
export const VendorPerformanceSearchPagesQuerySchema = z
  .object({
    ...windowQueryShape,
    sort: z.enum(SEARCH_PAGE_SORTS).default(DEFAULT_SEARCH_PAGE_SORT),
    ...tablePageQuery,
  })
  .superRefine(checkWindowQuery);
export type VendorPerformanceSearchPagesQuery = z.infer<
  typeof VendorPerformanceSearchPagesQuerySchema
>;

// ─── Window and measurement ─────────────────────────────────────────────────

/**
 * The window. Days are **inclusive** at both ends, unlike `AdminWindow`'s half-open
 * datetimes, because the page labels whole days ("Nov 10 to Dec 9"). `previous` is
 * the same-length window immediately before (§2.3 rule 8).
 */
export const PerformanceWindowSchema = z.object({
  from: UtcDaySchema,
  to: UtcDaySchema,
  days: z.number().int().min(1).max(MAX_WINDOW_DAYS),
  timezone: z.literal('UTC'),
  previous: z.object({ from: UtcDaySchema, to: UtcDaySchema }),
});
export type PerformanceWindow = z.infer<typeof PerformanceWindowSchema>;

/**
 * Where outbound click counts stand. Clicks live in PostHog, which a Worker cannot read
 * (ADR 0024), so a daily GitHub Actions job copies their daily totals into D1 (§3.8).
 *
 * - `available`: at least one day of the window is stored. A window day the export has
 *   not stored has a null click figure in the series, and the totals cover the stored
 *   days only, with an `outbound_clicks_partial` note.
 * - `not_collected`: no day of the window is stored. Every click figure in the response
 *   is null, and the page says "not available yet", never 0.
 */
export const OutboundClicksStateSchema = z.enum(['available', 'not_collected']);
export type OutboundClicksState = z.infer<typeof OutboundClicksStateSchema>;

/** §5.2 item 1's facts line. */
export const PerformanceMeasurementSchema = z.object({
  /**
   * "Measured since": the first UTC day `page_views` still holds, for every vendor
   * alike. A day after it with no rows for this vendor is a valid zero, not a gap
   * (§5.3 "Valid zero"). Retention moves it forward (§3.7).
   */
  started_at: UtcDaySchema,
  /** The first day with figures: the later of `started_at` and the retention floor
   *  (§5.3 "Long history"). A day before it is `before_measurement`. A previous period
   *  is compared only when all of it is on or after this day, else `previous` is null. */
  earliest_available_day: UtcDaySchema,
  /** The latest classifier version in the window; null when no day in it is classified. */
  classifier_version: z.string().min(1).nullable(),
  /** The claim's approval day; null for an unclaimed vendor. Labels pre-claim history (§2.3 rule 9). */
  claimed_at: UtcDaySchema.nullable(),
  /** When the newest row the report read was written. */
  last_refreshed_at: z.string().datetime(),
  outbound_clicks: OutboundClicksStateSchema,
  /**
   * "Outbound clicks collected from": the oldest day the click export has stored, the
   * dated seam of §2.3 rule 10 for clicks. Null when nothing is stored yet. Days before
   * it are never zero: they are not collected.
   */
  outbound_clicks_from: UtcDaySchema.nullable(),
});
export type PerformanceMeasurement = z.infer<typeof PerformanceMeasurementSchema>;

/**
 * The product picker's options and the current pick (§1.1 amendment point 2).
 * `products` is every product the vendor owns, whatever its activity, in name order.
 */
export const PerformanceScopeSchema = z.object({
  product: PerformanceProductRefSchema.nullable(),
  products: z.array(PerformanceProductRefSchema),
});
export type PerformanceScope = z.infer<typeof PerformanceScopeSchema>;

// ─── Totals and series ──────────────────────────────────────────────────────

/**
 * A headline figure. `previous` is null when no day of the previous window was
 * measured (first use): the page shows no comparison then. A zero `previous` shows
 * counts only, never a percentage (§2.3 rule 8).
 */
export const PerformanceCountSchema = z.object({
  current: CountSchema,
  previous: CountSchema.nullable(),
});
export type PerformanceCount = z.infer<typeof PerformanceCountSchema>;

/** Company profile views while a product is picked (§1.1 amendment point 2). */
export const NotApplicableSchema = z.object({ not_applicable: z.literal(true) });

/** Outbound clicks before a click source exists. */
export const ClicksNotCollectedSchema = z.object({ unavailable: z.literal('not_collected') });

/** A figure whose source read failed. A `partial_failure` note names the section. */
export const SectionFailedSchema = z.object({ unavailable: z.literal('failed') });

export const PerformanceTotalsSchema = z.object({
  profile_views: z.union([PerformanceCountSchema, NotApplicableSchema]),
  product_views: PerformanceCountSchema,
  /** Each integration-page view once, even when the vendor owns both products (§2.3 rule 5). */
  pair_views: PerformanceCountSchema,
  /** Clicks delivered to this vendor's own sites (§3.2 "Delivered"). */
  outbound_clicks: z.union([PerformanceCountSchema, ClicksNotCollectedSchema]),
  /** Failed when the crawl read failed, beside `crawls: { unavailable: 'failed' }`. */
  crawls: z.union([PerformanceCountSchema, SectionFailedSchema]),
  /** The `assistant_fetch` display group's count (§2.3 rule 3). Failed with `crawls`. */
  assistant_fetches: z.union([PerformanceCountSchema, SectionFailedSchema]),
});
export type PerformanceTotals = z.infer<typeof PerformanceTotalsSchema>;

/**
 * One measured day. `profile_views` is null while a product is picked (not
 * applicable). `outbound_clicks` is null when the click export has not stored the day,
 * and on every day while clicks are not collected.
 */
export const PerformanceSeriesDaySchema = z.object({
  day: UtcDaySchema,
  profile_views: CountSchema.nullable(),
  product_views: CountSchema,
  pair_views: CountSchema,
  outbound_clicks: CountSchema.nullable(),
});

/**
 * Why a day has no figures. The chart draws a gap, never a zero (§2.3 rule 7).
 *
 * - `before_measurement`: the day is before `measurement.earliest_available_day`.
 * - `degraded`: the day fails the arrival-telemetry coverage bar (§2.2, AECI-868).
 */
export const UnavailableDayReasonSchema = z.enum(['before_measurement', 'degraded']);
export type UnavailableDayReason = z.infer<typeof UnavailableDayReasonSchema>;

export const PerformanceUnavailableDaySchema = z.object({
  day: UtcDaySchema,
  unavailable: z.literal(true),
  reason: UnavailableDayReasonSchema,
});

export const PerformanceSeriesEntrySchema = z.union([
  PerformanceSeriesDaySchema,
  PerformanceUnavailableDaySchema,
]);
export type PerformanceSeriesEntry = z.infer<typeof PerformanceSeriesEntrySchema>;

// ─── Tables ─────────────────────────────────────────────────────────────────

/** The two floor modes of the one reader (§4.3). */
export const FloorModeSchema = z.enum(['vendor', 'operator']);
export type FloorMode = z.infer<typeof FloorModeSchema>;

/** Why a row is not on the public site (`UNLISTED_REASONS`). Operator mode only. */
export const UnlistedReasonSchema = z.enum(UNLISTED_REASONS);

/**
 * The mark on a row the public site does not show (ruled 2026-12-16, P and Q). A row
 * without it is listed. The page labels a marked row "Not on the public site".
 *
 * - Operator mode: `{ reasons }`, at least one, in `UNLISTED_REASONS` order.
 * - Vendor mode: `{}`. A vendor never gets a reason, so it never learns what another
 *   party did. The table and summary checks refuse `reasons` in a vendor payload.
 */
export const UnlistedMarkSchema = z.union([
  z.object({ reasons: z.array(UnlistedReasonSchema).min(1) }).strict(),
  z.object({}).strict(),
]);
export type UnlistedMark = z.infer<typeof UnlistedMarkSchema>;

/** A Products table row (§5.2 item 4). `previous` is null when the previous window was not measured. */
export const PerformanceProductRowSchema = z.object({
  product: PerformanceProductRefSchema,
  views: CountSchema,
  /** Views of integration pages naming this product, once per endpoint (§2.3 rule 5). */
  pair_views: CountSchema,
  /** Delivered clicks from this product's page over the stored days; null while not collected. */
  outbound_clicks: CountSchema.nullable(),
  previous: z
    .object({
      views: CountSchema,
      pair_views: CountSchema,
      outbound_clicks: CountSchema.nullable(),
    })
    .nullable(),
  /** Present only on a row the public site does not show. */
  unlisted: UnlistedMarkSchema.optional(),
});
export type PerformanceProductRow = z.infer<typeof PerformanceProductRowSchema>;

/**
 * Outbound clicks on a pair page, in the three §3.2 buckets. `shared` is shown beside
 * `to_you`, never added to it.
 */
export const PairOutboundClicksSchema = z.object({
  to_you: CountSchema,
  shared: CountSchema,
  elsewhere: CountSchema,
});

/**
 * How the pair connects, in the catalog's delivered / reachable / buildable vocabulary
 * (§5.2 item 5). `via` is the connector for `reachable`. `tier: null` is a pair page
 * with no edge, which still renders (§3.1).
 */
export const PairRelationSchema = z.object({
  tier: z.enum(['delivered', 'reachable', 'buildable']).nullable(),
  via: PerformanceProductRefSchema.nullable(),
});

/** An Integrations table row (§5.2 item 5). Both URL orientations are one row. */
export const PerformancePairRowSchema = z.object({
  /** `canonicalPairIds(a, b).join(':')`, the AECI-929 / AECI-933 key. */
  pair_key: z.string().regex(/^[^:]+:[^:]+$/),
  /** Canonical order, lower id first. */
  products: z.tuple([PerformanceProductRefSchema, PerformanceProductRefSchema]),
  /** True when the vendor owns both products. The row then counts once in the totals. */
  owns_both: z.boolean(),
  relation: PairRelationSchema,
  views: CountSchema,
  /** Null when the crawl read failed (a `partial_failure` note says so). */
  crawls: CountSchema.nullable(),
  assistant_fetches: CountSchema.nullable(),
  /** Null while clicks are not collected. */
  outbound_clicks: PairOutboundClicksSchema.nullable(),
  previous: z
    .object({
      views: CountSchema,
      crawls: CountSchema.nullable(),
      assistant_fetches: CountSchema.nullable(),
      outbound_clicks: PairOutboundClicksSchema.nullable(),
    })
    .nullable(),
  /** Present only on a row the public site does not show. Its `relation` is then empty. */
  unlisted: UnlistedMarkSchema.optional(),
});
export type PerformancePairRow = z.infer<typeof PerformancePairRowSchema>;

/**
 * One page of a table, and the summary's first rows of it.
 *
 * - `total`: rows with activity that match `q`. The heading's "10 of 100". With
 *   `unlisted: 'include'` it counts the unlisted rows with activity too.
 * - `zero_activity`: listed rows with no activity that match `q`. The folded line's count.
 * - `unlisted`: rows with activity that match `q` and that the public site does not
 *   show, whatever `unlisted` mode was asked. The toggle's "Show N not on the public
 *   site". Zero means the page renders no toggle. In vendor mode it counts only the rows
 *   a vendor may see (§4.4, "As built, the unlisted rows").
 * - `rows`: the slice `[offset, offset + limit)` of whichever set `zero` picked.
 *
 * A row has no activity when it has no views by people in the window (ruled
 * 2026-12-16, ruling Z). Crawls do not make a row active. The summary always lists
 * `zero: 'exclude'` and `unlisted: 'exclude'`. An unlisted row with no activity is never
 * listed.
 *
 * `floor_mode` is the reader's, so the check below can refuse an operator-only reason
 * in a vendor page.
 */
function tablePageSchema<T extends z.ZodType<{ unlisted?: UnlistedMark | undefined }>>(row: T) {
  return z
    .object({
      floor_mode: FloorModeSchema,
      rows: z.array(row),
      total: CountSchema,
      zero_activity: CountSchema,
      unlisted: CountSchema,
      offset: CountSchema,
      limit: z.number().int().min(1).max(TABLE_MAX_LIMIT),
    })
    .superRefine((page, ctx) => {
      const why = unlistedRowIssue(page.rows, page.floor_mode);
      if (why)
        ctx.addIssue({
          code: 'custom',
          path: ['rows', why.index, 'unlisted'],
          message: why.message,
        });
    });
}

/**
 * The leak check on unlisted rows: a vendor row never carries a reason, and an operator
 * row always does. It cannot tell from the shape whose doing a row was. The reader holds
 * that rule (`vendorMaySeeUnlisted` in `apps/api/src/lib/vendor-performance.ts`).
 */
function unlistedRowIssue(
  rows: readonly { unlisted?: UnlistedMark | undefined }[],
  mode: FloorMode,
): { index: number; message: string } | null {
  for (const [index, r] of rows.entries()) {
    if (r.unlisted === undefined) continue;
    const hasReasons = 'reasons' in r.unlisted;
    if (mode === 'vendor' && hasReasons) {
      return { index, message: 'A vendor row never carries the reason it is unlisted' };
    }
    if (mode === 'operator' && !hasReasons) {
      return { index, message: 'An operator row says why it is unlisted' };
    }
  }
  return null;
}

export const PerformanceProductsPageSchema = tablePageSchema(PerformanceProductRowSchema);
export type PerformanceProductsPage = z.infer<typeof PerformanceProductsPageSchema>;

export const PerformancePairsPageSchema = tablePageSchema(PerformancePairRowSchema);
export type PerformancePairsPage = z.infer<typeof PerformancePairsPageSchema>;

// ─── Floored breakdowns ─────────────────────────────────────────────────────

/**
 * One referrer-source or country cell with its count.
 *
 * - `below_floor`: the cell counts fewer than `SMALL_GROUP_FLOOR` rows. Operator mode
 *   only: a vendor never sees such a cell's count.
 * - `complementary`: the cell counts 5 or more, and a vendor does not see it only to
 *   protect the floored cells in the same table (`planSuppression`). Operator mode
 *   only.
 *
 * The operator gets every cell in this shape, with the flags telling it what a vendor
 * does not see. A vendor gets this shape only for the cells it sees, so both flags
 * are false there. The two flags never both hold.
 */
export const CountedCellSchema = z
  .object({
    key: z.string().min(1),
    count: z.number().int().positive(),
    below_floor: z.boolean(),
    complementary: z.boolean(),
  })
  .superRefine((cell, ctx) => {
    if (cell.below_floor && cell.complementary) {
      ctx.addIssue({
        code: 'custom',
        message: 'A cell is below the floor or complementary, not both',
      });
    }
    if (cell.below_floor !== isBelowFloor(cell.count)) {
      ctx.addIssue({
        code: 'custom',
        path: ['below_floor'],
        message: 'below_floor disagrees with count',
      });
    }
  });
export type CountedCell = z.infer<typeof CountedCellSchema>;

/**
 * A cell a vendor does not see: the key and nothing else. Vendor mode only. It carries
 * no flag, so a vendor cannot tell a floored cell (fewer than 5) from a complementary
 * one (5 or more). The page shows it as "hidden for privacy", never as "fewer than 5".
 */
export const HiddenCellSchema = z.object({ key: z.string().min(1), count: z.null() }).strict();
export type HiddenCell = z.infer<typeof HiddenCellSchema>;

export const FlooredCellSchema = z.union([CountedCellSchema, HiddenCellSchema]);
export type FlooredCell = z.infer<typeof FlooredCellSchema>;

/**
 * Why a section has no figures.
 *
 * - `failed`: its source failed. A `partial_failure` note names the section. The page
 *   keeps the figures it already held, with their time, and offers a retry (§5.3).
 * - `small_sample`: the table is withheld from the vendor. `cause` says why, and the
 *   page gives one message per cause (ruled 2026-12-16): `too_few_views` when the
 *   window has fewer than `SMALL_SAMPLE_VIEWS` counted views, `protects_small_groups`
 *   when no safe set of hidden cells leaves a cell to show (`planSuppression`). `rows`
 *   is the window's counted views in scope, a figure the vendor already sees, never the
 *   table's own sum.
 */
export const WithheldCauseSchema = z.enum(WITHHELD_CAUSES);

export const BreakdownWithheldSchema = z.union([
  z.object({ unavailable: z.literal('failed') }),
  z.object({
    unavailable: z.literal('small_sample'),
    rows: CountSchema,
    cause: WithheldCauseSchema,
  }),
]);

/**
 * A floored breakdown. Operator mode: every cell, largest first. Vendor mode: the
 * cells it sees, largest first, then the hidden cells ordered by key (`compareText`),
 * so their position says nothing about their size. `total` exists in operator mode
 * only: in the vendor view a total beside a hidden cell would let a vendor recover it
 * by subtraction (§2.4, amended 2026-12-15).
 *
 * `small_sample` is operator mode only: the operator sees the cells a vendor would see
 * withheld as `small_sample`, and this flag says so, with `withheld_cause` beside it. It
 * is never `true` in the vendor payload, where the table is withheld.
 */
export const FlooredBreakdownSchema = z.union([
  z
    .object({
      cells: z.array(FlooredCellSchema),
      total: CountSchema.optional(),
      small_sample: z.boolean().optional(),
      withheld_cause: WithheldCauseSchema.optional(),
    })
    .refine((b) => (b.small_sample === true) === (b.withheld_cause !== undefined), {
      message: 'withheld_cause is present exactly when small_sample is true',
      path: ['withheld_cause'],
    }),
  BreakdownWithheldSchema,
]);
export type FlooredBreakdown = z.infer<typeof FlooredBreakdownSchema>;

// ─── Crawls ─────────────────────────────────────────────────────────────────

/** One named crawler inside a group, by its stored `bot_name` label. */
export const CrawlerCountSchema = z.object({
  bot_name: z.string().min(1),
  count: z.number().int().positive(),
});
export type CrawlerCount = z.infer<typeof CrawlerCountSchema>;

/**
 * A crawl display group (§1.1 amendment point 5). `crawlers` lists the allow-listed
 * labels that counted rows, largest first. It is always empty for `other`: the vendor
 * payload never names a crawler inside Other.
 */
export const CrawlGroupSchema = z
  .object({
    group: z.enum(CRAWL_DISPLAY_GROUPS),
    count: CountSchema,
    crawlers: z.array(CrawlerCountSchema),
  })
  .refine((g) => g.group !== 'other' || g.crawlers.length === 0, {
    message: 'Other never names its crawlers here; the operator reads other_crawlers',
    path: ['crawlers'],
  });
export type CrawlGroup = z.infer<typeof CrawlGroupSchema>;

/** Every display group, in `CRAWL_DISPLAY_GROUPS` order, including empty ones. */
export const PerformanceCrawlsSchema = z.union([
  z.object({ groups: z.array(CrawlGroupSchema) }),
  z.object({ unavailable: z.literal('failed') }),
]);
export type PerformanceCrawls = z.infer<typeof PerformanceCrawlsSchema>;

/**
 * Operator only (§1.1 amendment point 7): each crawler counted under Other, largest
 * first. `bot_name` null is an `is_bot = 1` row with no stored label.
 */
export const OtherCrawlerSchema = z.object({
  bot_name: z.string().min(1).nullable(),
  count: z.number().int().positive(),
});
export type OtherCrawler = z.infer<typeof OtherCrawlerSchema>;

// ─── Search ─────────────────────────────────────────────────────────────────

/**
 * Google's figures for a set of pages and days.
 *
 * - `ctr` is summed clicks over summed impressions, never an average of daily rates.
 *   Null when nothing was shown.
 * - `position` is weighted by impressions: `sum(position * impressions) /
 *   sum(impressions)`, never an average of averages. 1 is the top. Null when nothing was
 *   shown, or when the engine reported no position.
 */
export const SearchFiguresSchema = z.object({
  impressions: CountSchema,
  clicks: CountSchema,
  ctr: z.number().min(0).max(1).nullable(),
  position: z.number().nonnegative().nullable(),
});
export type SearchFigures = z.infer<typeof SearchFiguresSchema>;

/** Why a day has no search figures (`SEARCH_DAY_GAP_REASONS`). Never drawn as zero. */
export const SearchDayGapReasonSchema = z.enum(SEARCH_DAY_GAP_REASONS);

/**
 * One day of the search series. A day with a completed pull and nothing for this vendor
 * is a true zero. A day with no completed pull is unavailable, with the reason.
 *
 * The day is Google's reporting day, which is Pacific time. The report window's days are
 * UTC. The two are matched by calendar date.
 */
export const SearchSeriesEntrySchema = z.union([
  SearchFiguresSchema.extend({ day: UtcDaySchema }),
  z.object({
    day: UtcDaySchema,
    unavailable: z.literal(true),
    reason: SearchDayGapReasonSchema,
  }),
]);
export type SearchSeriesEntry = z.infer<typeof SearchSeriesEntrySchema>;

/**
 * How much of the window is stored. The window's days split into `days_stored` plus the
 * three gap reasons, and the four sum to the window's days.
 */
export const SearchCoverageSchema = z.object({
  /** The oldest and newest days with a completed pull, whatever the window. */
  stored_from: UtcDaySchema,
  newest_day: UtcDaySchema,
  days_stored: CountSchema,
  /** Newer than the newest stored day: Google has not reported them or the weekly pull
   *  has not run since. Expected, never a fault. */
  days_waiting: CountSchema,
  /** Between the first and the newest stored day with no completed pull. A real gap. */
  days_missing: CountSchema,
  days_before_collection: CountSchema,
  /** Stored days whose pull hit the engine's row limit: their figures are a floor. */
  days_truncated: CountSchema,
  /** Stored days of the previous window. A comparison needs both windows complete. */
  previous_days_stored: CountSchema,
});
export type SearchCoverage = z.infer<typeof SearchCoverageSchema>;

/**
 * One of the vendor's pages in Google's results, summed over the window's stored days.
 * One row per URL: a product whose address changed has a row per address. An
 * integration page is one URL per orientation.
 */
export const PerformanceSearchPageRowSchema = SearchFiguresSchema.extend({
  url: z.string().url(),
  /** What the page is about: a product, the company profile, or a pair. */
  entity: z.discriminatedUnion('type', [
    z.object({ type: z.literal('product'), product: PerformanceProductRefSchema }),
    z.object({ type: z.literal('vendor'), vendor: LinkRefSchema }),
    z.object({
      type: z.literal('pair'),
      products: z.tuple([PerformanceProductRefSchema, PerformanceProductRefSchema]),
    }),
  ]),
  /** Present only on a page the public site does not show. */
  unlisted: UnlistedMarkSchema.optional(),
  /** Never present. Phrases ride only in the operator's `phrases` (ruling X). */
  top_queries: z.never().optional(),
});
export type PerformanceSearchPageRow = z.infer<typeof PerformanceSearchPageRowSchema>;

export const PerformanceSearchPagesSchema = tablePageSchema(PerformanceSearchPageRowSchema);
export type PerformanceSearchPages = z.infer<typeof PerformanceSearchPagesSchema>;

/** One search phrase over one 28-day window, summed over the vendor's pages. */
export const SearchPhraseSchema = z.object({
  query: z.string().min(1),
  impressions: CountSchema,
  clicks: CountSchema,
  position: z.number().nonnegative().nullable(),
  /** How many of the vendor's pages list the phrase among their stored top ten. */
  pages: z.number().int().positive(),
});
export type SearchPhrase = z.infer<typeof SearchPhraseSchema>;

/** One stored 28-day window. Windows start a week apart, so they overlap and never add up. */
export const SearchPhraseWindowSchema = z.object({
  from: UtcDaySchema,
  to: UtcDaySchema,
  phrases: z.array(SearchPhraseSchema).max(SEARCH_PHRASES_PER_WINDOW),
});
export type SearchPhraseWindow = z.infer<typeof SearchPhraseWindowSchema>;

/**
 * Operator only (ruling X, AECI-940): the top phrases of the stored 28-day windows that
 * overlap the report window, newest first, at most `SEARCH_PHRASE_WINDOWS_MAX` of them.
 * `windows_total` counts every overlapping window.
 */
export const SearchPhrasesSchema = z.union([
  z.object({
    windows: z.array(SearchPhraseWindowSchema).max(SEARCH_PHRASE_WINDOWS_MAX),
    windows_total: CountSchema,
  }),
  SectionFailedSchema,
]);
export type SearchPhrases = z.infer<typeof SearchPhrasesSchema>;

/** One engine's figures. `stale` when the last pull is older than `SEARCH_CONSOLE_STALE_DAYS` (8, §5.3). */
export const SearchEngineDataSchema = z
  .object({
    /** Over the stored days of the window. Null when no day of it is stored. */
    totals: SearchFiguresSchema.nullable(),
    /** Null unless every day of BOTH windows is stored. */
    previous: SearchFiguresSchema.nullable(),
    /** One entry per window day, in order. */
    series: z.array(SearchSeriesEntrySchema),
    coverage: SearchCoverageSchema,
    last_pulled_at: z.string().datetime(),
    stale: z.boolean(),
    /** The first `TABLE_FIRST_ROWS` pages, by clicks then impressions. */
    pages: PerformanceSearchPagesSchema,
    /** Operator mode only. A vendor response carrying it fails to parse. */
    phrases: SearchPhrasesSchema.optional(),
  })
  .superRefine((g, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    const c = g.coverage;
    const stored = g.series.filter((d) => !('unavailable' in d)).length;
    if (stored !== c.days_stored) issue(['coverage', 'days_stored'], 'Counts the stored days');
    if (
      c.days_stored + c.days_waiting + c.days_missing + c.days_before_collection !==
      g.series.length
    ) {
      issue(['coverage'], 'Every window day is stored or has one gap reason');
    }
    if ((g.totals === null) !== (c.days_stored === 0)) {
      issue(['totals'], 'Totals are null exactly when no day of the window is stored');
    }
    if (
      g.previous !== null &&
      (c.days_stored < g.series.length || c.previous_days_stored < g.series.length)
    ) {
      issue(['previous'], 'A comparison needs every day of both windows stored');
    }
  });
export type SearchEngineData = z.infer<typeof SearchEngineDataSchema>;

/** An engine with no figures: never connected, or its read failed. */
export const SearchEngineUnavailableSchema = z.object({
  unavailable: z.enum(['not_connected', 'failed']),
});

const SearchEngineSchema = z.union([SearchEngineDataSchema, SearchEngineUnavailableSchema]);

/** Google and Bing, each on its own, never added together (§2.1). */
export const PerformanceSearchSchema = z.object({
  google: SearchEngineSchema,
  bing: SearchEngineSchema,
});
export type PerformanceSearch = z.infer<typeof PerformanceSearchSchema>;

// ─── Suggestions ────────────────────────────────────────────────────────────

/**
 * One evidence-attached gap (§5.2 item 6). The page writes the sentence from `kind`
 * and the evidence, so the text is localized.
 *
 * - `unconfirmed_flows`: a viewed pair whose data flows the vendor has not confirmed.
 * - `missing_docs_link`: a clicked mechanism with no docs link on the vendor's side.
 *   While clicks are not collected, `outbound_clicks` is null and `views` carries the
 *   pair's counted views, the stand-in the rule fires on (`SUGGEST_MIN_MECHANISM_VIEWS`).
 *   `views` is optional only so a payload built before it existed still parses; the
 *   reader always sends it.
 * - `empty_usefulness`: a viewed product whose "How teams use it" field is empty.
 *
 * Every figure is from the report window. The rules and their thresholds are in
 * `vendor-performance-rules.ts`. `href` leads to the vendor's editor. Both mounts get
 * it. The admin mount shows the suggestion as plain text (§1.1 amendment point 8).
 */
export const PerformanceSuggestionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('unconfirmed_flows'),
    pair_key: z.string().min(1),
    products: z.tuple([PerformanceProductRefSchema, PerformanceProductRefSchema]),
    views: CountSchema,
    unconfirmed: z.number().int().positive(),
    href: z.string().min(1),
  }),
  z.object({
    kind: z.literal('missing_docs_link'),
    pair_key: z.string().min(1),
    products: z.tuple([PerformanceProductRefSchema, PerformanceProductRefSchema]),
    via: PerformanceProductRefSchema.nullable(),
    outbound_clicks: CountSchema.nullable(),
    views: CountSchema.optional(),
    href: z.string().min(1),
  }),
  z.object({
    kind: z.literal('empty_usefulness'),
    product: PerformanceProductRefSchema,
    views: CountSchema,
    href: z.string().min(1),
  }),
]);
export type PerformanceSuggestion = z.infer<typeof PerformanceSuggestionSchema>;

// ─── The summary response ───────────────────────────────────────────────────

function hiddenCellIssues(
  cells: readonly FlooredCell[],
  mode: FloorMode,
  withheldFromVendor: boolean,
): string | null {
  if (mode === 'vendor') {
    const firstHidden = cells.findIndex((c) => c.count === null);
    const shown = firstHidden === -1 ? cells : cells.slice(0, firstHidden);
    const hidden = firstHidden === -1 ? [] : cells.slice(firstHidden);
    if (hidden.some((c) => c.count !== null)) {
      return 'Vendor mode lists the hidden cells after every cell it shows';
    }
    // The flags would tell a floored cell from a complementary one.
    if (shown.some((c) => c.count !== null && (c.below_floor || c.complementary))) {
      return 'Vendor mode never sends a floored or complementary cell with its count';
    }
    for (let i = 1; i < hidden.length; i += 1) {
      if (compareText(hidden[i - 1]!.key, hidden[i]!.key) > 0) {
        return 'Vendor mode orders the hidden cells by key';
      }
    }
    if (SECONDARY_SUPPRESSION && hidden.length > 0 && hidden.length < MIN_HIDDEN_CELLS) {
      return `A vendor table hides no cell or at least ${MIN_HIDDEN_CELLS}`;
    }
    if (hidden.length > 0 && shown.length === 0) {
      return 'A vendor table that would hide every cell is withheld';
    }
    return null;
  }
  if (cells.some((c) => c.count === null)) {
    return 'Operator mode always sends the exact count';
  }
  const counted = cells as readonly CountedCell[];
  if (counted.some((c) => c.complementary) && !counted.some((c) => c.below_floor)) {
    return 'A complementary cell protects a below-floor cell; there is none';
  }
  const hidden = counted.filter((c) => c.below_floor || c.complementary);
  if (
    SECONDARY_SUPPRESSION &&
    hidden.length > 0 &&
    !withheldFromVendor &&
    (hidden.length < MIN_HIDDEN_CELLS ||
      hidden.reduce((a, c) => a + c.count, 0) < MIN_HIDDEN_SUM ||
      hidden.length === counted.length)
  ) {
    return 'The cells a vendor would not see fail the suppression rule; the table is withheld from it';
  }
  return null;
}

/**
 * `GET /api/admin/vendors/:id/performance` (and the vendor twin at the handoff).
 * The checks below pin the floor-mode branch and the not-applicable and
 * not-collected states to each other, so a reader cannot half-apply one.
 */
export const VendorPerformanceResponseSchema = z
  .object({
    floor_mode: FloorModeSchema,
    window: PerformanceWindowSchema,
    measurement: PerformanceMeasurementSchema,
    scope: PerformanceScopeSchema,
    totals: PerformanceTotalsSchema,
    /** One entry per window day, in order. */
    series: z.array(PerformanceSeriesEntrySchema),
    /** One entry per previous-window day, in order. Same length as `series`. */
    previous_series: z.array(PerformanceSeriesEntrySchema),
    /** The first `TABLE_FIRST_ROWS` rows by views, high to low. */
    products: PerformanceProductsPageSchema,
    pairs: PerformancePairsPageSchema,
    crawls: PerformanceCrawlsSchema,
    /** Operator mode only. Absent from the vendor payload and the vendor CSV. */
    other_crawlers: z
      .union([z.array(OtherCrawlerSchema), z.object({ unavailable: z.literal('failed') })])
      .optional(),
    /** Claimed referrer sources of arrivals by people. */
    sources: FlooredBreakdownSchema,
    /** Countries of views by people. */
    countries: FlooredBreakdownSchema,
    search: PerformanceSearchSchema,
    suggestions: z.array(PerformanceSuggestionSchema).max(MAX_SUGGESTIONS),
    notes: z.array(VendorNoteSchema),
    /**
     * Never present. The composition (class counts, exclusion reasons) is operator-only
     * and rides only on its own endpoint. Declared so a report carrying one fails to
     * parse rather than having the key stripped, in either floor mode.
     */
    composition: z.never().optional(),
  })
  .superRefine((r, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });

    if (r.series.length !== r.window.days) issue(['series'], 'One series entry per window day');
    if (r.previous_series.length !== r.window.days) {
      issue(['previous_series'], 'One previous entry per window day');
    }

    if (r.floor_mode === 'vendor' && r.other_crawlers !== undefined) {
      issue(['other_crawlers'], 'The vendor payload never carries other_crawlers');
    }
    if (r.floor_mode === 'operator' && r.other_crawlers === undefined) {
      issue(['other_crawlers'], 'The operator payload carries other_crawlers');
    }
    for (const key of ['products', 'pairs'] as const) {
      if (r[key].floor_mode !== r.floor_mode) {
        issue([key, 'floor_mode'], 'A table page carries the report floor mode');
      }
      // The summary's first rows list only what the public site shows (§4.1).
      r[key].rows.forEach((row, i) => {
        if (row.unlisted !== undefined) {
          issue([key, 'rows', i, 'unlisted'], 'The summary lists no unlisted row');
        }
      });
    }
    for (const key of ['sources', 'countries'] as const) {
      const b = r[key];
      if (!('cells' in b)) continue;
      if (r.floor_mode === 'vendor' && b.total !== undefined) {
        issue([key, 'total'], 'No total beside floored cells in the vendor payload');
      }
      if (r.floor_mode === 'operator' && b.total === undefined) {
        issue([key, 'total'], 'The operator payload carries the total');
      }
      if (r.floor_mode === 'vendor' && b.small_sample !== undefined) {
        issue([key, 'small_sample'], 'A vendor never sees a small-sample table; it is withheld');
      }
      // A table a vendor sees withheld may hold one hidden cell: nothing reaches a vendor.
      const why = hiddenCellIssues(b.cells, r.floor_mode, b.small_sample === true);
      if (why) issue([key, 'cells'], why);
    }

    for (const engine of ['google', 'bing'] as const) {
      const e = r.search[engine];
      if ('unavailable' in e) continue;
      const at = ['search', engine];
      if (e.series.length !== r.window.days) {
        issue([...at, 'series'], 'One search entry per window day');
      }
      if (r.floor_mode === 'vendor' && e.phrases !== undefined) {
        issue([...at, 'phrases'], 'The vendor payload never carries search phrases');
      }
      if (r.floor_mode === 'operator' && e.phrases === undefined) {
        issue([...at, 'phrases'], 'The operator payload carries search phrases');
      }
      if (e.pages.floor_mode !== r.floor_mode) {
        issue([...at, 'pages', 'floor_mode'], 'A table page carries the report floor mode');
      }
      e.pages.rows.forEach((row, i) => {
        if (row.unlisted !== undefined) {
          issue([...at, 'pages', 'rows', i, 'unlisted'], 'The summary lists no unlisted row');
        }
      });
    }

    const picked = r.scope.product !== null;
    if (picked !== 'not_applicable' in r.totals.profile_views) {
      issue(
        ['totals', 'profile_views'],
        'Profile views are not applicable exactly while a product is picked',
      );
    }
    const crawlsFailed = 'unavailable' in r.crawls;
    for (const key of ['crawls', 'assistant_fetches'] as const) {
      if (crawlsFailed !== 'unavailable' in r.totals[key]) {
        issue(['totals', key], 'Crawl totals fail exactly when the crawl section fails');
      }
    }
    const notCollected = r.measurement.outbound_clicks === 'not_collected';
    if (notCollected !== 'unavailable' in r.totals.outbound_clicks) {
      issue(['totals', 'outbound_clicks'], 'Clicks are unavailable exactly while not collected');
    }
    if (!notCollected && r.measurement.outbound_clicks_from === null) {
      issue(['measurement', 'outbound_clicks_from'], 'Collected clicks have a first stored day');
    }
    for (const key of ['series', 'previous_series'] as const) {
      r[key].forEach((d, i) => {
        if ('unavailable' in d) return;
        if ((d.profile_views === null) !== picked) {
          issue([key, i, 'profile_views'], 'Null exactly while a product is picked');
        }
        // While collected, a day the export has not stored is null too (§2.3 rule 7).
        if (notCollected && d.outbound_clicks !== null) {
          issue([key, i, 'outbound_clicks'], 'Null on every day while clicks are not collected');
        }
      });
    }
  });
export type VendorPerformanceResponse = z.infer<typeof VendorPerformanceResponseSchema>;

// ─── Operator-only composition ──────────────────────────────────────────────

//
// Ruled 2026-12-16 (ruling H): the composition panel is kept. Everything in this
// section, `COMPOSITION_REASONS` in the rules module, the `/composition` route and
// `lib/vendor-performance-composition.ts` belong together.

/**
 * Counted views by class on each row's day's latest classifier version. The two
 * automation classes are never counted, so they never appear here. The four sum to
 * the counted views.
 */
const CompositionCountsSchema = z.object({
  browser_with_human_evidence: CountSchema,
  unresolved: CountSchema,
  /** Counted views with no class on a classified day's latest version. */
  unclassified: CountSchema,
  /** Counted views on a day the classifier has not run: kept unfiltered (§2.3 rule 1). */
  unclassified_day: CountSchema,
});

const sumCounts = (c: z.infer<typeof CompositionCountsSchema>) =>
  c.browser_with_human_evidence + c.unresolved + c.unclassified + c.unclassified_day;

/** Arrivals and in-app (`spa`) navigations. A NULL `navigation` is an arrival. */
const NavigationSplitSchema = z.object({ arrival: CountSchema, spa: CountSchema });

/** One exclusion reason: how many candidate rows took it, and how they navigated. */
const CompositionReasonRowSchema = z
  .object({
    reason: z.enum(COMPOSITION_REASONS),
    rows: CountSchema,
    arrival: CountSchema,
    spa: CountSchema,
  })
  .refine((r) => r.arrival + r.spa === r.rows, {
    message: 'arrival + spa is the reason row count',
  });

/**
 * `GET /api/admin/vendors/:id/performance/composition`. Operator only: it carries class
 * counts and exclusion reasons, which a vendor never sees (D19(g)). `floor_mode` is the
 * literal `operator`, so this shape can never pass as a vendor response, and the report
 * schema refuses a `composition` key. The summary query; `product` narrows it the same
 * way. Current window only.
 *
 * - `candidates`: every human row (`HUMAN`) of the vendor's pages in the window, the
 *   rows the counted views are drawn from.
 * - `reasons`: each candidate row under the first §2.3 rule 1 test it fails, in
 *   `COMPOSITION_REASONS` order. `counted` equals the summary's profile, product and pair
 *   views added up for the same query.
 * - `days` and `totals`: the counted rows by class. A day before measurement is
 *   unavailable. A degraded day keeps its figures here, as it does in the summary totals.
 */
export const VendorPerformanceCompositionResponseSchema = z
  .object({
    floor_mode: z.literal('operator'),
    window: PerformanceWindowSchema,
    candidates: CountSchema,
    reasons: z.array(CompositionReasonRowSchema),
    navigation: NavigationSplitSchema,
    days: z.array(
      z.union([
        CompositionCountsSchema.extend({
          day: UtcDaySchema,
          /** Null on a day with no classification. */
          version: z.string().min(1).nullable(),
        }),
        PerformanceUnavailableDaySchema,
      ]),
    ),
    totals: CompositionCountsSchema,
    /** Window days the classifier has run on, and days it has not. */
    classified_days: CountSchema,
    unclassified_days: CountSchema,
    /** Every classifier version the window's days were counted on, oldest first. */
    versions: z.array(
      z.object({
        version: z.string().min(1),
        first_day: UtcDaySchema,
        last_day: UtcDaySchema,
        days: z.number().int().positive(),
      }),
    ),
    notes: z.array(AdminNoteSchema),
  })
  .superRefine((r, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    const order = r.reasons.map((x) => x.reason).join();
    if (order !== COMPOSITION_REASONS.join()) {
      issue(['reasons'], 'One row per reason, in COMPOSITION_REASONS order');
    }
    const rows = r.reasons.reduce((a, x) => a + x.rows, 0);
    if (rows !== r.candidates) issue(['reasons'], 'The reasons sum to the candidates');
    if (r.navigation.arrival + r.navigation.spa !== r.candidates) {
      issue(['navigation'], 'arrival + spa is the candidate count');
    }
    const counted = r.reasons.find((x) => x.reason === 'counted')?.rows ?? 0;
    if (sumCounts(r.totals) !== counted) issue(['totals'], 'The classes sum to the counted rows');
    const dayRows = r.days.reduce((a, d) => a + ('unavailable' in d ? 0 : sumCounts(d)), 0);
    if (dayRows !== counted) issue(['days'], 'The days sum to the counted rows');
    if (r.days.length !== r.window.days) issue(['days'], 'One entry per window day');
    if (r.classified_days + r.unclassified_days !== r.window.days) {
      issue(['classified_days'], 'Every window day is classified or not');
    }
  });
export type VendorPerformanceCompositionResponse = z.infer<
  typeof VendorPerformanceCompositionResponseSchema
>;
