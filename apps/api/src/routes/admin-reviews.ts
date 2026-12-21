/**
 * Admin moderation API (AECI-204 / Phase 5.13) — Drizzle/D1 (ADR 0016 / AECI-253,
 * AECI-254).
 *
 *   GET   /api/admin/reviews     — the moderation queue (status filter, paginated).
 *   PATCH /api/admin/reviews/:id — approve / reject a *pending* review, remove an
 *                                  *approved* one (AECI-1643), or withdraw a
 *                                  pending or approved one at the reviewer's
 *                                  request (AECI-2339).
 *
 * `REVIEW_DECISIONS` (`@aeci/shared`) lists the states each action accepts. A
 * review in any other state is `422 INVALID_STATE_TRANSITION`.
 *
 * Moderation is one atomic `db.batch`: the guarded `UPDATE … WHERE status='pending'`
 * + the `review.approved|rejected` audit + the lean workflow history (find-or-create
 * the `review_moderation` instance, append the `pending → approved|rejected`
 * transition, mark the instance complete). The denormalized count recompute on
 * approve runs as a separate post-batch step (`lib/recompute-counts.ts`). A
 * `changes()` sentinel after the guarded UPDATE rolls the batch back for the loser of
 * a two-admin race, which then answers `409 REVIEW_ALREADY_MODERATED` and sends no
 * email (AECI-1203).
 *
 * An approve also writes one `notification.sent` row per owning vendor into the
 * same batch, and emails their seats post-commit (AECI-1180,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.12, `lib/review-notifications.ts`).
 *
 * A remove (AECI-1643, `STAGE_1_SPEC.md` §22.1, `ADMIN_PANEL_SPEC.md` §5.21) is the
 * same shape: the guarded `UPDATE … WHERE status='approved'`, the sentinel, the
 * `review.removed` audit row and the `approved → removed` transition in one batch,
 * then a recompute and a `product:{slug}` purge. After commit it emails the reviewer
 * the reason (`review-removed`, key `review-removed:{reviewId}`, AECI-2331). It sends
 * no vendor email and raises no repeat-offender prompt. `moderated_at` /
 * `moderated_by` keep the approve stamp; `removed_at` / `removal_reason` record the
 * removal.
 *
 * A withdraw (AECI-2339, ruling 83) is the reviewer's own request, relayed by an
 * operator. It is NOT a removal: its own status (`withdrawn`), its own columns
 * (`withdrawn_at`, `withdrawal_note`), its own audit action (`review.withdrawn`) and
 * its own email (`review-withdrawn`), so our removal record stays a record of
 * moderation only. It accepts a `pending` or an `approved` review. A published one
 * also leaves the counts and the cached page, and each vendor that has claimed the
 * product gets a `portal-review-withdrawn` feed row in the same batch.
 *
 * `reviewer_email` (admin-only, lives in `auth.users`) is read via the GoTrue
 * Admin API (seam #2, `lib/supabase-admin.ts`), injected for tests and degrading
 * to `reviewer_email: null` — the queue must stay usable, never 500.
 */

