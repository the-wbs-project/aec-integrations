/**
 * The Google per-page reads of the vendor Performance report (AECI-940,
 * `docs/VENDOR_PERFORMANCE_SPEC.md` §6, §4.4 "As built, the search section"). Called by
 * `vendor-performance.ts`, which owns the scope, the public-site rules and the notes.
 *
 * ─── What a figure is ───────────────────────────────────────────────────────
 *
 * Every figure sums `search_console_daily` rows of the vendor's pages: its profile, its
 * products, and every integration page naming one of its products. CTR is summed clicks
 * over summed impressions. Position is weighted by impressions. An average of the
 * stored daily rates would let a day with one impression count as much as one with a
 * thousand. An integration page of two owned products is one row, so it counts once.
 *
 * ─── Unknown is not zero (§2.3 rule 7) ──────────────────────────────────────
 *
 * `search_console_pulls` holds one row per day whose pull completed. A day in it with no
 * rows for this vendor is a true zero. A day not in it is unavailable: `waiting` when it
 * is newer than the newest stored day, `missing` when it is older than that, and
 * `before_collection` before the first stored day. The previous period is compared only
 * when every day of both windows is stored.
 *
 * Google's day is Pacific time and the report's is UTC. They are matched by date.
 *
 * ─── Cost ───────────────────────────────────────────────────────────────────
 *
 * The rows are a `UNION` of index seeks, one per entity column, on the partial indexes
 * of migration `0161` (`search_console_daily_{vendor,product,pair_a,pair_b}_idx`), each
 * on its id and the day range. The ids are one JSON array through `json_each`, so the
 * parameter count is fixed. The union is materialized once and both groupings read it,
 * so a report reads each of the vendor's rows once from the index and once from the
 * table. The Worker receives one row per day and one per URL. The ledger is a
 * primary-key range. `vendor-performance-search.spec.ts` pins the plans.
 */

