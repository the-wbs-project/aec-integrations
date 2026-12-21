/**
 * The AECi move and the move request queue (AECI-2452 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.9, `ADMIN_PANEL_SPEC.md` §5.17c) — Drizzle/D1.
 *
 *   GET   /api/admin/integrations/:id/move-check  the status check, AECi as caller
 *   POST  /api/admin/integrations/:id/move        AECi moves a row promote refuses
 *   GET   /api/admin/move-requests                the request queue, newest first
 *   PATCH /api/admin/move-requests/:id            "Move it" or "Decline"
 *
 * ── 1. THE GATE ─────────────────────────────────────────────────────────────
 * `requireAdmin()` on all four. The two writes add `rateLimit('write')` after it, at
 * registration. The two reads are never limited and write nothing.
 *
 * ── 2. WHICH ROWS (§4.9.9) ──────────────────────────────────────────────────
 * The status check runs with AECi as caller (`checkIntegrationMove(db, { kind: 'admin' })`),
 * which skips the `not_owner` and `company_change` lanes and nothing else. Refusals, in
 * order: the check's `404`s and `400`; `409 INTEGRATION_MOVE_PROMOTE_WRITABLE` when
 * promote still writes the row, because the next promote would undo the move (fix it in
 * the review app); then the four lane 5 stops with the owner move's codes; then
 * `403 INTEGRATION_CONNECTOR_POWERED` for a row an Integration platform or an
 * unclassified connector delivers (§4.9.13). On a Sync Service row, an owner that no
 * longer lists the connector as a Sync Service is refused the same way, because the
 * create's sentinel would abort every retry.
 *
 * ── 3. ONE BATCH ────────────────────────────────────────────────────────────
 * `buildMoveBatch` (`lib/integration-move-write.ts`) with the admin as actor,
 * `metadata.source: 'admin'` and `aeci: true`. The `integration.endpoint_moved` row
 * carries the reason with `reasonVisibility: 'vendor'` and the internal note (§11d.2).
 * On a change of company the batch closes the contests and reports the leaving
 * company filed, deletes its changed-side links and closes its private threads
 * (ruling 6). Confirmations follow family alone: kept in family, the leaving
 * company's too, and retracted otherwise (rulings 1 and 9). Then the owner's `aeci_override` notice, event
 * `integration_moved`, with the reason. The other endpoint vendors get the builder's
 * generic `integration_move` notice. A request accept adds the request's close to
 * `moved` and the requester's notice to the same batch.
 *
 * ── 3a. RENAME IN THE MOVE (AECI-2481, §4.9.15) ─────────────────────────────
 * Both writes take an optional `name`, written on the row in the same batch on the
 * owner edit's rules (`moveRenameOf`): an empty name is `422`, the current name is a
 * no-op, and a change to a name AECi locked is `409 FIELD_LOCKED_BY_AECI` (lift the
 * lock first). The rename sets no lock. The owner's notice and the requester's notice
 * quote the new name.
 *
 * ── 4. AFTER COMMIT ─────────────────────────────────────────────────────────
 * As the owner move: the by-id Algolia sync, the purge of both pairs, every product
 * named, the connector, a module's family, `vendor:{owner}`, `index:products`,
 * `taxonomy` and `sitemap`, and the re-crawl of both pair URLs. The ownership record is
 * re-sent with reason `admin_edit`, the product left included.
 *
 * ── 5. THE QUEUE ────────────────────────────────────────────────────────────
 * A request is stale when its row is gone, the product to change is no longer on it,
 * the new product already is, or the row moved since the request was filed (an
 * `integration_endpoint_moves` row newer than the request). An accept of a stale
 * request answers `409 INTEGRATION_MOVE_REQUEST_STALE` and writes nothing. A decided
 * request answers `409 INTEGRATION_MOVE_REQUEST_NOT_OPEN`. A decline needs a reason the
 * vendor reads, and closes the request `declined` with the requester's notice.
 */

