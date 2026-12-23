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
 * Each is one constant or one array entry, so a ruling is a one-line change. A value
 * marked `Ruled 2026-12-16` was settled in Chris's rulings of that day
 * (`VENDOR_PERFORMANCE_SPEC.md` §1.1); "for now" means he may revisit the number.
 */

/**
 * The small-group floor (§2.4). A referrer-source or country cell counting fewer
 * than this many rows shows as "Hidden for privacy" in the vendor view and as a blank
 * `hidden` cell in the vendor CSV. The operator view shows the exact count and marks
 * the cell.
 */
export const SMALL_GROUP_FLOOR = 5;

/**
 * The one source cell that holds every arrival whose referring site was an AI assistant
 * (AECI-2544). `lib/referrer-classification.ts` in the API lists the hosts. The report
 * and the CSV carry this value; the page shows its own localized label.
 *
 * **PENDING RULING 2026-12-23:** one cell for all assistants, not one per assistant. The
 * counts are single digits, so a cell each would sit under {@link SMALL_GROUP_FLOOR} and
 * hide other sources beside it. The operator sees each assistant on `/admin/ai-traffic`.
 */
export const AI_ASSISTANT_SOURCE_KEY = 'AI assistants';

/**
 * The small-sample threshold (§5.3 "Small sample"). Below this many counted views in
 * the window, the breakdowns are withheld and the counts stay.
 *
 * Ruled 2026-12-16, for now (ruling M): 20 counted views.
 */
export const SMALL_SAMPLE_VIEWS = 20;

/**
 * Why a vendor sees a breakdown withheld. Each cause has its own message (ruled
 * 2026-12-16, copy fixes), and the "20 or more views" line belongs to the first only.
 *
 * - `too_few_views`: the window has fewer than {@link SMALL_SAMPLE_VIEWS} counted views.
 * - `protects_small_groups`: the window has enough views, but no safe set of hidden
 *   cells leaves a cell to show ({@link planSuppression}). More views in the period
 *   would not necessarily show it.
 */
export const WITHHELD_CAUSES = ['too_few_views', 'protects_small_groups'] as const;
export type WithheldCause = (typeof WITHHELD_CAUSES)[number];

/** The cause a withheld breakdown carries: the view count is tested first. */
export function withheldCauseOf(currentViews: number): WithheldCause {
  return currentViews < SMALL_SAMPLE_VIEWS ? 'too_few_views' : 'protects_small_groups';
}

/**
 * The search-console stale threshold (§4.4, §5.3): an engine whose newest per-URL pull
 * is older than this many days reads `search_console_stale`. Ruled 2026-12-16: 8 days,
 * so a weekly pull that lands a few hours late does not read stale.
 */
export const SEARCH_CONSOLE_STALE_DAYS = 8;

/**
 * Why a Products or Integrations row is not on the public site (ruled 2026-12-16, P and
 * Q: the "Show N not on the public site" toggle). Operator mode only: a vendor row carries
 * no reason (`VENDOR_PERFORMANCE_SPEC.md` §4.4, "As built, the unlisted rows").
 *
 * - `retired`: every catalog edge of the pair is retired (by its owner or by AECi).
 * - `vetoed`: an endpoint vendor vetoed the Sync Service pair (AECI-2042).
 * - `product_hidden`: AECi hid a product of the row, an endpoint or a connector
 *   (ADR 0052).
 */
export const UNLISTED_REASONS = ['retired', 'vetoed', 'product_hidden'] as const;
export type UnlistedReason = (typeof UNLISTED_REASONS)[number];

/** Whether a table lists the rows not on the public site. Off by default. */
export const UNLISTED_MODES = ['exclude', 'include'] as const;
export type UnlistedMode = (typeof UNLISTED_MODES)[number];

/**
 * Secondary suppression (§2.4). A headline figure can equal a floored table's sum
 * (countries do, with no product picked), so a vendor knows the sum of the hidden
 * cells. Hiding more cells beside the floored ones keeps that sum from saying more than
 * "fewer than 5" about any one of them. The extra cells carry `complementary: true` in
 * operator mode (see `FlooredCellSchema`). The rule itself is {@link planSuppression}.
 *
 * Ruled 2026-12-16 (rule N): the rule is on, with the thresholds below. Setting this
 * to `false` turns it off in the reader and in the response check.
 */
export const SECONDARY_SUPPRESSION = true;

