/**
 * The status check of an integration move (AECI-2447 / `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §4.9.3, §4.9.4, §4.9.5).
 *
 * ONE function, {@link checkIntegrationMove}, reads a row and a proposed move and
 * returns the facts of §4.9.3, the one lane of §4.9.4 and the outcome of §4.9.5. Three
 * callers share it, so they cannot disagree:
 *
 *   - the pre-check read, `GET /api/vendor/integrations/:id/move-check`
 *     (`routes/vendor-integration-move-check.ts`);
 *   - the owner's move write (AECI-2448), which reuses the facts and their ids for its
 *     batch and never re-reads them;
 *   - the AECi move (AECI-2452), which passes `{ kind: 'admin' }` as the caller.
 *
 * The pattern is `findPossibleDuplicates` (§4.7.2): the duplicate fact calls that
 * function on a direct row and `findSyncServicePairBlock` on a Sync Service row, so a
 * move can never disagree with either create form.
 *
 * Reads are sequential and small. Nothing here writes.
 */

import {
  ApiErrorCode,
  effectiveRetiredBy,
  integrationEditValueProblem,
  isSyncService,
  type IntegrationMoveAnchor,
  type IntegrationMoveCallerRole,
  type IntegrationMoveCheckResponse,
  type IntegrationMoveDelivery,
  type IntegrationMoveDuplicate,
  type IntegrationMoveLane,
  type IntegrationMoveOutcome,
  type IntegrationMoveOutcomeItem,
  type IntegrationMoveProduct,
  type IntegrationMoveReason,
} from '@aeci/shared';
import { and, eq, inArray, isNull, ne, notInArray, or, type SQLWrapper } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  attestations,
  claims,
  claimThreads,
  connectorEvidencedPairs,
  integrationFieldChallenges,
  integrations,
  integrationVendorLinks,
  productDataObjects,
  productExtensions,
  products,
  productVendors,
  syncServicePairContests,
  vendors,
} from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { loadOwnedProductIds } from './claimed-vendors';
import { isConnectorPoweredEdge } from './connector-powered';
import { fieldLockedError, lockedFieldsAmong } from './field-overrides';
import { findPossibleDuplicates, visibleProduct } from './integration-create';
import { findOpenVetoOnPairKey, findSyncServicePairBlock } from './integration-twins';

// ─── Inputs ──────────────────────────────────────────────────────────────────

/**
 * Who asks. A vendor seat (the owner's flow and the pre-check read), or AECi (the
 * AECi move, §4.9.9). AECi skips the holder checks and the `not_owner` and
 * `company_change` lanes, and nothing else.
 */
export type IntegrationMoveCaller =
  | { readonly kind: 'vendor'; readonly vendorId: string }
  | { readonly kind: 'admin' };

/** The proposed move: the endpoint to change and the new product. */
export interface IntegrationMoveProposal {
  readonly fromProductId: string;
  readonly toProductId: string;
}

// ─── The facts ───────────────────────────────────────────────────────────────

/** The row, in either table, in one frame. On `integrations` A is the source and B
 *  the target. On a pair A and B are the stored, id-ordered columns. */
export interface IntegrationMoveRow {
  readonly anchor: IntegrationMoveAnchor;
  readonly id: string;
  readonly name: string | null;
  readonly productAId: string;
  readonly productBId: string;
  /** `powered_by_product_id`, or the pair's `connector_product_id`. */
  readonly connectorProductId: string | null;
  readonly mechanismKind: string | null;
  readonly direction: string | null;
  readonly builtByVendorId: string | null;
  readonly claimedAt: string | null;
  readonly origin: string;
  readonly retiredAt: string | null;
  readonly retiredBy: string | null;
  readonly vetoedAt: string | null;
  /** §13.9's marker, for the claim a "Claim and move" writes first. */
  readonly maintainedBy: string;
  readonly lastReviewedAt: string | null;
  /** Read for the move write's guarded `UPDATE`. */
  readonly updatedAt: string;
}

/** A live attestation on one of the row's claims, by a vendor other than the owner. */
export interface MoveConfirmation {
  readonly id: string;
  readonly claimId: string;
  readonly source: string;
  readonly attestedByVendorId: string | null;
}

/** An open field contest (`integration_field_challenges`) on the row. `row` is the
 *  whole stored row: the move write (AECI-2448) closes it through the contest
 *  workflow, which reads its workflow link. */
export interface MoveContest {
  readonly id: string;
  readonly field: string;
  readonly submitterVendorId: string;
  readonly currentValue: string | null;
  readonly proposedValue: string | null;
  readonly row: typeof integrationFieldChallenges.$inferSelect;
}

/** An open report (`sync_service_pair_contests`) on the row. `row` is the whole
 *  stored row, for the same reason as {@link MoveContest}. */
export interface MoveReport {
  readonly id: string;
  readonly kind: string;
  readonly claimId: string | null;
  readonly submitterVendorId: string;
  readonly currentDirection: string | null;
  readonly proposedDirection: string | null;
  readonly row: typeof syncServicePairContests.$inferSelect;
}

