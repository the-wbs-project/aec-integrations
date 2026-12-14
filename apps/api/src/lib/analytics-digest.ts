/**
 * Daily operator analytics digest (AECI-526).
 *
 * ─── What the email prints (AECI-2364) ───
 *
 * One table and one list. The table is eight rows over 24h, 7d and 30d rolling
 * windows ending with the reported day (`digest-summary.ts`). The list is
 * "Needs you": open queues and a telemetry outage. The Unresolved-client alert
 * moved to PostHog (AECI-2365, AECI-2390): the job sends {@link unresolvedTopShares}
 * as gauges and the alert `unresolved-client-share` reads them. Everything else
 * below is still COLLECTED, because `/admin/overview`
 * shares the collector and `job_runs.detail` keeps the figures, but the email
 * no longer prints the class breakdown, the three Unresolved lists, the product
 * and source tables or the crawler table. The rest of this header describes
 * the collector.
 *
 * A queue-less daily cron (`scheduled.ts` `runAnalyticsDigestJob`) summarizes the
 * prior UTC day's site activity and emails it to the operator. Two layers, mirroring
 * the §23.1 data-quality digest split (`data-quality.ts` collects, `data-quality-email.ts`
 * formats):
 *
 *   - `collectAnalyticsMetrics(db, window)` — the read-only D1 aggregation.
 *   - `buildAnalyticsDigest(metrics, opts)` — a pure formatter → `{ subject, text, html }`.
 *
 * Human vs. bot (AECI-526 follow-up): the digest's headline and "Most viewed
 * products" exclude known bots (`is_bot IS NOT 1`), and a "Crawler activity"
 * section lists every bot/crawler and its crawl count for the day (`is_bot = 1`,
 * grouped by `bot_name`). The `is_bot` / `bot_name` classification is written at
 * ingest by `lib/bot-classification.ts` (`page_views` route). Rows captured before
 * that column existed have `is_bot = NULL` and read as human until the one-time ASN
 * backfill runs — a safe degradation (matches the pre-split behavior) rather than
 * silently dropping rows.
 *
 * ─── The classes lead (AECI-1346), and are the only population (AECI-1460) ───
 *
 * Since D19 Phase 3 the email opens with the four stored traffic classes
 * ({@link DigestClassification}), read through the same functions
 * `/admin/overview` uses. Phase 4 (AECI-1460) removed the residual that used to
 * sit below them ("requests of unresolved origin"), the `AutomationExclusion`
 * behind it, the AECI-683 referrer floor and the PostHog lines. The swarm and
 * verdict detectors still run, as classifier inputs (`traffic-classifier.ts`).
 *
 * The top products and traffic sources tables filter by the same record:
 * {@link automationClassFilterForDay} drops views classed as automation on the
 * day's latest classifier version. A day with no classes prints them unfiltered,
 * with {@link TABLES_UNCLASSIFIED_NOTE}.
 *
 * The day's top Unresolved clients follow the classes (AECI-1579). They are read
 * by the job through {@link readDigestUnresolvedClients}, outside the collector
 * `/admin/overview` shares, and passed in as an option. The email prints none of
 * them. They feed the gauges and the `job_runs.detail` counts.
 *
 * **{@link arrivalTelemetryDegraded}** (AECI-869) puts a telemetry outage in the
 * subject line and at the top of "Needs you", so a blind day can never look like
 * a quiet one.
 *
 * Internal traffic (AECI-575): every `page_views` read here excludes the
 * operator-only paths in `UNTRACKED_ROUTE_PREFIXES` (`/admin/*`, `/account`). The
 * tracker stopped writing them, but rows captured before that shipped are still
 * in the table and would otherwise keep inflating the headline — on the
 * 2026-08-10 digest day, 67 of 92 "human" views came from the operator's own ISP.
 * Filtering on read as well keeps every pre-fix day comparable with every
 * post-fix one. Unlike the bot split, the exclusion is not surfaced in the email:
 * these were never visitor traffic.
 *
 * Every count is a report-only read (no `audit_log` row, no mutation — `page_views`
 * is analytics, not domain state). The day window is **UTC**: Cloudflare cron is
 * UTC-only / DST-unaware (see `scheduled.ts`), so bucketing the day in UTC avoids a
 * DST off-by-one; the email labels the window as UTC. Sources:
 *   - human page views + top products: `page_views` where `is_bot IS NOT 1`, minus
 *     the operator-only paths (below). Top products also count the integration
 *     pair pages a product is an endpoint of (AECI-929), from 2026-10-09.
 *   - crawler activity: `page_views` where `is_bot = 1`, grouped by `bot_name`.
 *   - new users: `profiles.created_at` (a profile row is created on first sign-in).
 *   - total users: cumulative `COUNT(profiles)`.
 *   - pending moderation: `reviews` where `status='pending'` (a live snapshot).
 */

import { and, asc, count, desc, eq, gte, isNotNull, lt, type SQL } from 'drizzle-orm';

import type { AdminClassificationSummary } from '@aeci/shared';

import type { Db } from '../db/client';
import { pageViews, products, profiles, reviews } from '../db/schema';
import {
  automationClassFilterForDay,
  type AutomationClassFilter,
  type ClassDeltaBlocker,
  readClassificationSeries,
  readClassificationSummary,
  readTopUnresolvedClients,
  readTopUnresolvedIdentities,
  readTopUnresolvedNetworkGroups,
  type ClassificationDay,
  type ClassificationSummaryRead,
  type TopUnresolvedClient,
  type TopUnresolvedIdentity,
  type TopUnresolvedNetworkGroup,
  UNRESOLVED_CLIENT_ALERT_SHARE,
} from './admin-classification';
import { textAsc } from './collation';
import { collectionMethodSeam, type CollectionMethodChange } from './collection-method-changes';
import {
  ARRIVAL_CF_COVERAGE_MIN,
  readArrivalCfCoverage,
  type ArrivalCfCoverage,
} from './arrival-coverage';
import {
  type DigestSummary,
  SUMMARY_WINDOWS,
  WEEKLY_WINDOWS,
  type SummaryWindow,
  type WindowCounts,
} from './digest-summary';
// The population predicates live in their own module (AECI-745) so that BOTH this
// file and `swarm-detection.ts` can import them and neither has to import the other.
import {
  BOT,
  HUMAN,
  NOT_INTERNAL,
  NOT_INTERNAL_BEFORE_RETRO_JOIN,
  OPERATOR_PAIR_MATCH,
} from './page-view-predicates';
import { productAttributedViews } from './product-attributed-views';

/** A single UTC-day window plus the immediately-preceding day (for day-over-day deltas). */
export interface DigestWindow {
  /** Inclusive start of the reported day (ISO 8601, UTC midnight). */
  startIso: string;
  /** Exclusive end of the reported day (== start of "today", UTC midnight). */
  endIso: string;
  /** Inclusive start of the prior day (== `startIso` − 24h) for the delta baseline. */
  priorStartIso: string;
  /** Human label for the reported day, e.g. `2026-07-23` (UTC). */
  dayLabel: string;
}

const DAY = 86_400_000;

