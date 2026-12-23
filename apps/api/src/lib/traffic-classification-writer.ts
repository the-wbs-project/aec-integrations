/**
 * The nightly traffic classification writer (AECI-1345, D19 Phase 2;
 * `DATABASE_SCHEMA.md` §9.7, `ADMIN_PANEL_SPEC.md` §13 D19).
 *
 * Classifies every `page_views` row of one UTC day with `classifyPageView` and
 * stores one `page_view_classifications` row per view for the current
 * `TRAFFIC_CLASSIFIER_VERSION`. The day's rows and context come from
 * `buildClassificationDay`, the same function the shadow runner calls, so the
 * stored population is the one the shadow report measured (D19(h)).
 *
 * Shape of a run:
 *
 *  1. `buildClassificationDay` reads the day, the detectors and the ASN registry.
 *  2. Every row is classified in memory. Internal rows are classified too; no
 *     internal flag is stored, because readers apply `NOT_INTERNAL` at read time
 *     and a later operator anchor can turn a row internal after it is written.
 *  3. The rows are inserted {@link CLASSIFICATION_ROWS_PER_STATEMENT} at a time as
 *     one JSON array bound to `json_each(?)`, with
 *     `ON CONFLICT (page_view_id, classifier_version) DO NOTHING`. A re-run of the
 *     same version writes nothing; a new version writes a second row beside the
 *     first. This table is not the promote ledger, so the promote rule against
 *     `DO NOTHING` does not apply here.
 *
 *  4. Each chunk shares one `db.batch` with its classification-day ledger row
 *     (`page_view_classification_days`, AECI-940, `DATABASE_SCHEMA.md` §9.7a), so
 *     the ledger never lags the rows it describes. The first batch also re-derives
 *     the day's older versions into the ledger.
 *
 * The chunks run one batch after another, not in one `db.batch`: each is
 * independently idempotent, so a failure part-way leaves a prefix that the queue
 * retry completes without duplicating anything. Every committed prefix carries its
 * ledger rows.
 *
 * Derived and log-class under ADR 0022: no `audit_log` row, for the ledger too.
 */

