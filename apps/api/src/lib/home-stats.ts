/**
 * Home-stats compute core (AECI-178 / Phase 4.3 — the §10 "Stats Pipeline"
 * producer) on the Drizzle/D1 path (ADR 0016 / AECI-253).
 *
 * The daily scheduled job (`../scheduled.ts`, ADR 0013 cron→queue→consumer)
 * recomputes the eleven `home.*` `stats_cache` keys and upserts each as its own
 * row. A successful `POST /api/promote` or a listing hide also requests a
 * debounced `runHomeStats(db, now, 'catalog')` post-commit (`routes/promote.ts`,
 * AECI-305, `lib/home-stats-refresh.ts`) so the home banner reflects the catalog
 * change at once instead of lagging until the next cron. The read endpoint (4.4)
 * and home UI (4.8) consume these via `@aeci/shared` — this module is the only
 * writer.
 *
 * Two scopes (AECI-2379). A catalog write cannot change a page-view count, so the
 * `'catalog'` scope never reads `page_views`. The two view-ranked keys
 * (`trending_products`, `popular_products`) are a page-view RANKING plus a catalog
 * HYDRATION. The `'all'` scope (the daily cron) runs the ranking and stores the
 * ranked ids in a bookkeeping row ({@link HOME_STATS_VIEW_RANKING_KEYS}). The
 * `'catalog'` scope re-hydrates those stored ids, so a hide, rename or logo change
 * still shows at once, and the order and counts move once a day. Before AECI-2379
 * every promote burst re-ran the 30-day scan, about 15 times a day.
 *
 * Contract (docs/STAGE_1_SPEC.md §10, §4.1; types/schemas from AECI-176):
 *   - Eleven keys: total_integrations, integrations_added_30d, total_products,
 *     total_vendors, total_reviews + total_contributing_firms (the AECI-271 +
 *     AECI-284 credibility-strip coverage counts), most_integrated_product,
 *     most_active_category, trending_products (top 5 by page_views, last 7d, with a
 *     `TRENDING_MIN_VIEWS` floor — AECI-280), popular_products (top 5 by
 *     page_views, last 30d, same floor, AECI-1572; only views the traffic
 *     classifier judged a person or could not decide about, AECI-1586),
 *     recently_added_products (≤10, last 30d). The home renders only the
 *     counts and `popular_products` (the hero's "Most viewed" row); the
 *     trending/recently-added lists are computed but not rendered.
 *   - `recent_integrations` was dropped by AECI-1238. Nothing had rendered it since
 *     AECI-1573, and it carried `mechanism_name`, a value AECi can hide (§11d.7),
 *     into the cached home HTML. {@link RETIRED_HOME_STAT_KEYS} deletes its row.
 *   - **Every value is validated against `statsCacheValueSchemas[key]` before the
 *     write** — the job and the read endpoint share one source of truth, so the
 *     cache can never hold a shape the reader rejects.
 *   - Idempotent (upsert per key); **partial failure of one key must not abort
 *     the others** — each key computes/validates/writes inside its own try/catch
 *     and `runHomeStats` never throws (the crash surface is the caller).
 *   - Empty `page_views` → empty `trending_products` and `popular_products`
 *     (`[]`), never a throw.
 *
 * No promotion filter on products/vendors/integrations — mirrors `GET /api/products`
 * / `GET /api/integrations`, which apply none either (the DB only holds promoted
 * rows; the promote pipeline is the gate). Counting here the same way keeps the
 * home stats consistent with the list endpoints. Reviews are the one exception:
 * `total_reviews` counts only `approved` rows (the canonical `COUNTED_REVIEW_STATUS`),
 * matching the public review APIs and `products.review_count`.
 *
 * Deferred (NOT computed here): `category_counts` / `audience_counts` /
 * `phase_counts`. Per the §10 Phase 4 reconciliation the home "Browse by …" grids
 * read the live taxonomy endpoints (`GET /api/taxonomy`, `/api/categories`, …),
 * which already return `product_count`, rather than this cache. They remain
 * enumerated `stats_cache` keys in `@aeci/shared` for the future, just unwritten.
 */

import {
  statsCacheValueSchemas,
  type MostActiveCategory,
  type MostIntegratedProduct,
  type ProductListItem,
  type StatsCacheKey,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  ne,
  sql,
  type SQL,
} from 'drizzle-orm';
import { z } from 'zod';

