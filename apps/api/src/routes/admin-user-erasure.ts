/**
 * `POST /api/admin/users/:id/erase` (AECI-2356) — an operator erasure of a banned
 * account, behind `requireAdmin()` and `rateLimit('write')`.
 *
 * A banned person cannot delete their own account: `requireAuth()` answers 403 to
 * a banned session, so `DELETE /api/account` never runs for them. The Privacy
 * Policy's "Deletion" section still promises deletion on request to everyone.
 * Chris ruled on 2026-12-03 that the person emails support and an operator erases
 * the account from `/admin/users/:id`. A banned person does not delete their own.
 *
 * ── THE SAME ERASURE, NOT A COPY ─────────────────────────────────────────────
 * The handler calls `runAccountErasure` (`routes/account.ts`), the code
 * `DELETE /api/account` runs: the same statements, the same seat-race retry, the
 * same production-only auth-user delete and its metric, the same confirmation
 * email. Only the attribution differs. The `account.deleted` row names the admin
 * as actor and carries `operator_run: true` and the request note.
 *
 * ── SCOPE: BANNED ACCOUNTS ONLY ──────────────────────────────────────────────
 * Chris's ruling names banned accounts. An active person deletes from `/account`,
 * so an unbanned target is refused with 422. An admin, and the acting admin, are
 * refused with 403, as the ban refuses them.
 *
 * ── THE BAN RECORD ───────────────────────────────────────────────────────────
 * `banned_at` and `ban_reason` sit on the `profiles` row and go with it. The
 * `reviewer_ban` workflow instance has no FK and would keep reading `banned` for a
 * profile that no longer exists, so the batch closes it as `erased` and writes one
 * `banned → erased` transition. Past `reviewer.banned` audit rows stay, as every
 * audit row does on any erasure.
 *
 * ── THE ADDRESS ──────────────────────────────────────────────────────────────
 * Self-deletion takes the address from the session. Here it comes from one
 * GoTrue by-id read. When the seam cannot answer, the erasure is refused with 503
 * and nothing is written: running without the address would silently skip the
 * address-matched statements (billing email, pending confirmations, found-via
 * text). An account with no `auth.users` row, or one with no email, is refused
 * with 422 for the same reason: the erasure would report success with those rows
 * left behind, and the profile a retry needs would be gone.
 *
 * ── A LEGAL HOLD DOES NOT BLOCK IT ───────────────────────────────────────────
 * Ruling 45: a reviewer's own deletion is never blocked or delayed by a hold. This
 * action behaves the same and reads no hold. The operator checks holds first and
 * exports the record, per `docs/runbooks/account-requests.md`.
 */

import { AdminEraseUserSchema, ApiErrorCode, type AdminEraseUserResponse } from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import type { WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, eq, sql } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb, type Db } from '../db/client';
import { profiles, termsAcceptances, workflowInstances } from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { workflowTransitionInsert, type BatchStmt } from '../lib/audit';
import { auditActorType, type AuthzVariables } from '../lib/authz';
import { writeDb, type DbFactory } from '../lib/handler-utils';
import { ONE_ROW } from '../lib/integration-claims';
import {
  deleteAuthUser as deleteAuthUserDefault,
  fetchAuthUserRecords,
  type FetchAuthRecords,
} from '../lib/supabase-admin';
import { submitCount } from '../posthog';
import { runAccountErasure } from './account';

type AdminContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

/** The batch's first statement aborts with this when the target changed. */
const ERASURE_TARGET_CHANGED_TOKEN = 'account-erasure-target-changed';

/** The `reviewer_ban` workflow state an erasure closes the ban in. */
export const BAN_ERASED_STATE = 'erased';

type Outcome =
  | 'ok'
  | 'not_found'
  | 'forbidden'
  | 'invalid_state'
  | 'auth_unavailable'
  | 'address_unknown';

function emitErase(c: AdminContext, outcome: Outcome): void {
  submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.admin.account_erasure', 1, [
    `outcome:${outcome}`,
  ]);
}

