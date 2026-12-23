/**
 * The daily retention prune (AECI-584 / Phase 8.3 P3.2 — the
 * `ADMIN_PANEL_SPEC.md` §7.4 enforcer).
 *
 * A scheduled job (`../scheduled.ts`, cron `0 3 * * *`) deletes `page_views`
 * older than 400 days, `job_runs` older than 90, `notification_sends` older
 * than 400 (AECI-1202), `notification_delivery_events` older than 400
 * (AECI-1222), `user_activity_daily` days older than 400
 * (AECI-1208), `ownership_sync_deliveries` older than 400 (AECI-1418), the
 * `page_view_classifications` of every `page_views` row it deletes (AECI-1345), and
 * the `page_view_product_daily` rollup days before `page_views`' cutoff (AECI-2262), and
 * the `page_view_classification_days` ledger row of every `(day, version)` whose last
 * classification row it deletes (AECI-940). It is the **first scheduled
 * `DELETE` in the system's history**, which is why so much of this file is about
 * refusing to delete rather than deleting.
 *
 * ─── The one hazard that matters ─────────────────────────────────────────────
 *
 * Pruning raw `page_views` is irreversible in the database — PlanetScale's
 * point-in-time restore reaches back only 2 days (ADR 0065 §4.2), and every row this
 * job deletes is far older — and `metrics_daily` (§7.1 / AECI-581) is the only
 * aggregate that survives it. If this job outruns the 00:15 snapshot cron, that day's
 * totals are gone from the database: no snapshot, no raw rows to recompute from. So the gate below
 * verifies a `metrics_daily` row exists for EVERY day inside the cut window
 * before deleting anything, rather than trusting that the schedule held. Since
 * AECI-1228 the rows themselves survive in the R2 archive, and rule 5 refuses a
 * day the archive has not confirmed.
 *
 * ─── Contract (§7.4, five binding rules) ─────────────────────────────────────
 *
 *   1. **Chunked deletes.** D1 bills rows *written*, and a delete is a write; a
 *      single unbounded `DELETE` over the first cut window is the wrong first
 *      run. Every statement this module emits provably touches at most
 *      {@link PRUNE_CHUNK_ROWS} rows. The one exception is the classification-day
 *      ledger (AECI-940): its two statements touch one row per `(day, version)`
 *      before the cutoff day, a few rows on a normal night, and each row they
 *      delete lost its last classification row to this run's own chunks.
 *   2. **Never prune a day the snapshot has not captured** — see
 *      {@link findSnapshotGap}. A gap aborts the WHOLE run (every table), not
 *      just the `page_views` part: a gap means the §7.1 pipeline is unhealthy,
 *      and the right posture for a destructive job with a failed precondition is
 *      to do nothing and alert. Deferring a day of `job_runs` pruning costs ~120
 *      rows.
 *   3. **Hard exclusions.** `audit_log`, `workflow_instances` and
 *      `workflow_transitions` are governed by `STAGE_1_SPEC.md` §26.6, and this
 *      cron is not the vehicle for changing that. Since AECI-1638 the separate legal
 *      prune (`./legal-retention-prune`, ADR 0058) deletes `audit_log` rows older than
 *      four years, and the acceptance and grant records past their retention. Since
 *      AECI-1913 it also deletes the two workflow tables four years after the action.
 *      It is the one vehicle for those tables; this module still never names them.
 *      `metrics_daily` is the long memory §7.1 exists to keep.
 *      `recrawl_submissions` (AECI-1183) is the search-engine submission log, and
 *      `recrawl_submission_causes` (AECI-1184) is why each row was sent. Both are
 *      kept forever: ADR 0022's 2026-10-04 amendment exempts them from the audit
 *      invariant only while they are never deleted. {@link PRUNABLE} is the
 *      complete list of tables this module can touch, and a spec asserts the six
 *      are untouched by a real run.
 *   4. **One summary `audit_log` row per run**, in the SAME batch as the delete
 *      — `actor_type='system'`, `action='retention.pruned'`. Scheduled deletion
 *      is the explicit exception to the ADR 0022 / §13 D11 carve-out that
 *      exempts `metrics_daily` and `job_runs` bookkeeping: deletion is the one
 *      write whose fact cannot be recovered from the data afterwards. A run that
 *      deletes NOTHING writes no row — there is no fact to preserve, and 365
 *      no-op rows a year in an indefinite-retention table is a real cost.
 *   5. **Never prune a `page_views` day the archive has not confirmed**
 *      (AECI-1228, ADR 0050) — see {@link findArchiveGap}. The 03:00 job copies
 *      each day to R2 first (`./page-views-archive`). A day with rows in D1 and
 *      no `page_views_archive_days` row, or with more rows in D1 than that row
 *      counted, aborts the WHOLE run, like rule 2. The gate is on whenever the
 *      `PAGE_VIEWS_ARCHIVE` bucket is bound, and in production even when it is
 *      not (fail closed). Demo and local dev have no bucket and no gate.
 *
 * ─── Why a key cursor ────────────────────────────────────────────────────────
 *
 * When this was written `page_views` had no leading-`created_at` index (all
 * were `(dimension, created_at)`), so a bare `DELETE … WHERE created_at < ?` was a
 * full table scan. AECI-1482 added `page_views_created_at_idx`, but the cursor
 * stays: it is also the source of the row count (below). `id` is
 * `AUTOINCREMENT` and therefore co-monotonic with `created_at`, so
 * {@link planChunks} pages the PK instead and each statement
 * carries an explicit `id` range. Note that `created_at < cutoff` stays in every
 * DELETE: **the predicate is authoritative and the cursor is only pagination**,
 * so if that monotonicity is ever violated (clock skew, a backdated import) the
 * failure is under-deletion, never over-deletion.
 *
 * The cursor also produces the row COUNT, which is the harder half. §7.4 wants
 * `rowsDeleted` in the audit row, and D1 does not report `meta.changes` usefully
 * for batched writes. The test harness's `db.batch` shim returns per-statement
 * results from better-sqlite3 (`src/test/d1.ts`), which is not what D1 reports,
 * so a count read from it would test the shim. Counting the ids we selected is
 * the only form of that number both surfaces agree on. A
 * `DELETE … LIMIT n` chunk would be simpler and could not answer it at all.
 *
 * Two shapes are avoided deliberately. Neither is a claim about what D1 rejects
 * — **local D1 (`wrangler d1 execute --local`) accepted `DELETE … LIMIT 1` and a
 * 150-term `IN (…)` when this was written** — they are avoided because the
 * portability is not worth relying on and neither buys anything here:
 *
 *   - **`DELETE … LIMIT`** depends on `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`, which
 *     is a build flag rather than standard SQLite, and it cannot report a count.
 *   - **`… WHERE id IN (?, ?, …)`** would put the chunk size into the bound
 *     parameter count, and D1's documented per-query parameter cap is well below
 *     {@link PRUNE_CHUNK_ROWS}. Every id-table delete below binds three regardless
 *     of chunk size, every day-table delete at most eleven, and every AECI-1917
 *     sentinel at most eight, so the limit is simply not reachable.
 *
 * **The two day tables have no integer id.** `user_activity_daily` (AECI-1208) is
 * keyed `(user_id, day)`, and `page_view_product_daily` (AECI-2262) by its five-column
 * primary key, which leads with `day`. Each pages a unique key that leads with its day
 * column (AECI-2614): `(day, user_id)`, and the rollup's primary key in its own order.
 * A chunk reads up to {@link PRUNE_CHUNK_ROWS} keys with `day < cutoff` in key order,
 * after the previous chunk's last key, then deletes `day < cutoff AND key > cursor AND
 * key <= last`, with the keys compared as SQL row values. The first chunk has no lower
 * bound. The day predicate is the authority and the key range only paginates, exactly
 * as for the id tables, and the count still comes from the keys read. Before AECI-2614
 * these tables paged SQLite's hidden `rowid`, which Postgres does not have, and walked
 * the whole table in rowid order to find the due days. The key reads seek the day
 * index (`user_activity_daily_day_idx`) or the primary key's leading `day` instead.
 *
 * The general hazard is real even if these two instances are not: the harness is
 * better-sqlite3, not workerd, so a divergence in SQLite build options passes
 * every spec and fails in production — see the `SQLITE_MAX_COMPOUND_SELECT = 5`
 * note in `routes/admin-system.ts` for one that actually bit.
 *
 * ─── Overlapping runs (AECI-1917) ────────────────────────────────────────────
 *
 * The count comes from the plan's reads, so a plan that went stale before its batch
 * committed would claim rows another run already deleted. Two runs can overlap: a
 * duplicate cron fire, or a `{ job: 'retention' }` message pushed to a job queue during
 * the 03:00 run. So the batch opens with one count sentinel per planned table: the rows
 * up to the last planned key must still number what the plan counted, or the batch
 * aborts with nothing deleted and no audit row. A D1 batch is one serialized
 * transaction, so a sentinel that passes holds for every statement after it.
 * {@link runRetentionPruneWithReplan} replans once after an abort, and a second abort is
 * `skipped: 'concurrent_run'`, not a failure. The pattern is AECI-1638's in
 * `./legal-retention-prune`.
 */

