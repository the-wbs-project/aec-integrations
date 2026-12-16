/**
 * The vendor Performance reader (AECI-940, `docs/VENDOR_PERFORMANCE_SPEC.md` §2 and §4,
 * shapes in `packages/shared/src/api/vendor-performance.ts`).
 *
 * **One reader, one branch.** Every endpoint of the report calls this module with a
 * floor mode. `operator` is the admin Insights tab (`GET /api/admin/vendors/:id/
 * performance`). `vendor` is the handoff's `GET /api/vendor/performance` (AECI-2499),
 * not registered yet. The mode decides three things and nothing else: the §2.4 floor
 * on the source and country cells, their totals, and whether `other_crawlers` exists.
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
 * 3. **Breakdowns**, current window: counted rows grouped by `referrer_source`,
 *    `cf_country` and whether the row is an SPA hop.
 *
 * Small reads beside them: the vendor row, its owned products, the classification
 * ledger (one row per day and version), the degraded-day set from `metrics_daily`, the
 * oldest and newest `page_views` instants (two index ends), and for the Integrations
 * table the live catalog edges of the owned products. The summary adds the
 * suggestions' catalog reads (`vendor-performance-suggestions.ts`), which run only when
 * a pair or a product passes a suggestion threshold.
 *
 * Siblings built on this module: the CSV export (`vendor-performance-export.ts`,
 * through {@link readPerformanceReport}, so the file and the page read the same
 * numbers) and the operator-only composition (`vendor-performance-composition.ts`,
 * PENDING RULING 2026-12-15).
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
 * a previous click figure is compared only when every previous day is stored. The search block has no
 * per-URL data yet ({@link readSearchBlock}). A crawl or breakdown read that throws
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
  type PerformanceSeriesEntry,
  type PerformanceWindow,
  type PerformanceZeroMode,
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
  vendors,
} from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { note, readDegradedArrivalDays, shiftDay, type UtcWindow } from './admin-analytics';
import { automationClassFilterForWindow, daysInWindow } from './admin-classification';
import { crawlDisplayGroupOf } from './crawl-display-groups';
import { visibleProductWhere } from './listing-visibility';
import { liveEvidencedPairOn, liveIntegrationOn } from './live-integration';
import {
  foldOutboundClicks,
  readOutboundClicks,
  type OutboundClicksFold,
} from './outbound-clicks';
import { readSuggestions } from './vendor-performance-suggestions';
import { HUMAN, NOT_INTERNAL, NOT_OWNER_VISIT } from './page-view-predicates';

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
 * SET AT DEPLOY. Write the UTC day the AECI-940 ingest change reached production,
 * from the `DEPLOYED_AT` that deploy passed to `wrangler deploy`. If the
 * `scripts/ops/2026-12-spa-entity-backfill/` backfill later runs on production, move
 * it back to the first day that backfill filled (its README says how). One value for
 * every tier: staging and demo deploy first, so on those tiers the note names a day a
 * little later than their own change. While it is `null` the report states no seam,
 * and `vendor-performance.spec.ts` fails CI after `SPA_ENTITY_ATTRIBUTION_SET_BY`, so a
 * forgotten placeholder cannot outlive the deploy.
 *
 * A constant, not a date read from the data. The read would be "the first SPA row
 * with an entity id", which no index serves: every report would walk the SPA rows of
 * `page_views`. It could also be moved by one forged beacon that named an entity
 * before the change, and the backfill would move it on purpose with no record.
 */
export const SPA_ENTITY_ATTRIBUTION_STARTS_AT: string | null = null;