interface ErasureTarget {
  id: string;
  role: string;
  bannedAt: string | null;
}

/**
 * Why this target may not be erased by an operator, as the error to answer, or
 * `null` when it may. Checked before the batch and again after a batch abort, so
 * a lost race answers with what is true now.
 */
function refusal(
  c: AdminContext,
  target: ErasureTarget | undefined,
  id: string,
  actorId: string,
): ApiError | null {
  if (!target) {
    emitErase(c, 'not_found');
    return notFoundError('profile', { id });
  }
  if (target.id === actorId || target.role === 'admin') {
    emitErase(c, 'forbidden');
    return new ApiError(
      403,
      ApiErrorCode.FORBIDDEN,
      target.id === actorId
        ? 'You cannot erase your own account here.'
        : 'Admin accounts cannot be erased here.',
    );
  }
  if (target.bannedAt === null) {
    emitErase(c, 'invalid_state');
    return new ApiError(
      422,
      ApiErrorCode.INVALID_STATE_TRANSITION,
      'Only a banned account can be erased here. An active account is deleted by its owner from the account page.',
    );
  }
  return null;
}

async function readTarget(db: Db, id: string): Promise<ErasureTarget | undefined> {
  return db.query.profiles.findFirst({
    columns: { id: true, role: true, bannedAt: true },
    where: eq(profiles.id, id),
  });
}

/**
 * Aborts the batch unless the target still exists, is still banned and is not an
 * admin. It goes first, so a reinstate, a role change or a second erasure between
 * the read and the batch rolls back everything. `json()` of a non-JSON string is
 * the repo's abort (`seatRaceSentinels`), so the caller re-reads to classify it.
 */
function targetGuard(db: Db, id: string): BatchStmt {
  const still = sql`EXISTS (SELECT 1 FROM ${profiles} WHERE ${profiles.id} = ${id} AND ${profiles.bannedAt} IS NOT NULL AND ${profiles.role} <> 'admin')`;
  return db
    .select({ guard: sql`CASE WHEN NOT ${still} THEN json(${ERASURE_TARGET_CHANGED_TOKEN}) END` })
    .from(ONE_ROW);
}