/**
 * The window for an arbitrary UTC day, `YYYY-MM-DD`. Factored out of
 * {@link dailyWindows} so the admin panel can report any single day through the
 * exact same window arithmetic the 05:00 email uses — "identical to that day's
 * digest" is an AECI-574 acceptance criterion, and a second copy of this
 * arithmetic is precisely how the two would drift apart.
 */
export function windowsForDay(dayLabel: string): DigestWindow {
  const startDay = Date.parse(`${dayLabel}T00:00:00.000Z`);
  return {
    startIso: new Date(startDay).toISOString(),
    endIso: new Date(startDay + DAY).toISOString(),
    priorStartIso: new Date(startDay - DAY).toISOString(),
    dayLabel,
  };
}

/**
 * The prior *complete* UTC day relative to `now`, plus the day before it (delta
 * baseline). Run at ~05:00 UTC (noon Jakarta), this reports a full, already-closed calendar day —
 * never a partial one. ISO-8601 `text` timestamps sort lexicographically the same as
 * chronologically, so the `gte`/`lt` string range on `created_at` is exact.
 */
export function dailyWindows(now: Date): DigestWindow {
  const startToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return windowsForDay(new Date(startToday - DAY).toISOString().slice(0, 10));
}

/** A product and its human view count in the reported window. */
export interface TopProduct {
  name: string;
  slug: string;
  views: number;
}

/** One bot/crawler and how many page views (crawls) it made in the reported day. */
export interface BotActivity {
  name: string;
  crawls: number;
}

/** A human traffic source (e.g. LinkedIn, Google, Direct) and its view count. */
export interface ReferrerCount {
  source: string;
  views: number;
}

/** A count for the reported day and the day before (for the delta). */
export interface DailyCount {
  day: number;
  prior: number;
}

export interface AnalyticsMetrics {
  /**
   * HUMAN page views (`is_bot IS NOT 1`) in the reported day / prior day. Raw:
   * nothing subtracted. Not printed since AECI-1460; `job_runs.detail` records it
   * as `pageViewsHuman`, the same figure as the `traffic.page_views_human` key.
   */
  pageViews: DailyCount;
  /** Bot/crawler page views (`is_bot = 1`) in the reported day / prior day. */
  botPageViews: DailyCount;
  /** New accounts (profiles created) in the reported day / prior day. */
  newUsers: DailyCount;
  /** Cumulative registered users as of the run. */
  totalUsers: number;
  /** Reviews currently awaiting moderation (a live snapshot, not windowed). */
  pendingModeration: number;
  /** Top products by HUMAN views in the reported day, less classed automation
   *  (AECI-1460; up to 5; empty when none). */
  topProducts: TopProduct[];
  /** HUMAN traffic sources in the reported day (LinkedIn/Google/Direct/…), less
   *  classed automation (AECI-1460), most first. */
  referrers: ReferrerCount[];
  /**
   * True when {@link topProducts} and {@link referrers} are NOT filtered by class
   * (AECI-1460): the reported day has no classification rows, or the read failed.
   * Both surfaces then say so (the email's {@link TABLES_UNCLASSIFIED_NOTE}, the
   * overview's `tables_unclassified` note).
   */
  tablesUnclassified: boolean;
  /** Every bot/crawler active in the reported day, most crawls first. */
  botActivity: BotActivity[];
  /**
   * Human views the operator-pair retro-join removed from the reported day
   * ({@link OPERATOR_PAIR_MATCH}, AECI-683) — i.e. rows a lapsed admin session
   * left unflagged.
   *
   * Reported rather than silently subtracted because, unlike the path and session
   * halves of {@link NOT_INTERNAL}, this half is an inference about identity. The
   * class section prints it on its internal line.
   */
  operatorLeakViews: number;
  /**
   * Whether the reported day's full-document arrivals actually carried network
   * metadata (AECI-868 / AECI-869).
   *
   * This is not a caveat about a number — it is whether the INPUT to half the
   * numbers existed. Every network-based classifier input reads `cf_asn` and
   * treats NULL as *no evidence* rather than as an error, so when the column stops
   * arriving the automation classes quietly shrink. On production that ran for
   * four days and read as a good week.
   *
   * Collected here rather than in either surface because both must say the same
   * thing (AECI-745): the email prints it above the tables and in the subject,
   * and `/admin/overview` prints it in the §13 D15 envelope.
   */
  arrivalCoverage: ArrivalCfCoverage;
  /**
   * The same measurement for the PRIOR day — the delta baseline.
   *
   * Present for one reason: a day-over-day comparison between a measured day and
   * a blind one is not a comparison, and {@link deltaText} has to be able to say
   * so. A blind day over-reports, so the morning after the pipeline breaks reads
   * as growth.
   */
  priorArrivalCoverage: ArrivalCfCoverage;
  /**
   * The stored D19 traffic classes for the reported day and the prior day
   * (AECI-1346, D19 Phase 3). The email leads with them.
   *
   * **Null means the read FAILED**, and the email says the classes could not be
   * read. A day the classifier never ran is not null: it is an object whose
   * `day.summary.classifier_version` is null. Neither state prints zeros.
   */
  classification: DigestClassification | null;
}

/**
 * The classes the digest leads with, read from `page_view_classifications`
 * through the same two functions `/admin/overview` uses (`admin-classification.ts`).
 */
export interface DigestClassification {
  /** The reported day: four class counts with visitors, plus the internal split. */
  day: ClassificationSummaryRead;
  /** The prior day's views per class, or null when the prior day was not classified. */
  prior: ClassificationDay | null;
  /** The D19(c) seam over `[prior day, reported day]`, or null. */
  versionSeam: AdminClassificationSummary['version_seam'];
}

const TOP_PRODUCTS_LIMIT = 5;

/**
 * Is this window's arrival telemetry too sparse for the network-based exclusions
 * to have meant anything (AECI-869)?
 *
 * `arrivals > 0` first, and it is not defensive: {@link readArrivalCfCoverage}
 * returns coverage 1 for an empty window, so the guard is really about intent —
 * a day with no arrivals has nothing to be blind about, and reporting an outage
 * on a quiet night is how a warning stops being read.
 *
 * One predicate, exported, so the email, the panel note and the tile caption
 * cannot end up with three readings of one ratio.
 */
export function arrivalTelemetryDegraded(coverage: ArrivalCfCoverage): boolean {
  return coverage.arrivals > 0 && coverage.coverage < ARRIVAL_CF_COVERAGE_MIN;
}

/**
 * The sentence both renderings of the email print when {@link arrivalTelemetryDegraded}
 * is true, and the panel's `arrival_telemetry_unavailable` note restates.
 *
 * It names the consequence rather than the cause. An operator does not need to
 * know that a cache gateway replaced `request.cf`; they need to know that the
 * exclusions they are reading the output of did not run.
 */
export const ARRIVAL_TELEMETRY_UNAVAILABLE_NOTE =
  'Arrival network telemetry unavailable for this day; network-based exclusions did not run.';

/** `COUNT(*)` of human or bot `page_views` in `[startIso, endIso)`. */
async function countPageViews(
  db: Db,
  startIso: string,
  endIso: string,
  kind: 'human' | 'bot',
): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(pageViews)
    .where(
      and(
        gte(pageViews.createdAt, startIso),
        lt(pageViews.createdAt, endIso),
        kind === 'bot' ? BOT : HUMAN,
        NOT_INTERNAL,
      ),
    );
  return row?.value ?? 0;
}

