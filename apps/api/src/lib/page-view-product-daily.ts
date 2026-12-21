/**
 * The per-product daily page-view rollup (AECI-2262, `DATABASE_SCHEMA.md` §9.18).
 *
 * ─── Why this exists ─────────────────────────────────────────────────────────
 *
 * The home "Most viewed" row read 30 days of raw `page_views` on every run: about
 * 419,000 rows and 1.9 s on production, on the database that serves public pages,
 * from the 07:00 `home-stats` cron and from the refresh after every promote. Trending
 * read 7 days the same way. Both now read closed days from this rollup and only the
 * partial first day and today from `page_views`.
 *
 * ─── The one rule: the same rows, counted the same way ───────────────────────
 *
 * A rollup row is built from exactly the rows the raw read would count: the
 * `NOT_INTERNAL` predicate, the pair fan-out from `product-attributed-views.ts`, the
 * `HUMAN` predicate as a column, and the class at one classifier version as a column.
 * `page-view-product-daily.spec.ts` proves the rollup read returns what the raw read
 * returns on the same data. Do not add a filter to one side only.
 *
 * ─── Why the last 32 days are rebuilt every night ────────────────────────────
 *
 * `NOT_INTERNAL`'s operator-pair rule looks `OPERATOR_PAIR_LOOKBACK_DAYS` (30) either
 * way. An operator row that lands today can make a visitor row from 29 days ago
 * internal. So a day's count is not final until 30 days after it, and the nightly run
 * rebuilds {@link ROLLUP_REBUILD_DAYS} days. The same rebuild picks up a row that
 * landed after its day closed (the page-view queue, AECI-2260). Between rebuilds those
 * two cases are the only way the rollup and the raw read differ.
 *
 * ─── Who writes it ───────────────────────────────────────────────────────────
 *
 * The `traffic-classify` job (`scheduled.ts`), right after it classifies yesterday,
 * so yesterday's rows carry their class. A classification backfill rebuilds each day
 * it classifies. One day is one `db.batch`: delete the day, insert it from
 * `page_views`, upsert its ledger row. The nightly run pauses before each day so the
 * 32 batches stay inside D1's per-database budget (AECI-2582). Derived and exempt
 * from `audit_log` (ADR 0022, 2026-12-06 amendment): the delete never loses anything
 * the same batch does not re-derive. The retention delete at 400 days rides the 03:00 prune's audit row.
 */

import { and, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  pageViewClassifications,
  pageViewProductDaily,
  pageViewProductDailyBuilds,
  pageViews,
} from '../db/schema';
import type { BatchTuple } from './audit';
import { HUMAN, NOT_INTERNAL } from './page-view-predicates';
import {
  attributedProductOf,
  HAS_PRODUCT_ATTRIBUTION,
  PAIR_FANOUT,
  productAttributedViews,
} from './product-attributed-views';
import { TRAFFIC_CLASSIFIER_VERSION, type TrafficClass } from './traffic-classifier';
import { runBatch } from '../db/batch';
import { isTrue } from '../db/dialect';

/** Days the nightly run rebuilds, ending yesterday. The 30-day operator lookback,
 *  plus the day itself, plus one for a row that lands late. */
export const ROLLUP_REBUILD_DAYS = 32;

/** `traffic_class` for a row with no classification at the build's version. */
export const ROLLUP_UNCLASSIFIED = 'unclassified';

const DAY_MS = 86_400_000;

function dayStartIso(day: string): string {
  return `${day}T00:00:00.000Z`;
}

/** `YYYY-MM-DD` shifted by whole UTC days. */
export function addDays(day: string, delta: number): string {
  return new Date(Date.parse(dayStartIso(day)) + delta * DAY_MS).toISOString().slice(0, 10);
}

function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

// ─── Build ───────────────────────────────────────────────────────────────────

/**
 * Rebuild one closed UTC day, at the current {@link TRAFFIC_CLASSIFIER_VERSION}.
 * Idempotent: a re-run replaces the day. Refuses today or later, because an open day
 * would be served from the rollup while it is still growing.
 */
