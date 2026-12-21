/**
 * The Google re-crawl worklist's shared reads and its one write (AECI-2585).
 *
 * `routes/admin-reindex.ts` (the `/admin/reindex` screen) and the admin MCP server's
 * reindex tools (`lib/admin-mcp/reindex-tools.ts`) both call these functions. Neither
 * calls the other over HTTP (ADR 0064). One ordering, one clear batch, one
 * submission-history read: a second copy of any of them is a second thing to keep in
 * step, and the clear's statement order is load-bearing.
 *
 * Source of truth: `docs/ADMIN_PANEL_SPEC.md` §5.11, `docs/API_CONTRACTS.md` §6.10 and
 * §6.16a.
 */

import type {
  ListReindexSubmissionsQuery,
  ListReindexSubmissionsResponse,
  ReindexClearOutcome,
  ReindexSubmissionCause,
  ReindexSubmissionRow,
} from '@aeci/shared';
import {
  forwardAuditLog,
  type AuditLogActorType,
  type AuditLogEntry,
  type AuditLogForwarder,
} from '@aeci/shared/audit-log';
import { and, asc, count, desc, eq, exists, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  auditLog,
  gscRecrawlQueue,
  jobRuns,
  products,
  recrawlSubmissionCauses,
  recrawlSubmissions,
  vendors,
} from '../db/schema';
import { logToPosthog } from '../posthog';
import { auditInsert, type BatchStmt, type BatchTuple } from './audit';
import {
  deleteGscRecrawlRow,
  insertGscManualSubmission,
  readGscRecrawlRow,
  type PendingGscRecrawl,
} from './gsc-recrawl-queue';
import type { ForwardContext } from './moderation-forward';
import { copyCausesToSubmissions, sweepOrphanCauses } from './recrawl-causes';
import { runBatch } from '../db/batch';

/** `audit_log.action` for a cleared row. Dot-separated `entity.action` per the §26.1
 *  convention. Labelled in `apps/web/src/app/admin/audit/audit-action-labels.ts`. */
export const REINDEX_CLEARED_ACTION = 'reindex.cleared';

/**
 * `audit_log.action` for a "Quota exceeded" stop in Search Console (AECI-2585). It
 * replaces the hand-written "Quota log" lines the runbook used to keep. An audit row,
 * not a log-class table: Chris ruled on 2026-12-19 that it needs no migration and no
 * ADR 0022 amendment. It records an operator's act, so it names the operator.
 */
export const REINDEX_QUOTA_STOPPED_ACTION = 'reindex.quota_stopped';

/** `audit_log.entity_type` for both actions above. */
export const REINDEX_ENTITY_TYPE = 'gsc_recrawl_queue';

/** `metadata.source` on an audit row written from the `/admin/reindex` screen. */
export const REINDEX_PANEL_SOURCE = 'admin-panel';

/** The longest operator note a clear or a quota stop keeps in its audit metadata. */
export const REINDEX_NOTE_MAX = 500;

// ─── The worklist order ───────────────────────────────────────────────────────

/**
 * Inside a tier, rows Google says need a request come first, then rows not
 * inspected yet, then rows whose page Google could not fetch (AECI-1236). A
 * fetch failure goes last because a request cannot fix it; it needs someone to
 * look at the page.
 */
const INSPECTION_BUCKET = sql`case
  when ${gscRecrawlQueue.inspectReason} is null then 1
  when ${gscRecrawlQueue.inspectReason} = 'page_fetch_failed' then 2
  else 0 end`;

/**
 * Inside a bucket, inspected pages Google has never crawled come first. A request
 * gains the most there: the page is missing from Google entirely, while an indexed
 * page with a stale crawl is already in results. The term needs `inspect_reason`,
 * not just a null crawl: a re-enqueue clears `inspect_reason` but keeps
 * `last_crawl_at`, so the not-yet-inspected bucket holds both new rows and pages
 * Google already crawled. That bucket stays in plain `queued_at` order.
 */
const NEVER_CRAWLED_FIRST = sql`case
  when ${gscRecrawlQueue.inspectReason} is not null and ${gscRecrawlQueue.lastCrawlAt} is null then 0
  else 1 end`;

