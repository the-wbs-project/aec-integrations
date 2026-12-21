/**
 * The owner's move write (AECI-2448 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.5, §4.9.7)
 * — Drizzle/D1.
 *
 *   POST /api/vendor/integrations/:id/move  { from_product_id, to_product_id, expected_lane }
 *
 * One route serves both tables (`integrations` first, then `connector_evidenced_pairs`)
 * and both kinds of owner: an endpoint owner of a direct row, and a Sync Service that
 * owns the pairs it delivers.
 *
 * ── 1. THE GATE ─────────────────────────────────────────────────────────────
 * `requireVendor()` → `rateLimit('write')` → the status check in the handler
 * (`checkIntegrationMove`, the function the pre-check read calls). A seat is the whole
 * gate. Refusals in order: the check's `404` and `400`; then by lane: `409
 * INTEGRATION_RETIRED`, `409 INTEGRATION_VETOED` (a removal on this pair or on the new
 * one), `409 INTEGRATION_MOVE_DUPLICATE`, `403 INTEGRATION_CONNECTOR_POWERED`, `403
 * INTEGRATION_NOT_OWNER`, `409 INTEGRATION_MOVE_NEEDS_AECI`; then a lane 2 result when the
 * body said 1, `409 INTEGRATION_MOVE_OUTCOME_CHANGED`. Every one of them carries the new
 * check result in `details`, so the wizard re-renders step 3 (§4.9.10).
 *
 * ── 2. A SYNC SERVICE THAT NO LONGER SELLS ITS CONNECTOR ────────────────────
 * The check decides a Sync Service row by the connector's kind alone. The write also
 * asks what the create asks at commit: the connector is still a listed Sync Service the
 * caller's vendor holds (`syncServicePairCreateSentinels`). When it is not, the write
 * refuses up front with `403 INTEGRATION_CONNECTOR_POWERED` and the check in `details`:
 * the row is connector-delivered and its owner no longer delivers it, so AECi moves it.
 * The same up-front step refuses an unchanged endpoint that is no longer listed with the
 * create's `404`, because the sentinel would otherwise abort every retry.
 *
 * ── 3. CLAIM AND MOVE ───────────────────────────────────────────────────────
 * On an unclaimed row whose owner on file is the caller, the batch first writes the
 * claim exactly as `POST /api/vendor/integrations/:id/claim` does (`planOwnerClaim`),
 * with its `integration.claimed` audit row and claim notices. The move's guarded UPDATE
 * then requires `claimed_at IS NOT NULL`, which that claim satisfies.
 *
 * ── 4. ONE BATCH ────────────────────────────────────────────────────────────
 * `buildMoveBatch` (`lib/integration-move-write.ts`), shared with the AECi move. A lost
 * race on any sentinel writes nothing. The handler re-runs the status check and answers
 * what it says, or `409 INTEGRATION_CHANGED_WHILE_SAVING` when it still allows the move.
 *
 * ── 4a. RENAME IN THE MOVE (AECI-2481, §4.9.15) ─────────────────────────────
 * An optional `name` renames the row in the same batch, on the owner edit's rules
 * (`moveRenameOf`): an empty name is `422 INTEGRATION_INVALID_VALUE`, the current name
 * is a no-op, and a change to a name AECi locked is `409 FIELD_LOCKED_BY_AECI`, also
 * when the lock lands between the read and the batch (`lockRaceRefusal`). The vendor's
 * own rename ends an AECi hide on the name, as the owner edit does (§11d.7). The by-id
 * search sync and the pair and product purges below already cover the new name.
 *
 * ── 5. AFTER COMMIT ─────────────────────────────────────────────────────────
 * The by-id Algolia sync of the row, the three products, the connector and the owner,
 * behind `dispatchHook`. Purge both pairs, each product's `product:` tag, the connector's
 * on a delivered row, a module's platform and siblings (`extensionHostSlugs`),
 * `vendor:{owner}`, `index:products`, `taxonomy` and `sitemap`. Re-crawl both pair URLs
 * and the product URLs on the create's rule (`vendorRecrawlEnabled`). The ownership
 * record is re-sent for every owned vendor the rows touch, the old product's included.
 */

