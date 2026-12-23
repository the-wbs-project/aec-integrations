/**
 * The `metrics_daily` historical backfill (AECI-581 / `ADMIN_PANEL_SPEC.md` §7.1).
 *
 * The snapshot cron (`./metrics-snapshot`) can only tell the truth from the day it
 * starts running. This module reconstructs the segment before it, from the two
 * row stores that survived: `page_views` and the `audit_log` event stream — plus
 * `products.created_at`, which §4's correction shows is the one exactly
 * recoverable catalog series.
 *
 * It is the tested **SQL-building core**; `scripts/backfill-metrics-daily.ts` is
 * the Node shell that runs the statements through `wrangler d1 execute` (same
 * split as `retract-product.ts` / `reconcile-product-counts.ts`). SQL text rather
 * than a Drizzle query because a backfill has to run against a *deployed* D1 from a
 * laptop, where there is no Worker and no `DB` binding. The constructs that differ
 * between SQLite and Postgres (the date shift, the boolean tests) come from
 * `db/dialect.ts`, rendered to text by `sqlText` (ADR 0065 §2.4, AECI-2613).
 *
 * ─── What is honest to reconstruct, and what is not ──────────────────────────
 *
 * **Flows only.** Every series here counts events inside a day from a durable
 * per-row timestamp. The `metrics_daily` *stock* metrics (catalog totals, queue
 * depths, subscriber counts) are deliberately **not** backfilled: §4 shows a past
 * total cannot be recovered — 827 `integration.created` events back 496 live rows
 * — so a cumulative sum would not be an approximation, it would be wrong. Those
 * series simply begin at the first cron run.
 *
 * **`measured` vs `reconstructed`.** Three of the eight are approximate and say
 * so; five are exact and say that:
 *
 * | series | source | why |
 * |---|---|---|
 * | `traffic.*` | measured | re-aggregates the same `page_views` rows the live endpoint reads — flagging one and not the other would be incoherent |
 * | `accounts.sign_ins_new` | measured | `profiles.created_at`, a durable per-row stamp |
 * | `catalog.products_created` | measured | §4's exception — `products.created_at` IS the first-promote timestamp, and it is *better* than the audit log (which covers 131 of 171 rows) |
 * | `catalog.{integrations,vendors,claims}_created` | reconstructed | `audit_log` `*.created` events, which outlive the rows they describe |
 *
 * The traffic label carries a precondition the shell enforces: `is_bot IS NULL`
 * rows read as human (AECI-582), so backfilling a range containing them would
 * freeze the wrong human/bot split into the long memory permanently. The script
 * refuses such a range without `--force`.
 *
 * ─── Precedence, which is what makes a re-run safe ───────────────────────────
 *
 * A `measured` write always wins; a `reconstructed` write applies only over an
 * absent or already-`reconstructed` row. So:
 *
 *   - the zero-fill pass is `DO NOTHING` — a placeholder never overwrites anything;
 *   - `measured` series upsert unconditionally (they are as good as the cron's);
 *   - `reconstructed` series upsert `WHERE metrics_daily.source = 'reconstructed'`,
 *     so a real same-day snapshot is never downgraded to an approximation.
 *
 * ─── Why zero-fill at all ────────────────────────────────────────────────────
 *
 * §7.4 forbids the future pruning cron from deleting raw `page_views` for a day
 * `metrics_daily` has not captured. A quiet day that produced no rows would
 * otherwise have no snapshot at all and block pruning forever — so the range is
 * filled edge to edge and the aggregate pass overwrites the days that had data.
 *
 * ─── One range per run was not enough (AECI-684) ─────────────────────────────
 *
 * Every series shared a single `--from`, and the eight do not all begin on the
 * same day. `products.created_at` reaches back to 2026-06-08; `page_views` starts
 * on 2026-06-23. The production run used `--from 2026-06-23`, so 43 products
 * created before it were never reconstructed and `metrics_daily` has no row for
 * them at all.
 *
 * **Widening `--from` is not the fix, and this is the trap worth naming.** The
 * zero-fill above runs edge to edge over every series, so a re-run from
 * 2026-06-08 would write `traffic.*` = 0 across a fortnight `page_views` did not
 * exist for. A stored zero is indistinguishable from a measured one and this
 * table is kept forever, so that trades a products gap for a permanent traffic
 * lie — strictly worse than the gap.
 *
 * {@link selectSeries} is the fix: every builder takes an optional list of metric
 * keys, and both passes narrow together, so a run can extend one series' range
 * without zero-filling any other. `--series catalog.products_created --from
 * 2026-06-08 --to 2026-06-22` is the recovery.
 */

