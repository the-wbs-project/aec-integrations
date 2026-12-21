/**
 * Linear issue creation for vendor requests (AECI-211 / Phase 6.4).
 *
 * The form→Linear bridge: after a claim/correction commits, this runs in the
 * request handler's `ctx.waitUntil()` (so it never blocks the `201`) and creates
 * a Linear issue in the **"Vendor Requests" project** — kind label, body from the
 * form fields, the `Source URL` as a clickable attachment, a round-robin assignee
 * — then stores the returned issue id back on `vendor_requests.linear_issue_id`
 * AND the request's `workflow_instance.linear_issue_id`. Linear's own email
 * notifications then alert the assignee (`STAGE_1_PHASE_6_SPEC.md` §6.1, §10).
 *
 * The contract `createLinearIssueForRequest()` upholds (mirrors `lib/toxicity.ts`):
 *
 *   - **Never throws.** Every failure mode (absent key, timeout, non-2xx, a
 *     200-with-`errors[]` body, `success:false`, a DB write error) is caught,
 *     logged (PostHog beside Datadog for the AECI-639 dual-run), and
 *     metered — the row simply stays `open` with
 *     `linear_issue_id=null` for the §6.7 reconciliation sweep to retry (§6.2).
 *   - **Absent key → silent no-op, no metric.** No `LINEAR_API_KEY` is the
 *     expected state in local `dev:bound` (staging/prod only), so it
 *     must not pollute the `aeci.linear.issue` error-rate denominator. Since
 *     AECI-854 it is metric-silent but no longer *caller*-silent: the function
 *     returns `{ status:'failed', reason:'no_api_key' }` so the §6.7 sweep can name
 *     the cause in its operator email. Production ran two months with no key and
 *     nothing anywhere said so (AECI-851); the two channels are separate on purpose.
 *   - **Idempotent.** A read-guard skips creation once `linear_issue_id` is set, so
 *     a stray re-fire (or the §6.7 retrier running this same function) never
 *     double-creates. The persist is a compare-and-set by primary key. Full
 *     concurrent mutual-exclusion (a lease / search-before-create on the embedded
 *     `Request: <id>` marker) is the §6.7 retrier's job — single-fire here has one
 *     writer, so the read-guard suffices.
 *
 * Linear returns **HTTP 200 with `{ errors:[...] }`** (or `success:false`) on
 * logical failures — bad label/assignee id, auth scope — so a `res.ok` check alone
 * is not enough; `linearGraphql()` surfaces both as failures.
 *
 * The id constants + `linearGraphql()` transport are exported for the §6.5 webhook
 * and §6.7 reconciliation sweep to reuse without re-deriving the board structure.
 */

import type { RequestKind, RequestTargetType } from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import {
  forwardWorkflowTransition,
  type WorkflowTransitionEntry,
  type WorkflowTransitionForwarder,
} from '@aeci/shared/workflow-transition';
import { and, eq, isNull } from 'drizzle-orm';

import type { Db } from '../db/client';
import { integrationFieldChallenges, vendorRequests, workflowInstances } from '../db/schema';
import { logToPosthog, submitCount, submitDistribution } from '../posthog';
import type { Env } from '../env';
import { auditInsertWhere, workflowTransitionInsert, type BatchTuple } from './audit';
import { CONTEST_ENTITY_TYPE } from './integration-contests';
import { forwardAuditBatch } from './moderation-forward';
import type { LinearNotificationId } from './notifications/registry';
import { adminContestUrl, adminRequestUrl, environmentHost, publicPairUrl } from './request-links';
import { runBatch } from '../db/batch';

// ─── Verified Linear board constants ─────────────────────────────────────────
// Queried live (2026-06-13). Hardcoded rather than env-configured because they
// mirror the fixed Linear board structure (Phase 6 spec §6.1) and are not secret.

export const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';

/** "Vendor Requests" project in the AECi team — each request becomes an issue. */
export const VENDOR_REQUESTS_PROJECT_ID = '9f67f235-8610-4eb5-b58d-35d4ae0f2596';
export const AECI_TEAM_ID = 'd7706bcb-c776-4064-b4da-0c350dfb8f16';

/** Request-type + workflow-stage label ids. `domain-check-pending` is applied on
 *  a domain mismatch (`domain_match:'no_match'`) computed at submit time (6.8 §7.1). */
export const LABEL_IDS = {
  claim: '3fcb69bc-9759-4e6e-848d-84f28692289e',
  correction: '6842dec1-aaec-4fee-a3e1-9efd4ca620f2',
  domainCheckPending: 'a0a784c1-6cb0-49ca-b865-fbd2e8761611',
} as const;

/**
 * Round-robin assignee pool (§6.1). Today only Chris is a member of the Linear
 * workspace, so this is single-element and `pickAssignee` always returns him;
 * "round-robin Chris/Bill" activates the moment Bill's user id is appended here —
 * no other change needed.
 */
export const ASSIGNEE_IDS: readonly string[] = ['4580c38b-84de-4eca-b043-7d26b5b65416'];

/**
 * AECi-team workflow-state ids for the outbound site→Linear sync (§6.5, AECI-213).
 * Queried live 2026-06-13. This is the **inverse** of the §6.3 webhook's
 * `state.type`→status map: a site `resolve`→ the `completed`-type "Done" state, a
 * `reject`→ the `canceled`-type "Canceled" state — so the two directions agree on
 * the same terminal Linear states. Hardcoded for the same reason as the board
 * constants above (fixed board structure, not secret).
 */
export const WORKFLOW_STATE_IDS = {
  resolved: 'd1ccafd9-f13a-4210-b735-4def79b9aa00', // "Done"     (type: completed)
  rejected: 'd3d59ae8-63b6-41b4-9b87-8d62bfcc753a', // "Canceled" (type: canceled)
} as const;

/** Cap on each Linear call so a slow API never holds the `waitUntil` open. */
const TIMEOUT_MS = 5000;

// ─── GraphQL operations ──────────────────────────────────────────────────────

const ISSUE_CREATE_MUTATION = `
mutation CreateRequestIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue { id identifier url }
  }
}`;

const ATTACHMENT_CREATE_MUTATION = `
mutation AttachSource($input: AttachmentCreateInput!) {
  attachmentCreate(input: $input) {
    success
    attachment { id }
  }
}`;

const ISSUE_UPDATE_MUTATION = `
mutation TransitionRequestIssue($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) {
    success
    issue { id identifier state { id name type } }
  }
}`;

const COMMENT_CREATE_MUTATION = `
mutation CommentOnRequestIssue($input: CommentCreateInput!) {
  commentCreate(input: $input) {
    success
    comment { id }
  }
}`;

/**
 * Read the current workflow state of a batch of issues (AECI-862).
 *
 * **One query for every id, never a query per id.** A per-issue fan-out is the
 * AECI-666 defect class: a Worker invocation may hold only ~6 connections waiting
 * on response headers, and past that the runtime cancels stalled responses into
 * promises that never settle — no `catch`, no log, a hung invocation. Linear's
 * `id: { in: [...] }` filter makes the batched form available, so the bounded
 * `mapWithConcurrency` fallback is not needed here.
 *
 * `first: 250` is a ceiling, not a page size. The caller only ever passes ids for
 * claims already past the 24-hour threshold; if that set ever exceeded 250 the
 * backlog itself is the incident, and the truncation is visible because the caller
 * compares the returned ids against the ids it asked for.
 */
const ISSUE_STATES_QUERY = `
query RequestIssueStates($ids: [ID!]) {
  issues(filter: { id: { in: $ids } }, first: 250) {
    nodes { id identifier url title state { id name type } }
  }
}`;