import {
  ApiErrorCode,
  isSyncService,
  MoveIntegrationResponseSchema,
  MoveIntegrationSchema,
  type MoveIntegrationResponse,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { eq, isNotNull } from 'drizzle-orm';

import { getDb } from '../db/client';
import { isUniqueViolation } from '../db/errors';
import { connectorEvidencedPairs, integrations, vendors } from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { landedAuditEntries, type BatchStmt, type BatchTuple } from '../lib/audit';
import { auditActorType } from '../lib/authz';
import { lockRaceRefusal } from '../lib/field-overrides';
import { vendorEditHideClears } from '../lib/field-hides';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { pairPathFor } from '../lib/integration-contests';
import {
  checkIntegrationMove,
  moveRenameOf,
  toMoveCheckResponse,
  type IntegrationMoveCheck,
} from '../lib/integration-move';
import { buildMoveBatch, movePairTags } from '../lib/integration-move-write';
import { dispatchMirrorSync } from '../lib/ownership-sync';
import { extensionHostSlugs } from '../lib/product-extensions';
import { publicSiteBase } from '../lib/public-urls';
import { callerConnectorProduct, listedEndpoints } from '../lib/sync-service-pair-create';
import { dispatchOwnerWriteSearch, syncOwnerWriteSearch } from './integration-retire-write';
import {
  claimRefusalFor,
  hasUnresolvedConnector,
  planOwnerClaim,
  type ClaimTarget,
} from './vendor-integration-claims';
import { attestationEditRecrawl } from './vendor-recrawl';
import {
  afterVendorWrite,
  AUDIT_SOURCE,
  parseJsonBody,
  sessionVendorId,
  stampCauseProductPlan,
  vendorAuditEntry,
  vendorRecrawlEnabled,
  type VendorContext,
  type VendorRecrawl,
} from './vendor-shared';
import { isAbortError, runBatch } from '../db/batch';

/** An error that carries the new status check, so the wizard re-renders step 3. */
function moveError(
  status: number,
  code: ApiErrorCode,
  message: string,
  check: IntegrationMoveCheck,
): ApiError {
  return new ApiError(status, code, message, { details: toMoveCheckResponse(check) });
}

/**
 * The lane refusals of §4.9.7, in the lane table's order, or `null` when the move may
 * go ahead. Shared by the pre-batch step and the lost-race re-read.
 */
export function laneRefusal(check: IntegrationMoveCheck, expectedLane: 1 | 2): ApiError | null {
  switch (check.reason) {
    case 'retired':
      return moveError(
        409,
        ApiErrorCode.INTEGRATION_RETIRED,
        'This integration is retired. Restore it before you move it.',
        check,
      );
    case 'vetoed':
      return moveError(
        409,
        ApiErrorCode.INTEGRATION_VETOED,
        'A vendor of one of these products removed this integration, so it cannot move while the removal stands.',
        check,
      );
    case 'destination_vetoed':
      return moveError(
        409,
        ApiErrorCode.INTEGRATION_VETOED,
        'A vendor removed an integration between the new pair of products, so this integration cannot move onto it.',
        check,
      );
    case 'duplicate':
      return moveError(
        409,
        ApiErrorCode.INTEGRATION_MOVE_DUPLICATE,
        'An integration between the new pair of products is already on record, so this move would make a duplicate.',
        check,
      );
    case 'connector_delivered':
      return moveError(
        403,
        ApiErrorCode.INTEGRATION_CONNECTOR_POWERED,
        'This integration is delivered by a connector that is not a Sync Service. Ask AEC Integrations to move it.',
        check,
      );
    case 'not_owner':
      return moveError(
        403,
        ApiErrorCode.INTEGRATION_NOT_OWNER,
        'Another company maintains this integration, or no owner is on file. Ask AEC Integrations to move it.',
        check,
      );
    case 'company_change':
      return moveError(
        409,
        ApiErrorCode.INTEGRATION_MOVE_NEEDS_AECI,
        'This move changes the company on the integration, and that company has confirmed data, filed a request or started a conversation on it. Ask AEC Integrations to move it.',
        check,
      );
    default:
      break;
  }
  if (check.lane === 2 && expectedLane === 1) {
    return moveError(
      409,
      ApiErrorCode.INTEGRATION_MOVE_OUTCOME_CHANGED,
      'Something changed since you checked this move. It would now clear items. Review the new outcome and confirm again.',
      check,
    );
  }
  return null;
}

/** True for a sentinel abort (every one raises "malformed JSON") or a unique-key loss. */
function isMoveRaceError(error: unknown): boolean {
  if (isUniqueViolation(error)) return true;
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

/** The claim target, from the row the check already read. */
function claimTargetOf(check: IntegrationMoveCheck): ClaimTarget {
  const row = check.row;
  const evidenced = row.anchor === 'evidenced_pair';
  return {
    table: evidenced ? 'evidenced' : 'integrations',
    id: row.id,
    name: row.name,
    builtByVendorId: row.builtByVendorId,
    claimedAt: row.claimedAt,
    maintainedBy: row.maintainedBy,
    lastReviewedAt: row.lastReviewedAt,
    endpointIds: [row.productAId, row.productBId],
    connectorProductId: evidenced ? row.connectorProductId : null,
    connectorPowered: check.delivery !== 'direct',
    connectorUnresolved:
      !evidenced &&
      hasUnresolvedConnector({
        mechanismKind: row.mechanismKind,
        poweredByProductId: row.connectorProductId,
      }),
  };
}

/** Every refusal before the batch: the lanes, then the Sync Service's own hold. */
async function preBatchRefusal(
  db: Parameters<typeof checkIntegrationMove>[0],
  vendorId: string,
  check: IntegrationMoveCheck,
  expectedLane: 1 | 2,
): Promise<ApiError | null> {
  const lane = laneRefusal(check, expectedLane);
  if (lane) return lane;
  const move = check.move;
  if (check.delivery === 'sync_service' && move && check.row.connectorProductId) {
    const connector = await callerConnectorProduct(db, check.row.connectorProductId, vendorId);
    if (!connector || !isSyncService(connector.productRole, connector.connectorKind)) {
      return moveError(
        403,
        ApiErrorCode.INTEGRATION_CONNECTOR_POWERED,
        'Your company no longer lists the Sync Service that delivers this integration, so it cannot move it. Ask AEC Integrations to move it.',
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

export function createMoveIntegrationHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const integrationId = c.req.param('id');
    if (!integrationId) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing id', { field: 'id' });
    }
    const { db } = writeDb(c, dbFor);

    // 1. Shape.
    const body = await parseJsonBody(c, MoveIntegrationSchema);
    const proposal = { fromProductId: body.from_product_id, toProductId: body.to_product_id };
    const caller = { kind: 'vendor' as const, vendorId };

    // 2. The status check: its 404s and 400, then the lane refusals.
    const check = await checkIntegrationMove(db, caller, integrationId, proposal);
    const refusal = await preBatchRefusal(db, vendorId, check, body.expected_lane);
    if (refusal) throw refusal;
    const move = check.move!;
    const row = check.row;
    const entityType = row.anchor === 'evidenced_pair' ? 'connector_evidenced_pair' : 'integration';
    // AECI-2481: the rename's own refusals (422, 409 FIELD_LOCKED_BY_AECI), after the lanes.
    const rename = moveRenameOf(check, body.name);

    // 3. Claim and move: the claim's own refusals (already claimed cannot happen here;
    //    an unrecorded connector can), then its statements, first in the batch.
    const now = new Date().toISOString();
    let claimStmts: BatchStmt[] = [];
    let claimAudits: AuditLogEntry[] = [];
    if (check.claimAndMove) {
      // The claim's notices quote the name the row has after the move (AECI-2481).
      const target = { ...claimTargetOf(check), ...(rename ? { name: rename.to } : {}) };
      const claimRefusal = await claimRefusalFor(db, vendorId, target);
      if (claimRefusal) throw claimRefusal;
      const plan = await planOwnerClaim(c, db, target, vendorId, now);
      claimStmts = plan.stmts;
      claimAudits = plan.audits;
    }

    // The cause product (AECI-1184 / AECI-1376): the connector on a Sync Service row,
    // as its create names it; else the caller's own endpoint after the move.
    const holds = (ids: readonly string[]) => ids.includes(vendorId);
    const causeProductId =
      check.delivery === 'sync_service'
        ? row.connectorProductId
        : holds(move.toHolderIds)
          ? move.toProductId
          : holds(move.unchangedHolderIds)
            ? move.unchangedProductId
            : null;

    const ownerRow = await db.query.vendors.findFirst({
      columns: { slug: true },
      where: eq(vendors.id, vendorId),
    });
    if (!ownerRow) throw notFoundError('vendor', { id: vendorId });

    const actor = { actorId: session.userId, actorType: auditActorType(session) };
    const stampEntry = (entry: AuditLogEntry) => {
      stampCauseProductPlan(c, entry, causeProductId);
      return vendorAuditEntry(c, entry);
    };
    const batch = buildMoveBatch(db, {
      check,
      actor,
      source: AUDIT_SOURCE,
      now,
      connectorHolderVendorId: vendorId,
      guard:
        row.anchor === 'evidenced_pair'
          ? isNotNull(connectorEvidencedPairs.claimedAt)
          : isNotNull(integrations.claimedAt),
      ownerStamps: true,
      metadata: { vendorId, ...(check.claimAndMove ? { claimAndMove: true } : {}) },
      stampEntry,
      rename,
    });
    // §11d.7: the vendor's own rename ends an AECi hide on the name, as the edit does.
    const hideClear = rename
      ? await vendorEditHideClears(db, {
          entityType,
          entityId: row.id,
          changedFields: ['name'],
          actor,
          stampEntry,
          at: now,
          source: AUDIT_SOURCE,
        })
      : { stmts: [], audits: [] };

    try {
      await runBatch(db, [...claimStmts, ...batch.stmts, ...hideClear.stmts] as BatchTuple);
    } catch (error) {
      if (!isMoveRaceError(error)) throw error;
      // A lock AECi set on the name since the read: the owner edit's 409.
      if (rename) {
        const locked = await lockRaceRefusal(db, entityType, row.id, ['name']);
        if (locked) throw locked;
      }
      // Nothing was written. Answer what the read says now, so a race and a pre-check a
      // moment later agree.
      const again = await checkIntegrationMove(db, caller, integrationId, proposal);
      throw (
        (await preBatchRefusal(db, vendorId, again, body.expected_lane)) ??
        new ApiError(
          409,
          ApiErrorCode.INTEGRATION_CHANGED_WHILE_SAVING,
          'This integration changed while it was being moved. Reload and try again.',
          { details: toMoveCheckResponse(again) },
        )
      );
    }

    // ── After commit ─────────────────────────────────────────────────────────
    const productIds = [move.fromProductId, move.toProductId, move.unchangedProductId];
    const connectorId = check.delivery === 'direct' ? null : row.connectorProductId;
    dispatchOwnerWriteSearch(
      c,
      'vendor-move-algolia',
      syncOwnerWriteSearch(
        c,
        db,
        {
          integrations: [row.id],
          products: connectorId ? [...productIds, connectorId] : productIds,
          vendors: [vendorId],
          // AECI-1897: the vendor count is reach, so every vendor of a product the row
          // left, joined or kept re-indexes.
          vendorsOfProducts: productIds,
        },
        'aeci.api.vendor.move_algolia_sync_failed',
      ),
    );

    // §14.12: a module's platform and siblings, read post-commit as promote does.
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
        `vendor:${ownerRow.slug}`,
        'index:products',
        'taxonomy',
        'sitemap',
      ]),
    ];
    const base = publicSiteBase(c.env);
    let recrawl: VendorRecrawl | undefined;
    if (vendorRecrawlEnabled(c) && base) {
      const to = attestationEditRecrawl(base, batch.toPairSlugs[0], batch.toPairSlugs[1]);
      const from = attestationEditRecrawl(base, batch.fromPairSlugs[0], batch.fromPairSlugs[1]);
      const seen = new Set<string>();
      recrawl = {
        indexNow: [...new Set([...to.indexNow, ...from.indexNow])],
        gsc: [...to.gsc, ...from.gsc].filter((entry) =>
          seen.has(entry.url) ? false : (seen.add(entry.url), true),
        ),
        productId: causeProductId,
      };
    }
    const landedClears = hideClear.audits.length
      ? await landedAuditEntries(db, hideClear.audits)
      : [];
    const audits = [...claimAudits, ...batch.audits, ...landedClears];
    afterVendorWrite(c, tags, audits, recrawl, db);
    // The edge's own rows resolve its NEW endpoints, so the owned vendors of the product
    // it left are named here. `dispatchMirrorSync` reads only the entity it is handed.
    dispatchMirrorSync(
      c,
      {
        actorId: session.userId,
        actorType: auditActorType(session),
        action: 'integration.endpoint_moved',
        entityType: 'product',
        entityId: move.fromProductId,
      },
      'vendor',
      db,
    );

    const products =
      batch.productAId === move.toProductId
        ? { a: move.toProduct, b: move.changedSlot === 'a' ? check.productB : check.productA }
        : { a: move.changedSlot === 'a' ? check.productB : check.productA, b: move.toProduct };
    const response: MoveIntegrationResponse = {
      integration: {
        id: row.id,
        anchor: row.anchor,
        lane: check.lane as 1 | 2,
        from_product_id: move.fromProductId,
        to_product_id: move.toProductId,
        products,
        frame_reversed: move.frameReversed,
        claimed_now: check.claimAndMove,
        claimed_at: row.claimedAt ?? now,
        maintained_by: 'vendor',
        last_reviewed_at: now,
        updated_at: now,
        pair_path: pairPathFor(batch.toPairSlugs)!,
        previous_pair_path: pairPathFor(batch.fromPairSlugs)!,
      },
      outcome: check.outcome!,
    };
    validateResponseInDev(c.env, () => MoveIntegrationResponseSchema.parse(response));
    return json(response);
  };
}
