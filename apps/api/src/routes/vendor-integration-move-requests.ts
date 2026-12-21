/**
 * The request to AECi for a move the caller cannot make (AECI-2449 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8) — Drizzle/D1.
 *
 *   POST /api/vendor/integrations/:id/move-requests   { from_product_id, to_product_id, note? }
 *   POST /api/vendor/move-requests/:id/withdraw
 *   GET  /api/vendor/move-requests                     the vendor's own, for Messages
 *
 * ── THE GATE ────────────────────────────────────────────────────────────────
 * Each write: `requireVendor()` → `rateLimit('write')` → the handler. A seat is the
 * whole gate, as for the move. The list is a read: `requireVendor()` only.
 *
 * ── THE SUBMIT'S REFUSALS, IN ORDER ─────────────────────────────────────────
 *  1. The body: `400` (`.strict()`, so a `reason_code` in the body is refused).
 *  2. The status check (`checkIntegrationMove`), the function the pre-check and the move
 *     call: its `404`s and its `400`.
 *  3. A lane 5 stop, with the move's own code (`laneRefusal`): `409 INTEGRATION_RETIRED`,
 *     `409 INTEGRATION_VETOED`, `409 INTEGRATION_MOVE_DUPLICATE`.
 *  4. Lane 1 or 2: `409 INTEGRATION_MOVE_NOT_NEEDED`, the caller can move it itself. One
 *     exception: a Sync Service owner that no longer lists its connector as a Sync
 *     Service. The move refuses it with "ask AEC Integrations" (`403
 *     INTEGRATION_CONNECTOR_POWERED`, AECI-2448), so its request is accepted with the
 *     reason `connector_delivered`.
 *  5. A second open request by the same vendor on the row: `409
 *     INTEGRATION_MOVE_REQUEST_EXISTS`, backed by `integration_move_requests_open_key`.
 *
 * ── ONE BATCH ───────────────────────────────────────────────────────────────
 * The workflow instance, the insert, a sentinel that the row is still live (a retire
 * that committed first would otherwise leave an open request its close missed), the
 * `open` transition, the `integration.move_request.submitted` audit row, and on a
 * `not_owner` request on a claimed row one notice to the owner. The notice names the two
 * products and the asking company, never the note.
 *
 * ── AFTER COMMIT ────────────────────────────────────────────────────────────
 * The audit forward and the `contest-submitted-alert` email to `SUPPORT_EMAIL`, as an
 * AECi-routed contest sends (§11b.8). Nothing public changes, so nothing is purged.
 */

import {
  ApiErrorCode,
  CreateIntegrationMoveRequestSchema,
  IntegrationMoveRequestResponseSchema,
  isSyncService,
  ListVendorIntegrationMoveRequestsResponseSchema,
  type IntegrationMoveRequestReason,
  type IntegrationMoveRequestResponse,
  type ListVendorIntegrationMoveRequestsResponse,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import type { WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, asc, desc, eq } from 'drizzle-orm';

import { getDb, type Db } from '../db/client';
import { integrationMoveRequests, vendors, workflowInstances } from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { logToPosthog } from '../posthog';
import { json } from '../http';
import {
  auditInsert,
  workflowTransitionInsert,
  type BatchStmt,
  type BatchTuple,
} from '../lib/audit';
import { auditActorType } from '../lib/authz';
import { sendMoveRequestSubmittedNotification } from '../lib/email';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import {
  checkIntegrationMove,
  toMoveCheckResponse,
  type IntegrationMoveCheck,
} from '../lib/integration-move';
import {
  isMoveRequestRaceError,
  MOVE_REQUEST_ACTION,
  MOVE_REQUEST_ENTITY_TYPE,
  MOVE_REQUEST_WORKFLOW_TYPE,
  moveRequestCloseStmts,
  moveRequestNotice,
  moveRequestRowLiveSentinel,
  toVendorMoveRequests,
  type MoveRequestRow,
} from '../lib/integration-move-requests';
import { callerConnectorProduct } from '../lib/sync-service-pair-create';
import { laneRefusal } from './vendor-integration-move';
import {
  afterVendorWrite,
  AUDIT_SOURCE,
  parseJsonBody,
  sessionVendorId,
  stampCauseProductPlan,
  vendorAuditEntry,
  type VendorContext,
} from './vendor-shared';
import { runBatch } from '../db/batch';

/** The most requests the Messages read returns, newest first. */
export const VENDOR_MOVE_REQUEST_LIST_LIMIT = 100;

function param(c: VendorContext, name: string): string {
  const value = c.req.param(name);
  if (!value) throw new ApiError(400, 'VALIDATION_FAILED', `Missing ${name}`, { field: name });
  return value;
}

function requestExists(existingId: string | null): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.INTEGRATION_MOVE_REQUEST_EXISTS,
    'Your company already has an open request to move this integration. Withdraw it before you send another.',
    { details: { request_id: existingId } },
  );
}