type IssueCreatePayload = {
  issueCreate: { success: boolean; issue: { id: string; identifier: string; url: string } | null };
};
type AttachmentCreatePayload = {
  attachmentCreate: { success: boolean; attachment: { id: string } | null };
};
type IssueState = { id: string; name: string; type: string };
type IssueUpdatePayload = {
  issueUpdate: {
    success: boolean;
    issue: { id: string; identifier: string; state: IssueState | null } | null;
  };
};
type CommentCreatePayload = {
  commentCreate: { success: boolean; comment: { id: string } | null };
};
type IssueStatesPayload = {
  issues: {
    nodes: Array<{
      id: string;
      identifier: string;
      url: string;
      title: string;
      state: IssueState | null;
    }>;
  };
};

/** One issue as the §6.2 staleness check sees it (AECI-862). */
export interface LinearIssueSnapshot {
  id: string;
  /** The human ticket key, e.g. `AECI-662` — what an operator recognises. */
  identifier: string;
  url: string;
  title: string;
  /** Linear's stable workflow CATEGORY: `triage` | `backlog` | `unstarted` |
   *  `started` | `completed` | `canceled`. Null when Linear omitted the state. */
  stateType: string | null;
  /** The workspace's display name for that state, e.g. "In Progress". */
  stateName: string | null;
}

// ─── Transport ───────────────────────────────────────────────────────────────

export type LinearFailureReason =
  | 'timeout'
  | 'network'
  | 'http_error'
  | 'graphql_error'
  | 'empty_response';

export type LinearGraphqlResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; reason: LinearFailureReason; message: string };

/**
 * Why an issue creation did not happen (AECI-854). Supersets `LinearFailureReason`
 * with the two causes that are not transport failures:
 *
 *   - `no_api_key` — the env has no `LINEAR_API_KEY`. This is the one the sweep
 *     could never see before, because the absent-key path returns before the first
 *     metric. It is DELIBERATELY still metric-silent (see the file header); the
 *     return value is a separate channel from the emitted telemetry.
 *   - `db_error` — Linear was fine; the idempotency read or the link-back write
 *     failed.
 */
export type LinearIssueFailureReason = LinearFailureReason | 'no_api_key' | 'db_error';

/**
 * What `createLinearIssueForRequest` did. It still never throws — this replaces
 * the old `void` so the §6.7 sweep can put a CAUSE in its operator alert instead
 * of "still failing", which is what turned the 2026-09-10 stuck-claim incident
 * into a code read (AECI-851 / AECI-854).
 *
 * Both production callers may ignore it; the request handler fires this in
 * `waitUntil` and has nothing to do with the answer.
 */
export type LinearIssueOutcome =
  | { status: 'created'; issueId: string; issueUrl: string }
  | { status: 'skipped_exists' }
  | { status: 'failed'; reason: LinearIssueFailureReason; message?: string };

/**
 * POST a GraphQL operation to Linear. **Never throws** — network/timeout/non-2xx
 * and a 200-with-`errors[]` body all resolve to a structured `{ ok:false }`.
 * `fetchImpl` is injected (defaults to the global `fetch`) so tests need no global
 * stub. Auth is the raw key in `Authorization` (Linear's convention — no `Bearer`).
 */