export function createAdminEraseUserHandler(
  dbFor: DbFactory = getDb,
  fetchRecords: FetchAuthRecords = fetchAuthUserRecords,
  deleteAuthUser: typeof deleteAuthUserDefault = deleteAuthUserDefault,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const actorId = session.userId;
    const id = c.req.param('id');
    if (!id) {
      throw new ApiError(400, ApiErrorCode.VALIDATION_FAILED, 'Missing user id', {
        field: 'id',
      });
    }

    // A cross-site form can post `text/plain` with the session cookie and no CORS
    // preflight, and `c.req.json()` would parse it. This write cannot be undone, so
    // it takes JSON only: a browser sends that cross-site only after a preflight
    // this API never grants. The admin SPA's HttpClient sends JSON.
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      throw new ApiError(
        400,
        ApiErrorCode.MALFORMED_REQUEST,
        'This request must be sent as application/json.',
      );
    }
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
    }
    const { note, email: enteredEmail } = AdminEraseUserSchema.parse(raw);

    const { db } = writeDb(c, dbFor);
    const refused = refusal(c, await readTarget(db, id), id, actorId);
    if (refused) throw refused;

    // The address for the address-matched statements and the confirmation. A seam
    // that cannot answer refuses the erasure: a partial erasure is worse than none.
    const lookup = await fetchRecords(c.env, [id]);
    if (!lookup.available) {
      emitErase(c, 'auth_unavailable');
      throw new ApiError(
        503,
        ApiErrorCode.DEPENDENCY_FAILURE,
        'The account service cannot be read, so the address on this account is unknown. Nothing was erased. Try again later.',
      );
    }
    // No sign-in record, or one with no address. Erasing without the address would
    // skip the billing email, the pending confirmations and the found-via text that
    // match it, report success, and delete the profile a retry would need. So the
    // operator may enter the address the person wrote from, under the runbook's
    // written procedure, and it is used only if the account recorded it at a
    // sign-in (`terms_acceptances.email`). Otherwise refuse. GoTrue's address, when
    // it has one, always wins and an entered one is ignored.
    const authEmail = lookup.records.get(id)?.email ?? undefined;
    let email = authEmail;
    let addressSource: 'auth' | 'operator' = 'auth';
    if (!authEmail) {
      const recorded = enteredEmail
        ? await db
            .select({ id: termsAcceptances.id })
            .from(termsAcceptances)
            .where(
              and(
                eq(termsAcceptances.profileId, id),
                sql`lower(trim(${termsAcceptances.email})) = ${enteredEmail}`,
              ),
            )
            .limit(1)
        : [];
      if (recorded.length === 0) {
        emitErase(c, 'address_unknown');
        throw new ApiError(
          422,
          ApiErrorCode.ERASURE_ADDRESS_UNKNOWN,
          enteredEmail
            ? 'That address is not one this account signed in with, so it cannot be used. Nothing was erased.'
            : 'This account has no sign-in record with an email address. Enter the address the person signed in with. Nothing was erased.',
        );
      }
      email = enteredEmail;
      addressSource = 'operator';
    }

    const actorType = auditActorType(session);
    const auditEntry: AuditLogEntry = {
      // The admin is a different profile, so the NO ACTION FK holds. The guard
      // above refuses the admin's own account.
      actorId,
      actorType,
      action: 'account.deleted',
      entityType: 'profile',
      entityId: id,
      metadata: {
        source: 'admin',
        initiated_by_self: false,
        operator_run: true,
        request_note: note,
        // Where the address-matched statements' address came from. Never the address.
        address_source: addressSource,
      },
    };

    // Close the ban: the `reviewer_ban` instance (no FK) would otherwise read
    // `banned` for a profile that no longer exists. A ban written before the
    // workflow row existed has no instance, and then there is nothing to close.
    const banWorkflow = await db.query.workflowInstances.findFirst({
      columns: { id: true, currentState: true },
      where: and(
        eq(workflowInstances.workflowType, 'reviewer_ban'),
        eq(workflowInstances.entityId, id),
      ),
    });
    const now = new Date().toISOString();
    const banTransition: WorkflowTransitionEntry | null = banWorkflow
      ? {
          workflowId: banWorkflow.id,
          fromState: banWorkflow.currentState,
          toState: BAN_ERASED_STATE,
          actorId,
          reason: null,
          metadata: { source: 'admin', operator_run: true },
        }
      : null;

    const authOutcome = await runAccountErasure(c, db, deleteAuthUser, {
      userId: id,
      email,
      auditEntry,
      actor: { id: actorId, type: actorType },
      source: 'admin',
      leadStmts: (tx) => [targetGuard(tx, id)],
      tailStmts: (tx) =>
        banWorkflow && banTransition
          ? [
              tx
                .update(workflowInstances)
                .set({
                  currentState: BAN_ERASED_STATE,
                  completedAt: now,
                  finalOutcome: 'completed',
                })
                .where(eq(workflowInstances.id, banWorkflow.id)),
              workflowTransitionInsert(tx, banTransition),
            ]
          : [],
      tailTransitions: banTransition ? [banTransition] : [],
      onBatchError: async (error) => {
        // Any abort: if the target no longer qualifies, say what is true now.
        // Otherwise the error is the seat race's or a real failure. A failed
        // re-read must not hide the batch's own error.
        let current: ErasureTarget | undefined;
        try {
          current = await readTarget(db, id);
        } catch {
          throw error;
        }
        const again = refusal(c, current, id, actorId);
        if (again) throw again;
      },
    });

    emitErase(c, 'ok');
    const body: AdminEraseUserResponse = { erased: true, auth_delete: authOutcome };
    return json(body);
  };
}
