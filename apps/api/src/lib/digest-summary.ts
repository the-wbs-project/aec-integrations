/**
 * The short summary the 05:00 analytics digest leads with (AECI-2364).
 *
 * Six rows over three rolling windows that end at the last full UTC day, each
 * with the window before it so the email can flag a large change, then the
 * "Needs you" counts. Report-only reads: no audit row, no mutation.
 *
 * Every part reads on its own and fails on its own. A part that throws is null,
 * and the email says that part could not be read rather than printing zeros.
 */

import { and, eq, gte, isNotNull, lt, sql, type SQL } from 'drizzle-orm';
import type { AnySQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';

import type { Db } from '../db/client';
import { listingRequests, pageViews, products, profiles } from '../db/schema';
import { readClassificationSeries } from './admin-classification';
import { readAdminQueueCounts, type AdminQueueCounts } from './admin-queue-counts';
import { ARRIVAL_CF_COVERAGE_MIN, ARRIVAL_NAVIGATION } from './arrival-coverage';
import {
  anyNotComparable,
  COLLECTION_METHOD_CHANGES,
  collectionMethodSeam,
  type CollectionMethodChange,
} from './collection-method-changes';
import { BOT, NOT_INTERNAL_BEFORE_RETRO_JOIN } from './page-view-predicates';

/** The three windows, in days. The order is the column order in the email. */
export const SUMMARY_WINDOWS = [1, 7, 30] as const;
export type SummaryWindow = (typeof SUMMARY_WINDOWS)[number];

/** How long an open listing request waits before the email calls it out. */
export const LISTING_REQUEST_STALE_DAYS = 2;

const DAY_MS = 86_400_000;

/** One figure for one window, and the same-length window just before it. */
export interface WindowCount {
  current: number;
  prior: number;
}

/** One row's three windows. */
export type WindowCounts = Record<SummaryWindow, WindowCount>;

/** One class row's three windows, plus how many days in each were not classified. */
export interface ClassWindowCounts {
  counts: WindowCounts;
  /** Days in the CURRENT window with no classification, per window. */
  unclassifiedDays: Record<SummaryWindow, number>;
  /**
   * Whether the current window can be compared with the prior one, per window.
   * False when a prior day was not classified (it would count as zero) or when
   * the classifier version changes anywhere across the two windows.
   */
  comparable: Record<SummaryWindow, boolean>;
}

export interface DigestSummary {
  /** The last full UTC day, `YYYY-MM-DD`. Every window ends with it. */
  dayLabel: string;
  /** New products (first promote), listing requests, Google crawls, sign-ups. Null when the read failed. */
  counts: {
    newProducts: WindowCounts;
    listingRequests: WindowCounts;
    googleCrawls: WindowCounts;
    newSignUps: WindowCounts;
  } | null;
  /**
   * Per window, whether a §3d collection-method change that makes arrivals not
   * comparable falls inside the current or prior window. The traffic rows
   * (classes and Google crawls) print no arrow across one.
   */
  methodSeam: Record<SummaryWindow, boolean>;
  /**
   * Per window, whether any day in the current or prior period had degraded
   * network telemetry (AECI-869). The classifier's network inputs read nothing
   * on such a day, so the class rows shift and print no arrow. True as well when
   * the coverage read failed, because then comparability is unknown.
   */
  telemetrySeam: Record<SummaryWindow, boolean>;
  /** "Likely people" and "Unclear visitors". Null when the read failed. */
  classes: {
    likelyPeople: ClassWindowCounts;
    unclear: ClassWindowCounts;
  } | null;
  /** Live queue depths at run time. Null when the read failed. */
  queues: (AdminQueueCounts & { openListingRequests: number; staleListingRequests: number }) | null;
}

/** `label` moved by `delta` whole UTC days. */
function shiftDay(label: string, delta: number): string {
  return new Date(Date.parse(`${label}T00:00:00.000Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

function dayStartIso(label: string): string {
  return `${label}T00:00:00.000Z`;
}

/**
 * The ISO bounds of every window: `[start, end)` for the current window and the
 * prior one. `end` is the start of the day after `dayLabel`.
 */
export function summaryBounds(
  dayLabel: string,
): Record<SummaryWindow, { start: string; priorStart: string; end: string }> {
  const end = dayStartIso(shiftDay(dayLabel, 1));
  const out = {} as Record<SummaryWindow, { start: string; priorStart: string; end: string }>;
  for (const w of SUMMARY_WINDOWS) {
    out[w] = {
      start: dayStartIso(shiftDay(dayLabel, 1 - w)),
      priorStart: dayStartIso(shiftDay(dayLabel, 1 - 2 * w)),
      end,
    };
  }
  return out;
}

/**
 * Six conditional sums over one timestamp column in ONE query: the current and
 * prior count for each window. The `where` bounds the scan to the widest prior
 * window, so an index on the column can seek it.
 */
async function windowCounts(
  db: Db,
  table: SQLiteTable,
  column: AnySQLiteColumn,
  dayLabel: string,
  extra?: SQL,
): Promise<WindowCounts> {
  const b = summaryBounds(dayLabel);
  const sum = (from: string, to: string) =>
    sql<number>`coalesce(sum(case when ${column} >= ${from} and ${column} < ${to} then 1 else 0 end), 0)`;
  const [row] = await db
    .select({
      c1: sum(b[1].start, b[1].end),
      p1: sum(b[1].priorStart, b[1].start),
      c7: sum(b[7].start, b[7].end),
      p7: sum(b[7].priorStart, b[7].start),
      c30: sum(b[30].start, b[30].end),
      p30: sum(b[30].priorStart, b[30].start),
    })
    .from(table)
    .where(and(gte(column, b[30].priorStart), lt(column, b[30].end), extra));
  return {
    1: { current: Number(row?.c1 ?? 0), prior: Number(row?.p1 ?? 0) },
    7: { current: Number(row?.c7 ?? 0), prior: Number(row?.p7 ?? 0) },
    30: { current: Number(row?.c30 ?? 0), prior: Number(row?.p30 ?? 0) },
  };
}

async function readCounts(db: Db, dayLabel: string): Promise<DigestSummary['counts']> {
  const [newProducts, listings, googleCrawls, newSignUps] = await Promise.all([
    // `promoted_at` is set once, on the first promote (`schema.ts`). `created_at`
    // would also count a product that was inserted but never shown.
    windowCounts(db, products, products.promotedAt, dayLabel, isNotNull(products.promotedAt)),
    windowCounts(db, listingRequests, listingRequests.createdAt, dayLabel),
    // `Google-InspectionTool` is its own `bot_name` since AECI-2061, so the
    // operator's own Search Console tests are not counted here. The path and flag
    // halves of the internal filter apply. The operator-pair retro-join does not:
    // a Googlebot row cannot carry an operator's browser, and the join is a
    // correlated subquery per row over 60 days.
    windowCounts(
      db,
      pageViews,
      pageViews.createdAt,
      dayLabel,
      and(BOT, eq(pageViews.botName, 'Googlebot'), NOT_INTERNAL_BEFORE_RETRO_JOIN),
    ),
    windowCounts(db, profiles, profiles.createdAt, dayLabel),
  ]);
  return { newProducts, listingRequests: listings, googleCrawls, newSignUps };
}

/**
 * Sums the stored per-day class views into the three windows. A day with no
 * classification adds nothing and is counted in `unclassifiedDays`, so the email
 * can say the figure is short rather than present it as complete.
 */
export function sumClassWindows(
  perDay: ReadonlyMap<string, { version: string; views: Record<string, number> }>,
  dayLabel: string,
  cls: string,
): ClassWindowCounts {
  const counts = {} as WindowCounts;
  const unclassifiedDays = {} as Record<SummaryWindow, number>;
  const comparable = {} as Record<SummaryWindow, boolean>;
  for (const w of SUMMARY_WINDOWS) {
    let current = 0;
    let prior = 0;
    let missing = 0;
    let priorMissing = 0;
    const versions = new Set<string>();
    for (let i = 0; i < 2 * w; i++) {
      const day = perDay.get(shiftDay(dayLabel, -i));
      if (day) versions.add(day.version);
      const n = day?.views[cls] ?? 0;
      if (i < w) {
        current += n;
        if (!day) missing += 1;
      } else {
        prior += n;
        if (!day) priorMissing += 1;
      }
    }
    counts[w] = { current, prior };
    unclassifiedDays[w] = missing;
    comparable[w] = missing === 0 && priorMissing === 0 && versions.size <= 1;
  }
  return { counts, unclassifiedDays, comparable };
}

/**
 * Days per `readClassificationSeries` call. That read binds two parameters per
 * classified day plus the internal-traffic filter's own, and D1 refuses a
 * statement with more than 100 bound parameters. The in-memory test database
 * does not enforce the limit, so the chunk size is the guard.
 */
export const CLASS_SERIES_CHUNK_DAYS = 15;

/** The per-day class views for `[fromDay, toDay]`, read in chunks. */
export async function readClassSeriesChunked(
  db: Db,
  fromDay: string,
  toDay: string,
): Promise<Map<string, { version: string; views: Record<string, number> }>> {
  const perDay = new Map<string, { version: string; views: Record<string, number> }>();
  let start = fromDay;
  while (start <= toDay) {
    const end = shiftDay(start, CLASS_SERIES_CHUNK_DAYS - 1);
    const chunk = await readClassificationSeries(db, {
      fromDay: start,
      toDay: end < toDay ? end : toDay,
    });
    for (const [day, v] of chunk.perDay) perDay.set(day, v);
    start = shiftDay(start, CLASS_SERIES_CHUNK_DAYS);
  }
  return perDay;
}

async function readClasses(db: Db, dayLabel: string): Promise<DigestSummary['classes']> {
  const perDay = await readClassSeriesChunked(db, shiftDay(dayLabel, -(2 * 30 - 1)), dayLabel);
  return {
    likelyPeople: sumClassWindows(perDay, dayLabel, 'browser_with_human_evidence'),
    unclear: sumClassWindows(perDay, dayLabel, 'unresolved'),
  };
}

async function readQueues(db: Db, now: Date): Promise<DigestSummary['queues']> {
  const staleBefore = new Date(now.getTime() - LISTING_REQUEST_STALE_DAYS * DAY_MS).toISOString();
  // Both reads are async functions, so a builder that throws synchronously still
  // becomes a rejection that `Promise.all` handles, never an unhandled one.
  const readListings = async () =>
    db
      .select({
        open: sql<number>`count(*)`,
        stale: sql<number>`coalesce(sum(case when ${listingRequests.createdAt} < ${staleBefore} then 1 else 0 end), 0)`,
      })
      .from(listingRequests)
      .where(eq(listingRequests.status, 'open'));
  const [queues, [listing]] = await Promise.all([readAdminQueueCounts(db), readListings()]);
  return {
    ...queues,
    openListingRequests: Number(listing?.open ?? 0),
    staleListingRequests: Number(listing?.stale ?? 0),
  };
}

async function orNull<T>(read: () => Promise<T>, part: string): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    console.warn(`[analytics-digest] summary part "${part}" could not be read`, err);
    return null;
  }
}

/** Per window, whether a not-comparable §3d change falls inside `[priorStart, end)`. */
export function summaryMethodSeams(
  env: string,
  dayLabel: string,
  changes: readonly CollectionMethodChange[] = COLLECTION_METHOD_CHANGES,
): Record<SummaryWindow, boolean> {
  const b = summaryBounds(dayLabel);
  const out = {} as Record<SummaryWindow, boolean>;
  for (const w of SUMMARY_WINDOWS) {
    out[w] = anyNotComparable(
      collectionMethodSeam(env, { startIso: b[w].priorStart, endIso: b[w].end }, changes),
    );
  }
  return out;
}

/**
 * The UTC days in the 60-day span whose arrivals mostly lacked a network (ASN).
 * Same rule as `arrivalTelemetryDegraded`: at least one arrival and coverage
 * under {@link ARRIVAL_CF_COVERAGE_MIN}. One grouped read.
 */
export async function readDegradedTelemetryDays(db: Db, dayLabel: string): Promise<Set<string>> {
  const b = summaryBounds(dayLabel);
  const day = sql<string>`substr(${pageViews.createdAt}, 1, 10)`;
  const rows = await db
    .select({
      day,
      arrivals: sql<number>`count(*)`,
      withAsn: sql<number>`coalesce(sum(case when ${pageViews.cfAsn} is not null then 1 else 0 end), 0)`,
    })
    .from(pageViews)
    .where(
      and(
        eq(pageViews.navigation, ARRIVAL_NAVIGATION),
        sql`${pageViews.privacySignal} is not 1`,
        gte(pageViews.createdAt, b[30].priorStart),
        lt(pageViews.createdAt, b[30].end),
      ),
    )
    .groupBy(day);
  return new Set(
    rows
      .filter(
        (r) =>
          Number(r.arrivals) > 0 &&
          Number(r.withAsn) / Number(r.arrivals) < ARRIVAL_CF_COVERAGE_MIN,
      )
      .map((r) => r.day),
  );
}

/** Per window, whether a degraded day falls in the current or prior period. Null input means unknown. */
export function summaryTelemetrySeams(
  degraded: ReadonlySet<string> | null,
  dayLabel: string,
): Record<SummaryWindow, boolean> {
  const out = {} as Record<SummaryWindow, boolean>;
  for (const w of SUMMARY_WINDOWS) {
    if (degraded === null) {
      out[w] = true;
      continue;
    }
    let hit = false;
    for (let i = 0; i < 2 * w; i++) if (degraded.has(shiftDay(dayLabel, -i))) hit = true;
    out[w] = hit;
  }
  return out;
}

/** Every read the summary needs. Never throws: a failed part is null. */
export async function collectDigestSummary(
  db: Db,
  dayLabel: string,
  now: Date,
  env = 'development',
): Promise<DigestSummary> {
  const [counts, classes, queues, degraded] = await Promise.all([
    orNull(() => readCounts(db, dayLabel), 'counts'),
    orNull(() => readClasses(db, dayLabel), 'classes'),
    orNull(() => readQueues(db, now), 'queues'),
    orNull(() => readDegradedTelemetryDays(db, dayLabel), 'telemetry'),
  ]);
  return {
    dayLabel,
    methodSeam: summaryMethodSeams(env, dayLabel),
    telemetrySeam: summaryTelemetrySeams(degraded, dayLabel),
    counts,
    classes,
    queues,
  };
}