/** The last UTC day `SPA_ENTITY_ATTRIBUTION_STARTS_AT` may stay `null`. */
export const SPA_ENTITY_ATTRIBUTION_SET_BY = '2027-01-15';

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
 * PENDING RULING 2026-12-15: every `product_vendors` row for the vendor, co-owned
 * products included. The alternative is the primary vendor only (`is_primary`), the
 * rule outbound-click ownership uses (§3.2). The self-visit flag already reads every
 * row (§3.3, Chris 2026-10-12), so that is the default. A ruling changes this one
 * function.
 *
 * `listed` is the subset the public site shows (`visibleProductWhere`, ADR 0052). A
 * product AECi hid still counts in the totals through `all`, but it gets no table row,
 * no picker entry and no suggestion (PENDING RULING 2026-12-15, spec §4.4).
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
      source: pageViews.referrerSource,
      country: pageViews.cfCountry,
      spa,
      views: sql<number>`count(*)`,
    })
    .from(vendorEntityRows({ ...scope, fromDay: w.from, toDay: w.to }))
    .crossJoin(pageViews)
    .where(and(entityRowsJoin, HUMAN, NOT_INTERNAL, NOT_OWNER_VISIT, classPredicate))
    .groupBy(pageViews.referrerSource, pageViews.cfCountry, spa);
}

/**
 * One floored table (§2.4). The hidden cells come from `planSuppression` in the shared
 * rules, the one place the rule lives (PENDING RULING 2026-12-15).
 *
 * - Vendor mode: the cells it sees, largest first, then the hidden cells as
 *   `{ key, count: null }` ordered by key with `compareText`. A hidden cell carries no
 *   flag, so a floored cell and a complementary one look the same. When the window is
 *   a small sample, or the rule finds no safe set of hidden cells, the table is
 *   withheld as `small_sample`, with `rows` the window's counted views. No total.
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
    if (withheld) return { unavailable: 'small_sample', rows: currentViews };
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
    ...(withheld ? { small_sample: true } : {}),
  };
}

/** True when a vendor would not see the table's numbers in full. */
function hasHiddenCells(b: FlooredBreakdown): boolean {
  if (!('cells' in b)) return false;
  return b.cells.some((c) => c.count === null || c.below_floor || c.complementary);
}

// ─── The search block ─────────────────────────────────────────────────────────

/**
 * The search-console block (§6). Not connected for both engines.
 *
 * The per-URL tables exist (`search_console_daily` and its siblings, AECI-936 PR 1,
 * `DATABASE_SCHEMA.md` §9.20 to §9.23), but nothing writes them yet: the Google pull is
 * AECI-936b and the Bing pull AECI-938. Until a pull writes `search_console_pulls`, a
 * vendor's pages have no search figures to show, and "not connected" is the honest
 * state (§5.3). The pull's PR replaces this function's body. Nothing else changes.
 */
export function readSearchBlock(): PerformanceSearch {
  return {
    google: { unavailable: 'not_connected' },
    bing: { unavailable: 'not_connected' },
  };
}

// ─── Tables ───────────────────────────────────────────────────────────────────

/** A live catalog edge of an owned product: the pair universe and its relation. */
interface CatalogPair {
  a: string;
  b: string;
  via: string | null;
}

/** The catalog edges of the owned products, split by the public site's live test. */
interface Catalog {
  /** Live edges, both tables: each one's pair is listed. */
  live: CatalogPair[];
  /**
   * Pair keys with an edge that is not live: retired, vetoed by an endpoint vendor
   * (AECI-2042), or touching a hidden product as an endpoint or connector. Such a pair
   * is listed only when a live edge of it also exists. Its views still count.
   */
  delisted: Set<string>;
}

/**
 * Every catalog edge of the scope, both tables, each tested with the predicate the
 * public pair page uses (`liveIntegrationOn`, `liveEvidencedPairOn`). The test is a
 * selected column rather than a `WHERE`, so one read per table returns both halves.
 */