/** One of the row's claims, as the move write's frame reversal reads it. */
export interface MoveClaim {
  readonly id: string;
  readonly dataObjectId: string;
  readonly direction: string;
}

/** A vendor-slot attestation (`vendor_a` / `vendor_b`) on one of the row's claims,
 *  retracted ones included: a retracted slot is history and must name the same vendor
 *  after a frame reversal. Read only when the move reverses the frame. */
export interface MoveSlotAttestation {
  readonly id: string;
  readonly claimId: string;
  readonly source: string;
  readonly retractedAt: string | null;
}

/** An open private thread on one of the row's claims. */
export interface MoveThread {
  readonly id: string;
  readonly claimId: string | null;
  readonly vendorAId: string;
  readonly vendorBId: string;
}

/** A per-side link of the changed side. */
export interface MoveLink {
  readonly id: string;
  readonly kind: string;
  readonly url: string;
  readonly vendorId: string | null;
}

/** The facts of the proposed move. `null` on {@link IntegrationMoveCheck.move} when
 *  the read names none. */
export interface IntegrationMoveFacts {
  readonly fromProductId: string;
  readonly toProductId: string;
  /** Which stored slot changes: `a` (source, or `product_a_id`) or `b`. */
  readonly changedSlot: 'a' | 'b';
  readonly unchangedProductId: string;
  /**
   * The row's two endpoints after the move, as the write stores them. On
   * `integrations` the side keeps its slot. On a pair they are in id order.
   */
  readonly newProductAId: string;
  readonly newProductBId: string;
  readonly sameCompany: boolean;
  readonly inFamily: boolean;
  /** Vendors that hold the old product and not the new one, the owner excluded:
   *  the company that leaves the record on a change of company. */
  readonly leavingVendorIds: readonly string[];
  /** Every vendor holding the old, the new and the unchanged product, sorted by id.
   *  The move write tells each of them (§4.9.7 step 10). */
  readonly fromHolderIds: readonly string[];
  readonly toHolderIds: readonly string[];
  readonly unchangedHolderIds: readonly string[];
  readonly changedSideLinks: readonly MoveLink[];
  /** Vendor-slot attestations on the row's claims. Empty unless `frameReversed`. */
  readonly slotAttestations: readonly MoveSlotAttestation[];
  readonly duplicates: readonly IntegrationMoveDuplicate[];
  readonly destinationVetoed: boolean;
  readonly frameReversed: boolean;
  readonly toProduct: IntegrationMoveProduct;
  /**
   * A move from a module to its own platform, on a row with a data flow of data the
   * module holds (§4.9.5, `STAGE_1_5_SPEC.md` §14.8): the module page can still list
   * the row in its "Through {platform}" group. `null` on every other move. The wizard
   * says so on its outcome step.
   */
  readonly moduleThrough: {
    readonly module: IntegrationMoveProduct;
    readonly platform: IntegrationMoveProduct;
  } | null;
}

/** What {@link checkIntegrationMove} returns. */
export interface IntegrationMoveCheck {
  readonly row: IntegrationMoveRow;
  readonly delivery: IntegrationMoveDelivery;
  readonly callerRole: IntegrationMoveCallerRole;
  readonly claimed: boolean;
  readonly claimAndMove: boolean;
  readonly retired: boolean;
  readonly vetoed: boolean;
  readonly promoteWritable: boolean;
  readonly productA: IntegrationMoveProduct;
  readonly productB: IntegrationMoveProduct;
  readonly connector: IntegrationMoveProduct | null;
  readonly owner: { readonly id: string; readonly name: string } | null;
  /** AECI-2481: an active AECi lock on the row's `name` (§11d.5). A move cannot
   *  rename a locked row. */
  readonly nameLocked: boolean;
  readonly dataFlowCount: number;
  readonly claimIds: readonly string[];
  /** The row's claims with their identity, for the move write's frame reversal. */
  readonly claims: readonly MoveClaim[];
  /** Empty on a connector-delivered row, where only the owner answers. */
  readonly otherConfirmations: readonly MoveConfirmation[];
  /** The owner's own live attestations, kept on every move. */
  readonly ownerConfirmationCount: number;
  readonly openContests: readonly MoveContest[];
  readonly openReports: readonly MoveReport[];
  readonly openThreads: readonly MoveThread[];
  /** Per-side links of the unchanged side, when a move is named. */
  readonly unchangedSideLinkCount: number;
  readonly move: IntegrationMoveFacts | null;
  readonly lane: IntegrationMoveLane | null;
  readonly reason: IntegrationMoveReason | null;
  readonly outcome: IntegrationMoveOutcome | null;
}

// ─── The lane table (§4.9.4) ─────────────────────────────────────────────────