import {
  ADMIN_SNAPSHOT_METRIC_KEYS,
  JOB_RUNS_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  NOTIFICATION_DELIVERY_EVENTS_RETENTION_DAYS,
  NOTIFICATION_SENDS_RETENTION_DAYS,
  OWNERSHIP_SYNC_DELIVERIES_RETENTION_DAYS,
  PAGE_VIEWS_RETENTION_DAYS,
  USER_ACTIVITY_RETENTION_DAYS,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { and, asc, count, gt, gte, inArray, lt, lte, min, sql, type SQL } from 'drizzle-orm';

import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';

import type { Db } from '../db/client';
import {
  jobRuns,
  metricsDaily,
  notificationDeliveryEvents,
  notificationSends,
  ownershipSyncDeliveries,
  pageViewClassificationDays,
  pageViewClassifications,
  pageViewProductDaily,
  pageViews,
  pageViewsArchiveDays,
  userActivityDaily,
} from '../db/schema';
import { shiftDay } from './admin-analytics';
import { auditInsert, type BatchStmt, type BatchTuple } from './audit';
import { abortIf, isAbortError, runBatch } from '../db/batch';
import { jsonEach } from '../db/dialect';

// ---------------------------------------------------------------------------
// Configuration (§7.4: "the window lives in a config constant, not a literal")
// ---------------------------------------------------------------------------

/**
 * Rows per DELETE statement. Small enough that no single statement is a
 * surprise, large enough that a steady-state day (~1,000 `page_views`) is two
 * statements. Deliberately NOT a bound-parameter count — see the header.
 */
export const PRUNE_CHUNK_ROWS = 500;

/**
 * Per-table ceiling on chunks in one run, i.e. ≤10,000 rows/table/run. Steady
 * state is ~1,000 `page_views` + ~120 `job_runs` rows per day, so this is ~10×
 * headroom; it exists so a catch-up run (a shortened window, a cron that stopped
 * firing for a month) is spread over several nights instead of becoming one
 * enormous batch. Hitting it is reported as `truncated`, not as a failure — the
 * next run continues from where this one stopped.
 */
export const MAX_CHUNKS_PER_TABLE = 20;

/**
 * Cap on `missingDays` in the skip report. The gap that matters is *that there
 * is one*; a 400-day window with no snapshots at all would otherwise put 400
 * date strings into a `job_runs.detail` payload and a Datadog log line.
 */
const MAX_REPORTED_MISSING_DAYS = 10;

/** The sentinel's abort token. SQLite has no `RAISE()` outside triggers, so malformed
 *  JSON is the in-statement abort, as in `./legal-retention-prune` (AECI-1917). */
export const RETENTION_RACE_TOKEN = 'retention-changed';

/**
 * The complete list of tables this module may delete from. Rule 3 of §7.4 in
 * executable form: `audit_log`, `workflow_instances`, `workflow_transitions`,
 * `metrics_daily`, `recrawl_submissions` and `recrawl_submission_causes` are
 * absent, and `retention-prune.spec.ts` asserts a real run leaves all six
 * untouched.
 *
 * `page_view_classifications` (AECI-1345, `DATABASE_SCHEMA.md` §9.7) has no window
 * of its own. It is a child of `page_views`: each `page_views` chunk first deletes
 * the classifications of exactly the rows it is about to delete, in the same batch
 * and before them, so the `ON DELETE CASCADE` never does the work and the count is
 * reported rather than lost. It is listed first because it is deleted first.
 *
 * `page_view_product_daily` (AECI-2262, `DATABASE_SCHEMA.md` §9.18) has no window of
 * its own either. It is derived from `page_views` and inherits its cutoff day, so a
 * rollup day goes in the same run as the raw rows it was built from. Its build ledger
 * (`page_view_product_daily_builds`) is never pruned.
 *
 * `page_view_classification_days` (AECI-940, `DATABASE_SCHEMA.md` §9.7a) is the
 * classification-day ledger. It has no window of its own. After the `page_views`
 * chunks, the same batch deletes each ledger row whose `(day, version)` has no
 * classification row left, so a ledger row goes with the last row it describes. It is
 * listed after `page_views` because it is deleted after them.
 */
export const PRUNABLE = [
  'page_view_classifications',
  'page_views',
  'page_view_classification_days',
  'page_view_product_daily',
  'job_runs',
  'notification_sends',
  'notification_delivery_events',
  'user_activity_daily',
  'ownership_sync_deliveries',
] as const;
export type PrunableTable = (typeof PRUNABLE)[number];

/**
 * Tables no prune may delete from yet. Empty since AECI-1718. No table here may join
 * {@link PRUNABLE}; `retention-prune.spec.ts` asserts it.
 *
 * `agreement_acceptances` and `license_grants` left this list with AECI-1638, and
 * `terms_acceptances` with AECI-1718. They are still never {@link PRUNABLE} here: the legal
 * prune (`./legal-retention-prune`, ADR 0058) deletes them. An agreement acceptance goes six
 * years after the vendor account ends and a grant five years after it ends
 * (`DATABASE_SCHEMA.md` §8.6d). A Terms acceptance goes six years after the account is
 * deleted (§8.6k). `retention-prune.spec.ts` asserts this module never names any of the
 * three tables.
 */
export const NEVER_PRUNED: readonly string[] = [];

/** The tables with a retention window of their own. A child table inherits its
 *  parent's window and cutoff. */
export type WindowedTable = Exclude<
  PrunableTable,
  'page_view_classifications' | 'page_view_classification_days' | 'page_view_product_daily'
>;

/**
 * Where each prunable table keeps its age column and its pagination cursor.
 *
 * - `kind: 'id'`: an AUTOINCREMENT `id` cursor, with an ISO-timestamp age column
 *   compared against the cutoff instant.
 * - `kind: 'day'`: no integer id, so the cursor is `key`, a unique column list that
 *   leads with the age column, compared as a row value. The age column is a
 *   `YYYY-MM-DD` day compared against the cutoff day. See the header.
 *
 * The age column is the authoritative predicate either way. Widened to the base
 * Drizzle types so one code path serves every table.
 */
type PruneSource =
  | { kind: 'id'; table: PgTable; id: PgColumn; age: PgColumn }
  | {
      kind: 'day';
      table: PgTable;
      age: PgColumn;
      /** Unique, and `key[0]` is `age`, so key order is day order. */
      key: readonly [PgColumn, ...PgColumn[]];
    };

const SOURCES: Record<WindowedTable, PruneSource> = {
  page_views: { kind: 'id', table: pageViews, id: pageViews.id, age: pageViews.createdAt },
  job_runs: { kind: 'id', table: jobRuns, id: jobRuns.id, age: jobRuns.startedAt },
  notification_sends: {
    kind: 'id',
    table: notificationSends,
    id: notificationSends.id,
    age: notificationSends.createdAt,
  },
  notification_delivery_events: {
    kind: 'id',
    table: notificationDeliveryEvents,
    id: notificationDeliveryEvents.id,
    age: notificationDeliveryEvents.createdAt,
  },
  user_activity_daily: {
    kind: 'day',
    table: userActivityDaily,
    age: userActivityDaily.day,
    // The primary key is `(user_id, day)`. Day first, so the read seeks `day_idx`.
    key: [userActivityDaily.day, userActivityDaily.userId],
  },
  ownership_sync_deliveries: {
    kind: 'id',
    table: ownershipSyncDeliveries,
    id: ownershipSyncDeliveries.id,
    age: ownershipSyncDeliveries.createdAt,
  },
};

/** The rollup's source: a `day` table, paged by its primary key, cut at the `page_views`
 *  cutoff day. The key is the primary key in its declared order, which leads with `day`. */
const PRODUCT_DAILY_SOURCE: Extract<PruneSource, { kind: 'day' }> = {
  kind: 'day',
  table: pageViewProductDaily,
  age: pageViewProductDaily.day,
  key: [
    pageViewProductDaily.day,
    pageViewProductDaily.productId,
    pageViewProductDaily.human,
    pageViewProductDaily.ownerVisit,
    pageViewProductDaily.trafficClass,
  ],
};

/** The value a table's age column is compared against: the cutoff instant for a
 *  timestamp column, the cutoff day for a day column. */
function ageCutoff(table: WindowedTable, cutoff: { day: string; iso: string }): string {
  return SOURCES[table].kind === 'day' ? cutoff.day : cutoff.iso;
}

/**
 * Resolve a retention window: the reviewed `@aeci/shared` default unless a valid
 * env override is present.
 *
 * An invalid or too-short override is IGNORED rather than clamped, and reported
 * through `onInvalid` so the operator finds out. Clamping a typo'd `4` to 30
 * would silently start deleting a year of data on the next tick; falling back to
 * 400 does nothing, which is the correct failure direction for this job.
 */
export function resolveRetentionDays(
  raw: string | undefined,
  fallbackDays: number,
  onInvalid?: (reason: string) => void,
): number {
  if (raw === undefined || raw.trim() === '') return fallbackDays;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    onInvalid?.(`"${raw}" is not a whole number of days`);
    return fallbackDays;
  }
  if (parsed < MIN_RETENTION_DAYS) {
    onInvalid?.(
      `${parsed} is below the ${MIN_RETENTION_DAYS}-day floor (the typo guard; see MIN_RETENTION_DAYS)`,
    );
    return fallbackDays;
  }
  return parsed;
}