/**
 * The worklist order: `priority ASC, inspection bucket ASC, never crawled first,
 * queued_at ASC, id ASC`. It is **not** caller-selectable. A worklist whose order can
 * change is a worklist whose top row is no longer reliably the right next action.
 *
 * The trailing `id ASC` is the AECI-825 rule: two rows from one promote share a
 * `queued_at` to the millisecond, and a page without a unique trailing term can drop or
 * duplicate a row across page boundaries. All terms are integer, timestamp or enum
 * orderings, so they stay BINARY (`API_CONTRACTS.md` §3.2).
 */
export function reindexQueueOrder(): SQL[] {
  return [
    asc(gscRecrawlQueue.priority),
    asc(INSPECTION_BUCKET),
    asc(NEVER_CRAWLED_FIRST),
    asc(gscRecrawlQueue.queuedAt),
    asc(gscRecrawlQueue.id),
  ];
}

/** The `?priority=` filter, or no filter. */
export function reindexQueueWhere(priority: number | undefined): SQL | undefined {
  return priority ? eq(gscRecrawlQueue.priority, priority) : undefined;
}

/** The columns one worklist row carries, snake-cased as the API returns them. */
export const REINDEX_QUEUE_COLUMNS = {
  id: gscRecrawlQueue.id,
  url: gscRecrawlQueue.url,
  priority: gscRecrawlQueue.priority,
  reason: gscRecrawlQueue.reason,
  source: gscRecrawlQueue.source,
  queued_at: gscRecrawlQueue.queuedAt,
  last_changed_at: gscRecrawlQueue.lastChangedAt,
  inspected_at: gscRecrawlQueue.inspectedAt,
  last_crawl_at: gscRecrawlQueue.lastCrawlAt,
  inspect_reason: gscRecrawlQueue.inspectReason,
};

/** One worklist row as the MCP tools return it: the API row plus Google's coverage text. */
export interface ReindexNextRow {
  id: number;
  url: string;
  priority: number;
  reason: string;
  source: string;
  queued_at: string;
  last_changed_at: string | null;
  inspected_at: string | null;
  last_crawl_at: string | null;
  inspect_reason: string | null;
  /** Google's `coverageState` at the last inspection, verbatim. Null when not inspected. */
  coverage_state: string | null;
}

/**
 * The top `limit` rows in worklist order, optionally one tier only. The screen's list
 * uses the same order and filter, with its own page and count in one batch.
 */
export async function readReindexNext(
  db: Db,
  opts: { limit: number; priority?: number },
): Promise<ReindexNextRow[]> {
  return db
    .select({ ...REINDEX_QUEUE_COLUMNS, coverage_state: gscRecrawlQueue.coverageState })
    .from(gscRecrawlQueue)
    .where(reindexQueueWhere(opts.priority))
    .orderBy(...reindexQueueOrder())
    .limit(opts.limit);
}

// ─── The clear ────────────────────────────────────────────────────────────────

/** Who cleared the row, and from where. `source` lands in `metadata.source`. */
export interface ReindexActor {
  userId: string;
  actorType: AuditLogActorType;
  source: string;
}

export interface ClearReindexInput {
  outcome: ReindexClearOutcome;
  /** A short operator note, e.g. "404 noindex". Kept in `metadata.note`. */
  note?: string;
}

/**
 * The statements one clear runs, and its audit entry, for a row already read.
 *
 * Order is load-bearing. The submission insert reads the queue row, so it runs before
 * the delete. The cause copy joins on the submission row, so it follows the insert.
 * The sweep runs after the delete so it sees the URL gone, and removes the transient
 * causes the copy just made permanent. The `audit_log` row rides the same batch
 * (§26.1). It audits per row, attributed to the admin: the scheduled-deletion summary
 * exception does not reach an operator's act.
 *
 * Exported so a spec can prove the screen and the MCP tool build the same batch.
 */