import {
  AdminIntegrationMoveRequestSchema,
  AdminMoveIntegrationResponseSchema,
  AdminMoveIntegrationSchema,
  ApiErrorCode,
  DecideMoveRequestResponseSchema,
  DecideMoveRequestSchema,
  IntegrationMoveCheckQuerySchema,
  IntegrationMoveCheckResponseSchema,
  isSyncService,
  ListAdminMoveRequestsQuerySchema,
  ListAdminMoveRequestsResponseSchema,
  vendorVisibleReasonMetadata,
  type AdminIntegrationMoveRequest,
  type AdminMoveIntegrationResponse,
  type DecideMoveRequestResponse,
  type IntegrationMoveCheckResponse,
  type ListAdminMoveRequestsResponse,
  type MoveRequestStaleReason,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { licensePlanSnapshot } from '@aeci/shared/entitlements';
import { asc, count, desc, eq, inArray, max } from 'drizzle-orm';

import { getDb, type Db } from '../db/client';
import { isUniqueViolation } from '../db/errors';
import {
  connectorEvidencedPairs,
  integrationEndpointMoves,
  integrationMoveRequests,
  integrations,
  products,
  vendors,
} from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { aeciOverrideNotificationAudit } from '../lib/aeci-override-notifications';
import { auditInsert, type BatchStmt, type BatchTuple } from '../lib/audit';
import { auditActorType } from '../lib/authz';
import { lockedFieldsByEntity, lockRaceRefusal } from '../lib/field-overrides';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { pairPathFor } from '../lib/integration-contests';
import {
  checkIntegrationMove,
  moveRenameOf,
  toMoveCheckResponse,
  type IntegrationMoveCheck,
  type MoveRename,
} from '../lib/integration-move';
import {
  isMoveRequestRaceError,
  moveRequestCloseStmts,
  moveRequestDecisionNotice,
  toVendorMoveRequests,
  type MoveRequestRow,
} from '../lib/integration-move-requests';
import { buildMoveBatch, movePairTags, type MoveBatch } from '../lib/integration-move-write';
import { loadVendorLicenses } from '../lib/license';
import { dispatchMirrorSync } from '../lib/ownership-sync';
import { extensionHostSlugs } from '../lib/product-extensions';
import { publicSiteBase } from '../lib/public-urls';
import { callerConnectorProduct, listedEndpoints } from '../lib/sync-service-pair-create';
import { ADMIN_RETIRE_AUDIT_SOURCE } from './admin-integration-retire';
import { dispatchOwnerWriteSearch, syncOwnerWriteSearch } from './integration-retire-write';
import { laneRefusal } from './vendor-integration-move';
import { attestationEditRecrawl } from './vendor-recrawl';
import {
  afterVendorWrite,
  parseJsonBody,
  recrawlEnabled,
  type VendorContext,
  type VendorRecrawl,
} from './vendor-shared';
import { isAbortError, runBatch } from '../db/batch';

/** `metadata.source` on every row the AECi move writes (§4.9.9). The feed reads it to
 *  title the generic notice "AEC Integrations moved". */
export const ADMIN_MOVE_SOURCE = 'admin';

/** The forward and purge labels, shared with the admin retire. */
const ADMIN_MOVE_ORIGIN = {
  auditSource: ADMIN_RETIRE_AUDIT_SOURCE,
  purgeSource: 'moderation',
} as const;

function param(c: VendorContext, name: string): string {
  const value = c.req.param(name);
  if (!value) throw new ApiError(400, 'VALIDATION_FAILED', `Missing ${name}`, { field: name });
  return value;
}

/** An error carrying the new status check, so the console can show what changed. */
function moveError(
  status: number,
  code: ApiErrorCode,
  message: string,
  check: IntegrationMoveCheck,
): ApiError {
  return new ApiError(status, code, message, { details: toMoveCheckResponse(check) });
}

/**
 * Why AECi cannot move this row, or `null` when it can (§4.9.9). Shared by the
 * pre-batch step and the lost-race re-read, and by the request accept.
 */
export async function adminMoveRefusal(
  db: Db,
  check: IntegrationMoveCheck,
): Promise<ApiError | null> {
  if (check.promoteWritable) {
    return moveError(
      409,
      ApiErrorCode.INTEGRATION_MOVE_PROMOTE_WRITABLE,
      'Promote still writes this integration, so a move here would be undone by the next promote. Fix its products in the review app and promote it.',
      check,
    );
  }
  if (check.reason === 'connector_delivered') {
    return moveError(
      403,
      ApiErrorCode.INTEGRATION_CONNECTOR_POWERED,
      'A connector that is not a Sync Service delivers this integration, so nobody can move it in this build. Decline the request with the reason.',
      check,
    );
  }
  // The four stops, with the owner move's codes. `not_owner` and `company_change`
  // never reach here: the check skips them for AECi.
  const lane = laneRefusal(check, 2);
  if (lane) return lane;
  const move = check.move;
  const row = check.row;
  if (check.delivery === 'sync_service' && move && row.connectorProductId) {
    const owner = row.builtByVendorId;
    const connector = owner
      ? await callerConnectorProduct(db, row.connectorProductId, owner)
      : null;
    if (!connector || !isSyncService(connector.productRole, connector.connectorKind)) {
      return moveError(
        403,
        ApiErrorCode.INTEGRATION_CONNECTOR_POWERED,
        'The owner no longer lists the Sync Service that delivers this integration, so it cannot be moved. Decline the request with the reason.',
        check,
      );
    }
    const listed = await listedEndpoints(db, [move.newProductAId, move.newProductBId]);
    for (const id of [move.newProductAId, move.newProductBId]) {
      if (!listed.has(id)) return notFoundError('product', { id });
    }
  }
  return null;
}

/** True for a sentinel abort (every one raises "malformed JSON") or a unique-key loss. */
function isRaceError(error: unknown): boolean {
  if (isMoveRequestRaceError(error) || isUniqueViolation(error)) return true;
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const text = String((current as { message?: unknown }).message ?? current);
    if (isAbortError(text)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** A planned AECi move: the batch, the owner's notice and what the tail needs. */
export interface AdminMovePlan {
  readonly check: IntegrationMoveCheck;
  readonly batch: MoveBatch;
  /** The owner's `aeci_override` notice, when the row has an owner. */
  readonly ownerNotice: AuditLogEntry | null;
  readonly owner: { id: string; slug: string } | null;
  readonly now: string;
  /** AECI-2481: the rename the batch writes, or `null`. */
  readonly rename: MoveRename | null;
}

/**
 * Plan the AECi move for a check the refusal ladder let through. `metadata` joins the
 * `integration.endpoint_moved` row (a request accept names its request).
 */
export async function planAdminMove(
  c: VendorContext,
  db: Db,
  check: IntegrationMoveCheck,
  args: {
    reason: string;
    internalNote?: string | undefined;
    metadata?: Record<string, unknown>;
    /** AECI-2481: the rename from `moveRenameOf`, or `null`. */
    rename?: MoveRename | null;
  },
): Promise<AdminMovePlan> {
  const session = c.get('auth');
  const row = check.row;
  const move = check.move!;
  const ownerId = row.builtByVendorId;
  const [ownerRow, ownerLicenses] = await Promise.all([
    ownerId
      ? db.query.vendors.findFirst({
          columns: { id: true, slug: true },
          where: eq(vendors.id, ownerId),
        })
      : Promise.resolve(undefined),
    ownerId ? loadVendorLicenses(db, ownerId) : Promise.resolve([]),
  ]);
  const now = new Date().toISOString();
  const actor = { actorId: session.userId, actorType: auditActorType(session) };
  // AECI-1192: every row about the record names its owner, with the owner's plan, as
  // the admin retire stamps them. A row the builder already addressed keeps its vendor.
  const ownerPlan = ownerId ? licensePlanSnapshot(ownerLicenses, now) : null;
  const stampEntry = (entry: AuditLogEntry): AuditLogEntry => {
    if (!ownerId) return entry;
    entry.vendorId ??= ownerId;
    if (entry.vendorId === ownerId) entry.vendorPlan ??= ownerPlan;
    return entry;
  };
  const batch = buildMoveBatch(db, {
    check,
    actor,
    source: ADMIN_MOVE_SOURCE,
    now,
    connectorHolderVendorId: ownerId,
    // AECi made the move, not the owner: no maintenance transfer and no vendor stamp.
    ownerStamps: false,
    metadata: {
      ...vendorVisibleReasonMetadata({ reason: args.reason, internalNote: args.internalNote }),
      ...(ownerId ? { ownerVendorId: ownerId } : {}),
      ...args.metadata,
    },
    stampEntry,
    aeci: true,
    rename: args.rename ?? null,
  });
  const fromProduct = move.changedSlot === 'a' ? check.productA : check.productB;
  const ownerNotice = ownerId
    ? aeciOverrideNotificationAudit('portal-integration-moved-by-aeci', actor, {
        event: 'integration_moved',
        vendorId: ownerId,
        reason: args.reason,
        entityType: row.anchor === 'evidenced_pair' ? 'connector_evidenced_pair' : 'integration',
        entityId: row.id,
        integrationName: batch.integrationName,
        pairSlugs: batch.toPairSlugs,
        fromProduct,
        toProduct: move.toProduct,
      })
    : null;
  return {
    check,
    batch,
    ownerNotice,
    owner: ownerRow ? { id: ownerRow.id, slug: ownerRow.slug } : null,
    now,
    rename: args.rename ?? null,
  };
}

/** The table a moved row's lock is keyed under. */
function lockEntityOf(check: IntegrationMoveCheck) {
  return check.row.anchor === 'evidenced_pair' ? 'connector_evidenced_pair' : 'integration';
}

/** After a lost race on a rename: AECi locked the name since the read. */
async function renameLockRefusal(
  db: Db,
  check: IntegrationMoveCheck,
  rename: MoveRename | null,
): Promise<ApiError | null> {
  return rename ? lockRaceRefusal(db, lockEntityOf(check), check.row.id, ['name']) : null;
}

/** The statements of a planned move, the owner's notice last. */
function planStmts(db: Db, plan: AdminMovePlan): BatchStmt[] {
  return [...plan.batch.stmts, ...(plan.ownerNotice ? [auditInsert(db, plan.ownerNotice)] : [])];
}

/** Every audit row a planned move inserts, for the post-commit forward. */
function planAudits(plan: AdminMovePlan): AuditLogEntry[] {
  return [...plan.batch.audits, ...(plan.ownerNotice ? [plan.ownerNotice] : [])];
}

/** The post-commit tail of an AECi move (§4.9.9, "After commit" of §4.9.7). */
export async function afterAdminMove(
  c: VendorContext,
  db: Db,
  plan: AdminMovePlan,
  extraAudits: readonly AuditLogEntry[] = [],
): Promise<void> {
  const { check, batch } = plan;
  const move = check.move!;
  const row = check.row;
  const productIds = [move.fromProductId, move.toProductId, move.unchangedProductId];
  const connectorId = check.delivery === 'direct' ? null : row.connectorProductId;
  dispatchOwnerWriteSearch(
    c,
    'admin-move-algolia',
    syncOwnerWriteSearch(
      c,
      db,
      {
        integrations: [row.id],
        products: connectorId ? [...productIds, connectorId] : productIds,
        vendors: plan.owner ? [plan.owner.id] : [],
        vendorsOfProducts: productIds,
      },
      'aeci.api.admin.move_algolia_sync_failed',
    ),
  );
  // §14.12: a module's platform and siblings, read post-commit as the owner move does.
  const familySlugs = [
    ...(await extensionHostSlugs(db, move.fromProductId)),
    ...(await extensionHostSlugs(db, move.toProductId)),
  ];
  const productSlugs = [
    check.productA.slug,
    check.productB.slug,
    move.toProduct.slug,
    ...(check.connector && connectorId ? [check.connector.slug] : []),
    ...familySlugs,
  ];
  const tags = [
    ...new Set([
      ...movePairTags(batch),
      ...productSlugs.map((slug) => `product:${slug}`),
      ...(plan.owner ? [`vendor:${plan.owner.slug}`] : []),
      'index:products',
      'taxonomy',
      'sitemap',
    ]),
  ];
  const base = publicSiteBase(c.env);
  let recrawl: VendorRecrawl | undefined;
  if (recrawlEnabled(c.env) && base) {
    const to = attestationEditRecrawl(base, batch.toPairSlugs[0], batch.toPairSlugs[1]);
    const from = attestationEditRecrawl(base, batch.fromPairSlugs[0], batch.fromPairSlugs[1]);
    const seen = new Set<string>();
    recrawl = {
      indexNow: [...new Set([...to.indexNow, ...from.indexNow])],
      gsc: [...to.gsc, ...from.gsc].filter((entry) =>
        seen.has(entry.url) ? false : (seen.add(entry.url), true),
      ),
      productId: move.toProductId,
    };
  }
  // `afterVendorWrite` with the admin origin: the forward, the purge and the ownership
  // record of every owned vendor the rows name, reason `admin_edit`.
  afterVendorWrite(c, tags, [...planAudits(plan), ...extraAudits], recrawl, db, ADMIN_MOVE_ORIGIN);
  // The rows resolve the row's NEW endpoints, so the owned vendors of the product it
  // left are named here (`dispatchMirrorSync` reads only the entity it is handed).
  const session = c.get('auth');
  dispatchMirrorSync(
    c,
    {
      actorId: session.userId,
      actorType: auditActorType(session),
      action: 'integration.endpoint_moved',
      entityType: 'product',
      entityId: move.fromProductId,
    },
    'admin',
    db,
  );
}

/** The row after the move, for both writes' responses. */
function movedIntegration(plan: AdminMovePlan): AdminMoveIntegrationResponse['integration'] {
  const { check, batch, now } = plan;
  const move = check.move!;
  const unchanged = move.changedSlot === 'a' ? check.productB : check.productA;
  const products =
    batch.productAId === move.toProductId
      ? { a: move.toProduct, b: unchanged }
      : { a: unchanged, b: move.toProduct };
  return {
    id: check.row.id,
    anchor: check.row.anchor,
    lane: check.lane as 1 | 2,
    from_product_id: move.fromProductId,
    to_product_id: move.toProductId,
    products,
    frame_reversed: move.frameReversed,
    same_company: move.sameCompany,
    updated_at: now,
    pair_path: pairPathFor(batch.toPairSlugs)!,
    previous_pair_path: pairPathFor(batch.fromPairSlugs)!,
    closed_thread_ids: [...batch.closedThreadIds],
  };
}

// ─── GET /api/admin/integrations/:id/move-check ──────────────────────────────

/** The status check with AECi as caller. A read: no audit row, no limiter, no cache. */
export function createAdminMoveCheckHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const id = param(c, 'id');
    const query = IntegrationMoveCheckQuerySchema.parse(c.req.query());
    const { db } = dbFor(c.env);
    const proposal =
      query.from_product_id && query.to_product_id
        ? { fromProductId: query.from_product_id, toProductId: query.to_product_id }
        : null;
    const check = await checkIntegrationMove(db, { kind: 'admin' }, id, proposal);
    const body: IntegrationMoveCheckResponse = toMoveCheckResponse(check);
    validateResponseInDev(c.env, () => IntegrationMoveCheckResponseSchema.parse(body));
    return json(body, { headers: { 'cache-control': 'private, no-store' } });
  };
}

// ─── POST /api/admin/integrations/:id/move ───────────────────────────────────

export function createAdminMoveIntegrationHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const id = param(c, 'id');
    const body = await parseJsonBody(c, AdminMoveIntegrationSchema);
    const { db } = writeDb(c, dbFor);
    const proposal = { fromProductId: body.from_product_id, toProductId: body.to_product_id };

    const check = await checkIntegrationMove(db, { kind: 'admin' }, id, proposal);
    const refusal = await adminMoveRefusal(db, check);
    if (refusal) throw refusal;
    const rename = moveRenameOf(check, body.name);

    const plan = await planAdminMove(c, db, check, {
      reason: body.reason,
      internalNote: body.internalNote,
      rename,
    });
    try {
      await runBatch(db, planStmts(db, plan) as BatchTuple);
    } catch (error) {
      if (!isRaceError(error)) throw error;
      const locked = await renameLockRefusal(db, check, rename);
      if (locked) throw locked;
      const again = await checkIntegrationMove(db, { kind: 'admin' }, id, proposal);
      throw (
        (await adminMoveRefusal(db, again)) ??
        new ApiError(
          409,
          ApiErrorCode.INTEGRATION_CHANGED_WHILE_SAVING,
          'This integration changed while it was being moved. Reload and try again.',
          { details: toMoveCheckResponse(again) },
        )
      );
    }
    await afterAdminMove(c, db, plan);

    const response: AdminMoveIntegrationResponse = {
      integration: movedIntegration(plan),
      outcome: check.outcome!,
    };
    validateResponseInDev(c.env, () => AdminMoveIntegrationResponseSchema.parse(response));
    return json(response);
  };
}

