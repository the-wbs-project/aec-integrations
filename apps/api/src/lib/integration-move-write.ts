/**
 * The batch of an integration move (AECI-2448 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.5,
 * §4.9.7). Shared by the owner's move (`routes/vendor-integration-move.ts`) and the
 * AECi move (AECI-2452, §4.9.9), which passes an admin actor and `source: 'admin'`.
 *
 * {@link buildMoveBatch} takes the status check of `lib/integration-move.ts` and turns
 * it into ONE `db.batch`. It never re-reads what the check returned. The statements,
 * in order:
 *
 *   0. Snapshot sentinels: the open contests, the open reports and (on a reversed
 *      frame) the claims and vendor slots are still the ones the check read. A row
 *      filed or changed in between aborts the batch, so nothing is closed, kept or
 *      reversed on a stale read.
 *   1. The destination sentinel (§4.9.7 step 3). It runs BEFORE the guarded UPDATE,
 *      because after it the moved row itself sits on the new pair key and would match.
 *      Direct row: no strong match on the new pair (`strongMatchWhere`). Sync Service
 *      row: the create's three (`syncServicePairCreateSentinels`), so the connector is
 *      still the holder's listed Sync Service, both endpoints are listed, and nothing
 *      blocks the new key (`syncServicePairBlockWhere`, a removal in force included).
 *   2. The guarded UPDATE of the product columns (step 1), then `ownerWriteSentinel`
 *      (step 2). Keyed on the owner, `retired_at IS NULL`, `vetoed_at IS NULL`, both
 *      endpoints and the connector as read, plus the caller's own guard. A rename
 *      (AECI-2481, §4.9.15) writes `name` in the same UPDATE, keyed also on the name as
 *      read, after a sentinel that aborts when AECi locked the name since the read.
 *   3. On a reversed frame (a pair only): every claim's direction, every vendor slot,
 *      and the direction on each open `direction` contest and data flow report (step 4).
 *   4. The `integration_endpoint_moves` row for the old pair (step 5).
 *   5. The `integration.endpoint_moved` audit row (step 6).
 *   6. Retractions of other vendors' confirmations (step 7).
 *   7. The changed side's links: re-keyed, or deleted on a change of company (step 8).
 *   8. On a Sync Service row with a change of company, the leaving company's open
 *      contests and reports close as `withdrawn` (step 9). The AECi move (`aeci`) does
 *      the same on a direct row, and closes the leaving company's private threads
 *      through the deleted-claim path (§4.9.9, ruling 6).
 *   9. One `integration_move` notice per vendor of the three products, less the owner
 *      (step 10).
 *  10. `integration_count` for the product left and the product joined, then the
 *      stored taxonomy counts (step 11).
 *
 * Every sentinel raises "malformed JSON". The caller answers any of them by re-running
 * the status check, as every owner write does (`isOwnerWriteRaceError`).
 */

import {
  ApiErrorCode,
  type IntegrationContestField,
  type IntegrationMoveLane,
  type IntegrationMoveProduct,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  attestations,
  claims,
  claimThreads,
  connectorEvidencedPairs,
  integrationEndpointMoves,
  integrationFieldChallenges,
  integrations,
  integrationVendorLinks,
  syncServicePairContests,
} from '../db/schema';
import { ApiError } from '../errors';
import { pairCacheTag } from '../routes/promote-pair';
import { closeWorkflow } from '../routes/vendor-contests';
import {
  INTEGRATION_LINK_REMOVED_ACTION,
  INTEGRATION_LINK_SET_ACTION,
} from '../routes/vendor-integration-links';
import { NOTIFICATION_SENT_ACTION } from './attestation-notify';
import { auditInsert, type BatchStmt } from './audit';
import { planMovedThreadCloses } from './claim-thread-lifecycle';
import { flipClaimDirection, reframeOpAudit, type ReframeOp } from './claim-frame';
import {
  CONTEST_ENTITY_TYPE,
  contestNotificationAudit,
  contestStillOpenSentinel,
} from './integration-contests';
import { fieldsUnlockedSentinel } from './field-overrides';
import type {
  IntegrationMoveCheck,
  IntegrationMoveFacts,
  MoveClaim,
  MoveRename,
} from './integration-move';
import { ownerWriteSentinel } from './integration-owner-writes';
import { strongMatchWhere } from './integration-twins';
import type { PortalNotificationId } from './notifications/registry';
import { integrationCountRecomputeStmt } from './recompute-counts';
import {
  PAIR_CONTEST_ENTITY_TYPE,
  pairContestChangedSentinel,
  pairWorkflowStepStmts,
} from './sync-service-pair-contests';
import { syncServicePairCreateSentinels } from './sync-service-pair-create';
import { taxonomyCountRecomputeStmts } from './taxonomy-counts';
import { abortIf } from '../db/batch';
import { jsonEach } from '../db/dialect';

/** The action promote writes for an endpoint re-point. The move writes the same one. */
export const INTEGRATION_ENDPOINT_MOVED_ACTION = 'integration.endpoint_moved';

/** `metadata.kind` on the `notification.sent` row a move writes. */
export const MOVE_NOTIFICATION_KIND = 'integration_move';

