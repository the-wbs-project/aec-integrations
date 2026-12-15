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
 * than this many rows shows as "Hidden for privacy" in the vendor view and as a blank
 * `hidden` cell in the vendor CSV. The operator view shows the exact count and marks
 * the cell.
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
 * Secondary suppression (§2.4, the OPEN note of 2026-12-15). A headline figure can
 * equal a floored table's sum (countries do, with no product picked), so a vendor
 * knows the sum of the hidden cells. Hiding more cells beside the floored ones keeps
 * that sum from pinning any one of them. The extra cells carry `complementary: true`
 * in operator mode (see `FlooredCellSchema`). The rule itself is
 * {@link planSuppression}.
 *
 * PENDING RULING 2026-12-15: recommended to Chris, not ruled. Setting this to
 * `false` turns the rule off in the reader and in the response check.
 */
export const SECONDARY_SUPPRESSION = true;

/**
 * The fewest cells a vendor table may hide, and the smallest sum they may hide
 * together. See {@link planSuppression}.
 *
 * PENDING RULING 2026-12-15: the AECI-940 review's conservative rule, not ruled.
 */
export const MIN_HIDDEN_CELLS = 2;
export const MIN_HIDDEN_SUM = 2 * SMALL_GROUP_FLOOR;

/** Which cells of one floored table a vendor does not see, by index. */
export interface SuppressionPlan {
  /** Cells below the floor. */
  belowFloor: number[];
  /** Cells at or above the floor, hidden only to protect the floored ones. */
  complementary: number[];
  /** True when no safe set of hidden cells leaves a visible cell: withhold the table. */
  withhold: boolean;
}

/**
 * The secondary-suppression rule, in one place (§2.4). PENDING RULING 2026-12-15.
 *
 * `counts` are one table's cells, largest first, every one positive.
 *
 * What a vendor knows, at worst: the sum of the hidden cells (a headline figure can
 * equal the table's sum), how many cells are hidden, that each hidden cell counts at
 * least 1 and at most the smallest visible cell, and that at least one counts fewer
 * than {@link SMALL_GROUP_FLOOR}. Hidden cells go last, ordered by key, and carry no
 * flag, so a vendor cannot tell a floored cell from a complementary one.
 *
 * The rule: the floored cells are hidden, then the smallest visible cells join them
 * one by one until at least {@link MIN_HIDDEN_CELLS} cells are hidden and their sum
 * is at least {@link MIN_HIDDEN_SUM}. If that hides every cell, the table is withheld.
 *
 * Why that is enough: a hidden cell is pinned only when the bounds above leave it one
 * value. Its range is `[max(1, S - (k-1)m), min(m, S - (k-1))]` for `k` hidden cells
 * with sum `S` under a smallest visible cell `m`. With `k >= 2` and `S >= 10` the top
 * is above 1, and the bottom reaches the top only when every hidden cell equals `m`,
 * which a floored cell (below 5, while `m` is at least 5) rules out.
 */
export function planSuppression(counts: readonly number[]): SuppressionPlan {
  const belowFloor = counts.flatMap((n, i) => (isBelowFloor(n) ? [i] : []));
  const plan: SuppressionPlan = { belowFloor, complementary: [], withhold: false };
  if (belowFloor.length === 0 || !SECONDARY_SUPPRESSION) return plan;
  let hiddenSum = belowFloor.reduce((a, i) => a + counts[i]!, 0);
  let hiddenCount = belowFloor.length;
  // The cells at or above the floor, smallest first.
  const visible = counts
    .map((n, i) => [n, i] as const)
    .filter(([n]) => !isBelowFloor(n))
    .reverse();
  while (hiddenCount < MIN_HIDDEN_CELLS || hiddenSum < MIN_HIDDEN_SUM) {
    const next = visible[plan.complementary.length];
    if (!next) break;
    plan.complementary.push(next[1]);
    hiddenSum += next[0];
    hiddenCount += 1;
  }
  // Nothing left to show, or not enough to hide behind: the table is withheld.
  plan.withhold =
    hiddenCount === counts.length || hiddenCount < MIN_HIDDEN_CELLS || hiddenSum < MIN_HIDDEN_SUM;
  return plan;
}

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

// ─── Suggestions ("Worth a look", §5.2 item 6) ───────────────────────────────
//
// The three rules §5.2 item 6 lists, and nothing else: an unconfirmed claim on a viewed
// pair, a missing docs URL on a clicked mechanism, an empty rich field on a viewed
// product. The spec names the rules but no number for any of them, so every threshold
// below is a default. A suggestion fires when its figure is AT LEAST the threshold.