async function openRequestOf(
  db: Db,
  vendorId: string,
  integrationId: string,
): Promise<MoveRequestRow | undefined> {
  return db.query.integrationMoveRequests.findFirst({
    where: and(
      eq(integrationMoveRequests.vendorId, vendorId),
      eq(integrationMoveRequests.integrationId, integrationId),
      eq(integrationMoveRequests.status, 'open'),
    ),
  });
}

/**
 * The request's reason, from the status check, or the refusal. Lane 5 refuses with the
 * move's own code. Lane 1 and 2 refuse as not needed, except a Sync Service owner the
 * move itself sends to AECi (module header, step 4).
 */
async function requestReason(
  db: Db,
  vendorId: string,
  check: IntegrationMoveCheck,
): Promise<IntegrationMoveRequestReason> {
  if (check.lane === 5) {
    // `laneRefusal` answers every lane 5 reason; the expected lane does not matter here.
    throw laneRefusal(check, 1)!;
  }
  if (
    check.reason === 'company_change' ||
    check.reason === 'connector_delivered' ||
    check.reason === 'not_owner'
  ) {
    return check.reason;
  }
  if (check.delivery === 'sync_service' && check.row.connectorProductId) {
    const connector = await callerConnectorProduct(db, check.row.connectorProductId, vendorId);
    if (!connector || !isSyncService(connector.productRole, connector.connectorKind)) {
      return 'connector_delivered';
    }
  }
  throw new ApiError(
    409,
    ApiErrorCode.INTEGRATION_MOVE_NOT_NEEDED,
    'Your company can move this integration itself. Use Change product on the integration.',
    { details: toMoveCheckResponse(check) },
  );
}

async function echo(c: VendorContext, db: Db, id: string, status: number): Promise<Response> {
  const row = await db.query.integrationMoveRequests.findFirst({
    where: eq(integrationMoveRequests.id, id),
  });
  if (!row) throw notFoundError('move_request', { id });
  const [request] = await toVendorMoveRequests(db, [row]);
  const body: IntegrationMoveRequestResponse = { request: request! };
  validateResponseInDev(c.env, () => IntegrationMoveRequestResponseSchema.parse(body));
  return json(body, { status });
}