import {
  ApiErrorCode,
  ListPendingReviewsQuerySchema,
  ListPendingReviewsResponseSchema,
  ModerateReviewResponseSchema,
  ModerateReviewSchema,
  REPEAT_OFFENDER_THRESHOLD,
  REVIEW_DECISIONS,
  WITHDRAWN_REVIEW_REJECTION_REASON,
  reviewDecisionAccepts,
  type ListPendingReviewsResponse,
  type ModerateReviewResponse,
  type RepeatOffenderPrompt,
  type ReviewDecision,
  type ReviewStatus,
} from '@aeci/shared';
import { type AuditLogEntry } from '@aeci/shared/audit-log';
import { type WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, asc, count, desc, eq, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import type { ZodType } from 'zod';

import { getDb } from '../db/client';
import { forwardAuditBatch } from '../lib/moderation-forward';
import type { Db } from '../db/client';
import { reviewResponses, reviewUpdates, reviews, workflowInstances } from '../db/schema';
import { logToPosthog, submitCount } from '../posthog';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import {
  authorBannedError,
  authorNotBannedSentinel,
  isAuthorBanned,
} from '../lib/author-ban-guard';
import { auditActorType, type AuthzVariables } from '../lib/authz';
import {
  auditInsert,
  workflowTransitionInsert,
  type BatchStmt,
  type BatchTuple,
} from '../lib/audit';
import { adminReviewConfig, toAdminReview, type RawAdminReviewRow } from '../lib/drizzle-helpers';
import {
  sendReviewApprovedEmail,
  sendReviewRejectedEmail,
  sendReviewRemovedEmail,
  sendReviewWithdrawnEmail,
} from '../lib/email';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { loadReviewPendingReplies, rejectRepliesStatements } from '../lib/ban-reject-pending';
import { ONE_ROW } from '../lib/integration-claims';
import { productReviewCountsRecomputeStmt, recomputeProductCounts } from '../lib/recompute-counts';
import {
  isReviewRaceError,
  reviewDecisionStatements,
  reviewStillInStateSentinel,
  reviewUpdateDecisionStatements,
  type ModerationBatch,
} from '../lib/review-moderation';
import {
  emailOwnersOfApprovedReview,
  loadReviewOwners,
  reviewApprovedNotifications,
  reviewWithdrawnNotifications,
} from '../lib/review-notifications';
import { fetchAuthUserEmails } from '../lib/supabase-admin';
import { runBatch } from '../db/batch';

type AdminContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

/** `review-removed:{reviewId}`: one removal email per review, ever (AECI-2331). */
export const reviewRemovedKey = (reviewId: string) => `review-removed:${reviewId}`;

/** `review-withdrawn:{reviewId}`: one withdrawal email per review, ever (AECI-2339). */
export const reviewWithdrawnKey = (reviewId: string) => `review-withdrawn:${reviewId}`;

/** Injected reviewer-email seam (seam #2). Default hits the GoTrue Admin API. */
export type FetchReviewerEmails = (
  env: Env,
  reviewerIds: readonly string[],
) => Promise<Map<string, string>>;

/** Injected recompute seam (post-batch, approve-only). */
type RecomputeFn = (db: Db, productIds: Iterable<string>) => Promise<void>;

/** Injected owner-email seam (post-commit, approve-only, AECI-1180). The seat
 *  addresses come through the same `fetchEmails` seam as the reviewer's. */
export type NotifyReviewOwnersFn = typeof emailOwnersOfApprovedReview;

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function parseJsonBody<T>(c: AdminContext, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, 'MALFORMED_REQUEST', 'Request body is not valid JSON');
  }
  return schema.parse(raw);
}

function emitModeration(
  c: AdminContext,
  action: ReviewDecision,
  outcome: 'ok' | 'invalid_state' | 'author_banned',
): void {
  submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.moderation.action', 1, [
    `action:${action}`,
    `outcome:${outcome}`,
  ]);
}

/**
 * Enqueue a purge of the moderated product's `Cache-Tag` (WC-5 / ADR 0020 §3). The
 * SSR Worker's queue consumer issues the actual `ctx.cache.purge()` and emits
 * `aeci.cache.purge{source:moderation}` — the API Worker's own zone-HTTP purge is
 * inert against native Workers Cache. Best-effort: no-ops without the queue binding
 * (local), and a `queue.send` rejection is logged (a `warn`) and
 * swallowed so it never affects the committed moderation.
 */
async function purgeProductTag(c: AdminContext, slug: string): Promise<void> {
  const queue = c.env.CACHE_PURGE_QUEUE;
  if (!queue) return;
  try {
    await queue.send({ tags: [`product:${slug}`], source: 'moderation' });
  } catch (error) {
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level: 'warn',
      message: `Cache purge enqueue failed for product:${slug}`,
      outcome: error instanceof Error ? error.message : String(error),
    });
  }
}

// ─── GET /api/admin/reviews ────────────────────────────────────────────────────