export async function buildProductDailyDay(
  db: Db,
  day: string,
  now: Date = new Date(),
): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= utcDay(now)) {
    throw new RangeError(`page_view_product_daily: ${day} is not a closed UTC day`);
  }
  const version = TRAFFIC_CLASSIFIER_VERSION;
  // `"page_views"."id"` is spelled out on purpose. In a SELECT list over one table,
  // Drizzle renders `${pageViews.id}` as a bare `"id"`, which inside this subquery
  // binds to `pvc.id` and silently matches the wrong classification. The parity spec
  // caught exactly that.
  const trafficClass = sql<string>`coalesce((
      select pvc.class from ${pageViewClassifications} as pvc
       where pvc.page_view_id = "page_views"."id"
         and pvc.classifier_version = ${version}
    ), ${ROLLUP_UNCLASSIFIED})`;
  // Unaliased `page_views`, so `NOT_INTERNAL`'s correlated subquery correlates exactly
  // as it does in every raw reader.
  const src = db
    .select({
      productId: pageViews.productId,
      pairProductAId: pageViews.pairProductAId,
      pairProductBId: pageViews.pairProductBId,
      human: sql<number>`case when ${HUMAN} then 1 else 0 end`.as('human'),
      ownerVisit: sql<number>`case when ${isTrue(pageViews.isOwnerVisit)} then 1 else 0 end`.as(
        'owner_visit',
      ),
      trafficClass: trafficClass.as('traffic_class'),
    })
    .from(pageViews)
    .where(
      and(
        gte(pageViews.createdAt, dayStartIso(day)),
        lt(pageViews.createdAt, dayStartIso(addDays(day, 1))),
        NOT_INTERNAL,
        HAS_PRODUCT_ATTRIBUTION,
      ),
    )
    .as('src');
  const attributed = attributedProductOf(src.productId, src.pairProductAId, src.pairProductBId);

  // Every column, in table order, as `insert … select` requires.
  const insert = db.insert(pageViewProductDaily).select(
    db
      .select({
        day: sql<string>`${day}`.as('day'),
        productId: sql<string>`${attributed}`.as('product_id'),
        human: src.human,
        ownerVisit: src.ownerVisit,
        trafficClass: src.trafficClass,
        views: sql<number>`count(*)`.as('views'),
      })
      .from(src)
      .crossJoin(PAIR_FANOUT)
      .where(sql`${attributed} is not null`)
      .groupBy(attributed, sql`${src.human}`, sql`${src.ownerVisit}`, sql`${src.trafficClass}`),
  );
  const builtAt = now.toISOString();
  await runBatch(db, [
    db.delete(pageViewProductDaily).where(eq(pageViewProductDaily.day, day)),
    insert,
    db
      .insert(pageViewProductDailyBuilds)
      .values({ day, classifierVersion: version, builtAt })
      .onConflictDoUpdate({
        target: pageViewProductDailyBuilds.day,
        set: { classifierVersion: version, builtAt },
      }),
  ] as BatchTuple);
}

/**
 * How long the nightly rebuild waits before each day's batch (AECI-2582). D1 refuses a
 * database that spends too much in a 10-second window ("D1 DB is overloaded"). Each
 * day's insert-select reads the whole day of `page_views` with the correlated
 * `NOT_INTERNAL` check, and 32 of them back to back, right after the classify writes,
 * spent that budget on a heavy day (17,397 views on 2026-12-16). The pause spreads the
 * run over about 32 extra seconds of wall time, which a queue consumer has to spare.
 */
export const ROLLUP_DAY_PAUSE_MS = 1_000;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The nightly rebuild: {@link ROLLUP_REBUILD_DAYS} days ending `throughDay`, newest
 * first, so a run cut short has still built the days the reads use most. It waits
 * {@link ROLLUP_DAY_PAUSE_MS} before every day, the first included, so the first batch
 * does not land in the same D1 window as the classify writes. Throws on the first
 * failure; the job rethrows and the queue retries the whole run.
 */