/** Every window, each resolved from its optional override. */
export function resolveRetentionWindows(
  env: {
    PAGE_VIEWS_RETENTION_DAYS?: string;
    JOB_RUNS_RETENTION_DAYS?: string;
    NOTIFICATION_SENDS_RETENTION_DAYS?: string;
    NOTIFICATION_DELIVERY_EVENTS_RETENTION_DAYS?: string;
    USER_ACTIVITY_RETENTION_DAYS?: string;
    OWNERSHIP_SYNC_DELIVERIES_RETENTION_DAYS?: string;
  },
  onInvalid?: (table: WindowedTable, reason: string) => void,
): Record<WindowedTable, number> {
  return {
    page_views: resolveRetentionDays(
      env.PAGE_VIEWS_RETENTION_DAYS,
      PAGE_VIEWS_RETENTION_DAYS,
      (reason) => onInvalid?.('page_views', reason),
    ),
    job_runs: resolveRetentionDays(env.JOB_RUNS_RETENTION_DAYS, JOB_RUNS_RETENTION_DAYS, (reason) =>
      onInvalid?.('job_runs', reason),
    ),
    notification_sends: resolveRetentionDays(
      env.NOTIFICATION_SENDS_RETENTION_DAYS,
      NOTIFICATION_SENDS_RETENTION_DAYS,
      (reason) => onInvalid?.('notification_sends', reason),
    ),
    notification_delivery_events: resolveRetentionDays(
      env.NOTIFICATION_DELIVERY_EVENTS_RETENTION_DAYS,
      NOTIFICATION_DELIVERY_EVENTS_RETENTION_DAYS,
      (reason) => onInvalid?.('notification_delivery_events', reason),
    ),
    user_activity_daily: resolveRetentionDays(
      env.USER_ACTIVITY_RETENTION_DAYS,
      USER_ACTIVITY_RETENTION_DAYS,
      (reason) => onInvalid?.('user_activity_daily', reason),
    ),
    ownership_sync_deliveries: resolveRetentionDays(
      env.OWNERSHIP_SYNC_DELIVERIES_RETENTION_DAYS,
      OWNERSHIP_SYNC_DELIVERIES_RETENTION_DAYS,
      (reason) => onInvalid?.('ownership_sync_deliveries', reason),
    ),
  };
}

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