export function buildClearReindexBatch(
  db: Db,
  row: PendingGscRecrawl,
  input: ClearReindexInput,
  actor: ReindexActor,
  now: string = new Date().toISOString(),
): { stmts: BatchStmt[]; auditEntry: AuditLogEntry } {
  // One UUID per `requested` clear. It ties the submission row to this audit row
  // (`metadata.batchId`), the same join the IndexNow drain uses.
  const batchId = input.outcome === 'requested' ? crypto.randomUUID() : undefined;
  const note = input.note?.trim();

  const auditEntry: AuditLogEntry = {
    actorId: actor.userId,
    actorType: actor.actorType,
    action: REINDEX_CLEARED_ACTION,
    entityType: REINDEX_ENTITY_TYPE,
    entityId: String(row.id),
    beforeState: {
      url: row.url,
      priority: row.priority,
      reason: row.reason,
      source: row.source,
      queued_at: row.queuedAt,
    },
    metadata: {
      source: actor.source,
      outcome: input.outcome,
      ...(batchId ? { batchId } : {}),
      ...(note ? { note } : {}),
    },
  };

  const stmts: BatchStmt[] = [
    ...(batchId
      ? [
          insertGscManualSubmission(db, row.id, { batchId, submittedAt: now }),
          copyCausesToSubmissions(db, 'gsc', batchId),
        ]
      : []),
    deleteGscRecrawlRow(db, row.id),
    sweepOrphanCauses(db, 'gsc'),
    auditInsert(db, auditEntry),
  ];
  return { stmts, auditEntry };
}

export type ClearReindexResult =
  | { status: 'cleared'; row: PendingGscRecrawl; auditEntry: AuditLogEntry }
  | { status: 'already_cleared' };

/**
 * Mark one worklist row done and drop it, recording whether the operator asked Google.
 *
 * The pre-read is needed because the audit row records WHAT was cleared and D1 does not
 * return deleted rows. A row that is gone reports `already_cleared` and writes nothing:
 * the `gsc-inspect` cron can close a row mid-run, and ids are `AUTOINCREMENT`, so a gone
 * id never matches a re-queued row. The route turns that into a 404. The MCP tool
 * returns it as a status.
 *
 * The caller forwards `auditEntry` after commit with {@link forwardReindexAudit}.
 */
export async function clearReindexRow(
  db: Db,
  id: number,
  input: ClearReindexInput,
  actor: ReindexActor,
): Promise<ClearReindexResult> {
  const row = await readGscRecrawlRow(db, id);
  if (!row) return { status: 'already_cleared' };
  const { stmts, auditEntry } = buildClearReindexBatch(db, row, input, actor);
  await runBatch(db, stmts as BatchTuple);
  return { status: 'cleared', row, auditEntry };
}

/** Forward a reindex audit row to PostHog Logs after commit. A failure warns and swallows. */
export function forwardReindexAudit(c: ForwardContext, entry: AuditLogEntry): void {
  const forwarder: AuditLogForwarder | undefined = c.env.POSTHOG_PROJECT_KEY
    ? (e) => {
        logToPosthog(c.executionCtx, c.env, c.req.raw, {
          level: 'info',
          message: `audit ${e.action} ${e.entityId ?? ''}`.trim(),
          action: e.action,
          entity_type: e.entityType ?? undefined,
          entity_id: e.entityId ?? undefined,
          source: (e.metadata as { source?: string } | undefined)?.source,
        });
      }
    : undefined;
  c.executionCtx.waitUntil(forwardAuditLog(entry, forwarder));
}

// ─── The quota stop ───────────────────────────────────────────────────────────

export interface QuotaStopInput {
  /** The URL Search Console answered "Quota exceeded" for. */
  url: string;
  /** When it happened, ISO 8601. */
  at: string;
  /** How many requests Search Console accepted in this run before the stop. */
  acceptedThisRun: number;
  note?: string;
}

/**
 * Record a "Quota exceeded" stop as one `reindex.quota_stopped` audit row. The URL stays
 * queued: nothing was requested for it, so the next run starts there.
 */