import {
  ADMIN_METRIC_KEYS,
  ADMIN_SNAPSHOT_METRIC_KEYS,
  ADMIN_SNAPSHOT_QUALITY_METRIC_KEYS,
  ARRIVAL_COVERAGE_METRIC,
  UNTRACKED_ROUTE_PREFIXES,
  type AdminMetricKey,
  type AdminSnapshotMetricKey,
  type AdminSnapshotSource,
} from '@aeci/shared';

import { sql } from 'drizzle-orm';

import { isFalse, isNotTrue, isoTimestampShift, isTrue, sqlText } from '../db/dialect';
import { shiftDay } from './admin-analytics';
import { ARRIVAL_NAVIGATION } from './arrival-coverage';
import { OPERATOR_PAIR_LOOKBACK_DAYS } from './page-view-predicates';

/** Rows per multi-VALUES `INSERT`. Small enough to keep each statement well
 *  inside D1's per-statement limits, large enough that a 400-day range is ~16
 *  statements rather than 3,200. */
const ZERO_FILL_CHUNK = 200;

export interface BackfillRange {
  /** First UTC day to reconstruct, `YYYY-MM-DD` (inclusive). */
  fromDay: string;
  /** Last UTC day to reconstruct, `YYYY-MM-DD` (inclusive). */
  toDay: string;
  /** `computed_at` stamped on every row this run writes. */
  computedAt: string;
}

/** SQL string literal with the one escape SQLite needs. Every value reaching
 *  here is repo-controlled (a validated day label, an ISO instant, a metric key
 *  from the shared const), so this is belt-and-braces rather than the guard. */