export interface PrunedTable {
  table: PrunableTable;
  /** Exclusive ISO instant; always a UTC midnight. */
  cutoff: string;
  rowsDeleted: number;
  /** True when {@link MAX_CHUNKS_PER_TABLE} stopped the run short. */
  truncated: boolean;
}

export type RetentionSkipReason = 'metrics_daily_gap' | 'archive_gap' | 'archive_mismatch';

export type RetentionPruneResult =
  | {
      status: 'pruned';
      tables: PrunedTable[];
      rowsDeleted: number;
      /** The one summary row written in the same batch, for the §26.5 forward.
       *  Absent when `rowsDeleted` is 0 — no delete, no batch, no audit row. */
      auditEntry?: AuditLogEntry;
      /** True when a first plan lost a race and this result is the replan's (AECI-1917). */
      replanned?: boolean;
    }
  | {
      status: 'skipped';
      /** The plan lost a race twice in a row, so this run deleted nothing (AECI-1917,
       *  {@link runRetentionPruneWithReplan}). No gate fired, so there are no days. */
      reason: 'concurrent_run';
      tables: PrunedTable[];
      rowsDeleted: 0;
    }
  | {
      status: 'skipped';
      /** `metrics_daily_gap`: rule 2, a day with no snapshot. `archive_gap`: rule 5,
       *  a day with `page_views` rows and no archive ledger row. `archive_mismatch`:
       *  rule 5, a day with more rows in D1 than the ledger counted. */
      reason: RetentionSkipReason;
      /** Inclusive day range that would have been pruned. */
      window: { fromDay: string; toDay: string };
      /** The days that tripped the gate named by `reason`. */
      missingCount: number;
      /** First {@link MAX_REPORTED_MISSING_DAYS}, oldest first. */
      missingDays: string[];
      tables: PrunedTable[];
      rowsDeleted: 0;
    };

// ---------------------------------------------------------------------------
// Cutoffs and probes
// ---------------------------------------------------------------------------

/**
 * The exclusive cutoff instant for a window, snapped to a UTC midnight.
 *
 * Whole-day boundaries are load-bearing, not tidiness: they make the cut window
 * a set of COMPLETE days, so the `metrics_daily` gate can be exact (a snapshot
 * covers a whole day) and the row counts line up with the day series the panel
 * charts. A rolling `now - 400d` instant would delete a partial day whose
 * snapshot is fine but whose boundary nothing else in the system shares.
 */
export function cutoffFor(now: Date, retentionDays: number): { day: string; iso: string } {
  const day = shiftDay(now.toISOString().slice(0, 10), -retentionDays);
  return { day, iso: `${day}T00:00:00.000Z` };
}

/** The oldest surviving row's age value, or null on an empty table. Reads ONE
 *  row off the PK index — this is the probe that makes the whole "deletes
 *  nothing until ~2027-07" era cost a single row read per table per night. A day
 *  table reads `min(day)` off its `(day)` index instead. */
async function oldestCreatedAt(db: Db, table: WindowedTable): Promise<string | null> {
  const src = SOURCES[table];
  if (src.kind === 'day') {
    const [row] = await db.select({ age: min(src.age) }).from(src.table);
    return (row?.age as string | null | undefined) ?? null;
  }
  const [row] = await db.select({ age: src.age }).from(src.table).orderBy(asc(src.id)).limit(1);
  return (row?.age as string | undefined) ?? null;
}

/**
 * §7.4 rule 2. Every UTC day in `[fromDay, toDay]` that has no `metrics_daily`
 * row for any SNAPSHOT key.
 *
 * **Presence of ANY snapshot-key row for the day counts as captured**,
 * deliberately — not all of them. AECI-581's backfill zero-fills the flow series
 * but cannot reconstruct stocks (§7.1: a past total is unrecoverable), so an "all
 * keys present" test would deadlock the prune on every pre-snapshot day, forever.
 * The backfill writes only snapshot keys, so a backfilled day still counts.
 *
 * **Only the snapshot vocabulary counts (AECI-820, `ADMIN_PANEL_SPEC.md` §5.24.8).**
 * `metrics_daily` has a second writer: the weekly search ingest files Google's
 * figures under Pacific dates (`SEARCH_INGEST_METRIC_KEYS`). Those rows say nothing
 * about whether the 00:15 snapshot captured the day. If they counted, an ingest row
 * on a day the snapshot missed would clear the prune to delete that day's raw
 * `page_views`, and nothing could rebuild it. So the probe is an allow-list of
 * `ADMIN_SNAPSHOT_METRIC_KEYS`, not a deny-list of the ingest prefix: a future
 * third writer is excluded by default rather than counted by default.
 *
 * The list binds one parameter per key, plus the two day bounds. D1 caps a query
 * at 100 bound parameters, and `retention-prune.spec.ts` asserts the list stays
 * under it. The read seeks the PK, which leads with `day`, and filters `metric`
 * inside the day range.
 */
export async function findSnapshotGap(db: Db, fromDay: string, toDay: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ day: metricsDaily.day })
    .from(metricsDaily)
    .where(
      and(
        gte(metricsDaily.day, fromDay),
        lte(metricsDaily.day, toDay),
        inArray(metricsDaily.metric, [...ADMIN_SNAPSHOT_METRIC_KEYS]),
      ),
    );
  const captured = new Set(rows.map((r) => r.day));
  return daysBetween(fromDay, toDay).filter((day) => !captured.has(day));
}

/**
 * Every `YYYY-MM-DD` in `[fromDay, toDay]`, inclusive.
 *
 * Deliberately NOT `enumerateDays(utcRangeWindow(…))` from `./admin-analytics`:
 * that pair caps at `ADMIN_METRICS_MAX_DAYS` and throws an `ApiError` past it,
 * which is right for a request but wrong here — a cron that stopped firing for a
 * year produces a longer-than-400-day cut window, and the gate must evaluate it,
 * not crash on it.
 */
