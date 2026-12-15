/**
 * The vendor Performance report's rules, as plain constants (AECI-940,
 * `docs/VENDOR_PERFORMANCE_SPEC.md` §2.4, §4.1, §5.2, §5.3).
 *
 * **Zod-free on purpose.** The Performance page is one Angular component on a lazy
 * route (the admin Insights tab first, `/vendor/:vendorSlug/performance` at the
 * handoff). It imports the values here and only `import type` from
 * `./vendor-performance`, which builds the zod schemas. One value import from that
 * file would pull the whole zod chunk into the route (`entitlements.ts` rule 1,
 * `packages/shared/README.md` "Zod-free modules"). This file is on
 * `ZOD_FREE_API_MODULES` in `packages/shared/eslint.config.mjs`, so it may import
 * only other zod-free files.
 *
 * A value marked `PENDING RULING 2026-12-15` is a default Chris has not ruled on.
 * Each is one constant or one array entry, so a ruling is a one-line change.
 */

/**
 * The small-group floor (§2.4). A referrer-source or country cell counting fewer
 * than this many rows shows as "fewer than 5" in the vendor view and the vendor CSV.
 * The operator view shows the exact count and marks the cell.
 */
export const SMALL_GROUP_FLOOR = 5;

/**
 * The small-sample threshold (§5.3 "Small sample"). Below this many counted views in
 * the window, the breakdowns are withheld and the counts stay.
 *
 * PENDING RULING 2026-12-15: §1.1 amendment point 14 leaves the number open. 20 is
 * the wireframe's placeholder.
 */
export const SMALL_SAMPLE_VIEWS = 20;

/**
 * Secondary suppression (§2.4, the OPEN note of 2026-12-15). When a floored table
 * has exactly one cell below the floor, a second cell is hidden too, so a headline
 * figure that equals the table's sum cannot recover the first by subtraction. The
 * second cell carries `complementary: true` (see `FlooredCellSchema`).
 *
 * PENDING RULING 2026-12-15: recommended to Chris, not ruled. Setting this to
 * `false` turns the rule off in the reader and in the response check.
 */
export const SECONDARY_SUPPRESSION = true;

/** Rows each Products and Integrations table shows first (§1.1 amendment point 1). */
export const TABLE_FIRST_ROWS = 10;

/** Rows each "Show 25 more" adds (§1.1 amendment point 1). */
export const TABLE_STEP_ROWS = 25;

/** The largest `limit` the table endpoints accept. Matches `PageQuerySchema`'s cap. */
export const TABLE_MAX_LIMIT = 100;

/** A table gets its search box once it has more than this many rows (§5.2 items 4, 5). */
export const TABLE_SEARCH_MIN_ROWS = TABLE_FIRST_ROWS;

/** The longest window, in whole UTC days. Equals the `page_views` retention (§3.7). */
export const MAX_WINDOW_DAYS = 400;

/** The page's default window: the last 30 complete UTC days (§4.1, §5.2 item 1). */
export const DEFAULT_WINDOW_DAYS = 30;

/** The period presets (§5.2 item 1). 1 is yesterday, never the last 24 hours. */
export const WINDOW_PRESET_DAYS = [1, 7, 30, 90] as const;

/** At most this many suggestions (§5.2 item 6). */
export const MAX_SUGGESTIONS = 3;

/**
 * The crawl display groups, in page order (§1.1 amendment point 5). A crawler counts
 * in a named group only if the read-time allow-list names its stored `bot_name`
 * (`apps/api/src/lib/crawl-display-groups.ts`). Everything else is `other`, which
 * is always last.
 *
 * `search_indexing` names Google and Bing (ruled). The three AI groups are not ruled.
 * There is no preview or social group: those crawlers count as Other (proposed with
 * the AI lists).
 */
export const CRAWL_DISPLAY_GROUPS = [
  'search_indexing',
  // PENDING RULING 2026-12-15: AI search indexing as its own group. If Chris folds it
  // into Other, delete this entry and its three rows in crawl-display-groups.ts.
  'ai_search_indexing',
  // PENDING RULING 2026-12-15: the AI training list.
  'ai_training',
  // PENDING RULING 2026-12-15: the on-demand assistant fetch list.
  'assistant_fetch',
  'other',
] as const;
export type CrawlDisplayGroup = (typeof CRAWL_DISPLAY_GROUPS)[number];

/** The group whose count is `totals.assistant_fetches` (§2.3 rule 3). */
export const ASSISTANT_FETCH_GROUP: CrawlDisplayGroup = 'assistant_fetch';

/** Sort keys of the Products table (§5.2 item 4). `change` is views minus previous views. */
export const PRODUCT_TABLE_SORTS = [
  'views',
  'pair_views',
  'outbound_clicks',
  'change',
  'name',
] as const;
export type ProductTableSort = (typeof PRODUCT_TABLE_SORTS)[number];

/** Sort keys of the Integrations table (§5.2 item 5). */
export const PAIR_TABLE_SORTS = [
  'views',
  'crawls',
  'assistant_fetches',
  'outbound_clicks',
  'change',
  'name',
] as const;
export type PairTableSort = (typeof PAIR_TABLE_SORTS)[number];

/** Both tables open on views, highest first. */
export const DEFAULT_TABLE_SORT = 'views' satisfies ProductTableSort & PairTableSort;

/**
 * The direction a sort takes when the request names none: counts high to low, names
 * A to Z (`API_CONTRACTS.md` §3.2's default-direction rule).
 */
export function defaultTableDir(sort: ProductTableSort | PairTableSort): 'asc' | 'desc' {
  return sort === 'name' ? 'asc' : 'desc';
}

/** True when a cell's count would show as "fewer than 5" to a vendor (§2.4). */
export function isBelowFloor(count: number): boolean {
  return count < SMALL_GROUP_FLOOR;
}