/** What the lane table reads. Pure, so each row of the table has its own test. */
export interface MoveLaneInput {
  readonly retired: boolean;
  readonly vetoed: boolean;
  readonly destinationVetoed: boolean;
  readonly duplicateCount: number;
  readonly delivery: IntegrationMoveDelivery;
  readonly callerRole: IntegrationMoveCallerRole;
  readonly sameCompany: boolean;
  readonly inFamily: boolean;
  readonly otherConfirmationCount: number;
  /** The leaving company's live confirmations, open contests it filed and open
   *  threads with it, on this row. */
  readonly leavingStatementCount: number;
  /** Open contests and reports the leaving company filed (a Sync Service row). */
  readonly leavingRequestCount: number;
}

/**
 * The §4.9.4 table. Tests run in table order and the first match decides. AECi as
 * caller (§4.9.9) passes `not_owner` and `company_change`. Every other test is the
 * same for it.
 */
export function decideMoveLane(input: MoveLaneInput): {
  lane: IntegrationMoveLane;
  reason: IntegrationMoveReason | null;
} {
  const aeci = input.callerRole === 'aeci';
  if (input.retired) return { lane: 5, reason: 'retired' };
  if (input.vetoed) return { lane: 5, reason: 'vetoed' };
  if (input.destinationVetoed) return { lane: 5, reason: 'destination_vetoed' };
  if (input.duplicateCount > 0) return { lane: 5, reason: 'duplicate' };
  if (input.delivery === 'other_connector') return { lane: 4, reason: 'connector_delivered' };
  if (!aeci && input.callerRole === 'endpoint') return { lane: 4, reason: 'not_owner' };
  if (
    !aeci &&
    input.delivery === 'direct' &&
    !input.sameCompany &&
    input.leavingStatementCount > 0
  ) {
    return { lane: 3, reason: 'company_change' };
  }
  const clearsConfirmations = input.otherConfirmationCount > 0 && !input.inFamily;
  const closesRequests =
    input.delivery === 'sync_service' && !input.sameCompany && input.leavingRequestCount > 0;
  if (clearsConfirmations || closesRequests) return { lane: 2, reason: 'items_cleared' };
  return { lane: 1, reason: null };
}

// ─── The outcome (§4.9.5) ────────────────────────────────────────────────────

function item(
  name: IntegrationMoveOutcomeItem['item'],
  count: number | null = null,
): IntegrationMoveOutcomeItem[] {
  // An item with nothing in it is left out. `null` is an uncounted item.
  if (count === 0) return [];
  return [{ item: name, count }];
}

/** §4.9.5 for this move, as three lists. */
export function moveOutcome(
  check: Omit<IntegrationMoveCheck, 'outcome' | 'lane' | 'reason' | 'move'>,
  move: IntegrationMoveFacts,
): IntegrationMoveOutcome {
  const leaving = new Set(move.leavingVendorIds);
  const kept: IntegrationMoveOutcomeItem[] = [];
  const cleared: IntegrationMoveOutcomeItem[] = [];
  const rekeyed: IntegrationMoveOutcomeItem[] = [];

  kept.push(...item('record'), ...item('data_flows', check.dataFlowCount));

  // Open contests (both tables) and, on a Sync Service row, open reports: kept on a
  // same-company move. On a change of company those the leaving company filed close.
  const leavingContests = move.sameCompany
    ? 0
    : check.openContests.filter((c) => leaving.has(c.submitterVendorId)).length;
  const leavingReports = move.sameCompany
    ? 0
    : check.openReports.filter((r) => leaving.has(r.submitterVendorId)).length;

  if (check.delivery === 'direct') {
    kept.push(...item('owner_confirmations', check.ownerConfirmationCount));
    // Rulings 1 and 9 (§4.9.1): other vendors' confirmations stay in family, the
    // leaving company's too on a change of company, and are cleared otherwise.
    const otherCleared = move.inFamily ? 0 : check.otherConfirmations.length;
    kept.push(...item('other_confirmations', check.otherConfirmations.length - otherCleared));
    cleared.push(...item('other_confirmations', otherCleared));

    kept.push(...item('open_contests', check.openContests.length - leavingContests));
    cleared.push(...item('open_contests', leavingContests));

    const leavingThreads = move.sameCompany
      ? 0
      : check.openThreads.filter((t) => leaving.has(t.vendorAId) || leaving.has(t.vendorBId))
          .length;
    kept.push(...item('open_threads', check.openThreads.length - leavingThreads));
    cleared.push(...item('open_threads', leavingThreads));

    kept.push(...item('unchanged_side_links', check.unchangedSideLinkCount));
    const links = move.changedSideLinks.length;
    if (move.sameCompany) rekeyed.push(...item('changed_side_links', links));
    else cleared.push(...item('changed_side_links', links));

    kept.push(...item('hides_and_locks'));
  } else {
    kept.push(...item('open_contests', check.openContests.length - leavingContests));
    cleared.push(...item('open_contests', leavingContests));
    kept.push(...item('open_reports', check.openReports.length - leavingReports));
    cleared.push(...item('open_reports', leavingReports));
  }

  rekeyed.push(...item('pair_address'));
  return { kept, cleared, rekeyed };
}

// ─── The read ────────────────────────────────────────────────────────────────