function q(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Half-open `[start, end)` ISO bounds for the inclusive day range — the same
 *  window shape `lib/admin-analytics.ts` builds, so the reconstructed values land
 *  in exactly the buckets the live path would compute. */
export function isoBounds(range: BackfillRange): { startIso: string; endIso: string } {
  return {
    startIso: `${range.fromDay}T00:00:00.000Z`,
    endIso: `${shiftDay(range.toDay, 1)}T00:00:00.000Z`,
  };
}

/** Every `YYYY-MM-DD` in the inclusive range. */
export function daysInRange(range: BackfillRange): string[] {
  const out: string[] = [];
  for (let day = range.fromDay; day <= range.toDay; day = shiftDay(day, 1)) out.push(day);
  return out;
}

/**
 * Raw-SQL restatement of `analytics-digest.ts`'s `NOT_INTERNAL`, for the ops
 * script's hand-built statements. All three halves.
 *
 * This is the one place in the codebase that cannot import the Drizzle predicate
 * — the backfill emits SQL text for `wrangler d1 execute` — so it is also the one
 * place that can silently drift, and it HAD drifted: it carried only the §9.6
 * path exclusion and none of the `is_operator` half, from the day §13 D13 shipped
 * (2026-08-19) until AECI-683. Any range re-backfilled in that period would have
 * written operator traffic into `metrics_daily`, which is retained indefinitely.
 *
 * `metrics-backfill.spec.ts` asserts the agreement BEHAVIOURALLY — it seeds rows
 * each clause admits or excludes and compares this SQL against `metricSeries`
 * day by day. It does not inspect the emitted text, so a fourth half added only
 * on the Drizzle side is caught only if the seed happens to exercise it. If you
 * add one to `NOT_INTERNAL`, add it here AND seed it, in the same change.
 *
 * The `NOT EXISTS` retro-join (AECI-683) is reproduced verbatim rather than
 * approximated: on rows predating D13 `is_operator` is NULL everywhere, so the
 * pair join is the ONLY half that can reach the operator's historical public
 * browsing at all — which is exactly the population
 * `scripts/ops/2026-08-operator-page-view-backfill/` was written to flag by hand.
 */
function notInternalSql(): string {
  const paths = UNTRACKED_ROUTE_PREFIXES.flatMap((prefix) => [
    `"path" NOT LIKE ${q(prefix)}`,
    `"path" NOT LIKE ${q(`${prefix}/%`)}`,
  ]);
  // The dialect builders render to the exact text this module wrote by hand (AECI-2613).
  const at = sql.raw('page_views."created_at"');
  const shifted = (days: string) => sqlText(isoTimestampShift(at, sql.raw(q(days))));
  return [
    ...paths,
    `("is_operator" IS NULL OR ${sqlText(isFalse(sql.raw('"is_operator"')))})`,
    `NOT EXISTS (SELECT 1 FROM page_views AS op WHERE ${sqlText(isTrue(sql.raw('op."is_operator"')))} ` +
      `AND op."user_agent_hash" = page_views."user_agent_hash" ` +
      `AND op."cf_asn" = page_views."cf_asn" ` +
      `AND op."created_at" >= ${shifted(`-${OPERATOR_PAIR_LOOKBACK_DAYS} days`)} ` +
      `AND op."created_at" <= ${shifted(`+${OPERATOR_PAIR_LOOKBACK_DAYS} days`)})`,
  ].join(' AND ');
}

/** `is_bot IS NOT 1`, the digest's NULL-safe human predicate — pre-classification
 *  rows count as human rather than vanishing. Mirrors `HUMAN` in
 *  `analytics-digest.ts`; `bot` is its complement. */
function populationSql(population: 'human' | 'bot'): string {
  const isBot = sql.raw('"is_bot"');
  return sqlText(population === 'human' ? isNotTrue(isBot) : isTrue(isBot));
}

export interface BackfillSeries {
  /**
   * Widened from `AdminMetricKey` to `AdminSnapshotMetricKey` by AECI-869.
   *
   * `AdminMetricKey` is the *endpoint's* vocabulary; this module's job is the
   * *snapshot's*, and the two stopped being the same set when
   * `quality.arrival_cf_coverage` was added as a per-day measurement the
   * timeseries endpoint deliberately does not serve. The stock keys are still
   * excluded, but by the honesty argument in this file's header rather than by
   * the type.
   */
  metric: AdminSnapshotMetricKey;
  source: AdminSnapshotSource;
  /** Why this series carries that source — surfaced by the script's dry run so an
   *  operator sees the honesty call before applying it. */
  rationale: string;
  /** `SELECT <day>, <value>` grouped by day over the range. */
  select(range: BackfillRange): string;
  /**
   * Whether a day with no `src` row gets a placeholder `0` (AECI-869).
   *
   * Defaults to true, which is right for every count: "we looked and there was
   * nothing" IS zero, and the zero-fill is what stops a quiet day blocking the
   * §7.4 prune forever.
   *
   * **A RATIO must opt out.** `0` is not "no data" for a coverage ratio, it is
   * *total outage* — the single worst value it can take — so zero-filling would
   * write "this day was completely blind" into permanent history for every day
   * that simply had no arrivals. The honest answer there is an absent row, which
   * `readDegradedArrivalDays` reads as "not assessed" rather than as degraded.
   *
   * Skipping one series does not re-open the prune hazard: the prune probes
   * whether the DAY is captured, and the eight count series still fill it edge to
   * edge.
   */
  zeroFill?: boolean;
}

function pageViewsSeries(
  metric: AdminMetricKey,
  population: 'human' | 'bot',
  valueExpr: string,
  rationale: string,
): BackfillSeries {
  return {
    metric,
    source: 'measured',
    rationale,
    select: (range) => {
      const { startIso, endIso } = isoBounds(range);
      return (
        `SELECT substr("created_at", 1, 10) AS day, ${valueExpr} AS value FROM page_views ` +
        `WHERE "created_at" >= ${q(startIso)} AND "created_at" < ${q(endIso)} ` +
        `AND ${populationSql(population)} AND ${notInternalSql()} ` +
        `GROUP BY 1`
      );
    },
  };
}

function countByCreatedAt(
  metric: AdminMetricKey,
  table: string,
  source: AdminSnapshotSource,
  rationale: string,
  extraWhere?: string,
): BackfillSeries {
  return {
    metric,
    source,
    rationale,
    select: (range) => {
      const { startIso, endIso } = isoBounds(range);
      return (
        `SELECT substr("created_at", 1, 10) AS day, count(*) AS value FROM ${table} ` +
        `WHERE "created_at" >= ${q(startIso)} AND "created_at" < ${q(endIso)}` +
        `${extraWhere ? ` AND ${extraWhere}` : ''} ` +
        `GROUP BY 1`
      );
    },
  };
}

function auditSeries(metric: AdminMetricKey, action: string, entity: string): BackfillSeries {
  return countByCreatedAt(
    metric,
    'audit_log',
    'reconstructed',
    `${action} events outlive the rows they describe (§4), so this is an upper bound on ${entity} that existed`,
    `"action" = ${q(action)}`,
  );
}

/**
 * Flow series that a single grouped SELECT can reconstruct, in
 * `ADMIN_METRIC_KEYS` order.
 *
 * **`traffic.page_views_human_after_automation` is deliberately NOT here**
 * (AECI-745), and that is a correctness decision rather than an omission. This
 * module reconstructs a series by emitting ONE SQL statement per series and
 * handing it to `wrangler d1 execute`; the automation filter is not one
 * statement. `detectSwarms` groups candidates, applies a cross-day recurrence
 * lookback, and then counts the UNION of three shapes — expressing that as a
 * generated SELECT would put a SECOND definition of "flagged" in the codebase,
 * which is exactly the divergence AECI-745 was opened to close, and the copy
 * would drift the first time a threshold moved.
 *
 * So that series fills FORWARD from the day the 00:15 cron first writes it, and
 * the read path reports the days it does not cover as absent rather than zero
 * (`metricIsSnapshotOnly` in `admin-analytics.ts`). A gap that says "not measured"
 * is honest; a reconstructed number computed by a near-copy of the detector is
 * not.
 *
 * `traffic.unique_visitors` uses §9.8's visitor definition verbatim —
 * `DISTINCT (user_agent_hash, cf_asn)` with `coalesce` so a NULL component gets a
 * stable bucket instead of dropping the row. Note it does not sum across days;
 * each bucket is its own aggregate, which is exactly what a per-day snapshot row
 * should hold.
 */
export const BACKFILL_SERIES: readonly BackfillSeries[] = [
  pageViewsSeries(
    'traffic.page_views_human',
    'human',
    'count(*)',
    'the same page_views rows the live endpoint aggregates',
  ),
  pageViewsSeries(
    'traffic.page_views_bot',
    'bot',
    'count(*)',
    'the same page_views rows the live endpoint aggregates',
  ),
  pageViewsSeries(
    'traffic.unique_visitors',
    'human',
    `count(distinct coalesce("user_agent_hash", '') || '|' || coalesce("cf_asn"::text, ''))`,
    'the same page_views rows the live endpoint aggregates',
  ),
  // §4's exception (§13 D6): promote is D1's only INSERT path into `products`,
  // nothing ever writes 'ready'/'pending', and retraction hard-deletes — so
  // `created_at` IS the first-promote timestamp. This is not just as good as the
  // audit log, it is better: `product.created` covers 131 of 171 rows.
  countByCreatedAt(
    'catalog.products_created',
    'products',
    'measured',
    'products.created_at is the exact first-promote timestamp (§4 correction / D6)',
  ),
  auditSeries('catalog.integrations_created', 'integration.created', 'integrations'),
  auditSeries('catalog.vendors_created', 'vendor.created', 'vendors'),
  auditSeries('catalog.claims_created', 'claim.created', 'claims'),
  countByCreatedAt(
    'accounts.sign_ins_new',
    'profiles',
    'measured',
    'profiles.created_at is a durable per-row stamp',
  ),
  arrivalCoverageSeries(),
];

/**
 * `quality.arrival_cf_coverage` — the share of a day's full-document arrivals
 * that carried a `cf_asn` (AECI-869).
 *
 * **This is the series that makes the AECI-868 window legible after the fact.**
 * Production wrote four days of arrivals with a NULL `cf_asn` and nothing stored
 * recorded that those days' exclusions had lost their input, so a later reader of
 * `metrics_daily` cannot tell 2026-09-08 from 2026-09-06. Re-running the backfill
 * over that range marks them **from the rows themselves** — the `cf_asn` column is
 * still there, still NULL, and still countable.
 *
 * Three properties differ from every count series above, each for the same
 * underlying reason (it is a ratio, not a tally):
 *
 * - **`measured`.** It re-aggregates the same `page_views` rows the live check
 *   reads. Nothing is inferred, so labelling it `reconstructed` would be false.
 * - **No `NOT_INTERNAL`, no bot filter.** Matching `readArrivalCfCoverage`
 *   exactly: this asks about the *pipeline*, not the audience. Filtering would
 *   shrink the denominator enough to hide a partial outage, and an outage that
 *   spared humans and blinded the bot half would still be an outage.
 * - **No zero-fill.** See {@link BackfillSeries.zeroFill}: `0` is the worst
 *   value this metric can take, not its empty value.
 *
 * `* 1.0` forces REAL division — SQLite integer-divides two integers, so without
 * it every day would store 0 or 1 and a 94% day would round to "healthy".
 */
function arrivalCoverageSeries(): BackfillSeries {
  return {
    metric: ARRIVAL_COVERAGE_METRIC,
    source: 'measured',
    rationale:
      'the same page_views arrivals readArrivalCfCoverage counts; no population filter, by design',
    zeroFill: false,
    select: (range) => {
      const { startIso, endIso } = isoBounds(range);
      return (
        `SELECT substr("created_at", 1, 10) AS day, ` +
        `sum(case when "cf_asn" is not null then 1 else 0 end) * 1.0 / count(*) AS value ` +
        `FROM page_views ` +
        `WHERE "created_at" >= ${q(startIso)} AND "created_at" < ${q(endIso)} ` +
        `AND "navigation" = ${q(ARRIVAL_NAVIGATION)} ` +
        `GROUP BY 1`
      );
    },
  };
}

/**
 * Flow metrics with no SQL-reconstructable form, excluded from the guard below.
 *
 * Named as a list rather than a count so adding a metric still trips the guard:
 * the failure this protects against is a new key silently going un-backfilled,
 * and "the numbers still add up" must not be a way to pass.
 */
const NOT_BACKFILLABLE: readonly AdminMetricKey[] = ['traffic.page_views_human_after_automation'];

/**
 * Every key this module is REQUIRED to cover.
 *
 * `ADMIN_METRIC_KEYS` (the endpoint's flows) plus
 * `ADMIN_SNAPSHOT_QUALITY_METRIC_KEYS` (AECI-869), and deliberately NOT the
 * stocks — §4 shows a past total is unrecoverable, so a reconstructed stock would
 * not be an approximation, it would be wrong. The quality keys belong here for
 * the opposite reason: they re-aggregate rows that are still in the table, which
 * is the same argument the `traffic.*` series are `measured` on.
 */
const BACKFILLABLE_KEYS = [...ADMIN_METRIC_KEYS, ...ADMIN_SNAPSHOT_QUALITY_METRIC_KEYS] as const;

/* c8 ignore start -- a compile-time completeness guard, not a runtime branch. */
{
  const expected = BACKFILLABLE_KEYS.length - NOT_BACKFILLABLE.length;
  if (BACKFILL_SERIES.length !== expected) {
    throw new Error(
      `BACKFILL_SERIES covers ${BACKFILL_SERIES.length} of ${expected} backfillable flow metrics ` +
        `(${BACKFILLABLE_KEYS.length} total, ${NOT_BACKFILLABLE.length} excluded: ${NOT_BACKFILLABLE.join(', ')})`,
    );
  }
  const covered = new Set<string>(BACKFILL_SERIES.map((s) => s.metric));
  const missing = BACKFILLABLE_KEYS.filter(
    (k) => !covered.has(k) && !NOT_BACKFILLABLE.includes(k as AdminMetricKey),
  );
  if (missing.length > 0) {
    throw new Error(`BACKFILL_SERIES is missing: ${missing.join(', ')}`);
  }
}
/* c8 ignore stop */

/**
 * The series a run covers — every one by default, or just the named keys.
 *
 * **Why a series filter exists at all (AECI-684).** Every series shared one
 * `--from`, so extending one series backwards extended all of them. The products
 * series is reconstructible to 2026-06-08 and `page_views` only begins on
 * 2026-06-23, so the range that recovers the 43 missing products would also
 * zero-fill `traffic.*` across a fortnight the table did not exist for. Those
 * zeros are indistinguishable from measured ones once written, and
 * `metrics_daily` is kept forever — so the naive fix trades a products gap for a
 * permanent traffic lie. Selecting the series instead keeps each one's range its
 * own.
 *
 * Throws on an unknown key rather than silently selecting nothing: a typo that
 * produced an empty run would report success having written zero rows, which is
 * the failure mode this whole module's dry run exists to prevent.
 */
export function selectSeries(only?: readonly string[]): readonly BackfillSeries[] {
  if (!only || only.length === 0) return BACKFILL_SERIES;
  const known = new Set<string>(BACKFILL_SERIES.map((s) => s.metric));
  const unknown = only.filter((k) => !known.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown --series key(s): ${unknown.join(', ')}. Backfillable: ${BACKFILL_SERIES.map((s) => s.metric).join(', ')}`,
    );
  }
  return BACKFILL_SERIES.filter((s) => only.includes(s.metric));
}

/**
 * Placeholder rows for every `(day, metric)` in the range, at value 0 and the
 * series' own provenance.
 *
 * `DO NOTHING`, always: a zero is a stand-in for "we looked and there was
 * nothing", and it must never displace a real value — not one the aggregate pass
 * is about to write, and certainly not one the cron already captured.
 *
 * **`only` narrows which series are zero-filled, and that is the point of it.**
 * What it must never do is write a placeholder `0` for a series whose source
 * table has no rows that far back.
 *
 * **It does move §7.4's prune gate, and only one case is safe.** That gate asks
 * whether the DAY is captured, not whether every series is, so a single-series
 * run over days *outside every other series' range* leaves it exactly where it
 * was — the same argument {@link BackfillSeries.zeroFill} already makes for
 * opting one series out, and the case the AECI-684 products recovery is in. Over
 * days that DO hold `page_views` rows it is the opposite: the day row satisfies
 * the gate while `traffic.*` stays unmeasured, and the prune then deletes the
 * only rows it could have been measured from. {@link buildPruneExposureProbe} is
 * what counts those days, and the script refuses them without `--force`.
 */
export function buildZeroFillStatements(range: BackfillRange, only?: readonly string[]): string[] {
  const rows: string[] = [];
  for (const day of daysInRange(range)) {
    for (const series of selectSeries(only)) {
      if (series.zeroFill === false) continue;
      rows.push(`(${q(day)}, ${q(series.metric)}, 0, ${q(series.source)}, ${q(range.computedAt)})`);
    }
  }
  const statements: string[] = [];
  for (let i = 0; i < rows.length; i += ZERO_FILL_CHUNK) {
    statements.push(
      `INSERT INTO metrics_daily ("day", "metric", "value", "source", "computed_at") VALUES ` +
        `${rows.slice(i, i + ZERO_FILL_CHUNK).join(', ')} ` +
        `ON CONFLICT ("day", "metric") DO NOTHING`,
    );
  }
  return statements;
}

/**
 * §7.1's precedence rule, as a predicate over an EXISTING `metrics_daily` row:
 * a `reconstructed` series may write only over a row that is itself
 * reconstructed; a `measured` series writes unconditionally. `null` means "no
 * restriction", never "does not apply".
 *
 * Factored out because two callers need the same answer — the `ON CONFLICT`
 * guard in {@link buildAggregateStatements} and the what-would-change report in
 * {@link buildValueDiffProbes}. A dry run that disagreed with the write about
 * which rows are in scope would be worse than no dry run, and this module has
 * drifted once already (see {@link notInternalSql}).
 *
 * Note what the rule does NOT say: a `measured` series overwrites a prior
 * `measured` row, cron-written ones included. That is deliberate and is what
 * makes a re-backfill able to correct a definition change (AECI-688).
 */
function appliesOverExistingSql(series: BackfillSeries, table: string): string | null {
  return series.source === 'reconstructed' ? `${table}."source" = 'reconstructed'` : null;
}

/**
 * One `INSERT … SELECT … ON CONFLICT` per series — the DB does the aggregation,
 * so nothing streams through the ops script.
 *
 * The conflict clause carries the precedence rule: a `measured` series upserts
 * unconditionally, a `reconstructed` one only over a row that is itself
 * reconstructed. That single asymmetry is what lets this run any number of times,
 * in any order relative to the cron, without ever degrading a real snapshot.
 */
export function buildAggregateStatements(range: BackfillRange, only?: readonly string[]): string[] {
  return selectSeries(only).map((series) => {
    const applies = appliesOverExistingSql(series, 'metrics_daily');
    const guard = applies ? ` WHERE ${applies}` : '';
    return (
      `INSERT INTO metrics_daily ("day", "metric", "value", "source", "computed_at") ` +
      `SELECT day, ${q(series.metric)}, value, ${q(series.source)}, ${q(range.computedAt)} ` +
      // `WHERE true` is not filler: SQLite cannot parse `INSERT … SELECT … ON
      // CONFLICT` without a WHERE clause, because `ON` would otherwise read as the
      // start of a join constraint.
      `FROM (${series.select(range)}) AS src WHERE true ` +
      `ON CONFLICT ("day", "metric") DO UPDATE SET ` +
      `"value" = excluded."value", "source" = excluded."source", "computed_at" = excluded."computed_at"` +
      guard
    );
  });
}