// ─── The queue ───────────────────────────────────────────────────────────────

interface RowFacts {
  anchor: 'integration' | 'evidenced_pair';
  productAId: string;
  productBId: string;
  builtByVendorId: string | null;
  connectorProductId: string | null;
}

/** The rows the requests name, from either table. */
async function loadRowFacts(db: Db, ids: readonly string[]): Promise<Map<string, RowFacts>> {
  const out = new Map<string, RowFacts>();
  if (ids.length === 0) return out;
  const direct = await db
    .select({
      id: integrations.id,
      a: integrations.sourceProductId,
      b: integrations.targetProductId,
      owner: integrations.builtByVendorId,
      connector: integrations.poweredByProductId,
    })
    .from(integrations)
    .where(inArray(integrations.id, [...ids]));
  for (const r of direct) {
    out.set(r.id, {
      anchor: 'integration',
      productAId: r.a,
      productBId: r.b,
      builtByVendorId: r.owner,
      connectorProductId: r.connector,
    });
  }
  const rest = ids.filter((id) => !out.has(id));
  if (rest.length > 0) {
    const pairs = await db
      .select({
        id: connectorEvidencedPairs.id,
        a: connectorEvidencedPairs.productAId,
        b: connectorEvidencedPairs.productBId,
        owner: connectorEvidencedPairs.builtByVendorId,
        connector: connectorEvidencedPairs.connectorProductId,
      })
      .from(connectorEvidencedPairs)
      .where(inArray(connectorEvidencedPairs.id, rest));
    for (const r of pairs) {
      out.set(r.id, {
        anchor: 'evidenced_pair',
        productAId: r.a,
        productBId: r.b,
        builtByVendorId: r.owner,
        connectorProductId: r.connector,
      });
    }
  }
  return out;
}