export async function recordReindexQuotaStop(
  db: Db,
  input: QuotaStopInput,
  actor: ReindexActor,
): Promise<AuditLogEntry> {
  const note = input.note?.trim();
  const auditEntry: AuditLogEntry = {
    actorId: actor.userId,
    actorType: actor.actorType,
    action: REINDEX_QUOTA_STOPPED_ACTION,
    entityType: REINDEX_ENTITY_TYPE,
    entityId: null,
    metadata: {
      source: actor.source,
      url: input.url,
      at: input.at,
      accepted_this_run: input.acceptedThisRun,
      ...(note ? { note } : {}),
    },
  };
  await runBatch(db, [auditInsert(db, auditEntry)] as BatchTuple);
  return auditEntry;
}

// ─── Status ───────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;

export interface ReindexStatus {
  queue: { total: number; by_priority: { priority: number; count: number }[] };
  /** The newest `gsc-inspect` run, all its chunks together. Null when it never ran. */
  last_inspect_run: {
    run_id: string | null;
    started_at: string;
    /** Null while a chunk is still in flight, or was lost mid-run. */
    finished_at: string | null;
    duration_ms: number | null;
    outcome: string | null;
    chunks: number;
    inspected: number;
    /** Rows Google had already re-crawled, so the run removed them. */
    cleared: number;
    tagged: number;
    errors: number;
    halted: string | null;
  } | null;
  /** `gsc_manual` requests recorded in the 24 hours before `as_of`. */
  manual_requests_24h: { count: number; oldest_at: string | null };
  last_quota_stop: {
    recorded_at: string;
    url: string | null;
    at: string | null;
    accepted_this_run: number | null;
    note: string | null;
  } | null;
  as_of: string;
}

interface InspectDetail {
  runId?: string;
  inspected?: number;
  closed?: number;
  tagged?: number;
  errors?: number;
  halted?: string;
}

/** How many `gsc-inspect` rows to read back. A full run is 15 chunks (1,500 / 100). */
const INSPECT_ROWS_READ = 30;

/** The newest run, its chunks folded together. */
function foldInspectRun(
  rows: { startedAt: string; finishedAt: string | null; outcome: string | null; detail: unknown }[],
): ReindexStatus['last_inspect_run'] {
  const newest = rows[0];
  if (!newest) return null;
  const runId = (newest.detail as InspectDetail | null)?.runId ?? null;
  const chunks = runId
    ? rows.filter((r) => (r.detail as InspectDetail | null)?.runId === runId)
    : [newest];
  const started = chunks.reduce((m, r) => (r.startedAt < m ? r.startedAt : m), newest.startedAt);
  const allFinished = chunks.every((r) => r.finishedAt);
  const finished = allFinished
    ? chunks.reduce((m, r) => (r.finishedAt! > m ? r.finishedAt! : m), newest.finishedAt!)
    : null;
  const sum = (k: keyof InspectDetail) =>
    chunks.reduce((n, r) => n + (Number((r.detail as InspectDetail | null)?.[k]) || 0), 0);
  const failed = chunks.find((r) => r.outcome === 'failed');
  const halted = chunks
    .map((r) => (r.detail as InspectDetail | null)?.halted)
    .find((h): h is string => typeof h === 'string');
  return {
    run_id: runId,
    started_at: started,
    finished_at: finished,
    duration_ms: finished ? Date.parse(finished) - Date.parse(started) : null,
    outcome: failed ? 'failed' : newest.outcome,
    chunks: chunks.length,
    inspected: sum('inspected'),
    cleared: sum('closed'),
    tagged: sum('tagged'),
    errors: sum('errors'),
    halted: halted ?? null,
  };
}

/**
 * Everything an agent checks before a run: queue depth, the last `gsc-inspect` run, the
 * manual requests inside Google's rolling 24 hours, and the last quota stop. Reads only.
 */