export function daysBetween(fromDay: string, toDay: string): string[] {
  const out: string[] = [];
  for (let day = fromDay; day <= toDay; day = shiftDay(day, 1)) out.push(day);
  return out;
}

/**
 * §7.4 rule 5 (AECI-1228). The `page_views` days the prune would delete that the
 * archive has not confirmed, split by why.
 *
 * Reads every row the prune would delete (`created_at < cutoff`), grouped by day,
 * off `page_views_created_at_idx`. That is the whole cut window, not just the days
 * from the oldest row's day, so a backdated row is gated too. Steady state is one
 * day of rows a night.
 *
 * - `gap`: a day with rows and no ledger row.
 * - `mismatch`: a day with MORE rows in D1 than the ledger counted. Fewer is
 *   expected, not a mismatch. A truncated run ({@link MAX_CHUNKS_PER_TABLE})
 *   leaves part of a day behind, and the archive still holds every row of it.
 *   Nothing else deletes `page_views` rows.
 */
export async function findArchiveGap(
  db: Db,
  cutoffIso: string,
): Promise<{ gap: string[]; mismatch: string[] }> {
  const dayOf = sql<string>`substr(${pageViews.createdAt}, 1, 10)`;
  const counts = await db
    .select({ day: dayOf, n: count() })
    .from(pageViews)
    .where(lt(pageViews.createdAt, cutoffIso))
    .groupBy(dayOf)
    .orderBy(dayOf);
  if (counts.length === 0) return { gap: [], mismatch: [] };
  const fromDay = counts[0]?.day as string;
  const toDay = counts[counts.length - 1]?.day as string;
  const ledger = await db
    .select({ day: pageViewsArchiveDays.day, rows: pageViewsArchiveDays.pageViewsRows })
    .from(pageViewsArchiveDays)
    .where(and(gte(pageViewsArchiveDays.day, fromDay), lte(pageViewsArchiveDays.day, toDay)));
  const archived = new Map(ledger.map((r) => [r.day, r.rows]));
  const gap: string[] = [];
  const mismatch: string[] = [];
  for (const { day, n } of counts) {
    const rows = archived.get(day);
    if (rows === undefined) gap.push(day);
    else if (n > rows) mismatch.push(day);
  }
  return { gap, mismatch };
}

// ---------------------------------------------------------------------------
// Chunk planning
// ---------------------------------------------------------------------------

interface ChunkPlan {
  /** Count checks that abort the batch when the planned rows moved (AECI-1917). They
   *  must run before every delete in the batch. */
  sentinels: BatchStmt[];
  statements: BatchStmt[];
  rowsDeleted: number;
  truncated: boolean;
  /** `page_views` only: the `page_view_classifications` rows its chunks delete
   *  first. Zero for every other table. */
  childRowsDeleted: number;
  /** The last `id` the chunks cover. 0 when none, and always 0 for a day table, whose
   *  cursor is a key tuple that only its own sentinel reads. */
  cursor: number;
  /** `page_views` only: the UTC days of the rows the chunks delete, in no order. Read from
   *  the chunk reads' own rows, so it costs no extra row (AECI-940). Empty otherwise. */
  touchedDays: string[];
}

/**
 * Build the DELETE statements for one table without executing anything.
 *
 * Planning and committing are separate so that every chunk across BOTH tables
 * lands in one atomic `db.batch` together with the single audit row — which is
 * how §7.4's "one summary row per run, in the same batch as the delete" survives
 * chunking at all. D1 has no interactive transactions; the batch is the only
 * atomic unit available (ADR 0016).
 *
 * Each iteration reads up to {@link PRUNE_CHUNK_ROWS} ids in PK order and emits
 * a DELETE bounded by that id range, so `rowsDeleted` is exact (counted from the
 * ids actually seen) rather than inferred from a result — D1 does not report
 * `meta.changes` reliably for batched writes, and the test harness's batch shim
 * answers from better-sqlite3, not from D1.
 */
async function planChunks(db: Db, table: WindowedTable, cutoffIso: string): Promise<ChunkPlan> {
  const statements: BatchStmt[] = [];
  let rowsDeleted = 0;
  let childRowsDeleted = 0;
  let cursor = 0;
  const touched = new Set<string>();

  const src = SOURCES[table];
  if (src.kind === 'day') return planDayChunks(db, src, cutoffIso);

  // AECI-1917: the chunks cover every row with `0 < id <= cursor` under the age
  // predicate, because the cursor starts at 0 and each chunk starts where the last one
  // stopped. So the count over that range must still equal the plan's at commit time.
  // The lower bound is the plan's own: a row at id 0 or below is never planned, and
  // counting it would abort every run forever.
  const finish = (truncated: boolean): ChunkPlan => {
    const sentinels: BatchStmt[] = [];
    if (rowsDeleted > 0) {
      const upTo = and(lt(src.age, cutoffIso), gt(src.id, 0), lte(src.id, cursor));
      sentinels.push(
        abortWhen(
          db,
          sql`(${db.select({ n: count() }).from(src.table).where(upTo)}) <> ${rowsDeleted}`,
        ),
      );
      if (table === 'page_views' && childRowsDeleted > 0) {
        const children = db
          .select({ n: count() })
          .from(pageViewClassifications)
          .where(
            inArray(
              pageViewClassifications.pageViewId,
              db.select({ id: pageViews.id }).from(pageViews).where(upTo),
            ),
          );
        sentinels.push(abortWhen(db, sql`(${children}) <> ${childRowsDeleted}`));
      }
    }
    const touchedDays = [...touched];
    return { sentinels, statements, rowsDeleted, truncated, childRowsDeleted, cursor, touchedDays };
  };

  for (let chunk = 0; chunk < MAX_CHUNKS_PER_TABLE; chunk += 1) {
    const rows = await db
      .select({ id: src.id, age: src.age })
      .from(src.table)
      .where(and(lt(src.age, cutoffIso), gt(src.id, cursor)))
      .orderBy(asc(src.id))
      .limit(PRUNE_CHUNK_ROWS);
    const ids = rows.map((r) => r.id as number);

    if (ids.length === 0) return finish(false);
    // `view_day` is `substr(created_at, 1, 10)` (§9.7), so these are the ledger days
    // whose classification rows this chunk deletes.
    if (table === 'page_views') for (const r of rows) touched.add(String(r.age).slice(0, 10));

    const lastId = ids[ids.length - 1] as number;
    // The date predicate is repeated on purpose: the id range is pagination, the
    // predicate is the authority. See the header note on monotonicity.
    const range = and(lt(src.age, cutoffIso), gt(src.id, cursor), lte(src.id, lastId));
    if (table === 'page_views') {
      // AECI-1345: the classifications of exactly these rows, deleted FIRST, under
      // the same range and age predicate. Counted here because neither D1 nor the
      // harness reports a batched delete's row count. The subquery binds three
      // values, like the parent delete, whatever the chunk size.
      const ofChunk = inArray(
        pageViewClassifications.pageViewId,
        db.select({ id: pageViews.id }).from(pageViews).where(range),
      );
      const [counted] = await db
        .select({ n: count() })
        .from(pageViewClassifications)
        .where(ofChunk);
      const n = counted?.n ?? 0;
      if (n > 0) {
        statements.push(db.delete(pageViewClassifications).where(ofChunk));
        childRowsDeleted += n;
      }
    }
    statements.push(db.delete(src.table).where(range));
    rowsDeleted += ids.length;
    cursor = lastId;

    if (ids.length < PRUNE_CHUNK_ROWS) return finish(false);
  }

  return finish(true);
}

