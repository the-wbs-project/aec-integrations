/**
 * The admin panel's read layer (AECI-574 / `ADMIN_PANEL_SPEC.md` §6).
 *
 * Everything the `/api/admin/*` read endpoints need that is not
 * endpoint-specific: UTC windows, day bucketing, the human/bot population,
 * unique visitors, the metric vocabulary, the breakdown dimensions, the §5.2
 * visit feed, and the honesty-envelope notes. Route handlers stay thin — parse
 * the query, call in here, wrap the envelope.
 *
 * Three things are load-bearing and easy to get wrong:
 *
 * **1. Every window is UTC and half-open.** `[startIso, endIso)`, the same shape
 * `analytics-digest.ts` uses, so a row at exactly midnight belongs to exactly one
 * day and the panel and the 05:00 email can never disagree about a boundary row.
 * `created_at` is always `new Date().toISOString()` (`db/schema.ts`), so it is
 * lexicographically sortable AND its first ten characters ARE the UTC date —
 * which is why day bucketing is `substr(created_at, 1, 10)` rather than
 * `strftime`. No parsing, no timezone, no format assumption beyond ISO 8601.
 *
 * **2. The bias notes are derived, never hardcoded.** The spec named 2026-08-05
 * as the date bot classification became trustworthy. That date is deliberately
 * absent from this file: `bot_classification_incomplete` fires because the window
 * actually contains `is_bot IS NULL` rows. That paid off twice — the real date
 * turned out to be 2026-08-03, and when AECI-582 backfilled those rows on
 * 2026-08-13 the note retired itself on every screen with no code change, instead
 * of lingering as a hardcoded date asserting a bias that no longer existed.
 *
 * **3. Both numbers, never one.** Counts are {@link AdminCount}s whose `total` is
 * always unfiltered; `ANALYTICS_INTERNAL_ASNS` only ever adds a second figure
 * beside it (§13 D10 constraint 2, `lib/internal-asns.ts`).
 */