/** Zero-fill first, then the aggregates — the order matters only in that the
 *  aggregates must be able to overwrite the placeholders. `only` narrows both
 *  passes to the same series, so a single-series run can never zero-fill a series
 *  it is not going to aggregate. */
export function buildMetricsBackfillStatements(
  range: BackfillRange,
  only?: readonly string[],
): string[] {
  return [...buildZeroFillStatements(range, only), ...buildAggregateStatements(range, only)];
}

/**
 * What the run does to one day, as reported by {@link buildValueDiffProbes}.
 *
 * `rewrite` — the run writes `recomputed` over `stored` (or inserts it, when
 * `stored` is NULL). `stale` — the stored value no longer matches what the
 * current predicate aggregates, and this run does NOT correct it. The two are
 * kept apart because conflating them would have the dry run promise a write
 * that never lands; see {@link buildValueDiffProbes}.
 */
export type ValueDiffKind = 'rewrite' | 'stale';

export interface ValueDiffProbe {
  metric: AdminSnapshotMetricKey;
  /** `SELECT kind, day, stored, recomputed` — one row per day this run rewrites
   *  (`kind = 'rewrite'`) or leaves stale (`kind = 'stale'`). */
  sql: string;
}

/**
 * Per series, the days whose stored value this run would CHANGE, plus the days
 * it leaves wrong. Printed by the dry run.
 *
 * `metrics_daily` is retained indefinitely (§7.4 / §13 D5), so this script is
 * the one place in the repo that rewrites a permanent record. A dry run that
 * reports only statement counts cannot tell an operator whether that rewrite
 * moves three days or three hundred, which is the number they actually need
 * before typing `--allow-production`. AECI-688 is the case in point: the run
 * that corrects the AECI-683 definition change looks identical, from a
 * statement count, to one that corrupts every day in the range.
 *
 * **The two arms are not symmetric, and they do not report the same thing.**
 *
 * The first arm drives from `src` and is the rewrite: every day the aggregate
 * pass will actually write. The second drives from the stored side to find days
 * that fell OUT of `series.select()` — a day whose recomputed value is zero is
 * grouped away and produces no `src` row at all — so a one-sided join would
 * miss a series collapsing to nothing. But the run does not fix those days
 * either, and they are reported as `stale` rather than as a rewrite for exactly
 * that reason: the aggregate `INSERT … SELECT` emits no row for a day absent
 * from `src`, and the zero-fill pass is `DO NOTHING`, so the old non-zero value
 * survives untouched.
 *
 * **That is deliberate, and it must not be "fixed" by making the aggregate
 * write the zero.** §7.4's prune deletes raw `page_views` once `metrics_daily`
 * has captured the day (`findSnapshotGap` in `retention-prune.ts`). A run that
 * collapsed absent-from-`src` days to 0 would therefore erase the long memory
 * for every day whose source rows had aged out — which is the one thing this
 * table exists to prevent. A `stale` day is corrected by hand, or not at all.
 *
 * SQLite has no portable `FULL OUTER JOIN` here, and two compound terms sit
 * well inside D1's five-term cap.
 *
 * Scope is value changes only. The zero-fill pass inserts a 0 where no row
 * exists at all; that is a coverage change, reported by
 * {@link buildCoverageProbe}, not a value the operator needs to review.
 *
 * Cost: this re-runs each series' `SELECT`, including `NOT_INTERNAL`'s
 * correlated `EXISTS`. Acceptable only because `page_views_operator_pair_idx`
 * (migration `0019`) turns that join into a covering-index search; without it
 * the planner scans `op` once per candidate row.
 */