export function createAdminReviewsListHandler(
  dbFor: DbFactory = getDb,
  fetchEmails: FetchReviewerEmails = fetchAuthUserEmails,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const query = ListPendingReviewsQuerySchema.parse(
      Object.fromEntries(new URL(c.req.url).searchParams),
    );

    const { db } = dbFor(c.env);
    // AECI-1949: `account_id` narrows the queue to one person (`reviews_reviewer_idx`).
    const where = and(
      eq(reviews.status, query.status),
      query.account_id ? eq(reviews.reviewerId, query.account_id) : undefined,
    );
    const direction = query.sort === 'created_at' ? desc : asc;

    const [rows, countRows] = await Promise.all([
      db.query.reviews.findMany({
        ...adminReviewConfig,
        where,
        orderBy: [direction(reviews.createdAt), asc(reviews.id)],
        limit: query.perPage,
        offset: (query.page - 1) * query.perPage,
      }),
      db.select({ value: count() }).from(reviews).where(where),
    ]);

    const reviewerIds = rows.map((row) => row.reviewerId).filter((id): id is string => id !== null);
    const emailByReviewerId = await fetchEmails(c.env, reviewerIds);

    const body: ListPendingReviewsResponse = {
      data: rows.map((row) => toAdminReview(row, emailByReviewerId)),
      page: query.page,
      perPage: query.perPage,
      total: countRows[0]?.value ?? 0,
    };

    validateResponseInDev(c.env, () => {
      ListPendingReviewsResponseSchema.parse(body);
    });

    return json(body);
  };
}

// ─── PATCH /api/admin/reviews/:id ──────────────────────────────────────────────