import type { Db } from '../db/client';
import {
  connectorEvidencedPairs,
  integrations,
  pageViewClassifications,
  pageViews,
  products,
  reviews,
  statsCache,
  vendors,
} from '../db/schema';
// AECI-745 lifted these predicates out of `analytics-digest` into their own module.
import { claimedProductExtra } from './claimed-vendors';
import { textAsc } from './collation';
import {
  countLiveEvidencedPairs,
  countLiveIntegrations,
  liveEvidencedPairWhere,
  liveIntegrationWhere,
} from './live-integration';
import { noHiddenEndpointOn, visibleProductWhere, visibleVendorWhere } from './listing-visibility';
import { HUMAN, NOT_INTERNAL } from './page-view-predicates';
import { productAttributedViews } from './product-attributed-views';
import { COUNTED_REVIEW_STATUS } from './recompute-counts';
import { TRAFFIC_CLASSIFIER_VERSION, type TrafficClass } from './traffic-classifier';
import {
  productListConfig,
  toProductLink,
  toProductListItem,
  type RawProductListRow,
} from './drizzle-helpers';

const DAY_MS = 24 * 60 * 60 * 1000;

/** ISO-8601 cutoff `n` days before `now`. `*_at` columns are ISO text, which sorts
 *  lexically = chronologically, so `gte(col, cutoff)` is the "last n days" window. */
function sinceIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

// ---------------------------------------------------------------------------
// Trending tunables (AECI-280 / Phase 8.2). Extracted from inline literals so the
// window / top-N / floor are one documented surface, mirrored in the
// POST_LAUNCH_MONITORING §3 launch-tunable table. The 2026-07-12 prod pull
// validated the window + top-N (7d had 646 product-page views across 124 products;
// the top-5 sat at 17/17/17/12/12 — clear, well-separated signal). Revisit against
// ~30d of traffic and once the PostHog join lands (AECI-239) per the follow-up.
// ---------------------------------------------------------------------------

/** "last N days" window for the trending computation (spec §10). */
const TRENDING_WINDOW_DAYS = 7;

/** How many trending products the key holds (spec §10; mirrored by the
 *  `home.trending_products` Zod `.max(5)` cap in `@aeci/shared`). */
const TRENDING_LIMIT = 5;

/** A product must clear this many page-views in the window to be called "trending"
 *  or "popular" (both keys share it).
 *  A low honesty floor that rejects 1–2-view noise — the only quality guard on
 *  trending, because the CF Pro plan yields no bot score so `page_views` has no
 *  ingest-time bot filter (`PAGE_VIEWS_MIN_BOT_SCORE` is inert in prod). Inert at
 *  healthy traffic (the top-5 clear it many-fold); it only bites in low-traffic
 *  windows, where the key holds `[]` (for `popular_products` that sends the hero's
 *  "Most viewed" row to its category fallback). Raising it never exceeds `TRENDING_LIMIT`, so the
 *  `.max(5)` schema cap is unaffected. */
const TRENDING_MIN_VIEWS = 3;

/** "last N days" window for the home hero's "Most viewed" row (AECI-1572). Longer
 *  than trending so a thin month still names five products people actually read. */
const POPULAR_WINDOW_DAYS = 30;

/** How many products the "Most viewed" row names (mirrored by the
 *  `home.popular_products` Zod `.max(5)` cap in `@aeci/shared`). */
const POPULAR_LIMIT = 5;

/** The classes whose views the "Most viewed" row counts (AECI-1586): a person, or a
 *  view the classifier could not decide about. `unresolved` is in so the
 *  `TRENDING_MIN_VIEWS` floor stays reachable. Dropping it is a later ruling.
 *  Typed against `TrafficClass`, so a renamed class fails the build. */
const POPULAR_CLASSES = [
  'browser_with_human_evidence',
  'unresolved',
] as const satisfies readonly TrafficClass[];