export function buildValueDiffProbes(
  range: BackfillRange,
  only?: readonly string[],
): ValueDiffProbe[] {
  return selectSeries(only).map((series) => {
    const applies = appliesOverExistingSql(series, 'stored');
    // An absent stored row is always in scope: there is no prior provenance for
    // the precedence rule to protect, and the run will insert it.
    const onNew = applies ? ` AND (stored.day IS NULL OR ${applies})` : '';
    // A day precedence protects is not stale — the measured row is the better
    // answer, and declining to overwrite it is the rule working, not a gap.
    const onExisting = applies ? ` AND ${applies}` : '';
    return {
      metric: series.metric,
      sql:
        `WITH src AS (${series.select(range)}), ` +
        `stored AS (SELECT "day", "value", "source" FROM metrics_daily ` +
        `WHERE "metric" = ${q(series.metric)} ` +
        `AND "day" >= ${q(range.fromDay)} AND "day" <= ${q(range.toDay)}) ` +
        `SELECT 'rewrite' AS kind, src.day AS day, stored.value AS stored, src.value AS recomputed ` +
        `FROM src LEFT JOIN stored ON stored.day = src.day ` +
        `WHERE (stored.day IS NULL OR stored.value <> src.value)${onNew} ` +
        `UNION ALL ` +
        `SELECT 'stale' AS kind, stored.day AS day, stored.value AS stored, 0 AS recomputed ` +
        `FROM stored LEFT JOIN src ON src.day = stored.day ` +
        `WHERE src.day IS NULL AND stored.value <> 0${onExisting} ` +
        // `kind` first so the rewrites — the rows that govern the --apply
        // decision — print together and ahead of the advisory block.
        `ORDER BY 1, 2`,
    };
  });
}