async function loadRow(db: Db, id: string): Promise<IntegrationMoveRow | null> {
  const row = await db.query.integrations.findFirst({ where: eq(integrations.id, id) });
  if (row) {
    return {
      anchor: 'integration',
      id: row.id,
      name: row.name,
      productAId: row.sourceProductId,
      productBId: row.targetProductId,
      connectorProductId: row.poweredByProductId,
      mechanismKind: row.mechanismKind,
      direction: row.direction,
      builtByVendorId: row.builtByVendorId,
      claimedAt: row.claimedAt,
      origin: row.origin,
      retiredAt: row.retiredAt,
      retiredBy: row.retiredBy,
      vetoedAt: row.vetoedAt,
      maintainedBy: row.maintainedBy,
      lastReviewedAt: row.lastReviewedAt,
      updatedAt: row.updatedAt,
    };
  }
  const pair = await db.query.connectorEvidencedPairs.findFirst({
    where: eq(connectorEvidencedPairs.id, id),
  });
  if (!pair) return null;
  return {
    anchor: 'evidenced_pair',
    id: pair.id,
    name: pair.name,
    productAId: pair.productAId,
    productBId: pair.productBId,
    connectorProductId: pair.connectorProductId,
    // The pair table has no kind. Its connector is what makes it delivered.
    mechanismKind: null,
    direction: pair.direction,
    builtByVendorId: pair.builtByVendorId,
    claimedAt: pair.claimedAt,
    origin: pair.origin,
    retiredAt: pair.retiredAt,
    retiredBy: pair.retiredBy,
    vetoedAt: pair.vetoedAt,
    maintainedBy: pair.maintainedBy,
    lastReviewedAt: pair.lastReviewedAt,
    updatedAt: pair.updatedAt,
  };
}

interface ProductFacts extends IntegrationMoveProduct {
  readonly promoted: boolean;
  readonly syncService: boolean;
}

async function loadProducts(db: Db, ids: readonly string[]): Promise<Map<string, ProductFacts>> {
  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      promotionStatus: products.promotionStatus,
      productRole: products.productRole,
      connectorKind: products.connectorKind,
    })
    .from(products)
    .where(inArray(products.id, [...new Set(ids)]));
  return new Map(
    rows.map((r) => [
      r.id,
      {
        id: r.id,
        name: r.name,
        slug: r.slug,
        promoted: r.promotionStatus === 'promoted',
        syncService: isSyncService(r.productRole, r.connectorKind),
      },
    ]),
  );
}

/** Every holder, by product, of the products named. */
async function loadHolders(
  db: Db,
  ids: readonly string[],
): Promise<Map<string, ReadonlySet<string>>> {
  const rows = await db
    .select({ productId: productVendors.productId, vendorId: productVendors.vendorId })
    .from(productVendors)
    .where(inArray(productVendors.productId, [...new Set(ids)]));
  const holders = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = holders.get(r.productId) ?? new Set<string>();
    set.add(r.vendorId);
    holders.set(r.productId, set);
  }
  return holders;
}

/** A platform and one of its modules, or two modules of one platform (§14.3). */
async function inPlatformFamily(db: Db, fromId: string, toId: string): Promise<boolean> {
  const rows = await db
    .select({ productId: productExtensions.productId, hostId: productExtensions.hostProductId })
    .from(productExtensions)
    .where(
      and(
        eq(productExtensions.kind, 'module'),
        inArray(productExtensions.productId, [fromId, toId]),
      ),
    );
  const host = new Map(rows.map((r) => [r.productId, r.hostId]));
  const fromHost = host.get(fromId);
  const toHost = host.get(toId);
  return fromHost === toId || toHost === fromId || (fromHost !== undefined && fromHost === toHost);
}

/**
 * §4.9.5 "The module page still shows the row": true when the move takes a module's
 * row to that module's own platform, the unchanged product is outside the family
 * (§14.8 ruling 13), and one of the row's data flows is of data in the module's
 * effective list (its own list less the platform's, §14.5). The public lane also
 * applies the public-claim and hide rules (`matchPlatformSharedRows`), so the wizard
 * says the module page CAN list it, never that it will.
 */
async function moduleThroughNote(
  db: Db,
  move: {
    fromProductId: string;
    toProductId: string;
    unchangedProductId: string;
    hasFlows: boolean;
    flowDataObjects: SQLWrapper;
  },
): Promise<boolean> {
  if (!move.hasFlows) return false;
  const hosts = await db
    .select({ productId: productExtensions.productId, hostId: productExtensions.hostProductId })
    .from(productExtensions)
    .where(
      and(
        eq(productExtensions.kind, 'module'),
        inArray(productExtensions.productId, [move.fromProductId, move.unchangedProductId]),
      ),
    );
  const host = new Map(hosts.map((r) => [r.productId, r.hostId]));
  if (host.get(move.fromProductId) !== move.toProductId) return false;
  if (host.get(move.unchangedProductId) === move.toProductId) return false;
  const held = await db
    .select({ id: productDataObjects.dataObjectId })
    .from(productDataObjects)
    .where(
      and(
        eq(productDataObjects.productId, move.fromProductId),
        inArray(productDataObjects.dataObjectId, move.flowDataObjects),
        notInArray(
          productDataObjects.dataObjectId,
          db
            .select({ id: productDataObjects.dataObjectId })
            .from(productDataObjects)
            .where(eq(productDataObjects.productId, move.toProductId)),
        ),
      ),
    )
    .limit(1);
  return held.length > 0;
}