/** `audit_log.action` of a direction reversed on an open contest or report. */
export const CONTEST_REFRAMED_ACTION = 'integration.contest.reframed';
export const PAIR_CONTEST_REFRAMED_ACTION = 'integration.pair_contest.reframed';

/** The reason a move closes a contest or report, on its row and its workflow. */
export const MOVE_CLOSED_REASON = 'integration moved to another product';

/** The token the move's own snapshot sentinels raise. */
const MOVE_CHANGED_TOKEN = 'integration-move-changed';

/** The token the direct row's destination sentinel raises. */
const MOVE_DESTINATION_TOKEN = 'integration-move-destination';

type Actor = { actorId: string | null; actorType: AuditLogEntry['actorType'] };

/** What one vendor of the three products kept, lost, or had re-keyed. Counts only. */
export interface MoveNoticeCounts {
  readonly confirmations: number;
  readonly contests: number;
  readonly reports: number;
  readonly links: number;
}

/** What an `integration_move` notice records. `vendorId` is the RECIPIENT. */
export interface MoveNotificationMetadata {
  kind: typeof MOVE_NOTIFICATION_KIND;
  notificationId: Extract<PortalNotificationId, 'portal-integration-move'>;
  vendorId: string;
  integrationId: string;
  anchor: 'integration' | 'evidenced_pair';
  integrationName: string | null;
  ownerVendorId: string | null;
  ownerName: string | null;
  /** Which of the three products the recipient holds. A vendor of two gets one row,
   *  under the first that applies in this order. */
  role: 'left' | 'joined' | 'unchanged';
  fromProduct: IntegrationMoveProduct;
  toProduct: IntegrationMoveProduct;
  unchangedProduct: IntegrationMoveProduct;
  sameCompany: boolean;
  inFamily: boolean;
  /** What of the recipient's own was kept, cleared or re-keyed. */
  kept: MoveNoticeCounts;
  cleared: MoveNoticeCounts;
  rekeyed: MoveNoticeCounts;
  fromPairSlugs: readonly [string, string];
  pairSlugs: readonly [string, string];
  /** `vendor-portal` or `admin`. */
  source: string;
}

export interface MoveBatchInput {
  /** The status check, with a proposal and a lane of 1 or 2. */
  readonly check: IntegrationMoveCheck;
  readonly actor: Actor;
  /** `metadata.source` on every audit row: `vendor-portal`, or `admin` (§4.9.9). */
  readonly source: string;
  readonly now: string;
  /**
   * The vendor whose listed Sync Service the connector must still be at commit (the
   * create's first sentinel). The caller's vendor on the owner's move, the owner on
   * file on the AECi move.
   */
  readonly connectorHolderVendorId: string | null;
  /** The caller's own guard on the UPDATE, beside the move's. The owner's move passes
   *  `claimed_at IS NOT NULL`, which a claim earlier in the same batch satisfies. */
  readonly guard?: SQL;
  /** §13.9's maintenance transfer and `vendor_edited_at`, as on any owner write. */
  readonly ownerStamps: boolean;
  /** Extra `metadata` on the `integration.endpoint_moved` row (the vendor id, or the
   *  AECi reason and its visibility). */
  readonly metadata: Record<string, unknown>;
  /** Stamps each non-notice audit row with the session's vendor and plan, as
   *  `vendorAuditEntry` does. Identity on the AECi move. */
  readonly stampEntry: (entry: AuditLogEntry) => AuditLogEntry;
  /**
   * The AECi move (AECI-2452, §4.9.9). On a change of company it also closes what the
   * leaving company filed or said on a DIRECT row, which lane 3 keeps from the owner's
   * move: its open contests, as on a Sync Service row, and its open private threads,
   * through the deleted-claim path (ruling 6). Absent or false on the owner's move,
   * whose batch is unchanged.
   */
  readonly aeci?: boolean;
  /**
   * AECI-2481 (§4.9.15): the new name, from `moveRenameOf`, written on the moved row in
   * this batch. Its `{ from, to }` joins the `integration.endpoint_moved` row's
   * `metadata.name`, and every notice the batch writes quotes the new name. `null` or
   * absent: the name stays. Never a field lock, on either path.
   */
  readonly rename?: MoveRename | null;
}

export interface MoveBatch {
  readonly stmts: BatchStmt[];
  /** Every audit row the batch inserts, notices included, for the post-commit forward. */
  readonly audits: AuditLogEntry[];
  /** The row's name after the move (AECI-2481), for the caller's own notices. */
  readonly integrationName: string | null;
  /** The old and new pair, as slugs. */
  readonly fromPairSlugs: readonly [string, string];
  readonly toPairSlugs: readonly [string, string];
  /** The row's two endpoints after the move, as stored. */
  readonly productAId: string;
  readonly productBId: string;
  readonly retractedConfirmationIds: readonly string[];
  readonly closedContestIds: readonly string[];
  readonly closedReportIds: readonly string[];
  /** The private threads the AECi move closed. Always empty on the owner's move. */
  readonly closedThreadIds: readonly string[];
  readonly recipients: readonly string[];
}

/** `a_to_b` ↔ `b_to_a`. `both` and `NULL` are their own mirror. */
function flip(value: string | null): string | null {
  return value === null ? null : flipClaimDirection(value);
}