/**
 * The "Most viewed" row's population (AECI-1586, ruled 2026-11-03): the view has a
 * classification at the current `TRAFFIC_CLASSIFIER_VERSION` in
 * {@link POPULAR_CLASSES}. A view with no row at the current version is not counted.
 *
 * Driven from `page_view_classifications`, not probed per view (AECI-2379). The
 * `EXISTS` this replaced was a point read on `page_view_classifications_view_version_idx`
 * for EVERY view in the window, whatever its class: 419,388 rows read per run on
 * production (`wrangler d1 insights`, 7 d to 2026-12-06). Here the list subquery
 * seeks `page_view_classifications_day_idx` `(view_day, classifier_version, class)`
 * once per day and class, so it reads only the population's own rows, and
 * `page_views` is then read by primary key. Same multiset: the unique
 * `(page_view_id, classifier_version)` index allows one row per view at a version,
 * and `view_day` is `substr(page_views.created_at, 1, 10)` of an immutable column.
 *
 * The day list is a recursive CTE, not one bound parameter per day, so the
 * statement binds five parameters whatever the window. It runs from the day of
 * `since` to the day after `now`: the caller's `created_at >= since` still trims
 * the first day, and the extra day keeps a view stamped a little ahead of the
 * clock counted, as the `EXISTS` counted it. `view_day` must stay an equality
 * here: a range on it walks every class's rows for the whole window (388,902 rows
 * read against 459,589 on the synthetic table, not the 209,117 this reads).
 *
 * It correlates nothing. `pageViews.id` is the unaliased table, so a caller that
 * aliases `pageViews` breaks it, like `automationClassFilterForDay`.
 */
function popularPopulation(since: string, now: Date): SQL {
  const firstDay = since.slice(0, 10);
  const lastDay = new Date(now.getTime() + DAY_MS).toISOString().slice(0, 10);
  return sql`${pageViews.id} in (
    with recursive popular_days(day) as (
      select ${firstDay}
      union all
      select date(day, '+1 day') from popular_days where day < ${lastDay}
    )
    select pvc.page_view_id from ${pageViewClassifications} as pvc
     where pvc.view_day in (select day from popular_days)
       and pvc.classifier_version = ${TRAFFIC_CLASSIFIER_VERSION}
       and pvc.class in (${POPULAR_CLASSES[0]}, ${POPULAR_CLASSES[1]})
  )`;
}

// ---------------------------------------------------------------------------
// Per-key compute functions (pure; exported for unit tests). A function returns
// `null` to signal "skip this key" (e.g. an empty DB has no most-integrated
// product) — no `home.*` value schema accepts `null`, so the sentinel is
// unambiguous. Scalar/array keys always return a value (a number / `[]`).
// ---------------------------------------------------------------------------

/**
 * The home page's headline integrations number — and, since AECI-721, a count over
 * TWO tables (`STAGE_1_5_SPEC.md` §13.5, sites 8a–8d).
 *
 * The delivered tier spans `integrations` and `connector_evidenced_pairs`, so a
 * bare `count(integrations)` would drop 19 production edges on migration day and
 * announce a smaller catalogue than the one we had the day before — a headline
 * number falling for a reason no reader could discover and no press release could
 * explain. Both tables, always.
 */
export async function computeTotalIntegrations(db: Db): Promise<number> {
  // Live rows only, in both tables (AECI-1010, AECI-1091). The subtraction form reads
  // about one row per edge; the `NOT EXISTS` form read six (AECI-2393).
  const [direct, evidenced] = await Promise.all([
    countLiveIntegrations(db),
    countLiveEvidencedPairs(db),
  ]);
  return direct + evidenced;
}

export async function computeIntegrationsAdded30d(db: Db, now: Date): Promise<number> {
  const since = sinceIso(now, 30);
  const [row] = await db
    .select({ value: count() })
    .from(integrations)
    .where(and(gte(integrations.createdAt, since), liveIntegrationWhere));
  // `created_at` on a migrated row is the ORIGINAL edge's timestamp, carried over
  // by the migration rather than stamped at move time — so this window keeps
  // measuring when the integration was catalogued, never when we reorganised our
  // own storage. A migration must not read as a burst of new integrations.
  const [evidenced] = await db
    .select({ value: count() })
    .from(connectorEvidencedPairs)
    .where(and(gte(connectorEvidencedPairs.createdAt, since), liveEvidencedPairWhere));
  return (row?.value ?? 0) + (evidenced?.value ?? 0);
}

/** Coverage counts for the home credibility strip (AECI-271). Products and
 *  vendors apply no filter — same convention as `computeTotalIntegrations` and
 *  the public list endpoints (the DB only holds promoted rows; the promote
 *  pipeline is the gate). */
export async function computeTotalProducts(db: Db): Promise<number> {
  // AECI-1238: a hidden listing counts nowhere public.
  const [row] = await db.select({ value: count() }).from(products).where(visibleProductWhere);
  return row?.value ?? 0;
}

export async function computeTotalVendors(db: Db): Promise<number> {
  const [row] = await db.select({ value: count() }).from(vendors).where(visibleVendorWhere);
  return row?.value ?? 0;
}