async function readCatalogPairs(db: Db, scopeIds: readonly string[]): Promise<Catalog> {
  const out: Catalog = { live: [], delisted: new Set() };
  if (scopeIds.length === 0) return out;
  const ids = JSON.stringify(scopeIds);
  const inIds = (col: SQL) => sql`${col} in (select value from json_each(${ids}))`;
  const liveFlag = (live: SQL) => sql<number>`case when ${live} then 1 else 0 end`;
  const [edges, evidenced] = await Promise.all([
    db
      .select({
        source: integrations.sourceProductId,
        target: integrations.targetProductId,
        poweredBy: integrations.poweredByProductId,
        live: liveFlag(liveIntegrationOn(integrations)),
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
        live: liveFlag(liveEvidencedPairOn(connectorEvidencedPairs)),
      })
      .from(connectorEvidencedPairs)
      .where(
        or(
          inIds(sql`"connector_evidenced_pairs"."product_a_id"`),
          inIds(sql`"connector_evidenced_pairs"."product_b_id"`),
        ),
      ),
  ]);
  const add = (a: string, b: string, via: string | null, live: number) => {
    if (Number(live) === 1) out.live.push({ a, b, via });
    else out.delisted.add(`${a}:${b}`);
  };
  for (const e of edges) {
    const [a, b] = canonicalPairIds(e.source, e.target);
    if (a === null || b === null || a === b) continue;
    // A connector endpoint row (Convention A) is powered by one of its own endpoints.
    const via = e.poweredBy && e.poweredBy !== a && e.poweredBy !== b ? e.poweredBy : null;
    add(a, b, via, e.live);
  }
  for (const e of evidenced) {
    const [a, b] = canonicalPairIds(e.a, e.b);
    if (a === null || b === null || a === b) continue;
    add(a, b, e.via, e.live);
  }
  return out;
}

/**
 * Names for the products a row may show: only those the public site shows
 * (`visibleProductWhere`). A pair with a hidden side finds no name and gets no row.
 */
async function productRefs(
  db: Db,
  ids: readonly string[],
): Promise<Map<string, PerformanceProductRef>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: products.id, name: products.name, slug: products.slug })
    .from(products)
    .where(
      and(
        inArray(products.id, sql`(select value from json_each(${JSON.stringify(ids)}))`),
        visibleProductWhere,
      ),
    );
  return new Map(rows.map((r) => [r.id, r]));
}

function pageOf<T>(
  rows: readonly T[],
  isZero: (r: T) => boolean,
  opts: { offset: number; limit: number; zero: PerformanceZeroMode },
): { rows: T[]; total: number; zero_activity: number; offset: number; limit: number } {
  const active = rows.filter((r) => !isZero(r));
  const zero = rows.filter(isZero);
  const set = opts.zero === 'only' ? zero : active;
  return {
    rows: set.slice(opts.offset, opts.offset + opts.limit),
    total: active.length,
    zero_activity: zero.length,
    offset: opts.offset,
    limit: opts.limit,
  };
}

function matches(q: string | undefined, ...names: string[]): boolean {
  if (q === undefined) return true;
  const needle = q.toLocaleLowerCase('en');
  return names.some((n) => n.toLocaleLowerCase('en').includes(needle));
}

