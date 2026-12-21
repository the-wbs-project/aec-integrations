/**
 * `GET /api/admin/reindex` + `DELETE /api/admin/reindex/:id` (AECI-946 / §20.2) —
 * the Google re-crawl worklist and its Done button. Plus
 * `GET /api/admin/reindex/submissions` (AECI-1188), the read-only history of
 * what we sent to search engines and why. Source of truth:
 * `docs/ADMIN_PANEL_SPEC.md` §5.11/§6, `docs/API_CONTRACTS.md` §6.10.
 *
 * ─── Why a hand-worked queue exists at all ────────────────────────────────────
 *
 * Bing and Yandex are fed automatically: the promote and vendor writes buffer
 * URLs into `indexnow_queue` and a daily cron (00:05 UTC, AECI-1136) submits
 * them in one request, highest tier first.
 * Google cannot be fed that way. Its Indexing API accepts `JobPosting` and
 * `BroadcastEvent` only, which is why AECI-747 deleted the ping we used to make,
 * and nothing has replaced it because nothing can. Search Console → URL
 * Inspection → Request Indexing is a browser action against an unpublished daily
 * quota.
 *
 * So the automation stops at *knowing what needs doing*. `gsc_recrawl_queue`
 * holds that list, this endpoint serves it in the order the quota should be
 * spent, and the operator does the last step by hand.
 *
 * ─── The Done write is rate-limited ───────────────────────────────────────────
 *
 * Since AECI-1950 the DELETE carries `rateLimit('write')` after `requireAdmin()`,
 * like every other admin write (`docs/waf-rate-limits.md` §6.2). The bucket is 30
 * per 60 s per admin, well above one operator clearing rows.
 *
 * ─── Shared with the admin MCP server (AECI-2585) ─────────────────────────────
 *
 * The order, the clear batch and the history read live in `lib/reindex-worklist.ts`.
 * The admin MCP server's reindex tools call the same functions, so the screen and
 * the agent cannot drift apart.
 */

import {
  ClearReindexRowQuerySchema,
  ListReindexQueueQuerySchema,
  ListReindexQueueResponseSchema,
  ListReindexSubmissionsQuerySchema,
  ListReindexSubmissionsResponseSchema,
  type ListReindexQueueResponse,
  type ReindexQueueRow,
} from '@aeci/shared';
import { count } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import { gscRecrawlQueue } from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json, noContent } from '../http';
import { auditActorType, type AuthzVariables } from '../lib/authz';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import {
  clearReindexRow,
  forwardReindexAudit,
  readReindexSubmissions,
  REINDEX_PANEL_SOURCE,
  REINDEX_QUEUE_COLUMNS,
  reindexQueueOrder,
  reindexQueueWhere,
} from '../lib/reindex-worklist';
import { runBatch } from '../db/batch';

export { adminReindexSubmissionsWhere, REINDEX_CLEARED_ACTION } from '../lib/reindex-worklist';

type AdminContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

/**
 * The worklist, most important first, in the order `reindexQueueOrder()` fixes
 * (`lib/reindex-worklist.ts`). Ordering is **not** client-selectable. The page and its
 * count run in one `db.batch`.
 */
export function createAdminReindexListHandler(
  dbFor: DbFactory = getDb,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const query = ListReindexQueueQuerySchema.parse(
      Object.fromEntries(new URL(c.req.url).searchParams),
    );
    const { db } = dbFor(c.env);

    const where = reindexQueueWhere(query.priority);

    const [rows, totals] = await runBatch(db, [
      db
        .select(REINDEX_QUEUE_COLUMNS)
        .from(gscRecrawlQueue)
        .where(where)
        .orderBy(...reindexQueueOrder())
        .limit(query.perPage)
        .offset((query.page - 1) * query.perPage),
      db.select({ value: count() }).from(gscRecrawlQueue).where(where),
    ]);

    const body: ListReindexQueueResponse = {
      data: rows as ReindexQueueRow[],
      page: query.page,
      perPage: query.perPage,
      total: totals[0]?.value ?? 0,
    };

    validateResponseInDev(c.env, () => {
      ListReindexQueueResponseSchema.parse(body);
    });

    return json(body);
  };
}

/**
 * Mark one URL done and drop it, recording whether the operator asked Google.
 *
 * **`?outcome=` is required (AECI-1185).** `requested` means the operator ran
 * Request Indexing in Search Console. The batch then also writes one
 * `gsc_manual` row to `recrawl_submissions` and copies the row's causes onto
 * it. `not_requested` means they cleared it without asking, and no submission
 * row is written. Either way it is a record of what the operator did, never of
 * what Google did: nothing here says the page was indexed.
 *
 * **Done deletes rather than flagging**, and that is the design rather than a
 * shortcut. Deleting makes an empty list mean exactly one thing. Nothing is
 * lost: a later edit to the same page inserts a fresh row.
 *
 * **No concurrency guard, deliberately.** A row someone else already cleared is
 * gone and its `AUTOINCREMENT` id is never reused, so a stale click 404s rather
 * than hitting a re-queued row.
 *
 * The batch itself, and why its order is load-bearing, is `buildClearReindexBatch`
 * in `lib/reindex-worklist.ts`. The admin MCP tool `reindex_mark_done` runs the same
 * function (AECI-2585).
 */
export function createClearReindexRowHandler(
  dbFor: DbFactory = getDb,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const raw = c.req.param('id');
    const id = Number(raw);
    if (!raw || !Number.isInteger(id) || id <= 0) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Invalid worklist row id', { field: 'id' });
    }

    // Validate before the pre-read, so a bad call touches nothing.
    const { outcome } = ClearReindexRowQuerySchema.parse(
      Object.fromEntries(new URL(c.req.url).searchParams),
    );

    const { db } = writeDb(c, dbFor);
    const result = await clearReindexRow(
      db,
      id,
      { outcome },
      { userId: session.userId, actorType: auditActorType(session), source: REINDEX_PANEL_SOURCE },
    );
    if (result.status === 'already_cleared') {
      throw notFoundError('reindex_queue_row', { id: raw });
    }

    forwardReindexAudit(c, result.auditEntry);
    return noContent();
  };
}

// ─── Submission history (AECI-1188) ───────────────────────────────────────────

/**
 * The submission history, newest first, each with all its causes. The read is
 * `readReindexSubmissions` in `lib/reindex-worklist.ts`, shared with the admin MCP
 * tool `reindex_submissions`.
 *
 * A read: no `audit_log` row, no `rateLimit()` (ADR 0026, reads are never
 * limited).
 */
export function createAdminReindexSubmissionsHandler(
  dbFor: DbFactory = getDb,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const query = ListReindexSubmissionsQuerySchema.parse(
      Object.fromEntries(new URL(c.req.url).searchParams),
    );
    const { db } = dbFor(c.env);
    const body = await readReindexSubmissions(db, query);
    validateResponseInDev(c.env, () => ListReindexSubmissionsResponseSchema.parse(body));
    return json(body);
  };
}