export function createModerateReviewHandler(
  dbFor: DbFactory = getDb,
  fetchEmails: FetchReviewerEmails = fetchAuthUserEmails,
  recompute: RecomputeFn = recomputeProductCounts,
  notifyOwners: NotifyReviewOwnersFn = emailOwnersOfApprovedReview,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const { userId } = session;

    const id = c.req.param('id');
    if (!id) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing review id', { field: 'id' });
    }

    const payload = await parseJsonBody(c, ModerateReviewSchema);
    const { db } = writeDb(c, dbFor);

    // Preload the full admin row — it gates the transition (status) and builds the
    // response (the values we set are merged in after commit; no post-commit read).
    const existing = (await db.query.reviews.findFirst({
      ...adminReviewConfig,
      where: eq(reviews.id, id),
    })) as RawAdminReviewRow | undefined;
    if (!existing) throw notFoundError('review', { id });
    const decision = REVIEW_DECISIONS[payload.action];
    if (!reviewDecisionAccepts(payload.action, existing.status as ReviewStatus)) {
      emitModeration(c, payload.action, 'invalid_state');
      throw new ApiError(
        422,
        ApiErrorCode.INVALID_STATE_TRANSITION,
        payload.action === 'remove'
          ? `Review is ${existing.status}; only approved reviews can be removed.`
          : payload.action === 'withdraw'
            ? `Review is ${existing.status}; only pending or approved reviews can be withdrawn.`
            : `Review is ${existing.status}; only pending reviews can be moderated.`,
      );
    }

    if (payload.action === 'withdraw') {
      return withdrawReview(c, db, existing, payload.rejection_reason as string, {
        fetchEmails,
      });
    }

    if (payload.action === 'remove') {
      return removeReview(c, db, existing, payload.rejection_reason as string, {
        fetchEmails,
        recompute,
      });
    }

    const approve = payload.action === 'approve';
    // AECI-2232 (ruled "Refuse", 2026-12-02): a banned author's review is never
    // approved. Reject still works.
    if (approve && (await isAuthorBanned(db, existing.reviewerId))) {
      emitModeration(c, payload.action, 'author_banned');
      throw authorBannedError('review');
    }
    const newStatus = approve ? 'approved' : 'rejected';
    const rejectionReason = approve ? null : (payload.rejection_reason as string);
    const moderatedAt = new Date().toISOString();

    // Read the workflow instance up front (find-or-create can't be conditional
    // inside a batch). Reviews pre-dating the AECI-210 retrofit have none.
    const existingWf = await db.query.workflowInstances.findFirst({
      columns: { id: true },
      where: and(
        eq(workflowInstances.workflowType, 'review_moderation'),
        eq(workflowInstances.entityId, id),
      ),
    });
    const actor = { actorId: userId, actorType: auditActorType(session) };

    // AECI-1180 (§11c.12): on approve, one `notification.sent` row per owning
    // vendor, primary or not, on every plan. Owners are read before the batch
    // because a batch statement cannot fan out into audit rows. Reject writes none.
    const owners = approve ? await loadReviewOwners(db, existing.product.id) : [];
    const notifications = reviewApprovedNotifications('portal-review', actor, owners, {
      id,
      title: existing.title,
      product: existing.product,
    });

    // The guarded update (`WHERE status='pending'`) makes the state change safe under
    // a concurrent moderation, and the sentinel right after it makes the LOSER's whole
    // batch roll back (AECI-1203). Two admins can both pass the preload gate above.
    // Before the sentinel the loser still committed its audit row and transition, and
    // then emailed the reviewer a second, possibly contradictory, decision. Now the
    // loser writes nothing, sends nothing, and answers 409 REVIEW_ALREADY_MODERATED.
    // The vendor feed rows ride the same batch, so the loser writes none of them.
    // The statements come from the builder the ban's `reject_pending` also uses
    // (AECI-1949, `lib/review-moderation.ts`).
    const { stmts, audits, transitions } = reviewDecisionStatements(db, {
      reviewId: id,
      productId: existing.product.id,
      decision: approve ? 'approve' : 'reject',
      rejectionReason,
      moderatedAt,
      actor,
      existingWorkflowId: existingWf?.id ?? null,
      notifications,
    });
    // A ban that commits between the read above and this batch still stops the approve.
    if (approve && existing.reviewerId)
      stmts.push(authorNotBannedSentinel(db, existing.reviewerId));
    try {
      await runBatch(db, stmts as BatchTuple);
    } catch (error) {
      if (!isReviewRaceError(error)) throw error;
      if (approve && (await isAuthorBanned(db, existing.reviewerId))) {
        emitModeration(c, payload.action, 'author_banned');
        throw authorBannedError('review');
      }
      emitModeration(c, payload.action, 'invalid_state');
      throw new ApiError(
        409,
        ApiErrorCode.REVIEW_ALREADY_MODERATED,
        'Another moderator decided this review first. Nothing was changed.',
      );
    }

    // `decision.purges` (REVIEW_DECISIONS) says whether the public page changes:
    // true for approve, false for reject (a rejected review was never counted).
    // Recompute the product's denormalized counts, then purge. Separate
    // post-batch step under D1.
    if (decision.purges) {
      await recompute(db, [existing.product.id]);
    }

    emitModeration(c, payload.action, 'ok');

    if (decision.purges && c.env.CACHE_PURGE_QUEUE) {
      c.executionCtx.waitUntil(purgeProductTag(c, existing.product.slug));
    }
    // §26.5 audit + workflow forwards, in ONE request (AECI-1112).
    forwardAuditBatch(c, audits, transitions);

    // AECI-1180: email the owners' seats, post-commit and fail-open.
    if (owners.length > 0) {
      c.executionCtx.waitUntil(
        notifyOwners(
          c,
          db,
          owners,
          {
            id,
            title: existing.title,
            ratingOverall: existing.ratingOverall,
            ratingOnboarding: existing.ratingOnboarding,
            product: existing.product,
          },
          fetchEmails,
        ),
      );
    }

    const moderatedRow: RawAdminReviewRow = {
      ...existing,
      status: newStatus,
      moderatedAt,
      rejectionReason: approve ? existing.rejectionReason : rejectionReason,
    };
    const emailByReviewerId = await fetchEmails(
      c.env,
      existing.reviewerId ? [existing.reviewerId] : [],
    );

    // §11.1 reviewer notification, fire-and-forget. Reuses the email already
    // fetched for the response; fails open (absent key/email → silent skip).
    //
    // Both templates share one key (AECI-1203): a review gets one decision email,
    // ever. Only a `pending` review is moderated, and nothing returns a decided review
    // to `pending` (a revision is a new review with a new id), so the key never has to
    // carry the status.
    const decisionDedupe = {
      dedupeKey: `review-decision:${id}`,
      entity: { type: 'review', id },
    };
    const reviewerEmail = existing.reviewerId
      ? emailByReviewerId.get(existing.reviewerId)
      : undefined;
    c.executionCtx.waitUntil(
      approve
        ? sendReviewApprovedEmail(c, {
            to: reviewerEmail,
            productName: existing.product.name,
            productSlug: existing.product.slug,
            ...decisionDedupe,
          })
        : sendReviewRejectedEmail(c, {
            to: reviewerEmail,
            productName: existing.product.name,
            reason: rejectionReason ?? '',
            ...decisionDedupe,
          }),
    );

    const repeatOffender = await computeRepeatOffenderPrompt(
      db,
      approve ? null : existing.reviewerId,
      emailByReviewerId,
    );

    const body: ModerateReviewResponse = {
      review: toAdminReview(moderatedRow, emailByReviewerId),
      repeat_offender: repeatOffender,
    };

    validateResponseInDev(c.env, () => {
      ModerateReviewResponseSchema.parse(body);
    });

    return json(body);
  };
}

