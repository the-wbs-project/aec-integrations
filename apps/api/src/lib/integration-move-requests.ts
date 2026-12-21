/**
 * The request to AECi for a move the caller cannot make (AECI-2449 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8). The pieces every writer of
 * `integration_move_requests` shares:
 *
 *   - the vendor routes (`routes/vendor-integration-move-requests.ts`): submit,
 *     withdraw and the Messages read;
 *   - the two retire builders (`routes/integration-retire-write.ts`), which close every
 *     open request on the row in the retire batch, beside the contest closes;
 *   - the AECi decision routes (AECI-2452), which call
 *     {@link moveRequestCloseStmts} and {@link moveRequestDecisionNotice}.
 *
 * Every close writes its guarded UPDATE, a `changes() = 0` sentinel, the workflow
 * transition and the audit row in the caller's batch, so a lost race writes nothing.
 */

import {
  type IntegrationMoveAnchor,
  type IntegrationMoveProduct,
  type IntegrationMoveRequestEvent,
  type IntegrationMoveRequestReason,
  type IntegrationMoveRequestStatus,
  type VendorIntegrationMoveRequest,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import type { WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, eq, inArray, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { isUniqueViolation } from '../db/errors';
import {
  connectorEvidencedPairs,
  integrationMoveRequests,
  integrations,
  products,
} from '../db/schema';
import { auditInsert, workflowTransitionInsert, type BatchStmt } from './audit';
import { NOTIFICATION_SENT_ACTION } from './attestation-notify';
import { ONE_ROW } from './integration-claims';
import { pairPathFor } from './integration-contests';
import type { PortalNotificationId } from './notifications/registry';
import { moveRequestWorkflowStmts } from './workflow-restore';

export type MoveRequestRow = typeof integrationMoveRequests.$inferSelect;

/** `audit_log.entity_type` of every row about a request. */
export const MOVE_REQUEST_ENTITY_TYPE = 'integration_move_request';

/** `audit_log.action` for each step of a request. `moved` and `declined` are AECI-2452's. */
export const MOVE_REQUEST_ACTION = {
  submitted: 'integration.move_request.submitted',
  withdrawn: 'integration.move_request.withdrawn',
  closed: 'integration.move_request.closed',
  moved: 'integration.move_request.moved',
  declined: 'integration.move_request.declined',
} as const;

/** `metadata.kind` on the feed rows a request writes. */
export const MOVE_REQUEST_NOTIFICATION_KIND = 'integration_move_request';

/** The workflow type. The type list is a closed CHECK on `workflow_instances`, so a
 *  request reuses `correction_request`, as contests and reports do. */
export const MOVE_REQUEST_WORKFLOW_TYPE = 'correction_request';

/** The transition reason a retire writes on each request it closes. */
export const MOVE_REQUEST_RETIRE_REASON = 'integration retired';

/** The token every request sentinel raises. A caller's race test matches it. */
export const MOVE_REQUEST_RACE_TOKEN = 'integration-move-request-race';

/** `workflow_instances.final_outcome` for each terminal status (a CHECK on that table). */
const FINAL_OUTCOME: Record<Exclude<IntegrationMoveRequestStatus, 'open'>, string> = {
  moved: 'approved',
  declined: 'rejected',
  withdrawn: 'cancelled',
  closed: 'cancelled',
};

/** The registry ids a request notice may carry. */
export type MoveRequestPortalNotificationId = Extract<
  PortalNotificationId,
  'portal-move-request-submitted' | 'portal-move-request-moved' | 'portal-move-request-declined'
>;

/** What a `kind: 'integration_move_request'` feed row records. Every field is a
 *  snapshot taken when it was written. */
export interface MoveRequestNotificationMetadata {
  kind: typeof MOVE_REQUEST_NOTIFICATION_KIND;
  /** The registry entry (AECI-1199). */
  notificationId: MoveRequestPortalNotificationId;
  /** The RECIPIENT, which the feed filters on. */
  vendorId: string;
  event: IntegrationMoveRequestEvent;
  requestId: string;
  integrationId: string;
  anchor: IntegrationMoveAnchor;
  integrationName: string | null;
  fromProduct: IntegrationMoveProduct;
  toProduct: IntegrationMoveProduct;
  /** On `submitted`, the company that asked. */
  requesterName?: string | null;
  /** On `declined`, AECi's vendor-visible reason. */
  reason?: string | null;
  pairSlugs: readonly [string, string] | null;
  /** `vendor-portal` or `admin`. */
  source: string;
}

/**
 * One request notice: a `notification.sent` row addressed to `metadata.vendorId`. Push it
 * into the batch of the write it reports, after that write's guard. The `submitted`
 * notice never carries the note (§4.9.8).
 */
export function moveRequestNotice(
  notification: MoveRequestPortalNotificationId,
  actor: { actorId: string | null; actorType: AuditLogEntry['actorType'] },
  metadata: Omit<MoveRequestNotificationMetadata, 'kind' | 'notificationId'>,
): AuditLogEntry {
  return {
    actorId: actor.actorId,
    actorType: actor.actorType,
    action: NOTIFICATION_SENT_ACTION,
    entityType: MOVE_REQUEST_ENTITY_TYPE,
    entityId: metadata.requestId,
    vendorId: metadata.vendorId,
    metadata: { kind: MOVE_REQUEST_NOTIFICATION_KIND, notificationId: notification, ...metadata },
  };
}

/**
 * The decision notice AECI-2452 writes to the asking vendor: `moved`, or `declined`
 * with AECi's reason. A thin wrapper over {@link moveRequestNotice} that picks the
 * registry id from the event, so the decision route cannot pair them wrongly.
 */
export function moveRequestDecisionNotice(
  event: 'moved' | 'declined',
  actor: { actorId: string | null; actorType: AuditLogEntry['actorType'] },
  metadata: Omit<MoveRequestNotificationMetadata, 'kind' | 'notificationId' | 'event'>,
): AuditLogEntry {
  return moveRequestNotice(
    event === 'moved' ? 'portal-move-request-moved' : 'portal-move-request-declined',
    actor,
    {
      ...metadata,
      event,
      reason: event === 'declined' ? (metadata.reason ?? null) : null,
    },
  );
}

/** The open requests on one row, either table, oldest first. What a retire closes. */
export function openMoveRequestsOn(db: Db, integrationId: string): Promise<MoveRequestRow[]> {
  return db.query.integrationMoveRequests.findMany({
    where: and(
      eq(integrationMoveRequests.integrationId, integrationId),
      eq(integrationMoveRequests.status, 'open'),
    ),
    orderBy: (t, { asc }) => [asc(t.createdAt), asc(t.id)],
  });
}

/** ABORTS the batch when the guarded UPDATE right before it changed no row. Raises
 *  `json(token)` on a non-JSON string, so the whole batch rolls back. */
export function moveRequestChangedSentinel(db: Db, token: string = MOVE_REQUEST_RACE_TOKEN) {
  return db.select({ guard: sql`CASE WHEN changes() = 0 THEN json(${token}) END` }).from(ONE_ROW);
}

/**
 * ABORTS a retire when a request on the row is still open after the retire's own closes
 * ran: one was filed between the retire's read and its batch. Paired with the submit's
 * {@link moveRequestRowLiveSentinel}, which covers the other interleaving.
 */
export function noOpenMoveRequestsSentinel(db: Db, integrationId: string, token: string) {
  return db
    .select({
      guard: sql`CASE WHEN EXISTS (
        SELECT 1 FROM ${integrationMoveRequests}
        WHERE ${integrationMoveRequests.integrationId} = ${integrationId}
          AND ${integrationMoveRequests.status} = 'open'
      ) THEN json(${token}) END`,
    })
    .from(ONE_ROW);
}

/**
 * ABORTS a submit when the row was retired, vetoed or removed between the status check
 * and the batch. A retire that committed first would otherwise leave an open request on
 * a retired row that its own close missed.
 */
export function moveRequestRowLiveSentinel(
  db: Db,
  anchor: IntegrationMoveAnchor,
  integrationId: string,
) {
  const live =
    anchor === 'integration'
      ? sql`SELECT 1 FROM ${integrations} WHERE ${integrations.id} = ${integrationId}
          AND ${integrations.retiredAt} IS NULL AND ${integrations.vetoedAt} IS NULL`
      : sql`SELECT 1 FROM ${connectorEvidencedPairs}
          WHERE ${connectorEvidencedPairs.id} = ${integrationId}
          AND ${connectorEvidencedPairs.retiredAt} IS NULL
          AND ${connectorEvidencedPairs.vetoedAt} IS NULL`;
  return db
    .select({
      guard: sql`CASE WHEN NOT EXISTS (${live}) THEN json(${MOVE_REQUEST_RACE_TOKEN}) END`,
    })
    .from(ONE_ROW);
}

/** True for a request sentinel abort, or the open-request unique key. */
export function isMoveRequestRaceError(error: unknown): 'race' | 'duplicate' | null {
  if (isUniqueViolation(error, 'integration_move_requests')) return 'duplicate';
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const text = String((current as { message?: unknown }).message ?? current);
    if (/malformed JSON/i.test(text) || text.includes(MOVE_REQUEST_RACE_TOKEN)) return 'race';
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Close one open request to a terminal status, in the caller's batch: the guarded
 * UPDATE (`status = 'open'`), its sentinel, the workflow instance moving to its terminal
 * state, the transition and the audit row. Shared by the withdraw, the retire close and
 * AECI-2452's decision.
 */
export function moveRequestCloseStmts(
  db: Db,
  input: {
    request: Pick<MoveRequestRow, 'id' | 'workflowId' | 'vendorId' | 'integrationId'>;
    status: Exclude<IntegrationMoveRequestStatus, 'open'>;
    now: string;
    actor: { actorId: string | null; actorType: AuditLogEntry['actorType'] };
    /** The transition reason. A decline's is AECi's reason. */
    reason: string;
    metadata: Record<string, unknown>;
    /** Extra columns a decision writes (`decision_reason`, `decided_by`, `decided_at`). */
    decision?: { decisionReason: string | null; decidedBy: string | null };
    /** The `vendor_id` and plan stamps of the audit row. Defaults to the asking vendor. */
    stamp?: Pick<AuditLogEntry, 'vendorId' | 'vendorPlan' | 'productPlan'>;
    /** The token the sentinel raises. */
    token?: string;
    /** Stamps the audit row before it is written (a vendor route's `vendorAuditEntry`). */
    stampEntry?: (entry: AuditLogEntry) => AuditLogEntry;
  },
): { stmts: BatchStmt[]; audit: AuditLogEntry; transition: WorkflowTransitionEntry } {
  const { request, status, now } = input;
  const metadata = {
    ...input.metadata,
    requestId: request.id,
    integrationId: request.integrationId,
  };
  const audit: AuditLogEntry = {
    actorId: input.actor.actorId,
    actorType: input.actor.actorType,
    action: MOVE_REQUEST_ACTION[status],
    entityType: MOVE_REQUEST_ENTITY_TYPE,
    entityId: request.id,
    ...(input.stamp ?? { vendorId: request.vendorId }),
    beforeState: { status: 'open' },
    afterState: {
      status,
      ...(input.decision ? { decision_reason: input.decision.decisionReason } : {}),
    },
    metadata,
  };
  if (input.stampEntry) input.stampEntry(audit);
  const workflow = moveRequestWorkflowStmts(db, request, now, {
    currentState: status,
    completedAt: now,
    finalOutcome: FINAL_OUTCOME[status],
  });
  const transition: WorkflowTransitionEntry = {
    workflowId: workflow.workflowId,
    fromState: 'open',
    toState: status,
    actorId: input.actor.actorId,
    reason: input.reason,
    metadata,
  };
  const stmts: BatchStmt[] = [
    db
      .update(integrationMoveRequests)
      .set({
        status,
        updatedAt: now,
        ...(input.decision
          ? {
              decisionReason: input.decision.decisionReason,
              decidedBy: input.decision.decidedBy,
              decidedAt: now,
            }
          : {}),
      })
      .where(
        and(eq(integrationMoveRequests.id, request.id), eq(integrationMoveRequests.status, 'open')),
      ),
    moveRequestChangedSentinel(db, input.token),
    ...workflow.stmts,
    workflowTransitionInsert(db, transition),
    auditInsert(db, audit),
  ];
  return { stmts, audit, transition };
}

/**
 * The closes a retire writes (§4.9.8 "Retire closes it"): every open request on the row
 * set to `closed`, each with its sentinel, transition and audit row, then
 * {@link noOpenMoveRequestsSentinel}. Each raises `token`, the retire's own race token,
 * so the retire answers a lost race as it does a contest filed in between.
 */
export function retireMoveRequestCloses(
  db: Db,
  input: {
    requests: readonly MoveRequestRow[];
    integrationId: string;
    now: string;
    actor: { actorId: string | null; actorType: AuditLogEntry['actorType'] };
    source: string;
    retiredBy: string;
    stamp: Pick<AuditLogEntry, 'vendorId' | 'vendorPlan' | 'productPlan'>;
    token: string;
  },
): { stmts: BatchStmt[]; audits: AuditLogEntry[] } {
  const stmts: BatchStmt[] = [];
  const audits: AuditLogEntry[] = [];
  for (const request of input.requests) {
    const close = moveRequestCloseStmts(db, {
      request,
      status: 'closed',
      now: input.now,
      actor: input.actor,
      reason: MOVE_REQUEST_RETIRE_REASON,
      metadata: {
        source: input.source,
        retiredBy: input.retiredBy,
        requesterVendorId: request.vendorId,
      },
      stamp: input.stamp,
      token: input.token,
    });
    stmts.push(...close.stmts);
    audits.push(close.audit);
  }
  stmts.push(noOpenMoveRequestsSentinel(db, input.integrationId, input.token));
  return { stmts, audits };
}

// ─── The vendor read ─────────────────────────────────────────────────────────

interface RowFacts {
  anchor: IntegrationMoveAnchor;
  name: string | null;
  productAId: string;
  productBId: string;
}

/** The rows the requests name, from either table, in two reads. */
async function loadRows(db: Db, ids: readonly string[]): Promise<Map<string, RowFacts>> {
  const out = new Map<string, RowFacts>();
  if (ids.length === 0) return out;
  const direct = await db
    .select({
      id: integrations.id,
      name: integrations.name,
      a: integrations.sourceProductId,
      b: integrations.targetProductId,
    })
    .from(integrations)
    .where(inArray(integrations.id, [...ids]));
  for (const r of direct) {
    out.set(r.id, { anchor: 'integration', name: r.name, productAId: r.a, productBId: r.b });
  }
  const rest = ids.filter((id) => !out.has(id));
  if (rest.length > 0) {
    const pairs = await db
      .select({
        id: connectorEvidencedPairs.id,
        name: connectorEvidencedPairs.name,
        a: connectorEvidencedPairs.productAId,
        b: connectorEvidencedPairs.productBId,
      })
      .from(connectorEvidencedPairs)
      .where(inArray(connectorEvidencedPairs.id, rest));
    for (const r of pairs) {
      out.set(r.id, { anchor: 'evidenced_pair', name: r.name, productAId: r.a, productBId: r.b });
    }
  }
  return out;
}

/**
 * The wire shape of each request, with the row and the three products as they are
 * named now. The unchanged side is the row's other endpoint when the side the request
 * names is still on it. Once a move landed, or the row is gone, it is `null`.
 */
export async function toVendorMoveRequests(
  db: Db,
  requests: readonly MoveRequestRow[],
): Promise<VendorIntegrationMoveRequest[]> {
  const rows = await loadRows(db, [...new Set(requests.map((r) => r.integrationId))]);
  const productIds = new Set<string>();
  for (const r of requests) {
    productIds.add(r.fromProductId);
    productIds.add(r.toProductId);
  }
  for (const row of rows.values()) {
    productIds.add(row.productAId);
    productIds.add(row.productBId);
  }
  const named =
    productIds.size === 0
      ? []
      : await db
          .select({ id: products.id, name: products.name, slug: products.slug })
          .from(products)
          .where(inArray(products.id, [...productIds]));
  const product = new Map(named.map((p) => [p.id, p]));
  const ref = (id: string | null): IntegrationMoveProduct | null => (id && product.get(id)) || null;

  return requests.map((r) => {
    const row = rows.get(r.integrationId) ?? null;
    const unchangedId = !row
      ? null
      : row.productAId === r.fromProductId
        ? row.productBId
        : row.productBId === r.fromProductId
          ? row.productAId
          : null;
    const a = row ? product.get(row.productAId) : undefined;
    const b = row ? product.get(row.productBId) : undefined;
    return {
      id: r.id,
      integration_id: r.integrationId,
      anchor: row?.anchor ?? null,
      integration_name: row?.name ?? null,
      from_product: ref(r.fromProductId),
      to_product: ref(r.toProductId),
      unchanged_product: ref(unchangedId),
      reason_code: r.reasonCode as IntegrationMoveRequestReason,
      note: r.note,
      status: r.status as IntegrationMoveRequestStatus,
      decision_reason: r.decisionReason,
      decided_at: r.decidedAt,
      pair_path: a && b ? pairPathFor([a.slug, b.slug]) : null,
      created_at: r.createdAt,
      updated_at: r.updatedAt,
    };
  });
}