/** `COUNT(*)` of `profiles` created in `[startIso, endIso)` — new sign-ins. */
async function countNewProfiles(db: Db, startIso: string, endIso: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(profiles)
    .where(and(gte(profiles.createdAt, startIso), lt(profiles.createdAt, endIso)));
  return row?.value ?? 0;
}

/**
 * Top products by HUMAN `page_views` in `[startIso, endIso)`, joined to `products`.
 *
 * A product's views include the integration pair pages it is an endpoint of, so
 * one pair-page view counts for both products (AECI-929, `productAttributedViews`).
 * The caller's predicates run once, inside that helper's CTE, so the class
 * filter's subquery is bound once rather than per attribution column.
 *
 * `classFilter` is {@link automationClassFilterForDay}'s predicate (AECI-1460),
 * or undefined on an unclassified day.
 */
async function topProductsByViews(
  db: Db,
  startIso: string,
  endIso: string,
  classFilter: SQL | undefined,
): Promise<TopProduct[]> {
  const av = productAttributedViews(
    db,
    and(
      gte(pageViews.createdAt, startIso),
      lt(pageViews.createdAt, endIso),
      HUMAN,
      NOT_INTERNAL,
      classFilter,
    ),
  );
  const rows = await db
    .with(av.cte)
    .select({ name: products.name, slug: products.slug, views: count() })
    .from(av.views)
    .innerJoin(products, eq(av.productId, products.id))
    .groupBy(products.id)
    // A count tie reads A to Z, then id, so the cut at the limit is stable
    // (AECI-1243).
    .orderBy(desc(count()), textAsc(products.name), asc(products.id))
    .limit(TOP_PRODUCTS_LIMIT);
  return rows.map((r) => ({ name: r.name, slug: r.slug, views: r.views }));
}

/** HUMAN traffic sources in `[startIso, endIso)`, grouped by `referrer_source`, most
 *  first. Rows captured before the referrer classifier shipped have a NULL
 *  `referrer_source` and are excluded (there's nothing to attribute). `classFilter`
 *  is the same class predicate the product table takes (AECI-1460). */
async function referrerBreakdown(
  db: Db,
  startIso: string,
  endIso: string,
  classFilter: SQL | undefined,
): Promise<ReferrerCount[]> {
  const rows = await db
    .select({ source: pageViews.referrerSource, views: count() })
    .from(pageViews)
    .where(
      and(
        gte(pageViews.createdAt, startIso),
        lt(pageViews.createdAt, endIso),
        HUMAN,
        isNotNull(pageViews.referrerSource),
        NOT_INTERNAL,
        classFilter,
      ),
    )
    .groupBy(pageViews.referrerSource)
    // Count tie: A to Z; the raw column settles a case-only tie (AECI-1243).
    .orderBy(desc(count()), textAsc(pageViews.referrerSource), asc(pageViews.referrerSource));
  return rows.map((r) => ({ source: r.source ?? 'Direct', views: r.views }));
}

/** Every bot/crawler active in `[startIso, endIso)`, grouped by `bot_name`, most
 *  crawls first. A NULL `bot_name` (shouldn't occur for `is_bot = 1`) falls back to
 *  "Other bot" so the grouping stays labelled. */
async function botActivityInWindow(
  db: Db,
  startIso: string,
  endIso: string,
): Promise<BotActivity[]> {
  const rows = await db
    .select({ name: pageViews.botName, crawls: count() })
    .from(pageViews)
    .where(
      and(gte(pageViews.createdAt, startIso), lt(pageViews.createdAt, endIso), BOT, NOT_INTERNAL),
    )
    .groupBy(pageViews.botName)
    // Count tie: A to Z; the raw column settles a case-only tie (AECI-1243).
    .orderBy(desc(count()), textAsc(pageViews.botName), asc(pageViews.botName));
  return rows.map((r) => ({ name: r.name ?? 'Other bot', crawls: r.crawls }));
}

/** `COUNT(*)` of the rows {@link OPERATOR_PAIR_MATCH} removes from the human
 *  population — the positive form of the same expression `NOT_INTERNAL` negates,
 *  so the reported figure and the exclusion cannot drift. */
async function countOperatorLeakViews(db: Db, startIso: string, endIso: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(pageViews)
    .where(
      and(
        gte(pageViews.createdAt, startIso),
        lt(pageViews.createdAt, endIso),
        HUMAN,
        NOT_INTERNAL_BEFORE_RETRO_JOIN,
        OPERATOR_PAIR_MATCH,
      ),
    );
  return row?.value ?? 0;
}

/**
 * Run every read for the digest concurrently. Report-only; never mutates.
 *
 * One read runs first: the tables' class filter for the reported day
 * (AECI-1460), because both table queries take its predicate. Everything else
 * runs in one fan-out. Before AECI-1460 that first read was the swarm detector,
 * about seven reads per day over two days; this is one grouped read.
 */
export async function collectAnalyticsMetrics(
  db: Db,
  window: DigestWindow,
): Promise<AnalyticsMetrics> {
  const tableFilter = await readTableClassFilter(db, window.dayLabel);
  const [
    humanViewsDay,
    humanViewsPrior,
    botViewsDay,
    botViewsPrior,
    newUsersDay,
    newUsersPrior,
    totalUsersRows,
    pendingRows,
    topProducts,
    referrers,
    botActivity,
    operatorLeakViews,
    arrivalCoverage,
    priorArrivalCoverage,
    classification,
  ] = await Promise.all([
    countPageViews(db, window.startIso, window.endIso, 'human'),
    countPageViews(db, window.priorStartIso, window.startIso, 'human'),
    countPageViews(db, window.startIso, window.endIso, 'bot'),
    countPageViews(db, window.priorStartIso, window.startIso, 'bot'),
    countNewProfiles(db, window.startIso, window.endIso),
    countNewProfiles(db, window.priorStartIso, window.startIso),
    db.select({ value: count() }).from(profiles),
    db.select({ value: count() }).from(reviews).where(eq(reviews.status, 'pending')),
    topProductsByViews(db, window.startIso, window.endIso, tableFilter.predicate),
    referrerBreakdown(db, window.startIso, window.endIso, tableFilter.predicate),
    botActivityInWindow(db, window.startIso, window.endIso),
    countOperatorLeakViews(db, window.startIso, window.endIso),
    // AECI-869. Both days: the crawler delta compares them, and a comparison
    // across a telemetry boundary is not one. Two cheap single-row aggregates.
    readArrivalCfCoverage(db, window.startIso, window.endIso),
    readArrivalCfCoverage(db, window.priorStartIso, window.startIso),
    // AECI-1346. The D19 classes, in the same fan-out. Soft: a failure is null.
    readDigestClassification(db, window),
  ]);
  // The summary passes the D15(b) operator-leak figure through to the class
  // section's internal line. It is counted in the same fan-out, so it is attached
  // here.
  if (classification) {
    classification.day.summary.internal_excluded.operator_leak_inferred = operatorLeakViews;
  }
  return {
    pageViews: { day: humanViewsDay, prior: humanViewsPrior },
    botPageViews: { day: botViewsDay, prior: botViewsPrior },
    newUsers: { day: newUsersDay, prior: newUsersPrior },
    totalUsers: totalUsersRows[0]?.value ?? 0,
    pendingModeration: pendingRows[0]?.value ?? 0,
    topProducts,
    referrers,
    tablesUnclassified: tableFilter.unclassified,
    botActivity,
    operatorLeakViews,
    arrivalCoverage,
    priorArrivalCoverage,
    classification,
  };
}