/**
 * `approved → removed` (AECI-1643). Called once the state gate has passed. One
 * batch: the guarded UPDATE, the sentinel, the `review.removed` audit row, the
 * workflow instance moved to `removed`, and the transition. A lost race rolls the
 * whole batch back and answers `409 REVIEW_ALREADY_MODERATED`.
 *
 * After commit: recompute the product's counts (the review stops counting), purge
 * `product:{slug}`, forward the audit batch, then email the reviewer the reason
 * (AECI-2331). The email is fire-and-forget and fails open: a failed send never
 * undoes the removal. A review with no reviewer (account deleted) or no address on
 * file is a `skipped` send. No vendor email.
 */
async function removeReview(
  c: AdminContext,
  db: Db,
  existing: RawAdminReviewRow,
  reason: string,
  seams: { fetchEmails: FetchReviewerEmails; recompute: RecomputeFn },
): Promise<Response> {
  const session = c.get('auth');
  const { userId } = session;
  const { id } = existing;
  const removedAt = new Date().toISOString();
  const removalReason = reason.trim();
  const { to, purges } = REVIEW_DECISIONS.remove;
  const from = 'approved';

  const existingWf = await db.query.workflowInstances.findFirst({
    columns: { id: true },
    where: and(
      eq(workflowInstances.workflowType, 'review_moderation'),
      eq(workflowInstances.entityId, id),
    ),
  });
  const workflowId = existingWf?.id ?? crypto.randomUUID();

  const metadata = {
    source: 'admin-moderation',
    product_id: existing.product.id,
    removal_reason: removalReason,
  };
  const auditEntry: AuditLogEntry = {
    actorId: userId,
    actorType: auditActorType(session),
    action: 'review.removed',
    entityType: 'review',
    entityId: id,
    productId: existing.product.id,
    metadata,
  };
  const workflowEntry: WorkflowTransitionEntry = {
    workflowId,
    fromState: from,
    toState: to,
    actorId: userId,
    reason: removalReason,
    metadata,
  };

  const stmts: BatchStmt[] = [
    db
      .update(reviews)
      .set({ status: to, removedAt, removalReason })
      .where(and(eq(reviews.id, id), eq(reviews.status, from))),
    // Directly after the UPDATE: `changes()` must read the guarded write.
    reviewStillInStateSentinel(db),
    auditInsert(db, auditEntry),
    // The instance completed on approve; only its state moves. `final_outcome` keeps
    // `approved`, because its CHECK has no `removed` and the transition records the
    // removal. A review that predates the AECI-210 retrofit gets a closed instance.
    existingWf
      ? db
          .update(workflowInstances)
          .set({ currentState: to })
          .where(eq(workflowInstances.id, workflowId))
      : db.insert(workflowInstances).values({
          id: workflowId,
          workflowType: 'review_moderation',
          entityId: id,
          currentState: to,
          completedAt: removedAt,
        }),
    workflowTransitionInsert(db, workflowEntry),
  ];
  try {
    await runBatch(db, stmts as BatchTuple);
  } catch (error) {
    if (!isReviewRaceError(error)) throw error;
    emitModeration(c, 'remove', 'invalid_state');
    throw new ApiError(
      409,
      ApiErrorCode.REVIEW_ALREADY_MODERATED,
      'Another moderator changed this review first. Nothing was changed.',
    );
  }

  if (purges) {
    await seams.recompute(db, [existing.product.id]);
  }
  emitModeration(c, 'remove', 'ok');
  if (purges && c.env.CACHE_PURGE_QUEUE) {
    c.executionCtx.waitUntil(purgeProductTag(c, existing.product.slug));
  }
  forwardAuditBatch(c, [auditEntry], [workflowEntry]);

  const emailByReviewerId = await seams.fetchEmails(
    c.env,
    existing.reviewerId ? [existing.reviewerId] : [],
  );
  // AECI-2331: the reviewer's removal email. Its own key: the approve email already
  // holds `review-decision:{id}`.
  c.executionCtx.waitUntil(
    sendReviewRemovedEmail(c, {
      to: existing.reviewerId ? emailByReviewerId.get(existing.reviewerId) : undefined,
      productName: existing.product.name,
      reviewTitle: existing.title,
      reason: removalReason,
      dedupeKey: reviewRemovedKey(id),
      entity: { type: 'review', id },
    }),
  );
  const body: ModerateReviewResponse = {
    review: toAdminReview({ ...existing, status: to, removedAt, removalReason }, emailByReviewerId),
    repeat_offender: null,
  };
  validateResponseInDev(c.env, () => {
    ModerateReviewResponseSchema.parse(body);
  });
  return json(body);
}