import {
  SEARCH_PHRASES_PER_WINDOW,
  SEARCH_PHRASE_WINDOWS_MAX,
  type SearchCoverage,
  type SearchFigures,
  type SearchPhrase,
  type SearchPhrases,
  type SearchSeriesEntry,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import { and, desc, eq, gte, lte, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  searchConsolePulls,
  searchConsoleWindowPulls,
  type SearchConsoleTopQuery,
} from '../db/schema';
import { shiftDay } from './admin-analytics';
import { daysInWindow } from './admin-classification';
import { readSearchConsoleFreshness, SCP_WINDOW_DAYS } from './search-console-pages';
import { SEARCH_CONSOLE_CANONICAL_HOST } from './search-console-url-entity';

const ENGINE = 'google';
const HOST = SEARCH_CONSOLE_CANONICAL_HOST;

/** Whose pages to read. `vendorId` is null while a product is picked: no profile page. */
export interface SearchScope {
  vendorId: string | null;
  productIds: readonly string[];
}

export interface SearchWindow {
  from: string;
  to: string;
  days: number;
  prevFrom: string;
  prevTo: string;
}

/** One URL's figures over the window, with the ids its address resolved to. */
export interface SearchUrlFigures extends SearchFigures {
  url: string;
  productId: string | null;
  vendorId: string | null;
  pairA: string | null;
  pairB: string | null;
}

/** What the report knows about Google for one request, or why it knows nothing. */
export type SearchFacts =
  | { connected: false }
  | {
      connected: true;
      lastPulledAt: string;
      stale: boolean;
      totals: SearchFigures | null;
      previous: SearchFigures | null;
      series: SearchSeriesEntry[];
      coverage: SearchCoverage;
      pages: SearchUrlFigures[];
    };

// ─── The entity union ─────────────────────────────────────────────────────────

/**
 * One arm per entity column, each an index seek on `(column, day column)`. `UNION`, not
 * `UNION ALL`: an integration page of two owned products matches two arms. `columns`
 * must hold the table's key for that to remove only true duplicates.
 *
 * The unary `+` keeps `engine` and `host` out of index choice. Without it SQLite reads
 * the phrase rows through the primary key on those two columns, which every row of the
 * table shares.
 */
function entityUnion(
  table: SQL,
  dayColumn: SQL,
  columns: SQL,
  scope: SearchScope,
  from: string,
  to: string,
): SQL {
  const ids = JSON.stringify(scope.productIds);
  const arm = (match: SQL) =>
    sql`select ${columns} from ${table} where ${match} and ${dayColumn} >= ${from} and ${dayColumn} <= ${to} and +engine = ${ENGINE} and +host = ${HOST}`;
  const inIds = sql`in (select value from json_each(${ids}))`;
  const arms = [
    arm(sql`product_id ${inIds}`),
    arm(sql`pair_product_a_id ${inIds}`),
    arm(sql`pair_product_b_id ${inIds}`),
  ];
  if (scope.vendorId !== null) arms.unshift(arm(sql`vendor_id = ${scope.vendorId}`));
  return sql.join(arms, sql` union `);
}

interface FigureRow {
  kind: 'day' | 'url';
  key: string;
  product_id: string | null;
  vendor_id: string | null;
  pair_a: string | null;
  pair_b: string | null;
  impressions: number;
  clicks: number;
  /** Impressions of the rows that carry a position, and their weighted sum. */
  weight: number;
  weighted: number;
}

/**
 * The vendor's figures by day over `[from, to]` and by URL from `pagesFrom`. The URL
 * half keeps only days with a completed pull, so the pages add up to the totals.
 * Exported so the spec can pin its plan.
 */
export function searchFiguresQuery(
  scope: SearchScope,
  from: string,
  to: string,
  pagesFrom: string,
): SQL {
  const union = entityUnion(
    sql`search_console_daily`,
    sql`day`,
    sql`day, url, product_id, vendor_id, pair_product_a_id, pair_product_b_id, impressions, clicks, position`,
    scope,
    from,
    to,
  );
  const sums = sql`sum(impressions) as impressions, sum(clicks) as clicks, sum(case when position is null then 0 else impressions end) as weight, sum(coalesce(position, 0) * impressions) as weighted`;
  return sql`with e as materialized (${union})
    select 'day' as kind, day as key, null as product_id, null as vendor_id, null as pair_a, null as pair_b, ${sums} from e group by day
    union all
    select 'url' as kind, url as key, max(product_id) as product_id, max(vendor_id) as vendor_id, max(pair_product_a_id) as pair_a, max(pair_product_b_id) as pair_b, ${sums} from e
    where day >= ${pagesFrom} and day in (select day from search_console_pulls where engine = ${ENGINE} and host = ${HOST} and day >= ${pagesFrom} and day <= ${to})
    group by url`;
}

// ─── Figures ──────────────────────────────────────────────────────────────────

interface Sums {
  impressions: number;
  clicks: number;
  weight: number;
  weighted: number;
}

const ZERO: Sums = { impressions: 0, clicks: 0, weight: 0, weighted: 0 };

function addSums(a: Sums, b: Sums): Sums {
  return {
    impressions: a.impressions + b.impressions,
    clicks: a.clicks + b.clicks,
    weight: a.weight + b.weight,
    weighted: a.weighted + b.weighted,
  };
}

function figures(s: Sums): SearchFigures {
  return {
    impressions: s.impressions,
    clicks: s.clicks,
    // Google counts a click only beside an impression, so the rate never passes 1. The
    // clamp keeps one odd stored row from failing the whole report.
    ctr: s.impressions > 0 ? Math.min(1, s.clicks / s.impressions) : null,
    position: s.weight > 0 ? s.weighted / s.weight : null,
  };
}

/** The ledger rows of the span, and the first and last stored day overall. */
export function searchLedgerQuery(db: Db, from: string, to: string) {
  return db
    .select({ day: searchConsolePulls.day, truncated: searchConsolePulls.truncated })
    .from(searchConsolePulls)
    .where(
      and(
        eq(searchConsolePulls.engine, ENGINE),
        eq(searchConsolePulls.host, HOST),
        gte(searchConsolePulls.day, from),
        lte(searchConsolePulls.day, to),
      ),
    );
}

async function readLedgerEnds(db: Db): Promise<{ first: string | null; last: string | null }> {
  const end = (fn: SQL) =>
    sql<
      string | null
    >`(select ${fn} from search_console_pulls where engine = ${ENGINE} and host = ${HOST})`;
  const row = await db
    .select({ first: end(sql`min(day)`), last: end(sql`max(day)`) })
    .from(sql`(select 1)`)
    .get();
  return { first: row?.first ?? null, last: row?.last ?? null };
}

/** Google's figures for the scope over the window and its previous period. */
export async function readSearchFacts(
  db: Db,
  scope: SearchScope,
  w: SearchWindow,
  now: Date,
): Promise<SearchFacts> {
  const [freshness, ends] = await Promise.all([
    readSearchConsoleFreshness(db, ENGINE, now),
    readLedgerEnds(db),
  ]);
  if (freshness.fetchedAt === null || ends.first === null || ends.last === null) {
    return { connected: false };
  }
  const { first, last } = ends;
  const [ledger, rows] = await Promise.all([
    searchLedgerQuery(db, w.prevFrom, w.to),
    db.all<FigureRow>(searchFiguresQuery(scope, w.prevFrom, w.to, w.from)),
  ]);

  const pulled = new Map(ledger.map((r) => [r.day, r.truncated]));
  const perDay = new Map<string, Sums>();
  const pages: SearchUrlFigures[] = [];
  for (const r of rows) {
    const s: Sums = {
      impressions: Number(r.impressions),
      clicks: Number(r.clicks),
      weight: Number(r.weight),
      weighted: Number(r.weighted),
    };
    if (r.kind === 'day') perDay.set(r.key, s);
    else {
      pages.push({
        url: r.key,
        productId: r.product_id,
        vendorId: r.vendor_id,
        pairA: r.pair_a,
        pairB: r.pair_b,
        ...figures(s),
      });
    }
  }

  // A day's rows are written before its ledger row, so a day with rows and no ledger row
  // is an unfinished pull: unavailable, and out of the totals.
  const stored = (from: string, to: string) =>
    daysInWindow(from, to).filter((day) => pulled.has(day));
  const sumOf = (days: readonly string[]) =>
    days.reduce((a, day) => addSums(a, perDay.get(day) ?? ZERO), ZERO);
  const currentDays = stored(w.from, w.to);
  const previousDays = stored(w.prevFrom, w.prevTo);

  const coverage: SearchCoverage = {
    stored_from: first,
    newest_day: last,
    days_stored: currentDays.length,
    days_waiting: 0,
    days_missing: 0,
    days_before_collection: 0,
    days_truncated: currentDays.filter((day) => pulled.get(day)).length,
    previous_days_stored: previousDays.length,
  };
  const series = daysInWindow(w.from, w.to).map((day): SearchSeriesEntry => {
    if (pulled.has(day)) return { day, ...figures(perDay.get(day) ?? ZERO) };
    if (day > last) {
      coverage.days_waiting += 1;
      return { day, unavailable: true, reason: 'waiting' };
    }
    if (day < first) {
      coverage.days_before_collection += 1;
      return { day, unavailable: true, reason: 'before_collection' };
    }
    coverage.days_missing += 1;
    return { day, unavailable: true, reason: 'missing' };
  });

  const comparable = currentDays.length === w.days && previousDays.length === w.days;
  return {
    connected: true,
    lastPulledAt: new Date(freshness.fetchedAt).toISOString(),
    stale: freshness.note === 'search_console_stale',
    totals: currentDays.length > 0 ? figures(sumOf(currentDays)) : null,
    previous: comparable ? figures(sumOf(previousDays)) : null,
    series,
    coverage,
    pages,
  };
}

// ─── Phrases, operator only ───────────────────────────────────────────────────

/** The stored top queries of the scope's pages for the windows ending in the range. */
export function searchPhrasesQuery(scope: SearchScope, firstEnd: string, lastEnd: string): SQL {
  return entityUnion(
    sql`search_console_query_windows`,
    sql`window_end`,
    sql`url, window_end, top_queries`,
    scope,
    firstEnd,
    lastEnd,
  );
}

/**
 * The top phrases of the stored 28-day windows that overlap the report window, newest
 * first. **Operator only** (ruling X): the caller never runs this in vendor mode, and
 * the response schema refuses the result in a vendor payload.
 *
 * Windows start a week apart, so they overlap: each stands alone and none are added
 * together. Within a window a phrase sums over the vendor's pages. Each page stores its
 * ten best phrases, so a sum can miss a page where the phrase ranked lower.
 */
export async function readSearchPhrases(
  db: Db,
  scope: SearchScope,
  w: SearchWindow,
): Promise<Extract<SearchPhrases, { windows: unknown }>> {
  const overlapping = await db
    .select({ from: searchConsoleWindowPulls.windowStart, to: searchConsoleWindowPulls.windowEnd })
    .from(searchConsoleWindowPulls)
    .where(
      and(
        eq(searchConsoleWindowPulls.engine, ENGINE),
        eq(searchConsoleWindowPulls.host, HOST),
        gte(searchConsoleWindowPulls.windowEnd, w.from),
        lte(searchConsoleWindowPulls.windowEnd, shiftDay(w.to, SCP_WINDOW_DAYS - 1)),
      ),
    )
    .orderBy(desc(searchConsoleWindowPulls.windowEnd));
  const picked = overlapping.slice(0, SEARCH_PHRASE_WINDOWS_MAX);
  if (picked.length === 0) return { windows: [], windows_total: 0 };

  const rows = await db.all<{ url: string; window_end: string; top_queries: string }>(
    searchPhrasesQuery(scope, picked[picked.length - 1]!.to, picked[0]!.to),
  );
  const perWindow = new Map(picked.map((p) => [p.to, new Map<string, Sums & { pages: number }>()]));
  for (const r of rows) {
    const phrases = perWindow.get(r.window_end);
    if (!phrases) continue;
    for (const q of JSON.parse(r.top_queries) as SearchConsoleTopQuery[]) {
      const seen = phrases.get(q.query) ?? { ...ZERO, pages: 0 };
      phrases.set(q.query, {
        ...addSums(seen, {
          impressions: q.impressions,
          clicks: q.clicks,
          weight: q.position == null ? 0 : q.impressions,
          weighted: (q.position ?? 0) * q.impressions,
        }),
        pages: seen.pages + 1,
      });
    }
  }
  return {
    windows: picked.map((p) => ({
      from: p.from,
      to: p.to,
      phrases: [...perWindow.get(p.to)!.entries()]
        .map(
          ([query, s]): SearchPhrase => ({
            query,
            impressions: s.impressions,
            clicks: s.clicks,
            position: figures(s).position,
            pages: s.pages,
          }),
        )
        .sort(
          (a, b) =>
            b.clicks - a.clicks ||
            b.impressions - a.impressions ||
            compareText(a.query, b.query) ||
            (a.query < b.query ? -1 : 1),
        )
        .slice(0, SEARCH_PHRASES_PER_WINDOW),
    })),
    windows_total: overlapping.length,
  };
}