export async function linearGraphql<T>(
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<LinearGraphqlResult<T>> {
  let res: Response;
  try {
    res = await fetchImpl(LINEAR_GRAPHQL_URL, {
      method: 'POST',
      headers: { authorization: apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      reason: isTimeoutError(error) ? 'timeout' : 'network',
      message: error instanceof Error ? error.message : 'network_error',
    };
  }

  let body: { data?: T; errors?: Array<{ message?: string }> } | null = null;
  try {
    body = (await res.json()) as { data?: T; errors?: Array<{ message?: string }> };
  } catch {
    // Non-JSON body (e.g. an HTML 5xx page); statusText is the best signal left.
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      reason: 'http_error',
      message: extractErrors(body) ?? res.statusText ?? `http_${res.status}`,
    };
  }
  const errs = extractErrors(body);
  if (errs) return { ok: false, status: res.status, reason: 'graphql_error', message: errs };
  if (!body?.data) {
    return { ok: false, status: res.status, reason: 'empty_response', message: 'empty_response' };
  }
  return { ok: true, data: body.data };
}

/**
 * {@link linearGraphql} for a write that notifies people: an issue, a comment, or a
 * state change Linear fans out to its subscribers (AECI-1199).
 *
 * The first argument names the write's notification registry entry. The type forces
 * it to be a Linear registry id, and `registry-coverage.spec.ts` fails on any use of
 * `ISSUE_CREATE_MUTATION`, `COMMENT_CREATE_MUTATION` or `ISSUE_UPDATE_MUTATION`
 * outside this call. The id is a call-site label: the caller passes the same id to its
 * own failure logs, which carry it as `notification`.
 */
function linearNotificationWrite<T>(
  _notification: LinearNotificationId,
  apiKey: string,
  mutation: string,
  variables: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<LinearGraphqlResult<T>> {
  return linearGraphql<T>(apiKey, mutation, variables, fetchImpl);
}

function extractErrors(body: { errors?: Array<{ message?: string }> } | null): string | null {
  if (!body?.errors?.length) return null;
  return (
    body.errors
      .map((e) => e.message)
      .filter(Boolean)
      .join('; ') || 'graphql_error'
  );
}

// ─── Pure helpers (exported for testing) ─────────────────────────────────────

/**
 * Deterministic, stateless balanced assignee pick keyed on the request id. A
 * retry (§6.7) re-assigns the *same* person — true round-robin needs a shared
 * counter we don't have in a stateless Worker, and a balanced hash of the UUID is
 * the standard substitute. A single-element pool always returns its only member.
 */
export function pickAssignee(
  requestId: string,
  pool: readonly string[] = ASSIGNEE_IDS,
): string | undefined {
  if (pool.length === 0) return undefined;
  const n = Number.parseInt(requestId.replace(/-/g, '').slice(0, 8), 16);
  return pool[(Number.isNaN(n) ? 0 : n) % pool.length];
}

/** Labels for a request issue: the kind label, plus `domain-check-pending` when
 *  6.8 has flagged a domain mismatch (`domain_match:'no_match'`). */
export function labelIdsFor(kind: RequestKind, domainMatch?: string | null): string[] {
  const ids: string[] = [LABEL_IDS[kind]];
  if (domainMatch === 'no_match') ids.push(LABEL_IDS.domainCheckPending);
  return ids;
}

// ─── Orchestration ───────────────────────────────────────────────────────────

/**
 * ORM-neutral persistence seam for the issue link-back + idempotency guard. The
 * post-commit task runs OUTSIDE the submit's batch, so the link-back is its own
 * `db.batch` carrying its own `audit_log` row (§26.1, AECI-591).
 * `createLinearIssueForRequest` depends only on this seam: both `routes/requests.ts`
 * and `lib/reconciliation-sweep.ts` (the §6.7 sweep) pass the Drizzle-backed store
 * (`drizzleLinearStore`).
 */
export interface LinearRequestStore {
  /** Current `linear_issue_id` of the request — null if unlinked OR the row is
   *  gone (both mean "proceed to create", matching the old `findUnique` guard). */
  getLinkedIssueId(requestId: string): Promise<string | null>;
  /** Compare-and-set the issue id (and the issue's web url, AECI-261) onto the
   *  request row AND the issue id onto its workflow instance, by PK with a
   *  `linear_issue_id IS NULL` guard (idempotent under a retry race). Returns the
   *  audit entry it committed, or null when another writer linked the row first
   *  and nothing was written. */
  linkIssue(
    requestId: string,
    workflowId: string,
    issueId: string,
    issueUrl: string,
  ): Promise<AuditLogEntry | null>;
}

/** The audit action for a request linked to its Linear issue (AECI-591). */
export const REQUEST_LINKED_ACTION = 'vendor_request.linear_linked';

/** The audit action for a field contest linked to its `REVIEW - ` issue (AECI-591). */
export const CONTEST_LINKED_ACTION = 'integration.contest.linear_linked';

/** Which writer linked the issue. Rides in `audit_log.metadata.source`. */
export type RequestLinkSource = 'request-submit' | 'linear-reconcile-sweep';
export type ContestLinkSource = 'contest-accept' | 'contest-reconcile-sweep';

/** `source` on the PostHog forward of a link-back audit row. */
const LINK_FORWARD_SOURCE = 'linear-link';

/**
 * The entry a link-back batch committed, for the post-commit forward. The batch has
 * already committed, so a failed re-read must not surface as a link failure: it
 * costs only the forward, which is a copy (§26.5).
 */
async function committedEntry(
  entry: AuditLogEntry,
  issueId: string,
  readLinked: () => Promise<string | null>,
): Promise<AuditLogEntry | null> {
  try {
    return (await readLinked()) === issueId ? entry : null;
  } catch {
    return null;
  }
}

/**
 * Drizzle/D1 `LinearRequestStore` (`routes/requests.ts` and the §6.7 sweep).
 *
 * `linkIssue` is one `db.batch` (AECI-591): the guarded request update, its audit
 * row, then the guarded workflow update. The audit row is an `INSERT … SELECT`
 * guarded on the row now holding THIS issue id (`auditInsertWhere`), so a writer
 * that lost the compare-and-set race writes no audit row and aborts nothing.
 * No `workflow_transitions` row: linking leaves `current_state` unchanged, and
 * §26.4's transitions record state changes.
 */
export function drizzleLinearStore(db: Db, source: RequestLinkSource): LinearRequestStore {
  const getLinkedIssueId = async (requestId: string): Promise<string | null> => {
    const row = await db.query.vendorRequests.findFirst({
      columns: { linearIssueId: true },
      where: eq(vendorRequests.id, requestId),
    });
    return row?.linearIssueId ?? null;
  };
  return {
    getLinkedIssueId,
    async linkIssue(requestId, workflowId, issueId, issueUrl) {
      const entry: AuditLogEntry = {
        actorId: null,
        // No profile did this. The webhook's `'workflow'` means Linear did it.
        actorType: 'system',
        action: REQUEST_LINKED_ACTION,
        entityType: 'vendor_request',
        entityId: requestId,
        beforeState: { linear_issue_id: null, linear_issue_url: null },
        afterState: { linear_issue_id: issueId, linear_issue_url: issueUrl },
        metadata: { source, workflow_id: workflowId, linear_issue_id: issueId },
      };
      await runBatch(db, [
        db
          .update(vendorRequests)
          // AECI-261: persist the issue url alongside its id so /admin/requests links.
          .set({ linearIssueId: issueId, linearIssueUrl: issueUrl })
          .where(and(eq(vendorRequests.id, requestId), isNull(vendorRequests.linearIssueId))),
        auditInsertWhere(db, entry, {
          from: vendorRequests,
          where: and(eq(vendorRequests.id, requestId), eq(vendorRequests.linearIssueId, issueId)),
        }),
        db
          .update(workflowInstances)
          .set({ linearIssueId: issueId })
          .where(
            and(eq(workflowInstances.id, workflowId), isNull(workflowInstances.linearIssueId)),
          ),
      ] as BatchTuple);
      // The issue id is unique to this create, so "the row holds it" means "this
      // batch linked it and wrote the audit row".
      return committedEntry(entry, issueId, () => getLinkedIssueId(requestId));
    },
  };
}

/** The slice of Hono's `Context` this needs, typed structurally (like
 *  `toxicity.ts`'s `ScoreContext`) so a handler's richer `AuthContext` fits.
 *  `executionCtx` is narrowed to the `waitUntil` slice so Hono's
 *  `ExecutionContext` (which lacks the now-required `tracing` field) fits. */
export type LinearContext = {
  env: Env;
  executionCtx: { waitUntil(promise: Promise<unknown>): void };
  req: { raw: Request };
};

export interface LinearIssueInput {
  /** The registry entry this issue sends (AECI-1199). Labels the logs. */
  notification: 'linear-request-issue';
  requestId: string;
  /** The request's `workflow_instance.id` — the PK the persist compare-and-sets. */
  workflowId: string;
  kind: RequestKind;
  targetType: RequestTargetType;
  /** Display name for the issue title; not stored on the row. */
  targetName: string;
  slug: string;
  submitterEmail: string;
  submitterName?: string | null;
  /** Title, else a pre-AECI-1649 role (`claimantTitle`). */
  submitterTitle?: string | null;
  /** AECI-847 identity signal (claims only): the claimant's own LinkedIn profile. */
  submitterLinkedinUrl?: string | null;
  /** AECI-1364: the product page a claim came from (`vendor_requests.context_product_id`),
   *  or null. The target is the company; this names where the claimant started. */
  contextProduct?: { name: string; slug: string } | null;
  body: string;
  sourceUrl?: string | null;
  /** From 6.8 (§7.1); `'no_match'` adds the domain-check-pending label. */
  domainMatch?: string | null;
  /** From 6.8 (§7.2): the earliest matching `open` request id when this submit looks
   *  like a duplicate. Set → post an informational note on the issue (never rejects). */
  duplicateOfRequestId?: string | null;
  /** That duplicate request's Linear issue id, if any — referenced in the note. */
  duplicateLinearIssueId?: string | null;
}

export interface LinearResolutionInput {
  /** The registry entry this push sends (AECI-1199). Labels the logs. */
  notification: 'linear-request-resolution';
  requestId: string;
  /** The request's `workflow_instance.id` — the transition's parent. */
  workflowId: string;
  /** The linked Linear issue node id, or null if one was never created (§6.2). */
  linearIssueId: string | null;
  kind: RequestKind;
  /** The resolution the admin chose: `resolved`→"Done", `rejected`→"Canceled". */
  toStatus: keyof typeof WORKFLOW_STATE_IDS;
  /** Prior status, for the transition's `from_state` (defaults to `'open'`). */
  fromStatus?: string | null;
  /** Resolution note / rejection reason → the Linear comment + `transition.reason`. */
  reason?: string | null;
  /** The deciding profile id → `transition.actor_id`. Null for a system decision. */
  actorId?: string | null;
  /** Who decided (AECI-1421) → `metadata.actor_type` and the comment's wording.
   *  `admin` is AECi (`/admin/requests`, `/admin/claims`); `vendor` is the company's
   *  owner deciding a routed claim; `system` is the AECI-1420 Accept-guard reject. */
  actorType: LinearResolutionActorType;
  /** Admin email/name for the comment body (display only; never required). */
  actorLabel?: string | null;
  /** AECI-1421: set on an owner Accept, which resolves the claim by issuing a seat
   *  invite rather than a seat. The comment says so. */
  inviteSent?: boolean;
}

/** Who decided a request whose resolution is pushed to Linear (AECI-1421). */
export type LinearResolutionActorType = 'admin' | 'vendor' | 'system';

/** The push's signature, the seam every decision route takes (AECI-1421). */
export type PushRequestResolution = (
  c: LinearContext,
  db: Db,
  input: LinearResolutionInput,
) => Promise<void>;

/** The default seam: push nothing. Keeps a route factory testable on its own. */
export const noopPushRequestResolution: PushRequestResolution = async () => {};

/**
 * Run a decision's Linear push after its batch committed (AECI-1421). It goes in
 * `ctx.waitUntil`, so it never delays the response. The push never throws by
 * contract. The catch here is the guard for an injected seam that does: it logs a
 * warning and swallows, so a Linear failure can never surface to the decider.
 */
export function dispatchRequestResolution<C extends LinearContext>(
  c: C,
  db: Db,
  push: (c: C, db: Db, input: LinearResolutionInput) => Promise<void>,
  input: LinearResolutionInput,
): void {
  c.executionCtx.waitUntil(
    push(c, db, input).catch((err) => {
      try {
        logToPosthog(c.executionCtx, c.env, c.req.raw, {
          level: 'warn',
          message: `request→Linear sync failed for ${input.requestId}`,
          error: errMsg(err),
        });
      } catch {
        console.warn('request→Linear sync failed', err);
      }
    }),
  );
}

/**
 * Create the Linear issue for a just-submitted request and link it back. Runs in
 * `ctx.waitUntil()`; never throws (see file header). On any failure the row is
 * left `open`/`linear_issue_id=null` for §6.7 to retry.
 *
 * Returns a `LinearIssueOutcome` (AECI-854). It used to return `void`, which meant
 * the §6.7 sweep knew a row had failed but not WHY — so its operator email could
 * only say "still failing after retries", and the absent-key case was invisible in
 * both the email and PostHog. The reason is now a return value; the metric
 * behaviour below is unchanged.
 */
export async function createLinearIssueForRequest(
  c: LinearContext,
  store: LinearRequestStore,
  input: LinearIssueInput,
  fetchImpl: typeof fetch = fetch,
): Promise<LinearIssueOutcome> {
  const apiKey = c.env.LINEAR_API_KEY;
  // Absent key is the expected non-prod state — silent no-op, no metric (it must
  // not pollute the error-rate denominator; mirrors `toxicity.ts`). Metric-silent,
  // NOT caller-silent: the returned reason is what lets the §6.7 sweep name this
  // cause in its email. Do not add an `emit()` here.
  if (!apiKey) return { status: 'failed', reason: 'no_api_key' };

  // Idempotency guard: skip if already linked. Covers a stray re-fire and the
  // §6.7 retrier reusing this function.
  try {
    const existingId = await store.getLinkedIssueId(input.requestId);
    if (existingId) {
      emit(c, 'skipped_exists', input.kind);
      return { status: 'skipped_exists' };
    }
  } catch (error) {
    // A guard read failure must not risk a duplicate — bail, leave the row open.
    const message = errMsg(error);
    warn(c, `linear idempotency read failed: ${message}`);
    emit(c, 'failed', input.kind, 'db_error');
    return { status: 'failed', reason: 'db_error', message };
  }

  const started = Date.now();
  const assigneeId = pickAssignee(input.requestId);
  const createRes = await linearNotificationWrite<IssueCreatePayload>(
    input.notification,
    apiKey,
    ISSUE_CREATE_MUTATION,
    {
      input: {
        teamId: AECI_TEAM_ID,
        projectId: VENDOR_REQUESTS_PROJECT_ID,
        title: buildTitle(input),
        description: buildDescription(c.env, input),
        labelIds: labelIdsFor(input.kind, input.domainMatch),
        ...(assigneeId ? { assigneeId } : {}),
      },
    },
    fetchImpl,
  );

  // Gate on transport ok AND Linear's own `success`/`issue` — a 200 can still carry
  // `errors[]` or `success:false` (handled in `linearGraphql`/here).
  const issue = createRes.ok ? createRes.data.issueCreate.issue : null;
  if (!createRes.ok || !createRes.data.issueCreate.success || !issue) {
    const reason: LinearIssueFailureReason = createRes.ok ? 'graphql_error' : createRes.reason;
    const message = createRes.ok ? 'issueCreate success=false' : createRes.message;
    error(c, `linear issueCreate failed (${reason}): ${message}`, input.notification);
    emit(c, 'failed', input.kind, reason, Date.now() - started);
    return { status: 'failed', reason, message };
  }

  // Source URL → attachment (renders as a clickable card). Best-effort: a failed
  // attachment must not undo the issue or block linking.
  if (input.sourceUrl) {
    const attachRes = await linearGraphql<AttachmentCreatePayload>(
      apiKey,
      ATTACHMENT_CREATE_MUTATION,
      { input: { issueId: issue.id, title: 'Source URL', url: input.sourceUrl } },
      fetchImpl,
    );
    if (!attachRes.ok || !attachRes.data.attachmentCreate.success) {
      warn(
        c,
        `linear attachmentCreate failed: ${attachRes.ok ? 'success=false' : attachRes.message}`,
      );
    }
  }

  // Duplicate note (§7.2). Best-effort like the attachment — informational only, a
  // failure must not undo the issue or block linking.
  if (input.duplicateOfRequestId) {
    const noteRes = await linearNotificationWrite<CommentCreatePayload>(
      'linear-request-duplicate-comment',
      apiKey,
      COMMENT_CREATE_MUTATION,
      { input: { issueId: issue.id, body: buildDuplicateNote(input) } },
      fetchImpl,
    );
    if (!noteRes.ok || !noteRes.data.commentCreate.success) {
      warn(
        c,
        `linear duplicate commentCreate failed: ${noteRes.ok ? 'success=false' : noteRes.message}`,
        'linear-request-duplicate-comment',
      );
    }
  }

  // Persist the id (+ url, AECI-261) on the request row and the id on its workflow
  // instance, compare-and-set by PK so only the first writer wins (idempotent under
  // a retry race).
  try {
    const audit = await store.linkIssue(input.requestId, input.workflowId, issue.id, issue.url);
    // §26.5: a copy of the committed row, post-commit. Never throws.
    if (audit) forwardAuditBatch(c, [audit], [], LINK_FORWARD_SOURCE);
  } catch (err) {
    // The issue exists but we couldn't link it — row stays open; §6.7 reconciles
    // via the embedded `Request: <id>` marker. Reported as a pipeline failure.
    const message = errMsg(err);
    error(c, `linear id persist failed (issue ${issue.id}): ${message}`, input.notification);
    emit(c, 'failed', input.kind, 'db_error', Date.now() - started);
    return { status: 'failed', reason: 'db_error', message };
  }

  emit(c, 'ok', input.kind, undefined, Date.now() - started);
  return { status: 'created', issueId: issue.id, issueUrl: issue.url };
}

// ─── Contest issues (AECI-1008) ──────────────────────────────────────────────

/**
 * Persistence seam for a contest's `REVIEW - ` issue. Same shape of contract as
 * {@link LinearRequestStore}, with one deliberate difference: it writes the issue
 * onto `integration_field_challenges` ONLY, never onto the contest's
 * `workflow_instances.linear_issue_id`.
 *
 * That omission is load-bearing. The inbound Linear webhook (`routes/webhooks.ts`)
 * and the request sweep resolve an issue back to a `vendor_requests` row through
 * that column. A contest issue lives in the review lane (no project, a `REVIEW - `
 * title) and its state changes must never be mistaken for a request's.
 */
export interface LinearContestStore {
  getLinkedIssueId(contestId: string): Promise<string | null>;
  /** Returns the audit entry it committed, or null when the row was already linked. */
  linkIssue(contestId: string, issueId: string, issueUrl: string): Promise<AuditLogEntry | null>;
}

/** Drizzle/D1 {@link LinearContestStore}: compare-and-set by primary key with an
 *  `upstream_linear_issue_id IS NULL` guard, so a retry race keeps the first id.
 *  The update and its guarded audit row are one batch, as in {@link drizzleLinearStore}. */
export function drizzleContestLinearStore(db: Db, source: ContestLinkSource): LinearContestStore {
  const getLinkedIssueId = async (contestId: string): Promise<string | null> => {
    const row = await db.query.integrationFieldChallenges.findFirst({
      columns: { upstreamLinearIssueId: true },
      where: eq(integrationFieldChallenges.id, contestId),
    });
    return row?.upstreamLinearIssueId ?? null;
  };
  return {
    getLinkedIssueId,
    async linkIssue(contestId, issueId, issueUrl) {
      const entry: AuditLogEntry = {
        actorId: null,
        actorType: 'system',
        action: CONTEST_LINKED_ACTION,
        entityType: CONTEST_ENTITY_TYPE,
        entityId: contestId,
        beforeState: { upstream_linear_issue_id: null, upstream_linear_issue_url: null },
        afterState: { upstream_linear_issue_id: issueId, upstream_linear_issue_url: issueUrl },
        metadata: { source, linear_issue_id: issueId },
      };
      await runBatch(db, [
        db
          .update(integrationFieldChallenges)
          .set({ upstreamLinearIssueId: issueId, upstreamLinearIssueUrl: issueUrl })
          .where(
            and(
              eq(integrationFieldChallenges.id, contestId),
              isNull(integrationFieldChallenges.upstreamLinearIssueId),
            ),
          ),
        auditInsertWhere(db, entry, {
          from: integrationFieldChallenges,
          where: and(
            eq(integrationFieldChallenges.id, contestId),
            eq(integrationFieldChallenges.upstreamLinearIssueId, issueId),
          ),
        }),
      ] as BatchTuple);
      return committedEntry(entry, issueId, () => getLinkedIssueId(contestId));
    },
  };
}

/** What the `REVIEW - ` issue needs. Values are in STORAGE form; `direction`
 *  therefore reads `a_to_b | b_to_a | both` against the two product names. */
export interface LinearContestIssueInput {
  /** The registry entry this issue sends (AECI-1199). Labels the logs. */
  notification: 'linear-contest-issue';
  contestId: string;
  /** The anchor row's id. On an evidenced pair it is a `connector_evidenced_pairs` id. */
  integrationId: string;
  /** AECI-1092: set when the contest sits on a connector-evidenced pair, so the
   *  review-app operator looks in the right place. Absent means `integrations`. */
  anchor?: 'evidenced_pair';
  /** The delivering connector's name, on an evidenced pair. */
  connectorProductName?: string | null;
  /** `integrations.name`, or `null` — the title falls back to the pair. */
  integrationName: string | null;
  sourceProductName: string;
  targetProductName: string;
  /** Site-relative canonical pair page, when both slugs are known. */
  pairPath: string | null;
  field: string;
  currentValue: string | null;
  acceptedValue: string | null;
  /** Display names for an `owner` contest, whose values are vendor ids. */
  currentLabel?: string | null;
  acceptedLabel?: string | null;
  submitterVendorName: string;
  reason: string;
  adminNote: string | null;
  /**
   * What AECi did with the accepted value on its own side (AECI-1005). Absent means
   * `'upstream-only'`, the AECI-1008 behaviour.
   *
   *   - `'upstream-only'` — nothing written here; the review lane applies it and
   *     re-promotes (the integration is unclaimed, so promote still writes it).
   *   - `'applied-here'` — the integration is claimed, so promote no longer writes
   *     it and AECi wrote the value here itself. The review lane only records it.
   *   - `'owner-recorded'` — an `owner` accept that wrote `built_by_vendor_id` here
   *     (with `claimed_at` set or cleared), or found the proposed owner already
   *     holding the claim and wrote nothing (AECI-1235). Titled "Record integration owner".
   */
  appliedMode?: ContestAppliedMode;
}

export type ContestAppliedMode = 'upstream-only' | 'applied-here' | 'owner-recorded';

/** The playbook the review lane follows to apply an accepted contest upstream. */
export const CONTEST_PLAYBOOK_ISSUE = 'AECI-1025';

/**
 * File the `REVIEW - Apply contested field: …` issue for an AECi-accepted contest
 * (AECI-1008 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b), and link it back onto the row.
 *
 * On an UNCLAIMED integration an AECi accept writes no catalog data here: the
 * catalog is curated upstream and pushed through promote, so a value written here
 * would be undone by the next promote. On a CLAIMED one promote no longer writes
 * the row (ADR 0035), so the accept applies the value here and this issue only
 * records it upstream; `appliedMode` picks the wording, and "Record integration
 * owner" the title when the accept wrote an owner. Either way the issue is how the
 * decision reaches the curation lane.
 *
 * Same contract as {@link createLinearIssueForRequest}: never throws, an absent
 * key is a metric-silent `{ status:'failed', reason:'no_api_key' }`, the read-guard
 * makes a re-fire a no-op, and the persist is a compare-and-set. The §6.7 sweep
 * retries accepted rows that still have no issue id
 * (`runContestIssueReconciliation`).
 *
 * The issue goes to the AECi team with NO project, per the three-repo routing
 * convention: a `REVIEW - ` title is how review-app work is filed
 * (`docs/linear-issue-conventions.md`).
 */
export async function createLinearIssueForContest(
  c: LinearContext,
  store: LinearContestStore,
  input: LinearContestIssueInput,
  fetchImpl: typeof fetch = fetch,
): Promise<LinearIssueOutcome> {
  const apiKey = c.env.LINEAR_API_KEY;
  // Metric-silent, NOT caller-silent — identical to the request path.
  if (!apiKey) return { status: 'failed', reason: 'no_api_key' };

  try {
    if (await store.getLinkedIssueId(input.contestId)) {
      emit(c, 'skipped_exists', 'contest');
      return { status: 'skipped_exists' };
    }
  } catch (err) {
    const message = errMsg(err);
    warn(c, `linear contest idempotency read failed: ${message}`);
    emit(c, 'failed', 'contest', 'db_error');
    return { status: 'failed', reason: 'db_error', message };
  }

  const started = Date.now();
  const assigneeId = pickAssignee(input.contestId);
  const createRes = await linearNotificationWrite<IssueCreatePayload>(
    input.notification,
    apiKey,
    ISSUE_CREATE_MUTATION,
    {
      input: {
        teamId: AECI_TEAM_ID,
        title: buildContestTitle(input),
        description: buildContestDescription(c.env, input),
        ...(assigneeId ? { assigneeId } : {}),
      },
    },
    fetchImpl,
  );

  const issue = createRes.ok ? createRes.data.issueCreate.issue : null;
  if (!createRes.ok || !createRes.data.issueCreate.success || !issue) {
    const reason: LinearIssueFailureReason = createRes.ok ? 'graphql_error' : createRes.reason;
    const message = createRes.ok ? 'issueCreate success=false' : createRes.message;
    error(c, `linear contest issueCreate failed (${reason}): ${message}`, input.notification);
    emit(c, 'failed', 'contest', reason, Date.now() - started);
    return { status: 'failed', reason, message };
  }

  try {
    const audit = await store.linkIssue(input.contestId, issue.id, issue.url);
    if (audit) forwardAuditBatch(c, [audit], [], LINK_FORWARD_SOURCE);
  } catch (err) {
    const message = errMsg(err);
    error(
      c,
      `linear contest id persist failed (issue ${issue.id}): ${message}`,
      input.notification,
    );
    emit(c, 'failed', 'contest', 'db_error', Date.now() - started);
    return { status: 'failed', reason: 'db_error', message };
  }

  emit(c, 'ok', 'contest', undefined, Date.now() - started);
  return { status: 'created', issueId: issue.id, issueUrl: issue.url };
}

function contestSubject(input: LinearContestIssueInput): string {
  return input.integrationName?.trim()
    ? input.integrationName.trim()
    : `${input.sourceProductName} ↔ ${input.targetProductName}`;
}

/** Exported for the spec: the title is the routing signal, so it is asserted. */
export function buildContestTitle(input: LinearContestIssueInput): string {
  if (input.appliedMode === 'owner-recorded') {
    return `REVIEW - Record integration owner: ${contestSubject(input)}`;
  }
  return `REVIEW - Apply contested field: ${input.field} on ${contestSubject(input)}`;
}

function contestValue(value: string | null, label?: string | null): string {
  if (value === null) return '_(none)_';
  return label ? `${label} (\`${value}\`)` : `\`${value}\``;
}

function buildContestDescription(env: Env, input: LinearContestIssueInput): string {
  const lines = [
    `**Integration:** ${contestSubject(input)}`,
    input.anchor === 'evidenced_pair'
      ? `**App-DB evidenced pair id:** \`${input.integrationId}\` (table \`connector_evidenced_pairs\`)`
      : `**App-DB integration id:** \`${input.integrationId}\``,
    `**Endpoints:** A = ${input.sourceProductName}, B = ${input.targetProductName}`,
  ];
  if (input.anchor === 'evidenced_pair' && input.connectorProductName) {
    lines.push(`**Delivered through:** ${input.connectorProductName}`);
  }
  if (input.pairPath) {
    lines.push(`**Pair page:** ${publicPairUrl(env, input.pairPath) ?? input.pairPath}`);
  }
  lines.push(
    `**Field:** \`${input.field}\``,
    `**Current value:** ${contestValue(input.currentValue, input.currentLabel)}`,
    `**Accepted value:** ${contestValue(input.acceptedValue, input.acceptedLabel)}`,
  );
  if (input.field === 'direction') {
    lines.push('_Direction values are stored form: `a_to_b` means A sends to B._');
  }
  if (input.field === 'owner' && input.acceptedValue === null) {
    lines.push('_The accepted owner is "neither endpoint vendor": clear `built_by`._');
  }
  lines.push(`**Contested by:** ${oneLine(input.submitterVendorName)}`);
  const host = environmentHost(env);
  if (host) lines.push(`**Environment:** ${host}`);
  const adminUrl = adminContestUrl(env);
  if (adminUrl) lines.push(`**Admin:** ${adminUrl}`);
  // AECI-2411: the reason is vendor text, so it goes in a fence and cannot forge a field.
  lines.push('', '**Vendor reason:**', '', fencedUserText(input.reason));
  if (input.adminNote) {
    lines.push('', '**Admin note:**', '', `> ${input.adminNote.replace(/\n/g, '\n> ')}`);
  }
  const mode = input.appliedMode ?? 'upstream-only';
  lines.push(
    '',
    ...(mode === 'upstream-only'
      ? [
          `Apply the accepted value in the review app and re-promote the edge. Playbook: ${CONTEST_PLAYBOOK_ISSUE}.`,
          'AECi wrote nothing to the catalog on accept; the next promote carries the change.',
        ]
      : mode === 'applied-here'
        ? [
            `Record the accepted value in the review app. Playbook: ${CONTEST_PLAYBOOK_ISSUE}.`,
            'AECi already applied it: the integration is claimed by its owner, so promote no longer writes it (ADR 0035). A re-promote will not change it.',
          ]
        : [
            `Record the accepted owner (\`builtByVendor\`) in the review app. Playbook: ${CONTEST_PLAYBOOK_ISSUE}.`,
            'AECi already wrote the owner on its side (ADR 0035). A claimed integration is not written by promote, so this record keeps the review app in step.',
          ]),
    '',
    '---',
    `Contest: ${input.contestId}`,
  );
  return lines.join('\n');
}

// ─── Admin owner write on an unclaimed pair (AECI-2110) ──────────────────────

/** What the `REVIEW - Record integration owner: …` issue for an admin owner write
 *  needs (AECI-2045's `PUT /api/admin/integrations/:id/owner`, AECI-2110). */
export interface LinearOwnerWriteIssueInput {
  notification: 'linear-owner-write-issue';
  /** The row's id, in the table `anchor` names. */
  integrationId: string;
  anchor: 'integration' | 'evidenced_pair';
  integrationName: string | null;
  sourceProductName: string;
  targetProductName: string;
  connectorProductName: string | null;
  pairPath: string | null;
  previousOwnerName: string | null;
  previousOwnerVendorId: string | null;
  newOwnerName: string | null;
  newOwnerVendorId: string | null;
  adminReason: string;
}

/**
 * File the `REVIEW - Record integration owner: …` issue after an admin owner write on
 * an UNCLAIMED connector-delivered row (AECI-2110, ruled 2026-11-27). Promote still
 * writes an unclaimed row, so the next promote of the edge would set the owner the
 * review app holds. This issue asks the review lane to record the new owner there, as
 * an owner-contest accept does (`createLinearIssueForContest`, `'owner-recorded'`).
 *
 * Never throws. No read-guard and no persisted id: each committed write is its own
 * event and files once. A failure warns and is not retried (no sweep, accepted).
 */
export async function createLinearIssueForOwnerWrite(
  c: LinearContext,
  input: LinearOwnerWriteIssueInput,
  fetchImpl: typeof fetch = fetch,
): Promise<LinearIssueOutcome> {
  const apiKey = c.env.LINEAR_API_KEY;
  if (!apiKey) return { status: 'failed', reason: 'no_api_key' };
  const started = Date.now();
  const assigneeId = pickAssignee(input.integrationId);
  const subject = input.integrationName?.trim()
    ? input.integrationName.trim()
    : `${input.sourceProductName} ↔ ${input.targetProductName}`;
  try {
    const createRes = await linearNotificationWrite<IssueCreatePayload>(
      input.notification,
      apiKey,
      ISSUE_CREATE_MUTATION,
      {
        input: {
          teamId: AECI_TEAM_ID,
          title: `REVIEW - Record integration owner: ${subject}`,
          description: buildOwnerWriteDescription(c.env, input, subject),
          ...(assigneeId ? { assigneeId } : {}),
        },
      },
      fetchImpl,
    );
    const issue = createRes.ok ? createRes.data.issueCreate.issue : null;
    if (!createRes.ok || !createRes.data.issueCreate.success || !issue) {
      const reason: LinearIssueFailureReason = createRes.ok ? 'graphql_error' : createRes.reason;
      const message = createRes.ok ? 'issueCreate success=false' : createRes.message;
      error(c, `linear owner-write issueCreate failed (${reason}): ${message}`, input.notification);
      emit(c, 'failed', 'owner_write', reason, Date.now() - started);
      return { status: 'failed', reason, message };
    }
    emit(c, 'ok', 'owner_write', undefined, Date.now() - started);
    return { status: 'created', issueId: issue.id, issueUrl: issue.url };
  } catch (err) {
    const message = errMsg(err);
    error(c, `linear owner-write issue failed: ${message}`, input.notification);
    emit(c, 'failed', 'owner_write', 'network', Date.now() - started);
    return { status: 'failed', reason: 'network', message };
  }
}

function ownerName(name: string | null, id: string | null): string {
  if (!id) return '_no owner on file_';
  return name ? `${name} (\`${id}\`)` : `\`${id}\``;
}

function buildOwnerWriteDescription(
  env: Env,
  input: LinearOwnerWriteIssueInput,
  subject: string,
): string {
  const lines = [
    `**Integration:** ${subject}`,
    input.anchor === 'evidenced_pair'
      ? `**App-DB evidenced pair id:** \`${input.integrationId}\` (table \`connector_evidenced_pairs\`)`
      : `**App-DB integration id:** \`${input.integrationId}\``,
    `**Endpoints:** A = ${input.sourceProductName}, B = ${input.targetProductName}`,
  ];
  if (input.connectorProductName) {
    lines.push(`**Delivered through:** ${input.connectorProductName}`);
  }
  if (input.pairPath) {
    lines.push(`**Pair page:** ${publicPairUrl(env, input.pairPath) ?? input.pairPath}`);
  }
  lines.push(
    `**Owner before:** ${ownerName(input.previousOwnerName, input.previousOwnerVendorId)}`,
    `**Owner now:** ${ownerName(input.newOwnerName, input.newOwnerVendorId)}`,
  );
  const host = environmentHost(env);
  if (host) lines.push(`**Environment:** ${host}`);
  lines.push(
    '',
    '**Admin reason:**',
    '',
    `> ${input.adminReason.replace(/\n/g, '\n> ')}`,
    '',
    `Record the new owner (\`builtByVendor\`) in the review app. Playbook: ${CONTEST_PLAYBOOK_ISSUE}.`,
    'AECi set the owner on its side from the admin console. The row is unclaimed, so promote still writes it: until the review app holds the same owner, the next promote of this edge sets the old one back.',
  );
  return lines.join('\n');
}

/**
 * Site → Linear sync on an admin resolve/reject (`STAGE_1_PHASE_6_SPEC.md` §6.5;
 * `STAGE_1_SPEC.md` §26.4 — the outbound half of the bidirectional sync). After
 * an admin resolves/rejects a vendor request on the site, this transitions the
 * linked Linear issue to the matching terminal state ("Done"/"Canceled"), posts a
 * comment, and records the site-originated `workflow_transition`.
 *
 * Called from the §8.1 resolve/reject handler's `ctx.waitUntil()` — wired into
 * the `SyncRequestToLinear` seam at the composition root (`index.ts`, AECI-220).
 * The handler owns the local `status`/`resolved_*` write + `audit_log`; this owns
 * the Linear push + the sync transition. It upholds the same contract as
 * `createLinearIssueForRequest`:
 *
 *   - **Never throws.** Every failure (absent key, timeout, non-2xx, `errors[]`,
 *     `success:false`, a transition-write error) is caught, logged, and metered.
 *   - **Absent key → silent no-op, no metric** (non-prod state; must not pollute
 *     the `aeci.linear.sync` error-rate denominator).
 *   - **Tolerant of a missing issue.** `linear_issue_id === null` (issue never
 *     created — §6.2 — or the §6.7 sweep hasn't reconciled it yet) is **skip +
 *     log**, not an error: there is simply nothing to push.
 */
export async function pushRequestResolutionToLinear(
  c: LinearContext,
  db: Db,
  input: LinearResolutionInput,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const apiKey = c.env.LINEAR_API_KEY;
  // Absent key is the expected non-prod state — silent no-op, no metric (parity
  // with `createLinearIssueForRequest`).
  if (!apiKey) return;

  // Tolerant of a request whose Linear issue was never created: nothing to sync.
  // Skip + log (not an error) and don't record a transition — there is no issue
  // the admin's resolution could have been pushed to.
  if (!input.linearIssueId) {
    info(
      c,
      `linear sync skipped: request ${input.requestId} has no linear_issue_id`,
      input.notification,
    );
    emitSync(c, 'skipped_no_issue', input.kind, input.toStatus);
    return;
  }

  const started = Date.now();
  const stateId = WORKFLOW_STATE_IDS[input.toStatus];
  const updateRes = await linearNotificationWrite<IssueUpdatePayload>(
    input.notification,
    apiKey,
    ISSUE_UPDATE_MUTATION,
    { id: input.linearIssueId, input: { stateId } },
    fetchImpl,
  );

  // Gate on transport ok AND Linear's own `success`/`issue` — a 200 can carry
  // `errors[]` or `success:false` (same rationale as the create path).
  const issue = updateRes.ok ? updateRes.data.issueUpdate.issue : null;
  if (!updateRes.ok || !updateRes.data.issueUpdate.success || !issue) {
    const reason = updateRes.ok ? 'graphql_error' : updateRes.reason;
    const message = updateRes.ok ? 'issueUpdate success=false' : updateRes.message;
    error(c, `linear issueUpdate failed (${reason}): ${message}`, input.notification);
    emitSync(c, 'failed', input.kind, input.toStatus, reason, Date.now() - started);
    return;
  }

  // Comment — best-effort (a failed comment must not undo the state change or
  // block the transition record), mirroring the create path's attachment step.
  const commentRes = await linearNotificationWrite<CommentCreatePayload>(
    input.notification,
    apiKey,
    COMMENT_CREATE_MUTATION,
    { input: { issueId: input.linearIssueId, body: buildResolutionComment(input) } },
    fetchImpl,
  );
  if (!commentRes.ok || !commentRes.data.commentCreate.success) {
    warn(
      c,
      `linear commentCreate failed: ${commentRes.ok ? 'success=false' : commentRes.message}`,
      input.notification,
    );
  }

  // Record the site-originated transition (§6.5, AECI-213 AC2). Append-only,
  // non-transactional (we're post-commit in `waitUntil`); a write failure is
  // logged + metered, never thrown. `actor_type` lives in metadata (no column).
  const transitionEntry: WorkflowTransitionEntry = {
    workflowId: input.workflowId,
    fromState: input.fromStatus ?? 'open',
    toState: input.toStatus,
    actorId: input.actorId ?? null,
    reason: input.reason ?? null,
    metadata: {
      source: 'site-linear-sync',
      actor_type: input.actorType,
      linear_issue_id: input.linearIssueId,
      linear_state_id: stateId,
      linear_state_name: issue.state?.name ?? null,
      linear_state_type: issue.state?.type ?? null,
    },
  };
  try {
    await workflowTransitionInsert(db, transitionEntry);
  } catch (err) {
    error(c, `linear sync transition persist failed: ${errMsg(err)}`);
    emitSync(c, 'failed', input.kind, input.toStatus, 'db_error', Date.now() - started);
    return;
  }
  // Best-effort §26.5 forward AFTER the row commits (forwarder swallows its own
  // errors, so this can't throw out of the `waitUntil`).
  await forwardWorkflowTransition(transitionEntry, makeSyncForwarder(c));

  emitSync(c, 'ok', input.kind, input.toStatus, undefined, Date.now() - started);
}

/**
 * Current state of the given Linear issues, as a Map keyed by issue node id
 * (AECI-862 / `STAGE_1_PHASE_6_SPEC.md` §6.2).
 *
 * **Never throws**, matching every other function in this module: a transport
 * failure, an absent key, or a `200` carrying `errors[]` all resolve to
 * `{ ok:false }`. The caller (`lib/claim-stale-check.ts`) is a cron that must not
 * be able to take the Worker down, and a failed read is never grounds to send a
 * warning — silence beats a false alarm.
 *
 * **Why read Linear rather than `vendor_requests.status`.** The local status only
 * advances past `open` if the §6.3 inbound webhook is delivering, which needs
 * `LINEAR_WEBHOOK_SIGNING_SECRET` on the Worker AND a webhook registered in Linear
 * pointing at production. Neither is confirmed — it is still the open operator
 * action on AECI-851. If the webhook is dark, every ticket looks `open` forever
 * and a D1-only staleness check would warn about every ticket the operator had
 * already picked up. Four queries a day is a cheap price for an answer that cannot
 * be wrong in that direction.
 *
 * Issues Linear does not return (deleted, or outside the key's scope) are simply
 * absent from the Map. The caller treats an absent id as "cannot tell", not as
 * "stale" — an issue we cannot see is not evidence that nobody is working it.
 */
export async function fetchLinearIssueStates(
  env: Env,
  issueIds: readonly string[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; issues: Map<string, LinearIssueSnapshot> } | { ok: false; reason: string }> {
  if (issueIds.length === 0) return { ok: true, issues: new Map() };
  const apiKey = env.LINEAR_API_KEY;
  // Same posture as `createLinearIssueForRequest`: an absent key is the expected
  // non-prod state, so it is a reported non-answer rather than an error.
  if (!apiKey) return { ok: false, reason: 'no_api_key' };

  const res = await linearGraphql<IssueStatesPayload>(
    apiKey,
    ISSUE_STATES_QUERY,
    { ids: [...issueIds] },
    fetchImpl,
  );
  if (!res.ok) return { ok: false, reason: res.reason };

  const issues = new Map<string, LinearIssueSnapshot>();
  for (const node of res.data.issues?.nodes ?? []) {
    issues.set(node.id, {
      id: node.id,
      identifier: node.identifier,
      url: node.url,
      title: node.title,
      stateType: node.state?.type ?? null,
      stateName: node.state?.name ?? null,
    });
  }
  return { ok: true, issues };
}

// ─── Issue content ───────────────────────────────────────────────────────────

/**
 * Visitor or vendor text as a fenced code block (AECI-2411). The fence is one
 * backtick longer than the longest backtick run in the text, and never shorter
 * than three, so nothing inside can close it. Linear then shows the text as-is:
 * a line such as `**Domain match:** match` inside it is not a field.
 */
export function fencedUserText(text: string): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text.replace(/\r\n?/g, '\n')}\n${fence}`;
}

/** A visitor-supplied header value on one line: any run of whitespace, newlines
 *  included, becomes one space (AECI-2411). */
export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function buildTitle(input: LinearIssueInput): string {
  const verb = input.kind === 'claim' ? 'Claim' : 'Correction';
  return `${verb}: ${input.targetName} (${input.targetType})`;
}

/**
 * The issue body (AECI-860 widened it).
 *
 * `env` is threaded in for the two deployment-derived rows. **Environment** is the
 * host of `PUBLIC_SITE_URL`, which is what makes a demo ticket recognisable as a
 * demo ticket rather than a real vendor claim — the gap that blocked rehearsing
 * the claim flow off production (AECI-851). **Admin** is the deep link to the row,
 * so a reviewer does not hand-assemble a URL from the bare id at the bottom.
 *
 * **Domain match** was computed at submit time (AECI-215 / §6.8) and persisted
 * from the start, but until now it only ever chose a label. Rendering the value
 * costs nothing and saves the reviewer a lookup; `pending` means the target had no
 * website to compare against, not that a check is still running.
 *
 * Both URL-derived rows are omitted rather than faked when `PUBLIC_SITE_URL` is
 * unset (local `dev:bound`).
 */
function buildDescription(env: Env, input: LinearIssueInput): string {
  const lines = [
    `**Type:** ${input.kind}`,
    `**Target:** ${input.targetName} (${input.targetType}, \`${input.slug}\`)`,
  ];
  if (input.contextProduct) {
    // AECI-1828: on a correction the second product is the pair it was sent about.
    const label = input.kind === 'correction' ? 'Pair with' : 'Came from';
    lines.push(
      `**${label}:** ${input.contextProduct.name} (product, \`${input.contextProduct.slug}\`)`,
    );
  }
  // AECI-2411: the submitter fields are visitor text. Folding them to one line stops a
  // newline in a name from starting a line that reads as a server-written field.
  lines.push(`**Submitter:** ${oneLine(input.submitterEmail)}`);
  if (input.submitterName) lines.push(`**Name:** ${oneLine(input.submitterName)}`);
  if (input.submitterTitle) lines.push(`**Title:** ${oneLine(input.submitterTitle)}`);
  if (input.submitterLinkedinUrl) {
    lines.push(`**LinkedIn:** ${oneLine(input.submitterLinkedinUrl)}`);
  }
  lines.push(`**Domain match:** ${input.domainMatch ?? 'pending'}`);

  const host = environmentHost(env);
  if (host) lines.push(`**Environment:** ${host}`);
  const adminUrl = adminRequestUrl(env, input.kind, input.requestId);
  if (adminUrl) lines.push(`**Admin:** ${adminUrl}`);

  // AECI-2411: the body is the submitter's own text. A fence shows it as literal text,
  // so a line in it cannot pass for one of the fields above.
  lines.push('', '**Submitted text:**', '', fencedUserText(input.body), '', '---');
  lines.push(`Request: ${input.requestId}`);
  return lines.join('\n');
}

/** The Linear comment for a decision pushed from the site (§6.5). Internal Linear
 *  text, so English only. It names who decided (AECI-1421): an owner decision or a
 *  system reject must not read as AECi's own. */
export function buildResolutionComment(input: LinearResolutionInput): string {
  const verb = input.toStatus === 'resolved' ? 'resolved' : 'rejected';
  let who: string;
  switch (input.actorType) {
    case 'vendor':
      who = " on AECi by the company's owner.";
      break;
    case 'system':
      who = " automatically on AECi: the claimant's account cannot join this company.";
      break;
    default:
      who = input.actorLabel ? ` by ${input.actorLabel} on AECi.` : ' on AECi.';
  }
  const lines = [`This request was **${verb}**${who}`];
  if (input.inviteSent) lines.push('', 'A seat invite was sent to the claimant.');
  if (input.reason) lines.push('', `> ${input.reason}`);
  return lines.join('\n');
}

/** Informational duplicate note (§7.2). Vendor-request duplicates are sometimes
 *  legitimate (two people from the same vendor claim independently), so this only
 *  flags for the admin — it never rejects. */
function buildDuplicateNote(input: LinearIssueInput): string {
  const lines = [
    "⚠️ **Possible duplicate.** An existing `open` request for this target shares this submit's kind or submitter.",
    '',
    `**Original request:** \`${input.duplicateOfRequestId}\``,
  ];
  if (input.duplicateLinearIssueId) {
    lines.push(`**Original Linear issue:** ${input.duplicateLinearIssueId}`);
  }
  lines.push(
    '',
    'Informational only — review before resolving. Vendor-request duplicates are sometimes legitimate (e.g. two people from the same vendor claiming independently).',
  );
  return lines.join('\n');
}

// ─── Telemetry ───────────────────────────────────────────────────────────────

/** Emit the `aeci.linear.issue` outcome count (+ duration distribution on a
 *  terminal create attempt). Wrapped so a missing `POSTHOG_PROJECT_KEY` / ExecutionContext
 *  can never turn a graceful path into a throw (mirrors `toxicity.ts`). */
function emit(
  c: LinearContext,
  outcome: 'ok' | 'failed' | 'skipped_exists',
  kind: RequestKind | 'contest' | 'owner_write',
  reason?: string,
  durationMs?: number,
): void {
  try {
    const tags = [`outcome:${outcome}`, `kind:${kind}`];
    if (reason) tags.push(`reason:${reason}`);
    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.linear.issue', 1, tags);
    if (durationMs !== undefined) {
      submitDistribution(
        c.executionCtx,
        c.env,
        c.req.raw,
        'aeci.linear.issue.duration_ms',
        durationMs,
        [`outcome:${outcome}`],
      );
    }
  } catch {
    // Telemetry must never break the pipeline.
  }
}

/** Emit the `aeci.linear.sync` outcome count (+ duration on a terminal attempt)
 *  for the site→Linear resolve/reject push (§6.5, AECI-213). Same swallow-on-error
 *  wrapper as `emit`. */
function emitSync(
  c: LinearContext,
  outcome: 'ok' | 'failed' | 'skipped_no_issue',
  kind: RequestKind,
  toStatus: keyof typeof WORKFLOW_STATE_IDS,
  reason?: string,
  durationMs?: number,
): void {
  try {
    const tags = [`outcome:${outcome}`, `kind:${kind}`, `to_status:${toStatus}`];
    if (reason) tags.push(`reason:${reason}`);
    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.linear.sync', 1, tags);
    if (durationMs !== undefined) {
      submitDistribution(
        c.executionCtx,
        c.env,
        c.req.raw,
        'aeci.linear.sync.duration_ms',
        durationMs,
        [`outcome:${outcome}`],
      );
    }
  } catch {
    // Telemetry must never break the pipeline.
  }
}

/** Telemetry forwarder (PostHog + the dual-run Datadog leg) for the sync transition write; each vendor leg no-ops without its own key.
 *  One transition per sync, so a single-row forward is fine here. Handlers with more
 *  than one entry use `forwardAuditBatch` (`lib/moderation-forward.ts`). Tagged
 *  `source: site-linear-sync`. */
function makeSyncForwarder(c: LinearContext): WorkflowTransitionForwarder | undefined {
  if (!c.env.POSTHOG_PROJECT_KEY) return undefined;
  return (entry) => {
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level: 'info',
      message: `workflow ${entry.fromState ?? '∅'}→${entry.toState} ${entry.workflowId}`.trim(),
      from_state: entry.fromState ?? undefined,
      to_state: entry.toState,
      workflow_id: entry.workflowId,
      source: 'site-linear-sync',
    });
  };
}

function info(c: LinearContext, message: string, notification?: LinearNotificationId): void {
  log(c, 'info', message, notification);
}
function warn(c: LinearContext, message: string, notification?: LinearNotificationId): void {
  log(c, 'warn', message, notification);
}
function error(c: LinearContext, message: string, notification?: LinearNotificationId): void {
  log(c, 'error', message, notification);
}
/** `notification` labels a log about a write that notifies people (AECI-1199). */
function log(
  c: LinearContext,
  level: 'info' | 'warn' | 'error',
  message: string,
  notification?: LinearNotificationId,
): void {
  try {
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level,
      message,
      source: 'linear',
      ...(notification ? { notification } : {}),
    });
  } catch {
    const sink = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info';
    console[sink](`linear: ${message}`);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True for an `AbortSignal.timeout` abort (`DOMException` named `AbortError` or
 *  `TimeoutError`). Duck-typed on `.name` — `DOMException` isn't always `Error`. */
function isTimeoutError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}