function badMove(message: string): ApiError {
  return new ApiError(400, ApiErrorCode.VALIDATION_FAILED, message, { field: 'to_product_id' });
}

/**
 * Read the row behind `id`, in `integrations` first and then in
 * `connector_evidenced_pairs`, and return its status check for `proposal`. With no
 * proposal it answers the row's own facts only, and `lane`, `reason`, `outcome` and
 * `move` are `null`.
 *
 * Refusals, in order (§4.9.6):
 *   1. unknown id, or a vendor that neither owns the row nor holds an endpoint → `404`;
 *   2. a `from_product_id` that is not an endpoint → the same `404`;
 *   3. a new product equal to either endpoint or to the connector → `400`;
 *   4. a new product that is not promoted and visible → the same `404`. An endpoint
 *      owner of a direct row that changes its own side must also hold the new
 *      product (§4.9.2), as the create requires of its own endpoint.
 */
export async function checkIntegrationMove(
  db: Db,
  caller: IntegrationMoveCaller,
  id: string,
  proposal: IntegrationMoveProposal | null,
): Promise<IntegrationMoveCheck> {
  const row = await loadRow(db, id);
  if (!row) throw notFoundError('integration', { id });

  const fromId = proposal?.fromProductId ?? null;
  const toId = proposal?.toProductId ?? null;
  const productIds = [row.productAId, row.productBId];
  if (row.connectorProductId) productIds.push(row.connectorProductId);
  if (toId) productIds.push(toId);
  const holders = await loadHolders(db, productIds);
  const holds = (vendorId: string, productId: string) =>
    holders.get(productId)?.has(vendorId) ?? false;

  // ── Who asks (step 1) ──────────────────────────────────────────────────────
  let callerRole: IntegrationMoveCallerRole;
  if (caller.kind === 'admin') {
    callerRole = 'aeci';
  } else if (row.builtByVendorId !== null && row.builtByVendorId === caller.vendorId) {
    callerRole = 'owner';
  } else if (holds(caller.vendorId, row.productAId) || holds(caller.vendorId, row.productBId)) {
    callerRole = 'endpoint';
  } else {
    throw notFoundError('integration', { id });
  }

  // ── The proposal (steps 2 to 4) ────────────────────────────────────────────
  if (fromId !== null && fromId !== row.productAId && fromId !== row.productBId) {
    throw notFoundError('product', { id: fromId });
  }
  if (toId !== null) {
    if (toId === row.productAId || toId === row.productBId) {
      throw badMove('The new product is already on this integration');
    }
    if (toId === row.connectorProductId) {
      throw badMove('The new product is the connector that delivers this integration');
    }
    if (!(await visibleProduct(db, toId))) throw notFoundError('product', { id: toId });
  }

  const productFacts = await loadProducts(db, productIds);
  const product = (pid: string): ProductFacts => {
    const hit = productFacts.get(pid);
    // An endpoint is a foreign key, so it exists. The fallback keeps the type honest.
    return hit ?? { id: pid, name: '', slug: '', promoted: false, syncService: false };
  };
  const connector = row.connectorProductId ? product(row.connectorProductId) : null;
  const delivery: IntegrationMoveDelivery = !isConnectorPoweredEdge({
    poweredByProductId: row.connectorProductId,
    mechanismKind: row.mechanismKind,
  })
    ? 'direct'
    : connector?.syncService
      ? 'sync_service'
      : 'other_connector';

  // §4.9.2: an endpoint owner of a direct row may change its own side only to another
  // product it holds. Asked after the visibility check, with the same 404.
  if (
    proposal &&
    caller.kind === 'vendor' &&
    callerRole === 'owner' &&
    delivery === 'direct' &&
    holds(caller.vendorId, proposal.fromProductId) &&
    !holds(caller.vendorId, proposal.toProductId)
  ) {
    const unchanged = proposal.fromProductId === row.productAId ? row.productBId : row.productAId;
    if (!holds(caller.vendorId, unchanged)) {
      throw notFoundError('product', { id: proposal.toProductId });
    }
  }

  // ── The row's facts ────────────────────────────────────────────────────────
  const anchorClaimWhere =
    row.anchor === 'integration'
      ? eq(claims.integrationId, row.id)
      : eq(claims.connectorEvidencedPairId, row.id);
  const claimRows: MoveClaim[] = await db
    .select({ id: claims.id, dataObjectId: claims.dataObjectId, direction: claims.direction })
    .from(claims)
    .where(anchorClaimWhere);
  const claimIds = claimRows.map((c) => c.id);
  // A subquery, not the id list: a row can hold more claims than D1 binds in one query.
  const rowClaims = db.select({ id: claims.id }).from(claims).where(anchorClaimWhere);

  let otherConfirmations: MoveConfirmation[] = [];
  let ownerConfirmationCount = 0;
  let openThreads: MoveThread[] = [];
  if (claimIds.length > 0) {
    const live = await db
      .select({
        id: attestations.id,
        claimId: attestations.claimId,
        source: attestations.source,
        attestedByVendorId: attestations.attestedByVendorId,
      })
      .from(attestations)
      .where(
        and(
          inArray(attestations.claimId, rowClaims),
          isNull(attestations.retractedAt),
          ne(attestations.source, 'aeci'),
        ),
      );
    const isOwners = (a: MoveConfirmation) =>
      row.builtByVendorId !== null && a.attestedByVendorId === row.builtByVendorId;
    ownerConfirmationCount = live.filter(isOwners).length;
    // §4.9.3: always zero on a connector-delivered row, where only the owner answers.
    otherConfirmations = delivery === 'direct' ? live.filter((a) => !isOwners(a)) : [];
    openThreads = await db
      .select({
        id: claimThreads.id,
        claimId: claimThreads.claimId,
        vendorAId: claimThreads.vendorAId,
        vendorBId: claimThreads.vendorBId,
      })
      .from(claimThreads)
      .where(and(inArray(claimThreads.claimId, rowClaims), isNull(claimThreads.closedAt)));
  }

  const contestRows = await db
    .select()
    .from(integrationFieldChallenges)
    .where(
      and(
        row.anchor === 'integration'
          ? eq(integrationFieldChallenges.integrationId, row.id)
          : eq(integrationFieldChallenges.evidencedPairId, row.id),
        eq(integrationFieldChallenges.status, 'open'),
      ),
    );
  const openContests: MoveContest[] = contestRows.map((c) => ({
    id: c.id,
    field: c.field,
    submitterVendorId: c.submitterVendorId,
    currentValue: c.currentValue,
    proposedValue: c.proposedValue,
    row: c,
  }));
  const reportRows = await db
    .select()
    .from(syncServicePairContests)
    .where(
      and(
        row.anchor === 'integration'
          ? eq(syncServicePairContests.integrationId, row.id)
          : eq(syncServicePairContests.evidencedPairId, row.id),
        eq(syncServicePairContests.status, 'open'),
      ),
    );
  const openReports: MoveReport[] = reportRows.map((r) => ({
    id: r.id,
    kind: r.kind,
    claimId: r.claimId,
    submitterVendorId: r.submitterVendorId,
    currentDirection: r.currentDirection,
    proposedDirection: r.proposedDirection,
    row: r,
  }));

  const ownerRow = row.builtByVendorId
    ? await db.query.vendors.findFirst({
        columns: { id: true, companyName: true },
        where: eq(vendors.id, row.builtByVendorId),
      })
    : undefined;
  const owner = ownerRow ? { id: ownerRow.id, name: ownerRow.companyName } : null;

  const claimed = row.claimedAt !== null;
  const vetoed = row.vetoedAt !== null;
  const promoteWritable = await isPromoteWritable(db, row, connector?.syncService ?? false);
  const nameLocked =
    (
      await lockedFieldsAmong(
        db,
        row.anchor === 'evidenced_pair' ? 'connector_evidenced_pair' : 'integration',
        row.id,
        ['name'],
      )
    ).length > 0;

  const base = {
    row,
    delivery,
    callerRole,
    claimed,
    claimAndMove: callerRole === 'owner' && !claimed,
    retired: row.retiredAt !== null,
    vetoed,
    promoteWritable,
    productA: stripFacts(product(row.productAId)),
    productB: stripFacts(product(row.productBId)),
    connector: connector ? stripFacts(connector) : null,
    owner,
    nameLocked,
    dataFlowCount: claimIds.length,
    claimIds,
    claims: claimRows,
    otherConfirmations,
    ownerConfirmationCount,
    openContests,
    openReports,
    openThreads,
  };

  if (!proposal) {
    return {
      ...base,
      unchangedSideLinkCount: 0,
      move: null,
      lane: null,
      reason: null,
      outcome: null,
    };
  }

  // ── The move's facts ───────────────────────────────────────────────────────
  const { fromProductId, toProductId } = proposal;
  const changedSlot: 'a' | 'b' = fromProductId === row.productAId ? 'a' : 'b';
  const unchangedProductId = changedSlot === 'a' ? row.productBId : row.productAId;

  let newProductAId: string;
  let newProductBId: string;
  let frameReversed = false;
  if (row.anchor === 'integration') {
    // The side keeps its slot (§4.9.2), so the frame never turns.
    newProductAId = changedSlot === 'a' ? toProductId : row.productAId;
    newProductBId = changedSlot === 'b' ? toProductId : row.productBId;
  } else {
    [newProductAId, newProductBId] =
      toProductId < unchangedProductId
        ? [toProductId, unchangedProductId]
        : [unchangedProductId, toProductId];
    // The unchanged product moves to the other slot when the new one sorts past it.
    frameReversed = (changedSlot === 'a') !== (newProductAId === toProductId);
  }

  const oldHolders = holders.get(fromProductId) ?? new Set<string>();
  const newHolders = holders.get(toProductId) ?? new Set<string>();
  const sameCompany = [...oldHolders].every((v) => newHolders.has(v));
  const leavingVendorIds = [...oldHolders]
    .filter((v) => !newHolders.has(v) && v !== row.builtByVendorId)
    .sort();
  const sortedHolders = (pid: string) => [...(holders.get(pid) ?? new Set<string>())].sort();

  const inFamily = await inPlatformFamily(db, fromProductId, toProductId);
  const moduleThrough = inFamily
    ? await moduleThroughNote(db, {
        fromProductId,
        toProductId,
        unchangedProductId,
        hasFlows: claimRows.length > 0,
        // A subquery, not the id list, for the same bind limit as `rowClaims`.
        flowDataObjects: db
          .select({ id: claims.dataObjectId })
          .from(claims)
          .where(anchorClaimWhere),
      })
    : false;

  let changedSideLinks: MoveLink[] = [];
  let unchangedSideLinkCount = 0;
  if (row.anchor === 'integration') {
    const links = await db
      .select({
        id: integrationVendorLinks.id,
        productId: integrationVendorLinks.productId,
        kind: integrationVendorLinks.kind,
        url: integrationVendorLinks.url,
        vendorId: integrationVendorLinks.vendorId,
      })
      .from(integrationVendorLinks)
      .where(
        and(
          eq(integrationVendorLinks.integrationId, row.id),
          or(
            eq(integrationVendorLinks.productId, fromProductId),
            eq(integrationVendorLinks.productId, unchangedProductId),
          ),
        ),
      );
    changedSideLinks = links
      .filter((l) => l.productId === fromProductId)
      .map(({ id: linkId, kind, url, vendorId }) => ({ id: linkId, kind, url, vendorId }));
    unchangedSideLinkCount = links.filter((l) => l.productId === unchangedProductId).length;
  }

  // Duplicates and a removal on the new pair key.
  let duplicates: IntegrationMoveDuplicate[] = [];
  let destinationVetoed = false;
  const pairKey =
    row.connectorProductId === null
      ? null
      : {
          connectorProductId: row.connectorProductId,
          productAId: newProductAId < newProductBId ? newProductAId : newProductBId,
          productBId: newProductAId < newProductBId ? newProductBId : newProductAId,
        };
  if (delivery === 'direct') {
    const matches = await findPossibleDuplicates(
      db,
      row.builtByVendorId,
      newProductAId,
      newProductBId,
    );
    duplicates = matches
      .filter((m) => m.id !== row.id)
      .map((m) => ({
        id: m.id,
        anchor: 'integration',
        claimed: m.claimed,
        retired: m.retired,
        retired_by: m.retired_by,
      }));
  } else if (delivery === 'sync_service' && pairKey) {
    const block = await findSyncServicePairBlock(db, pairKey);
    if (block?.reason === 'endpoint_veto') {
      destinationVetoed = true;
    } else if (block && block.id !== row.id) {
      duplicates = [
        {
          id: block.id,
          anchor: block.anchor,
          claimed: block.claimedAt !== null,
          retired: block.retiredAt !== null,
          retired_by: effectiveRetiredBy({
            retired_at: block.retiredAt,
            retired_by: block.retiredBy,
          }),
        },
      ];
    }
  } else if (pairKey) {
    // Another connector's row: ruling 8 still applies to its key. Its duplicate rule
    // is not specified, because the row goes to AECi (lane 4) in this build.
    destinationVetoed = (await findOpenVetoOnPairKey(db, pairKey)) !== null;
  }

  // The vendor slots, read only when the frame turns: the write swaps them (§4.9.2).
  const slotAttestations: MoveSlotAttestation[] =
    frameReversed && claimIds.length > 0
      ? await db
          .select({
            id: attestations.id,
            claimId: attestations.claimId,
            source: attestations.source,
            retractedAt: attestations.retractedAt,
          })
          .from(attestations)
          .where(
            and(
              inArray(attestations.claimId, rowClaims),
              inArray(attestations.source, ['vendor_a', 'vendor_b']),
            ),
          )
      : [];

  const move: IntegrationMoveFacts = {
    fromProductId,
    toProductId,
    changedSlot,
    unchangedProductId,
    newProductAId,
    newProductBId,
    sameCompany,
    inFamily,
    leavingVendorIds,
    fromHolderIds: sortedHolders(fromProductId),
    toHolderIds: sortedHolders(toProductId),
    unchangedHolderIds: sortedHolders(unchangedProductId),
    changedSideLinks,
    slotAttestations,
    duplicates,
    destinationVetoed,
    frameReversed,
    toProduct: stripFacts(product(toProductId)),
    moduleThrough: moduleThrough
      ? { module: stripFacts(product(fromProductId)), platform: stripFacts(product(toProductId)) }
      : null,
  };

  const leaving = new Set(leavingVendorIds);
  const leavingStatementCount =
    otherConfirmations.filter((a) => a.attestedByVendorId && leaving.has(a.attestedByVendorId))
      .length +
    openContests.filter((c) => leaving.has(c.submitterVendorId)).length +
    openThreads.filter((t) => leaving.has(t.vendorAId) || leaving.has(t.vendorBId)).length;
  const leavingRequestCount =
    openContests.filter((c) => leaving.has(c.submitterVendorId)).length +
    openReports.filter((r) => leaving.has(r.submitterVendorId)).length;

  const { lane, reason } = decideMoveLane({
    retired: base.retired,
    vetoed,
    destinationVetoed,
    duplicateCount: duplicates.length,
    delivery,
    callerRole,
    sameCompany,
    inFamily,
    otherConfirmationCount: otherConfirmations.length,
    leavingStatementCount,
    leavingRequestCount,
  });

  const withLinks = { ...base, unchangedSideLinkCount };
  return {
    ...withLinks,
    move,
    lane,
    reason,
    outcome: moveOutcome(withLinks, move),
  };
}