/**
 * `pending | approved → withdrawn` (AECI-2339, ruling 83). The reviewer asked
 * support, and an operator records the request here. Called once the state gate
 * has passed. `note` is the operator's record of the request (the support ticket):
 * it is stored in `withdrawal_note`, audited, and never shown to the reviewer.
 *
 * One batch: the UPDATE guarded on the state just read, the sentinel, the
 * `review.withdrawn` audit row, the workflow instance moved to `withdrawn`, the
 * transition. For a published review the same batch also:
 *
 *   - recomputes the product's review count and averages, so nothing that can
 *     fail is left between the commit and the purge (a post-commit recompute that
 *     threw stranded a withdrawn review in the cache, and a retry was refused);
 *   - rejects the review's pending updates and pending vendor replies with
 *     {@link WITHDRAWN_REVIEW_REJECTION_REASON}, using the manual reject's
 *     builders, so none can later be approved and announced as published. Each
 *     reply's vendor gets the reject's portal notice. The reviewer gets no update
 *     email: the withdrawal confirmation covers it;
 *   - ends on a sentinel that fails if any pending update or reply is left, so one
 *     submitted between the read and the batch cannot slip through;
 *   - writes one `portal-review-withdrawn` feed row per vendor that has claimed
 *     the product.
 *
 * A lost race anywhere rolls the whole batch back and answers
 * `409 REVIEW_ALREADY_MODERATED`. After commit: purge `product:{slug}` (published
 * only), forward the audit batch, and email the reviewer a confirmation
 * (`review-withdrawn`), which fails open like the removal email.
 */