/** Unlike products/vendors/integrations, reviews ARE filtered: only `approved`
 *  reviews count (the canonical `COUNTED_REVIEW_STATUS`), matching the public
 *  review APIs and the denormalized `products.review_count`. */
export async function computeTotalReviews(db: Db): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(reviews)
    // AECI-1238: a hidden product's reviews leave the public totals with it.
    .where(and(eq(reviews.status, COUNTED_REVIEW_STATUS), noHiddenEndpointOn([reviews.productId])));
  return row?.value ?? 0;
}

/** Distinct contributing firms among **approved** reviews (AECI-284). The
 *  free-text `reviewer_firm` is normalized `lower(trim(...))` so case/whitespace
 *  variants collapse to one firm; blank/whitespace-only firms are excluded by the
 *  `trim(...) <> ''` filter, and null firms by `isNotNull` (and `COUNT(DISTINCT)`
 *  ignores nulls anyway). Like `total_reviews`, only `approved` rows count. Feeds
 *  the home credibility strip's suppressed-until-meaningful firms metric. */
export async function computeTotalContributingFirms(db: Db): Promise<number> {
  const [row] = await db
    .select({ value: countDistinct(sql`lower(trim(${reviews.reviewerFirm}))`) })
    .from(reviews)
    .where(
      and(
        eq(reviews.status, COUNTED_REVIEW_STATUS),
        noHiddenEndpointOn([reviews.productId]),
        isNotNull(reviews.reviewerFirm),
        ne(sql`trim(${reviews.reviewerFirm})`, ''),
      ),
    );
  return row?.value ?? 0;
}

/** The "most integrated" eligibility: visible, and not a connector (AECI-1087, below).
 *  Exported so the plan-change evidence (AECI-1621) reads the same set. */
export const mostIntegratedWhere: SQL = and(
  ne(products.productRole, 'connector'),
  visibleProductWhere,
) as SQL;

/** The "most integrated" order. Exported for the same reason as the `where`. */
export const mostIntegratedOrderBy: SQL[] = [
  desc(products.integrationCount),
  textAsc(products.name),
  asc(products.id),
];

export async function computeMostIntegratedProduct(db: Db): Promise<MostIntegratedProduct | null> {
  // Ordering is delegated to the DB: highest `integration_count` wins, then name
  // ascending, then `id`. The name term is case-insensitive (AECI-825), which
  // makes the `id` term load-bearing rather than decorative: this is a
  // `findFirst`, so a NOCASE tie with no tiebreaker would let the home page's
  // headline product flip between two rows on identical data.
  //
  // AECI-1087: connector-role products are not eligible. Their
  // `integration_count` includes every evidenced pair they power (§13.5 option
  // B), so an iPaaS would top this stat by reach, not by delivered integrations.
  // `hybrid` stays eligible: §13.6 treats it as an endpoint product. The count
  // itself is unchanged; only this one product ranking filters on role.
  const row = await db.query.products.findFirst({
    columns: { id: true, name: true, slug: true, logoUrl: true, integrationCount: true },
    where: mostIntegratedWhere,
    // AECI-1618: a home-page logo shows only while the listing is claimed.
    extras: claimedProductExtra,
    orderBy: mostIntegratedOrderBy,
  });
  if (!row) return null;
  return {
    product: toProductLink(row),
    integration_count: row.integrationCount,
  };
}

type CategoryRefRow = { id: string; name: string; slug: string };