/**
 * {@link planChunks} for a table with no integer id (AECI-1208, AECI-2262). Pages the
 * source's unique `key` (AECI-2614) under the same caps, so the chunk size, the
 * per-table ceiling, the exact count, the "predicate is the authority" rule and the
 * sentinel are all unchanged. `cutoffDay` is a `YYYY-MM-DD` compared against the
 * table's day column.
 *
 * The sentinel counts the rows with `day < cutoff AND key <= cursor`. It needs no lower
 * bound: the first chunk had none, so every due row up to the cursor was planned.
 */
async function planDayChunks(
  db: Db,
  src: Extract<PruneSource, { kind: 'day' }>,
  cutoffDay: string,
): Promise<ChunkPlan> {
  const statements: BatchStmt[] = [];
  let rowsDeleted = 0;
  let cursor: readonly unknown[] | null = null;
  const due = lt(src.age, cutoffDay);
  const keyFields = Object.fromEntries(src.key.map((column, i) => [`k${i}`, column]));
  const keyOf = (row: Record<string, unknown>) => src.key.map((_, i) => row[`k${i}`]);

  const finish = (truncated: boolean): ChunkPlan => ({
    sentinels:
      cursor !== null && rowsDeleted > 0
        ? [
            abortWhen(
              db,
              sql`(${db
                .select({ n: count() })
                .from(src.table)
                .where(and(due, keyCompare(src.key, '<=', cursor)))}) <> ${rowsDeleted}`,
            ),
          ]
        : [],
    statements,
    rowsDeleted,
    truncated,
    childRowsDeleted: 0,
    cursor: 0,
    touchedDays: [],
  });

  for (let chunk = 0; chunk < MAX_CHUNKS_PER_TABLE; chunk += 1) {
    const after = cursor === null ? undefined : keyCompare(src.key, '>', cursor);
    const keys = (
      await db
        .select(keyFields)
        .from(src.table)
        .where(and(due, after))
        .orderBy(...src.key.map((column) => asc(column)))
        .limit(PRUNE_CHUNK_ROWS)
    ).map(keyOf);

    if (keys.length === 0) return finish(false);

    const last = keys[keys.length - 1] as unknown[];
    statements.push(db.delete(src.table).where(and(due, after, keyCompare(src.key, '<=', last))));
    rowsDeleted += keys.length;
    cursor = last;

    if (keys.length < PRUNE_CHUNK_ROWS) return finish(false);
  }

  return finish(true);
}

/** `(k1, k2, …) <op> (?, ?, …)`: a row-value comparison of a key against bound values.
 *  SQLite and Postgres both compare row values left to right, as key order does. */
function keyCompare(key: readonly PgColumn[], op: '>' | '<=', values: readonly unknown[]): SQL {
  const columns = sql.join(
    key.map((column) => sql`${column}`),
    sql`, `,
  );
  const bound = sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );
  return sql`(${columns}) ${sql.raw(op)} (${bound})`;
}

/** `(day, version)` of the ledger row in a correlated subquery. Spelled out, because
 *  Drizzle may render a column bare and `pvc` has columns of the same names. */
const LEDGER_DAY_VERSION = sql.raw(
  `pvc.view_day = "page_view_classification_days"."view_day"
     and pvc.classifier_version = "page_view_classification_days"."classifier_version"`,
);

/**
 * The classification-day ledger's part of a run (AECI-940, `DATABASE_SCHEMA.md`
 * §9.7a), planned after the `page_views` chunks and run after them in the batch.
 *
 * Every pruned classification row has `view_day < cutoffDay`, because the cutoff is a
 * midnight. So only ledger rows before that day can lose rows. A row goes when its
 * `(day, version)` has no classification row left. The count is read from the plan:
 * untruncated, every classification row before the cutoff day goes, so every ledger
 * row before it does. Truncated, a row goes when no classification row of its
 * `(day, version)` lies past the chunks' `page_views` cursor.
 *
 * **The truncated count is exact, not an upper bound.** The chunks delete every
 * `page_views` row with `0 < id <= cursor` and `created_at` before the cutoff. A
 * ledger row before `cutoffDay` describes only views whose `view_day`, the first ten
 * characters of `created_at`, is before `cutoffDay`. Such a `created_at` sorts before
 * the cutoff's midnight, so every one of its views at or below the cursor is deleted.
 * A view at or below the cursor with `created_at` on or after the cutoff belongs to a
 * ledger row on or after `cutoffDay`, which this count never reads.
 *
 * A truncated run can leave part of a day. Its surviving ledger rows are then
 * re-derived from the rows left, so `last_evaluated_at` stays the scan's value. Only
 * the days the chunks touched are re-derived: a day the chunks never reached lost no
 * row, so its ledger row is already right. A touched day that lost every row has had
 * its ledger row deleted by then, so the update never writes a NULL. An untruncated
 * run leaves no such day and emits no update.
 */