/**
 * The fewest cells a vendor table may hide, and the smallest sum they may hide
 * together. See {@link planSuppression}.
 *
 * Ruled 2026-12-16 (rule N): at least 2 cells, summing to at least the floor itself.
 * The sum is derived from {@link SMALL_GROUP_FLOOR}, never a second literal. Change it
 * here only: the reader, the response check and the specs all read these constants.
 */
export const MIN_HIDDEN_CELLS = 2;
export const MIN_HIDDEN_SUM = SMALL_GROUP_FLOOR;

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
 * The secondary-suppression rule, in one place (§2.4). The thresholds are ruled
 * (rule N, 2026-12-16). Whether the rule runs at all is {@link SECONDARY_SUPPRESSION}.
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
 * What it guarantees, and no more: a hidden cell is pinned only when the bounds above
 * leave it one value. Its range is `[max(1, S - (k-1)m), min(m, S - (k-1))]` for `k`
 * hidden cells with sum `S` under a smallest visible cell `m` (at least 5). The bottom
 * reaches the top in two cases only. Every hidden cell equals `m`, which a floored cell
 * rules out. Or `S = k`, so every hidden cell is 1. That second case is real: five
 * cells of 1 beside one large cell hide five cells summing to 5, and a vendor who knows
 * the sum knows each is 1. It was real under the earlier sum of 10 too, at ten cells of
 * 1. When `S` is just above `k` the range narrows to a few small values, such as 1 or 2.
 * Either way the vendor learns no more than that the cell is below the floor, which is
 * the disclosure "fewer than 5" already makes. No hidden count of 5 or more is pinned.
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
 * Ruled 2026-12-16, for now (ruling S): 5 views. It matches the small-group floor, so a
 * suggestion never rests on one or two views.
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
 * Ruled 2026-12-16, for now (ruling S): 5 views. The spec's trigger is a click, which no
 * D1 source holds yet (§2.1, ADR 0024), so the pair's views stand in.
 */
export const SUGGEST_MIN_MECHANISM_VIEWS = 5;

/**
 * `empty_usefulness`: a product needs at least this many counted views of its own page
 * in the window, and an empty "How teams use it" field.
 *
 * Ruled 2026-12-16, for now (ruling S): 5 views.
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
 * Ruled 2026-12-16 (ruling H): the composition panel is kept. It is self-contained:
 * the route, the schema, this list and `lib/vendor-performance-composition.ts`.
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
 * Ruled 2026-12-16 (ruling J): search indexing (Google, Bing), AI search indexing as a
 * fourth group, AI training and on-demand assistant fetch. There is no preview or social
 * group: those crawlers count as Other.
 */
export const CRAWL_DISPLAY_GROUPS = [
  'search_indexing',
  'ai_search_indexing',
  'ai_training',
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

/** Sort keys of the Google pages table (§6, AECI-940). */
export const SEARCH_PAGE_SORTS = ['clicks', 'impressions', 'ctr', 'position', 'name'] as const;
export type SearchPageSort = (typeof SEARCH_PAGE_SORTS)[number];

/** The pages table opens on clicks, highest first, then impressions. */
export const DEFAULT_SEARCH_PAGE_SORT = 'clicks' satisfies SearchPageSort;

/**
 * Why a window day has no search figures. The chart draws a gap, never a zero.
 *
 * - `waiting`: newer than the newest stored day. Google reports a day 2 to 3 days late
 *   and AECi pulls once a week, so the newest days are normally here. Not a fault.
 * - `missing`: between the first and the newest stored day, with no completed pull.
 * - `before_collection`: older than the first stored day.
 */
export const SEARCH_DAY_GAP_REASONS = ['waiting', 'missing', 'before_collection'] as const;
export type SearchDayGapReason = (typeof SEARCH_DAY_GAP_REASONS)[number];

/** Phrases shown per 28-day window, the number stored per page. */
export const SEARCH_PHRASES_PER_WINDOW = 10;

/** 28-day windows the operator's phrases panel reads, newest first. Bounds the read. */
export const SEARCH_PHRASE_WINDOWS_MAX = 4;

/** Both view tables open on views, highest first. */
export const DEFAULT_TABLE_SORT = 'views' satisfies ProductTableSort & PairTableSort;

/**
 * The direction a sort takes when the request names none: counts high to low, names
 * A to Z (`API_CONTRACTS.md` §3.2's default-direction rule). A search position goes low to
 * high, because 1 is the top.
 */
export function defaultTableDir(
  sort: ProductTableSort | PairTableSort | SearchPageSort,
): 'asc' | 'desc' {
  return sort === 'name' || sort === 'position' ? 'asc' : 'desc';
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