/** Aborts the batch when `predicate` holds. Selects FROM `ONE_ROW`, so it runs once. */
function abortWhen(db: Db, predicate: SQL, token: string): BatchStmt {
  return abortIf(db, sql`${predicate}`, token);
}

/** "These ids, and no others, match `where` in `table`." One bound JSON list. */
function exactIdSetSentinel(
  db: Db,
  table: SQL,
  idColumn: SQL,
  where: SQL,
  ids: readonly string[],
): BatchStmt {
  const list = JSON.stringify([...ids]);
  return abortWhen(
    db,
    sql`(SELECT count(*) FROM ${table} WHERE ${where}) <> ${ids.length} OR (SELECT count(*) FROM ${table} WHERE ${where} AND ${idColumn} IN (SELECT value FROM ${jsonEach(list)})) <> ${ids.length}`,
    MOVE_CHANGED_TOKEN,
  );
}

/** A claim direction step, guarded on the direction it leaves. */
interface ClaimStep {
  readonly claimId: string;
  readonly from: string;
  readonly to: string;
}

/**
 * The claim half of a frame reversal, keeping every claim's id on its real flow, so its
 * owner answers, corrections, reports and threads (all keyed by `claim_id`) stay right.
 *
 * `claims_identity_key (anchor_id, data_object_id, direction)` is checked row by row,
 * so a data object with both one-way claims cannot flip them directly. They rotate
 * through `both` instead: `a_to_b → both`, `b_to_a → a_to_b`, `both → b_to_a`. When the
 * data object also has a `both` claim no value is free, and the move is refused
 * (`409 INTEGRATION_MOVE_FRAME_CONFLICT`). Promote's `planClaimReframe` swaps contents
 * on that collision instead, which would leave the children on the wrong flow.
 *
 * Pure. `steps` is the statement order. `final` is each claim's net change, for audit.
 */
export function planMoveClaimFlip(
  rows: readonly MoveClaim[],
): { steps: ClaimStep[]; final: ClaimStep[] } | 'conflict' {
  const byDataObject = new Map<string, MoveClaim[]>();
  for (const claim of rows) {
    const list = byDataObject.get(claim.dataObjectId) ?? [];
    list.push(claim);
    byDataObject.set(claim.dataObjectId, list);
  }
  const steps: ClaimStep[] = [];
  const final: ClaimStep[] = [];
  // Data objects in id order, so the plan is deterministic. An id ordering stays BINARY.
  for (const key of [...byDataObject.keys()].sort()) {
    const group = byDataObject.get(key)!;
    const x = group.find((c) => c.direction === 'a_to_b');
    const y = group.find((c) => c.direction === 'b_to_a');
    const z = group.find((c) => c.direction === 'both');
    if (x && y) {
      if (z) return 'conflict';
      steps.push(
        { claimId: x.id, from: 'a_to_b', to: 'both' },
        { claimId: y.id, from: 'b_to_a', to: 'a_to_b' },
        { claimId: x.id, from: 'both', to: 'b_to_a' },
      );
      final.push(
        { claimId: x.id, from: 'a_to_b', to: 'b_to_a' },
        { claimId: y.id, from: 'b_to_a', to: 'a_to_b' },
      );
      continue;
    }
    const oneWay = x ?? y;
    if (oneWay) {
      const step = {
        claimId: oneWay.id,
        from: oneWay.direction,
        to: flipClaimDirection(oneWay.direction),
      };
      steps.push(step);
      final.push(step);
    }
  }
  return { steps, final };
}

/** The new pair's slugs and the old one's, from the check's product facts. */
function pairSlugsOf(
  check: IntegrationMoveCheck,
  move: IntegrationMoveFacts,
): { from: [string, string]; to: [string, string] } {
  const unchanged = move.changedSlot === 'a' ? check.productB : check.productA;
  return {
    from: [check.productA.slug, check.productB.slug],
    to:
      move.changedSlot === 'a'
        ? [move.toProduct.slug, unchanged.slug]
        : [unchanged.slug, move.toProduct.slug],
  };
}

const sortedPair = (pair: readonly [string, string]): [string, string] =>
  pair[0] <= pair[1] ? [pair[0], pair[1]] : [pair[1], pair[0]];

const zero: MoveNoticeCounts = { confirmations: 0, contests: 0, reports: 0, links: 0 };

/**
 * Build the move's one batch. Throws `409 INTEGRATION_MOVE_FRAME_CONFLICT` before any
 * statement exists when a reversed frame cannot be written (see
 * {@link planMoveClaimFlip}). The caller has already refused every lane but 1 and 2.
 */
