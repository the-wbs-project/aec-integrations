/**
 * The Google re-crawl worklist as admin MCP tools (AECI-2585, ADR 0064).
 *
 * An agent works the queue in a loop: `reindex_status`, then `reindex_next`, then
 * Request Indexing in Search Console (a browser step, because Google has no API for
 * our page types), then `reindex_mark_done`, which hands back the next row. When
 * Search Console answers "Quota exceeded", `reindex_record_quota_stop` records it.
 *
 * Every tool calls the function `/admin/reindex` calls (`lib/reindex-worklist.ts`),
 * never the route over HTTP. The caller is the admin who approved the grant, checked
 * on every call by `server.ts`. The two writes spend the admin's `write` rate-limit
 * budget, as the Done route does. The three reads spend nothing.
 */

import {
  ListReindexSubmissionsQuerySchema,
  RecrawlSubmissionChannelSchema,
  RecrawlSubmissionOutcomeSchema,
  REINDEX_CLEAR_OUTCOMES,
  REINDEX_QUEUE_MAX_PRIORITY,
} from '@aeci/shared';
import { z } from 'zod';

import type { Db } from '../../db/client';
import type { Env } from '../../env';
import { enforceRateLimit } from '../../rate-limit-middleware';
import type { ForwardContext } from '../moderation-forward';
import {
  clearReindexRow,
  forwardReindexAudit,
  readReindexNext,
  readReindexStatus,
  readReindexSubmissions,
  recordReindexQuotaStop,
  REINDEX_NOTE_MAX,
  type ReindexActor,
  type ReindexNextRow,
  type ReindexStatus,
} from '../reindex-worklist';

/** `metadata.source` on an audit row an MCP tool writes. Same value as the claim offer tool's. */
export const REINDEX_MCP_SOURCE = 'admin-mcp';

/** The most rows `reindex_next` returns in one call. */
export const REINDEX_NEXT_MAX = 20;

export const REINDEX_STATUS_TOOL = 'reindex_status';
export const REINDEX_NEXT_TOOL = 'reindex_next';
export const REINDEX_MARK_DONE_TOOL = 'reindex_mark_done';
export const REINDEX_RECORD_QUOTA_STOP_TOOL = 'reindex_record_quota_stop';
export const REINDEX_SUBMISSIONS_TOOL = 'reindex_submissions';

const NO_API =
  'Google has no API that requests indexing for these pages. Request Indexing is done by hand in Search Console (URL Inspection), and no tool here does it.';

export const REINDEX_STATUS_DESCRIPTION = [
  'Check the Google re-crawl worklist before a run.',
  'Returns the queue size in total and per priority tier; the last daily gsc-inspect run (when, how long, how many rows it cleared); the manual Search Console requests recorded in the last 24 hours and the time of the oldest; and the last recorded quota stop.',
  "Search Console's quota behaves like a rolling 24-hour window, so many requests in the last 24 hours means the next ones may be refused.",
  'Read only.',
].join(' ');

export const REINDEX_NEXT_DESCRIPTION = [
  'Give the next page(s) to request in Google Search Console, most important first, in the same order as /admin/reindex.',
  'Each row has an id (pass it to reindex_mark_done) and an absolute url to paste into URL Inspection.',
  NO_API,
  'Read only. No locking: a single operator works the queue.',
].join(' ');

export const REINDEX_MARK_DONE_DESCRIPTION = [
  'Mark one worklist row done and remove it, after the Search Console step.',
  'outcome "requested": you clicked Request Indexing and Search Console accepted it. This records a manual request, not that Google indexed the page.',
  'outcome "not_requested": you are clearing it without a request, for example the page is gone or noindex. Do not use it for a quota stop: leave the row queued and call reindex_record_quota_stop.',
  'note is a short reason kept on the audit record, e.g. "404 noindex".',
  'Returns status "cleared", or "already_cleared" when the row was gone (the daily check can remove a row mid-run), and the next row to work, or null when the queue is empty.',
].join(' ');

export const REINDEX_RECORD_QUOTA_STOP_DESCRIPTION = [
  'Record that Search Console answered "Quota exceeded", and stop the run.',
  'url is the page that was refused. It stays in the queue: do not mark it done.',
  'accepted_this_run is how many requests Search Console accepted in this run before the stop.',
  'reindex_status reads the last stop back.',
].join(' ');

export const REINDEX_SUBMISSIONS_DESCRIPTION = [
  'The history of what was sent to search engines: IndexNow submissions (Bing, Yandex) and manual Search Console requests, newest first, with the edits that caused each.',
  'Same filters as /admin/reindex: channel ("indexnow" or "gsc_manual"), outcome, vendorId, from and to (inclusive UTC days, YYYY-MM-DD), page, perPage (max 100).',
  'A "requested" row records that someone asked Google. It is not proof Google indexed the page.',
  'Read only.',
].join(' ');

export const reindexNextInputShape = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(REINDEX_NEXT_MAX)
    .optional()
    .describe(`How many rows, 1 to ${REINDEX_NEXT_MAX}. Default 1.`),
  priority: z
    .number()
    .int()
    .min(1)
    .max(REINDEX_QUEUE_MAX_PRIORITY)
    .optional()
    .describe('Only this tier. 1 is the most important.'),
};