/**
 * `unconfirmed_flows`: a pair needs at least this many counted views in the window,
 * and at least one claim the vendor has not answered.
 *
 * PENDING RULING 2026-12-15: §5.2 item 6 says "a viewed pair" and gives no number. 5
 * matches the small-group floor, so a suggestion never rests on one or two visits.
 */
export const SUGGEST_MIN_PAIR_VIEWS = 5;

/**
 * `missing_docs_link`: a mechanism needs at least this many delivered outbound clicks
 * in the window, once clicks are collected.
 *
 * PENDING RULING 2026-12-15: §5.2 item 6 says "a clicked mechanism" and gives no number.
 */
export const SUGGEST_MIN_MECHANISM_CLICKS = 1;

/**
 * `missing_docs_link` while outbound clicks are `not_collected`: the pair's counted
 * views stand in for clicks, and need at least this many in the window.
 *
 * PENDING RULING 2026-12-15: the spec's trigger is a click, which no D1 source holds
 * yet (§2.1, ADR 0024). Without a stand-in the rule could never fire. Set this to
 * `Infinity` to keep the rule silent until clicks exist.
 */
export const SUGGEST_MIN_MECHANISM_VIEWS = 5;

/**
 * `empty_usefulness`: a product needs at least this many counted views of its own page
 * in the window, and an empty "How teams use it" field.
 *
 * PENDING RULING 2026-12-15: §5.2 item 6 says "a viewed product" and gives no number.
 */
export const SUGGEST_MIN_PRODUCT_VIEWS = 5;

/**
 * The order suggestions are picked in: one of each kind in this order, then a second of
 * each, until {@link MAX_SUGGESTIONS}. Within a kind, the largest figure first.
 *
 * PENDING RULING 2026-12-15: the spec caps the list at three and says nothing about
 * which three. One of each kind first keeps one busy pair from filling the list.
 */
export const SUGGESTION_KIND_ORDER = [
  'unconfirmed_flows',
  'missing_docs_link',
  'empty_usefulness',
] as const;
export type SuggestionKind = (typeof SUGGESTION_KIND_ORDER)[number];

/**
 * The vendor-portal pages a suggestion links to (`/vendor/:vendorSlug/...`). The API
 * builds every suggestion `href` here, and the web spec
 * `vendor-suggestion-hrefs.component.spec.ts` resolves each one against the portal's
 * route table, so a renamed route cannot leave a link that lands nowhere.
 *
 * "How teams use it" has no page of its own: its points are edited on the Audiences and
 * Phases tabs (AECI-994, `STAGE_2_5_SPEC.md` §12). The link opens Audiences.
 */
export const SUGGESTION_HREFS = {
  integrations: (vendorSlug: string, productSlug: string) =>
    `/vendor/${vendorSlug}/products/${productSlug}/integrations`,
  integration: (vendorSlug: string, productSlug: string, integrationId: string) =>
    `/vendor/${vendorSlug}/products/${productSlug}/integrations/${integrationId}`,
  usefulness: (vendorSlug: string, productSlug: string) =>
    `/vendor/${vendorSlug}/products/${productSlug}/audiences`,
} as const;

// ─── Composition (operator only) ─────────────────────────────────────────────

/**
 * The operator-only composition panel's exclusion reasons, in the order a row is tested
 * (`GET .../performance/composition`). Every human row of the vendor's pages in the
 * window takes exactly one: the first test it fails, or `counted` when it passes all
 * four. The tests are the §2.3 rule 1 predicates, in the reader's order.
 *
 * PENDING RULING 2026-12-15: the whole composition panel is a proposal Chris has not
 * ruled on. It is self-contained: the route, the schema, this list and
 * `lib/vendor-performance-composition.ts` come out together.
 */
export const COMPOSITION_REASONS = [
  'counted',
  'internal',
  'owner_visit',
  'identified_automation',
  'suspected_automation',
] as const;
export type CompositionReason = (typeof COMPOSITION_REASONS)[number];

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

/**
 * A pair's two product names in display order: A to Z, case-insensitive
 * (`compareText`). The Integrations table's `name` sort orders on this, and the page
 * shows the pair in the same order. Pass the shared `compareText`, so this file stays
 * free of imports.
 */
export function pairDisplayNames(
  a: string,
  b: string,
  compare: (x: string, y: string) => number,
): [string, string] {
  return compare(a, b) <= 0 ? [a, b] : [b, a];
}

/** True when a cell counts under the floor, so a vendor sees it hidden (§2.4). */
export function isBelowFloor(count: number): boolean {
  return count < SMALL_GROUP_FLOOR;
}
