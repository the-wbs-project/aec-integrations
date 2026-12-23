/**
 * The vendor Performance reader (AECI-940, `docs/VENDOR_PERFORMANCE_SPEC.md` §2 and §4,
 * shapes in `packages/shared/src/api/vendor-performance.ts`).
 *
 * **One reader, one branch.** Every endpoint of the report calls this module with a
 * floor mode. `operator` is the admin Insights tab (`GET /api/admin/vendors/:id/
 * performance`). `vendor` is the handoff's `GET /api/vendor/performance` (AECI-2499),
 * not registered yet. The mode decides five things and nothing else: the §2.4 floor on
 * the source and country cells, their totals, whether `other_crawlers` exists, what an
 * unlisted row says and which of them exist, and whether the search phrases exist.
 *
 * ─── Why raw `page_views`, not `page_view_product_daily` ──────────────────────
 *
 * The rollup (AECI-2262) cannot serve this report. It has no product-versus-pair
 * column, so a product's page views and its pair views cannot be told apart. It
 * fans a pair out to both endpoints, so the §2.3 rule 5 vendor total ("a pair view
 * counts once even when the vendor owns both endpoints") cannot be summed from it.
 * And it stores the class at the build version, not the day's latest version.
 *
 * ─── The counted view (§2.3 rule 1) ─────────────────────────────────────────
 *
 *   HUMAN AND NOT_INTERNAL AND NOT_OWNER_VISIT AND <window class filter> AND <entity>
 *
 * The class filter is `automationClassFilterForWindow` over the previous window's first
 * day to the current window's last, so one predicate serves both windows: each row is
 * tested on its own day's latest classifier version. The reader adds no predicate of
 * its own to the population.
 *
 * The entity rows ({@link vendorEntityRows}) are the vendor's profile page plus every
 * page naming one of its products: the product page, or either side of an integration
 * pair page. The product ids are bound as ONE JSON array and read through `json_each`,
 * so the parameter count stays fixed however many products a vendor has. They are a
 * `UNION` of four index seeks (`page_views_vendor_idx`, `page_views_product_idx`,
 * `page_views_pair_a_idx`, `page_views_pair_b_idx`) that drives a `CROSS JOIN` to
 * `page_views` by rowid. Both `OR` forms the plan considered lose to
 * `page_views_bot_idx` once `HUMAN` sits beside them (see the function's docblock;
 * `vendor-performance.spec.ts` pins the plan).
 *
 * ─── The three walks ────────────────────────────────────────────────────────
 *
 * 1. **Views**, both windows: counted rows grouped by day and entity columns. The
 *    series, the totals and both tables fold from it in memory.
 * 2. **Crawls**, both windows: `is_bot = 1 AND NOT_INTERNAL` rows of the entity,
 *    grouped by window half, `bot_name` and entity columns. No class or owner filter:
 *    a crawl is a request, not a person.
 * 3. **Breakdowns**, current window: counted rows grouped by `referrer_source`
 *    (AI assistants named from the host, AECI-2544), `cf_country` and whether the row is
 *    an SPA hop.
 *
 * Small reads beside them: the vendor row, its owned products, the classification
 * ledger (one row per day and version), the degraded-day set from `metrics_daily`, the
 * oldest and newest `page_views` instants (two index ends), and for the Integrations
 * table the catalog edges of the owned products with each one's live test and, for an
 * edge that fails it, why (retired, vetoed, a hidden product) and whose doing that was.
 * The summary adds the
 * suggestions' catalog reads (`vendor-performance-suggestions.ts`), which run only when
 * a pair or a product passes a suggestion threshold.
 *
 * Siblings built on this module: the CSV export (`vendor-performance-export.ts`,
 * through {@link readPerformanceReport}, so the file and the page read the same
 * numbers) and the operator-only composition (`vendor-performance-composition.ts`,
 * ruled 2026-12-16).
 *
 * **Row-read arithmetic.** Let V be the vendor's `page_views` rows over the window and
 * the previous window together (views and crawls), and H the human part of them. Each
 * walk reads every entity row twice, once as a covering index entry in its arm and once
 * by rowid, and the probes run only on rows that pass the cheaper terms before them
 * (SQLite stops an `AND` at the first false term):
 *
 *   walk 1 (views, both windows)      2V + 2H   (H rows probe the operator pair index
 *                                                and the classification index)
 *   walk 2 (crawls, both windows)     2V + (V - H)  (bot rows probe the operator index)
 *   walk 3 (breakdowns, current only) about V + H   (half of walk 1)
 *   total                             about 6V + 2H, plus at most 800 ledger rows
 *
 * The search section adds its own small reads: about 2S rows, where S is the vendor's
 * `search_console_daily` rows over both windows (one per page Google showed per day).
 *
 * The 2026-12-15 plan puts the site at about 8M classified rows over 400 days and its
 * previous period, so about 10,000 page views a day. A vendor drawing 5% of them over
 * the default 30 days and its previous 30 has V = 30,000. With half of them human that
 * is about 210,000 rows for one summary. A table page skips walk 3 (products also skip
 * walk 2). This is far over the weekly report's 5,000-row budget, so the `"page_views"`
 * entry of `D1_BUDGET_ALLOWLIST` (`d1-insights.ts`) names this read. An operator tab
 * rarely reaches the report's five runs a week. The vendor endpoint at the handoff will,
 * and a per-entity rollup (AECI-2499) should land before it.
 *
 * ─── States, never zeros ────────────────────────────────────────────────────
 *
 * A day before `measurement.earliest_available_day` or a degraded day is `unavailable` in the
 * series (§2.3 rule 7). Outbound clicks come from `outbound_click_daily`, the daily
 * PostHog export (`lib/outbound-clicks.ts`, §3.8): a day its ledger lacks has a null
 * click figure, never zero, and a window with no stored day reads `not_collected`. The
 * click totals cover the stored days only, with an `outbound_clicks_partial` note, and
 * a previous click figure is compared only when every previous day is stored. Google's
 * figures come from `search_console_daily` (`vendor-performance-search.ts`), under the
 * same rule: a day with no completed pull is a gap. A crawl, breakdown or search read that throws
 * returns its section as `{ unavailable: 'failed' }` with a `partial_failure` note,
 * and the rest of the report still returns. The views walk is the report: if it
 * throws, the request fails.
 *
 * `page_views` is log-class: nothing here writes, so nothing writes an audit row.
 */

import {
  ApiErrorCode,
  PAGE_VIEWS_RETENTION_DAYS,
  canonicalPairIds,
  type FloorMode,
  type FlooredBreakdown,
  type FlooredCell,
  type OtherCrawler,
  type PerformanceCount,
  type PerformanceCrawls,
  type PerformancePairRow,
  type PerformancePairsPage,
  type PerformanceProductRef,
  type PerformanceProductRow,
  type PerformanceProductsPage,
  type PerformanceSearch,
  type PerformanceSearchPageRow,
  type PerformanceSearchPages,
  type PerformanceSeriesEntry,
  type PerformanceWindow,
  type PerformanceZeroMode,
  type UnlistedMark,
  type UnlistedMode,
  type UnlistedReason,
  UNLISTED_REASONS,
  withheldCauseOf,
  type VendorNote,
  type PerformanceNoteCode,
  type VendorPerformanceResponse,
  ASSISTANT_FETCH_GROUP,
  CRAWL_DISPLAY_GROUPS,
  DEFAULT_TABLE_SORT,
  DEFAULT_WINDOW_DAYS,
  SMALL_SAMPLE_VIEWS,
  TABLE_FIRST_ROWS,
  defaultTableDir,
  pairDisplayNames,
  planSuppression,
  type CrawlDisplayGroup,
  type PairTableSort,
  type ProductTableSort,
  type SearchPageSort,
  type SearchPhrases,
  DEFAULT_SEARCH_PAGE_SORT,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  connectorEvidencedPairs,
  integrations,
  pageViews,
  products,
  productVendors,
  syncServicePairVetoes,
  vendors,
} from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { note, readDegradedArrivalDays, shiftDay, type UtcWindow } from './admin-analytics';
import { automationClassFilterForWindow, daysInWindow } from './admin-classification';
import { crawlDisplayGroupOf } from './crawl-display-groups';
import { noHiddenEndpointOn, visibleProductWhere } from './listing-visibility';
import { liveEvidencedPairOn, liveIntegrationOn } from './live-integration';
import { foldOutboundClicks, readOutboundClicks, type OutboundClicksFold } from './outbound-clicks';
import {
  readSearchFacts,
  readSearchPhrases,
  type SearchFacts,
  type SearchUrlFigures,
} from './vendor-performance-search';
import { readSuggestions } from './vendor-performance-suggestions';
import { HUMAN, NOT_INTERNAL, NOT_OWNER_VISIT } from './page-view-predicates';
import { attributedReferrerSource } from './referrer-classification';

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * The first day pair-page views carry their endpoint products (AECI-929, migration
 * `0067`). Before it, a pair-page view names no product and counts for nobody, so a
 * window reaching back past it under-counts pair views and the report says so with
 * `pair_attribution_starts_at`.
 *
 * A PLACEHOLDER, like the date it copies. `ADMIN_PANEL_SPEC.md` §7.3 records
 * 2026-10-09 as a stand-in for the production deploy date of `0067`, and the
 * `scripts/ops/2026-10-pair-page-view-backfill/` backfill that would move the boundary
 * back has not run on production. Change this one constant when either lands.
 */
export const PAIR_ATTRIBUTION_STARTS_AT = '2026-10-09';

/**
 * The first UTC day on which an in-app (SPA) view of a product or vendor page carries
 * its `product_id` or `vendor_id` (AECI-940, Chris's ruling of 2026-12-16). Before it
 * ingest named the entity on arrivals only, so product and profile views on earlier
 * days count only visits that opened the page directly, and the report says so with
 * `in_app_navigation_counted_from`. Integration-page views are not affected: their
 * pair ids were always derived from the path.
 *
 * Production deployed the change at 2026-12-21T02:50:13Z (commit `70cc86f0`), and the
 * first SPA rows with an entity id are from that day. The day itself is partial: views
 * in its first 2 h 50 min followed the old rule. If the
 * `scripts/ops/2026-12-spa-entity-backfill/` backfill later runs on production, move
 * it back to the first day that backfill filled (its README says how). One value for
 * every tier: staging and demo deploy first, so on those tiers the note names a day a
 * little later than their own change.
 *
 * A constant, not a date read from the data. The read would be "the first SPA row
 * with an entity id", which no index serves: every report would walk the SPA rows of
 * `page_views`. It could also be moved by one forged beacon that named an entity
 * before the change, and the backfill would move it on purpose with no record.
 */
export const SPA_ENTITY_ATTRIBUTION_STARTS_AT = '2026-12-21';

/** The key a source or country cell takes when the row stored none. */
export const UNKNOWN_BREAKDOWN_KEY = 'unknown';

const DAY_MS = 86_400_000;

// ─── Inputs ───────────────────────────────────────────────────────────────────

export interface PerformanceWindowQuery {
  from?: string | undefined;
  to?: string | undefined;
  product?: string | undefined;
}