export async function readReindexStatus(db: Db, now: Date = new Date()): Promise<ReindexStatus> {
  const since = new Date(now.getTime() - DAY_MS).toISOString();

  const [tiers, inspectRows, manual, quota] = await Promise.all([
    db
      .select({ priority: gscRecrawlQueue.priority, count: count() })
      .from(gscRecrawlQueue)
      .groupBy(gscRecrawlQueue.priority)
      .orderBy(asc(gscRecrawlQueue.priority)),
    db
      .select({
        startedAt: jobRuns.startedAt,
        finishedAt: jobRuns.finishedAt,
        outcome: jobRuns.outcome,
        detail: jobRuns.detail,
      })
      .from(jobRuns)
      .where(eq(jobRuns.job, 'gsc-inspect'))
      .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
      .limit(INSPECT_ROWS_READ),
    db
      .select({
        count: count(),
        oldest: sql<string | null>`min(${recrawlSubmissions.submittedAt})`,
      })
      .from(recrawlSubmissions)
      .where(
        and(
          eq(recrawlSubmissions.channel, 'gsc_manual'),
          eq(recrawlSubmissions.outcome, 'requested'),
          gte(recrawlSubmissions.submittedAt, since),
        ),
      ),
    db
      .select({ createdAt: auditLog.createdAt, metadata: auditLog.metadata })
      .from(auditLog)
      .where(eq(auditLog.action, REINDEX_QUOTA_STOPPED_ACTION))
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(1),
  ]);

  const byPriority = tiers.map((r) => ({ priority: r.priority, count: r.count }));
  const q = quota[0];
  const meta = (q?.metadata ?? {}) as {
    url?: unknown;
    at?: unknown;
    accepted_this_run?: unknown;
    note?: unknown;
  };
  return {
    queue: { total: byPriority.reduce((n, r) => n + r.count, 0), by_priority: byPriority },
    last_inspect_run: foldInspectRun(inspectRows),
    manual_requests_24h: { count: manual[0]?.count ?? 0, oldest_at: manual[0]?.oldest ?? null },
    last_quota_stop: q
      ? {
          recorded_at: q.createdAt,
          url: typeof meta.url === 'string' ? meta.url : null,
          at: typeof meta.at === 'string' ? meta.at : null,
          accepted_this_run:
            typeof meta.accepted_this_run === 'number' ? meta.accepted_this_run : null,
          note: typeof meta.note === 'string' ? meta.note : null,
        }
      : null,
    as_of: now.toISOString(),
  };
}

// ─── Submission history (AECI-1188) ───────────────────────────────────────────

/** The first instant of a UTC day, as `submitted_at` stores it. */
function dayStart(day: string): string {
  return `${day}T00:00:00.000Z`;
}

/** The first instant of the next UTC day, so `to` is inclusive. */
function dayAfter(day: string): string {
  return new Date(Date.parse(dayStart(day)) + DAY_MS).toISOString();
}

/**
 * The page predicate, on `recrawl_submissions`. Exported so the spec can pin its
 * shape and its bound parameters.
 *
 * The vendor filter is an `EXISTS` over the cause rows, not a join: a submission
 * with two causes from the same vendor must still be ONE row, and the count must
 * count submissions. The `(vendor_id, submission_id)` index serves it.
 */
export function adminReindexSubmissionsWhere(
  query: Omit<ListReindexSubmissionsQuery, 'page' | 'perPage'>,
  db: Pick<Db, 'select'>,
): SQL | undefined {
  const parts: SQL[] = [];
  if (query.channel) parts.push(eq(recrawlSubmissions.channel, query.channel));
  if (query.outcome) parts.push(eq(recrawlSubmissions.outcome, query.outcome));
  if (query.from) parts.push(gte(recrawlSubmissions.submittedAt, dayStart(query.from)));
  if (query.to) parts.push(lt(recrawlSubmissions.submittedAt, dayAfter(query.to)));
  if (query.vendorId) {
    parts.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(recrawlSubmissionCauses)
          .where(
            and(
              eq(recrawlSubmissionCauses.submissionId, recrawlSubmissions.id),
              eq(recrawlSubmissionCauses.vendorId, query.vendorId),
            ),
          ),
      ),
    );
  }
  return parts.length ? and(...parts) : undefined;
}