function stripFacts(p: ProductFacts): IntegrationMoveProduct {
  return { id: p.id, name: p.name, slug: p.slug };
}

/**
 * Would promote still write this row? No when it is vendor-held (claimed or
 * vendor-created) or vetoed (`promoteFenced*Where`), and no when an endpoint's
 * company owns its record (`BLOCKED_OWNED_ENDPOINT_REASON`), except on a pair a Sync
 * Service delivers (the AECI-2041 exception). The AECi move refuses a writable row
 * (§4.9.9), because the next promote would undo the move.
 */
async function isPromoteWritable(
  db: Db,
  row: IntegrationMoveRow,
  connectorIsSyncService: boolean,
): Promise<boolean> {
  if (row.claimedAt !== null || row.origin === 'vendor' || row.vetoedAt !== null) return false;
  const owned = await loadOwnedProductIds(db, [row.productAId, row.productBId]);
  if (owned.size === 0) return true;
  return row.anchor === 'evidenced_pair' && connectorIsSyncService;
}

/** The wire shape of {@link IntegrationMoveCheck}. Counts only: it never names a
 *  value the caller cannot already see (§4.9.3). */
export function toMoveCheckResponse(check: IntegrationMoveCheck): IntegrationMoveCheckResponse {
  const move = check.move;
  return {
    lane: check.lane,
    reason: check.reason,
    status: {
      anchor: check.row.anchor,
      delivery: check.delivery,
      caller_role: check.callerRole,
      products: { a: check.productA, b: check.productB },
      connector: check.connector,
      owner: check.owner,
      claimed: check.claimed,
      claim_and_move: check.claimAndMove,
      retired: check.retired,
      vetoed: check.vetoed,
      data_flows: check.dataFlowCount,
      other_confirmations: check.otherConfirmations.length,
      open_contests: check.openContests.length,
      open_reports: check.openReports.length,
      open_threads: check.openThreads.length,
      promote_writable: check.promoteWritable,
      from_product_id: move?.fromProductId ?? null,
      to_product_id: move?.toProductId ?? null,
      to_product: move?.toProduct ?? null,
      same_company: move?.sameCompany ?? null,
      in_family: move?.inFamily ?? null,
      changed_side_links: move ? move.changedSideLinks.length : null,
      duplicates: move ? [...move.duplicates] : null,
      destination_vetoed: move?.destinationVetoed ?? null,
      frame_reversed: move?.frameReversed ?? null,
      module_through: move?.moduleThrough ?? null,
      name: check.row.name,
      name_locked: check.nameLocked,
    },
    outcome: check.outcome,
  };
}