/** The ids of the rows that moved after each request was filed. */
async function movedSince(db: Db, requests: readonly MoveRequestRow[]): Promise<Set<string>> {
  const out = new Set<string>();
  const open = requests.filter((r) => r.status === 'open');
  if (open.length === 0) return out;
  // One read for the page: the latest move of each row the open requests name.
  const latest = await db
    .select({
      id: integrationEndpointMoves.integrationId,
      movedAt: max(integrationEndpointMoves.movedAt),
    })
    .from(integrationEndpointMoves)
    .where(
      inArray(integrationEndpointMoves.integrationId, [
        ...new Set(open.map((r) => r.integrationId)),
      ]),
    )
    .groupBy(integrationEndpointMoves.integrationId);
  const last = new Map(latest.map((m) => [m.id, m.movedAt]));
  for (const r of open) {
    const at = last.get(r.integrationId);
    if (at && at > r.createdAt) out.add(r.id);
  }
  return out;
}

/**
 * Why an open request can no longer be moved as filed, or `null`. Decided requests are
 * never stale: there is nothing left to do with them.
 */
function staleReasonOf(
  request: MoveRequestRow,
  row: RowFacts | undefined,
  moved: boolean,
): MoveRequestStaleReason | null {
  if (request.status !== 'open') return null;
  if (!row) return 'row_gone';
  const endpoints = [row.productAId, row.productBId];
  if (!endpoints.includes(request.fromProductId)) return 'endpoint_changed';
  if (endpoints.includes(request.toProductId)) return 'endpoint_changed';
  if (moved) return 'endpoint_changed';
  return null;
}