/** `POST /api/vendor/integrations/:id/move-requests`. 201 with the request. */
export function createSubmitMoveRequestHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const integrationId = param(c, 'id');
    const { db } = writeDb(c, dbFor);

    // 1. Shape.
    const body = await parseJsonBody(c, CreateIntegrationMoveRequestSchema);
    const proposal = { fromProductId: body.from_product_id, toProductId: body.to_product_id };
    const caller = { kind: 'vendor' as const, vendorId };

    // 2-4. The status check, then the lane.
    const check = await checkIntegrationMove(db, caller, integrationId, proposal);
    const reasonCode = await requestReason(db, vendorId, check);
    const move = check.move!;
    const row = check.row;

    // 5. One open request per vendor and row.
    const existing = await openRequestOf(db, vendorId, row.id);
    if (existing) throw requestExists(existing.id);

    const requester = await db.query.vendors.findFirst({
      columns: { companyName: true },
      where: eq(vendors.id, vendorId),
    });
    if (!requester) throw notFoundError('vendor', { id: vendorId });

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const workflowId = crypto.randomUUID();
    const note = body.note ?? null;
    const actor = { actorId: session.userId, actorType: auditActorType(session) };
    const metadata = {
      source: AUDIT_SOURCE,
      vendorId,
      requestId: id,
      integrationId: row.id,
      anchor: row.anchor,
      reasonCode,
      fromProductId: move.fromProductId,
      toProductId: move.toProductId,
      ...(row.anchor === 'evidenced_pair' ? { connectorPowered: true } : {}),
    };
    const audit: AuditLogEntry = {
      ...actor,
      action: MOVE_REQUEST_ACTION.submitted,
      entityType: MOVE_REQUEST_ENTITY_TYPE,
      entityId: id,
      // The note stays on the request row. The audit row records only that there is one.
      afterState: {
        status: 'open',
        reason_code: reasonCode,
        from_product_id: move.fromProductId,
        to_product_id: move.toProductId,
        has_note: note !== null,
      },
      metadata,
    };
    // AECI-1376: the cause product is the caller's own endpoint, when it holds one.
    const holds = (ids: readonly string[]) => ids.includes(vendorId);
    stampCauseProductPlan(
      c,
      audit,
      holds(move.fromHolderIds)
        ? move.fromProductId
        : holds(move.unchangedHolderIds)
          ? move.unchangedProductId
          : null,
    );
    const transition: WorkflowTransitionEntry = {
      workflowId,
      fromState: null,
      toState: 'open',
      actorId: session.userId,
      reason: 'move request submitted',
      metadata,
    };
    const fromProduct = move.changedSlot === 'a' ? check.productA : check.productB;
    const unchangedProduct = move.changedSlot === 'a' ? check.productB : check.productA;
    const pairSlugs = [check.productA.slug, check.productB.slug] as const;

    // §4.9.8: a `not_owner` request on a claimed row tells the owner. Never the note.
    const notices: AuditLogEntry[] =
      reasonCode === 'not_owner' && row.claimedAt !== null && row.builtByVendorId !== null
        ? [
            moveRequestNotice('portal-move-request-submitted', actor, {
              vendorId: row.builtByVendorId,
              event: 'submitted',
              requestId: id,
              integrationId: row.id,
              anchor: row.anchor,
              integrationName: row.name,
              fromProduct,
              toProduct: move.toProduct,
              requesterName: requester.companyName,
              pairSlugs,
              source: AUDIT_SOURCE,
            }),
          ]
        : [];

    const stmts: BatchStmt[] = [
      // The instance first: the request's `workflow_id` FK points at it.
      db.insert(workflowInstances).values({
        id: workflowId,
        workflowType: MOVE_REQUEST_WORKFLOW_TYPE,
        entityId: id,
        currentState: 'open',
        initiatedBy: session.userId,
        initiatedAt: now,
      }),
      db.insert(integrationMoveRequests).values({
        id,
        integrationId: row.id,
        vendorId,
        profileId: session.userId,
        fromProductId: move.fromProductId,
        toProductId: move.toProductId,
        reasonCode,
        note,
        status: 'open',
        workflowId,
        createdAt: now,
        updatedAt: now,
      }),
      moveRequestRowLiveSentinel(db, row.anchor, row.id),
      workflowTransitionInsert(db, transition),
      auditInsert(db, vendorAuditEntry(c, audit)),
      // `vendorAuditEntry` passes a notice through: its builder set the recipient.
      ...notices.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))),
    ];
    try {
      await runBatch(db, stmts as BatchTuple);
    } catch (error) {
      const race = isMoveRequestRaceError(error);
      if (race === 'duplicate') {
        throw requestExists((await openRequestOf(db, vendorId, row.id))?.id ?? null);
      }
      if (race !== 'race') throw error;
      // Nothing was written. Answer what the check says now.
      const again = await checkIntegrationMove(db, caller, integrationId, proposal);
      await requestReason(db, vendorId, again);
      throw new ApiError(
        409,
        ApiErrorCode.INTEGRATION_CHANGED_WHILE_SAVING,
        'This integration changed while your request was being sent. Reload and try again.',
        { details: toMoveCheckResponse(again) },
      );
    }

    // No tags: nothing public changed. The tail forwards the audit rows.
    afterVendorWrite(c, [], [audit, ...notices]);
    c.executionCtx.waitUntil(
      sendMoveRequestSubmittedNotification(c, {
        requestId: id,
        integrationName: row.name ?? `${check.productA.name} and ${check.productB.name}`,
        fromProductName: fromProduct.name,
        toProductName: move.toProduct.name,
        unchangedProductName: unchangedProduct.name,
        requesterVendorName: requester.companyName,
        reasonCode,
        note,
        pairSlugs,
      }).then(
        () => undefined,
        // The email resolves its own failures; a throw here is unexpected, so warn.
        (error: unknown) =>
          logToPosthog(c.executionCtx, c.env, c.req.raw, {
            level: 'warn',
            message: `Move request alert failed for ${id}`,
            outcome: error instanceof Error ? error.message : String(error),
          }),
      ),
    );

    return echo(c, db, id, 201);
  };
}