export function buildMoveBatch(db: Db, input: MoveBatchInput): MoveBatch {
  const { check, actor, source, now } = input;
  const move = check.move;
  if (!move || (check.lane !== 1 && check.lane !== 2)) {
    throw new Error('buildMoveBatch: the check names no movable proposal');
  }
  const lane: IntegrationMoveLane = check.lane;
  const row = check.row;
  const evidenced = row.anchor === 'evidenced_pair';
  const entityType = evidenced ? 'connector_evidenced_pair' : 'integration';
  const ownerId = row.builtByVendorId;
  const slugs = pairSlugsOf(check, move);
  const stmts: BatchStmt[] = [];
  const audits: AuditLogEntry[] = [];
  const insert = (entry: AuditLogEntry) => {
    const stamped = entry.action === NOTIFICATION_SENT_ACTION ? entry : input.stampEntry(entry);
    audits.push(stamped);
    stmts.push(auditInsert(db, stamped));
  };
  const leaving = new Set(move.leavingVendorIds);
  const changeOfCompany = !move.sameCompany;
  const rename = input.rename ?? null;
  // Every notice quotes the row as it reads after the move.
  const integrationName = rename ? rename.to : row.name;

  // ── What this move clears (§4.9.5), decided once ────────────────────────────
  // Other vendors' confirmations: kept in family, whatever the company change, and
  // retracted otherwise (§4.9.1 rulings 1 and 9).
  const retracted =
    check.delivery !== 'direct' || move.inFamily ? [] : [...check.otherConfirmations];
  // A Sync Service row with a change of company: the leaving company's open contests
  // and reports close (step 9). On a direct row lane 3 stops a vendor's move first, so
  // only the AECi move closes them there (§4.9.9).
  const aeciCompanyChange = input.aeci === true && changeOfCompany;
  const closesRequests =
    changeOfCompany && (check.delivery === 'sync_service' || aeciCompanyChange);
  const closedContests = closesRequests
    ? check.openContests.filter((c) => leaving.has(c.submitterVendorId))
    : [];
  const closedReports = closesRequests
    ? check.openReports.filter((r) => leaving.has(r.submitterVendorId))
    : [];
  const closedContestIds = new Set(closedContests.map((c) => c.id));
  const closedReportIds = new Set(closedReports.map((r) => r.id));
  // Ruling 6: the AECi move closes each open thread with the company that leaves.
  const dataObjectOf = new Map(check.claims.map((c) => [c.id, c.dataObjectId]));
  const closedThreads = aeciCompanyChange
    ? check.openThreads.flatMap((t) =>
        t.claimId !== null &&
        dataObjectOf.has(t.claimId) &&
        (leaving.has(t.vendorAId) || leaving.has(t.vendorBId))
          ? [{ id: t.id, claimId: t.claimId, dataObjectId: dataObjectOf.get(t.claimId)! }]
          : [],
      )
    : [];

  // ── A reversed frame, planned before anything is pushed ─────────────────────
  const claimFlip = move.frameReversed ? planMoveClaimFlip(check.claims) : null;
  if (claimFlip === 'conflict') {
    throw new ApiError(
      409,
      ApiErrorCode.INTEGRATION_MOVE_FRAME_CONFLICT,
      'A data flow on this integration is listed both ways and as two-way at once, so its directions cannot be turned for the new pair. Ask AEC Integrations to tidy the data flows first.',
    );
  }

  // ── 0. Snapshot sentinels ───────────────────────────────────────────────────
  const contestAnchorWhere = evidenced
    ? eq(integrationFieldChallenges.evidencedPairId, row.id)
    : eq(integrationFieldChallenges.integrationId, row.id);
  const reportAnchorWhere = evidenced
    ? eq(syncServicePairContests.evidencedPairId, row.id)
    : eq(syncServicePairContests.integrationId, row.id);
  const claimAnchorWhere = evidenced
    ? eq(claims.connectorEvidencedPairId, row.id)
    : eq(claims.integrationId, row.id);
  stmts.push(
    exactIdSetSentinel(
      db,
      sql`${integrationFieldChallenges}`,
      sql`${integrationFieldChallenges.id}`,
      and(contestAnchorWhere, eq(integrationFieldChallenges.status, 'open'))!,
      check.openContests.map((c) => c.id),
    ),
    exactIdSetSentinel(
      db,
      sql`${syncServicePairContests}`,
      sql`${syncServicePairContests.id}`,
      and(reportAnchorWhere, eq(syncServicePairContests.status, 'open'))!,
      check.openReports.map((r) => r.id),
    ),
  );
  if (aeciCompanyChange) {
    // A thread opened with the leaving company after the read would stay open on a
    // claim that now sits between two other companies.
    stmts.push(
      exactIdSetSentinel(
        db,
        sql`${claimThreads}`,
        sql`${claimThreads.id}`,
        and(
          sql`${claimThreads.claimId} IN (SELECT ${claims.id} FROM ${claims} WHERE ${claimAnchorWhere})`,
          isNull(claimThreads.closedAt),
        )!,
        check.openThreads.map((t) => t.id),
      ),
    );
  }
  if (retracted.length > 0 || (check.delivery === 'direct' && !move.inFamily)) {
    // A confirmation added after the read would survive a move that clears the rest.
    stmts.push(
      exactIdSetSentinel(
        db,
        sql`${attestations}`,
        sql`${attestations.id}`,
        and(
          sql`${attestations.claimId} IN (SELECT ${claims.id} FROM ${claims} WHERE ${claimAnchorWhere})`,
          isNull(attestations.retractedAt),
          sql`${attestations.source} <> 'aeci'`,
          ownerId === null
            ? sql`1 = 1`
            : sql`${attestations.attestedByVendorId} IS DISTINCT FROM ${ownerId}`,
        )!,
        check.otherConfirmations.map((a) => a.id),
      ),
    );
  }
  if (move.frameReversed) {
    // Every claim and vendor slot is reversed, so each must be the one read.
    stmts.push(
      exactIdSetSentinel(
        db,
        sql`${claims}`,
        sql`${claims.id}`,
        claimAnchorWhere,
        check.claims.map((c) => c.id),
      ),
      exactIdSetSentinel(
        db,
        sql`${attestations}`,
        sql`${attestations.id}`,
        and(
          sql`${attestations.claimId} IN (SELECT ${claims.id} FROM ${claims} WHERE ${claimAnchorWhere})`,
          sql`${attestations.source} IN ('vendor_a', 'vendor_b')`,
        )!,
        move.slotAttestations.map((a) => a.id),
      ),
    );
  }

  // ── 1. The destination sentinel (step 3), ahead of the UPDATE ────────────────
  const newKey = {
    productAId: move.newProductAId < move.newProductBId ? move.newProductAId : move.newProductBId,
    productBId: move.newProductAId < move.newProductBId ? move.newProductBId : move.newProductAId,
  };
  if (check.delivery === 'sync_service' && row.connectorProductId) {
    stmts.push(
      ...syncServicePairCreateSentinels(db, input.connectorHolderVendorId ?? '', {
        connectorProductId: row.connectorProductId,
        ...newKey,
      }),
    );
  } else {
    stmts.push(
      abortWhen(
        db,
        sql`EXISTS (SELECT 1 FROM ${integrations} WHERE ${strongMatchWhere({
          productIds: [move.newProductAId, move.newProductBId],
          poweredByProductId: null,
          ownerVendorId: ownerId,
          excludeIds: [row.id],
        })})`,
        MOVE_DESTINATION_TOKEN,
      ),
    );
  }

  // ── 2. The guarded UPDATE (step 1) and its sentinel (step 2) ─────────────────
  const stamps = input.ownerStamps
    ? { maintainedBy: 'vendor' as const, lastReviewedAt: now, vendorEditedAt: now }
    : {};
  const newDirection = move.frameReversed ? flip(row.direction) : row.direction;
  if (rename) {
    // A lock AECi set after the read aborts the move here, as on the owner edit.
    const lockSentinel = fieldsUnlockedSentinel(db, entityType, row.id, ['name']);
    if (lockSentinel) stmts.push(lockSentinel);
  }
  if (evidenced) {
    const p = connectorEvidencedPairs;
    stmts.push(
      db
        .update(p)
        .set({
          productAId: move.newProductAId,
          productBId: move.newProductBId,
          ...(move.frameReversed ? { direction: newDirection } : {}),
          ...(rename ? { name: rename.to } : {}),
          ...stamps,
          updatedAt: now,
        })
        .where(
          and(
            eq(p.id, row.id),
            ownerId === null ? isNull(p.builtByVendorId) : eq(p.builtByVendorId, ownerId),
            isNull(p.retiredAt),
            isNull(p.vetoedAt),
            eq(p.productAId, row.productAId),
            eq(p.productBId, row.productBId),
            eq(p.connectorProductId, row.connectorProductId ?? ''),
            ...(move.frameReversed
              ? [sql`${p.direction} IS NOT DISTINCT FROM ${row.direction}`]
              : []),
            ...(rename ? [sql`${p.name} IS NOT DISTINCT FROM ${row.name}`] : []),
            ...(input.guard ? [input.guard] : []),
          ),
        ),
    );
  } else {
    const i = integrations;
    stmts.push(
      db
        .update(i)
        .set({
          ...(move.changedSlot === 'a'
            ? { sourceProductId: move.toProductId }
            : { targetProductId: move.toProductId }),
          ...(rename ? { name: rename.to } : {}),
          ...stamps,
          updatedAt: now,
        })
        .where(
          and(
            eq(i.id, row.id),
            ownerId === null ? isNull(i.builtByVendorId) : eq(i.builtByVendorId, ownerId),
            isNull(i.retiredAt),
            isNull(i.vetoedAt),
            eq(i.sourceProductId, row.productAId),
            eq(i.targetProductId, row.productBId),
            sql`${i.poweredByProductId} IS NOT DISTINCT FROM ${row.connectorProductId}`,
            ...(rename ? [sql`${i.name} IS NOT DISTINCT FROM ${row.name}`] : []),
            ...(input.guard ? [input.guard] : []),
          ),
        ),
    );
  }
  stmts.push(ownerWriteSentinel(db));

  // ── 3. The frame reversal (step 4) ──────────────────────────────────────────
  const reframeOps: ReframeOp[] = [];
  if (claimFlip) {
    for (const step of claimFlip.steps) {
      stmts.push(
        db
          .update(claims)
          .set({ direction: step.to, updatedAt: now })
          .where(and(eq(claims.id, step.claimId), eq(claims.direction, step.from))),
        ownerWriteSentinel(db),
      );
    }
    for (const step of claimFlip.final) {
      reframeOps.push({ kind: 'claim.direction', ...step });
    }
    // Vendor slots. A claim with both slots live rotates through a retracted state,
    // which the partial unique key (`WHERE retracted_at IS NULL`) does not see.
    const byClaim = new Map<string, typeof move.slotAttestations>();
    for (const a of move.slotAttestations) {
      byClaim.set(a.claimId, [...(byClaim.get(a.claimId) ?? []), a]);
    }
    for (const [, group] of [...byClaim.entries()].sort(([x], [y]) => (x < y ? -1 : 1))) {
      const liveA = group.find((a) => a.retractedAt === null && a.source === 'vendor_a');
      const liveB = group.find((a) => a.retractedAt === null && a.source === 'vendor_b');
      for (const a of group) {
        const to = a.source === 'vendor_a' ? 'vendor_b' : 'vendor_a';
        reframeOps.push({ kind: 'attestation.source', attestationId: a.id, from: a.source, to });
        if (liveA && liveB && a === liveA) continue;
        if (liveA && liveB && a === liveB) continue;
        stmts.push(
          db
            .update(attestations)
            .set({ source: to, updatedAt: now })
            .where(and(eq(attestations.id, a.id), eq(attestations.source, a.source))),
          ownerWriteSentinel(db),
        );
      }
      if (liveA && liveB) {
        stmts.push(
          db
            .update(attestations)
            .set({ source: 'vendor_b', retractedAt: now, updatedAt: now })
            .where(and(eq(attestations.id, liveA.id), isNull(attestations.retractedAt))),
          ownerWriteSentinel(db),
          db
            .update(attestations)
            .set({ source: 'vendor_a', updatedAt: now })
            .where(and(eq(attestations.id, liveB.id), isNull(attestations.retractedAt))),
          ownerWriteSentinel(db),
          db.update(attestations).set({ retractedAt: null }).where(eq(attestations.id, liveA.id)),
        );
      }
    }
    for (const op of reframeOps) {
      insert({
        ...actor,
        ...reframeOpAudit(op),
        metadata: { source, integrationId: row.id, cause: 'integration_moved' },
      });
    }
    // Open `direction` contests and open data flow reports that stay open.
    for (const contest of check.openContests) {
      if (contest.field !== 'direction' || closedContestIds.has(contest.id)) continue;
      const after = {
        current_value: flip(contest.currentValue),
        proposed_value: flip(contest.proposedValue),
      };
      stmts.push(
        db
          .update(integrationFieldChallenges)
          .set({
            currentValue: after.current_value,
            proposedValue: after.proposed_value,
            updatedAt: now,
          })
          .where(
            and(
              eq(integrationFieldChallenges.id, contest.id),
              eq(integrationFieldChallenges.status, 'open'),
            ),
          ),
        contestStillOpenSentinel(db, contest.id),
      );
      insert({
        ...actor,
        action: CONTEST_REFRAMED_ACTION,
        entityType: CONTEST_ENTITY_TYPE,
        entityId: contest.id,
        beforeState: { current_value: contest.currentValue, proposed_value: contest.proposedValue },
        afterState: after,
        metadata: { source, integrationId: row.id, cause: 'integration_moved' },
      });
    }
    for (const report of check.openReports) {
      if (closedReportIds.has(report.id)) continue;
      if (report.currentDirection === null && report.proposedDirection === null) continue;
      const after = {
        current_direction: flip(report.currentDirection),
        proposed_direction: flip(report.proposedDirection),
      };
      stmts.push(
        db
          .update(syncServicePairContests)
          .set({
            currentDirection: after.current_direction,
            proposedDirection: after.proposed_direction,
            updatedAt: now,
          })
          .where(
            and(
              eq(syncServicePairContests.id, report.id),
              eq(syncServicePairContests.status, 'open'),
            ),
          ),
        pairContestChangedSentinel(db),
      );
      insert({
        ...actor,
        action: PAIR_CONTEST_REFRAMED_ACTION,
        entityType: PAIR_CONTEST_ENTITY_TYPE,
        entityId: report.id,
        beforeState: {
          current_direction: report.currentDirection,
          proposed_direction: report.proposedDirection,
        },
        afterState: after,
        metadata: { source, integrationId: row.id, cause: 'integration_moved' },
      });
    }
  }

  // ── 4. The redirect row (step 5): the old pair's slugs, in canonical order ───
  const [fromA, fromB] = sortedPair(slugs.from);
  stmts.push(
    db
      .insert(integrationEndpointMoves)
      .values({
        integrationId: row.id,
        fromProductASlug: fromA,
        fromProductBSlug: fromB,
        movedAt: now,
      })
      // A row that once left this pair, came back and leaves again: the newer move wins
      // the redirect's `moved_at` order.
      .onConflictDoUpdate({
        target: [
          integrationEndpointMoves.integrationId,
          integrationEndpointMoves.fromProductASlug,
          integrationEndpointMoves.fromProductBSlug,
        ],
        set: { movedAt: now },
      }),
  );

  // ── 5. The `integration.endpoint_moved` audit row (step 6) ──────────────────
  insert({
    ...actor,
    action: INTEGRATION_ENDPOINT_MOVED_ACTION,
    entityType,
    entityId: row.id,
    beforeState: {
      productIds: [row.productAId, row.productBId].sort(),
      productSlugs: sortedPair(slugs.from),
    },
    afterState: {
      productIds: [move.newProductAId, move.newProductBId].sort(),
      productSlugs: sortedPair(slugs.to),
    },
    metadata: {
      source,
      ...input.metadata,
      lane,
      fromProductId: move.fromProductId,
      toProductId: move.toProductId,
      sameCompany: move.sameCompany,
      inFamily: move.inFamily,
      frameReversed: move.frameReversed,
      confirmationsReset: retracted.length,
      ...(rename ? { name: { from: rename.from, to: rename.to } } : {}),
      ...(check.delivery !== 'direct' ? { connectorPowered: true } : {}),
      ...(evidenced ? { anchor: 'evidenced_pair' } : {}),
    },
  });

  // ── 6. Retractions (step 7): the attestation's own retract, never a delete ───
  for (const a of retracted) {
    stmts.push(
      db
        .update(attestations)
        .set({ retractedAt: now, updatedAt: now })
        .where(and(eq(attestations.id, a.id), isNull(attestations.retractedAt))),
      ownerWriteSentinel(db),
    );
    insert({
      ...actor,
      action: 'attestation.retracted',
      entityType: 'attestation',
      entityId: a.id,
      beforeState: { retracted_at: null },
      afterState: { retracted_at: now },
      metadata: {
        source,
        claimId: a.claimId,
        integrationId: row.id,
        slot: a.source,
        attestedByVendorId: a.attestedByVendorId,
        reason: 'integration_moved',
      },
    });
  }

  // ── 7. The changed side's links (step 8): re-key, or delete on a change of company
  for (const link of move.changedSideLinks) {
    if (move.sameCompany) {
      stmts.push(
        db
          .update(integrationVendorLinks)
          .set({ productId: move.toProductId, updatedAt: now })
          .where(
            and(
              eq(integrationVendorLinks.id, link.id),
              eq(integrationVendorLinks.productId, move.fromProductId),
            ),
          ),
        ownerWriteSentinel(db),
      );
      insert({
        ...actor,
        action: INTEGRATION_LINK_SET_ACTION,
        entityType: 'integration',
        entityId: row.id,
        beforeState: { product_id: move.fromProductId, kind: link.kind, url: link.url },
        afterState: { product_id: move.toProductId, kind: link.kind, url: link.url },
        metadata: {
          source,
          productId: move.toProductId,
          kind: link.kind,
          reason: 'integration_moved',
        },
      });
    } else {
      stmts.push(
        db.delete(integrationVendorLinks).where(eq(integrationVendorLinks.id, link.id)),
        ownerWriteSentinel(db),
      );
      insert({
        ...actor,
        action: INTEGRATION_LINK_REMOVED_ACTION,
        entityType: 'integration',
        entityId: row.id,
        beforeState: { product_id: move.fromProductId, kind: link.kind, url: link.url },
        afterState: { product_id: move.fromProductId, kind: link.kind, url: null },
        metadata: {
          source,
          productId: move.fromProductId,
          kind: link.kind,
          linkVendorId: link.vendorId,
          reason: 'integration_moved',
        },
      });
    }
  }

  // ── 8. The leaving company's open requests on a Sync Service row (step 9) ────
  const closeMetadata = { source, integrationId: row.id, reason: MOVE_CLOSED_REASON };
  for (const contest of closedContests) {
    const metadata = {
      ...closeMetadata,
      contestId: contest.id,
      field: contest.field,
      ...(evidenced ? { anchor: 'evidenced_pair', connectorPowered: true } : {}),
    };
    const workflow = closeWorkflow(
      db,
      contest.row,
      'withdrawn',
      { actorId: actor.actorId, reason: MOVE_CLOSED_REASON, metadata },
      now,
    );
    stmts.push(
      db
        .update(integrationFieldChallenges)
        .set({ status: 'withdrawn', updatedAt: now })
        .where(
          and(
            eq(integrationFieldChallenges.id, contest.id),
            eq(integrationFieldChallenges.status, 'open'),
          ),
        ),
      contestStillOpenSentinel(db, contest.id),
      ...workflow.stmts,
    );
    insert({
      ...actor,
      action: 'integration.contest.withdrawn',
      entityType: CONTEST_ENTITY_TYPE,
      entityId: contest.id,
      beforeState: { status: 'open' },
      afterState: { status: 'withdrawn' },
      metadata,
    });
    const notice = contestNotificationAudit('portal-contest-closed-by-move', actor, {
      vendorId: contest.submitterVendorId,
      contestId: contest.id,
      integrationId: row.id,
      ...(evidenced ? { anchor: 'evidenced_pair' as const } : {}),
      integrationName,
      field: contest.field as IntegrationContestField,
      event: 'closed_by_move',
      pairSlugs: slugs.to,
    });
    // The cause, as the thread close marks it (§4.9.9): a move to another product,
    // not promote's move to a connector.
    (notice.metadata as Record<string, unknown>).cause = 'integration_moved';
    insert(notice);
  }
  for (const report of closedReports) {
    stmts.push(
      db
        .update(syncServicePairContests)
        .set({ status: 'withdrawn', updatedAt: now })
        .where(
          and(
            eq(syncServicePairContests.id, report.id),
            eq(syncServicePairContests.status, 'open'),
          ),
        ),
      pairContestChangedSentinel(db),
      ...pairWorkflowStepStmts(
        db,
        report.row,
        { which: 'report', toState: 'withdrawn' },
        { actorId: actor.actorId, reason: MOVE_CLOSED_REASON, metadata: closeMetadata },
        now,
      ),
    );
    // The submitter is told through its `integration_move` notice below, which counts
    // the reports it lost. The `pair_right` feed has no "closed by a move" event.
    insert({
      ...actor,
      action: 'integration.pair_contest.withdrawn',
      entityType: PAIR_CONTEST_ENTITY_TYPE,
      entityId: report.id,
      beforeState: { status: 'open' },
      afterState: { status: 'withdrawn' },
      metadata: { ...closeMetadata, reportKind: report.kind },
    });
  }

  // ── 8b. The AECi move: the leaving company's private threads (§4.9.9) ──────────
  if (closedThreads.length > 0) {
    const threadCloses = planMovedThreadCloses(db, {
      threads: closedThreads,
      anchorId: row.id,
      now,
      actor,
      metadata: { source, integrationId: row.id },
      token: MOVE_CHANGED_TOKEN,
    });
    stmts.push(...threadCloses.stmts);
    for (const entry of threadCloses.audits) insert(entry);
  }

  // ── 9. One notice per vendor of the three products, less the owner (step 10) ─
  const unchangedProduct = move.changedSlot === 'a' ? check.productB : check.productA;
  const fromProduct = move.changedSlot === 'a' ? check.productA : check.productB;
  const roleOf = new Map<string, MoveNotificationMetadata['role']>();
  for (const v of move.fromHolderIds) if (!roleOf.has(v)) roleOf.set(v, 'left');
  for (const v of move.toHolderIds) if (!roleOf.has(v)) roleOf.set(v, 'joined');
  for (const v of move.unchangedHolderIds) if (!roleOf.has(v)) roleOf.set(v, 'unchanged');
  const recipients = [...roleOf.keys()].filter((v) => v !== ownerId).sort();
  const retractedIds = new Set(retracted.map((a) => a.id));
  for (const vendorId of recipients) {
    const mine = (id: string | null) => id === vendorId;
    const confirmations = check.otherConfirmations.filter((a) => mine(a.attestedByVendorId));
    const contests = check.openContests.filter((c) => mine(c.submitterVendorId));
    const reports = check.openReports.filter((r) => mine(r.submitterVendorId));
    const links = move.changedSideLinks.filter((l) => mine(l.vendorId));
    const cleared: MoveNoticeCounts = {
      confirmations: confirmations.filter((a) => retractedIds.has(a.id)).length,
      contests: contests.filter((c) => closedContestIds.has(c.id)).length,
      reports: reports.filter((r) => closedReportIds.has(r.id)).length,
      links: move.sameCompany ? 0 : links.length,
    };
    const metadata: Omit<MoveNotificationMetadata, 'notificationId'> = {
      kind: MOVE_NOTIFICATION_KIND,
      vendorId,
      integrationId: row.id,
      anchor: row.anchor,
      integrationName,
      ownerVendorId: ownerId,
      ownerName: check.owner?.name ?? null,
      role: roleOf.get(vendorId)!,
      fromProduct,
      toProduct: move.toProduct,
      unchangedProduct,
      sameCompany: move.sameCompany,
      inFamily: move.inFamily,
      kept: {
        confirmations: confirmations.length - cleared.confirmations,
        contests: contests.length - cleared.contests,
        reports: reports.length - cleared.reports,
        links: 0,
      },
      cleared,
      rekeyed: { ...zero, links: move.sameCompany ? links.length : 0 },
      fromPairSlugs: sortedPair(slugs.from),
      pairSlugs: sortedPair(slugs.to),
      source,
    };
    insert(moveNoticeEntry('portal-integration-move', actor, entityType, row.id, metadata));
  }

  // ── 10. Counts (step 11): the product left and the product joined ───────────
  stmts.push(
    integrationCountRecomputeStmt(db, move.fromProductId),
    integrationCountRecomputeStmt(db, move.toProductId),
    // The stored taxonomy term counts count live integrations per product too.
    ...taxonomyCountRecomputeStmts(db),
  );

  return {
    stmts,
    audits,
    integrationName,
    fromPairSlugs: slugs.from,
    toPairSlugs: slugs.to,
    productAId: move.newProductAId,
    productBId: move.newProductBId,
    retractedConfirmationIds: retracted.map((a) => a.id),
    closedContestIds: [...closedContestIds],
    closedReportIds: [...closedReportIds],
    closedThreadIds: closedThreads.map((t) => t.id),
    recipients,
  };
}

/** The `pair:` tags of the old and the new pair. */
export function movePairTags(batch: Pick<MoveBatch, 'fromPairSlugs' | 'toPairSlugs'>): string[] {
  return [
    pairCacheTag(batch.fromPairSlugs[0], batch.fromPairSlugs[1]),
    pairCacheTag(batch.toPairSlugs[0], batch.toPairSlugs[1]),
  ];
}

/** The `integration_move` ledger row for one recipient. AECI-1192: `vendor_id` is the
 *  RECIPIENT. */
function moveNoticeEntry(
  notification: Extract<PortalNotificationId, 'portal-integration-move'>,
  actor: Actor,
  entityType: 'integration' | 'connector_evidenced_pair',
  entityId: string,
  metadata: Omit<MoveNotificationMetadata, 'notificationId'>,
): AuditLogEntry {
  return {
    actorId: actor.actorId,
    actorType: actor.actorType,
    action: NOTIFICATION_SENT_ACTION,
    entityType,
    entityId,
    vendorId: metadata.vendorId,
    metadata: { ...metadata, notificationId: notification },
  };
}