async function planLedgerPrune(
  db: Db,
  cutoffDay: string,
  pageViewsPlan: { truncated: boolean; cursor: number; touchedDays: readonly string[] },
): Promise<{ statements: BatchStmt[]; rowsDeleted: number }> {
  const before = lt(pageViewClassificationDays.viewDay, cutoffDay);
  const [counted] = await db
    .select({ n: count() })
    .from(pageViewClassificationDays)
    .where(
      pageViewsPlan.truncated
        ? and(
            before,
            sql`not exists (select 1 from ${pageViewClassifications} as pvc
               where ${LEDGER_DAY_VERSION} and pvc.page_view_id > ${pageViewsPlan.cursor})`,
          )
        : before,
    );
  const rowsDeleted = counted?.n ?? 0;
  const statements: BatchStmt[] = [];
  if (rowsDeleted > 0) {
    statements.push(
      db
        .delete(pageViewClassificationDays)
        .where(
          and(
            before,
            sql`not exists (select 1 from ${pageViewClassifications} as pvc where ${LEDGER_DAY_VERSION})`,
          ),
        ),
    );
  }
  // After the delete: it removes every row this update would set to NULL.
  if (pageViewsPlan.truncated && pageViewsPlan.touchedDays.length > 0) {
    statements.push(
      db
        .update(pageViewClassificationDays)
        .set({
          lastEvaluatedAt: sql`(select max(pvc.evaluated_at) from ${pageViewClassifications} as pvc where ${LEDGER_DAY_VERSION})`,
        })
        .where(
          and(
            before,
            sql`${pageViewClassificationDays.viewDay} in (select value from ${jsonEach(
              JSON.stringify(pageViewsPlan.touchedDays),
            )})`,
          ),
        ),
    );
  }
  return { statements, rowsDeleted };
}

/** A sentinel that aborts the batch when `condition` is true at commit time. */
function abortWhen(db: Db, condition: SQL): BatchStmt {
  return abortIf(db, sql`${condition}`, RETENTION_RACE_TOKEN);
}