/**
 * The tables' class filter for the reported day (AECI-1460).
 *
 * **Fails soft, to unfiltered.** A failed read returns `unclassified: true`, so
 * the tables print unfiltered with the same note an unclassified day gets.
 * Throwing would take the whole 05:00 email and `/admin/overview` down for a
 * filter on two tables.
 */
async function readTableClassFilter(db: Db, day: string): Promise<AutomationClassFilter> {
  try {
    return await automationClassFilterForDay(db, day);
  } catch (err) {
    console.warn('[analytics-digest] class filter read failed; the tables are unfiltered', err);
    return { predicate: undefined, version: null, unclassified: true };
  }
}

/**
 * The reported day's class summary and the prior day's class views (AECI-1346).
 *
 * Two reads: the day's summary, and a two-day series that yields the prior day
 * and the seam through the same `versionSeamFor` rule the overview uses.
 *
 * **Fails soft.** A failure returns null and the email says the classes could
 * not be read. Throwing would take the whole 05:00 email down for one section.
 */
async function readDigestClassification(
  db: Db,
  window: DigestWindow,
): Promise<DigestClassification | null> {
  const priorDay = window.priorStartIso.slice(0, 10);
  try {
    const [day, series] = await Promise.all([
      readClassificationSummary(db, { fromDay: window.dayLabel, toDay: window.dayLabel }, 0),
      readClassificationSeries(db, { fromDay: priorDay, toDay: window.dayLabel }),
    ]);
    return {
      day,
      prior: series.perDay.get(priorDay) ?? null,
      versionSeam: series.versionSeam,
    };
  } catch (err) {
    console.warn('[analytics-digest] classification read failed; the email omits the classes', err);
    return null;
  }
}

/**
 * The day's top Unresolved clients for the email (AECI-1579).
 *
 * Not in {@link collectAnalyticsMetrics}, because `/admin/overview` shares that
 * collector and does not show this list.
 *
 * **Fails soft.** A failure returns null and the email says the list could not be
 * read. Throwing would take the whole 05:00 email down for one section.
 */
export async function readDigestUnresolvedClients(
  db: Db,
  window: DigestWindow,
): Promise<TopUnresolvedClient[] | null> {
  try {
    return await readTopUnresolvedClients(db, window.dayLabel);
  } catch (err) {
    console.warn('[analytics-digest] unresolved clients read failed', err);
    return null;
  }
}

/**
 * The day's top Unresolved browser identities across every network, for the
 * email (AECI-1644). Fails soft to null, like {@link readDigestUnresolvedClients}.
 */
export async function readDigestUnresolvedIdentities(
  db: Db,
  window: DigestWindow,
): Promise<TopUnresolvedIdentity[] | null> {
  try {
    return await readTopUnresolvedIdentities(db, window.dayLabel);
  } catch (err) {
    console.warn('[analytics-digest] unresolved identities read failed', err);
    return null;
  }
}

/**
 * The day's groups of Unresolved browser identities that share a main network, for
 * the email (AECI-1647). Fails soft to null, like {@link readDigestUnresolvedClients}.
 */
export async function readDigestUnresolvedNetworkGroups(
  db: Db,
  window: DigestWindow,
): Promise<TopUnresolvedNetworkGroup[] | null> {
  try {
    return await readTopUnresolvedNetworkGroups(db, window.dayLabel);
  } catch (err) {
    console.warn('[analytics-digest] unresolved network groups read failed', err);
    return null;
  }
}

// ─── Pure formatter ──────────────────────────────────────────────────────────────

export interface AnalyticsDigestOptions {
  /** Deployment env label for the subject + header (e.g. `production`). */
  env: string;
  /** The reported UTC day, e.g. `2026-07-23` (from `DigestWindow.dayLabel`). */
  dayLabel: string;
  /** When the run completed — rendered into the header. */
  generatedAt: Date;
  /**
   * The day's top Unresolved clients (AECI-1579). **Null means the read FAILED**,
   * and the email says so. An empty list means there were none.
   */
  unresolvedClients: TopUnresolvedClient[] | null;
  /**
   * The day's top Unresolved browser identities, each summed across every network
   * (AECI-1644). **Null means the read FAILED.** An empty list means there were none.
   */
  unresolvedIdentities: TopUnresolvedIdentity[] | null;
  /**
   * The day's groups of browser identities that share a main network (AECI-1647).
   * **Null means the read FAILED.** An empty list means there were none.
   */
  unresolvedNetworkGroups: TopUnresolvedNetworkGroup[] | null;
  /** The table and the queue counts the email prints (AECI-2364). */
  summary: DigestSummary;
  /** The site origin for the admin links, `PUBLIC_SITE_URL`. Relative links when absent. */
  siteUrl?: string;
  // AECI-1460 removed `posthog`, `posthogUnavailable`, `browserStarts` and
  // `browserStartsUnavailable`: the email prints no PostHog figure any more.
}