/** The admin wire shape of each request. */
async function toAdminMoveRequests(
  db: Db,
  requests: readonly MoveRequestRow[],
): Promise<AdminIntegrationMoveRequest[]> {
  if (requests.length === 0) return [];
  const [base, rows, moved] = await Promise.all([
    toVendorMoveRequests(db, requests),
    loadRowFacts(db, [...new Set(requests.map((r) => r.integrationId))]),
    movedSince(db, requests),
  ]);
  // AECI-2481: which rows carry an AECi lock on the name, per table.
  const idsIn = (anchor: RowFacts['anchor']) =>
    [...rows.entries()].filter(([, row]) => row.anchor === anchor).map(([id]) => id);
  const [directLocks, pairLocks] = await Promise.all([
    lockedFieldsByEntity(db, 'integration', idsIn('integration'), null),
    lockedFieldsByEntity(db, 'connector_evidenced_pair', idsIn('evidenced_pair'), null),
  ]);
  const nameLocked = (id: string) =>
    [...(directLocks.get(id) ?? []), ...(pairLocks.get(id) ?? [])].some((l) => l.field === 'name');
  const vendorIds = new Set<string>();
  const connectorIds = new Set<string>();
  for (const r of requests) vendorIds.add(r.vendorId);
  for (const row of rows.values()) {
    if (row.builtByVendorId) vendorIds.add(row.builtByVendorId);
    if (row.connectorProductId) connectorIds.add(row.connectorProductId);
  }
  const [vendorRows, connectorRows] = await Promise.all([
    db
      .select({ id: vendors.id, slug: vendors.slug, name: vendors.companyName })
      .from(vendors)
      .where(inArray(vendors.id, [...vendorIds])),
    connectorIds.size === 0
      ? Promise.resolve([])
      : db
          .select({ id: products.id, slug: products.slug, name: products.name })
          .from(products)
          .where(inArray(products.id, [...connectorIds])),
  ]);
  const vendor = new Map(vendorRows.map((v) => [v.id, v]));
  const connector = new Map(connectorRows.map((p) => [p.id, p]));
  return requests.map((r, i) => {
    const row = rows.get(r.integrationId);
    return {
      ...base[i]!,
      vendor: vendor.get(r.vendorId) ?? null,
      owner: (row?.builtByVendorId && vendor.get(row.builtByVendorId)) || null,
      connector: (row?.connectorProductId && connector.get(row.connectorProductId)) || null,
      stale_reason: staleReasonOf(r, row, moved.has(r.id)),
      name_locked: row ? nameLocked(r.integrationId) : false,
    };
  });
}