export interface PerformanceTableQuery extends PerformanceWindowQuery {
  dir?: 'asc' | 'desc' | undefined;
  offset: number;
  limit: number;
  q?: string | undefined;
  zero: PerformanceZeroMode;
  /** Whether the page lists the rows not on the public site (ruled 2026-12-16, P and Q). */
  unlisted: UnlistedMode;
}

export interface PerformanceReadInput<Q> {
  vendorId: string;
  mode: FloorMode;
  query: Q;
  now: Date;
}

// ─── Windows ──────────────────────────────────────────────────────────────────

/** The window and its previous period, both inclusive UTC days. */
export interface PerformanceWindowRange {
  from: string;
  to: string;
  days: number;
  prevFrom: string;
  prevTo: string;
  /** The oldest day `page_views` retention keeps today. */
  retentionFloor: string;
}

function dayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function spanDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}

/**
 * The window a query asks for. The schema already checked the shape and the 400-day
 * span. The two checks that need today's date are here (`VendorPerformanceQuerySchema`'s
 * docblock): `to` must be a complete UTC day, and `from` must be inside the `page_views`
 * retention. With neither `from` nor `to`, the last {@link DEFAULT_WINDOW_DAYS} complete
 * days.
 */
export function resolvePerformanceWindow(
  query: PerformanceWindowQuery,
  now: Date,
): PerformanceWindowRange {
  const today = dayOf(now);
  const lastComplete = shiftDay(today, -1);
  // The prune deletes rows before `today - retention`, so that day is the oldest kept
  // (`cutoffFor` in `retention-prune.ts`).
  const retentionFloor = shiftDay(today, -PAGE_VIEWS_RETENTION_DAYS);
  const to = query.to ?? lastComplete;
  const from = query.from ?? shiftDay(to, -(DEFAULT_WINDOW_DAYS - 1));
  if (to > lastComplete) {
    throw new ApiError(
      400,
      ApiErrorCode.VALIDATION_FAILED,
      `to must be a complete UTC day, ${lastComplete} or earlier`,
      { field: 'to' },
    );
  }
  if (from < retentionFloor) {
    throw new ApiError(
      400,
      ApiErrorCode.VALIDATION_FAILED,
      `from must be ${retentionFloor} or later (page_views retention)`,
      { field: 'from' },
    );
  }
  const days = spanDays(from, to);
  return {
    from,
    to,
    days,
    prevFrom: shiftDay(from, -days),
    prevTo: shiftDay(from, -1),
    retentionFloor,
  };
}

export function toWire(w: PerformanceWindowRange): PerformanceWindow {
  return {
    from: w.from,
    to: w.to,
    days: w.days,
    timezone: 'UTC',
    previous: { from: w.prevFrom, to: w.prevTo },
  };
}

// ─── Ownership and scope ──────────────────────────────────────────────────────

/**
 * The products a vendor owns, A to Z by name then id.
 *
 * Ruled 2026-12-16 (ruling R): every `product_vendors` row for the vendor, co-owned
 * products included, so a product shared by two vendors is visible to both. The
 * self-visit flag reads every row too (§3.3, Chris 2026-10-12).
 *
 * `listed` is the subset the public site shows (`visibleProductWhere`, ADR 0052). A
 * product AECi hid still counts in the totals through `all`. It gets no picker entry and
 * no suggestion, and its Products row is unlisted: shown only behind the "not on the
 * public site" toggle (ruled 2026-12-16, P and Q).
 */
export async function ownedProductsOf(
  db: Db,
  vendorId: string,
): Promise<{ all: PerformanceProductRef[]; listed: PerformanceProductRef[] }> {
  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      visible: sql<number>`case when ${visibleProductWhere} then 1 else 0 end`,
    })
    .from(productVendors)
    .innerJoin(products, eq(products.id, productVendors.productId))
    .where(eq(productVendors.vendorId, vendorId));
  const all = rows.sort(byName);
  const ref = (r: (typeof rows)[number]): PerformanceProductRef => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
  });
  return { all: all.map(ref), listed: all.filter((r) => Number(r.visible) === 1).map(ref) };
}