/**
 * Rows in the range whose `is_bot` was never classified. They read as HUMAN under
 * the digest's NULL-safe predicate, so a traffic backfill over a range containing
 * them freezes an inflated human count into a table §7.4 keeps forever — which is
 * why the script refuses to proceed on a non-zero result without `--force`.
 * AECI-582 (`scripts/ops/backfill-page-view-bots.sql`) is the fix.
 */
export function buildUnclassifiedProbe(range: BackfillRange): string {
  const { startIso, endIso } = isoBounds(range);
  return (
    `SELECT count(*) AS unclassified FROM page_views ` +
    `WHERE "created_at" >= ${q(startIso)} AND "created_at" < ${q(endIso)} ` +
    `AND "is_bot" IS NULL AND ${notInternalSql()}`
  );
}

/**
 * Days in the range that hold `page_views` rows but no `metrics_daily` row for
 * any snapshot key — the days a catalog-only `--series` run would silently make
 * prunable.
 *
 * **This is the one way `--series` can destroy data, and it is not obvious.**
 * `findSnapshotGap` (`lib/retention-prune.ts`) treats the presence of ANY
 * snapshot-key row for a day as that day being captured — deliberately, since
 * stocks can never be reconstructed and an all-keys test would deadlock the prune
 * forever. Since AECI-820 both probes ignore every key outside
 * `ADMIN_SNAPSHOT_METRIC_KEYS` ({@link SNAPSHOT_KEY_SQL}), because the search
 * ingest's rows prove nothing about a snapshot. Before AECI-684 that was safe, because every run wrote all eight
 * series, so a captured day really did carry its traffic. A `--series
 * catalog.*` run writes the day row without writing `traffic.*`, which satisfies
 * the gate on a day whose traffic was never measured. The next retention run then
 * deletes those raw `page_views` rows, and `page_views` is the only source they
 * could ever have been reconstructed from.
 *
 * The documented 2026-06-08 → 06-22 products recovery returns 0 here, because
 * `page_views` does not begin until 06-23 — which is why the trap is easy to miss.
 * The script refuses a non-zero result without `--force`, mirroring the AECI-582
 * gate above: both guard a table §7.4 keeps forever against a loss that cannot be
 * undone later.
 */