/** `GET /api/admin/move-requests`. A read: no audit row, never limited. */
export function createAdminMoveRequestsListHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const query = ListAdminMoveRequestsQuerySchema.parse(c.req.query());
    const { db } = dbFor(c.env);
    const where = eq(integrationMoveRequests.status, query.status);
    // Newest first. `id` breaks a `created_at` tie, BINARY, so pages are stable.
    const [rows, totals] = await Promise.all([
      db
        .select()
        .from(integrationMoveRequests)
        .where(where)
        .orderBy(desc(integrationMoveRequests.createdAt), asc(integrationMoveRequests.id))
        .limit(query.perPage)
        .offset((query.page - 1) * query.perPage),
      db.select({ value: count() }).from(integrationMoveRequests).where(where),
    ]);
    const body: ListAdminMoveRequestsResponse = {
      data: await toAdminMoveRequests(db, rows),
      page: query.page,
      perPage: query.perPage,
      total: totals[0]?.value ?? 0,
    };
    validateResponseInDev(c.env, () => ListAdminMoveRequestsResponseSchema.parse(body));
    return json(body);
  };
}

function notOpen(status: string): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.INTEGRATION_MOVE_REQUEST_NOT_OPEN,
    `This request is ${status}, so it can no longer be decided.`,
  );
}