import {
  ADMIN_METRICS_MAX_DAYS,
  ADMIN_PAGE_VIEW_NULL_FILTER,
  ARRIVAL_COVERAGE_METRIC,
  type AdminBreakdownDimension,
  type AdminBreakdownRow,
  type AdminCount,
  type AdminInternalFilter,
  type AdminMetricBasis,
  type AdminMetricKey,
  type AdminNote,
  type AdminNoteCode,
  type AdminPageViewRow,
  type AdminTrafficPoint,
  type AdminTrafficPopulation,
  type AdminWindow,
} from '@aeci/shared';
import { and, asc, count, desc, eq, gte, isNull, lt, lte, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import type { Db } from '../db/client';
import {
  auditLog,
  claims,
  connectorEvidencedPairs,
  integrations,
  metricsDaily,
  pageViews,
  products,
  profiles,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { ApiError } from '../errors';
// VALUE imports, and safe: `analytics-digest` imports neither this module nor
// `arrival-coverage`'s consumers, so no cycle closes. The threshold predicate is
// imported rather than restated so the panel note and the email's own health line
// cannot end up reading one ratio two ways (AECI-869).
import { ARRIVAL_TELEMETRY_UNAVAILABLE_NOTE, arrivalTelemetryDegraded } from './analytics-digest';
import { ARRIVAL_CF_COVERAGE_MIN, type ArrivalCfCoverage } from './arrival-coverage';
import { BOT, HUMAN, NOT_INTERNAL as EXCLUDE_OPERATOR_TRAFFIC } from './page-view-predicates';
import { latestClassPredicate, readRowClassifications } from './admin-classification';
import { loadAsnAnnotations } from './asn-registry';
import { textAsc } from './collation';
import { resolveRequestTargets } from './drizzle-helpers';
import { excludeInternalAsns, parseInternalAsns } from './internal-asns';
import { liveEvidencedPairWhere, liveIntegrationWhere } from './live-integration';
import { productAttributedViews } from './product-attributed-views';
import { likeContains } from './sql-like';

const DAY_MS = 86_400_000;

// ─── UTC windows ─────────────────────────────────────────────────────────────

/** A resolved, half-open UTC window plus the calendar labels that produced it. */
export interface UtcWindow {
  /** Inclusive start, ISO 8601 UTC (always midnight). */
  startIso: string;
  /** EXCLUSIVE end, ISO 8601 UTC (always midnight). */
  endIso: string;
  /** First UTC day in the window, `YYYY-MM-DD`. */
  fromDay: string;
  /** LAST UTC day in the window, `YYYY-MM-DD` — inclusive, so `toDay` is one day
   *  before `endIso`. */
  toDay: string;
  /** Whole days spanned. */
  days: number;
}

/**
 * Parse a `YYYY-MM-DD` label to its UTC-midnight epoch, rejecting dates that
 * match the shape but do not exist. `2026-02-30` passes the Zod regex and
 * `Date.UTC` silently rolls it to March 2 — the round-trip check is what turns
 * that into a 400 instead of a chart of the wrong month.
 */
function parseUtcDay(label: string, field: string): number {
  const [y, m, d] = label.split('-').map(Number);
  const ms = Date.UTC(y as number, (m as number) - 1, d as number);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== label) {
    throw new ApiError(400, 'VALIDATION_FAILED', `${field} is not a real calendar date`, { field });
  }
  return ms;
}

function dayLabel(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The single UTC day `label`. */
export function utcDayWindow(label: string, field = 'day'): UtcWindow {
  const start = parseUtcDay(label, field);
  return {
    startIso: new Date(start).toISOString(),
    endIso: new Date(start + DAY_MS).toISOString(),
    fromDay: label,
    toDay: label,
    days: 1,
  };
}

/**
 * The window `[from, to]` — **both calendar dates inclusive**, so `from === to`
 * is a legal single-day range. Internally half-open: `to` is widened to the start
 * of the following day.
 *
 * Capped at {@link ADMIN_METRICS_MAX_DAYS} to match §7.4's `page_views`
 * retention: a window longer than what is retained can only mislead.
 */
export function utcRangeWindow(from: string, to: string): UtcWindow {
  const start = parseUtcDay(from, 'from');
  const lastDay = parseUtcDay(to, 'to');
  if (lastDay < start) {
    throw new ApiError(400, 'VALIDATION_FAILED', '`to` must not be earlier than `from`', {
      field: 'to',
    });
  }
  const days = Math.round((lastDay - start) / DAY_MS) + 1;
  if (days > ADMIN_METRICS_MAX_DAYS) {
    throw new ApiError(
      400,
      'VALIDATION_FAILED',
      `Window spans ${days} days; the maximum is ${ADMIN_METRICS_MAX_DAYS} (page_views retention)`,
      { field: 'from' },
    );
  }
  return {
    startIso: new Date(start).toISOString(),
    endIso: new Date(lastDay + DAY_MS).toISOString(),
    fromDay: from,
    toDay: to,
    days,
  };
}

/** The `days`-long window ending WITH (and including) `endDay`. Used for the
 *  overview's 30-day chart and its 7-day delta baselines. */
export function trailingWindow(endDay: string, days: number): UtcWindow {
  const end = parseUtcDay(endDay, 'day');
  const start = end - (days - 1) * DAY_MS;
  return {
    startIso: new Date(start).toISOString(),
    endIso: new Date(end + DAY_MS).toISOString(),
    fromDay: dayLabel(start),
    toDay: endDay,
    days,
  };
}

/** `label` moved by `delta` whole UTC days. */
export function shiftDay(label: string, delta: number): string {
  return dayLabel(parseUtcDay(label, 'day') + delta * DAY_MS);
}

/** The wire form. `timezone` is a literal: UTC is the only window this API
 *  speaks (§9.5); the UI's WIB toggle is presentational. */
export function toAdminWindow(w: UtcWindow): AdminWindow {
  return { from: w.startIso, to: w.endIso, timezone: 'UTC', days: w.days };
}

/** Every `YYYY-MM-DD` in the window, in order — the zero-fill spine, so a chart
 *  never has to infer a gap from a missing key. */
export function enumerateDays(w: UtcWindow): string[] {
  const out: string[] = [];
  const start = Date.parse(w.startIso);
  for (let i = 0; i < w.days; i += 1) out.push(dayLabel(start + i * DAY_MS));
  return out;
}

/** True when the window runs past the start of the current UTC day, i.e. its last
 *  bucket is still filling. */
export function isPartial(w: UtcWindow, now: Date): boolean {
  const startOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Date.parse(w.endIso) > startOfToday;
}

// ─── Population + filter predicates ──────────────────────────────────────────

/** The `page_views` predicate for a population. `human` is the digest's exact
 *  NULL-safe `is_bot IS NOT 1` (imported, not re-derived). Internal — routes pass
 *  a `traffic` value, never a predicate. */
function populationPredicate(traffic: AdminTrafficPopulation): SQL | undefined {
  if (traffic === 'human') return HUMAN;
  if (traffic === 'bot') return BOT;
  return undefined;
}

/** `created_at` inside `[start, end)`, with the operator's own traffic excluded.
 *  ISO 8601 text sorts lexicographically the same as chronologically, so the
 *  string range is exact. `EXCLUDE_OPERATOR_TRAFFIC` is folded in here because
 *  every `page_views` read in this module derives its base predicate from
 *  `inWindow`, so this is the single choke point that keeps the panel counting the
 *  same population the digest does — `/admin/*` and `/account` (AECI-575 / D12) out
 *  of both, and since §13 **D13** verified admin sessions on any path with them. */
function inWindow(column: typeof pageViews.createdAt, w: UtcWindow): SQL {
  return and(gte(column, w.startIso), lt(column, w.endIso), EXCLUDE_OPERATOR_TRAFFIC) as SQL;
}

/** Resolved state of the `ANALYTICS_INTERNAL_ASNS` read-time filter. */
export interface InternalFilterState {
  /** The var is set to at least one parseable ASN. */
  available: boolean;
  /** Available AND requested for this query — i.e. `excluding_internal` values
   *  were actually computed. */
  applied: boolean;
  asns: number[];
  /** The `WHERE` fragment, or undefined when not applied. */
  predicate: SQL | undefined;
}

/**
 * Read the env var and decide whether the filter runs for this request.
 * `requested` is the endpoint's `?exclude_internal=1` (the overview always asks,
 * since its whole job is to show both figures side by side).
 */
export function resolveInternalFilter(env: Env, requested: boolean): InternalFilterState {
  const asns = parseInternalAsns(env.ANALYTICS_INTERNAL_ASNS);
  const available = asns.length > 0;
  const applied = available && requested;
  return { available, applied, asns, predicate: applied ? excludeInternalAsns(asns) : undefined };
}

export function toAdminInternalFilter(state: InternalFilterState): AdminInternalFilter {
  return { available: state.available, applied: state.applied, asns: state.asns };
}

// ─── Counting ────────────────────────────────────────────────────────────────

/**
 * `COUNT(*)` over an arbitrary table with an optional predicate.
 *
 * Shared by the overview's live totals and the P2.1 snapshot cron's stock
 * metrics (`lib/metrics-snapshot.ts`) — deliberately one implementation, so a
 * `metrics_daily` row and the overview's headline figure for the same table can
 * never be counted two different ways.
 */
export async function countAll(
  db: Db,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- one shared counter across a dozen unrelated tables; each call site is type-checked by its own `where`.
  table: any,
  where?: SQL,
): Promise<number> {
  const [row] = await db.select({ value: count() }).from(table).where(where);
  return row?.value ?? 0;
}

async function countPageViewRows(db: Db, where: SQL | undefined): Promise<number> {
  const [row] = await db.select({ value: count() }).from(pageViews).where(where);
  return row?.value ?? 0;
}

/**
 * A `page_views` count in both forms. The unfiltered figure is ALWAYS computed;
 * the filtered one is a second query that only runs when the filter applies, so
 * the shipped-unset default costs nothing.
 */
export async function countViewsBoth(
  db: Db,
  w: UtcWindow,
  traffic: AdminTrafficPopulation,
  filter: InternalFilterState,
  extra?: SQL,
): Promise<AdminCount> {
  const base = and(inWindow(pageViews.createdAt, w), populationPredicate(traffic), extra);
  const total = await countPageViewRows(db, base);
  if (!filter.applied) return { total, excluding_internal: null };
  return {
    total,
    excluding_internal: await countPageViewRows(db, and(base, filter.predicate)),
  };
}

/**
 * Just the filtered half of a `page_views` count, for callers that already hold
 * the unfiltered figure and must not recompute it.
 *
 * The overview is exactly that caller: its `total` IS the digest's number,
 * straight out of `collectAnalyticsMetrics`. Recounting it here would put a
 * second implementation of the same query behind the acceptance criterion that
 * says the two must agree.
 *
 * AECI-1460 removed its automation-exclusion parameter along with the residual
 * it served. The overview calls it for the bot figure only.
 */
export async function countViewsExcludingInternal(
  db: Db,
  w: UtcWindow,
  traffic: AdminTrafficPopulation,
  filter: InternalFilterState,
): Promise<number | null> {
  if (!filter.applied) return null;
  return countPageViewRows(
    db,
    and(inWindow(pageViews.createdAt, w), populationPredicate(traffic), filter.predicate),
  );
}

/**
 * §9.8's visitor definition: `DISTINCT (user_agent_hash, cf_asn)` inside the
 * window. There is no session concept in `page_views` (§7.3 D7 settled that no
 * session identifier is introduced), so this is the honest available proxy — it
 * over-counts when a browser updates its UA and under-counts behind shared NAT.
 * That caveat travels with the number as `visitor_definition_approximate`.
 *
 * `coalesce` gives NULL components a stable bucket rather than dropping the row;
 * a raw `count(distinct)` over a NULL-bearing tuple would silently under-report.
 */
async function countDistinctVisitors(db: Db, where: SQL | undefined): Promise<number> {
  const expr = sql<number>`count(distinct coalesce(${pageViews.userAgentHash}, '') || '|' || coalesce(${pageViews.cfAsn}::text, ''))`;
  const [row] = await db.select({ value: expr }).from(pageViews).where(where);
  return Number(row?.value ?? 0);
}

export async function countUniqueVisitorsBoth(
  db: Db,
  w: UtcWindow,
  traffic: AdminTrafficPopulation,
  filter: InternalFilterState,
  extra?: SQL,
): Promise<AdminCount> {
  const base = and(inWindow(pageViews.createdAt, w), populationPredicate(traffic), extra);
  const total = await countDistinctVisitors(db, base);
  if (!filter.applied) return { total, excluding_internal: null };
  return {
    total,
    excluding_internal: await countDistinctVisitors(db, and(base, filter.predicate)),
  };
}

// ─── Day bucketing ───────────────────────────────────────────────────────────

/** `substr(created_at, 1, 10)` — see the module header for why this beats
 *  `strftime` on an ISO-8601 text column. */
const pageViewDay = sql<string>`substr(${pageViews.createdAt}, 1, 10)`;
const auditDay = sql<string>`substr(${auditLog.createdAt}, 1, 10)`;
const profileDay = sql<string>`substr(${profiles.createdAt}, 1, 10)`;

async function pageViewsPerDay(db: Db, where: SQL | undefined): Promise<Map<string, number>> {
  const rows = await db
    .select({ day: pageViewDay, value: count() })
    .from(pageViews)
    .where(where)
    .groupBy(pageViewDay);
  return new Map(rows.map((r) => [r.day, r.value]));
}

async function auditEventsPerDay(
  db: Db,
  w: UtcWindow,
  action: string,
): Promise<Map<string, number>> {
  const rows = await db
    .select({ day: auditDay, value: count() })
    .from(auditLog)
    .where(
      and(
        gte(auditLog.createdAt, w.startIso),
        lt(auditLog.createdAt, w.endIso),
        eq(auditLog.action, action),
      ),
    )
    .groupBy(auditDay);
  return new Map(rows.map((r) => [r.day, r.value]));
}

/**
 * The `basis=net` counterpart of {@link auditEventsPerDay} (AECI-686): rows that
 * are in the table RIGHT NOW, bucketed by their own `created_at`.
 *
 * The difference from the audit path is the whole point. An `*.created` event is
 * immortal, so the additions series counts rows that were deleted years ago; this
 * counts the survivors, which is why it reconciles with a live `COUNT(*)` and the
 * additions series cannot. What it buys with that is a **retroactive** number: a
 * row removed tomorrow leaves today's bucket smaller than it reads today.
 *
 * That attribution — subtracting a removal from the bucket the row was ADDED in
 * rather than the one it was removed in — was the only option when this shipped,
 * because nothing recorded deletions. Since AECI-687 every live delete path writes
 * a `*.deleted` tombstone (`STAGE_1_SPEC.md` §26.1 lists them), so a true
 * removed-on-day-D series is computable FORWARD from those rows. It is not
 * computable backwards: deletes before the tombstones landed left nothing. AECI-1037
 * decided on 2026-09-22 to build no true-delta basis yet (`ADMIN_PANEL_SPEC.md` §5.5
 * (7) names the reopen trigger), so this stays, and the response says so via
 * `catalog_series_is_surviving_rows`.
 *
 * A series can read more than one table. Each arm is bucketed by its OWN
 * `created_at` and the per-day counts are summed, which is a `UNION ALL` of the
 * arms' rows. The integrations series is the one that needs it (AECI-1074): see
 * {@link CATALOG_NET_SOURCE}.
 *
 * `created_at` is untouched by promote's upsert path (`routes/promote.ts` never
 * writes `createdAt`), so a re-promoted product keeps its original arrival date.
 * The one exception is `claims`, which promote deleted and re-inserted wholesale
 * until AECI-604 made it upsert by identity. Rows recreated before that still carry
 * a last-promote `created_at`, hence the separate
 * `catalog_claims_recreated_by_promote` caveat.
 */
async function catalogRowsPerDay(
  db: Db,
  w: UtcWindow,
  arms: readonly CatalogNetArm[],
): Promise<Map<string, number>> {
  const perArm = await Promise.all(
    arms.map(({ table, createdAt, live }) => {
      const day = sql<string>`substr(${createdAt}, 1, 10)`;
      return db
        .select({ day, value: count() })
        .from(table)
        .where(and(gte(createdAt, w.startIso), lt(createdAt, w.endIso), live))
        .groupBy(day);
    }),
  );
  const out = new Map<string, number>();
  for (const rows of perArm) {
    for (const r of rows) out.set(r.day, (out.get(r.day) ?? 0) + r.value);
  }
  return out;
}

async function profilesPerDay(db: Db, w: UtcWindow): Promise<Map<string, number>> {
  const rows = await db
    .select({ day: profileDay, value: count() })
    .from(profiles)
    .where(and(gte(profiles.createdAt, w.startIso), lt(profiles.createdAt, w.endIso)))
    .groupBy(profileDay);
  return new Map(rows.map((r) => [r.day, r.value]));
}

/** The human-vs-bot chart series, zero-filled across the whole window. */
export async function trafficSeries(
  db: Db,
  w: UtcWindow,
  /**
   * Days whose arrival network telemetry was missing (AECI-869), from
   * {@link readDegradedArrivalDays}. A day outside the set renders `degraded:
   * false` — which covers both "measured and fine" and "no stored coverage row",
   * because a day we cannot assess must not be painted as blind.
   */
  degradedDays: ReadonlySet<string> = new Set(),
): Promise<AdminTrafficPoint[]> {
  const window = inWindow(pageViews.createdAt, w);
  const [human, bot] = await Promise.all([
    pageViewsPerDay(db, and(window, HUMAN)),
    pageViewsPerDay(db, and(window, BOT)),
  ]);
  return enumerateDays(w).map((day) => ({
    day,
    human: human.get(day) ?? 0,
    bot: bot.get(day) ?? 0,
    degraded: degradedDays.has(day),
  }));
}

/**
 * The days in `w` whose stored `quality.arrival_cf_coverage` is below
 * `ARRIVAL_CF_COVERAGE_MIN` (AECI-869).
 *
 * Reads `metrics_daily` directly rather than through {@link snapshotSeries},
 * which rounds a stored value to an integer for the wire — that would turn 0.94
 * into 1 and silently pass every failing day. The key is deliberately outside
 * `AdminMetricKeySchema` for this reason among others; see
 * `ADMIN_SNAPSHOT_QUALITY_METRIC_KEYS`.
 *
 * **A day with no stored row is absent from the result, not degraded.** The
 * snapshot only started writing this key on the day AECI-869 shipped, and
 * `ops:backfill-metrics-daily` fills history on demand; treating an uncovered day
 * as blind would paint the whole chart red the first time it rendered. The caller
 * reports how many days it FOUND, so "none degraded" and "nothing to check" stay
 * distinguishable to the reader.
 */
export async function readDegradedArrivalDays(db: Db, w: UtcWindow): Promise<ReadonlySet<string>> {
  const rows = await db
    .select({ day: metricsDaily.day, value: metricsDaily.value })
    .from(metricsDaily)
    .where(
      and(
        eq(metricsDaily.metric, ARRIVAL_COVERAGE_METRIC),
        gte(metricsDaily.day, w.fromDay),
        lte(metricsDaily.day, w.toDay),
        // Filtered in SQL, so a 400-day window never streams rows the caller
        // discards. The comparison is on the stored REAL, never on a rounded one.
        lt(metricsDaily.value, ARRIVAL_CF_COVERAGE_MIN),
      ),
    );
  return new Set(rows.map((r) => r.day));
}

// ─── The metric vocabulary ───────────────────────────────────────────────────

/** `audit_log.action` behind each `catalog.*` series (§5.5 — additions from the
 *  event stream, never net totals; §4 explains why totals are unrecoverable). */
const CATALOG_ACTION: Partial<Record<AdminMetricKey, string>> = {
  'catalog.products_created': 'product.created',
  'catalog.integrations_created': 'integration.created',
  'catalog.vendors_created': 'vendor.created',
  'catalog.claims_created': 'claim.created',
};

/** One table a `basis=net` series reads: the rows, the timestamp a surviving row
 *  is bucketed by, and the predicate that makes a row "live" when there is one. */
interface CatalogNetArm {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same shape as `countAll` above: one bucketer over unrelated tables, each arm fixed by CATALOG_NET_SOURCE.
  table: any;
  createdAt: AnyPgColumn;
  live?: SQL;
}

/**
 * The `basis=net` counterpart of {@link CATALOG_ACTION} (AECI-686): the live
 * table(s) behind each `catalog.*` series, and the timestamp a surviving row is
 * bucketed by.
 *
 * Deliberately a mirror of the map above rather than a field on it — the two are
 * different readings of the same key, and a reader comparing them side by side is
 * exactly how the additions/net distinction stays legible.
 *
 * Each series must read the SAME population as its Catalog totals card
 * (`catalogTotals` in `admin-catalog.ts`), or the column stops summing to the
 * card above it, which is the only reason `net` exists (§5.5 (5)).
 */
const CATALOG_NET_SOURCE: Partial<Record<AdminMetricKey, readonly CatalogNetArm[]>> = {
  'catalog.products_created': [{ table: products, createdAt: products.createdAt }],
  // Both delivered-tier tables, as the totals card counts them (AECI-721 lockstep,
  // AECI-1074). Reading `integrations` alone left the column 51 rows short in
  // production and made every cross-table move (AECI-888) read as a removal.
  // `live` (AECI-1010, AECI-1091): a retired integration or pair is still a row but
  // is not in the catalogue, exactly as the card treats it.
  'catalog.integrations_created': [
    { table: integrations, createdAt: integrations.createdAt, live: liveIntegrationWhere },
    {
      table: connectorEvidencedPairs,
      createdAt: connectorEvidencedPairs.createdAt,
      live: liveEvidencedPairWhere,
    },
  ],
  'catalog.vendors_created': [{ table: vendors, createdAt: vendors.createdAt }],
  'catalog.claims_created': [{ table: claims, createdAt: claims.createdAt }],
};

/**
 * Metrics served from `metrics_daily` and NOTHING else (AECI-745).
 *
 * There is exactly one, and it is not an optimization: computing
 * `traffic.page_views_human_after_automation` live means running the swarm
 * detector once per day in the window — about seven D1 reads a day, so ~210 for
 * the 30-day chart every other metric answers in one query. The stored row is the
 * only affordable path, so a day with no stored row is reported as ABSENT rather
 * than zero-filled. A zero would read as "nobody visited", which is the opposite
 * of "we have not measured this day yet".
 *
 * Since AECI-1460 the key is also frozen (`FROZEN_METRIC_KEYS`): no writer, so
 * every day after the cut-over reads as absent. The stored rows before it are
 * history and stay readable here.
 */
export function metricIsSnapshotOnly(metric: AdminMetricKey): boolean {
  return metric === 'traffic.page_views_human_after_automation';
}

/** Metrics that read `page_views` and can therefore be ASN-filtered. Everything
 *  else returns a null `excluding_internal` — there is no ASN on a catalog row to
 *  filter against, and pretending otherwise would be the "silently substituted
 *  figure" §1.1 forbids.
 *
 *  A snapshot-only metric is excluded despite being `traffic.*`: the internal
 *  filter deliberately bypasses the snapshot (a stored row cannot carry a
 *  config-dependent figure), and with no live path to fall back to there would be
 *  nothing left to serve. */
export function metricSupportsInternalFilter(metric: AdminMetricKey): boolean {
  return metric.startsWith('traffic.') && !metricIsSnapshotOnly(metric);
}

/** One day-bucketed series for `metric`, zero-filled, plus the window total.
 *  Both come back in unfiltered/filtered pairs where the metric supports it. */
export async function metricSeries(
  db: Db,
  metric: AdminMetricKey,
  w: UtcWindow,
  filter: InternalFilterState,
  basis: AdminMetricBasis = 'additions',
): Promise<{ perDay: Map<string, number>; perDayFiltered: Map<string, number> | null }> {
  const filterable = metricSupportsInternalFilter(metric) && filter.applied;

  // `net` is resolved BEFORE the per-metric branches below, so it can never fall
  // through to the audit-log path and quietly serve additions under a `net` label.
  // The route rejects `net` on a non-catalog metric, so an unmapped key here is a
  // programming error rather than a caller's.
  if (basis === 'net') {
    const source = CATALOG_NET_SOURCE[metric];
    /* c8 ignore next 5 -- unreachable: the route rejects `net` outside `catalog.*`. */
    if (!source) {
      throw new ApiError(400, 'VALIDATION_FAILED', `basis=net is not available for ${metric}`, {
        field: 'basis',
      });
    }
    return {
      perDay: await catalogRowsPerDay(db, w, source),
      perDayFiltered: null,
    };
  }

  if (metric === 'traffic.unique_visitors') {
    // Distinct-visitor counts do not sum across days, so each bucket is its own
    // aggregate — a day-grouped `count(distinct …)` is exactly right here and is
    // NOT the same as the window's distinct total (a visitor on three days counts
    // three times in the series, once in the total). Stated so the chart and the
    // headline number reading differently is understood rather than reported.
    const expr = sql<number>`count(distinct coalesce(${pageViews.userAgentHash}, '') || '|' || coalesce(${pageViews.cfAsn}::text, ''))`;
    const run = async (extra?: SQL): Promise<Map<string, number>> => {
      const rows = await db
        .select({ day: pageViewDay, value: expr })
        .from(pageViews)
        .where(and(inWindow(pageViews.createdAt, w), HUMAN, extra))
        .groupBy(pageViewDay);
      return new Map(rows.map((r) => [r.day, Number(r.value)]));
    };
    return {
      perDay: await run(),
      perDayFiltered: filterable ? await run(filter.predicate) : null,
    };
  }

  if (metricIsSnapshotOnly(metric)) {
    // Unreachable through `GET /api/admin/metrics/timeseries`, which never calls
    // the live path for a snapshot-only metric. Thrown rather than silently
    // returning an empty map so a NEW caller that reaches here finds out, instead
    // of rendering a flat zero line that looks like a measured quiet month.
    throw new ApiError(
      400,
      'VALIDATION_FAILED',
      `${metric} has no live series; it is served from metrics_daily only`,
      { field: 'metric' },
    );
  }

  if (metric === 'traffic.page_views_human' || metric === 'traffic.page_views_bot') {
    const population = metric === 'traffic.page_views_human' ? HUMAN : BOT;
    const base = and(inWindow(pageViews.createdAt, w), population);
    return {
      perDay: await pageViewsPerDay(db, base),
      perDayFiltered: filterable ? await pageViewsPerDay(db, and(base, filter.predicate)) : null,
    };
  }

  if (metric === 'accounts.sign_ins_new') {
    return { perDay: await profilesPerDay(db, w), perDayFiltered: null };
  }

  const action = CATALOG_ACTION[metric];
  /* c8 ignore next 3 -- unreachable: the Zod enum admits no other member. */
  if (!action) {
    throw new ApiError(400, 'VALIDATION_FAILED', `Unsupported metric ${metric}`, {
      field: 'metric',
    });
  }
  return { perDay: await auditEventsPerDay(db, w, action), perDayFiltered: null };
}

/** One day's stored snapshot: the value, and whether it was reconstructed by the
 *  P2.1 backfill rather than captured on the day. */
export interface SnapshotPoint {
  value: number;
  reconstructed: boolean;
}

/**
 * The `metrics_daily` rows covering `w` for one metric (AECI-581 / §7.1) —
 * the storage half of the swap `metricSeries` aggregates live.
 *
 * Days with no row simply do not appear: the caller falls back to live
 * aggregation for those, which is what keeps a window spanning the snapshot
 * boundary continuous. `day` is `YYYY-MM-DD` TEXT and `w.fromDay`/`w.toDay` are
 * inclusive calendar labels, so a plain `BETWEEN` on the text column is exact —
 * the same lexical=chronological property the rest of this module relies on.
 *
 * `value` is stored REAL (so a future ratio metric needs no migration) but every
 * metric in the vocabulary today is a count, and the wire schema is an integer —
 * hence the round.
 */
export async function snapshotSeries(
  db: Db,
  metric: AdminMetricKey,
  w: UtcWindow,
): Promise<Map<string, SnapshotPoint>> {
  const rows = await db
    .select({ day: metricsDaily.day, value: metricsDaily.value, source: metricsDaily.source })
    .from(metricsDaily)
    .where(
      and(
        eq(metricsDaily.metric, metric),
        gte(metricsDaily.day, w.fromDay),
        lte(metricsDaily.day, w.toDay),
      ),
    );
  return new Map(
    rows.map((r) => [
      r.day,
      { value: Math.round(r.value), reconstructed: r.source === 'reconstructed' },
    ]),
  );
}

// ─── Breakdown dimensions ────────────────────────────────────────────────────

/** The grouped column per dimension. `product` is handled separately — it joins. */
const DIMENSION_COLUMN = {
  source: pageViews.referrerSource,
  country: pageViews.cfCountry,
  path: pageViews.path,
  bot: pageViews.botName,
  asn: pageViews.cfAsn,
} as const;

/**
 * Display fallback for a null group key. These are NOT user-facing translations —
 * the UI keys off `row.key === null` and renders its own localized placeholder;
 * `label` exists so a curl / log line is readable, exactly like an `AdminNote`'s
 * `message`. `Other bot` matches the digest's own fallback so the two agree.
 */
const NULL_LABEL: Record<AdminBreakdownDimension, string> = {
  source: 'Unattributed',
  country: 'Unknown',
  path: 'Unknown',
  product: 'Unknown',
  bot: 'Other bot',
  asn: 'Unknown',
};

export interface BreakdownPage {
  rows: AdminBreakdownRow[];
  /** Distinct groups in the window (the paginated `total`). */
  groups: number;
  /**
   * The population's total for the window, read off the grouped statement
   * (AECI-2225), or `undefined` when the dimension's groups do not partition the
   * population (`product`) and the caller must count it separately.
   */
  windowTotal?: AdminCount;
}

/**
 * The distinct-group count, read off the page itself (AECI-1492).
 *
 * Window functions run after GROUP BY and before LIMIT, so `count(*) over ()`
 * on a grouped statement is the number of groups in the whole window, repeated
 * on every row of the page. That folds the paginated `total` into the statement
 * that fetches the page. It used to be a second statement that walked the
 * window again, so a breakdown request walked `page_views` twice. Measured on
 * prod 2026-10-27, the `traffic=all` product breakdown read 660K rows per walk
 * over a 265K-row table: the cost was per-row work after the range, and the
 * second walk doubled it.
 *
 * The `exclude_internal` pass is still its own statement. It runs only when
 * `ANALYTICS_INTERNAL_ASNS` is set, which no tier sets (`environments.md`), and
 * folding it in would need a second count column from the shared helper.
 */
const GROUPS_IN_RESULT = sql<number>`count(*) over ()`.mapWith(Number);

/**
 * The window's row total, read off the same grouped statement (AECI-2225).
 *
 * `sum(count(*)) over ()` adds every group's count, NULL bucket included, so on a
 * dimension whose groups partition the population it IS `window_total`. That
 * holds for every dimension except `product`, where a pair-page view counts once
 * per endpoint and most views name no product. Before this, each of the six
 * breakdowns the Traffic screen loads ran a separate `count(*)` over the same
 * window, the same figure six times. On demo that was ~0.4 s of D1 time per copy
 * for the 30-day bot window, and it is what tipped one filter click past D1's
 * per-database budget (`D1 DB is overloaded`).
 */
const WINDOW_ROWS_IN_RESULT = sql<number>`sum(count(*)) over ()`.mapWith(Number);

/**
 * `total` for one page. A page past the end has no row to carry the window
 * value, and `total` must still be the distinct-group count (`API_CONTRACTS.md`),
 * so only that case re-runs the statement for its first row. An empty first page
 * means an empty window.
 */
async function groupsTotal(
  rows: readonly { groups: number }[],
  page: number,
  firstRow: () => Promise<readonly { groups: number }[]>,
): Promise<number> {
  if (rows[0]) return rows[0].groups;
  if (page === 1) return 0;
  return (await firstRow())[0]?.groups ?? 0;
}

/** {@link groupsTotal}'s twin for the window row total: same page-past-the-end
 *  rule, same single re-run of the first row. */
async function windowRowsTotal(
  rows: readonly { windowRows: number }[],
  page: number,
  firstRow: () => Promise<readonly { windowRows: number }[]>,
): Promise<number> {
  if (rows[0]) return rows[0].windowRows;
  if (page === 1) return 0;
  return (await firstRow())[0]?.windowRows ?? 0;
}

/**
 * One page of grouped counts, ordered by views desc with the key as a stable
 * tiebreak so pagination cannot repeat or skip a group across pages (the AECI-99
 * rule).
 *
 * NULL keys are surfaced as their own bucket rather than dropped, so the page
 * reconciles against `window_total` — dropping them is how a source breakdown
 * quietly starts claiming 100% attribution it does not have.
 */
export async function breakdown(
  db: Db,
  dimension: AdminBreakdownDimension,
  w: UtcWindow,
  traffic: AdminTrafficPopulation,
  filter: InternalFilterState,
  page: number,
  perPage: number,
): Promise<BreakdownPage> {
  const base = and(inWindow(pageViews.createdAt, w), populationPredicate(traffic));
  const offset = (page - 1) * perPage;

  if (dimension === 'product') {
    // AECI-929 (§13 D25): a product's views include the integration pair pages it
    // is an endpoint of, so a pair-page view counts once for EACH endpoint. The
    // window total is still a count of rows, so on this dimension the groups can
    // sum past it by the number of pair rows; product views were never the whole
    // window anyway (a vendor or browse page names no product).
    //
    // AECI-1492: the views are grouped on the attributed id BEFORE `products` is
    // joined, so the join probes `products` once per group rather than once per
    // attributed view. An id that resolves to no product drops at the join, the
    // same groups the old join-then-group shape produced.
    const attributed = (where: SQL | undefined) => {
      const av = productAttributedViews(db, where);
      const grouped = db
        .select({
          productId: sql<string>`${av.productId}`.as('grouped_product_id'),
          views: count().as('n'),
        })
        .from(av.views)
        .groupBy(av.productId)
        .as('grouped');
      return { av, grouped };
    };
    const { av, grouped } = attributed(base);
    const pageOf = (limit: number, off: number) =>
      db
        .with(av.cte)
        .select({
          id: products.id,
          name: products.name,
          slug: products.slug,
          views: grouped.views,
          groups: GROUPS_IN_RESULT,
        })
        .from(grouped)
        .innerJoin(products, eq(grouped.productId, products.id))
        .orderBy(desc(grouped.views), asc(products.id))
        .limit(limit)
        .offset(off);
    const rows = await pageOf(perPage, offset);

    const filtered = filter.applied
      ? await (async () => {
          const f = attributed(and(base, filter.predicate));
          const out = await db
            .with(f.av.cte)
            .select({ id: f.grouped.productId, views: f.grouped.views })
            .from(f.grouped);
          return new Map(out.map((r) => [r.id, r.views]));
        })()
      : null;

    return {
      groups: await groupsTotal(rows, page, () => pageOf(1, 0)),
      rows: rows.map((r) => ({
        key: r.id,
        label: r.name,
        ref: { id: r.id, name: r.name, slug: r.slug },
        views: r.views,
        views_excluding_internal: filtered ? (filtered.get(r.id) ?? 0) : null,
        // Products have no ASN. Explicit rather than omitted so the field is
        // present on every row of every dimension and a reader never has to know
        // which dimensions populate it.
        asn_registry: null,
      })),
    };
  }

  const column = DIMENSION_COLUMN[dimension];
  // Views desc, then named groups before the NULL bucket, then the key — a
  // deterministic total order, so pagination cannot repeat or skip a group
  // (AECI-99). The explicit `IS NULL` sort beats `NULLS LAST`: SQLite ascending
  // puts NULL first, and an unattributed bucket should not outrank a named source
  // that drew the same number of views.
  //
  // The key is compared case-insensitively first (AECI-825) so `Google` and
  // `google` sit together, then by the RAW column: NOCASE calls that pair equal,
  // and this query is paginated, so the second term is what keeps the order total.
  // The fold casts to text: `cf_asn` is an integer, which `lower` takes on SQLite but not
  // on Postgres. ASNs keep the text order they had.
  const pageOf = (limit: number, off: number) =>
    db
      .select({
        key: column,
        views: count(),
        groups: GROUPS_IN_RESULT,
        windowRows: WINDOW_ROWS_IN_RESULT,
      })
      .from(pageViews)
      .where(base)
      .groupBy(column)
      .orderBy(
        desc(count()),
        asc(sql`${column} IS NULL`),
        textAsc(sql`${column}::text`),
        asc(column),
      )
      .limit(limit)
      .offset(off);
  const rows = await pageOf(perPage, offset);

  const filtered = filter.applied
    ? new Map(
        (
          await db
            .select({ key: column, views: count() })
            .from(pageViews)
            .where(and(base, filter.predicate))
            .groupBy(column)
        ).map((r) => [r.key, r.views]),
      )
    : null;

  // A page past the end re-runs the first row once and serves both totals off it.
  // Memoised as a settled Promise: a Drizzle builder re-executes on every await.
  let firstRowMemo: Promise<Awaited<ReturnType<typeof pageOf>>> | undefined;
  const firstRow = () => (firstRowMemo ??= Promise.resolve(pageOf(1, 0)));
  const groups = await groupsTotal(rows, page, firstRow);
  const windowRows = await windowRowsTotal(rows, page, firstRow);

  // `dimension=asn` groups a numeric column, so the key is stringified for the
  // contract (`AdminBreakdownRowSchema.key` is `string | null` across every
  // dimension) and each group is annotated from the registry. One extra query for
  // the whole page, not one per row, and only on this dimension.
  const annotations =
    dimension === 'asn'
      ? await loadAsnAnnotations(
          db,
          rows.map((r) => r.key).filter((k): k is number => typeof k === 'number'),
        )
      : null;

  return {
    groups,
    rows: rows.map((r) => ({
      key: r.key === null ? null : String(r.key),
      // An ASN reads as `AS20001`, not a bare number — the same rendering the
      // Activity feed's visitor column uses, so the two screens name a network
      // the same way.
      label:
        r.key === null ? NULL_LABEL[dimension] : dimension === 'asn' ? `AS${r.key}` : String(r.key),
      ref: null,
      views: r.views,
      views_excluding_internal: filtered ? (filtered.get(r.key) ?? 0) : null,
      asn_registry:
        annotations && typeof r.key === 'number' ? (annotations.get(r.key) ?? null) : null,
    })),
    // The filtered map holds every group (it is not paginated), so its sum is the
    // filtered window total, again with no extra statement.
    windowTotal: {
      total: windowRows,
      excluding_internal: filtered ? [...filtered.values()].reduce((a, b) => a + b, 0) : null,
    },
  };
}

// ─── The Activity feed (§5.2) ────────────────────────────────────────────────

/**
 * How much of `user_agent_hash` the feed is allowed to expose.
 *
 * The truncation happens in SQL, not in the template, so the full hash never
 * leaves the API. §9.7 permits "a truncated hash as a pseudonymous visitor id"
 * and forbids correlation beyond that; doing it here makes that a property of the
 * query rather than a habit of the UI.
 */
const VISITOR_HASH_CHARS = 8;

/** The feed's user-facing column filters, straight off the parsed query. */
export interface PageViewFilterInput {
  source?: string;
  country?: string;
  path_contains?: string;
  /** Exact `writer_provenance`, or the null sentinel (AECI-871). */
  writer?: string;
  /** The row's latest D19 class, or the null sentinel (AECI-1461). */
  class?: string;
}

/**
 * The `WHERE` fragment for the feed's `source` / `country` / `path_contains` /
 * `writer` / `class` filters, or `undefined` when none are set.
 *
 * `ADMIN_PAGE_VIEW_NULL_FILTER` selects the NULL bucket that `breakdown()`
 * surfaces as `key: null` — a query string cannot carry a null, and those rows
 * are a real population (every row before August 2026 has a NULL
 * `referrer_source`), so they need to be selectable rather than merely visible.
 *
 * This is deliberately NOT where the `/admin/*` exclusion lives: that is a floor
 * beneath these filters, folded into {@link inWindow} (§13 D12).
 */
export function pageViewFilterPredicate(f: PageViewFilterInput): SQL | undefined {
  const source =
    f.source === undefined
      ? undefined
      : f.source === ADMIN_PAGE_VIEW_NULL_FILTER
        ? isNull(pageViews.referrerSource)
        : eq(pageViews.referrerSource, f.source);

  const country =
    f.country === undefined
      ? undefined
      : f.country === ADMIN_PAGE_VIEW_NULL_FILTER
        ? isNull(pageViews.cfCountry)
        : eq(pageViews.cfCountry, f.country);

  const path =
    f.path_contains === undefined ? undefined : likeContains(pageViews.path, f.path_contains);

  // AECI-871. The null bucket is the one that matters most here and will be the
  // bulk of the table for a while: `writer_provenance` starts on the day it shipped
  // and is not backfillable, so "no trusted provenance" has to be selectable rather
  // than just absent from the other buckets.
  const writer =
    f.writer === undefined
      ? undefined
      : f.writer === ADMIN_PAGE_VIEW_NULL_FILTER
        ? isNull(pageViews.writerProvenance)
        : eq(pageViews.writerProvenance, f.writer);

  // AECI-1461. Per row, at the row's latest classification. See the helper.
  const cls = f.class === undefined ? undefined : latestClassPredicate(f.class);

  return and(source, country, path, writer, cls);
}

export interface PageViewPage {
  rows: AdminPageViewRow[];
  /** Rows matching every applied filter — the paginated `total`. */
  total: number;
}

/**
 * One page of the reverse-chronological visit feed, entity-hydrated.
 *
 * Three things here are load-bearing:
 *
 * **The base predicate comes from {@link inWindow}.** That is the single choke
 * point that folds in `EXCLUDE_OPERATOR_TRAFFIC` — §13 D12's retroactive
 * `/admin/*` + `/account` exclusion, applied *beneath* the caller's filters so no
 * combination of query parameters can surface an operator row. Hand-rolling the
 * range here would silently lose it.
 *
 * **Ordering is `created_at DESC, id DESC`.** `page_views.id` is an autoincrement
 * integer PK, so the pair is a strict total order and pagination can neither
 * repeat nor skip a row when several visits share a timestamp (the AECI-99 rule
 * `admin-requests.ts` and {@link breakdown} both follow).
 *
 * **Hydration reuses `resolveRequestTargets`.** One batched `IN (...)` per target
 * table over the page, never per row. A row carries `product_id` XOR `vendor_id`;
 * both are UUIDs, so the single returned map cannot collide. A taxonomy row
 * (`/categories/:slug`) carries neither and resolves to `null`, as does a row whose
 * entity has since been deleted.
 *
 * AECI-585 made that taxonomy null *fixable* without making it fixed: ingest now
 * stores `taxonomy_kind` / `taxonomy_id` / `concrete_path`, but that issue was
 * scoped to the write side, so this query does not select them and the feed still
 * renders a taxonomy row as its bare route pattern. Hydrating them is a follow-up —
 * the data is there now, which it was not before.
 */
export async function listPageViews(
  db: Db,
  w: UtcWindow,
  traffic: AdminTrafficPopulation,
  filter: InternalFilterState,
  extra: SQL | undefined,
  page: number,
  perPage: number,
): Promise<PageViewPage> {
  const where = and(
    inWindow(pageViews.createdAt, w),
    populationPredicate(traffic),
    extra,
    filter.predicate,
  );

  const [raw, total] = await Promise.all([
    db
      .select({
        id: pageViews.id,
        createdAt: pageViews.createdAt,
        isBot: pageViews.isBot,
        botName: pageViews.botName,
        visitorHash: sql<
          string | null
        >`substr(${pageViews.userAgentHash}, 1, ${VISITOR_HASH_CHARS})`,
        cfAsn: pageViews.cfAsn,
        cfCountry: pageViews.cfCountry,
        cfColo: pageViews.cfColo,
        path: pageViews.path,
        productId: pageViews.productId,
        vendorId: pageViews.vendorId,
        referrerSource: pageViews.referrerSource,
        referrer: pageViews.referrer,
        writerProvenance: pageViews.writerProvenance,
        clientVerdict: pageViews.clientVerdict,
        privacySignal: pageViews.privacySignal,
      })
      .from(pageViews)
      .where(where)
      .orderBy(desc(pageViews.createdAt), desc(pageViews.id))
      .limit(perPage)
      .offset((page - 1) * perPage),
    countPageViewRows(db, where),
  ]);

  // All three hydrations are per-PAGE, not per-row: one `IN (…)` for the entities,
  // one for the registry and one for the stored classifications (AECI-1345), issued
  // together. A 50-row page therefore costs three extra round trips regardless of
  // how many distinct ASNs it contains.
  const [entities, annotations, classifications] = await Promise.all([
    resolveRequestTargets(
      db,
      raw.flatMap((r) =>
        r.productId
          ? [{ targetType: 'product', targetId: r.productId }]
          : r.vendorId
            ? [{ targetType: 'vendor', targetId: r.vendorId }]
            : [],
      ),
    ),
    loadAsnAnnotations(
      db,
      raw.map((r) => r.cfAsn).filter((a): a is number => typeof a === 'number'),
    ),
    readRowClassifications(
      db,
      raw.map((r) => r.id),
    ),
  ]);

  return {
    total,
    rows: raw.map((r): AdminPageViewRow => {
      const entityId = r.productId ?? r.vendorId;
      return {
        id: r.id,
        created_at: r.createdAt,
        is_bot: r.isBot,
        bot_name: r.botName,
        visitor_hash: r.visitorHash,
        cf_asn: r.cfAsn,
        cf_country: r.cfCountry,
        cf_colo: r.cfColo,
        path: r.path,
        entity_type: r.productId ? 'product' : r.vendorId ? 'vendor' : null,
        entity: entityId ? (entities.get(entityId) ?? null) : null,
        referrer_source: r.referrerSource,
        referrer: r.referrer,
        // The trusted counterpart to `referrer_source` above (AECI-871): that is
        // what the request claimed, this is what our SSR Worker stamped. Null on
        // every row written before it shipped, and not backfillable.
        writer_provenance: r.writerProvenance,
        // Evidence about the request's shape (AECI-658), never an identity and
        // never an input to `is_bot`. Rendered beside the writer (AECI-877).
        client_verdict: r.clientVerdict,
        // Read-time only. `is_bot` above is untouched by this — see
        // `lib/asn-registry.ts` for why the two must not be merged.
        asn_registry: r.cfAsn === null ? null : (annotations.get(r.cfAsn) ?? null),
        // AECI-1345. The latest stored D19 class, read-time like the registry above.
        // Null = not classified, never a class (§6.10).
        classification: classifications.get(r.id) ?? null,
        // AECI-1386. NULL on history reads as false, as the schema comment says.
        privacy_signal: r.privacySignal === true,
      };
    }),
  };
}

// ─── The honesty envelope ────────────────────────────────────────────────────

const SEVERITY: Record<AdminNoteCode, 'info' | 'warn'> = {
  partial_day: 'info',
  bot_classification_incomplete: 'warn',
  referrer_source_incomplete: 'warn',
  // `info`, not `warn`: it is a permanent property of the `Referer` header, true
  // of every source breakdown that will ever render, and not a condition anyone
  // can act on or clear. A standing caveat styled as a warning trains the
  // operator to skip the warnings that are actionable.
  referrer_source_is_unverified: 'info',
  direct_is_mixed_bucket: 'info',
  visitor_definition_approximate: 'info',
  // AECI-827. `info` on the standard test: a reader who misses it still reads the
  // figures correctly — it only explains why the last month of the chart can
  // shift under them. Deliberately NOT a `warn`: nothing is broken, nobody can
  // act on it, and the 00:15 re-check clears it on its own once the window rolls
  // past. See ADR 0027.
  series_within_operator_lookback: 'info',
  // AECI-869. `warn`, and it is the strongest reading of the standard test on
  // this map: a reader who misses this does not merely misread a figure, they
  // trust one that had no input. Every network-based exclusion treats a NULL
  // `cf_asn` as "no evidence", so a telemetry outage removes exclusions rather
  // than erroring, and the day reads as quiet. Gated on the coverage ratio, so it
  // clears on its own the moment the pipe is fixed.
  arrival_telemetry_unavailable: 'warn',
  // Also `warn`, and for the same reason one step removed: the chart silently
  // mixes measured days with blind ones, so a reader who
  // misses it reads an artifact of missing input as a change in traffic.
  series_spans_degraded_days: 'warn',
  catalog_series_is_additions_only: 'warn',
  catalog_series_starts_at: 'info',
  // AECI-686. `info`: under `basis=net` the figures ARE the live catalog, so a
  // reader who misses the note still reads them correctly — it only explains why
  // last month's number may be smaller next week. The claims caveat is a `warn`
  // on the standard test: a reader who misses it concludes no claims existed
  // before August, which is false. Promote rewrites the rows, not the history.
  catalog_series_is_surviving_rows: 'info',
  catalog_claims_recreated_by_promote: 'warn',
  internal_filter_unavailable: 'info',
  internal_filter_applied: 'info',
  requires_recompute: 'info',
  algolia_credentials_absent: 'info',
  // A cron whose last run cannot be observed at all is a real observability gap,
  // not a footnote. Since AECI-583 it means the job has not run since run
  // recording shipped (or was added since), which is still worth a `warn`.
  cron_liveness_unavailable: 'warn',
  // No longer emitted (AECI-583 persists the sweep); retained because removing a
  // code is a breaking change and the map must stay total over `AdminNoteCode`.
  orphan_sweep_not_persisted: 'info',
  // A stored observability record that cannot be parsed is a defect in the
  // recorder, not a caveat about the data.
  stored_result_unreadable: 'warn',
  // AECI-579 / P1.5. `warn` means a reader who misses the note draws a WRONG
  // conclusion — a one-stage funnel looks broken, and a flag disagreeing with
  // its artifact is a real defect. The trade note is `info`: it reframes a number
  // that is otherwise easy to misread as a backlog, but nothing is wrong.
  funnel_is_promoted_cohort_only: 'warn',
  trade_facet_sparse_by_design: 'info',
  // No longer emitted (AECI-534): the `has_api_docs` flag it checked is gone. Kept
  // because the map is total over `AdminNoteCode` and removing a code is breaking.
  api_docs_flag_inconsistent: 'warn',
  // AECI-581 / P2.1. `warn`, on the same test: a reader who misses it reads an
  // approximation as a measurement. §4 shows the pre-snapshot catalog segment can
  // only ever be approximate (827 `integration.created` events back 496 live rows).
  series_partly_reconstructed: 'warn',
  // AECI-586 / P5.1. Both `info`, and for the same reason: neither makes a number
  // wrong. Unattributed signups are real signups whose bucket is simply named
  // rather than hidden, and the resubscribe caveat narrows a claim ("churn is
  // exact") without contradicting it — a reader who misses either still reads the
  // figures correctly, which is the `warn` test.
  utm_attribution_incomplete: 'info',
  audience_history_is_current_state: 'info',
  // AECI-722 — the connector admin surface. Three `warn` and one `info`, on the
  // same test the rest of this map uses: does a reader who MISSES the note draw a
  // wrong conclusion?
  //
  // `connector_evidenced_pairs_empty` — yes. An empty delivered lane looks like
  // "this connector delivers nothing", when it actually means AECI-721 has not run.
  // `reachable_never_counted` — yes, and this is the lane's founding distinction
  // (§13.1): reading a pair-page count as delivered integrations is exactly the
  // capability-sold-as-delivery conflation the whole connector lane exists to
  // refuse.
  // `publication_gate_inputs_only` — yes. A row rendered here is NOT thereby
  // publishable; two of §13.7's four clauses are not evaluated on this screen.
  // `stub_actions_never_fetched` — no. It narrows what a null `action_count`
  // means without making any figure on the page wrong, which is the `info` case.
  connector_evidenced_pairs_empty: 'warn',
  reachable_never_counted: 'warn',
  publication_gate_inputs_only: 'warn',
  stub_actions_never_fetched: 'info',
  // AECI-1345 — the D19 classification block. `classification_unresolved_share` is
  // a `warn` on the standard test: a reader who misses it reads a class split whose
  // largest bucket is "we could not tell" as a confident one. Gated, so it clears
  // when the share falls back under the threshold. The other two are `info`: the
  // seam note explains a flagged change the figures already honour, and the
  // heuristic note is the standing caveat on what the classes mean.
  classification_unresolved_share: 'warn',
  classification_version_seam: 'info',
  classification_is_heuristic: 'info',
  // AECI-1346 — a §3d collection-method change inside the chart window. `info`:
  // it explains a boundary the figures already honour. A non-comparable row nulls
  // the deltas that span it, so no figure on the screen is left wrong.
  collection_method_seam: 'info',
  // AECI-1460. `info`, gated on the reported day having no classes: the tables are
  // correct for what they say they count, and the note says they are unfiltered.
  tables_unclassified: 'info',
  // AECI-818 — the search console (§5.24.4, `API_CONTRACTS.md` §6.10). The gateway
  // caveat, the Inspection Tool caveat and the clamp are `info`: a reader who misses them still reads
  // the figures correctly. `crawler_label_unverified` is a `warn`, because the
  // older rows in the window may be spoofed user agents counted as crawls. An unset
  // public URL is a `warn`, because the empty lane list is not "nothing to do".
  crawl_coverage_is_gateway_arrivals: 'info',
  crawler_label_unverified: 'warn',
  crawl_window_clamped: 'info',
  crawler_label_includes_inspection_tool: 'info',
  public_site_url_unset: 'warn',
  // AECI-823 — the funnel (§5.24.7). Both `info`: the proxy note explains what the
  // figure already says it is, and an absent ingest omits stages rather than
  // zeroing them, so no figure on the panel is wrong.
  indexed_is_impression_lower_bound: 'info',
  search_ingest_absent: 'info',
  // A `warn`: the click totals read as 28 days and cover fewer, so a reader who
  // misses the note reads a figure that is too low.
  search_window_incomplete: 'warn',
  // AECI-940, the vendor Performance report (`VENDOR_PERFORMANCE_SPEC.md` §4.4). On the
  // standard test: a stale search pull and a failed section leave figures a reader would
  // misread as current or complete, so they `warn`. The other four explain a reading
  // that is still correct, so they are `info`.
  days_unclassified: 'info',
  search_console_not_connected: 'info',
  search_console_stale: 'warn',
  pair_attribution_starts_at: 'info',
  small_group_suppressed: 'info',
  partial_failure: 'warn',
  // A total that covers fewer days than the window reads as a fall: `warn`.
  window_partly_measured: 'warn',
  // A dated seam, like `pair_attribution_starts_at` and the classifier version seam:
  // it explains a change in what was counted, and the figures on each side stand.
  in_app_navigation_counted_from: 'info',
  // Click totals over fewer days than the window read as a fall: `warn`.
  outbound_clicks_partial: 'warn',
  // A day cut at the row cap: its click totals are a floor.
  outbound_clicks_truncated: 'warn',
};

/** Build a note. `message` is the untranslated operator fallback; the UI renders
 *  localized prose from `code` + `params` (§9.4). */
export function note(
  code: AdminNoteCode,
  message: string,
  params?: Record<string, string | number>,
): AdminNote {
  return { code, severity: SEVERITY[code], message, ...(params ? { params } : {}) };
}

/** Rows in the window whose `is_bot` was never classified. They read as HUMAN
 *  under the digest's predicate — the whole reason the note exists. */
async function countUnclassifiedRows(db: Db, w: UtcWindow): Promise<number> {
  return countPageViewRows(
    db,
    and(inWindow(pageViews.createdAt, w), sql`${pageViews.isBot} IS NULL`),
  );
}

/** Human rows in the window with no `referrer_source`. Not backfillable — the
 *  header was never stored — so a source breakdown must declare it. */
async function countMissingReferrerSource(db: Db, w: UtcWindow): Promise<number> {
  return countPageViewRows(
    db,
    and(inWindow(pageViews.createdAt, w), HUMAN, sql`${pageViews.referrerSource} IS NULL`),
  );
}

/** The earliest `audit_log` row, or null on an empty log. A `catalog.*` window
 *  reaching back past this reads zero for want of data, not for want of activity.
 *
 *  `substr(min(…))`, never `min(substr(…))` (AECI-1484): a bare `min()` on an
 *  indexed column is one index probe, and wrapping the column first walks every
 *  entry. The two agree because the day prefix of an ISO string is monotonic
 *  under BINARY ordering. {@link earliestCatalogRowDay} has the same shape. */
export async function earliestAuditDay(db: Db): Promise<string | null> {
  const [row] = await db
    .select({ day: sql<string | null>`substr(min(${auditLog.createdAt}), 1, 10)` })
    .from(auditLog);
  return row?.day ?? null;
}

/**
 * `catalog.*` series whose RECONSTRUCTED segment is measured from the catalog
 * table itself rather than from `audit_log` (AECI-684 / §4's exception, §7.1).
 *
 * **This is a property of one segment, not of the series.** On `basis=additions`
 * the live fallback and the 00:15 cron both count `*.created` events via
 * {@link CATALOG_ACTION} — `metrics-snapshot.ts` routes every catalog key through
 * `computeFlowMetric`, which is `metricSeries` — while `metrics-backfill.ts`
 * reconstructs the pre-snapshot days from `products.created_at`. So a window
 * spanning the snapshot boundary is served from two different definitions, and
 * §7.1 adopts that split deliberately: `product.created` covers 131 of 171 rows,
 * and `products.created_at` IS the exact first-promote timestamp (§13 D6).
 *
 * Named here so {@link earliestCatalogRowDay} and the route's notes can say which
 * series that applies to instead of asserting "the audit log" for all four. It
 * has exactly one member, and adding a second is a decision rather than a
 * refactor. AECI-1037 made that decision for `catalog.vendors_created` on
 * 2026-09-22: it stays on the audit log, because the screen reads `basis=net`,
 * which already buckets every live vendor by `vendors.created_at`.
 */
const CATALOG_MEASURED_BACKFILL: Partial<Record<AdminMetricKey, string>> = {
  'catalog.products_created': 'products.created_at',
};

/**
 * Where a `catalog.*` series' two `basis=additions` segments actually come from.
 *
 * `liveAction` is the `audit_log.action` the cron and the live fallback count.
 * `reconstructedFrom` is the column `metrics-backfill.ts` measures the
 * pre-snapshot days from, or null when that series reconstructs from `audit_log`
 * too — which is the case for three of the four, and is why the un-split note
 * text stayed correct for them.
 */
export function catalogSeriesProvenance(
  metric: AdminMetricKey,
): { liveAction: string; reconstructedFrom: string | null } | null {
  const liveAction = CATALOG_ACTION[metric];
  if (!liveAction) return null;
  return { liveAction, reconstructedFrom: CATALOG_MEASURED_BACKFILL[metric] ?? null };
}

/**
 * The earliest `created_at` in the catalog table behind `metric` — the true floor
 * of a {@link CATALOG_MEASURED_BACKFILL} series, which is NOT the audit log's.
 *
 * Surviving rows only, so this floor can rise as old rows are removed. That is
 * the same restatement `catalog_series_is_surviving_rows` declares for
 * `basis=net`, and it is why the note built on this reports it as the catalog's
 * own first row rather than as the series' permanent start.
 */
export async function earliestCatalogRowDay(
  db: Db,
  metric: AdminMetricKey,
): Promise<string | null> {
  const source = CATALOG_NET_SOURCE[metric];
  /* c8 ignore next -- callers gate on catalogSeriesProvenance().reconstructedFrom, whose keys are a subset. */
  if (!source) return null;
  const days = await Promise.all(
    source.map(async ({ table, createdAt, live }) => {
      const [row] = await db
        .select({ day: sql<string | null>`substr(min(${createdAt}), 1, 10)` })
        .from(table)
        .where(live);
      return row?.day ?? null;
    }),
  );
  return days.reduce<string | null>(
    (min, d) => (d !== null && (min === null || d < min) ? d : min),
    null,
  );
}

/**
 * The earliest day `metrics_daily` actually holds for `metric`, or null when it
 * holds none.
 *
 * Read so the route can disclose AECI-684's Defect 2 — the production backfill
 * was run with an explicit `--from 2026-06-23`, so the stored segment starts
 * after the catalog does and 43 products fall outside it. A caller asking for a
 * window that reaches before the stored floor gets zeros with no way to tell a
 * quiet period from an un-backfilled one, which is exactly what §1.1 forbids.
 */
export async function earliestStoredMetricDay(
  db: Db,
  metric: AdminMetricKey,
): Promise<string | null> {
  const [row] = await db
    .select({ day: sql<string | null>`min(${metricsDaily.day})` })
    .from(metricsDaily)
    .where(eq(metricsDaily.metric, metric));
  return row?.day ?? null;
}

/** The caveats every `page_views`-derived response owes its reader, derived from
 *  the window's actual contents and from the figures the caller is reporting.
 *
 *  Two kinds live here and the distinction is load-bearing. A **standing**
 *  caveat explains what a permanently-present figure MEANS, so it fires whether
 *  or not the window contains anything (`referrer_source_is_unverified`). A
 *  **gated** caveat describes something that may not have happened, so it is
 *  conditioned on the count it qualifies (`bot_classification_incomplete`,
 *  `referrer_source_incomplete`). A gated note emitted at zero has no referent on
 *  the screen, which is what AECI-836 fixed.
 *
 *  AECI-1460 removed the residual's four notes: the referrer floor, the
 *  operator-leak inference, and the automation filter's two states. */
export async function trafficNotes(
  db: Db,
  w: UtcWindow,
  opts: {
    unique?: boolean;
    sources?: boolean;
    /**
     * This window's arrival network-metadata coverage (AECI-869). Omitted means
     * "this response does not report it" and emits nothing.
     *
     * Passed already-measured rather than queried here, so the note, the digest's
     * own health line and the `arrival_telemetry` block the response returns all
     * come from one `readArrivalCfCoverage` call. Two reads of the same ratio is
     * how a note ends up disagreeing with the figure beside it.
     */
    arrivalCoverage?: ArrivalCfCoverage;
    /**
     * Days inside a multi-day series or delta on this response whose stored
     * coverage was below the bar, and how many days were asked for (AECI-869).
     *
     * Emits nothing at zero: a note that fires on a clean window has no referent,
     * which is the gated/standing distinction this function's docblock draws.
     */
    degradedDays?: { degraded: number; requested: number };
  } = {},
): Promise<AdminNote[]> {
  const out: AdminNote[] = [];

  const unclassified = await countUnclassifiedRows(db, w);
  if (unclassified > 0) {
    out.push(
      note(
        'bot_classification_incomplete',
        `${unclassified} page view(s) in this window have no bot classification and are counted as human. Backfill them with scripts/ops/2026-08-page-view-bot-backfill/.`,
        { rows: unclassified, window_from: w.fromDay, window_to: w.toDay },
      ),
    );
  }

  if (opts.sources) {
    const missing = await countMissingReferrerSource(db, w);
    if (missing > 0) {
      out.push(
        note(
          'referrer_source_incomplete',
          `${missing} human page view(s) in this window have no referrer source. Not backfillable — the header was never stored.`,
          { rows: missing },
        ),
      );
    }
    // Unconditional, and deliberately not gated on finding a forgery: the point
    // is that a forged source is INDISTINGUISHABLE from a real one in this data,
    // so "we didn't detect any" would itself be a claim the rows cannot support.
    // Production carries a confirmed example (2026-08-13, www.youtube.com — one
    // of five requests on one URL from three continents inside 1.9 seconds, the
    // referrer rotating Google → none → YouTube → none → ChatGPT).
    out.push(
      note(
        'referrer_source_is_unverified',
        'Source is derived from the client-supplied Referer header and is not verified — it is what the request claimed, not where it came from. A forged referrer is indistinguishable from a real one here, because §9.7 stores only the host.',
      ),
    );
    out.push(
      note(
        'direct_is_mixed_bucket',
        // Still true, and still emitted unconditionally: AECI-585 records
        // `navigation` at INGEST, so rows written from its deploy onward are
        // separable — but this endpoint does not group on that column yet, and no
        // row written before it ever can be. Narrowing the note to "only rows
        // before <date>" would claim a split the response does not perform.
        'Direct mixes true direct arrivals with in-app SPA navigation (the same-origin Referer classifies as Direct). Rows captured since AECI-585 store a navigation flag that separates them; this breakdown does not use it yet, and earlier rows cannot be separated at all.',
      ),
    );
  }

  // AECI-869. Emitted before the series note, because when it fires it is the
  // reason the day's classes cannot be trusted: the classifier's network inputs
  // key off `cf_asn`. The response's `notes` array is rendered in order.
  if (opts.arrivalCoverage && arrivalTelemetryDegraded(opts.arrivalCoverage)) {
    const { arrivals, arrivalsWithAsn } = opts.arrivalCoverage;
    out.push(
      note(
        'arrival_telemetry_unavailable',
        `${ARRIVAL_TELEMETRY_UNAVAILABLE_NOTE} Only ${arrivalsWithAsn} of ${arrivals} full-document arrivals in this window carried a cf_asn, so the datacentre classification, both automation groupings and the operator retro-join had no input. This window is not comparable with one that has telemetry.`,
        { arrivals, arrivals_with_asn: arrivalsWithAsn },
      ),
    );
  }

  // GATED on the count: on a window whose days were all measured there is nothing
  // on the screen for it to qualify.
  if (opts.degradedDays && opts.degradedDays.degraded > 0) {
    const { degraded, requested } = opts.degradedDays;
    out.push(
      note(
        'series_spans_degraded_days',
        `${degraded} of the ${requested} day(s) behind the trend line had no arrival network telemetry, so their figures are inflated by an unknown amount. Do not read a step across those days as a change in traffic.`,
        { degraded_days: degraded, requested },
      ),
    );
  }

  if (opts.unique) {
    out.push(
      note(
        'visitor_definition_approximate',
        'A visitor is a distinct (user_agent_hash, cf_asn) pair in the window. This over-counts on browser updates and under-counts behind shared NAT.',
      ),
    );
  }

  return out;
}

/**
 * The internal-filter note — one of the two always fires, so the reader is never
 * left guessing whether the ASN filter ran (§13 D10 constraint 2).
 *
 * **These messages speak for `ANALYTICS_INTERNAL_ASNS` and for nothing else.**
 * They used to say "every figure is unfiltered" and "the unfiltered figure is
 * always the primary one" — both true on this axis, both read as claims about
 * the whole response. On `/api/admin/overview` that sat beside a headline the
 * automation filter had already subtracted from (AECI-745) and the operator-leak
 * exclusion had already trimmed (AECI-683), so the response told the operator
 * its numbers were unfiltered while shipping a number filtered twice. AECI-752
 * narrowed the wording to the axis it owns; the UI string in
 * `apps/web/src/app/admin/admin-notes.ts` tracks these, so a `curl` and the
 * screen still tell the same story. There is ONE UI string since AECI-835 — the
 * second copy lived in `notes/admin-note-list.ts`, which is deleted.
 *
 * `message` stays operator text for curl and logs, so unlike the UI strings it
 * keeps naming the var and keeps distinguishing "unset" from "not requested" —
 * that is the actionable half, and `code` is the contract either way (§6).
 */
export function internalFilterNote(state: InternalFilterState): AdminNote {
  if (!state.applied) {
    return note(
      'internal_filter_unavailable',
      state.available
        ? 'Internal-network (ASN) filtering is configured but was not requested, so no company-network exclusion is applied to these figures. Other exclusions, where they apply, are reported in their own notes.'
        : 'ANALYTICS_INTERNAL_ASNS is unset, so internal-network (ASN) filtering is not configured and no company-network exclusion is applied to these figures. Other exclusions, where they apply, are reported in their own notes.',
    );
  }
  return note(
    'internal_filter_applied',
    `Figures are reported both including and excluding AS${state.asns.join(', AS')}. The figure that includes those networks is always the primary one.`,
    { asns: state.asns.join(',') },
  );
}