function buildProductRows(
  scope: PerformanceScopeRead,
  views: ViewsFold,
  previousMeasured: boolean,
  clicks: ClickFacts,
): PerformanceProductRow[] {
  const list = scope.picked ? [scope.picked] : scope.listed;
  return list.map((product) => {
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
  });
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
  refs: ReadonlyMap<string, PerformanceProductRef>;
  previousMeasured: boolean;
  clicks: ClickFacts;
}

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
  for (const [key, v] of inp.clicks.fold.pairBuckets) {
    if (!keys.has(key)) keys.set(key, { a: v.a, b: v.b, via: null, edge: false });
  }
  const inScope = new Set(scope.scopeIds);
  const rows: PerformancePairRow[] = [];
  for (const [key, k] of keys) {
    // A picked product narrows the table to its own pairs.
    if (!inScope.has(k.a) && !inScope.has(k.b)) continue;
    // Off the public site: every edge of the pair is retired, vetoed or touches a
    // hidden product. Its views count in the totals, but it is not listed or named.
    if (!k.edge && inp.catalog.delisted.has(key)) continue;
    const ra = inp.refs.get(k.a);
    const rb = inp.refs.get(k.b);
    // A product deleted since the row was written, or one hidden from the public site.
    if (!ra || !rb) continue;
    const v = inp.views.pairViews.get(key) ?? { cur: 0, prev: 0 };
    const c = inp.crawls?.pairs.get(key);
    const crawls = inp.crawls ? (c?.crawls ?? { cur: 0, prev: 0 }) : null;
    const assistant = inp.crawls ? (c?.assistant ?? { cur: 0, prev: 0 }) : null;
    const k2 = inp.clicks.fold.pairBuckets.get(key);
    const zeroClicks = { to_you: 0, shared: 0, elsewhere: 0 };
    rows.push({
      pair_key: key,
      products: [ra, rb],
      owns_both: scope.ownedIds.has(k.a) && scope.ownedIds.has(k.b),
      relation: {
        tier: k.edge ? 'delivered' : null,
        via: k.via ? (inp.refs.get(k.via) ?? null) : null,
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

/** Views and clicks are all zero: crawls are not activity (§4.1). */
const productIsZero = (r: PerformanceProductRow) =>
  r.views === 0 && r.pair_views === 0 && (r.outbound_clicks ?? 0) === 0;
const pairIsZero = (r: PerformancePairRow) => r.views === 0 && pairClickTotal(r) === 0;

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
  previousCovered: boolean;
  fold: OutboundClicksFold;
}

const NO_CLICKS: ClickFacts = {
  available: false,
  since: null,
  pulled: new Set(),
  currentDays: 0,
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
  return {
    available: true,
    since: coverage.since,
    pulled: coverage.pulled,
    currentDays,
    previousCovered: daysInWindow(w.prevFrom, w.prevTo).every((d) => coverage.pulled.has(d)),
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
  /** Every Products row, rows with no activity included, by views high to low. */
  productRows: PerformanceProductRow[];
  /** Every Integrations row, rows with no activity included, by views high to low. */
  pairRows: PerformancePairRow[];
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
    readCatalogPairs(db, scope.scopeIds),
  ]);
  const { classes } = viewsRead;
  const views = foldViews(viewsRead.rows, scope, w);
  const scopeEntity = {
    vendorId: scope.picked ? null : scope.vendorId,
    productIds: scope.scopeIds,
  };
  const [crawls, breakdownRows, clicksRead] = await Promise.all([
    section('crawls', () => readCrawls(db, scope, w)),
    section('breakdowns', () => breakdownWalkQuery(db, scopeEntity, classes.predicate, w)),
    section('clicks', () => readClickFacts(db, scope, w)),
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

  // Tables: the first rows of each, by views, rows with activity only.
  const pairIds = new Set<string>();
  for (const e of catalog.live) [e.a, e.b, e.via].forEach((id) => id && pairIds.add(id));
  for (const v of views.pairViews.values()) [v.a, v.b].forEach((id) => pairIds.add(id));
  for (const v of crawls?.pairs.values() ?? []) [v.a, v.b].forEach((id) => pairIds.add(id));
  for (const v of clicks.fold.pairBuckets.values()) [v.a, v.b].forEach((id) => pairIds.add(id));
  const refs = await productRefs(db, [...pairIds]);
  const first = { offset: 0, limit: TABLE_FIRST_ROWS, zero: 'exclude' as const };
  const productRows = sortProducts(
    buildProductRows(scope, views, previousMeasured, clicks),
    DEFAULT_TABLE_SORT,
    'desc',
  );
  const pairRows = sortPairs(
    buildPairRows(scope, { views, crawls, catalog, refs, previousMeasured, clicks }),
    DEFAULT_TABLE_SORT,
    'desc',
  );
  const productsPage = pageOf(productRows, productIsZero, first);
  const pairsPage = pageOf(pairRows, pairIsZero, first);

  // "Worth a look" (§5.2 item 6). Its own reads, so a failure costs only this section.
  // Only pairs and products the tables list: a suggestion never names one they hide.
  const listedPairs = new Set(pairRows.map((r) => r.pair_key));
  const currentPairViews = new Map<string, { a: string; b: string; views: number }>();
  for (const [key, v] of views.pairViews) {
    if (v.cur > 0 && listedPairs.has(key))
      currentPairViews.set(key, { a: v.a, b: v.b, views: v.cur });
  }
  const currentProductViews = new Map<string, number>();
  for (const [id, v] of views.productViews) if (v.cur > 0) currentProductViews.set(id, v.cur);
  const suggestions = await section('suggestions', () =>
    readSuggestions(db, {
      vendorId: scope.vendorId,
      vendorSlug: scope.vendorSlug,
      owned: scope.listed,
      scopeIds: scope.scopeIds,
      picked: scope.picked,
      refs,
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
    search: readSearchBlock(),
    suggestions: suggestions ?? [],
    notes,
  };
  // Operator mode only: the vendor payload has no such key at all (§1.1 point 7).
  if (mode === 'operator') {
    body.other_crawlers = crawls ? otherCrawlers(crawls) : { unavailable: 'failed' };
  }
  return { body, productRows, pairRows, scope };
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
}

/**
 * The in-app navigation seam (AECI-940, ruled 2026-12-16), for a span that starts on
 * `firstDay`. Null when the span starts on or after the seam, or while the seam is
 * not set ({@link SPA_ENTITY_ATTRIBUTION_STARTS_AT}). Shown to the operator and the
 * vendor alike. `since` is a parameter so the specs can fix the seam.
 */
export function inAppNavigationNote(
  firstDay: string,
  since: string | null = SPA_ENTITY_ATTRIBUTION_STARTS_AT,
): VendorNote | null {
  if (since === null || firstDay >= since) return null;
  return vnote(
    'in_app_navigation_counted_from',
    `Product and profile views count visits that moved to the page from inside the site from ${since}. Before that day they count only visits that opened the page directly, so earlier figures are lower. Integration page views always counted both.`,
    { since },
  );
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
  if ([f.sources, f.countries].some(hasHiddenCells)) {
    notes.push(
      vnote(
        'small_group_suppressed',
        f.mode === 'operator'
          ? 'A vendor sees the marked source and country cells as "Hidden for privacy": some count fewer than 5, and others are hidden beside them.'
          : 'Some sources and countries are hidden for privacy. A hidden cell may count fewer than 5, or be hidden so that one cannot be worked out from the rest.',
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
    notes.push(
      vnote(
        'search_console_not_connected',
        `${engine === 'google' ? 'Google Search Console' : 'Bing Webmaster Tools'} figures for these pages are not connected yet.`,
        { engine },
      ),
    );
  }
  for (const [failed, section] of [
    [f.crawlsFailed, 'crawls'],
    [f.breakdownsFailed, 'breakdowns'],
    [f.suggestionsFailed, 'suggestions'],
    [f.clicksFailed, 'clicks'],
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
  const rows = buildProductRows(scope, views, previousMeasured, clicks ?? NO_CLICKS).filter((r) =>
    matches(query.q, r.product.name),
  );
  return pageOf(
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
    readCatalogPairs(db, scope.scopeIds),
    section('crawls', () => readCrawls(db, scope, w)),
    section('clicks', () => readClickFacts(db, scope, w)),
  ]);
  const clicks = clicksRead ?? NO_CLICKS;
  const views = foldViews(viewsRead.rows, scope, w);
  const ids = new Set<string>();
  for (const e of catalog.live) [e.a, e.b, e.via].forEach((id) => id && ids.add(id));
  for (const v of views.pairViews.values()) [v.a, v.b].forEach((id) => ids.add(id));
  for (const v of crawls?.pairs.values() ?? []) [v.a, v.b].forEach((id) => ids.add(id));
  for (const v of clicks.fold.pairBuckets.values()) [v.a, v.b].forEach((id) => ids.add(id));
  const refs = await productRefs(db, [...ids]);
  const rows = buildPairRows(scope, {
    views,
    crawls,
    catalog,
    refs,
    previousMeasured: w.prevFrom >= measuredFromOf(measurement, w),
    clicks,
  }).filter((r) => matches(query.q, r.products[0].name, r.products[1].name));
  return pageOf(
    sortPairs(rows, query.sort, query.dir ?? defaultTableDir(query.sort)),
    pairIsZero,
    query,
  );
}