async function withdrawReview(
  c: AdminContext,
  db: Db,
  existing: RawAdminReviewRow,
  note: string,
  seams: { fetchEmails: FetchReviewerEmails },
): Promise<Response> {
  const session = c.get('auth');
  const { userId } = session;
  const { id } = existing;
  const withdrawnAt = new Date().toISOString();
  const withdrawalNote = note.trim();
  const from = existing.status as ReviewStatus;
  const { to } = REVIEW_DECISIONS.withdraw;
  const wasPublished = from === 'approved';
  const actor = { actorId: userId, actorType: auditActorType(session) };

  const existingWf = await db.query.workflowInstances.findFirst({
    columns: { id: true },
    where: and(
      eq(workflowInstances.workflowType, 'review_moderation'),
      eq(workflowInstances.entityId, id),
    ),
  });
  const workflowId = existingWf?.id ?? crypto.randomUUID();

  // Only a published review was ever shown to the product's vendors, and only a
  // published review can carry updates or replies.
  const owners = wasPublished ? await loadReviewOwners(db, existing.product.id) : [];
  const pendingUpdates = wasPublished
    ? await db
        .select({ id: reviewUpdates.id })
        .from(reviewUpdates)
        .where(and(eq(reviewUpdates.reviewId, id), eq(reviewUpdates.status, 'pending')))
        .orderBy(asc(reviewUpdates.id))
    : [];
  const pendingReplies = wasPublished ? await loadReviewPendingReplies(db, id) : [];
  const closeChildren: ModerationBatch = { stmts: [], audits: [], transitions: [] };
  const childCtx = {
    actor,
    source: WITHDRAW_SOURCE,
    extraMetadata: { review_withdrawn: true },
  };
  for (const update of pendingUpdates) {
    const batch = reviewUpdateDecisionStatements(db, {
      ...childCtx,
      updateId: update.id,
      decision: { action: 'reject', reason: WITHDRAWN_REVIEW_REJECTION_REASON },
      reviewId: id,
      productId: existing.product.id,
      now: withdrawnAt,
    });
    closeChildren.stmts.push(...batch.stmts);
    closeChildren.audits.push(...batch.audits);
  }
  const replies = await rejectRepliesStatements(db, pendingReplies, {
    ...childCtx,
    now: withdrawnAt,
    reason: WITHDRAWN_REVIEW_REJECTION_REASON,
  });
  closeChildren.stmts.push(...replies.stmts);
  closeChildren.audits.push(...replies.audits);
  const notifications = reviewWithdrawnNotifications(actor, owners, {
    id,
    title: existing.title,
    product: existing.product,
  });

  const metadata = {
    source: 'admin-moderation',
    product_id: existing.product.id,
    from_status: from,
    withdrawal_note: withdrawalNote,
  };
  const auditEntry: AuditLogEntry = {
    ...actor,
    action: 'review.withdrawn',
    entityType: 'review',
    entityId: id,
    productId: existing.product.id,
    metadata,
  };
  const workflowEntry: WorkflowTransitionEntry = {
    workflowId,
    fromState: from,
    toState: to,
    actorId: userId,
    reason: withdrawalNote,
    metadata,
  };

  const stmts: BatchStmt[] = [
    db
      .update(reviews)
      .set({ status: to, withdrawnAt, withdrawalNote })
      .where(and(eq(reviews.id, id), eq(reviews.status, from))),
    // Directly after the UPDATE: `changes()` must read the guarded write.
    reviewStillInStateSentinel(db),
    auditInsert(db, auditEntry),
    // A published review's instance completed on approve: only its state moves, and
    // `final_outcome` keeps `approved`, as on a removal. A pending review's instance
    // was still open: it completes now as `cancelled`, the closest outcome its CHECK
    // admits. A review that predates the AECI-210 retrofit gets a closed instance.
    existingWf
      ? db
          .update(workflowInstances)
          .set(
            wasPublished
              ? { currentState: to }
              : { currentState: to, completedAt: withdrawnAt, finalOutcome: 'cancelled' },
          )
          .where(eq(workflowInstances.id, workflowId))
      : db.insert(workflowInstances).values({
          id: workflowId,
          workflowType: 'review_moderation',
          entityId: id,
          currentState: to,
          completedAt: withdrawnAt,
          ...(wasPublished ? {} : { finalOutcome: 'cancelled' }),
        }),
    workflowTransitionInsert(db, workflowEntry),
    ...notifications.map((entry) => auditInsert(db, entry)),
    ...(wasPublished
      ? [
          ...closeChildren.stmts,
          noPendingChildrenSentinel(db, id),
          productReviewCountsRecomputeStmt(db, existing.product.id),
        ]
      : []),
  ];
  try {
    await runBatch(db, stmts as BatchTuple);
  } catch (error) {
    // Every sentinel in the batch raises "malformed JSON": the review's, a child's,
    // and the no-pending-children guard. Each means another write moved first.
    if (!isReviewRaceError(error)) throw error;
    emitModeration(c, 'withdraw', 'invalid_state');
    throw new ApiError(
      409,
      ApiErrorCode.REVIEW_ALREADY_MODERATED,
      'Another moderator changed this review first. Nothing was changed.',
    );
  }

  emitModeration(c, 'withdraw', 'ok');
  if (wasPublished && c.env.CACHE_PURGE_QUEUE) {
    c.executionCtx.waitUntil(purgeProductTag(c, existing.product.slug));
  }
  forwardAuditBatch(c, [auditEntry, ...notifications, ...closeChildren.audits], [workflowEntry]);

  const emailByReviewerId = await seams.fetchEmails(
    c.env,
    existing.reviewerId ? [existing.reviewerId] : [],
  );
  c.executionCtx.waitUntil(
    sendReviewWithdrawnEmail(c, {
      to: existing.reviewerId ? emailByReviewerId.get(existing.reviewerId) : undefined,
      productName: existing.product.name,
      reviewTitle: existing.title,
      wasPublished,
      dedupeKey: reviewWithdrawnKey(id),
      entity: { type: 'review', id },
    }),
  );
  const body: ModerateReviewResponse = {
    review: toAdminReview(
      { ...existing, status: to, withdrawnAt, withdrawalNote },
      emailByReviewerId,
    ),
    repeat_offender: null,
  };
  validateResponseInDev(c.env, () => {
    ModerateReviewResponseSchema.parse(body);
  });
  return json(body);
}