import { PAGE_VIEWS_RETENTION_DAYS } from '@aeci/shared';
import { and, count, eq, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { pageViewClassificationDays, pageViewClassifications } from '../db/schema';
import { shiftDay } from './admin-analytics';
import type { BatchStmt, BatchTuple } from './audit';
import { OPERATOR_PAIR_LOOKBACK_DAYS } from './page-view-predicates';
import { chunked } from './promote-claims';
import { SWARM_PRIOR_LOOKBACK_DAYS } from './swarm-detection';
import { buildClassificationDay, evidenceWindows } from './traffic-shadow';
import {
  BURST_MIN_VIEWS,
  BURST_WINDOW_SECONDS,
  classifierFingerprint,
  classifierRuleInputs,
  classifyPageView,
  CRAWL_SHAPE_LOOKBACK_DAYS,
  CRAWL_SHAPE_MIN_DISTINCT_PATH_RATIO,
  CRAWL_SHAPE_MIN_VIEWS,
  SPA_FOLLOWUP_WINDOW_MINUTES,
  SUSPECTED_MIN_SIGNAL_FAMILIES,
  TRAFFIC_CLASSES,
  TRAFFIC_CLASSIFIER_VERSION,
  type ReasonCode,
  type TrafficClass,
} from './traffic-classifier';
import { runBatch } from '../db/batch';
import { jsonEach, jsonExtract, scalarMax } from '../db/dialect';

/** The heartbeat, emitted on every run including failures (`scheduled.ts`). */
export const TRAFFIC_CLASSIFY_RUN_METRIC = 'aeci.traffic_classify.run';

/**
 * Rows per insert statement. The whole chunk is ONE bound value (a JSON array), so
 * D1's 100-parameter cap never binds. The ceiling that does is D1's 2,000,000-byte
 * limit on a string value: a worst-case row serializes to under 600 bytes, so 500
 * rows is under 300 KB. Sized off the documented limit, not a local run: the test
 * harness accepts far more (`lib/vendor-snapshot.ts` has the same note).
 */
export const CLASSIFICATION_ROWS_PER_STATEMENT = 500;

/** D1's documented maximum size of one string or BLOB value, in bytes. */
export const D1_MAX_VALUE_BYTES = 2_000_000;

export type ClassCounts = Record<TrafficClass, number>;

/** One row as it travels inside the bound JSON array. Short keys keep it small. */
export interface ClassificationPayloadRow {
  /** `page_views.id` */
  i: number;
  /** class */
  c: TrafficClass;
  /** reason codes, `REASON_CODES` order */
  r: ReasonCode[];
}

export interface TrafficClassifyResult {
  day: string;
  classifierVersion: string;
  fingerprint: string;
  /** `page_views` rows in the day, internal rows included. */
  rowsSeen: number;
  /** New rows this run stored. 0 on a same-version re-run. */
  rowsWritten: number;
  /** Over every row seen, internal included. Always all four classes. */
  countsByClass: ClassCounts;
  /** Rows carrying an `evidence_*` code. */
  evidenceIncomplete: number;
  /** `detectSwarms` hit its candidate cap; the swarm context is partial. */
  swarmTruncated: boolean;
}

/** The classification day for a run at `at`: the prior complete UTC day. */
export function classifyDayFor(at: Date): string {
  return shiftDay(at.toISOString().slice(0, 10), -1);
}

/**
 * The oldest day a backfill may classify, in days before today (AECI-1444).
 * `page_views` keeps 400 days. A day's run reads back the 14-day swarm prior
 * (`SWARM_PRIOR_LOOKBACK_DAYS`), the 14-day crawl-shape window
 * (`CRAWL_SHAPE_LOOKBACK_DAYS`) and the 30-day `NOT_INTERNAL` operator-anchor
 * retro-join (`OPERATOR_PAIR_LOOKBACK_DAYS`). 370 keeps the longer of the two
 * clear of rows the retention prune may already have deleted.
 */
export const BACKFILL_MAX_AGE_DAYS =
  PAGE_VIEWS_RETENTION_DAYS -
  Math.max(SWARM_PRIOR_LOOKBACK_DAYS, CRAWL_SHAPE_LOOKBACK_DAYS, OPERATOR_PAIR_LOOKBACK_DAYS);

/** Why a backfill message was refused. Each one is acked as `skipped`. */
export type BackfillRefusal = 'malformed_day' | 'day_after_through' | 'too_old' | 'evidence_open';

const DAY_LABEL = /^\d{4}-\d{2}-\d{2}$/;

function isDayLabel(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY_LABEL.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/**
 * Check a backfill range at `now`. `null` means classify `day`. Shared by the
 * consumer and `scripts/backfill-traffic-classifications.ts`, so the script refuses
 * what the consumer would refuse.
 *
 * `evidence_open` guards the SPA follow-up margin: a day is not final until 30
 * minutes after it ends. Classifying it earlier stores it without its follow-ups,
 * and the nightly run then writes nothing over it.
 */
export function backfillRefusal(
  range: { day?: unknown; through?: unknown },
  now: Date,
): BackfillRefusal | null {
  const { day, through } = range;
  if (!isDayLabel(day) || !isDayLabel(through)) return 'malformed_day';
  if (day > through) return 'day_after_through';
  if (day < shiftDay(now.toISOString().slice(0, 10), -BACKFILL_MAX_AGE_DAYS)) return 'too_old';
  if (evidenceWindows(through, through).rows.to > now.toISOString()) return 'evidence_open';
  return null;
}

/**
 * The tunables `job_runs.detail` records beside the version and fingerprint
 * (`POST_LAUNCH_MONITORING.md` §3c step 4). Only the scalar constants and the
 * swarm block: the full `classifierRuleInputs()` carries the ASN and bot tables
 * and would push the row toward the 64 KB detail cap. The fingerprint covers
 * the rest.
 */
export function classifierRunConstants() {
  return {
    SUSPECTED_MIN_SIGNAL_FAMILIES,
    SPA_FOLLOWUP_WINDOW_MINUTES,
    CRAWL_SHAPE_LOOKBACK_DAYS,
    CRAWL_SHAPE_MIN_VIEWS,
    CRAWL_SHAPE_MIN_DISTINCT_PATH_RATIO,
    BURST_MIN_VIEWS,
    BURST_WINDOW_SECONDS,
    swarm: classifierRuleInputs().swarm,
  };
}

function zeroCounts(): ClassCounts {
  return Object.fromEntries(TRAFFIC_CLASSES.map((c) => [c, 0])) as ClassCounts;
}

async function storedCount(db: Db, day: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(pageViewClassifications)
    .where(
      and(
        eq(pageViewClassifications.viewDay, day),
        eq(pageViewClassifications.classifierVersion, TRAFFIC_CLASSIFIER_VERSION),
      ),
    );
  return row?.n ?? 0;
}

/** One chunk's classification rows. `WHERE true` is required: SQLite cannot
 *  otherwise tell the upsert clause from a join constraint after `INSERT … SELECT … FROM`.
 *  A Drizzle builder, not `db.run(sql)`, so it waits for the batch on every driver. */
function insertChunkStmt(
  db: Db,
  chunk: readonly ClassificationPayloadRow[],
  run: { evaluatedAt: string; evidenceFrom: string; evidenceTo: string; day: string },
): BatchStmt {
  return db
    .insert(pageViewClassifications)
    .select(
      // An explicit NULL does not fire the identity default on Postgres. Draw the id.
      // The JSON fields read as text, so cast them to the column types.
      sql`SELECT
        nextval(pg_get_serial_sequence('page_view_classifications', 'id')),
        (${jsonExtract(sql`value`, '$.i')})::integer, ${jsonExtract(sql`value`, '$.c')}, (${jsonExtract(sql`value`, '$.r')})::jsonb,
        ${TRAFFIC_CLASSIFIER_VERSION}, ${run.evaluatedAt},
        ${run.evidenceFrom}, ${run.evidenceTo}, ${run.day}, ${run.evaluatedAt}
      FROM ${jsonEach(JSON.stringify(chunk))}
      WHERE true`,
    )
    .onConflictDoNothing({
      target: [pageViewClassifications.pageViewId, pageViewClassifications.classifierVersion],
    });
}

/** Keep the greater `last_evaluated_at`, so writers in any order agree. */
const LEDGER_KEEP_LATEST = {
  target: [pageViewClassificationDays.viewDay, pageViewClassificationDays.classifierVersion],
  set: {
    lastEvaluatedAt: scalarMax(
      pageViewClassificationDays.lastEvaluatedAt,
      sql`excluded.last_evaluated_at`,
    ),
  },
};

/**
 * The ledger row for the chunk's version, from the stored rows of exactly the chunk's
 * views (AECI-940, `DATABASE_SCHEMA.md` §9.7a). It reads what the table holds after
 * the insert, never the run's clock, so a same-version re-run that inserted nothing
 * leaves the row as the first run wrote it, the value the old scan returned. One seek
 * of `page_view_classifications_view_version_idx` per view, the same rows the insert's
 * conflict check reads. A chunk is one day, so the group is one row.
 */
function ledgerUpsertChunkStmt(db: Db, ids: readonly number[]): BatchStmt {
  return db
    .insert(pageViewClassificationDays)
    .select(
      sql`SELECT pvc.view_day, pvc.classifier_version, max(pvc.evaluated_at)
        FROM ${jsonEach(JSON.stringify(ids))} AS j
        JOIN ${pageViewClassifications} AS pvc
          ON pvc.page_view_id = j.value::integer AND pvc.classifier_version = ${TRAFFIC_CLASSIFIER_VERSION}
       WHERE true
       GROUP BY pvc.view_day, pvc.classifier_version`,
    )
    .onConflictDoUpdate(LEDGER_KEEP_LATEST);
}

/**
 * Every version already stored for `day`, re-derived into the ledger. Runs once per
 * run, before the first chunk. A fresh nightly day has no rows yet and reads none. A
 * re-classification at a new version reads the day's older rows once. It closes the
 * one gap the reader's fallback cannot see: a day the ledger holds at the new version
 * but not at an older one written before the ledger existed.
 */
export function ledgerRefreshDayStmt(db: Db, day: string): BatchStmt {
  return db
    .insert(pageViewClassificationDays)
    .select(
      sql`SELECT view_day, classifier_version, max(evaluated_at)
        FROM ${pageViewClassifications}
       WHERE view_day = ${day}
       GROUP BY view_day, classifier_version`,
    )
    .onConflictDoUpdate(LEDGER_KEEP_LATEST);
}

/**
 * Classify and store one UTC day. Throws on a D1 failure; the caller rethrows so
 * the queue retries, which is safe because the insert is idempotent per version.
 */
export async function classifyDay(
  db: Db,
  day: string,
  now: Date = new Date(),
): Promise<TrafficClassifyResult> {
  const built = await buildClassificationDay(db, day);
  const evaluatedAt = now.toISOString();

  const countsByClass = zeroCounts();
  let evidenceIncomplete = 0;
  const payload: ClassificationPayloadRow[] = built.rows.map((row) => {
    const result = classifyPageView(row, built.ctx);
    countsByClass[result.class] += 1;
    if (!result.evidenceComplete) evidenceIncomplete += 1;
    return { i: row.id, c: result.class, r: result.reasonCodes };
  });

  const before = await storedCount(db, day);
  let first = true;
  for (const chunk of chunked(payload, CLASSIFICATION_ROWS_PER_STATEMENT)) {
    // AECI-940: each chunk and the ledger rows that describe it commit together, so
    // the ledger never holds less than the table. The first batch of a run also
    // re-derives the day's other versions, which heals a day classified before the
    // ledger existed and now re-classified at a new version.
    const statements: BatchStmt[] = [];
    if (first) statements.push(ledgerRefreshDayStmt(db, day));
    statements.push(
      insertChunkStmt(db, chunk, {
        evaluatedAt,
        evidenceFrom: built.evidence.from,
        evidenceTo: built.evidence.to,
        day,
      }),
      ledgerUpsertChunkStmt(
        db,
        chunk.map((r) => r.i),
      ),
    );
    await runBatch(db, statements as BatchTuple);
    first = false;
  }
  const after = await storedCount(db, day);

  return {
    day,
    classifierVersion: TRAFFIC_CLASSIFIER_VERSION,
    fingerprint: await classifierFingerprint(),
    rowsSeen: built.rows.length,
    rowsWritten: after - before,
    countsByClass,
    evidenceIncomplete,
    swarmTruncated: built.swarm.truncated,
  };
}