/**
 * `ADMIN_SNAPSHOT_METRIC_KEYS` as a quoted SQL list, the snapshot half of
 * `metrics_daily` (AECI-820, `ADMIN_PANEL_SPEC.md` §5.24.8). The probes that answer
 * the prune's question, "was this day captured", read only these keys, matching
 * `findSnapshotGap`. Inlined as literals, like every value in this script's SQL,
 * so it costs no bound parameter.
 */
const SNAPSHOT_KEY_SQL = ADMIN_SNAPSHOT_METRIC_KEYS.map((k) => q(k)).join(', ');

export function buildPruneExposureProbe(range: BackfillRange): string {
  const { startIso, endIso } = isoBounds(range);
  return (
    `SELECT count(*) AS days FROM (` +
    `SELECT DISTINCT substr("created_at", 1, 10) AS day FROM page_views ` +
    `WHERE "created_at" >= ${q(startIso)} AND "created_at" < ${q(endIso)}` +
    `) pv WHERE NOT EXISTS (SELECT 1 FROM metrics_daily md WHERE md."day" = pv.day ` +
    `AND md."metric" IN (${SNAPSHOT_KEY_SQL}))`
  );
}

/** Earliest and latest day with any data the backfill could reconstruct — the
 *  default range when the operator does not pass `--from`/`--to`. */