export async function computeMostActiveCategory(db: Db): Promise<MostActiveCategory | null> {
  // Both endpoints' category-id edges per integration (the source + target
  // products' category joins), hydrated via the relational query builder.
  //
  // TWO tables (AECI-721 / §13.5): a delivered edge counts toward its endpoints'
  // categories whichever table holds it. The evidenced arm reads `productA`/
  // `productB` — the canonical slots — because the CATEGORY union below is
  // orientation-independent, so re-orienting the pair first would buy nothing.
  // The connector's own categories are deliberately NOT folded in: this metric
  // asks "which category has the most integration activity", and attributing an
  // ERP↔PM edge to the connector's category as well would let one iPaaS's
  // classification dominate the answer.
  const [directEdges, evidencedEdges] = await Promise.all([
    db.query.integrations.findMany({
      columns: { id: true },
      where: liveIntegrationWhere,
      with: {
        sourceProduct: {
          columns: {},
          with: { productCategories: { columns: { categoryId: true } } },
        },
        targetProduct: {
          columns: {},
          with: { productCategories: { columns: { categoryId: true } } },
        },
      },
    }),
    db.query.connectorEvidencedPairs.findMany({
      columns: { id: true },
      where: liveEvidencedPairWhere,
      with: {
        productA: { columns: {}, with: { productCategories: { columns: { categoryId: true } } } },
        productB: { columns: {}, with: { productCategories: { columns: { categoryId: true } } } },
      },
    }),
  ]);
  const edges = [
    ...directEdges.map((e) => ({
      a: e.sourceProduct.productCategories,
      b: e.targetProduct.productCategories,
    })),
    ...evidencedEdges.map((e) => ({
      a: e.productA.productCategories,
      b: e.productB.productCategories,
    })),
  ];
  if (edges.length === 0) return null;

  // "Integrations in this category" = count of distinct integrations whose
  // source OR target product is in the category. Per integration we take the
  // set-union of both products' category ids so an integration internal to a
  // single category is counted once, not twice.
  const counts = new Map<string, number>();
  for (const edge of edges) {
    const ids = new Set<string>();
    for (const pc of edge.a) ids.add(pc.categoryId);
    for (const pc of edge.b) ids.add(pc.categoryId);
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  if (counts.size === 0) return null;

  const categories: CategoryRefRow[] = await db.query.taxonomyCategories.findMany({
    columns: { id: true, name: true, slug: true },
  });
  const byId = new Map<string, CategoryRefRow>(categories.map((c) => [c.id, c]));

  // Max count wins; alphabetical name tiebreak for determinism.
  let best: { ref: CategoryRefRow; count: number } | null = null;
  for (const [id, count] of counts) {
    const ref = byId.get(id);
    if (!ref) continue; // counted id with no taxonomy row (shouldn't happen) — skip
    if (
      best === null ||
      count > best.count ||
      (count === best.count && compareText(ref.name, best.ref.name) < 0)
    ) {
      best = { ref, count };
    }
  }
  if (best === null) return null;
  return {
    category: { id: best.ref.id, name: best.ref.name, slug: best.ref.slug },
    integration_count: best.count,
  };
}

/**
 * The ids of the most-viewed products since `since`, in rank order: the page-view
 * half of `trending_products` (7 days, `HUMAN`) and `popular_products` (30 days,
 * {@link popularPopulation}). `population` is the key's automation filter;
 * `NOT_INTERNAL`, the pair attribution and the floor are shared. See
 * `computeTrendingProducts` for why each filter is here.
 *
 * No visibility filter: a hidden product still ranks here and is dropped by
 * {@link hydrateRankedProducts}. That keeps the stored ranking valid across a hide
 * and a restore, so the `'catalog'` scope re-hydrates it to exactly what a fresh
 * ranking over the same views would give.
 */
async function topViewedProductIds(
  db: Db,
  since: string,
  limit: number,
  population: SQL | undefined,
): Promise<string[]> {
  const av = productAttributedViews(
    db,
    and(gte(pageViews.createdAt, since), population, NOT_INTERNAL),
  );
  const groups = await db
    .with(av.cte)
    .select({ productId: av.productId, value: count() })
    .from(av.views)
    .groupBy(av.productId)
    .having(sql`count(*) >= ${TRENDING_MIN_VIEWS}`)
    .orderBy(desc(count()), asc(av.productId))
    .limit(limit);
  return groups.map((g) => g.productId).filter((id): id is string => id !== null);
}

/** The catalog half: ranked ids to `ProductListItem`s, in the ranking's order. Reads
 *  `products` only. A hidden or deleted product is dropped, never replaced. */
async function hydrateRankedProducts(db: Db, ids: readonly string[]): Promise<ProductListItem[]> {
  if (ids.length === 0) return []; // no product clears the floor — expected, not a failure
  const rows: RawProductListRow[] = await db.query.products.findMany({
    ...productListConfig,
    // AECI-1238: a hidden product never ranks. Dropped like a deleted one.
    where: and(inArray(products.id, [...ids]), visibleProductWhere),
  });
  const byId = new Map<string, RawProductListRow>(rows.map((r) => [r.id, r]));
  // Reorder to the page-view ranking; drop any id whose product no longer exists.
  return ids
    .map((id) => byId.get(id))
    .filter((r): r is RawProductListRow => r !== undefined)
    .map(toProductListItem);
}

function rankTrendingProductIds(db: Db, now: Date): Promise<string[]> {
  return topViewedProductIds(db, sinceIso(now, TRENDING_WINDOW_DAYS), TRENDING_LIMIT, HUMAN);
}

function rankPopularProductIds(db: Db, now: Date): Promise<string[]> {
  const since = sinceIso(now, POPULAR_WINDOW_DAYS);
  return topViewedProductIds(db, since, POPULAR_LIMIT, popularPopulation(since, now));
}

export async function computeTrendingProducts(db: Db, now: Date): Promise<ProductListItem[]> {
  // Top products by page-view volume in the last `TRENDING_WINDOW_DAYS`, ranked
  // `desc(count())` with `productId` ascending as a deterministic tiebreak. Rows that
  // name no product (non-product paths) are excluded, and the `HAVING` floor drops
  // any product below `TRENDING_MIN_VIEWS` so 1–2-view noise is never called
  // "trending" (AECI-280 / Phase 8.2). Fewer than `TRENDING_LIMIT` clearing the floor
  // → fewer returned; none clearing it → `[]`.
  //
  // `HUMAN` is the digest's own predicate (AECI-582), so the public home and the
  // operator's numbers rank the same population. Crawlers dominate raw page-view
  // volume — on the day this filter landed, 1,121 product views in the trailing
  // 7 days were only 74 human — so counting them ranked products by how hard they
  // were being scraped rather than by what people read.
  //
  // `NOT_INTERNAL` is imported for the same reason, and specifically for its
  // `is_operator` half (§13 D13). `ADMIN_PANEL_SPEC.md` D12 recorded this query as
  // immune to the `/admin/*` exclusion, correctly: an admin-path row carries no
  // `product_id`, and since AECI-929 no pair id either (an `/admin` path never
  // parses as a pair page), so the attribution filter already drops it. That
  // reasoning does NOT extend
  // to an operator SESSION, which lands on `/products/:slug` and carries the FK like
  // any other view. Without this the operator re-checking one product a few times
  // would rank it on the PUBLIC home page — `TRENDING_MIN_VIEWS` is 3, against a
  // human population of roughly 2,100 all-time views, so the floor is no protection.
  //
  // Since AECI-929 (§13 D25) a view of an integration pair page counts for BOTH of
  // its endpoint products, through `productAttributedViews`. The tiebreak is the
  // attributed id, still ascending BINARY.
  return hydrateRankedProducts(db, await rankTrendingProductIds(db, now));
}

/**
 * The home hero's "Most viewed" row (AECI-1572): the five most-viewed products over
 * the last `POPULAR_WINDOW_DAYS`. Same floor, operator exclusion and pair
 * attribution as trending (`NOT_INTERNAL`, pair views count for both endpoints,
 * `TRENDING_MIN_VIEWS`). The population differs (AECI-1586): views the nightly
 * traffic classifier placed in {@link POPULAR_CLASSES} ({@link popularPopulation}) at the current version,
 * not the write-time `HUMAN` flag, which admits suspected automation and every
 * crawler the UA and ASN rules miss.
 *
 * One-day lag: a view is classified at 00:45 the next UTC day, so today's views
 * have no row yet and are not counted. On a 30-day window that is harmless.
 *
 * A version bump is different. No day in the window has a row at the new version
 * until the nightly run or a backfill writes one, so the key falls to `[]` at the
 * next recompute and refills one day at a time. Backfill the window with the bump
 * (`docs/runbooks/alerts.md`, "Backfill traffic classifications").
 *
 * Ranked by the daily cron only (AECI-2379). A catalog write re-hydrates the stored
 * ranking. `[]` sends the row to its category fallback.
 */
export async function computePopularProducts(db: Db, now: Date): Promise<ProductListItem[]> {
  return hydrateRankedProducts(db, await rankPopularProductIds(db, now));
}

export async function computeRecentlyAddedProducts(db: Db, now: Date): Promise<ProductListItem[]> {
  const rows: RawProductListRow[] = await db.query.products.findMany({
    ...productListConfig,
    where: and(gte(products.createdAt, sinceIso(now, 30)), visibleProductWhere),
    orderBy: [desc(products.createdAt)],
    limit: 10,
  });
  return rows.map(toProductListItem);
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/** The `home.*` subset of `StatsCacheKey` this job writes (the `*_counts` keys
 *  are deferred — see the module header). */
const HOME_STAT_KEYS = [
  'home.total_integrations',
  'home.integrations_added_30d',
  'home.total_products',
  'home.total_vendors',
  'home.total_reviews',
  'home.total_contributing_firms',
  'home.most_integrated_product',
  'home.most_active_category',
  'home.trending_products',
  'home.popular_products',
  'home.recently_added_products',
] as const satisfies readonly StatsCacheKey[];

export type HomeStatsKey = (typeof HOME_STAT_KEYS)[number];

/**
 * `stats_cache` keys this job once wrote and no longer does. `runHomeStats` deletes
 * their rows, so no stale value outlives the key. `home.recent_integrations`
 * (AECI-1238): unrendered since AECI-1573, and it carried a hideable
 * `mechanism_name`.
 */
export const RETIRED_HOME_STAT_KEYS = ['home.recent_integrations'] as const;

/**
 * What a run recomputes (AECI-2379).
 *
 * - `'all'`: every key from scratch, the two page-view rankings included. The daily
 *   cron and a manual run of the `stats` job.
 * - `'catalog'`: what a catalog write can change. Reads no `page_views`: the two
 *   view-ranked keys re-hydrate the ranking the last `'all'` run stored. The
 *   debounced refresh after a promote or a listing hide.
 */
export type HomeStatsScope = 'all' | 'catalog';

/** The two keys built from a page-view ranking. */
type ViewRankedKey = 'home.trending_products' | 'home.popular_products';

/**
 * `stats_cache` bookkeeping rows: each view-ranked key's ranked product ids, BEFORE
 * the visibility filter, as the last `'all'` run computed them. Value `{ ids }`.
 * Not `home.*` values, so `HOME_STATS_KEY_PATTERN` readers never see them. The
 * stale-row data-quality check does: only the daily cron writes them, so a row past
 * 48 hours means the ranking stopped moving, which the `home.*` rows no longer show
 * once a catalog write has re-hydrated them.
 */
export const HOME_STATS_VIEW_RANKING_KEYS: Record<ViewRankedKey, string> = {
  'home.trending_products': 'home_stats_ranking_trending',
  'home.popular_products': 'home_stats_ranking_popular',
};

const StoredRankingSchema = z.object({ ids: z.array(z.string()).max(5) });

/**
 * The ranked ids for a view-ranked key. `'all'` ranks and stores. `'catalog'` reads
 * the stored row, and ranks and stores only when there is no usable row (the first
 * refresh after AECI-2379 deploys, before the 07:00 cron has run). Throws to the
 * caller's per-key catch, like any compute.
 */
async function viewRanking(
  db: Db,
  key: ViewRankedKey,
  now: Date,
  scope: HomeStatsScope,
  rank: () => Promise<string[]>,
): Promise<string[]> {
  const rowKey = HOME_STATS_VIEW_RANKING_KEYS[key];
  if (scope === 'catalog') {
    const row = await db.query.statsCache.findFirst({ where: eq(statsCache.key, rowKey) });
    const stored = StoredRankingSchema.safeParse(row?.value);
    if (stored.success) return stored.data.ids;
  }
  const ids = await rank();
  const value = { ids };
  await db
    .insert(statsCache)
    .values({ key: rowKey, value, computedAt: now.toISOString() })
    .onConflictDoUpdate({ target: statsCache.key, set: { value, computedAt: now.toISOString() } });
  return ids;
}

/** Returns the value to validate + cache, or `null` to skip the key. */
type StatCompute = (db: Db, now: Date, scope: HomeStatsScope) => Promise<unknown>;

/** One compute fn per key. Typed `Record<HomeStatsKey, …>` so a key added to
 *  `HOME_STAT_KEYS` without a producer (or vice-versa) is a compile error;
 *  `HOME_STAT_KEYS` drives the deterministic write order in `runHomeStats`. */
const PRODUCERS: Record<HomeStatsKey, StatCompute> = {
  'home.total_integrations': (db) => computeTotalIntegrations(db),
  'home.integrations_added_30d': (db, now) => computeIntegrationsAdded30d(db, now),
  'home.total_products': (db) => computeTotalProducts(db),
  'home.total_vendors': (db) => computeTotalVendors(db),
  'home.total_reviews': (db) => computeTotalReviews(db),
  'home.total_contributing_firms': (db) => computeTotalContributingFirms(db),
  'home.most_integrated_product': (db) => computeMostIntegratedProduct(db),
  'home.most_active_category': (db) => computeMostActiveCategory(db),
  'home.trending_products': async (db, now, scope) =>
    hydrateRankedProducts(
      db,
      await viewRanking(db, 'home.trending_products', now, scope, () =>
        rankTrendingProductIds(db, now),
      ),
    ),
  'home.popular_products': async (db, now, scope) =>
    hydrateRankedProducts(
      db,
      await viewRanking(db, 'home.popular_products', now, scope, () =>
        rankPopularProductIds(db, now),
      ),
    ),
  'home.recently_added_products': (db, now) => computeRecentlyAddedProducts(db, now),
};

export type HomeStatKeyStatus = 'written' | 'skipped' | 'failed';

export type HomeStatKeyOutcome = {
  key: HomeStatsKey;
  status: HomeStatKeyStatus;
  /** Wall-clock ms for this key's compute → validate → upsert. The caller emits
   *  it as the per-key `aeci.stats.compute.key.duration_ms` distribution (AECI-180
   *  / 4.5 observability). */
  durationMs: number;
  /** Present on `failed` — a compute throw, or the Zod validation message. */
  error?: string;
};

export type HomeStatsResult = { keys: HomeStatKeyOutcome[] };

/** `stats_cache` key: when the last debounced home-stats refresh STARTED
 *  (AECI-1509, written by `lib/home-stats-refresh.ts`). Bookkeeping, not a
 *  `home.*` value: the freshness reads scope to `home.%` and the stale-row
 *  data-quality check skips it, because it only moves when a promote does. */
export const HOME_STATS_REFRESHED_KEY = 'home_stats_refreshed_at';
/** The debounce watermark rows, for the readers that must skip them. */
export const HOME_STATS_WATERMARK_KEYS = [HOME_STATS_REFRESHED_KEY];
/** `LIKE` pattern matching only the `home.*` value rows. */
export const HOME_STATS_KEY_PATTERN = 'home.%';

/** Upsert one cached key (mirrors `writeWatermark` in `algolia-sync.ts`): the
 *  row is the key, `value` the json, `computedAt` advanced on every write. */
async function upsertStat(db: Db, key: StatsCacheKey, value: unknown, now: Date): Promise<void> {
  await db
    .insert(statsCache)
    .values({ key, value, computedAt: now.toISOString() })
    .onConflictDoUpdate({
      target: statsCache.key,
      set: { value, computedAt: now.toISOString() },
    });
}

/** Compute → validate → upsert one key. Never throws — a compute throw or a
 *  value that fails its `statsCacheValueSchemas` check returns `failed` so the
 *  caller can keep going. Timing is the caller's concern (it wraps this call). */
async function computeOneKey(
  db: Db,
  key: HomeStatsKey,
  now: Date,
  scope: HomeStatsScope,
): Promise<Pick<HomeStatKeyOutcome, 'status' | 'error'>> {
  try {
    const value = await PRODUCERS[key](db, now, scope);
    if (value === null || value === undefined) {
      return { status: 'skipped' };
    }
    const parsed = statsCacheValueSchemas[key].safeParse(value);
    if (!parsed.success) {
      return { status: 'failed', error: `validation failed: ${parsed.error.message}` };
    }
    await upsertStat(db, key, parsed.data, now);
    return { status: 'written' };
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Compute → validate → upsert each `home.*` key. Each key runs inside its own
 * try/catch so a single failing key (a compute throw, or a value that fails its
 * `statsCacheValueSchemas` check) is recorded as `failed` and the remaining keys
 * still write. Never throws — the orchestration returns a per-key outcome list
 * (with per-key wall-clock `durationMs`) the caller turns into Datadog
 * logs/metrics (4.5 / AECI-180). `scope` is {@link HomeStatsScope}: the same
 * eleven keys either way, and only `'all'` reads `page_views`.
 */
export async function runHomeStats(
  db: Db,
  now: Date,
  scope: HomeStatsScope = 'all',
): Promise<HomeStatsResult> {
  // A retired key's row would hold its last value for good and trip
  // `stale_stats_cache` 48 h later. A failed delete is retried on the next run.
  try {
    await db.delete(statsCache).where(inArray(statsCache.key, [...RETIRED_HOME_STAT_KEYS]));
  } catch {
    // Never throws (see above): the live keys still write.
  }
  const keys: HomeStatKeyOutcome[] = [];
  for (const key of HOME_STAT_KEYS) {
    const startedAt = Date.now();
    const outcome = await computeOneKey(db, key, now, scope);
    keys.push({ key, durationMs: Date.now() - startedAt, ...outcome });
  }
  return { keys };
}