function staleError(reason: MoveRequestStaleReason): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.INTEGRATION_MOVE_REQUEST_STALE,
    reason === 'row_gone'
      ? 'The integration this request names is no longer on record. Decline the request.'
      : 'The integration no longer has the products this request was filed against. Decline the request, or move the integration from its own row.',
    { details: { stale_reason: reason } },
  );
}

async function loadRequest(db: Db, id: string): Promise<MoveRequestRow> {
  const row = await db.query.integrationMoveRequests.findFirst({
    where: eq(integrationMoveRequests.id, id),
  });
  if (!row) throw notFoundError('move_request', { id });
  return row;
}

/** The row's pair as slugs now, for a decline's notice. `null` when the row is gone. */
async function currentPairSlugs(
  db: Db,
  request: MoveRequestRow,
): Promise<readonly [string, string] | null> {
  const row = (await loadRowFacts(db, [request.integrationId])).get(request.integrationId);
  if (!row) return null;
  const named = await db
    .select({ id: products.id, slug: products.slug })
    .from(products)
    .where(inArray(products.id, [row.productAId, row.productBId]));
  const slug = new Map(named.map((p) => [p.id, p.slug]));
  const a = slug.get(row.productAId);
  const b = slug.get(row.productBId);
  return a && b ? [a, b] : null;
}

/** The request's staleness now, read fresh. */
async function currentStaleReason(
  db: Db,
  request: MoveRequestRow,
): Promise<MoveRequestStaleReason | null> {
  const rows = await loadRowFacts(db, [request.integrationId]);
  const moved = await movedSince(db, [request]);
  return staleReasonOf(request, rows.get(request.integrationId), moved.has(request.id));
}