function byName(a: { id: string; name: string }, b: { id: string; name: string }): number {
  return compareText(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** What a request reads: the vendor, its owned products, and the picked product. */
export interface PerformanceScopeRead {
  vendorId: string;
  /** `vendors.slug`: the vendor portal's URL segment and the CSV file name. */
  vendorSlug: string;
  /** Names the company profile page in the search table. */
  vendorName: string;
  claimedAt: string | null;
  /** Every owned product, hidden ones included: what the totals count. */
  owned: PerformanceProductRef[];
  ownedIds: Set<string>;
  /** The owned products the public site shows: the picker and the Products table. */
  listed: PerformanceProductRef[];
  picked: PerformanceProductRef | null;
  /** The products this request counts: the picked one, or every owned one. */
  scopeIds: string[];
}

export async function readScope(
  db: Db,
  vendorId: string,
  productId: string | undefined,
): Promise<PerformanceScopeRead> {
  const vendor = await db
    .select({
      id: vendors.id,
      slug: vendors.slug,
      name: vendors.companyName,
      ownedAt: vendors.ownedAt,
      claimEndedAt: vendors.claimEndedAt,
    })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .get();
  if (!vendor) throw notFoundError('vendor', { id: vendorId });
  const { all: owned, listed } = await ownedProductsOf(db, vendorId);
  const ownedIds = new Set(owned.map((p) => p.id));
  let picked: PerformanceProductRef | null = null;
  if (productId !== undefined) {
    // The AECI-520 rule: an unowned product reads exactly like an unknown one. So does
    // a hidden one, which the picker does not offer.
    picked = listed.find((p) => p.id === productId) ?? null;
    if (!picked) throw notFoundError('product', { id: productId });
  }
  return {
    vendorId,
    vendorSlug: vendor.slug,
    vendorName: vendor.name,
    // Claimed means `owned_at` set and the claim not ended (`lib/claimed-vendors.ts`).
    claimedAt: vendor.ownedAt && !vendor.claimEndedAt ? vendor.ownedAt.slice(0, 10) : null,
    owned,
    ownedIds,
    listed,
    picked,
    scopeIds: picked ? [picked.id] : owned.map((p) => p.id),
  };
}

// ─── Predicates ───────────────────────────────────────────────────────────────

/**
 * The ids of the rows about a vendor in `[fromDay, toDay]`, as a derived table `"e"`:
 * its profile page (when `vendorId` is given) and every page naming one of
 * `productIds` in `product_id` or either pair column. A walk reads it with
 * {@link entityRowsJoin}.
 *
 * **Why a driving union, not four `OR`ed terms in the `WHERE`.** A plain `OR` gets a
 * `MULTI-INDEX OR` over the four entity indexes on its own. Beside `HUMAN`
 * (`is_bot IS NULL OR is_bot = 0`) the planner picks a `MULTI-INDEX OR` over
 * `page_views_bot_idx` instead, which walks every row of the site in the window. An
 * `id in (... union ...)` form did no better: the planner kept the bot index and used
 * the list only as a filter. So the union is the outer loop of a `CROSS JOIN`, which
 * SQLite never reorders: each arm seeks one entity index on its id and the
 * `created_at` range, and `page_views` is fetched by rowid. At most four compound
 * terms, inside D1's five. `vendor-performance.spec.ts` pins the plan.
 *
 * `UNION`, not `UNION ALL`: a pair page whose two endpoints are both owned matches two
 * arms, and must count once (§2.3 rule 5).
 *
 * The ids are bound as one JSON array, once per arm, so the parameter count is fixed
 * however many products a vendor owns (D1 caps bound parameters at 100). The arms
 * alias their table, so the outer row's correlated subqueries (`NOT_INTERNAL`, the
 * class filter) still bind to the unaliased `page_views`.
 */
export function vendorEntityRows(scope: {
  vendorId: string | null;
  productIds: readonly string[];
  fromDay: string;
  toDay: string;
}): SQL {
  const ids = JSON.stringify(scope.productIds);
  const fromIso = `${scope.fromDay}T00:00:00.000Z`;
  const toIso = `${shiftDay(scope.toDay, 1)}T00:00:00.000Z`;
  const arm = (match: SQL) =>
    sql`select pv_e.id as id from page_views as pv_e where ${match} and pv_e.created_at >= ${fromIso} and pv_e.created_at < ${toIso}`;
  const arms: SQL[] = [];
  if (scope.vendorId !== null) arms.push(arm(sql`pv_e.vendor_id = ${scope.vendorId}`));
  arms.push(
    arm(sql`pv_e.product_id in (select value from json_each(${ids}))`),
    arm(sql`pv_e.pair_product_a_id in (select value from json_each(${ids}))`),
    arm(sql`pv_e.pair_product_b_id in (select value from json_each(${ids}))`),
  );
  return sql`(${sql.join(arms, sql` union `)}) as "e"`;
}

/** The join condition of a walk: the outer `page_views` row is the entity row. */
export const entityRowsJoin = sql`"page_views"."id" = "e"."id"`;

export const VIEW_DAY = sql<string>`substr("page_views"."created_at", 1, 10)`;

// ─── Walk 1: views ────────────────────────────────────────────────────────────

interface ViewGroup {
  day: string;
  productId: string | null;
  pairA: string | null;
  pairB: string | null;
  views: number;
}

interface ClassFacts {
  predicate: SQL | undefined;
  versions: ReadonlyMap<string, string>;
  unclassifiedDays: readonly string[];
  versionSeam: { from_version: string; to_version: string; changed_on: string } | null;
  latestVersion: string | null;
}

/**
 * Counted views of the scope over both windows, grouped by day and entity columns.
 * Exported so the spec can pin its query plan.
 */
export function viewsWalkQuery(
  db: Db,
  scope: { vendorId: string | null; productIds: readonly string[] },
  classPredicate: SQL | undefined,
  fromDay: string,
  toDay: string,
) {
  return db
    .select({
      day: VIEW_DAY,
      productId: pageViews.productId,
      pairA: pageViews.pairProductAId,
      pairB: pageViews.pairProductBId,
      views: sql<number>`count(*)`,
    })
    .from(vendorEntityRows({ ...scope, fromDay, toDay }))
    .crossJoin(pageViews)
    .where(and(entityRowsJoin, HUMAN, NOT_INTERNAL, NOT_OWNER_VISIT, classPredicate))
    .groupBy(VIEW_DAY, pageViews.productId, pageViews.pairProductAId, pageViews.pairProductBId);
}

/** One entity's counted views in each window. */
interface WindowCounts {
  cur: number;
  prev: number;
}

interface ViewsFold {
  /** Per day: [profile, product, pair] views. */
  perDay: Map<string, [number, number, number]>;
  /** Per owned product in scope: its own page's views. */
  productViews: Map<string, WindowCounts>;
  /** Per owned product in scope: pair views naming it, once per endpoint. */
  productPairViews: Map<string, WindowCounts>;
  /** Per canonical pair key with both sides known. */
  pairViews: Map<string, WindowCounts & { a: string; b: string }>;
  /** Counted views of the scope in the current window, all kinds. */
  currentViews: number;
}

function bump(map: Map<string, WindowCounts>, key: string, cur: boolean, n: number): void {
  const c = map.get(key) ?? { cur: 0, prev: 0 };
  if (cur) c.cur += n;
  else c.prev += n;
  map.set(key, c);
}

function foldViews(
  rows: readonly ViewGroup[],
  scope: PerformanceScopeRead,
  w: PerformanceWindowRange,
): ViewsFold {
  const inScope = new Set(scope.scopeIds);
  const out: ViewsFold = {
    perDay: new Map(),
    productViews: new Map(),
    productPairViews: new Map(),
    pairViews: new Map(),
    currentViews: 0,
  };
  for (const r of rows) {
    const n = Number(r.views);
    const cur = r.day >= w.from;
    const day = out.perDay.get(r.day) ?? [0, 0, 0];
    if (r.productId !== null) {
      // A product page. The entity predicate only lets in-scope products through.
      day[1] += n;
      bump(out.productViews, r.productId, cur, n);
    } else if (r.pairA !== null || r.pairB !== null) {
      // A pair page: once in the vendor total, once per in-scope endpoint (§2.3 rule 5).
      day[2] += n;
      for (const id of new Set([r.pairA, r.pairB])) {
        if (id !== null && inScope.has(id)) bump(out.productPairViews, id, cur, n);
      }
      const [a, b] = canonicalPairIds(r.pairA, r.pairB);
      if (a !== null && b !== null) {
        // Both URL orientations are one pair: the key is the canonical order.
        const key = `${a}:${b}`;
        const c = out.pairViews.get(key) ?? { a, b, cur: 0, prev: 0 };
        if (cur) c.cur += n;
        else c.prev += n;
        out.pairViews.set(key, c);
      }
    } else {
      // The vendor's profile page.
      day[0] += n;
    }
    out.perDay.set(r.day, day);
    if (cur) out.currentViews += n;
  }
  return out;
}

// ─── Walk 2: crawls ───────────────────────────────────────────────────────────

interface CrawlGroupRow {
  cur: number;
  botName: string | null;
  productId: string | null;
  pairA: string | null;
  pairB: string | null;
  crawls: number;
}

/** Crawler rows of the scope over both windows. Exported for the plan spec. */
export function crawlsWalkQuery(
  db: Db,
  scope: { vendorId: string | null; productIds: readonly string[] },
  w: PerformanceWindowRange,
) {
  const cur = sql<number>`case when "page_views"."created_at" >= ${`${w.from}T00:00:00.000Z`} then 1 else 0 end`;
  return db
    .select({
      cur,
      botName: pageViews.botName,
      productId: pageViews.productId,
      pairA: pageViews.pairProductAId,
      pairB: pageViews.pairProductBId,
      crawls: sql<number>`count(*)`,
    })
    .from(vendorEntityRows({ ...scope, fromDay: w.prevFrom, toDay: w.to }))
    .crossJoin(pageViews)
    .where(and(entityRowsJoin, sql`"page_views"."is_bot" = 1`, NOT_INTERNAL))
    .groupBy(
      cur,
      pageViews.botName,
      pageViews.productId,
      pageViews.pairProductAId,
      pageViews.pairProductBId,
    );
}

interface CrawlsFold {
  total: WindowCounts;
  assistant: WindowCounts;
  /** Current window, per display group, per label. */
  groups: Map<CrawlDisplayGroup, Map<string, number>>;
  /** Current window, per stored label inside Other (null label kept). */
  other: Map<string | null, number>;
  /** Per canonical pair key: crawls and assistant fetches. */
  pairs: Map<string, { crawls: WindowCounts; assistant: WindowCounts; a: string; b: string }>;
}

function foldCrawls(rows: readonly CrawlGroupRow[]): CrawlsFold {
  const out: CrawlsFold = {
    total: { cur: 0, prev: 0 },
    assistant: { cur: 0, prev: 0 },
    groups: new Map(CRAWL_DISPLAY_GROUPS.map((g) => [g, new Map()])),
    other: new Map(),
    pairs: new Map(),
  };
  for (const r of rows) {
    const n = Number(r.crawls);
    const cur = Number(r.cur) === 1;
    const group = crawlDisplayGroupOf(r.botName);
    const isAssistant = group === ASSISTANT_FETCH_GROUP;
    const add = (c: WindowCounts) => (cur ? (c.cur += n) : (c.prev += n));
    add(out.total);
    if (isAssistant) add(out.assistant);
    if (cur) {
      if (group === 'other') {
        out.other.set(r.botName, (out.other.get(r.botName) ?? 0) + n);
      } else {
        const labels = out.groups.get(group)!;
        // A named group's label is never null: `crawlDisplayGroupOf(null)` is `other`.
        labels.set(r.botName!, (labels.get(r.botName!) ?? 0) + n);
      }
    }
    if (r.productId === null) {
      const [a, b] = canonicalPairIds(r.pairA, r.pairB);
      if (a !== null && b !== null) {
        const key = `${a}:${b}`;
        const p = out.pairs.get(key) ?? {
          a,
          b,
          crawls: { cur: 0, prev: 0 },
          assistant: { cur: 0, prev: 0 },
        };
        add(p.crawls);
        if (isAssistant) add(p.assistant);
        out.pairs.set(key, p);
      }
    }
  }
  return out;
}

function countDesc<K extends string | null>(a: [K, number], b: [K, number]): number {
  return b[1] - a[1] || compareText(a[0] ?? '', b[0] ?? '');
}

function crawlSection(fold: CrawlsFold): PerformanceCrawls {
  return {
    groups: CRAWL_DISPLAY_GROUPS.map((group) => {
      const labels = [...fold.groups.get(group)!.entries()].sort(countDesc);
      const count =
        group === 'other'
          ? [...fold.other.values()].reduce((a, b) => a + b, 0)
          : labels.reduce((a, [, n]) => a + n, 0);
      return {
        group,
        count,
        // Other never names its crawlers here (§1.1 amendment point 7).
        crawlers: group === 'other' ? [] : labels.map(([bot_name, n]) => ({ bot_name, count: n })),
      };
    }),
  };
}

function otherCrawlers(fold: CrawlsFold): OtherCrawler[] {
  return [...fold.other.entries()]
    .sort(countDesc)
    .map(([bot_name, count]) => ({ bot_name, count }));
}

// ─── Walk 3: sources and countries ────────────────────────────────────────────

/** Counted rows of the current window by claimed source, country and SPA flag. */
export function breakdownWalkQuery(
  db: Db,
  scope: { vendorId: string | null; productIds: readonly string[] },
  classPredicate: SQL | undefined,
  w: PerformanceWindowRange,
) {
  // NULL-safe: a row from before AECI-585 has no flag and counts as an arrival.
  const spa = sql<number>`case when "page_views"."navigation" = 'spa' then 1 else 0 end`;
  return db
    .select({
      // AECI-2544: AI assistant hosts fold into one source, read from the stored host.
      source: attributedReferrerSource,
      country: pageViews.cfCountry,
      spa,
      views: sql<number>`count(*)`,
    })
    .from(vendorEntityRows({ ...scope, fromDay: w.from, toDay: w.to }))
    .crossJoin(pageViews)
    .where(and(entityRowsJoin, HUMAN, NOT_INTERNAL, NOT_OWNER_VISIT, classPredicate))
    .groupBy(attributedReferrerSource, pageViews.cfCountry, spa);
}

/**
 * One floored table (§2.4). The hidden cells come from `planSuppression` in the shared
 * rules, the one place the rule lives (rule N, ruled 2026-12-16).
 *
 * - Vendor mode: the cells it sees, largest first, then the hidden cells as
 *   `{ key, count: null }` ordered by key with `compareText`. A hidden cell carries no
 *   flag, so a floored cell and a complementary one look the same. When the window is
 *   a small sample, or the rule finds no safe set of hidden cells, the table is
 *   withheld as `small_sample`, with `rows` the window's counted views and the cause
 *   (`withheldCauseOf`: too few views first, else protecting small groups). No total.
 * - Operator mode: every cell with its exact count, largest first, `below_floor` and
 *   `complementary` marking what a vendor does not see, a total, and
 *   `small_sample: true` when a vendor would see the table withheld.
 */
export function flooredBreakdown(
  counts: ReadonlyMap<string, number>,
  mode: FloorMode,
  currentViews: number,
): FlooredBreakdown {
  const entries = [...counts.entries()].filter(([, n]) => n > 0).sort(countDesc);
  const plan = planSuppression(entries.map(([, n]) => n));
  const below = new Set(plan.belowFloor);
  const complementary = new Set(plan.complementary);
  const withheld = currentViews < SMALL_SAMPLE_VIEWS || plan.withhold;
  if (mode === 'vendor') {
    if (withheld) {
      return {
        unavailable: 'small_sample',
        rows: currentViews,
        cause: withheldCauseOf(currentViews),
      };
    }
    const shown: FlooredCell[] = [];
    const hidden: FlooredCell[] = [];
    entries.forEach(([key, count], i) => {
      if (below.has(i) || complementary.has(i)) hidden.push({ key, count: null });
      else shown.push({ key, count, below_floor: false, complementary: false });
    });
    hidden.sort((a, b) => compareText(a.key, b.key) || idOrder(a.key, b.key));
    return { cells: [...shown, ...hidden] };
  }
  return {
    cells: entries.map(([key, count], i) => ({
      key,
      count,
      below_floor: below.has(i),
      complementary: complementary.has(i),
    })),
    total: entries.reduce((a, [, n]) => a + n, 0),
    ...(withheld ? { small_sample: true, withheld_cause: withheldCauseOf(currentViews) } : {}),
  };
}

/** True when a vendor would not see the table's numbers in full. */
function hasHiddenCells(b: FlooredBreakdown): boolean {
  if (!('cells' in b)) return false;
  return b.cells.some((c) => c.count === null || c.below_floor || c.complementary);
}

// ─── Tables ───────────────────────────────────────────────────────────────────

/** A live catalog edge of an owned product: the pair universe and its relation. */
interface CatalogPair {
  a: string;
  b: string;
  via: string | null;
}

/**
 * One cause that keeps a row off the public site, and whether it is the vendor's own
 * doing or its own record. `own` decides what vendor mode may list
 * ({@link vendorMaySeeUnlisted}). Operator mode lists every cause as a reason.
 */
export interface UnlistedCause {
  reason: UnlistedReason;
  own: boolean;
}

/** An edge that fails the public pair page's live test, with what failed. */
interface DelistedEdge {
  retired: boolean;
  /** Retired by its owner (`retired_by` owner or NULL), and the owner is this vendor. */
  ownRetire: boolean;
  vetoed: boolean;
  /** Every open veto on it was filed by this vendor, and there is at least one. */
  ownVeto: boolean;
  /** The live test found a hidden endpoint or connector. */
  touchesHidden: boolean;
  /** The edge's product ids, connector included: which of them is hidden is read later. */
  ids: string[];
}

/** The catalog edges of the owned products, split by the public site's live test. */
interface Catalog {
  /** Live edges, both tables: each one's pair is listed. */
  live: CatalogPair[];
  /**
   * Per pair key, its edges that are not live: retired, vetoed by an endpoint vendor
   * (AECI-2042), or touching a hidden product as an endpoint or connector. Such a pair
   * is listed only when a live edge of it also exists. Else it is unlisted. Its views
   * still count.
   */
  delisted: Map<string, DelistedEdge[]>;
}

/**
 * Every catalog edge of the scope, both tables, each tested with the predicate the
 * public pair page uses (`liveIntegrationOn`, `liveEvidencedPairOn`). The test is a
 * selected column rather than a `WHERE`, so one read per table returns both halves.
 * The columns beside it say what failed. They are read for every edge, but the veto
 * subqueries run only on a vetoed edge (`CASE` stops at the first false term), so the
 * cost stays one indexed read per table. The ids go through `json_each`, so the
 * parameter count is fixed: two id arrays and three vendor ids per table.
 */
async function readCatalogPairs(
  db: Db,
  scopeIds: readonly string[],
  vendorId: string,
): Promise<Catalog> {
  const out: Catalog = { live: [], delisted: new Map() };
  if (scopeIds.length === 0) return out;
  const ids = JSON.stringify(scopeIds);
  const inIds = (col: SQL) => sql`${col} in (select value from json_each(${ids}))`;
  const flag = (cond: SQL) => sql<number>`case when ${cond} then 1 else 0 end`;
  // Retired by the owner (NULL predates 0046 and is an owner retire), and the owner is
  // this vendor (`built_by_vendor_id`, the §8.10 owner).
  const ownRetire = (retiredAt: SQL, retiredBy: SQL, builtBy: SQL) =>
    flag(
      sql`${retiredAt} is not null and coalesce(${retiredBy}, 'owner') = 'owner' and ${builtBy} = ${vendorId}`,
    );
  // Every open veto is this vendor's, and one exists. A denormalised `vetoed_at` with no
  // open veto row reads as someone else's, the safe side.
  const ownVeto = (vetoedAt: SQL, anchor: SQL) => {
    const open = sql`from ${syncServicePairVetoes} where ${anchor} and ${syncServicePairVetoes.endedAt} is null`;
    return flag(
      sql`${vetoedAt} is not null and exists (select 1 ${open} and ${syncServicePairVetoes.vendorId} = ${vendorId}) and not exists (select 1 ${open} and (${syncServicePairVetoes.vendorId} is null or ${syncServicePairVetoes.vendorId} <> ${vendorId}))`,
    );
  };
  const [edges, evidenced] = await Promise.all([
    db
      .select({
        source: integrations.sourceProductId,
        target: integrations.targetProductId,
        poweredBy: integrations.poweredByProductId,
        live: flag(liveIntegrationOn(integrations)),
        retired: flag(sql`${integrations.retiredAt} is not null`),
        ownRetire: ownRetire(
          sql`${integrations.retiredAt}`,
          sql`${integrations.retiredBy}`,
          sql`${integrations.builtByVendorId}`,
        ),
        vetoed: flag(sql`${integrations.vetoedAt} is not null`),
        ownVeto: ownVeto(
          sql`${integrations.vetoedAt}`,
          sql`${syncServicePairVetoes.integrationId} = ${integrations.id}`,
        ),
        visible: flag(
          noHiddenEndpointOn([
            integrations.sourceProductId,
            integrations.targetProductId,
            integrations.poweredByProductId,
          ]),
        ),
      })
      .from(integrations)
      .where(
        or(
          inIds(sql`"integrations"."source_product_id"`),
          inIds(sql`"integrations"."target_product_id"`),
        ),
      ),
    db
      .select({
        a: connectorEvidencedPairs.productAId,
        b: connectorEvidencedPairs.productBId,
        via: connectorEvidencedPairs.connectorProductId,
        live: flag(liveEvidencedPairOn(connectorEvidencedPairs)),
        retired: flag(sql`${connectorEvidencedPairs.retiredAt} is not null`),
        ownRetire: ownRetire(
          sql`${connectorEvidencedPairs.retiredAt}`,
          sql`${connectorEvidencedPairs.retiredBy}`,
          sql`${connectorEvidencedPairs.builtByVendorId}`,
        ),
        vetoed: flag(sql`${connectorEvidencedPairs.vetoedAt} is not null`),
        ownVeto: ownVeto(
          sql`${connectorEvidencedPairs.vetoedAt}`,
          sql`${syncServicePairVetoes.evidencedPairId} = ${connectorEvidencedPairs.id}`,
        ),
        visible: flag(
          noHiddenEndpointOn([
            connectorEvidencedPairs.productAId,
            connectorEvidencedPairs.productBId,
            connectorEvidencedPairs.connectorProductId,
          ]),
        ),
      })
      .from(connectorEvidencedPairs)
      .where(
        or(
          inIds(sql`"connector_evidenced_pairs"."product_a_id"`),
          inIds(sql`"connector_evidenced_pairs"."product_b_id"`),
        ),
      ),
  ]);
  type Flags = Pick<
    (typeof edges)[number],
    'live' | 'retired' | 'ownRetire' | 'vetoed' | 'ownVeto' | 'visible'
  >;
  const add = (a: string, b: string, via: string | null, connector: string | null, f: Flags) => {
    if (Number(f.live) === 1) {
      out.live.push({ a, b, via });
      return;
    }
    const key = `${a}:${b}`;
    const list = out.delisted.get(key) ?? [];
    list.push({
      retired: Number(f.retired) === 1,
      ownRetire: Number(f.ownRetire) === 1,
      vetoed: Number(f.vetoed) === 1,
      ownVeto: Number(f.ownVeto) === 1,
      touchesHidden: Number(f.visible) === 0,
      ids: [a, b, ...(connector ? [connector] : [])],
    });
    out.delisted.set(key, list);
  };
  for (const e of edges) {
    const [a, b] = canonicalPairIds(e.source, e.target);
    if (a === null || b === null || a === b) continue;
    // A connector endpoint row (Convention A) is powered by one of its own endpoints.
    const via = e.poweredBy && e.poweredBy !== a && e.poweredBy !== b ? e.poweredBy : null;
    add(a, b, via, e.poweredBy, e);
  }
  for (const e of evidenced) {
    const [a, b] = canonicalPairIds(e.a, e.b);
    if (a === null || b === null || a === b) continue;
    add(a, b, e.via, e.via, e);
  }
  return out;
}

/** The products a row may name: the visible ones, and separately the hidden ones. */
interface ProductRefs {
  /** Products the public site shows (`visibleProductWhere`). */
  visible: ReadonlyMap<string, PerformanceProductRef>;
  /** Products AECi hid (ADR 0052). Named only on an unlisted row a reader may see. */
  hidden: ReadonlyMap<string, PerformanceProductRef>;
}

/**
 * Names for the products a row may show, split by the public site's test. A product
 * that is neither was deleted since the row was written, and gets no row.
 */
async function productRefs(db: Db, ids: readonly string[]): Promise<ProductRefs> {
  if (ids.length === 0) return { visible: new Map(), hidden: new Map() };
  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      visible: sql<number>`case when ${visibleProductWhere} then 1 else 0 end`,
    })
    .from(products)
    .where(inArray(products.id, sql`(select value from json_each(${JSON.stringify(ids)}))`));
  const visible = new Map<string, PerformanceProductRef>();
  const hidden = new Map<string, PerformanceProductRef>();
  for (const r of rows) {
    const ref = { id: r.id, name: r.name, slug: r.slug };
    (Number(r.visible) === 1 ? visible : hidden).set(r.id, ref);
  }
  return { visible, hidden };
}