const noteShape = z
  .string()
  .trim()
  .max(REINDEX_NOTE_MAX)
  .optional()
  .describe('A short note for the audit record.');

export const reindexMarkDoneInputShape = {
  id: z.number().int().positive().describe('The row id from reindex_next.'),
  outcome: z
    .enum(REINDEX_CLEAR_OUTCOMES)
    .describe('"requested" after Request Indexing was accepted, else "not_requested".'),
  note: noteShape,
};

export const reindexQuotaStopInputShape = {
  url: z.string().trim().url().max(2000).describe('The URL Search Console refused.'),
  at: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe('When it happened, ISO 8601. Defaults to now.'),
  accepted_this_run: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .describe('How many requests Search Console accepted in this run before the stop.'),
  note: noteShape,
};

export const reindexSubmissionsInputShape = {
  channel: RecrawlSubmissionChannelSchema.optional().describe('"indexnow" or "gsc_manual".'),
  outcome: RecrawlSubmissionOutcomeSchema.optional().describe('The submission outcome.'),
  vendorId: z.string().min(1).max(64).optional().describe('Only submissions this vendor caused.'),
  from: z.string().optional().describe('First UTC day, YYYY-MM-DD, inclusive.'),
  to: z.string().optional().describe('Last UTC day, YYYY-MM-DD, inclusive.'),
  page: z.number().int().min(1).optional(),
  perPage: z.number().int().min(1).max(100).optional(),
};

export type ReindexNextInput = z.infer<z.ZodObject<typeof reindexNextInputShape>>;
export type ReindexMarkDoneInput = z.infer<z.ZodObject<typeof reindexMarkDoneInputShape>>;
export type ReindexQuotaStopInput = z.infer<z.ZodObject<typeof reindexQuotaStopInputShape>>;
export type ReindexSubmissionsInput = z.infer<z.ZodObject<typeof reindexSubmissionsInputShape>>;

/** The caller, as `server.ts` verified it. */
export interface ReindexToolCaller {
  userId: string;
  forward: ForwardContext;
  path: string;
}

function actorOf(caller: ReindexToolCaller): ReindexActor {
  // `server.ts` refuses anyone who is not an active admin before a tool runs.
  return { userId: caller.userId, actorType: 'admin', source: REINDEX_MCP_SOURCE };
}

/** A write spends the admin's `write` budget first. A refusal past the limit writes nothing. */
async function spendWriteBudget(env: Env, caller: ReindexToolCaller): Promise<void> {
  await enforceRateLimit(
    'write',
    {},
    {
      env,
      executionCtx: caller.forward.executionCtx,
      request: caller.forward.req.raw,
      path: caller.path,
      userId: caller.userId,
      vendorId: null,
    },
  );
}

export async function runReindexStatus(db: Db): Promise<ReindexStatus> {
  return readReindexStatus(db);
}

export async function runReindexNext(
  db: Db,
  input: ReindexNextInput,
): Promise<{ rows: ReindexNextRow[] }> {
  return { rows: await readReindexNext(db, { limit: input.limit ?? 1, priority: input.priority }) };
}

export interface ReindexMarkDoneResult {
  status: 'cleared' | 'already_cleared';
  id: number;
  outcome: ReindexMarkDoneInput['outcome'];
  /** The cleared row's URL. Null when it was already gone. */
  url: string | null;
  /** The next row to work, or null when the queue is empty. */
  next: ReindexNextRow | null;
}

export async function runReindexMarkDone(
  db: Db,
  env: Env,
  input: ReindexMarkDoneInput,
  caller: ReindexToolCaller,
): Promise<ReindexMarkDoneResult> {
  await spendWriteBudget(env, caller);
  const result = await clearReindexRow(
    db,
    input.id,
    { outcome: input.outcome, note: input.note },
    actorOf(caller),
  );
  if (result.status === 'cleared') forwardReindexAudit(caller.forward, result.auditEntry);
  const [next] = await readReindexNext(db, { limit: 1 });
  return {
    status: result.status,
    id: input.id,
    outcome: input.outcome,
    url: result.status === 'cleared' ? result.row.url : null,
    next: next ?? null,
  };
}

export async function runReindexRecordQuotaStop(
  db: Db,
  env: Env,
  input: ReindexQuotaStopInput,
  caller: ReindexToolCaller,
): Promise<{ recorded: true; audit_log_id: string; at: string }> {
  await spendWriteBudget(env, caller);
  const at = input.at ? new Date(input.at).toISOString() : new Date().toISOString();
  const entry = await recordReindexQuotaStop(
    db,
    { url: input.url, at, acceptedThisRun: input.accepted_this_run, note: input.note },
    actorOf(caller),
  );
  forwardReindexAudit(caller.forward, entry);
  return { recorded: true, audit_log_id: entry.id!, at };
}

export async function runReindexSubmissions(db: Db, input: ReindexSubmissionsInput) {
  // The route's own schema: the same defaults, day checks and from-after-to refusal.
  const query = ListReindexSubmissionsQuerySchema.parse(
    Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
  );
  return readReindexSubmissions(db, query);
}