export function buildRangeProbe(): string {
  return (
    `SELECT min(day) AS first_day, max(day) AS last_day FROM (` +
    `SELECT substr("created_at", 1, 10) AS day FROM page_views UNION ALL ` +
    `SELECT substr("created_at", 1, 10) FROM audit_log UNION ALL ` +
    `SELECT substr("created_at", 1, 10) FROM products UNION ALL ` +
    `SELECT substr("created_at", 1, 10) FROM profiles` +
    `)`
  );
}

/**
 * What `metrics_daily` actually holds for the range, per provenance.
 *
 * The script reports this after applying rather than summing `meta.changes`:
 * D1 does not populate `changes` for an `INSERT … ON CONFLICT`, so a change count
 * would read 0 on a run that wrote thousands of rows — an operator would
 * reasonably conclude nothing happened. Counting the rows is the honest
 * confirmation, and it doubles as the §7.4 coverage check the pruning cron needs.
 *
 * `only` scopes it to the series the run actually wrote. Unscoped it answers the
 * prune question (is this DAY captured at all); scoped it answers the operator's
 * question after a single-series run (did MY series land). Those are different
 * questions and a single-series run wants the second one — unscoped, it would
 * count every other metric's pre-existing rows and read as success regardless.
 * Unscoped still means the snapshot keys only ({@link SNAPSHOT_KEY_SQL}), because
 * that is the set the prune counts (AECI-820).
 */
export function buildCoverageProbe(range: BackfillRange, only?: readonly string[]): string {
  const scoped =
    only && only.length > 0
      ? ` AND "metric" IN (${selectSeries(only)
          .map((s) => q(s.metric))
          .join(', ')})`
      : ` AND "metric" IN (${SNAPSHOT_KEY_SQL})`;
  return (
    `SELECT count(*) AS rows_total, ` +
    `count(DISTINCT day) AS days_covered, ` +
    `sum(CASE WHEN "source" = 'reconstructed' THEN 1 ELSE 0 END) AS reconstructed ` +
    `FROM metrics_daily WHERE day >= ${q(range.fromDay)} AND day <= ${q(range.toDay)}${scoped}`
  );
}

/**
 * The §7.1 cross-check: `products.created_at` against the `product.created`
 * events, reported by the dry run as a *verification* of the exact series, never
 * as its source. A shortfall on the audit side is expected — ~40 products predate
 * the log (131 events for 171 rows) — and is the evidence for D6's correction.
 */
export function buildProductsCrossCheck(): string {
  return (
    `SELECT (SELECT count(*) FROM products) AS products, ` +
    `(SELECT count(*) FROM audit_log WHERE "action" = 'product.created') AS product_created_events`
  );
}