// ─── Rows not on the public site ──────────────────────────────────────────────

/**
 * The causes that keep a pair off the public site: each non-live edge's failures, and
 * each hidden side. Empty when the pair is listed. `null` when a side no longer exists.
 *
 * Whose doing each cause is:
 * - `retired`: own when the vendor's owner retire did it (`ownRetire`).
 * - `vetoed`: own when every open veto is the vendor's (`ownVeto`).
 * - `product_hidden`: own when the hidden product is one the vendor owns. A hidden
 *   connector or other side the vendor does not own is never its own. When the live
 *   test saw a hidden product that the name read no longer finds hidden (a restore in
 *   between), the cause counts as another party's, the safe side.
 */
function pairUnlistedCauses(
  a: string,
  b: string,
  edges: readonly DelistedEdge[],
  refs: ProductRefs,
  ownedIds: ReadonlySet<string>,
): UnlistedCause[] | null {
  if (
    !(refs.visible.has(a) || refs.hidden.has(a)) ||
    !(refs.visible.has(b) || refs.hidden.has(b))
  ) {
    return null;
  }
  const causes: UnlistedCause[] = [];
  const hiddenCause = (ids: readonly string[]) => {
    const hiddenIds = ids.filter((id) => refs.hidden.has(id));
    causes.push({
      reason: 'product_hidden',
      own: hiddenIds.length > 0 && hiddenIds.every((id) => ownedIds.has(id)),
    });
  };
  for (const e of edges) {
    if (e.retired) causes.push({ reason: 'retired', own: e.ownRetire });
    if (e.vetoed) causes.push({ reason: 'vetoed', own: e.ownVeto });
    if (e.touchesHidden) hiddenCause(e.ids);
  }
  const hiddenSides = [a, b].filter((id) => refs.hidden.has(id));
  if (hiddenSides.length > 0) hiddenCause(hiddenSides);
  return causes;
}

/**
 * Ruled 2026-12-16 (P and Q): the vendor-mode boundary of the "not on the public site"
 * toggle. The one place it lives.
 *
 * A vendor may see an unlisted row only when every cause keeping it off the public site
 * is its own doing or its own record: its own product AECi hid, an integration it
 * retired itself, a pair it vetoed itself. It never sees the name of another vendor's
 * product AECi hid, a pair hidden because of the other side, or a reason anyone gave.
 * A row that fails this is left out of the vendor page and of the vendor count N. The
 * operator sees every unlisted row with its reasons.
 */
export function vendorMaySeeUnlisted(causes: readonly UnlistedCause[]): boolean {
  return causes.every((c) => c.own);
}

/** The mark a row carries in each mode, or null when the mode may not list the row. */
function unlistedMark(mode: FloorMode, causes: readonly UnlistedCause[]): UnlistedMark | null {
  if (mode === 'vendor') return vendorMaySeeUnlisted(causes) ? {} : null;
  const found = new Set(causes.map((c) => c.reason));
  return { reasons: UNLISTED_REASONS.filter((r) => found.has(r)) };
}

const isUnlisted = (r: { unlisted?: UnlistedMark | undefined }): boolean =>
  r.unlisted !== undefined;

/**
 * One page of a sorted table. `rows` holds the listed rows and the unlisted rows with
 * activity a mode may see, in sort order. Unlisted rows join the active set only with
 * `unlisted: 'include'`, so the toggle keeps the sort, the search and the paging of the
 * listed rows. `unlisted` counts them either way: the toggle's N.
 */