/**
 * The submission history: one row per submission, newest first, each with ALL
 * its causes.
 *
 * Two reads. The page of submissions and its total run in one `db.batch`. The
 * causes then load in a second query bounded by that page's submission ids, so
 * a page of N rows binds at most N parameters (`perPage` caps at 100, under
 * D1's bound-parameter limit). A cause query is skipped on an empty page.
 *
 * `audit_log`, `vendors` and `products` are LEFT joins: a promote cause has no
 * audit id and no vendor, and a vendor or product may have been deleted since.
 * The cause keeps its ids either way, so the row still renders.
 *
 * Order is `submitted_at DESC, id DESC`. One drain run shares one
 * `submitted_at`, so the id term keeps page boundaries stable. Causes come back
 * in `queued_at ASC, id ASC` order. All are timestamp or integer orderings, so
 * they stay BINARY (`API_CONTRACTS.md` §3.2).
 */
export async function readReindexSubmissions(
  db: Db,
  query: ListReindexSubmissionsQuery,
): Promise<ListReindexSubmissionsResponse> {
  const where = adminReindexSubmissionsWhere(query, db);

  const [rows, totals] = await runBatch(db, [
    db
      .select({
        id: recrawlSubmissions.id,
        url: recrawlSubmissions.url,
        channel: recrawlSubmissions.channel,
        outcome: recrawlSubmissions.outcome,
        httpStatus: recrawlSubmissions.httpStatus,
        priority: recrawlSubmissions.priority,
        submittedAt: recrawlSubmissions.submittedAt,
      })
      .from(recrawlSubmissions)
      .where(where)
      .orderBy(desc(recrawlSubmissions.submittedAt), desc(recrawlSubmissions.id))
      .limit(query.perPage)
      .offset((query.page - 1) * query.perPage),
    db.select({ value: count() }).from(recrawlSubmissions).where(where),
  ]);

  const causesBySubmission = new Map<number, ReindexSubmissionCause[]>();
  if (rows.length > 0) {
    const causeRows = await db
      .select({
        submissionId: recrawlSubmissionCauses.submissionId,
        source: recrawlSubmissionCauses.source,
        auditLogId: recrawlSubmissionCauses.auditLogId,
        action: auditLog.action,
        vendorId: recrawlSubmissionCauses.vendorId,
        vendorSlug: vendors.slug,
        vendorName: vendors.companyName,
        productId: recrawlSubmissionCauses.productId,
        productSlug: products.slug,
        productName: products.name,
        promoteJobId: recrawlSubmissionCauses.promoteJobId,
        queuedAt: recrawlSubmissionCauses.queuedAt,
      })
      .from(recrawlSubmissionCauses)
      .leftJoin(auditLog, eq(auditLog.id, recrawlSubmissionCauses.auditLogId))
      .leftJoin(vendors, eq(vendors.id, recrawlSubmissionCauses.vendorId))
      .leftJoin(products, eq(products.id, recrawlSubmissionCauses.productId))
      .where(
        inArray(
          recrawlSubmissionCauses.submissionId,
          rows.map((r) => r.id),
        ),
      )
      .orderBy(asc(recrawlSubmissionCauses.queuedAt), asc(recrawlSubmissionCauses.id));

    for (const r of causeRows) {
      const list = causesBySubmission.get(r.submissionId) ?? [];
      list.push({
        source: r.source,
        audit_log_id: r.auditLogId,
        action: r.action,
        vendor: r.vendorId ? { id: r.vendorId, slug: r.vendorSlug, name: r.vendorName } : null,
        product: r.productId ? { id: r.productId, slug: r.productSlug, name: r.productName } : null,
        promote_job_id: r.promoteJobId,
        queued_at: r.queuedAt,
      });
      causesBySubmission.set(r.submissionId, list);
    }
  }

  return {
    data: rows.map(
      (r): ReindexSubmissionRow => ({
        id: r.id,
        url: r.url,
        channel: r.channel as ReindexSubmissionRow['channel'],
        outcome: r.outcome as ReindexSubmissionRow['outcome'],
        http_status: r.httpStatus,
        priority: r.priority,
        submitted_at: r.submittedAt,
        causes: causesBySubmission.get(r.id) ?? [],
      }),
    ),
    page: query.page,
    perPage: query.perPage,
    total: totals[0]?.value ?? 0,
  };
}