export interface EmailDigest {
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

/** The arithmetic behind {@link deltaText}, as structured data. */
export interface Delta {
  current: number;
  prior: number;
  /** `current - prior`. */
  diff: number;
  /** Rounded percentage change, or `null` when `prior` is 0 — a percentage
   *  against zero is meaningless, so the digest omits it in exactly that case. */
  pct: number | null;
}

/**
 * Period-over-period delta. Extracted from {@link deltaText} so the admin panel
 * (AECI-574) can return the SAME numbers as structured JSON: the panel must
 * localize its own prose (AGENTS.md's i18n rule is unconditional), but it must
 * not re-derive the semantics — "identical to that day's digest email" is an
 * acceptance criterion, and sharing this function is what makes it true by
 * construction rather than by inspection.
 */
export function computeDelta(c: DailyCount): Delta {
  const diff = c.day - c.prior;
  // `|| 0` normalizes the `-0` that `Math.sign(-1) * 0` produces for a change too
  // small to round to a whole percent — `-0` serializes as `0` but fails a strict
  // `Object.is` assertion, which is exactly the kind of ghost a parity spec should
  // not have to chase.
  const pct =
    c.prior > 0 ? Math.round((Math.abs(diff) / c.prior) * 100) * Math.sign(diff) || 0 : null;
  return { current: c.day, prior: c.prior, diff, pct };
}

/**
 * Why a day-over-day delta prints no arithmetic. `telemetry` is AECI-869's
 * blind-day rule. The other three are AECI-1346's class rules
 * ({@link classDeltaBlocker}), and `method` also covers the crawler delta.
 */
export type NotComparableReason = 'telemetry' | Exclude<ClassDeltaBlocker, 'day_unclassified'>;

/**
 * The §3d collection-method changes for this tier between the start of the prior
 * day and the end of the reported day (AECI-1346). A row there means the two
 * days the deltas compare were counted differently. `env` is the raw `ENV` var.
 */
export function digestMethodSeams(env: string, dayLabel: string): CollectionMethodChange[] {
  const w = windowsForDay(dayLabel);
  return collectionMethodSeam(env, { startIso: w.priorStartIso, endIso: w.endIso });
}

/** One listed client, with its share of the day's traffic. */
interface UnresolvedClientRow extends TopUnresolvedClient {
  /** Null when the client sent no User-Agent header. */
  hashPrefix: string | null;
  share: number;
  aboveLine: boolean;
}

/**
 * Everything the Unresolved clients section prints, computed once for the subject,
 * the text and the HTML (AECI-1579). `omitted` covers a day whose classes are not
 * available: the class section already says why, and there is no denominator.
 */
interface UnresolvedClientsSection {
  state: 'listed' | 'none' | 'unread' | 'omitted';
  /** The day's classified, non-internal views. The denominator of every share. */
  classified: number;
  rows: UnresolvedClientRow[];
}

function unresolvedClientsSection(
  metrics: AnalyticsMetrics,
  opts: AnalyticsDigestOptions,
): UnresolvedClientsSection {
  const c = metrics.classification;
  if (!c?.day.summary.classifier_version) return { state: 'omitted', classified: 0, rows: [] };
  const classified = c.day.classified;
  if (opts.unresolvedClients === null) return { state: 'unread', classified, rows: [] };
  const rows = opts.unresolvedClients.map((client) => {
    const share = classified > 0 ? client.views / classified : 0;
    return {
      ...client,
      hashPrefix: client.userAgentHash?.slice(0, 8) ?? null,
      share,
      aboveLine: share > UNRESOLVED_CLIENT_ALERT_SHARE,
    };
  });
  return { state: rows.length > 0 ? 'listed' : 'none', classified, rows };
}

/** What `job_runs` keeps of the list: counts only, never a hash or an ASN. */
export function unresolvedClientsDetail(
  metrics: AnalyticsMetrics,
  opts: AnalyticsDigestOptions,
): { listed: number; aboveLine: number; topViews: number } | null {
  if (opts.unresolvedClients === null) return null;
  const { rows } = unresolvedClientsSection(metrics, opts);
  return {
    listed: rows.length,
    aboveLine: rows.filter((r) => r.aboveLine).length,
    topViews: rows[0]?.views ?? 0,
  };
}

// ── Unresolved browser identities across networks (AECI-1644) ──

/** One listed browser identity, with its share of the day's traffic. */
interface UnresolvedIdentityRow extends TopUnresolvedIdentity {
  /** The first 8 characters of the hash: the `ops:identify-traffic-client` reference. */
  hashPrefix: string;
  share: number;
  aboveLine: boolean;
}

/**
 * Everything the cross-network section prints, computed once for the subject, the
 * text and the HTML. Same states and same denominator as
 * {@link unresolvedClientsSection}.
 */
interface UnresolvedIdentitiesSection {
  state: 'listed' | 'none' | 'unread' | 'omitted';
  /** The day's classified, non-internal views. The denominator of every share. */
  classified: number;
  rows: UnresolvedIdentityRow[];
}

function unresolvedIdentitiesSection(
  metrics: AnalyticsMetrics,
  opts: AnalyticsDigestOptions,
): UnresolvedIdentitiesSection {
  const c = metrics.classification;
  if (!c?.day.summary.classifier_version) return { state: 'omitted', classified: 0, rows: [] };
  const classified = c.day.classified;
  if (opts.unresolvedIdentities === null) return { state: 'unread', classified, rows: [] };
  const rows = opts.unresolvedIdentities.map((identity) => {
    const share = classified > 0 ? identity.views / classified : 0;
    return {
      ...identity,
      hashPrefix: identity.userAgentHash.slice(0, 8),
      share,
      aboveLine: share > UNRESOLVED_CLIENT_ALERT_SHARE,
    };
  });
  return { state: rows.length > 0 ? 'listed' : 'none', classified, rows };
}

/** What `job_runs` keeps of the list: counts only, never a hash. */
export function unresolvedIdentitiesDetail(
  metrics: AnalyticsMetrics,
  opts: AnalyticsDigestOptions,
): { listed: number; aboveLine: number; topViews: number; topNetworks: number } | null {
  if (opts.unresolvedIdentities === null) return null;
  const { rows } = unresolvedIdentitiesSection(metrics, opts);
  return {
    listed: rows.length,
    aboveLine: rows.filter((r) => r.aboveLine).length,
    topViews: rows[0]?.views ?? 0,
    topNetworks: rows[0]?.networks ?? 0,
  };
}

// ── Several browsers, one main network (AECI-1647) ──

/** One listed group, with its share of the day's traffic. */
interface UnresolvedNetworkGroupRow extends TopUnresolvedNetworkGroup {
  share: number;
  aboveLine: boolean;
}

/**
 * Everything the main-network section prints, computed once for the subject, the
 * text and the HTML. Same states and same denominator as
 * {@link unresolvedIdentitiesSection}.
 */
interface UnresolvedNetworkGroupsSection {
  state: 'listed' | 'none' | 'unread' | 'omitted';
  /** The day's classified, non-internal views. The denominator of every share. */
  classified: number;
  rows: UnresolvedNetworkGroupRow[];
}

function unresolvedNetworkGroupsSection(
  metrics: AnalyticsMetrics,
  opts: AnalyticsDigestOptions,
): UnresolvedNetworkGroupsSection {
  const c = metrics.classification;
  if (!c?.day.summary.classifier_version) return { state: 'omitted', classified: 0, rows: [] };
  const classified = c.day.classified;
  if (opts.unresolvedNetworkGroups === null) return { state: 'unread', classified, rows: [] };
  const rows = opts.unresolvedNetworkGroups.map((group) => {
    const share = classified > 0 ? group.views / classified : 0;
    return { ...group, share, aboveLine: share > UNRESOLVED_CLIENT_ALERT_SHARE };
  });
  return { state: rows.length > 0 ? 'listed' : 'none', classified, rows };
}

/** What `job_runs` keeps of the list: counts only, never a hash or a network. */
export function unresolvedNetworkGroupsDetail(
  metrics: AnalyticsMetrics,
  opts: AnalyticsDigestOptions,
): { listed: number; aboveLine: number; topViews: number; topIdentities: number } | null {
  if (opts.unresolvedNetworkGroups === null) return null;
  const { rows } = unresolvedNetworkGroupsSection(metrics, opts);
  return {
    listed: rows.length,
    aboveLine: rows.filter((r) => r.aboveLine).length,
    topViews: rows[0]?.views ?? 0,
    topIdentities: rows[0]?.identities ?? 0,
  };
}

/** AECI-2365: the gauge the PostHog Unresolved-client alert reads. One point per list. */
export const UNRESOLVED_TOP_SHARE_METRIC = 'aeci.analytics_digest.unresolved_top_share';

/** The `list:` tag on each point. Never a hash, an ASN or a network name. */
export type UnresolvedShareList = 'clients' | 'identities' | 'network_groups';

/** Sent instead of a share when a list's check could not run. The alert reads `abs()`, so
 *  a check that did not run pages rather than passing as a clean day. */
export const UNRESOLVED_SHARE_NOT_CHECKED = -1;

/**
 * The three values the PostHog alert compares with `UNRESOLVED_CLIENT_ALERT_SHARE`
 * (AECI-2365): the largest share on each list, as a fraction of the day's classified,
 * non-internal views. 0 when the list is empty. {@link UNRESOLVED_SHARE_NOT_CHECKED}
 * when the check could not run, for the same reasons the email names in "Needs you":
 * the classes could not be read, the day has none, or the list read failed.
 */
export function unresolvedTopShares(
  metrics: AnalyticsMetrics,
  opts: AnalyticsDigestOptions,
): Array<{ list: UnresolvedShareList; value: number }> {
  const classesMissing =
    metrics.classification === null || !metrics.classification.day.summary.classifier_version;
  const sections: Array<[UnresolvedShareList, { state: string; rows: Array<{ share: number }> }]> =
    [
      ['clients', unresolvedClientsSection(metrics, opts)],
      ['identities', unresolvedIdentitiesSection(metrics, opts)],
      ['network_groups', unresolvedNetworkGroupsSection(metrics, opts)],
    ];
  return sections.map(([list, sec]) => ({
    list,
    value:
      classesMissing || sec.state === 'unread'
        ? UNRESOLVED_SHARE_NOT_CHECKED
        : sec.rows.reduce((max, r) => Math.max(max, r.share), 0),
  }));
}

export function buildAnalyticsDigest(
  metrics: AnalyticsMetrics,
  opts: AnalyticsDigestOptions,
): EmailDigest {
  const view = digestView(metrics, opts);
  return {
    subject: buildSubject(view, opts),
    text: buildText(view, opts),
    html: buildHtml(view, opts),
  };
}

/** What the Monday weekly digest needs (AECI-2532). */
export interface WeeklyDigestOptions {
  /** Deployment env label for the footer (e.g. `production`). */
  env: string;
  /** The last full UTC day, a Sunday when the job runs on a Monday. */
  dayLabel: string;
  /** Read with `WEEKLY_WINDOWS`. Its queue counts are not printed. */
  summary: DigestSummary;
  /** The site origin for the admin link, `PUBLIC_SITE_URL`. */
  siteUrl?: string;
}

/**
 * The Monday weekly digest for Chris and Bill (AECI-2532). The daily's table over
 * 7 days, 30 days and all time, without Unclear visitors and without "Needs you",
 * plus New vendors and Reviews published.
 */
export function buildWeeklyDigest(opts: WeeklyDigestOptions): EmailDigest {
  const view = weeklyView(opts);
  return {
    subject: buildWeeklySubject(opts),
    text: buildText(view, opts),
    html: buildHtml(view, opts),
  };
}

function weeklyView(opts: WeeklyDigestOptions): DigestView {
  const { counts, classes } = opts.summary;
  const windows = WEEKLY_WINDOWS;
  const row = (label: string, pick: (c: NonNullable<typeof counts>) => WindowCounts) => ({
    label,
    cells: counts ? cells(windows, pick(counts)) : null,
  });
  const rows: SummaryRow[] = [
    row('New products', (c) => c.newProducts),
    row('New vendors', (c) => c.newVendors),
    row('Listing requests', (c) => c.listingRequests),
    {
      label: 'Visitors (likely people)',
      cells: classes
        ? cells(windows, classes.likelyPeople.counts, classes.likelyPeople.unclassifiedDays)
        : null,
    },
    row('Google crawls', (c) => c.googleCrawls),
    row('New sign-ups', (c) => c.newSignUps),
    row('Mailing list sign-ups', (c) => c.mailingListSignUps),
    row('Reviews published', (c) => c.reviewsPublished),
    ...planAndEditRows(windows, counts),
  ];
  return {
    windows,
    title: 'AECi weekly',
    subtitle: `Week ending ${opts.dayLabel} (UTC).`,
    tableTitle: 'Last 7 days, 30 days and all time',
    rows,
    notes: [WEEKLY_LIKELY_PEOPLE_NOTE, WEEKLY_PLANS_NOTE, ALL_TIME_NOTE, ...rowNotes(rows)],
    needsYou: null,
    blind: false,
  };
}

/** Leads with the week's figures, as the daily subject leads with the day's. */
function buildWeeklySubject(opts: WeeklyDigestOptions): string {
  const { counts, classes } = opts.summary;
  const parts: string[] = [];
  if (counts) parts.push(plural(counts.newProducts[7] ?? 0, 'new product'));
  if (classes && (classes.likelyPeople.unclassifiedDays[7] ?? 0) === 0) {
    parts.push(plural(classes.likelyPeople.counts[7] ?? 0, 'likely person', 'likely people'));
  }
  if (counts) parts.push(plural(counts.reviewsPublished[7] ?? 0, 'review'));
  return `AECi weekly, week ending ${opts.dayLabel}: ${parts.length > 0 ? parts.join(', ') : 'summary unavailable'}`;
}

// ── the summary view (AECI-2364) ──
//
// The email is one table and one list. Everything else the digest used to print
// lives on `/admin/overview`. Both renderings read this one view, so the text and
// the HTML cannot drift.

const WINDOW_HEADS: Record<SummaryWindow, string> = {
  1: '24h',
  7: '7d',
  30: '30d',
  all: 'All time',
};

/** One cell: the figure, with `*` when the window holds unclassified days. */
interface SummaryCell {
  value: string;
  /** A signed net change: `up` prints green and `down` red in the HTML. */
  tone?: 'up' | 'down';
}

interface SummaryRow {
  label: string;
  /** Null when the row's read failed. */
  cells: Partial<Record<SummaryWindow, SummaryCell>> | null;
}

/** One "Needs you" line, with the admin path that works it when there is one. */
interface NeedsYouLine {
  text: string;
  path: string | null;
  /** The telemetry outage line is styled loudest. */
  alert: boolean;
}

interface DigestView {
  /** The columns, in order. */
  windows: readonly SummaryWindow[];
  /** "AECi daily" or "AECi weekly". */
  title: string;
  /** The line under the title. */
  subtitle: string;
  /** The heading over the table. */
  tableTitle: string;
  rows: SummaryRow[];
  /** Sentences printed under the table. */
  notes: string[];
  /** Null leaves the section out: the weekly digest has none (AECI-2532). */
  needsYou: NeedsYouLine[] | null;
  blind: boolean;
}

function compact(n: number): string {
  if (n < 10_000) return n.toLocaleString('en-US');
  return `${(n / 1000).toFixed(n < 100_000 ? 1 : 0)}k`;
}

/**
 * The three cells of a net-change row: `+1`, `-3` or `0`. The plan rows use it, because
 * a plan can end as well as start.
 */
function signedCells(windows: readonly SummaryWindow[], counts: WindowCounts) {
  const out: Partial<Record<SummaryWindow, SummaryCell>> = {};
  for (const w of windows) {
    const n = counts[w] ?? 0;
    out[w] =
      n > 0
        ? { value: `+${compact(n)}`, tone: 'up' }
        : n < 0
          ? { value: `-${compact(-n)}`, tone: 'down' }
          : { value: '0' };
  }
  return out;
}

/** Two rows' figures added, window by window. */
function addWindows(
  windows: readonly SummaryWindow[],
  a: WindowCounts,
  b: WindowCounts,
): WindowCounts {
  const out: WindowCounts = {};
  for (const w of windows) out[w] = (a[w] ?? 0) + (b[w] ?? 0);
  return out;
}

/** The cells of one row. */
function cells(
  windows: readonly SummaryWindow[],
  counts: WindowCounts,
  unclassified?: WindowCounts,
) {
  const out: Partial<Record<SummaryWindow, SummaryCell>> = {};
  for (const w of windows) {
    const short = (unclassified?.[w] ?? 0) > 0;
    out[w] = { value: `${compact(counts[w] ?? 0)}${short ? '*' : ''}` };
  }
  return out;
}

/** The rows both digests share, from the row after "Mailing list sign-ups" down. */
function planAndEditRows(
  windows: readonly SummaryWindow[],
  counts: DigestSummary['counts'],
): SummaryRow[] {
  return [
    { label: 'Free plans', cells: counts ? signedCells(windows, counts.freePlans) : null },
    { label: 'Managed plans', cells: counts ? signedCells(windows, counts.managedPlans) : null },
    {
      label: 'Total plans',
      cells: counts
        ? signedCells(windows, addWindows(windows, counts.freePlans, counts.managedPlans))
        : null,
    },
    {
      label: 'Vendors that edited',
      cells: counts ? cells(windows, counts.vendorsEditing) : null,
    },
  ];
}

/** The notes about the rows themselves: a short window, and a row that failed. */
function rowNotes(rows: SummaryRow[]): string[] {
  const notes: string[] = [];
  if (rows.some((r) => Object.values(r.cells ?? {}).some((c) => c?.value.endsWith('*')))) {
    notes.push(SUMMARY_SHORT_NOTE);
  }
  if (rows.some((r) => r.cells === null)) notes.push(SUMMARY_UNREAD_NOTE);
  return notes;
}

export const PLANS_NOTE =
  'Plans: the change over the window, plans started minus plans ended. Free counts vendors. Managed counts product licenses.';
export const SUMMARY_UNREAD_NOTE = 'A row with dashes could not be read this morning.';
export const SUMMARY_SHORT_NOTE =
  '* Some days in this window are not classified yet, so the figure is low.';
export const LIKELY_PEOPLE_NOTE =
  'Visitors (likely people): our app ran in the browser and nothing said it was a bot. Unclear visitors: we could not tell.';
/** The weekly digest has no Unclear visitors row, so its note stops at people. */
export const WEEKLY_LIKELY_PEOPLE_NOTE =
  'Visitors (likely people): our app ran in the browser and nothing said it was a bot.';
export const WEEKLY_PLANS_NOTE =
  'Plans: the change over the window, plans started minus plans ended. All time is the count now. Free counts vendors. Managed counts product licenses.';
export const ALL_TIME_NOTE =
  'All time: every record we still hold. Visitors and Google crawls go back only as far as we keep traffic records, about 13 months.';

function digestView(metrics: AnalyticsMetrics, opts: AnalyticsDigestOptions): DigestView {
  const { counts, classes, queues } = opts.summary;
  const windows = SUMMARY_WINDOWS;
  const rows: SummaryRow[] = [
    { label: 'New products', cells: counts ? cells(windows, counts.newProducts) : null },
    { label: 'Listing requests', cells: counts ? cells(windows, counts.listingRequests) : null },
    {
      label: 'Visitors (likely people)',
      cells: classes
        ? cells(windows, classes.likelyPeople.counts, classes.likelyPeople.unclassifiedDays)
        : null,
    },
    {
      label: 'Unclear visitors',
      cells: classes
        ? cells(windows, classes.unclear.counts, classes.unclear.unclassifiedDays)
        : null,
    },
    { label: 'Google crawls', cells: counts ? cells(windows, counts.googleCrawls) : null },
    { label: 'New sign-ups', cells: counts ? cells(windows, counts.newSignUps) : null },
    {
      label: 'Mailing list sign-ups',
      cells: counts ? cells(windows, counts.mailingListSignUps) : null,
    },
    ...planAndEditRows(windows, counts),
  ];

  const blind = arrivalTelemetryDegraded(metrics.arrivalCoverage);
  const notes: string[] = [LIKELY_PEOPLE_NOTE, PLANS_NOTE, ...rowNotes(rows)];

  const needsYou: NeedsYouLine[] = [];
  const line = (text: string, path: string | null = null, alert = false) =>
    needsYou.push({ text, path, alert });

  // The loudest line first. AECI-869: a blind day means the traffic rows had no
  // network input. The Unresolved-client alert left this email in AECI-2390: the
  // PostHog alert `unresolved-client-share` (AECI-2365) reads `unresolvedTopShares`.
  if (blind) {
    const { arrivals, arrivalsWithAsn } = metrics.arrivalCoverage;
    line(
      `${ARRIVAL_TELEMETRY_UNAVAILABLE_NOTE} Only ${arrivalsWithAsn} of ${arrivals} arrivals carried a network, so the traffic rows are not reliable.`,
      '/admin/system',
      true,
    );
  }

  if (queues === null) {
    line('The queues could not be read this morning. Open /admin to check them.', '/admin');
  } else {
    if (queues.pending_reviews > 0) {
      line(`${plural(queues.pending_reviews, 'review')} waiting for moderation`, '/admin/reviews');
    }
    if (queues.pending_review_responses > 0) {
      line(
        `${plural(queues.pending_review_responses, 'vendor reply', 'vendor replies')} waiting for moderation`,
        '/admin/review-responses',
      );
    }
    if (queues.pending_review_updates > 0) {
      line(
        `${plural(queues.pending_review_updates, 'review update')} waiting for moderation`,
        '/admin/review-updates',
      );
    }
    if (queues.pending_claims > 0) {
      line(`${plural(queues.pending_claims, 'vendor claim')} open`, '/admin/claims');
    }
    if (queues.pending_contests > 0) {
      line(
        `${plural(queues.pending_contests, 'contest or protest', 'contests or protests')} open`,
        '/admin/contests',
      );
    }
    if (queues.pending_requests > 0) {
      line(`${plural(queues.pending_requests, 'vendor request')} open`, '/admin/requests');
    }
  }

  return {
    windows,
    title: 'AECi daily',
    subtitle: `${opts.dayLabel} (UTC). Windows end with that day.`,
    tableTitle: 'Last 24 hours, 7 days and 30 days',
    rows,
    notes,
    needsYou,
    blind,
  };
}

function buildSubject(view: DigestView, opts: AnalyticsDigestOptions): string {
  const { counts, classes } = opts.summary;
  const parts: string[] = [];
  if (counts) parts.push(plural(counts.newProducts[1] ?? 0, 'new product'));
  // A day the classifier has not run reads zero in the summary. The subject must
  // not print that zero as a count, so it names the gap instead, as the
  // pre-AECI-2364 subject did.
  if (!classes) {
    parts.push('likely people UNAVAILABLE');
  } else if ((classes.likelyPeople.unclassifiedDays[1] ?? 0) > 0) {
    parts.push('likely people NOT CLASSIFIED');
  } else {
    parts.push(plural(classes.likelyPeople.counts[1] ?? 0, 'likely person', 'likely people'));
  }
  if (counts) parts.push(plural(counts.listingRequests[1] ?? 0, 'listing request'));
  // Every line is something to look at, the telemetry outage included.
  const work = view.needsYou?.length ?? 0;
  // AECI-869: a telemetry outage goes in the subject, not only the body.
  const blind = view.blind ? ' · NO NETWORK TELEMETRY' : '';
  return (
    `AECi daily, ${opts.dayLabel}: ${parts.length > 0 ? parts.join(', ') : 'summary unavailable'}` +
    (work > 0 ? ` · ${work} need you` : '') +
    blind
  );
}

/** What the renderers need from either digest's options. */
interface LinkOptions {
  env: string;
  siteUrl?: string;
}

function adminUrl(opts: LinkOptions, path: string): string {
  return `${(opts.siteUrl ?? '').replace(/\/$/, '')}${path}`;
}

// ── plain text ──

function buildText(view: DigestView, opts: LinkOptions): string {
  const labelWidth = Math.max(...view.rows.map((r) => r.label.length)) + 2;
  const colWidth = 10;
  const pad = (s: string) => s.padStart(colWidth);
  const t: string[] = [
    `${view.title}, ${view.subtitle}`,
    '',
    ''.padEnd(labelWidth) + view.windows.map((w) => pad(WINDOW_HEADS[w])).join(''),
  ];
  for (const r of view.rows) {
    const cols = view.windows.map((w) => {
      const c = r.cells?.[w];
      if (!c) return pad('-');
      return pad(c.value);
    });
    t.push(r.label.padEnd(labelWidth) + cols.join(''));
  }
  t.push('', ...view.notes);

  if (view.needsYou) {
    t.push('', 'Needs you');
    if (view.needsYou.length === 0) {
      t.push('Nothing is waiting.');
    } else {
      for (const l of view.needsYou) {
        t.push(`- ${l.alert ? '** ' : ''}${l.text}${l.path ? ` ${adminUrl(opts, l.path)}` : ''}`);
      }
    }
  }
  t.push('', `Full detail: ${adminUrl(opts, '/admin/overview')}`, `Environment: ${opts.env}`);
  return t.join('\n');
}

// ── html ──

/**
 * The note `/admin/overview` prints when its product and source tables are not
 * filtered by class (AECI-1460). The email stopped printing those tables in
 * AECI-2364; the overview still reads the note from here.
 */
export const TABLES_UNCLASSIFIED_NOTE =
  'This day has no traffic classes, so the product and source tables are not filtered for automation.';

const HTML = {
  ink: '#27272a',
  muted: '#71717a',
  border: '#e4e4e7',
  accent: '#2e4a3d',
  accentSoft: '#eef2f0',
  danger: '#b91c1c',
  up: '#15803d',
  pageBg: '#f4f4f5',
};
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

function sectionTitle(label: string): string {
  return `<h3 style="margin:28px 0 10px;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${HTML.accent}">${escapeHtml(label)}</h3>`;
}

function summaryTableHtml(view: DigestView): string {
  const th = `padding:6px 0;border-bottom:2px solid ${HTML.border};color:${HTML.muted};font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em;text-align:right`;
  const td = `padding:9px 0;border-bottom:1px solid ${HTML.border}`;
  const head =
    `<tr><td style="${th}"></td>` +
    view.windows.map((w) => `<th scope="col" style="${th}">${WINDOW_HEADS[w]}</th>`).join('') +
    `</tr>`;
  const body = view.rows
    .map((r) => {
      const cols = view.windows
        .map((w) => {
          const c = r.cells?.[w];
          const inner = !c ? `<span style="color:${HTML.muted}">-</span>` : escapeHtml(c.value);
          const color = c?.tone === 'up' ? HTML.up : c?.tone === 'down' ? HTML.danger : HTML.ink;
          return `<td style="${td};text-align:right;font-weight:600;color:${color}">${inner}</td>`;
        })
        .join('');
      return `<tr><th scope="row" style="${td};text-align:left;font-weight:400;color:${HTML.ink}">${escapeHtml(r.label)}</th>${cols}</tr>`;
    })
    .join('');
  return (
    `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px">` +
    `<thead>${head}</thead><tbody>${body}</tbody></table>`
  );
}

function needsYouHtml(needsYou: NeedsYouLine[], opts: LinkOptions): string {
  if (needsYou.length === 0) {
    return `<p style="margin:0;font-size:14px;color:${HTML.muted}">Nothing is waiting.</p>`;
  }
  const items = needsYou
    .map((l) => {
      const text = escapeHtml(l.text);
      const body = l.path
        ? `<a href="${escapeHtml(adminUrl(opts, l.path))}" style="color:${l.alert ? HTML.danger : HTML.accent}">${text}</a>`
        : text;
      const style = l.alert
        ? `margin:0 0 8px;padding:10px 12px;border-left:3px solid ${HTML.danger};background:#fef2f2;color:${HTML.ink}`
        : `margin:0 0 6px;color:${HTML.ink}`;
      return `<li style="${style}">${body}</li>`;
    })
    .join('');
  return `<ul style="margin:0;padding:0 0 0 18px;font-size:14px;line-height:1.5">${items}</ul>`;
}

function buildHtml(view: DigestView, opts: LinkOptions & { dayLabel: string }): string {
  const header =
    `<div style="border-top:4px solid ${HTML.accent};background:${HTML.accentSoft};padding:20px 24px">` +
    `<div style="font-size:18px;font-weight:700;color:${HTML.ink}">${escapeHtml(view.title)}</div>` +
    `<div style="margin-top:6px;font-size:13px;color:${HTML.muted}">${escapeHtml(view.subtitle)}</div></div>`;
  const notes = view.notes
    .map((n) => `<p style="margin:8px 0 0;font-size:12px;color:${HTML.muted}">${escapeHtml(n)}</p>`)
    .join('');
  const footer =
    `<a href="${escapeHtml(adminUrl(opts, '/admin/overview'))}" style="color:${HTML.accent}">Full detail on /admin/overview</a>` +
    ` · ${escapeHtml(opts.env)}`;
  return (
    `<!doctype html><html lang="en"><head>` +
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light">` +
    `<title>${escapeHtml(view.title)}, ${escapeHtml(opts.dayLabel)}</title>` +
    `</head>` +
    `<body style="margin:0;padding:0;background:${HTML.pageBg}">` +
    `<div style="max-width:640px;margin:0 auto;padding:24px 12px">` +
    `<div style="background:#fff;border:1px solid ${HTML.border};border-radius:10px;overflow:hidden;font-family:${FONT};color:${HTML.ink}">` +
    header +
    `<div style="padding:4px 24px 24px">` +
    sectionTitle(view.tableTitle) +
    summaryTableHtml(view) +
    notes +
    (view.needsYou ? sectionTitle('Needs you') + needsYouHtml(view.needsYou, opts) : '') +
    `</div></div>` +
    `<div style="max-width:640px;margin:12px auto 0;padding:0 4px;font-size:12px;line-height:1.5;color:${HTML.muted};font-family:${FONT}">${footer}</div>` +
    `</div></body></html>`
  );
}