function pageOf<T extends { unlisted?: UnlistedMark | undefined }>(
  mode: FloorMode,
  rows: readonly T[],
  isZero: (r: T) => boolean,
  opts: { offset: number; limit: number; zero: PerformanceZeroMode; unlisted: UnlistedMode },
): {
  floor_mode: FloorMode;
  rows: T[];
  total: number;
  zero_activity: number;
  unlisted: number;
  offset: number;
  limit: number;
} {
  const include = opts.unlisted === 'include';
  const active = rows.filter((r) => !isZero(r) && (include || !isUnlisted(r)));
  const zero = rows.filter((r) => isZero(r) && !isUnlisted(r));
  const set = opts.zero === 'only' ? zero : active;
  return {
    floor_mode: mode,
    rows: set.slice(opts.offset, opts.offset + opts.limit),
    total: active.length,
    zero_activity: zero.length,
    unlisted: rows.filter((r) => isUnlisted(r) && !isZero(r)).length,
    offset: opts.offset,
    limit: opts.limit,
  };
}

function matches(q: string | undefined, ...names: string[]): boolean {
  if (q === undefined) return true;
  const needle = q.toLocaleLowerCase('en');
  return names.some((n) => n.toLocaleLowerCase('en').includes(needle));
}

/**
 * Every Products row: the listed products, then with no product picked the owned
 * products AECi hid, marked unlisted. A hidden owned product is the vendor's own record,
 * so both modes may list it. Only one with activity is kept: an unlisted row is never
 * listed with no activity.
 */
function buildProductRows(
  scope: PerformanceScopeRead,
  views: ViewsFold,
  previousMeasured: boolean,
  clicks: ClickFacts,
  mode: FloorMode,
): PerformanceProductRow[] {
  const row = (product: PerformanceProductRef): PerformanceProductRow => {
    const v = views.productViews.get(product.id) ?? { cur: 0, prev: 0 };
    const p = views.productPairViews.get(product.id) ?? { cur: 0, prev: 0 };
    const c = clicks.fold.productDelivered.get(product.id) ?? { cur: 0, prev: 0 };
    return {
      product,
      views: v.cur,
      pair_views: p.cur,
      outbound_clicks: clicks.available ? c.cur : null,
      previous: previousMeasured
        ? {
            views: v.prev,
            pair_views: p.prev,
            outbound_clicks: clicks.previousCovered ? c.prev : null,
          }
        : null,
    };
  };
  if (scope.picked) return [row(scope.picked)];
  const listedIds = new Set(scope.listed.map((p) => p.id));
  const out = scope.listed.map(row);
  for (const product of scope.owned) {
    if (listedIds.has(product.id)) continue;
    const mark = unlistedMark(mode, [{ reason: 'product_hidden', own: true }]);
    const r = row(product);
    if (mark && !productIsZero(r)) out.push({ ...r, unlisted: mark });
  }
  return out;
}

function sortProducts(
  rows: PerformanceProductRow[],
  sort: ProductTableSort,
  dir: 'asc' | 'desc',
): PerformanceProductRow[] {
  const key = (r: PerformanceProductRow): number => {
    switch (sort) {
      case 'views':
        return r.views;
      case 'pair_views':
        return r.pair_views;
      // Not collected: every row ties, so the name order decides.
      case 'outbound_clicks':
        return r.outbound_clicks ?? 0;
      // Never reached: `change` goes through `byChange`, nulls last.
      case 'change':
        return r.previous === null ? 0 : r.views - r.previous.views;
      case 'name':
        return 0;
    }
  };
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort === 'name')
      return (
        sign * compareText(a.product.name, b.product.name) || idOrder(a.product.id, b.product.id)
      );
    if (sort === 'change') {
      return (
        byChange(a.views, a.previous?.views, b.views, b.previous?.views, sign) ||
        byName(a.product, b.product)
      );
    }
    return sign * (key(a) - key(b)) || byName(a.product, b.product);
  });
}

/**
 * The `change` order: views minus previous views, in `sign`'s direction. A row with no
 * previous figure has no change. It goes last in both directions, never in as zero.
 */
function byChange(
  aViews: number,
  aPrev: number | undefined,
  bViews: number,
  bPrev: number | undefined,
  sign: 1 | -1,
): number {
  if (aPrev === undefined || bPrev === undefined) {
    return (aPrev === undefined ? 1 : 0) - (bPrev === undefined ? 1 : 0);
  }
  return sign * (aViews - aPrev - (bViews - bPrev));
}

function idOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface PairInputs {
  views: ViewsFold;
  crawls: CrawlsFold | null;
  catalog: Catalog;
  refs: ProductRefs;
  previousMeasured: boolean;
  clicks: ClickFacts;
  mode: FloorMode;
}

/**
 * Every Integrations row: each pair with a live edge, each pair with views or crawls,
 * and the unlisted pairs with views a mode may see, marked. A pair is unlisted when it
 * has no live edge and a non-live edge or a hidden side keeps it off the public site
 * ({@link pairUnlistedCauses}). A pair with no edge at all and both sides shown is
 * listed, as before.
 */
function buildPairRows(scope: PerformanceScopeRead, inp: PairInputs): PerformancePairRow[] {
  const keys = new Map<string, { a: string; b: string; via: string | null; edge: boolean }>();
  for (const e of inp.catalog.live) {
    const key = `${e.a}:${e.b}`;
    const seen = keys.get(key);
    // Two edges for one pair: keep the direct one (no connector) when there is one.
    if (!seen || (seen.via !== null && e.via === null)) keys.set(key, { ...e, edge: true });
  }
  for (const [key, v] of inp.views.pairViews) {
    if (!keys.has(key)) keys.set(key, { a: v.a, b: v.b, via: null, edge: false });
  }
  if (inp.crawls) {
    for (const [key, v] of inp.crawls.pairs) {
      if (!keys.has(key)) keys.set(key, { a: v.a, b: v.b, via: null, edge: false });
    }
  }
  // Clicks add to a row the rules above create. They never create one: a click is
  // browser-reported and its ids are client-set (§3.8).
  const inScope = new Set(scope.scopeIds);
  const rows: PerformancePairRow[] = [];
  for (const [key, k] of keys) {
    // A picked product narrows the table to its own pairs.
    if (!inScope.has(k.a) && !inScope.has(k.b)) continue;
    const v = inp.views.pairViews.get(key) ?? { cur: 0, prev: 0 };
    const k2 = inp.clicks.fold.pairBuckets.get(key);
    let mark: UnlistedMark | undefined;
    if (!k.edge) {
      // No live edge. Off the public site when an edge failed the live test or a side
      // is hidden. Its views count in the totals either way.
      const causes = pairUnlistedCauses(
        k.a,
        k.b,
        inp.catalog.delisted.get(key) ?? [],
        inp.refs,
        scope.ownedIds,
      );
      // A product deleted since the row was written.
      if (causes === null) continue;
      if (causes.length > 0) {
        const m = unlistedMark(inp.mode, causes);
        // Not for this mode, or no views by people: never listed (ruling Z). Clicks do
        // not list an unlisted pair: they never create a row.
        if (m === null || v.cur === 0) continue;
        mark = m;
      }
    }
    const ra = inp.refs.visible.get(k.a) ?? (mark ? inp.refs.hidden.get(k.a) : undefined);
    const rb = inp.refs.visible.get(k.b) ?? (mark ? inp.refs.hidden.get(k.b) : undefined);
    if (!ra || !rb) continue;
    const c = inp.crawls?.pairs.get(key);
    const crawls = inp.crawls ? (c?.crawls ?? { cur: 0, prev: 0 }) : null;
    const assistant = inp.crawls ? (c?.assistant ?? { cur: 0, prev: 0 }) : null;
    const zeroClicks = { to_you: 0, shared: 0, elsewhere: 0 };
    rows.push({
      pair_key: key,
      products: [ra, rb],
      owns_both: scope.ownedIds.has(k.a) && scope.ownedIds.has(k.b),
      relation: {
        tier: k.edge ? 'delivered' : null,
        via: k.via ? (inp.refs.visible.get(k.via) ?? null) : null,
      },
      views: v.cur,
      crawls: crawls?.cur ?? null,
      assistant_fetches: assistant?.cur ?? null,
      outbound_clicks: inp.clicks.available ? { ...(k2?.cur ?? zeroClicks) } : null,
      previous: inp.previousMeasured
        ? {
            views: v.prev,
            crawls: crawls?.prev ?? null,
            assistant_fetches: assistant?.prev ?? null,
            outbound_clicks: inp.clicks.previousCovered ? { ...(k2?.prev ?? zeroClicks) } : null,
          }
        : null,
      ...(mark ? { unlisted: mark } : {}),
    });
  }
  return rows;
}

/**
 * The order of the displayed pair names: each row's two names A to Z
 * (`pairDisplayNames`), compared first name then second, with `compareText`. The
 * stored `products` order is by id, which no reader sees.
 */
function byPairName(a: PerformancePairRow, b: PerformancePairRow): number {
  const [a1, a2] = pairDisplayNames(a.products[0].name, a.products[1].name, compareText);
  const [b1, b2] = pairDisplayNames(b.products[0].name, b.products[1].name, compareText);
  return compareText(a1, b1) || compareText(a2, b2);
}

function pairNameOrder(a: PerformancePairRow, b: PerformancePairRow): number {
  return byPairName(a, b) || idOrder(a.pair_key, b.pair_key);
}

function sortPairs(
  rows: PerformancePairRow[],
  sort: PairTableSort,
  dir: 'asc' | 'desc',
): PerformancePairRow[] {
  const key = (r: PerformancePairRow): number => {
    switch (sort) {
      case 'views':
        return r.views;
      case 'crawls':
        return r.crawls ?? 0;
      case 'assistant_fetches':
        return r.assistant_fetches ?? 0;
      // Every bucket, as the column shows it. Not collected: the name order decides.
      case 'outbound_clicks':
        return pairClickTotal(r);
      // Never reached: `change` goes through `byChange`, nulls last.
      case 'change':
        return r.previous === null ? 0 : r.views - r.previous.views;
      case 'name':
        return 0;
    }
  };
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort === 'name') return sign * byPairName(a, b) || idOrder(a.pair_key, b.pair_key);
    if (sort === 'change') {
      return (
        byChange(a.views, a.previous?.views, b.views, b.previous?.views, sign) ||
        pairNameOrder(a, b)
      );
    }
    return sign * (key(a) - key(b)) || pairNameOrder(a, b);
  });
}

/** All three click buckets of a pair row; 0 while not collected. */
function pairClickTotal(r: PerformancePairRow): number {
  const c = r.outbound_clicks;
  return c ? c.to_you + c.shared + c.elsewhere : 0;
}

/**
 * No activity: no views by people in the window (ruled 2026-12-16, ruling Z). Crawls do
 * not make a row active. Clicks count too once collected, because a click is a person's.
 */
function productIsZero(r: PerformanceProductRow): boolean {
  return r.views === 0 && r.pair_views === 0 && (r.outbound_clicks ?? 0) === 0;
}
const pairIsZero = (r: PerformancePairRow) => r.views === 0 && pairClickTotal(r) === 0;

// ─── The search section ───────────────────────────────────────────────────────