/** True when a batch failed because one of this module's sentinels fired. */
export function isRetentionRaceError(error: unknown): boolean {
  return isAbortError(error);
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * Prune every table in {@link PRUNABLE}, or refuse to.
 *
 * Never throws for an operational reason — a snapshot gap or an archive gap is
 * reported as `status: 'skipped'`, not raised. A genuine D1 failure DOES
 * propagate: the caller records `outcome: 'failed'` and the batch (being atomic)
 * has changed nothing. So does a sentinel abort (AECI-1917, a stale plan), which
 * {@link runRetentionPruneWithReplan} catches and replans; the job calls that.
 *
 * `archiveRequired` turns on rule 5. The job sets it when the `PAGE_VIEWS_ARCHIVE`
 * bucket is bound, and in production always. Off, the run behaves as it did before
 * AECI-1228.
 */
export async function runRetentionPrune(
  db: Db,
  now: Date,
  windows: Record<WindowedTable, number>,
  options: { archiveRequired?: boolean } = {},
): Promise<RetentionPruneResult> {
  const pageViewsCutoff = cutoffFor(now, windows.page_views);
  const cutoffs = {
    // A child inherits its parent's cutoff (§9.7: aligned, not independent).
    page_view_classifications: pageViewsCutoff,
    page_views: pageViewsCutoff,
    // AECI-940: the ledger row goes with the last classification row it describes.
    page_view_classification_days: pageViewsCutoff,
    // AECI-2262: derived from `page_views`, so cut with it.
    page_view_product_daily: pageViewsCutoff,
    job_runs: cutoffFor(now, windows.job_runs),
    notification_sends: cutoffFor(now, windows.notification_sends),
    notification_delivery_events: cutoffFor(now, windows.notification_delivery_events),
    user_activity_daily: cutoffFor(now, windows.user_activity_daily),
    ownership_sync_deliveries: cutoffFor(now, windows.ownership_sync_deliveries),
  } as const;

  const oldestPageView = await oldestCreatedAt(db, 'page_views');
  const pageViewsHaveWork = oldestPageView !== null && oldestPageView < cutoffs.page_views.iso;

  // §7.4 rules 2 and 5 — evaluated BEFORE any planning, and each gates the whole run.
  if (pageViewsHaveWork) {
    const fromDay = (oldestPageView as string).slice(0, 10);
    // The last COMPLETE day the cutoff removes: the cutoff is that day's
    // midnight, so the final affected day is the one before it.
    const toDay = shiftDay(cutoffs.page_views.day, -1);
    const skip = (reason: RetentionSkipReason, days: string[]): RetentionPruneResult => ({
      status: 'skipped',
      reason,
      window: { fromDay, toDay },
      missingCount: days.length,
      missingDays: days.slice(0, MAX_REPORTED_MISSING_DAYS),
      // Every table reported at zero rather than omitted, so the
      // `rows_deleted` series stays continuous and a threshold monitor can be
      // written against it. A skip is a run, not an absence.
      tables: PRUNABLE.map((table) => ({
        table,
        cutoff: cutoffs[table].iso,
        rowsDeleted: 0,
        truncated: false,
      })),
      rowsDeleted: 0,
    });

    const missing = fromDay <= toDay ? await findSnapshotGap(db, fromDay, toDay) : [];
    if (missing.length > 0) return skip('metrics_daily_gap', missing);

    if (options.archiveRequired) {
      const { gap, mismatch } = await findArchiveGap(db, cutoffs.page_views.iso);
      // A mismatch first: it needs an operator, while a gap heals when the
      // archive step next succeeds (docs/runbooks/alerts.md "Retention prune skipped").
      if (mismatch.length > 0) return skip('archive_mismatch', mismatch);
      if (gap.length > 0) return skip('archive_gap', gap);
    }
  }

  const sentinels: BatchStmt[] = [];
  const statements: BatchStmt[] = [];
  const tables: PrunedTable[] = [];

  for (const table of PRUNABLE) {
    // Planned inside the `page_views` chunks below, never on its own.
    if (table === 'page_view_classifications' || table === 'page_view_classification_days') {
      continue;
    }
    if (table === 'page_view_product_daily') {
      // AECI-2262: the rollup's days go with the raw rows, at `page_views`' cutoff day.
      const cutoff = cutoffs[table];
      const [row] = await db
        .select({ age: min(pageViewProductDaily.day) })
        .from(pageViewProductDaily);
      const oldest = row?.age ?? null;
      if (oldest === null || oldest >= cutoff.day) {
        tables.push({ table, cutoff: cutoff.iso, rowsDeleted: 0, truncated: false });
        continue;
      }
      const plan = await planDayChunks(db, PRODUCT_DAILY_SOURCE, cutoff.day);
      sentinels.push(...plan.sentinels);
      statements.push(...plan.statements);
      tables.push({
        table,
        cutoff: cutoff.iso,
        rowsDeleted: plan.rowsDeleted,
        truncated: plan.truncated,
      });
      continue;
    }
    const cutoff = cutoffs[table];
    // `page_views` already has its probe; re-probing each other table is one row.
    const oldest = table === 'page_views' ? oldestPageView : await oldestCreatedAt(db, table);
    const limit = ageCutoff(table, cutoff);
    if (oldest === null || oldest >= limit) {
      if (table === 'page_views') {
        tables.push({
          table: 'page_view_classifications',
          cutoff: cutoff.iso,
          rowsDeleted: 0,
          truncated: false,
        });
      }
      tables.push({ table, cutoff: cutoff.iso, rowsDeleted: 0, truncated: false });
      if (table === 'page_views') {
        tables.push({
          table: 'page_view_classification_days',
          cutoff: cutoff.iso,
          rowsDeleted: 0,
          truncated: false,
        });
      }
      continue;
    }
    const plan = await planChunks(db, table, limit);
    sentinels.push(...plan.sentinels);
    statements.push(...plan.statements);
    if (table === 'page_views') {
      // Truncation is shared: the child is deleted chunk by chunk with its parent,
      // so a truncated `page_views` run leaves the classifications of every row
      // past its cursor untouched too.
      tables.push({
        table: 'page_view_classifications',
        cutoff: cutoff.iso,
        rowsDeleted: plan.childRowsDeleted,
        truncated: plan.truncated,
      });
    }
    tables.push({
      table,
      cutoff: cutoff.iso,
      rowsDeleted: plan.rowsDeleted,
      truncated: plan.truncated,
    });
    if (table === 'page_views') {
      // AECI-940: after the chunks, so its statements see the rows they left.
      const ledger = await planLedgerPrune(db, cutoff.day, plan);
      statements.push(...ledger.statements);
      tables.push({
        table: 'page_view_classification_days',
        cutoff: cutoff.iso,
        rowsDeleted: ledger.rowsDeleted,
        truncated: plan.truncated,
      });
    }
  }

  const rowsDeleted = tables.reduce((sum, t) => sum + t.rowsDeleted, 0);
  if (rowsDeleted === 0) return { status: 'pruned', tables, rowsDeleted: 0 };

  // §7.4 rule 4 / ADR 0022's exception. ONE row for the run, carrying the
  // per-table `{table, cutoff, rowsDeleted}` triples the spec names, in the SAME
  // batch as every delete — atomic on D1, so there is no window in which rows
  // are gone and the fact of their deletion is not recorded.
  const auditEntry: AuditLogEntry = {
    actorType: 'system',
    action: 'retention.pruned',
    entityType: 'retention',
    metadata: {
      rowsDeleted,
      tables: tables
        .filter((t) => t.rowsDeleted > 0)
        .map((t) => ({ table: t.table, cutoff: t.cutoff, rowsDeleted: t.rowsDeleted })),
    },
  };
  // STATEMENT ORDER IS LOAD-BEARING (AECI-1917). Every sentinel comes before every
  // delete: a `page_views` chunk deletes its classifications first, so a sentinel placed
  // after them would count a state this batch already changed. A D1 batch is one
  // serialized transaction, so the sentinels that pass hold for the rest of it. The
  // `retention.pruned` insert comes last.
  const batch: BatchStmt[] = [...sentinels, ...statements, auditInsert(db, auditEntry)];
  await runBatch(db, batch as BatchTuple);

  return { status: 'pruned', tables, rowsDeleted, auditEntry };
}

/**
 * {@link runRetentionPrune}, replanned once when its batch lost a race (AECI-1917).
 *
 * A sentinel abort means the planned rows moved between the plan and the commit: an
 * overlapping run of this job deleted them first, or a backdated row landed inside a
 * planned range. Nothing was deleted. One replan, at once, reads the state as it is now:
 * after an overlapping run it finds nothing left and writes no audit row. A second abort in
 * a row is reported as `skipped: 'concurrent_run'`, not thrown, so a run that only lost a
 * race never fails its `job_runs` row or sends the failure email. The next night plans
 * from scratch. Any other error is thrown, as before.
 */
export async function runRetentionPruneWithReplan(
  db: Db,
  now: Date,
  windows: Record<WindowedTable, number>,
  options: { archiveRequired?: boolean } = {},
): Promise<RetentionPruneResult> {
  try {
    return await runRetentionPrune(db, now, windows, options);
  } catch (error) {
    if (!isRetentionRaceError(error)) throw error;
  }
  try {
    const result = await runRetentionPrune(db, now, windows, options);
    return result.status === 'pruned' ? { ...result, replanned: true } : result;
  } catch (error) {
    if (!isRetentionRaceError(error)) throw error;
    const pageViewsCutoff = cutoffFor(now, windows.page_views).iso;
    return {
      status: 'skipped',
      reason: 'concurrent_run',
      tables: PRUNABLE.map((table) => ({
        table,
        cutoff:
          table === 'page_view_classifications' ||
          table === 'page_view_classification_days' ||
          table === 'page_view_product_daily'
            ? pageViewsCutoff
            : cutoffFor(now, windows[table]).iso,
        rowsDeleted: 0,
        truncated: false,
      })),
      rowsDeleted: 0,
    };
  }
}

// ---------------------------------------------------------------------------
// Observability (docs/OBSERVABILITY.md)
// ---------------------------------------------------------------------------

/** Telemetry transport, narrowed to what this module emits — the same injected
 *  seam as `SnapshotMetricSink`, so this file stays free of `ctx`/`env`/`Request`. */
export type RetentionMetricSink = {
  count(metric: string, value: number, tags: string[]): void;
  distribution(metric: string, value: number, tags: string[]): void;
};

export const RETENTION_RUN_METRIC = 'aeci.retention.prune';
export const RETENTION_ROWS_METRIC = 'aeci.retention.rows_deleted';
export const RETENTION_DURATION_METRIC = 'aeci.retention.prune.duration_ms';
export const RETENTION_TRUNCATED_METRIC = 'aeci.retention.prune.truncated';

/**
 * Emit the metrics for one completed run.
 *
 * `aeci.retention.rows_deleted` is emitted for EVERY table on EVERY run,
 * including zeros: §7.4 asks for a runaway prune to be visible in Datadog before
 * it is visible as missing data, and a series that only appears when something
 * was deleted cannot be alerted on with a threshold. The always-emitted
 * `aeci.retention.prune` count doubles as the cron-liveness heartbeat.
 */
export function emitRetentionPruneMetrics(
  sink: RetentionMetricSink,
  result: RetentionPruneResult,
  durationMs: number,
): void {
  const base = ['trigger:cron'];
  for (const t of result.tables) {
    sink.count(RETENTION_ROWS_METRIC, t.rowsDeleted, [...base, `table:${t.table}`]);
    if (t.truncated) sink.count(RETENTION_TRUNCATED_METRIC, 1, [...base, `table:${t.table}`]);
  }
  sink.count(
    RETENTION_RUN_METRIC,
    1,
    result.status === 'skipped'
      ? [...base, 'outcome:skipped', `reason:${result.reason}`]
      : [...base, 'outcome:ok', ...(result.replanned ? ['replanned:true'] : [])],
  );
  sink.distribution(RETENTION_DURATION_METRIC, durationMs, base);
}