/** A rename the move writes in its own batch (AECI-2481): the row's name before and
 *  after. */
export interface MoveRename {
  readonly from: string | null;
  readonly to: string;
}

/**
 * The rename a move body asks for, or `null` when it asks for none (AECI-2481,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.15). The owner edit's rules, in its order:
 *
 *   1. `undefined`: no rename.
 *   2. `integrationEditValueProblem`: a `null` (an empty name) is `422
 *      INTEGRATION_INVALID_VALUE`, because a name cannot be cleared.
 *   3. The current name: a no-op, so no lock is asked.
 *   4. A name AECi locked: `409 FIELD_LOCKED_BY_AECI`, the owner edit's code. Every
 *      move path refuses it, the AECi move included, which leaves a lock to the lift.
 *
 * Shared by the owner's move and both AECi moves.
 */
export function moveRenameOf(
  check: IntegrationMoveCheck,
  name: string | null | undefined,
): MoveRename | null {
  if (name === undefined) return null;
  const problem = integrationEditValueProblem('name', name);
  if (problem || name === null) {
    throw new ApiError(
      422,
      ApiErrorCode.INTEGRATION_INVALID_VALUE,
      problem ?? 'This field cannot be cleared',
      { field: 'name' },
    );
  }
  if (name === check.row.name) return null;
  if (check.nameLocked) throw fieldLockedError(['name']);
  return { from: check.row.name, to: name };
}