/** `POST /api/vendor/move-requests/:id/withdraw`. 200 with the request. */
export function createWithdrawMoveRequestHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const id = param(c, 'id');
    const { db } = writeDb(c, dbFor);

    // Another vendor's request answers the same 404 as an unknown id.
    const request = await db.query.integrationMoveRequests.findFirst({
      where: and(
        eq(integrationMoveRequests.id, id),
        eq(integrationMoveRequests.vendorId, vendorId),
      ),
    });
    if (!request) throw notFoundError('move_request', { id });
    const notOpen = () =>
      new ApiError(
        409,
        ApiErrorCode.INTEGRATION_MOVE_REQUEST_NOT_OPEN,
        'This request is no longer open, so it cannot be withdrawn.',
      );
    if (request.status !== 'open') throw notOpen();

    const now = new Date().toISOString();
    const close = moveRequestCloseStmts(db, {
      request,
      status: 'withdrawn',
      now,
      actor: { actorId: session.userId, actorType: auditActorType(session) },
      reason: 'move request withdrawn',
      metadata: { source: AUDIT_SOURCE, vendorId },
      stampEntry: (entry) => vendorAuditEntry(c, entry),
    });
    try {
      await runBatch(db, close.stmts as BatchTuple);
    } catch (error) {
      if (isMoveRequestRaceError(error) !== 'race') throw error;
      throw notOpen();
    }

    afterVendorWrite(c, [], close.audit);
    return echo(c, db, id, 200);
  };
}

/** `GET /api/vendor/move-requests`. Every seat of the vendor sees every request. */
export function createListVendorMoveRequestsHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const { db } = dbFor(c.env);
    const rows = await db
      .select()
      .from(integrationMoveRequests)
      .where(eq(integrationMoveRequests.vendorId, vendorId))
      // Newest first. `id` tiebreaks a `created_at` collision so the list is stable.
      .orderBy(desc(integrationMoveRequests.createdAt), asc(integrationMoveRequests.id))
      .limit(VENDOR_MOVE_REQUEST_LIST_LIMIT);
    const body: ListVendorIntegrationMoveRequestsResponse = {
      requests: await toVendorMoveRequests(db, rows),
    };
    validateResponseInDev(c.env, () => ListVendorIntegrationMoveRequestsResponseSchema.parse(body));
    return json(body);
  };
}