export async function rebuildRecentProductDaily(
  db: Db,
  throughDay: string,
  now: Date = new Date(),
  days: number = ROLLUP_REBUILD_DAYS,
  pace: { sleep?: (ms: number) => Promise<void>; pauseMs?: number } = {},
): Promise<{ from: string; through: string; days: number }> {
  const sleep = pace.sleep ?? realSleep;
  const pauseMs = pace.pauseMs ?? ROLLUP_DAY_PAUSE_MS;
  for (let i = 0; i < days; i += 1) {
    await sleep(pauseMs);
    await buildProductDailyDay(db, addDays(throughDay, -i), now);
  }
  return { from: addDays(throughDay, -(days - 1)), through: throughDay, days };
}

// ─── Read ────────────────────────────────────────────────────────────────────

/**
 * Which views a read counts. Both are ANDed with `NOT_INTERNAL`.
 *
 * - `human`: the `HUMAN` predicate (trending). The class is ignored, so a day built at
 *   any classifier version serves it.
 * - `classes`: the view has a classification at `TRAFFIC_CLASSIFIER_VERSION` in one
 *   of `classes` (the "Most viewed" row). Only days built at that version serve it.
 */
export type ProductViewPopulation =
  | { kind: 'human' }
  | { kind: 'classes'; classes: readonly [TrafficClass, ...TrafficClass[]] };

/**
 * The raw-row form of a population over a raw segment `[start, end)`.
 *
 * `classes` is AECI-2379's day-driven list, not a per-view `EXISTS`. The `EXISTS`
 * was a point read on `page_view_classifications_view_version_idx` for every view
 * in the window, whatever its class. This list seeks `page_view_classifications_day_idx`
 * `(view_day, classifier_version, class)` once per day and class, so it reads only
 * the population's own rows, and `page_views` is then read by primary key. Same
 * multiset: one classification row per view at a version, and `view_day` is
 * `substr(page_views.created_at, 1, 10)` of an immutable column.
 *
 * The day list is a recursive CTE, so the statement binds a fixed number of
 * parameters whatever the segment. It runs from `start`'s day to `end`'s day, or
 * for an open segment to the day after `now`, so a view stamped a little ahead of
 * the clock still counts. `view_day` must stay an equality: a range on it walks every
 * class's rows for the whole window. It correlates nothing. `pageViews.id` is the
 * unaliased table, so a caller that aliases `pageViews` breaks it.
 */
export function rawPopulationPredicate(
  population: ProductViewPopulation,
  start: string,
  end: string | null,
  now: Date,
): SQL {
  if (population.kind === 'human') return HUMAN as SQL;
  const firstDay = start.slice(0, 10);
  const lastDay = end === null ? utcDay(new Date(now.getTime() + DAY_MS)) : end.slice(0, 10);
  return sql`${pageViews.id} in (
    with recursive population_days(day) as (
      select ${firstDay}
      union all
      select date(day, '+1 day') from population_days where day < ${lastDay}
    )
    select pvc.page_view_id from ${pageViewClassifications} as pvc
     where pvc.view_day in (select day from population_days)
       and pvc.classifier_version = ${TRAFFIC_CLASSIFIER_VERSION}
       and pvc.class in (${sql.join(
         population.classes.map((c) => sql`${c}`),
         sql`, `,
       )})
  )`;
}

/** One `[start, end)` slice of the window read from raw `page_views`. `end` null is
 *  open-ended, the same as the raw read's missing upper bound. */
interface RawSegment {
  start: string;
  end: string | null;
}

/**
 * Split `[since, ∞)` into raw segments and rollup days. The partial first day and
 * today are always raw. A full day in between comes from the rollup when `covered`
 * holds it, else it joins the neighbouring raw segment. Exported for the spec.
 */