/** `audit_log.metadata.source` on each pending child a withdrawal rejects. */
const WITHDRAW_SOURCE = 'admin-withdraw';

/**
 * The withdrawal batch's last guard (AECI-2339): raises when the review still has a
 * pending update or a pending reply after the rejects above it. One submitted after
 * the handler's read would otherwise stay approvable on a withdrawn review. Same
 * "malformed JSON" failure as every other sentinel in the batch.
 */
function noPendingChildrenSentinel(db: Db, reviewId: string) {
  return db
    .select({
      guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${reviewUpdates} WHERE ${reviewUpdates.reviewId} = ${reviewId} AND ${reviewUpdates.status} = 'pending') OR EXISTS (SELECT 1 FROM ${reviewResponses} WHERE ${reviewResponses.reviewId} = ${reviewId} AND ${reviewResponses.status} = 'pending') THEN json('review-children-pending') END`,
    })
    .from(ONE_ROW);
}

/** AECI-218 repeat-offender prompt: reject-only, identified reviewers, ≥ threshold
 *  total rejected. Best-effort — a count failure degrades to no prompt (the
 *  moderation already committed). */
async function computeRepeatOffenderPrompt(
  db: Db,
  reviewerId: string | null,
  emailByReviewerId: ReadonlyMap<string, string>,
): Promise<RepeatOffenderPrompt | null> {
  if (!reviewerId) return null;
  let rejectedCount: number;
  try {
    const [row] = await db
      .select({ value: count() })
      .from(reviews)
      .where(and(eq(reviews.reviewerId, reviewerId), eq(reviews.status, 'rejected')));
    rejectedCount = row?.value ?? 0;
  } catch (error) {
    console.warn('admin-reviews: repeat-offender count failed', error);
    return null;
  }
  if (rejectedCount < REPEAT_OFFENDER_THRESHOLD) return null;
  return {
    reviewer_id: reviewerId,
    reviewer_email: emailByReviewerId.get(reviewerId) ?? null,
    rejected_count: rejectedCount,
  };
}

// The sentinel moved to `lib/review-moderation.ts` (AECI-1949). Re-exported so
// existing importers keep working.
export { isReviewRaceError, reviewStillInStateSentinel };