/** The product ids the search rows name, for {@link productRefs}. */
function searchProductIds(facts: SearchFacts | null): string[] {
  if (!facts?.connected) return [];
  return facts.pages.flatMap((p) =>
    [p.productId, p.pairA, p.pairB].filter((id): id is string => id !== null),
  );
}

/**
 * Every row of the Google pages table: one per URL with figures in the window. A page
 * the public site does not show is marked, or left out in vendor mode, by the rules the
 * other tables follow ({@link unlistedMark}). A left-out page still counts in the totals.
 * A page whose product no longer exists has no name to show and gets no row.
 *
 * Vendor mode shows exact clicks and impressions, with no small-number floor. Google
 * already withholds rare phrases, and a page's total names no person or place. The §2.4
 * floor covers the source and country cells, which do.
 */
function buildSearchPageRows(
  scope: PerformanceScopeRead,
  inp: {
    pages: readonly SearchUrlFigures[];
    catalog: Catalog;
    refs: ProductRefs;
    mode: FloorMode;
  },
): PerformanceSearchPageRow[] {
  const { refs, mode } = inp;
  const livePairs = new Set(inp.catalog.live.map((e) => `${e.a}:${e.b}`));
  const rows: PerformanceSearchPageRow[] = [];
  for (const p of inp.pages) {
    const { url, impressions, clicks, ctr, position } = p;
    const base = { url, impressions, clicks, ctr, position };
    if (p.productId !== null) {
      const listed = refs.visible.get(p.productId);
      const product = listed ?? refs.hidden.get(p.productId);
      if (!product) continue;
      const mark = listed ? null : unlistedMark(mode, [{ reason: 'product_hidden', own: true }]);
      rows.push({
        ...base,
        entity: { type: 'product', product },
        ...(mark ? { unlisted: mark } : {}),
      });
      continue;
    }
    const [a, b] = canonicalPairIds(p.pairA, p.pairB);
    if (a !== null && b !== null) {
      const key = `${a}:${b}`;
      let mark: UnlistedMark | null = null;
      if (!livePairs.has(key)) {
        const causes = pairUnlistedCauses(
          a,
          b,
          inp.catalog.delisted.get(key) ?? [],
          refs,
          scope.ownedIds,
        );
        if (causes === null) continue;
        if (causes.length > 0) {
          mark = unlistedMark(mode, causes);
          if (mark === null) continue;
        }
      }
      const ra = refs.visible.get(a) ?? (mark ? refs.hidden.get(a) : undefined);
      const rb = refs.visible.get(b) ?? (mark ? refs.hidden.get(b) : undefined);
      if (!ra || !rb) continue;
      rows.push({
        ...base,
        entity: { type: 'pair', products: [ra, rb] },
        ...(mark ? { unlisted: mark } : {}),
      });
    } else if (p.vendorId !== null) {
      rows.push({
        ...base,
        entity: {
          type: 'vendor',
          vendor: { id: scope.vendorId, name: scope.vendorName, slug: scope.vendorSlug },
        },
      });
    }
  }
  return rows;
}

/** The names a search row shows, in display order. */
function searchRowNames(r: PerformanceSearchPageRow): string[] {
  switch (r.entity.type) {
    case 'product':
      return [r.entity.product.name];
    case 'vendor':
      return [r.entity.vendor.name];
    case 'pair':
      return pairDisplayNames(r.entity.products[0].name, r.entity.products[1].name, compareText);
  }
}

function sortSearchPages(
  rows: readonly PerformanceSearchPageRow[],
  sort: SearchPageSort,
  dir: 'asc' | 'desc',
): PerformanceSearchPageRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const byRowName = (a: PerformanceSearchPageRow, b: PerformanceSearchPageRow) => {
    const [a1 = '', a2 = ''] = searchRowNames(a);
    const [b1 = '', b2 = ''] = searchRowNames(b);
    return compareText(a1, b1) || compareText(a2, b2);
  };
  return [...rows].sort((a, b) => {
    if (sort === 'name') return sign * byRowName(a, b) || idOrder(a.url, b.url);
    const x = a[sort];
    const y = b[sort];
    // No position or rate: last in both directions, never in as zero.
    const first =
      x === null || y === null ? Number(x === null) - Number(y === null) : sign * (x - y);
    return (
      first ||
      b.clicks - a.clicks ||
      b.impressions - a.impressions ||
      byRowName(a, b) ||
      idOrder(a.url, b.url)
    );
  });
}

/** Google reports only pages it showed, so no row is ever without activity. */
const searchPageIsZero = () => false;

/** The wire block. Bing has no per-page source yet (AECI-938), so it stays not connected. */
function searchBlock(
  facts: SearchFacts | null,
  phrases: SearchPhrases | null,
  pages: PerformanceSearchPages,
): PerformanceSearch {
  const bing = { unavailable: 'not_connected' as const };
  if (facts === null) return { google: { unavailable: 'failed' }, bing };
  if (!facts.connected) return { google: { unavailable: 'not_connected' }, bing };
  return {
    google: {
      totals: facts.totals,
      previous: facts.previous,
      series: facts.series,
      coverage: facts.coverage,
      last_pulled_at: facts.lastPulledAt,
      stale: facts.stale,
      pages,
      ...(phrases ? { phrases } : {}),
    },
    bing,
  };
}

// ─── Outbound clicks ──────────────────────────────────────────────────────────

/**
 * What the report knows about outbound clicks for one request (§3.8). `available` is
 * true when the export stored at least one day of the current window. A previous click
 * figure is compared only when every previous day is stored (`previousCovered`), the
 * clicks form of the `earliest_available_day` rule: a total over part of a period
 * would read as a fall.
 */
export interface ClickFacts {
  available: boolean;
  /** The oldest stored day overall, or null. */
  since: string | null;
  /** Stored days in the window and its previous period. */
  pulled: ReadonlySet<string>;
  /** Stored days in the current window. */
  currentDays: number;
  /** Stored days in the current window the runner cut at the row cap. */
  truncatedDays: number;
  previousCovered: boolean;
  fold: OutboundClicksFold;
}

const NO_CLICKS: ClickFacts = {
  available: false,
  since: null,
  pulled: new Set(),
  currentDays: 0,
  truncatedDays: 0,
  previousCovered: false,
  fold: { deliveredPerDay: new Map(), productDelivered: new Map(), pairBuckets: new Map() },
};

async function readClickFacts(
  db: Db,
  scope: PerformanceScopeRead,
  w: PerformanceWindowRange,
): Promise<ClickFacts> {
  const { rows, coverage } = await readOutboundClicks(
    db,
    { vendorId: scope.picked ? null : scope.vendorId, productIds: scope.scopeIds },
    w.prevFrom,
    w.to,
  );
  const currentDays = daysInWindow(w.from, w.to).filter((d) => coverage.pulled.has(d)).length;
  if (currentDays === 0) return { ...NO_CLICKS, since: coverage.since };
  const current = daysInWindow(w.from, w.to);
  return {
    available: true,
    since: coverage.since,
    pulled: coverage.pulled,
    currentDays,
    truncatedDays: current.filter((d) => coverage.truncated.has(d)).length,
    // Compared only when BOTH periods are fully stored: a partly stored current window
    // against a whole previous one would read as a fall (§3.8). The
    // `outbound_clicks_partial` note explains the missing comparison.
    previousCovered:
      currentDays === current.length &&
      daysInWindow(w.prevFrom, w.prevTo).every((d) => coverage.pulled.has(d)),
    fold: foldOutboundClicks(rows, {
      vendorId: scope.vendorId,
      scopeIds: scope.scopeIds,
      picked: scope.picked !== null,
      currentFrom: w.from,
      pulled: coverage.pulled,
    }),
  };
}

/**
 * Counted views per pair key on the current window's days the click export has NOT
 * stored. `missing_docs_link` reads them as the stand-in for clicks on those days only
 * (§4.4): a day with stored clicks fires on clicks, a day without falls back to views.
 */
function pairViewsWithoutClicks(
  rows: readonly ViewGroup[],
  w: PerformanceWindowRange,
  clicks: ClickFacts,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    if (r.day < w.from || clicks.pulled.has(r.day)) continue;
    const [a, b] = canonicalPairIds(r.pairA, r.pairB);
    if (r.productId !== null || a === null || b === null) continue;
    const key = `${a}:${b}`;
    out.set(key, (out.get(key) ?? 0) + Number(r.views));
  }
  return out;
}

/** Every product id a pair row may name, delisted edges and their connectors included. */
function pairProductIds(
  catalog: Catalog,
  views: ViewsFold | null,
  crawls: CrawlsFold | null,
): string[] {
  const ids = new Set<string>();
  for (const e of catalog.live) [e.a, e.b, e.via].forEach((id) => id && ids.add(id));
  for (const list of catalog.delisted.values()) {
    for (const e of list) e.ids.forEach((id) => ids.add(id));
  }
  for (const v of views?.pairViews.values() ?? []) [v.a, v.b].forEach((id) => ids.add(id));
  for (const v of crawls?.pairs.values() ?? []) [v.a, v.b].forEach((id) => ids.add(id));
  return [...ids];
}

// ─── Shared reads ─────────────────────────────────────────────────────────────

export interface Measurement {
  startedAt: string;
  lastRefreshedAt: string;
}

/** The oldest and newest `page_views` instants: one row off each end of an index. */
export async function readMeasurement(db: Db, now: Date): Promise<Measurement> {
  const row = await db
    .select({
      first: sql<string | null>`(select min("created_at") from "page_views")`,
      last: sql<string | null>`(select max("created_at") from "page_views")`,
    })
    .from(sql`(select 1)`)
    .get();
  return {
    // An empty table measures nothing before today.
    startedAt: row?.first ? row.first.slice(0, 10) : dayOf(now),
    lastRefreshedAt: row?.last ? new Date(row.last).toISOString() : now.toISOString(),
  };
}

/**
 * The first day with figures: the later of the oldest `page_views` day and the
 * retention's oldest day (`measurement.earliest_available_day`). A day before it is
 * `before_measurement`. A previous period is compared only when every one of its days
 * is on or after it: a count over half a period read as a fall.
 */
export function measuredFromOf(m: Measurement, w: PerformanceWindowRange): string {
  return m.startedAt > w.retentionFloor ? m.startedAt : w.retentionFloor;
}

async function readViews(
  db: Db,
  scope: PerformanceScopeRead,
  w: PerformanceWindowRange,
): Promise<{ classes: ClassFacts; rows: ViewGroup[] }> {
  const classes = await automationClassFilterForWindow(db, w.prevFrom, w.to);
  const rows = await viewsWalkQuery(
    db,
    { vendorId: scope.picked ? null : scope.vendorId, productIds: scope.scopeIds },
    classes.predicate,
    w.prevFrom,
    w.to,
  );
  return { classes, rows };
}

async function readCrawls(
  db: Db,
  scope: PerformanceScopeRead,
  w: PerformanceWindowRange,
): Promise<CrawlsFold> {
  const rows = await crawlsWalkQuery(
    db,
    { vendorId: scope.picked ? null : scope.vendorId, productIds: scope.scopeIds },
    w,
  );
  return foldCrawls(rows);
}