export function planWindow(
  since: string,
  now: Date,
  covered: ReadonlySet<string>,
): { raw: RawSegment[]; rollupDays: string[] } {
  const today = utcDay(now);
  const sinceDay = since.slice(0, 10);
  const firstFull = since === dayStartIso(sinceDay) ? sinceDay : addDays(sinceDay, 1);
  if (firstFull >= today) return { raw: [{ start: since, end: null }], rollupDays: [] };

  const raw: RawSegment[] = [];
  const rollupDays: string[] = [];
  let open: string | null = since === dayStartIso(firstFull) ? null : since;
  for (let day = firstFull; day < today; day = addDays(day, 1)) {
    if (covered.has(day)) {
      if (open !== null) raw.push({ start: open, end: dayStartIso(day) });
      open = null;
      rollupDays.push(day);
    } else if (open === null) {
      open = dayStartIso(day);
    }
  }
  raw.push({ start: open ?? dayStartIso(today), end: null });
  return { raw, rollupDays };
}

/**
 * Views per attributed product since `since`, `NOT_INTERNAL` and `population`
 * applied. Equal to `productAttributedViews` over `created_at >= since` with the same
 * predicates, as of the last rebuild of each rollup day (see the header).
 */
export async function countProductViewsSince(
  db: Db,
  since: string,
  now: Date,
  population: ProductViewPopulation,
): Promise<Map<string, number>> {
  const today = utcDay(now);
  const builds = await db
    .select({ day: pageViewProductDailyBuilds.day })
    .from(pageViewProductDailyBuilds)
    .where(
      and(
        gte(pageViewProductDailyBuilds.day, since.slice(0, 10)),
        lt(pageViewProductDailyBuilds.day, today),
        population.kind === 'classes'
          ? eq(pageViewProductDailyBuilds.classifierVersion, TRAFFIC_CLASSIFIER_VERSION)
          : undefined,
      ),
    );
  const { raw, rollupDays } = planWindow(since, now, new Set(builds.map((b) => b.day)));

  const totals = new Map<string, number>();
  const add = (id: string | null, n: number) => {
    if (id === null || n === 0) return;
    totals.set(id, (totals.get(id) ?? 0) + n);
  };

  if (rollupDays.length > 0) {
    const r = pageViewProductDaily;
    const rows = await db
      .select({ productId: r.productId, views: sql<number>`sum(${r.views})` })
      .from(r)
      .where(
        and(
          gte(r.day, rollupDays[0] as string),
          lt(r.day, addDays(rollupDays[rollupDays.length - 1] as string, 1)),
          population.kind === 'human'
            ? eq(r.human, 1)
            : inArray(r.trafficClass, [...population.classes]),
          // Only the covered days: a gap inside the range was read raw above. A
          // subquery rather than a bound list keeps the parameter count flat (D1 caps
          // a statement at 100).
          inArray(
            r.day,
            db
              .select({ day: pageViewProductDailyBuilds.day })
              .from(pageViewProductDailyBuilds)
              .where(
                population.kind === 'classes'
                  ? eq(pageViewProductDailyBuilds.classifierVersion, TRAFFIC_CLASSIFIER_VERSION)
                  : undefined,
              ),
          ),
        ),
      )
      .groupBy(r.productId);
    for (const row of rows) add(row.productId, Number(row.views));
  }

  for (const seg of raw) {
    const av = productAttributedViews(
      db,
      and(
        gte(pageViews.createdAt, seg.start),
        seg.end === null ? undefined : lt(pageViews.createdAt, seg.end),
        rawPopulationPredicate(population, seg.start, seg.end, now),
        NOT_INTERNAL,
      ),
    );
    const rows = await db
      .with(av.cte)
      .select({ productId: av.productId, views: sql<number>`count(*)` })
      .from(av.views)
      .groupBy(av.productId);
    for (const row of rows) add(row.productId, Number(row.views));
  }
  return totals;
}

/**
 * The top `limit` products with at least `minViews`, by views descending then id
 * ascending. The id order is BINARY, as the SQL `ORDER BY` it replaces was: product
 * ids are ASCII, so a code-unit comparison is the same order.
 */
export function rankProductViews(
  totals: ReadonlyMap<string, number>,
  minViews: number,
  limit: number,
): string[] {
  return [...totals]
    .filter(([, n]) => n >= minViews)
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, limit)
    .map(([id]) => id);
}