/** `PATCH /api/admin/move-requests/:id`: "Move it" or "Decline". */
export function createDecideMoveRequestHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const id = param(c, 'id');
    const body = await parseJsonBody(c, DecideMoveRequestSchema);
    const { db } = writeDb(c, dbFor);
    const session = c.get('auth');
    const actor = { actorId: session.userId, actorType: auditActorType(session) };

    const request = await loadRequest(db, id);
    if (request.status !== 'open') throw notOpen(request.status);
    const [view] = await toVendorMoveRequests(db, [request]);
    const fromProduct = view!.from_product;
    const toProduct = view!.to_product;

    // The reason is vendor-visible on both decisions (§11d.2). The internal note stays
    // off the workflow transition: on a decline it joins the decision's own audit row
    // below, and on a move it is on the `integration.endpoint_moved` row.
    const decisionMetadata = {
      source: ADMIN_MOVE_SOURCE,
      requesterVendorId: request.vendorId,
      reasonCode: request.reasonCode,
      ...vendorVisibleReasonMetadata({ reason: body.reason }),
    };

    let plan: AdminMovePlan | null = null;
    const stmts: BatchStmt[] = [];
    const audits: AuditLogEntry[] = [];
    if (body.action === 'move') {
      const stale = await currentStaleReason(db, request);
      if (stale) throw staleError(stale);
      const proposal = { fromProductId: request.fromProductId, toProductId: request.toProductId };
      const check = await checkIntegrationMove(
        db,
        { kind: 'admin' },
        request.integrationId,
        proposal,
      );
      const refusal = await adminMoveRefusal(db, check);
      if (refusal) throw refusal;
      plan = await planAdminMove(c, db, check, {
        reason: body.reason,
        internalNote: body.internalNote,
        metadata: { moveRequestId: request.id },
        rename: moveRenameOf(check, body.name),
      });
      stmts.push(...planStmts(db, plan));
    }

    const now = plan?.now ?? new Date().toISOString();
    const status = body.action === 'move' ? 'moved' : 'declined';
    const close = moveRequestCloseStmts(db, {
      request,
      status,
      now,
      actor,
      reason: body.action === 'move' ? 'moved by AEC Integrations' : body.reason,
      metadata: decisionMetadata,
      // The reason is vendor-visible on both decisions (§11d.2).
      decision: { decisionReason: body.reason, decidedBy: session.userId },
      stampEntry: (entry) => {
        if (status === 'declined' && body.internalNote) {
          entry.metadata = {
            ...((entry.metadata as Record<string, unknown> | undefined) ?? {}),
            internalNote: body.internalNote,
          };
        }
        return entry;
      },
    });
    stmts.push(...close.stmts);
    audits.push(close.audit);

    // The requester hears back on either decision. A product no longer named cannot
    // be shown, so the notice is skipped rather than written half-empty.
    if (fromProduct && toProduct) {
      const pairSlugs = plan ? plan.batch.toPairSlugs : await currentPairSlugs(db, request);
      const notice = moveRequestDecisionNotice(status, actor, {
        vendorId: request.vendorId,
        requestId: request.id,
        integrationId: request.integrationId,
        anchor: view!.anchor ?? 'integration',
        // AECI-2481: the name the row has after a move that renamed it.
        integrationName: plan ? plan.batch.integrationName : view!.integration_name,
        fromProduct,
        toProduct,
        reason: status === 'declined' ? body.reason : null,
        pairSlugs,
        source: ADMIN_MOVE_SOURCE,
      });
      stmts.push(auditInsert(db, notice));
      audits.push(notice);
    }

    try {
      await runBatch(db, stmts as BatchTuple);
    } catch (error) {
      if (!isRaceError(error)) throw error;
      const current = await loadRequest(db, id);
      if (current.status !== 'open') throw notOpen(current.status);
      if (plan) {
        const locked = await renameLockRefusal(db, plan.check, plan.rename);
        if (locked) throw locked;
        const stale = await currentStaleReason(db, current);
        if (stale) throw staleError(stale);
        const again = await checkIntegrationMove(db, { kind: 'admin' }, current.integrationId, {
          fromProductId: current.fromProductId,
          toProductId: current.toProductId,
        });
        const refusal = await adminMoveRefusal(db, again);
        if (refusal) throw refusal;
      }
      throw new ApiError(
        409,
        ApiErrorCode.INTEGRATION_CHANGED_WHILE_SAVING,
        'This request or its integration changed while you were deciding it. Reload and try again.',
      );
    }

    if (plan) {
      await afterAdminMove(c, db, plan, audits);
    } else {
      // A decline changes nothing public: no purge, no mirror. The tail forwards.
      afterVendorWrite(c, [], audits, undefined, db, ADMIN_MOVE_ORIGIN);
    }

    const decided = await loadRequest(db, id);
    const [request0] = await toAdminMoveRequests(db, [decided]);
    const response: DecideMoveRequestResponse = {
      request: request0!,
      lane: plan ? plan.check.lane : null,
    };
    validateResponseInDev(c.env, () => {
      DecideMoveRequestResponseSchema.parse(response);
      AdminIntegrationMoveRequestSchema.parse(response.request);
    });
    return json(response);
  };
}