/** A section read that may fail on its own (§5.3 "Partial failure"). */
async function section<T>(name: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    console.warn(`vendor-performance: the ${name} read failed`, error);
    return null;
  }
}

/** A note in the admin panel's words and severity: one table for both surfaces (§4.4). */
function vnote(
  code: PerformanceNoteCode,
  message: string,
  params?: Record<string, string | number>,
): VendorNote {
  return { ...note(code, message, params), code };
}

function count(c: WindowCounts, previousMeasured: boolean): PerformanceCount {
  return { current: c.cur, previous: previousMeasured ? c.prev : null };
}

/** Delivered clicks over the stored days of `[from, to]`. */
function sumDays(clicks: ClickFacts, from: string, to: string): number {
  let n = 0;
  for (const [day, c] of clicks.fold.deliveredPerDay) if (day >= from && day <= to) n += c;
  return n;
}

// ─── The summary ──────────────────────────────────────────────────────────────

/**
 * The whole report: the summary payload, and every row of both tables in the summary's
 * order. The summary endpoint sends `body`. The CSV export writes `body` and the full
 * tables, so the file and the page read the same numbers from the same read.
 */
export interface PerformanceReport {
  body: VendorPerformanceResponse;
  /**
   * Every Products row, rows with no activity included, by views high to low. Unlisted
   * rows with activity the mode may see are in it, marked: the CSV writes them only when
   * asked.
   */
  productRows: PerformanceProductRow[];
  /** Every Integrations row, the same way. */
  pairRows: PerformancePairRow[];
  /** Every row of the Google pages table, the same way. */
  searchPageRows: PerformanceSearchPageRow[];
  scope: PerformanceScopeRead;
}

/** `GET .../performance`: the whole report, with the first rows of each table. */
export async function readVendorPerformance(
  db: Db,
  input: PerformanceReadInput<PerformanceWindowQuery>,
): Promise<VendorPerformanceResponse> {
  return (await readPerformanceReport(db, input)).body;
}

/** The one read behind the summary and the CSV export ({@link PerformanceReport}). */
export async function readPerformanceReport(
  db: Db,
  input: PerformanceReadInput<PerformanceWindowQuery>,
): Promise<PerformanceReport> {
  const { mode, now } = input;
  const w = resolvePerformanceWindow(input.query, now);
  const scope = await readScope(db, input.vendorId, input.query.product);
  const span: UtcWindow = {
    startIso: `${w.prevFrom}T00:00:00.000Z`,
    endIso: `${shiftDay(w.to, 1)}T00:00:00.000Z`,
    fromDay: w.prevFrom,
    toDay: w.to,
    days: w.days * 2,
  };

  const [measurement, degraded, viewsRead, catalog] = await Promise.all([
    readMeasurement(db, now),
    readDegradedArrivalDays(db, span),
    readViews(db, scope, w),
    readCatalogPairs(db, scope.scopeIds, scope.vendorId),
  ]);
  const { classes } = viewsRead;
  const views = foldViews(viewsRead.rows, scope, w);
  const scopeEntity = {
    vendorId: scope.picked ? null : scope.vendorId,
    productIds: scope.scopeIds,
  };
  const [crawls, breakdownRows, clicksRead, searchFacts, searchPhrases] = await Promise.all([
    section('crawls', () => readCrawls(db, scope, w)),
    section('breakdowns', () => breakdownWalkQuery(db, scopeEntity, classes.predicate, w)),
    section('clicks', () => readClickFacts(db, scope, w)),
    section('search', () => readSearchFacts(db, scopeEntity, w, now)),
    // Operator only (ruling X): the read never runs for a vendor.
    mode === 'operator'
      ? section('search_phrases', () => readSearchPhrases(db, scopeEntity, w))
      : null,
  ]);
  const clicks = clicksRead ?? NO_CLICKS;
  const clicksOn = (day: string): number | null =>
    clicks.available && clicks.pulled.has(day) ? (clicks.fold.deliveredPerDay.get(day) ?? 0) : null;

  const startedAt = measurement.startedAt;
  const measuredFrom = measuredFromOf(measurement, w);
  const previousMeasured = w.prevFrom >= measuredFrom;
  const picked = scope.picked !== null;

  // Series: one entry per day; a gap is a state, never a zero (§2.3 rule 7).
  const seriesFor = (from: string, to: string): PerformanceSeriesEntry[] =>
    daysInWindow(from, to).map((day) => {
      if (day < measuredFrom) return { day, unavailable: true, reason: 'before_measurement' };
      if (degraded.has(day)) return { day, unavailable: true, reason: 'degraded' };
      const [profile, product, pair] = views.perDay.get(day) ?? [0, 0, 0];
      return {
        day,
        profile_views: picked ? null : profile,
        product_views: product,
        pair_views: pair,
        outbound_clicks: clicksOn(day),
      };
    });

  const totalsOf = (idx: 0 | 1 | 2): WindowCounts => {
    const c = { cur: 0, prev: 0 };
    for (const [day, v] of views.perDay) {
      if (day >= w.from) c.cur += v[idx];
      else c.prev += v[idx];
    }
    return c;
  };

  // Tables: the first rows of each, by views, listed rows with activity only.
  const refs = await productRefs(db, [
    ...new Set([...pairProductIds(catalog, views, crawls), ...searchProductIds(searchFacts)]),
  ]);
  const first = {
    offset: 0,
    limit: TABLE_FIRST_ROWS,
    zero: 'exclude' as const,
    unlisted: 'exclude' as const,
  };
  const productRows = sortProducts(
    buildProductRows(scope, views, previousMeasured, clicks, mode),
    DEFAULT_TABLE_SORT,
    'desc',
  );
  const pairRows = sortPairs(
    buildPairRows(scope, { views, crawls, catalog, refs, previousMeasured, clicks, mode }),
    DEFAULT_TABLE_SORT,
    'desc',
  );
  const productsPage = pageOf(mode, productRows, productIsZero, first);
  const pairsPage = pageOf(mode, pairRows, pairIsZero, first);
  const searchPageRows = sortSearchPages(
    searchFacts?.connected
      ? buildSearchPageRows(scope, { pages: searchFacts.pages, catalog, refs, mode })
      : [],
    DEFAULT_SEARCH_PAGE_SORT,
    'desc',
  );
  const search = searchBlock(
    searchFacts,
    mode === 'operator' ? (searchPhrases ?? { unavailable: 'failed' }) : null,
    pageOf(mode, searchPageRows, searchPageIsZero, first),
  );

  // "Worth a look" (§5.2 item 6). Its own reads, so a failure costs only this section.
  // Only pairs and products the public site shows: a suggestion never names an
  // unlisted row, even one behind the toggle.
  const listedPairs = new Set(pairRows.filter((r) => !isUnlisted(r)).map((r) => r.pair_key));
  const currentPairViews = new Map<string, { a: string; b: string; views: number }>();
  for (const [key, v] of views.pairViews) {
    if (v.cur > 0 && listedPairs.has(key))
      currentPairViews.set(key, { a: v.a, b: v.b, views: v.cur });
  }
  const currentProductViews = new Map<string, number>();
  const listedProducts = new Set(scope.listed.map((p) => p.id));
  for (const [id, v] of views.productViews) {
    if (v.cur > 0 && listedProducts.has(id)) currentProductViews.set(id, v.cur);
  }
  const suggestions = await section('suggestions', () =>
    readSuggestions(db, {
      vendorId: scope.vendorId,
      vendorSlug: scope.vendorSlug,
      owned: scope.listed,
      scopeIds: scope.scopeIds,
      picked: scope.picked,
      refs: refs.visible,
      pairViews: currentPairViews,
      productViews: currentProductViews,
      // Delivered clicks on the stored days, and views standing in on the days without.
      pairClicks: clicks.available
        ? new Map([...clicks.fold.pairBuckets].map(([k, b]) => [k, b.cur.to_you]))
        : null,
      pairViewsWithoutClicks: clicks.available
        ? pairViewsWithoutClicks(viewsRead.rows, w, clicks)
        : null,
    }),
  );

  // Breakdowns.
  let sources: FlooredBreakdown = { unavailable: 'failed' };
  let countries: FlooredBreakdown = { unavailable: 'failed' };
  if (breakdownRows) {
    const bySource = new Map<string, number>();
    const byCountry = new Map<string, number>();
    for (const r of breakdownRows) {
      const n = Number(r.views);
      const country = r.country ?? UNKNOWN_BREAKDOWN_KEY;
      byCountry.set(country, (byCountry.get(country) ?? 0) + n);
      // Sources count arrivals only: an SPA hop's same-origin referrer reads Direct.
      if (Number(r.spa) === 0) {
        const source = r.source ?? UNKNOWN_BREAKDOWN_KEY;
        bySource.set(source, (bySource.get(source) ?? 0) + n);
      }
    }
    sources = flooredBreakdown(bySource, mode, views.currentViews);
    countries = flooredBreakdown(byCountry, mode, views.currentViews);
  }

  const notes = buildNotes({
    mode,
    w,
    measuredFrom,
    classes,
    views,
    degraded,
    crawlsFailed: crawls === null,
    breakdownsFailed: breakdownRows === null,
    suggestionsFailed: suggestions === null,
    clicksFailed: clicksRead === null,
    clicks,
    sources,
    countries,
    search,
  });

  const body: VendorPerformanceResponse = {
    floor_mode: mode,
    window: toWire(w),
    measurement: {
      started_at: startedAt,
      earliest_available_day: measuredFrom,
      // The latest version among the span's days, when a current-window day is classified.
      classifier_version: daysInWindow(w.from, w.to).some((d) => classes.versions.has(d))
        ? classes.latestVersion
        : null,
      claimed_at: scope.claimedAt,
      last_refreshed_at: measurement.lastRefreshedAt,
      outbound_clicks: clicks.available ? 'available' : 'not_collected',
      outbound_clicks_from: clicks.since,
    },
    scope: { product: scope.picked, products: scope.listed },
    totals: {
      profile_views: picked ? { not_applicable: true } : count(totalsOf(0), previousMeasured),
      product_views: count(totalsOf(1), previousMeasured),
      pair_views: count(totalsOf(2), previousMeasured),
      outbound_clicks: clicks.available
        ? {
            current: sumDays(clicks, w.from, w.to),
            previous: clicks.previousCovered ? sumDays(clicks, w.prevFrom, w.prevTo) : null,
          }
        : { unavailable: 'not_collected' },
      crawls: crawls ? count(crawls.total, previousMeasured) : { unavailable: 'failed' },
      assistant_fetches: crawls
        ? count(crawls.assistant, previousMeasured)
        : { unavailable: 'failed' },
    },
    series: seriesFor(w.from, w.to),
    previous_series: seriesFor(w.prevFrom, w.prevTo),
    products: productsPage,
    pairs: pairsPage,
    crawls: crawls ? crawlSection(crawls) : { unavailable: 'failed' },
    sources,
    countries,
    search,
    suggestions: suggestions ?? [],
    notes,
  };
  // Operator mode only: the vendor payload has no such key at all (§1.1 point 7).
  if (mode === 'operator') {
    body.other_crawlers = crawls ? otherCrawlers(crawls) : { unavailable: 'failed' };
  }
  return { body, productRows, pairRows, searchPageRows, scope };
}

// ─── Notes (§4.4) ─────────────────────────────────────────────────────────────

interface NoteFacts {
  mode: FloorMode;
  w: PerformanceWindowRange;
  measuredFrom: string;
  classes: ClassFacts;
  views: ViewsFold;
  degraded: ReadonlySet<string>;
  crawlsFailed: boolean;
  breakdownsFailed: boolean;
  suggestionsFailed: boolean;
  clicksFailed: boolean;
  clicks: ClickFacts;
  sources: FlooredBreakdown;
  countries: FlooredBreakdown;
  search: PerformanceSearch;
}

/**
 * The in-app navigation seam (AECI-940, ruled 2026-12-16), for a span that starts on
 * `firstDay`. Null when the span starts on or after the seam
 * ({@link SPA_ENTITY_ATTRIBUTION_STARTS_AT}). Shown to the operator and the
 * vendor alike. `since` is a parameter so the specs can fix the seam.
 */
export function inAppNavigationNote(
  firstDay: string,
  since: string = SPA_ENTITY_ATTRIBUTION_STARTS_AT,
): VendorNote | null {
  if (firstDay >= since) return null;
  return vnote(
    'in_app_navigation_counted_from',
    `Product and profile views count visits that moved to the page from inside the site from ${since}. Before that day they count only visits that opened the page directly, so earlier figures are lower. Integration page views always counted both.`,
    { since },
  );
}

function phrasesFailed(search: PerformanceSearch): boolean {
  const g = search.google;
  return !('unavailable' in g) && g.phrases !== undefined && 'unavailable' in g.phrases;
}

function buildNotes(f: NoteFacts): VendorNote[] {
  const notes: VendorNote[] = [
    vnote(
      'classification_is_heuristic',
      'Views leave out requests classed as automation. The classes are a heuristic judgement about requests.',
    ),
  ];
  // The seam is read over both periods, because the page compares them (§2.3 rule 10).
  const inApp = inAppNavigationNote(f.w.prevFrom);
  if (inApp) notes.push(inApp);
  if (f.w.from < f.measuredFrom) {
    const unmeasured = daysInWindow(f.w.from, f.w.to).filter((d) => d < f.measuredFrom).length;
    notes.push(
      vnote(
        'window_partly_measured',
        `Traffic records start on ${f.measuredFrom}, so these totals cover ${f.w.days - unmeasured} of the ${f.w.days} days in this period.`,
        { measured_from: f.measuredFrom, measured_days: f.w.days - unmeasured, days: f.w.days },
      ),
    );
  }
  // Only the days the report counted views on: an empty day needs no class filter. The
  // note names what it counts against, the days with counted views in both periods, so
  // it is never read as a share of the calendar days (§4.4).
  const unclassified = f.classes.unclassifiedDays.filter((d) => f.views.perDay.has(d));
  if (unclassified.length > 0) {
    const withViews = f.views.perDay.size;
    notes.push(
      vnote(
        'days_unclassified',
        `${unclassified.length} of the ${withViews} days with counted views in this period and the previous one have no stored traffic classes yet, so their views are not filtered by class.`,
        { days: unclassified.length, days_with_views: withViews },
      ),
    );
  }
  const seam = f.classes.versionSeam;
  if (seam) {
    notes.push(
      vnote(
        'classification_version_seam',
        `The window and its previous period span a classifier change from ${seam.from_version} to ${seam.to_version} on ${seam.changed_on}. Each day is counted on its own latest version, so do not read the change across it as growth.`,
        { ...seam },
      ),
    );
  }
  const requested = f.w.days * 2;
  const degradedDays = daysInWindow(f.w.prevFrom, f.w.to).filter((d) => f.degraded.has(d));
  if (degradedDays.length > 0) {
    notes.push(
      vnote(
        'series_spans_degraded_days',
        `${degradedDays.length} of the ${requested} day(s) behind this report had no arrival network telemetry. Their figures are inflated by an unknown amount and the chart shows them as gaps.`,
        { degraded_days: degradedDays.length, requested },
      ),
    );
  }
  if (f.w.prevFrom < PAIR_ATTRIBUTION_STARTS_AT) {
    notes.push(
      vnote(
        'pair_attribution_starts_at',
        `Integration page views name their products from ${PAIR_ATTRIBUTION_STARTS_AT}. Before that day they count for no product, so pair views are under-counted.`,
        { since: PAIR_ATTRIBUTION_STARTS_AT },
      ),
    );
  }
  if (f.clicks.available && f.clicks.currentDays < f.w.days && f.clicks.since !== null) {
    notes.push(
      vnote(
        'outbound_clicks_partial',
        `Outbound clicks are stored for ${f.clicks.currentDays} of the ${f.w.days} days in this period, so the click totals cover those days only. Clicks are collected from ${f.clicks.since}.`,
        { days_collected: f.clicks.currentDays, days: f.w.days, since: f.clicks.since },
      ),
    );
  }
  if (f.clicks.available && f.clicks.truncatedDays > 0) {
    notes.push(
      vnote(
        'outbound_clicks_truncated',
        `On ${f.clicks.truncatedDays} days of this period the click export kept only the largest rows and counted the rest as unattributed, so click figures on those days are a floor.`,
        { days: f.clicks.truncatedDays },
      ),
    );
  }
  if ([f.sources, f.countries].some(hasHiddenCells)) {
    notes.push(
      vnote(
        'small_group_suppressed',
        f.mode === 'operator'
          ? 'A vendor sees the marked source and country cells as "Hidden for privacy": some count fewer than 5, and others are hidden beside them.'
          : 'Some sources and countries are hidden for privacy. A hidden cell may count fewer than 5, or be hidden beside one so the hidden cells together count 5 or more.',
      ),
    );
  }
  if ('cells' in f.sources) {
    notes.push(
      vnote(
        'referrer_source_is_unverified',
        "A visitor's browser reports where it came from. That report cannot be checked.",
      ),
    );
  }
  for (const engine of ['google', 'bing'] as const) {
    const e = f.search[engine];
    const label = engine === 'google' ? 'Google Search Console' : 'Bing Webmaster Tools';
    if (!('unavailable' in e)) {
      if (e.stale) {
        notes.push(
          vnote(
            'search_console_stale',
            `${label} figures were last collected on ${e.last_pulled_at.slice(0, 10)}, so the newest days are missing.`,
            { engine, last_pulled_at: e.last_pulled_at.slice(0, 10) },
          ),
        );
      }
      continue;
    }
    if (e.unavailable === 'failed') continue;
    notes.push(
      vnote(
        'search_console_not_connected',
        `${label} figures for these pages are not connected yet.`,
        { engine },
      ),
    );
  }
  for (const [failed, section] of [
    [f.crawlsFailed, 'crawls'],
    [f.breakdownsFailed, 'breakdowns'],
    [f.suggestionsFailed, 'suggestions'],
    [f.clicksFailed, 'clicks'],
    ['unavailable' in f.search.google && f.search.google.unavailable === 'failed', 'search'],
    [phrasesFailed(f.search), 'search_phrases'],
  ] as const) {
    if (failed) {
      notes.push(
        vnote('partial_failure', `The ${section} section could not be read.`, { section }),
      );
    }
  }
  return notes;
}

// ─── The table endpoints ──────────────────────────────────────────────────────

/** `GET .../performance/products`: one page of the Products table. */
export async function readVendorPerformanceProducts(
  db: Db,
  input: PerformanceReadInput<PerformanceTableQuery & { sort: ProductTableSort }>,
): Promise<PerformanceProductsPage> {
  const { query } = input;
  const w = resolvePerformanceWindow(query, input.now);
  const scope = await readScope(db, input.vendorId, query.product);
  const [measurement, viewsRead, clicks] = await Promise.all([
    readMeasurement(db, input.now),
    readViews(db, scope, w),
    section('clicks', () => readClickFacts(db, scope, w)),
  ]);
  const views = foldViews(viewsRead.rows, scope, w);
  const previousMeasured = w.prevFrom >= measuredFromOf(measurement, w);
  const rows = buildProductRows(
    scope,
    views,
    previousMeasured,
    clicks ?? NO_CLICKS,
    input.mode,
  ).filter((r) => matches(query.q, r.product.name));
  return pageOf(
    input.mode,
    sortProducts(rows, query.sort, query.dir ?? defaultTableDir(query.sort)),
    productIsZero,
    query,
  );
}

/** `GET .../performance/pairs`: one page of the Integrations table. */
export async function readVendorPerformancePairs(
  db: Db,
  input: PerformanceReadInput<PerformanceTableQuery & { sort: PairTableSort }>,
): Promise<PerformancePairsPage> {
  const { query } = input;
  const w = resolvePerformanceWindow(query, input.now);
  const scope = await readScope(db, input.vendorId, query.product);
  const [measurement, viewsRead, catalog, crawls, clicksRead] = await Promise.all([
    readMeasurement(db, input.now),
    readViews(db, scope, w),
    readCatalogPairs(db, scope.scopeIds, scope.vendorId),
    section('crawls', () => readCrawls(db, scope, w)),
    section('clicks', () => readClickFacts(db, scope, w)),
  ]);
  const clicks = clicksRead ?? NO_CLICKS;
  const views = foldViews(viewsRead.rows, scope, w);
  const refs = await productRefs(db, pairProductIds(catalog, views, crawls));
  const rows = buildPairRows(scope, {
    views,
    crawls,
    catalog,
    refs,
    previousMeasured: w.prevFrom >= measuredFromOf(measurement, w),
    clicks,
    mode: input.mode,
  }).filter((r) => matches(query.q, r.products[0].name, r.products[1].name));
  return pageOf(
    input.mode,
    sortPairs(rows, query.sort, query.dir ?? defaultTableDir(query.sort)),
    pairIsZero,
    query,
  );
}

/**
 * `GET .../performance/search-pages`: one page of the Google pages table. With no pull
 * stored the page is empty: the summary says why.
 */
export async function readVendorPerformanceSearchPages(
  db: Db,
  input: PerformanceReadInput<PerformanceTableQuery & { sort: SearchPageSort }>,
): Promise<PerformanceSearchPages> {
  const { query, mode } = input;
  const w = resolvePerformanceWindow(query, input.now);
  const scope = await readScope(db, input.vendorId, query.product);
  const [facts, catalog] = await Promise.all([
    readSearchFacts(
      db,
      { vendorId: scope.picked ? null : scope.vendorId, productIds: scope.scopeIds },
      w,
      input.now,
    ),
    readCatalogPairs(db, scope.scopeIds, scope.vendorId),
  ]);
  const pages = facts.connected ? facts.pages : [];
  const refs = await productRefs(db, [
    ...new Set([...pairProductIds(catalog, null, null), ...searchProductIds(facts)]),
  ]);
  const rows = buildSearchPageRows(scope, { pages, catalog, refs, mode }).filter((r) =>
    matches(query.q, ...searchRowNames(r)),
  );
  return pageOf(
    mode,
    sortSearchPages(rows, query.sort, query.dir ?? defaultTableDir(query.sort)),
    searchPageIsZero,
    query,
  );
}
