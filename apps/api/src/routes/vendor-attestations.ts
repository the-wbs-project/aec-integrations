/**
 * Vendor attestation authoring (`/api/vendor/*`, AECI-301 /
 * `STAGE_2_ATTESTATIONS_SPEC.md` §5) — Drizzle/D1.
 *
 *   GET    /api/vendor/integrations                 — the attestable surface (and,
 *                                                     since AECI-1008, the
 *                                                     contestable one).
 *   POST   /api/vendor/claims                       — create a claim + affirm it.
 *   PUT    /api/vendor/claims/:claimId/attestation  — assert or deny.
 *   DELETE /api/vendor/claims/:claimId/attestation  — retract (204).
 *   DELETE /api/vendor/claims/:claimId              — delete a row the caller added,
 *                                                     while no other company or AECi
 *                                                     has a live answer (204, AECI-1245).
 *
 * This is the write surface that makes `vendor_a` / `vendor_b` real. Until it
 * shipped, `computeAgreement` could only ever return `unverified`, because no
 * code path could create a vendor attestation (`STAGE_1_5_SPEC.md` §3.4). It must
 * not reach a public environment without §4/AECI-605, or a single vendor's
 * self-assertion would render as "Vendor-confirmed" — the §8.1(4) failure.
 *
 * `routes/vendor.ts` holds the narrative of this surface's invariants; read that
 * header first. This module adds five rules of its own.
 *
 * ── 1. AUTHORITY IS DERIVED, NEVER SENT ─────────────────────────────────────
 * Which slot the caller may fill comes from product ownership in
 * `product_vendors`, resolved by `lib/attestation-authority.ts` and nothing else
 * (§2.3 — no handler re-derives the table). Nothing on the wire carries a slot or
 * a vendor id. A claim or integration the caller touches neither endpoint of is a
 * **404, not a 403**: a vendor must not be able to probe another vendor's surface.
 *
 * ── 2. THE GATE ORDER, AND ITS ONE ADAPTATION ───────────────────────────────
 * `vendor-product-versions.ts` proves ownership FIRST, in its own wave, and parses
 * the body last — it can, because its product id is a path param. **Here the
 * integration id lives in the POST body**, so authority cannot be resolved before
 * the body is read. The order is therefore:
 *
 *   1. Shape-only Zod parse. It touches no DB, so a 400 from it is
 *      existence-independent and leaks nothing about the integration.
 *   2. Authority, alone in its wave (only the caller's own `vendors` row rides
 *      along, exactly as `requireOwnedProduct` does) — checked in order:
 *      authority → 404, then `assertAttestableEdge` → 403 `FORBIDDEN`, then
 *      `requireAttestationCapability` → 403 `ENTITLEMENT_REQUIRED` (AECI-623; per
 *      product since the 2026-10-14 ruling: the caller's endpoint product's own
 *      license decides). The edge gate sits BETWEEN the two on purpose: a vendor
 *      without the capability on a connector-powered edge must not be told that
 *      an entitlement would unlock it (AECI-705 / §14).
 *   3. Everything else — vocabulary resolution, the duplicate-identity check,
 *      version-stamp authority. All of it resolves BEFORE the batch opens, so
 *      nothing is ever half-applied.
 *
 * Folding step 3 into step 2 is the specific mistake `createUpdateVendorProductHandler`
 * warns about: a 400 naming a bad `data_object` would win the `Promise.all` race
 * and answer a request that should have been a flat 404.
 *
 * `GET` is **not** capability-gated — only ownership. Authoring is the
 * `attestation.author` capability (§1); reading your own surface is not, so the §6
 * tab renders read-only and explains what active access unlocks instead of
 * 403-ing a vendor out of its own data. Same split as AECI-607's version CRUD.
 *
 * ── 3. A VENDOR OWNING BOTH ENDPOINTS WRITES BOTH SLOTS ─────────────────────
 * `product_vendors` is many-to-many, so one company can own both endpoints of an
 * integration and hold both slots. Every write here fills **every slot the caller
 * owns**. The alternative — write `vendor_a` only — cannot retract a pre-existing
 * `vendor_b` row from the same company, which would leave a claim carrying two
 * live rows from one vendor that can disagree (the self-contradiction §4.5 had to
 * add a special case for), and would leave `DELETE` unable to clear. It changes
 * nothing for the reader either way: §4 dedupes voters by `attested_by_vendor_id`,
 * so one company is one voter and still renders `single_source`.
 *
 * ── 4. SUPERSESSION IS RETRACT-THEN-INSERT, AND THE ORDER IS THE ARGUMENT ───
 * `attestations_slot_key` is `unique(claim_id, source) WHERE retracted_at IS NULL`.
 * SQLite evaluates it per statement, so within the batch the retract `UPDATE`
 * must precede the `INSERT` — reversed, the insert collides with the row it is
 * about to supersede and takes the whole batch down. Never `UPDATE` an existing
 * attestation in place: the history is append-only because §9's timeline reads it.
 *
 * The retract filters on `source IN (owned slots)` and NOT on
 * `attested_by_vendor_id`, deliberately. Two accounts on different vendors can
 * co-own one product and target one slot (§2.1); the partial unique index makes
 * that last-write-wins, so the incoming write must clear whatever holds the slot
 * or the insert fails.
 *
 * ── 5. CONNECTOR-POWERED EDGES ARE NOT ATTESTABLE (AECI-705) ────────────────
 * `vendor_a` / `vendor_b` presume two accountable ENDPOINT vendors. On an edge
 * delivered by a connector — `powered_by_product_id` set, or
 * `mechanism_kind='iPaaS'` — neither endpoint built the plumbing, so `POST` and
 * `PUT` answer **403** (`assertAttestableEdge`). `DELETE` stays open, because an
 * edge can become powered after a vendor has already attested. The list endpoint
 * still returns these rows, flagged `attestable: false` with the connector on
 * `powered_by`, so the portal can explain rather than hide — filtering them out
 * would change the scoping predicate the AECI-627 cursor must match.
 *
 * ── WRITE MECHANICS ─────────────────────────────────────────────────────────
 * One `db.batch([...])` per write carrying every mutation and its `audit_log`
 * rows (the §26.1 invariant — D1 has no interactive transactions). Ids are
 * generated up front, never read back from `db.batch()`. Post-commit,
 * `afterVendorWrite` enqueues the Cache-Tag purge and forwards the audit rows to
 * Datadog, both best-effort. The purge carries `pairCacheTag(src, tgt)` — the same
 * tag the pair page emits, keep them in lockstep — plus `product:{slug}` for both
 * endpoints, whose detail pages render the claims-aware direction column.
 *
 * **No Algolia reindex.** Claims do not feed the index; vendor edits reach search
 * on the nightly watermark sync (`STAGE_2_SPEC.md` §8.3(5)).
 */

import { syncServiceRightsFor } from './vendor-connectors';
import {
  ApiErrorCode,
  attestationNoteProblem,
  computeAgreement,
  conflictSince,
  isAwaitingCounterpartAnswer,
  claimDirectionForContext,
  claimDirectionFromContext,
  CreateVendorClaimSchema,
  EMPTY_SIDE_LINKS,
  INTEGRATION_CONTEST_FIELDS,
  ListVendorIntegrationsResponseSchema,
  UpsertVendorAttestationSchema,
  VendorClaimResponseSchema,
  type AgreementAttestation,
  type ClaimDirection,
  type ContextDirection,
  type HistoricalAttestation,
  type ContestableFields,
  type CounterpartyAttestation,
  type ListVendorIntegrationsResponse,
  type VendorClaim,
  type VendorClaimResponse,
  type OwnedIntegration,
  type ProductLink,
  type VendorIntegration,
  type VendorOwnAttestation,
  effectiveRetiredBy,
} from '@aeci/shared';
import { type AuditLogEntry } from '@aeci/shared/audit-log';
import { compareText } from '@aeci/shared/text-sort';
import { and, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm';

import { hiddenFieldsByEntity } from '../lib/field-hides';
import { lockedFieldsByEntity } from '../lib/field-overrides';
import { isConnectorPoweredEdge } from '../lib/connector-powered';
import { loadOwnedIntegrations } from '../lib/owned-integrations';
import {
  loadOwnedFlows,
  aeciCorrectionsRelationConfig,
  isAeciCorrected,
  ownerAnswersRelationConfig,
  ownerFlowContextOf,
  ownerMaintainsFlows,
  ownerVote,
  type OwnerFlowContext,
} from '../lib/owner-flows';
import { assertIntegrationLive } from '../lib/live-integration';
import { toSideLinks } from '../lib/integration-vendor-links';
import { claimAddedNotificationAudit } from '../lib/claim-added-notification';
import { storedFieldValue, toWireValue } from '../lib/integration-contests';

import { getDb, type Db } from '../db/client';
import {
  attestations,
  claims,
  integrations,
  productVendors,
  productVersions,
  products,
  taxonomyDataObjects,
  vendors,
} from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { json, noContent } from '../http';
import {
  ATTESTATION_SLOTS,
  resolveAttestationSlots,
  resolveAttestationSlotsForVendor,
  resolveClaimAuthority,
  assertClaimProvenance,
  claimProvenance,
  type AttestationAuthority,
  type AttestationSlot,
} from '../lib/attestation-authority';
import { auditInsert, landedAuditEntries, type BatchStmt, type BatchTuple } from '../lib/audit';
import { ONE_ROW } from '../lib/integration-claims';
import {
  loadThreadsOnClaims,
  openThreadOnClaim,
  planClaimRemovedThreadCloses,
  threadCloseStatements,
  type OpenThread,
} from '../lib/claim-thread-lifecycle';
import { auditActorType, productTier, requireProductCapability } from '../lib/authz';
import { loadDataObjectResolver, type DataObjectTerm } from '../lib/data-object-vocabulary';
import { productLinkColumns, toMechanismKind, toOwnedProductLink } from '../lib/drizzle-helpers';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { publicSiteBase } from '../lib/public-urls';
import { pairCacheTag } from './promote-pair';
import { attestationEditRecrawl } from './vendor-recrawl';
import {
  afterVendorWrite,
  AUDIT_SOURCE,
  parseJsonBody,
  recrawlEnabled,
  sessionProductPlan,
  sessionVendorId,
  sessionVendorPlan,
  type VendorContext,
  type VendorRecrawl,
  type VendorRow,
  vendorAuditEntry,
  stampCauseProductPlan,
} from './vendor-shared';
import { runBatch } from '../db/batch';

/** Live attestations only. `retracted_at` is supersession — the ONLY column that
 *  may gate a read. `deprecated_at` is a version stamp and must never filter
 *  (`schema.ts` spells the distinction out at the table). */
const liveAttestationsWhere = isNull(attestations.retractedAt);

/** The endpoint product a slot speaks for: `vendor_a` = endpoint A = the
 *  integration's `source_product_id`, `vendor_b` = endpoint B (§3.2). */
function endpointProductFor(authority: AttestationAuthority, slot: AttestationSlot): string {
  return slot === 'vendor_a' ? authority.sourceProductId : authority.targetProductId;
}

/**
 * The `attestation.author` gate, PER PRODUCT (ruled 2026-10-14,
 * `docs/VENDOR_SIGNUP_PROCESS.md` §2). The product it reads is the caller's own
 * endpoint of the integration: the product of the slot the caller holds. That
 * product must hold a live license on the caller's own billing account
 * (`productTier`), exactly as `requireProductCapability` reads it for a product
 * edit.
 *
 * A caller owning BOTH endpoints passes when EITHER of its endpoint products is
 * Managed. Header rule 3 is why: the write fills every slot the caller owns, and
 * §4 dedupes voters by vendor, so the company casts one vote on the integration
 * whichever endpoint it speaks for. Requiring both would refuse a vote the
 * company has paid for on one of the two products it is about. The same answer
 * holds on both of the portal's listings of that integration, which is what the
 * one-position rule on `VendorIntegrationSchema` needs.
 *
 * Refused: `403 ENTITLEMENT_REQUIRED`, `details.tier` = the caller's endpoint
 * product's tier (endpoint A first when it owns both, both being unlicensed).
 *
 * **Every live tier passes since AECI-2038** (ruled 2026-11-24, ruling 5 on epic
 * AECI-2035): `TIER_CAPABILITIES.unclaimed` holds `attestation.author`, so a Free
 * endpoint product confirms like a Managed one. The call stays, as the
 * `review.reply` gate did after AECI-1590, so a tier the build does not know
 * still fails closed.
 */
function requireAttestationCapability(c: VendorContext, authority: AttestationAuthority): void {
  const owned = authority.slots.map((slot) => endpointProductFor(authority, slot));
  const session = c.get('auth');
  // `slots` is never empty past `resolveAttestationSlots`, so `owned[0]` exists.
  const product =
    owned.find((productId) => productTier(session, productId) !== 'unclaimed') ?? owned[0]!;
  requireProductCapability(c, product, 'attestation.author');
}

/**
 * Whether the caller's frame is endpoint A. Every direction on this surface is
 * relative to it, and so is `context_product`.
 *
 * ── THE FRAME IS A PARAMETER NOW (AECI-666) ─────────────────────────────────
 * It used to be derived: "a caller owning BOTH endpoints frames from A —
 * arbitrary, but it has to be something". That was true while the portal had ONE
 * vendor-wide Integrations tab, where a single arbitrary frame is all a flat list
 * can show. The tab is now per-product, so an owns-both integration is listed
 * under both of the caller's products and each listing has to be framed against
 * the product it is filed under — otherwise inbound/outbound read backwards on
 * one of them.
 *
 * So `contextProductId` decides when supplied, and the old A-first rule remains
 * the fallback for callers with no product in hand. Passing a product the caller
 * does not own, or that is not an endpoint of this integration, is a programming
 * error rather than bad input — see {@link assertContextProduct}, which the write
 * paths run because there the id arrives from the client.
 */
function contextIsSourceFor(
  authority: AttestationAuthority,
  contextProductId?: string | null,
): boolean {
  if (contextProductId) return contextProductId === authority.sourceProductId;
  return authority.slots.includes('vendor_a');
}

/**
 * Guard the client-supplied frame on the §5 write paths.
 *
 * A vendor may only frame a write against an endpoint it actually owns: framing
 * against the *counterparty's* product would silently invert `inbound`/`outbound`
 * on the way into `claims.direction` and write the opposite flow to the one the
 * vendor chose. Ownership is already resolved (`authority.slots`), so this is a
 * lookup, not a second query.
 *
 * A 400 rather than a 404: by the time this runs the caller has passed the
 * ownership gate on the integration, so the existence of the integration is
 * already disclosed and there is nothing left to protect. The failing field is
 * named, per the §5.2 interactive-caller rule.
 */
function assertContextProduct(authority: AttestationAuthority, contextProductId: string): void {
  const owned = authority.slots.map((slot) => endpointProductFor(authority, slot));
  if (!owned.includes(contextProductId)) {
    throw new ApiError(
      400,
      'VALIDATION_FAILED',
      'context_product_id must be one of your own products on this integration',
      { field: 'context_product_id' },
    );
  }
}

// ─── Attestation → wire ──────────────────────────────────────────────────────

/** The attestation columns every read on this surface hydrates. */
const attestationColumns = {
  id: true,
  source: true,
  asserted: true,
  note: true,
  attestedByVendorId: true,
  retractedAt: true,
  introducedVersionId: true,
  deprecatedVersionId: true,
  updatedAt: true,
} as const;

interface RawAttestation {
  id: string;
  source: string;
  asserted: boolean;
  note: string | null;
  attestedByVendorId: string | null;
  retractedAt: string | null;
  introducedVersionId: string | null;
  deprecatedVersionId: string | null;
  updatedAt: string;
}

function isOwnAttestation(
  row: RawAttestation,
  vendorId: string,
  slots: readonly AttestationSlot[],
): boolean {
  return row.attestedByVendorId === vendorId && slots.includes(row.source as AttestationSlot);
}

function toOwnAttestation(row: RawAttestation): VendorOwnAttestation {
  return {
    slot: row.source as AttestationSlot,
    asserted: row.asserted,
    note: row.note,
    introduced_version_id: row.introducedVersionId,
    deprecated_version_id: row.deprecatedVersionId,
    updated_at: row.updatedAt,
  };
}

/**
 * The other party's live position, reduced to stance + note.
 *
 * "Other party" is keyed off the **vendor identity**, not off the slot. Usually
 * that is the counterparty endpoint's vendor; it can also be a second vendor
 * co-owning the caller's own product and holding the caller's slot (§2.1's
 * data-quality case). Both are genuinely someone else's assertion, and hiding the
 * second would make the caller's own dashboard disagree with the pair page. The
 * true counterparty wins when both exist.
 */
function toCounterparty(
  live: readonly RawAttestation[],
  vendorId: string,
  slots: readonly AttestationSlot[],
): CounterpartyAttestation | null {
  const others = live.filter(
    (row) => row.source !== 'aeci' && !isOwnAttestation(row, vendorId, slots),
  );
  const preferred =
    others.find((row) => !slots.includes(row.source as AttestationSlot)) ?? others[0];
  return preferred ? { asserted: preferred.asserted, note: preferred.note } : null;
}

/** `computeAgreement`'s input shape. The rows are already `retracted_at IS NULL`,
 *  but the field is passed through — the shared engine re-checks it, and a caller
 *  that assembled the set another way must not be able to resurrect a dead vote. */
function toAgreementVote(row: RawAttestation): AgreementAttestation {
  return {
    source: row.source,
    asserted: row.asserted,
    attestedByVendorId: row.attestedByVendorId,
    retractedAt: row.retractedAt,
  };
}

interface ClaimShape {
  id: string;
  direction: string;
  origin: string;
  dataObject: { slug: string; name: string };
  /** AECI-1153. Who created a vendor row; never crosses the wire. */
  createdByVendorId: string | null;
  createdAt: string | null;
}

/**
 * Who added the row, from the caller's seat (AECI-1153). `created_by_vendor_id`
 * itself never crosses the wire: only whether it is the caller's vendor.
 */
function addedBy(claim: ClaimShape, vendorId: string): VendorClaim['added_by'] {
  if (claim.origin !== 'vendor' || claim.createdByVendorId === null) return null;
  return claim.createdByVendorId === vendorId ? 'you' : 'counterpart';
}

/**
 * May the caller delete this row (AECI-1245, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.17.4)?
 * Only the company that added it, and only while every live attestation is its own.
 * A live No blocks the delete as a Yes does. So does a row whose attesting vendor was
 * deleted (`attested_by_vendor_id` is SET NULL), because it is someone else's answer.
 * The {@link claimDeleteSentinel} repeats this rule at commit time.
 */
function canDeleteClaim(
  claim: Pick<ClaimShape, 'origin' | 'createdByVendorId'>,
  live: readonly Pick<RawAttestation, 'source' | 'attestedByVendorId'>[],
  vendorId: string,
): boolean {
  return (
    isAdder(claim, vendorId) &&
    live.every((row) => row.source !== 'aeci' && row.attestedByVendorId === vendorId)
  );
}

/**
 * `contextIsSource` is passed rather than re-derived from `slots` (AECI-666).
 * The two are NOT the same question: `slots` answers "which positions are mine to
 * write", which stays the full owned set even when the caller owns both endpoints,
 * while the frame answers "which product is this listing filed under", which is one
 * endpoint at a time. Deriving the frame from `slots` is what pinned an owns-both
 * integration to endpoint A and made it unrenderable under its other product.
 */
function toVendorClaim(
  claim: ClaimShape,
  integrationId: string,
  live: readonly RawAttestation[],
  vendorId: string,
  authority: Pick<AttestationAuthority, 'slots'>,
  contextIsSource: boolean,
  /** AECI-1153. When the claim's agreement last became `conflict`, from
   *  {@link conflictStarts}. Read only when the agreement is `conflict`. */
  raisedAt: string | null = null,
  /** AECI-2039. The counting owner answer on a Sync Service pair, from
   *  `ownerVote`. It decides `agreement` only: it is nobody's `mine` or
   *  `counterparty`, because an endpoint vendor never answers there. */
  ownerAnswer: AgreementAttestation | null = null,
  /** AECI-2139. AECi corrected this flow, so no public page shows it. */
  aeciCorrected = false,
): VendorClaim {
  const slots = authority.slots;
  const votes = live.map(toAgreementVote);
  const agreement = computeAgreement(ownerAnswer ? [...votes, ownerAnswer] : votes);
  return {
    id: claim.id,
    integration_id: integrationId,
    data_object_slug: claim.dataObject.slug,
    data_object_name: claim.dataObject.name,
    direction: claimDirectionForContext(claim.direction as ClaimDirection, contextIsSource),
    agreement,
    origin: claim.origin === 'vendor' ? 'vendor' : 'aeci',
    mine: live
      .filter((row) => isOwnAttestation(row, vendorId, slots))
      .map(toOwnAttestation)
      // Stable `vendor_a` before `vendor_b`, matching `slotsForOwnership`. An
      // enum token, so a BINARY compare, never `localeCompare` (AECI-1243).
      .sort((a, b) => binaryCompare(a.slot, b.slot)),
    counterparty: toCounterparty(live, vendorId, slots),
    added_by: addedBy(claim, vendorId),
    can_delete: canDeleteClaim(claim, live, vendorId),
    created_at: claim.createdAt,
    // Non-null exactly when the agreement is `conflict`. The id is the claim id: a
    // claim holds at most one open disagreement at a time.
    disagreement:
      agreement === 'conflict'
        ? { id: claim.id, raised_at: raisedAt ?? new Date().toISOString() }
        : null,
    owner_answer: ownerAnswer === null ? null : ownerAnswer.asserted ? 'yes' : 'no',
    aeci_corrected: aeciCorrected,
  };
}

// ─── Disagreement dates (AECI-1153) ──────────────────────────────────────────

/**
 * When each claim's current run of `conflict` began: `conflictSince` over the
 * claim's whole vendor attestation history, live and retracted
 * (`API_CONTRACTS.md` §6.14). Derived, never stored.
 *
 * ONE extra SELECT, for the claims in `conflict` only, and none when there are
 * none. The ids go in as a single JSON array through `json_each(?)`, never as an
 * `inArray` list: D1 caps bound parameters per query, and one vendor's conflict
 * set has no fixed bound.
 *
 * The history is read in one statement, so the replay describes one consistent
 * snapshot. A write racing this read can leave the replay ending outside
 * `conflict` while the list's own read said `conflict`; then the newest instant in
 * the history stands in, so `disagreement` is still non-null exactly when the
 * listed agreement is `conflict`.
 */
async function conflictStarts(db: Db, claimIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (claimIds.length === 0) return out;
  const rows = await db
    .select({
      claimId: attestations.claimId,
      source: attestations.source,
      asserted: attestations.asserted,
      attestedByVendorId: attestations.attestedByVendorId,
      createdAt: attestations.createdAt,
      retractedAt: attestations.retractedAt,
    })
    .from(attestations)
    .where(
      and(
        sql`${attestations.claimId} IN (SELECT value FROM json_each(${JSON.stringify(claimIds)}))`,
        ne(attestations.source, 'aeci'),
      ),
    );
  const byClaim = new Map<string, HistoricalAttestation[]>();
  for (const row of rows) {
    const list = byClaim.get(row.claimId) ?? [];
    list.push(row);
    byClaim.set(row.claimId, list);
  }
  for (const [claimId, history] of byClaim) {
    const since =
      conflictSince(history) ??
      history
        .map((row) => row.retractedAt ?? row.createdAt)
        .sort()
        .at(-1) ??
      null;
    if (since) out.set(claimId, since);
  }
  return out;
}

// ─── Cache tags ──────────────────────────────────────────────────────────────

/**
 * What an attestation write invalidates (§5.2).
 *
 * `pairCacheTag` is the SAME `pair:{min}__{max}` the pair page emits
 * (`promote-pair.ts` is the single primitive) — a claim edit is exactly what that
 * page renders. `product:{slug}` for both endpoints covers the product-detail
 * integrations table, whose `context_direction` is claims-aware and drops a claim
 * every vendor denies (§4.3). `index:products` is NOT emitted: claims never
 * appear on the catalog.
 */
function attestationEditTags(sourceSlug: string, targetSlug: string): string[] {
  return [pairCacheTag(sourceSlug, targetSlug), `product:${sourceSlug}`, `product:${targetSlug}`];
}

/**
 * The re-crawl payload for a claim or attestation write (AECI-944).
 *
 * The same three pages `attestationEditTags` purges — pair page, both endpoint
 * products — because a claim or attestation changes the claim lanes on the pair
 * page and the direction/maintenance markers on each product's integration row.
 *
 * Returns `undefined` off a public environment so `afterVendorWrite` skips the
 * buffering entirely rather than deriving URLs against a base that does not
 * exist.
 *
 * `productId` (AECI-1184) is the caller's framed endpoint: the product named by
 * `context_product_id` (asserted owned), else endpoint A when the caller holds
 * slot A, else endpoint B. Exactly the product {@link contextIsSourceFor} frames
 * the write against, so it is always one the session vendor sells.
 */
function recrawlFor(
  c: VendorContext,
  endpoints: { sourceSlug: string; targetSlug: string },
  authority: AttestationAuthority,
  contextIsSource: boolean,
): VendorRecrawl | undefined {
  if (!recrawlEnabled(c.env)) return undefined;
  const base = publicSiteBase(c.env);
  if (!base) return undefined;
  return {
    ...attestationEditRecrawl(base, endpoints.sourceSlug, endpoints.targetSlug),
    productId: framedProductId(authority, contextIsSource),
  };
}

/**
 * The caller's framed endpoint: the cause product of a claim or attestation write.
 * {@link recrawlFor} gates resubmission on it, and the write's audit rows record
 * its plan through `stampCauseProductPlan` (AECI-1376), so the two read one value.
 */
function framedProductId(authority: AttestationAuthority, contextIsSource: boolean): string {
  return contextIsSource ? authority.sourceProductId : authority.targetProductId;
}

// ─── Shared loads ────────────────────────────────────────────────────────────

/** The path's claim id. Present by routing, but Hono types it optional. */
function claimIdParam(c: VendorContext): string {
  const claimId = c.req.param('claimId');
  if (!claimId) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Missing claim id', { field: 'claimId' });
  }
  return claimId;
}

/**
 * Authority + the caller's own vendor row, in ONE wave, checked IN ORDER.
 *
 * The two reads are co-located because neither can produce anything but the 404
 * this wave owns. The vendor row is not an authorization input (AECI-623): it
 * only turns a seat whose vendor was deleted into a 404. The capability gate runs
 * after this returns, so a non-owner never gets the 403 that would confirm the
 * resource exists. Identical shape to `requireOwnedProduct`.
 */
async function authorityAndVendor<T>(
  db: Db,
  vendorId: string,
  resolve: () => Promise<T>,
): Promise<{ resolved: T; vendor: VendorRow }> {
  const [resolved, vendor] = await Promise.all([
    resolve(),
    db.query.vendors.findFirst({ where: eq(vendors.id, vendorId) }),
  ]);
  // A granted seat whose vendor row has since been deleted. `GET /api/vendor/me`
  // answers 404 for the same state; do the same rather than 500.
  if (!vendor) throw notFoundError('vendor', { id: vendorId });
  return { resolved, vendor };
}

/**
 * The AECI-705 edge gate: refuse authoring on a **connector-powered** edge.
 *
 * Neither endpoint vendor built the plumbing on these — Zapier, Workato or Agave
 * did, and the connector has no attestation seat (`STAGE_2_SPEC.md` §8.8(5)).
 * Prompting either endpoint asks about work it did not do, and a denial on true
 * curation renders as a correction signal against AECi. The predicate is the
 * union in `lib/connector-powered.ts`; the argument for the union is on that
 * module.
 *
 * **403, not the 404 the ownership check above returns.** The §2.1 non-disclosure
 * rule exists so a vendor cannot probe for another vendor's integration — but by
 * the time this runs the caller has already proven it owns an endpoint, and
 * powered-ness is public on the pair page. There is nothing left to conceal, and
 * a 404 here would be a lie the caller can disprove by loading its own page.
 *
 * **It runs BEFORE `requireAttestationCapability`, and that order is load-bearing.**
 * Reversed, a vendor without `attestation.author` on a powered edge is told to
 * activate access in order to author — a promise an entitlement will never keep,
 * because no tier unlocks this edge. The copy therefore points at the
 * connector, never at verification, ranking or placement (§5.2).
 *
 * `DELETE` is deliberately NOT gated — see its handler.
 */
function assertAttestableEdge(authority: AttestationAuthority): void {
  if (!isConnectorPoweredEdge(authority)) return;
  throw new ApiError(
    403,
    'FORBIDDEN',
    // AECI-2039: the second sentence ("AEC Integrations maintains what it moves") was
    // false on a claimed row, and on a Sync Service row the owner maintains the flows.
    'This integration is delivered through a connector, so neither product vendor can attest to it.',
  );
}

/** The two endpoint slugs, for the purge tags. */
async function endpointSlugs(
  db: Db,
  authority: AttestationAuthority,
): Promise<{ sourceSlug: string; targetSlug: string }> {
  const rows = await db.query.products.findMany({
    columns: { id: true, slug: true },
    where: inArray(products.id, [authority.sourceProductId, authority.targetProductId]),
  });
  const slugById = new Map(rows.map((row) => [row.id, row.slug]));
  const sourceSlug = slugById.get(authority.sourceProductId);
  const targetSlug = slugById.get(authority.targetProductId);
  // Both are NOT NULL FKs, so this is unreachable short of a corrupt row — fail
  // loudly rather than emitting a `pair:undefined__…` tag nothing will ever purge.
  if (!sourceSlug || !targetSlug) {
    throw new ApiError(500, 'INTERNAL_ERROR', 'Integration endpoint product is missing');
  }
  return { sourceSlug, targetSlug };
}

/** Every live attestation on a claim, for the agreement recompute and the
 *  counterparty view. */
async function liveAttestationsFor(db: Db, claimId: string): Promise<RawAttestation[]> {
  return db.query.attestations.findMany({
    columns: attestationColumns,
    where: and(eq(attestations.claimId, claimId), liveAttestationsWhere),
  });
}

// ─── The claim_added recipients (AECI-1153 / §7.6) ────────────────────────────

interface ClaimAddedTargets {
  /** Vendors of the OTHER endpoint, minus the adder. Empty when the caller holds
   *  both endpoints, or when the other product has no `product_vendors` row. */
  recipients: string[];
  /** The other endpoint: the recipients' own product, which frames `direction`. */
  recipientProductIsSource: boolean;
  /** The adder's product, "the other product" as the recipients see it. */
  adderProduct: { slug: string; name: string } | null;
  integrationName: string | null;
}

/**
 * Who hears about an added row, and the snapshot the ledger row carries
 * (`STAGE_2_ATTESTATIONS_SPEC.md` §7.6). Every vendor holding the OTHER endpoint's
 * product through `product_vendors`, minus the vendor that added the row. A caller
 * holding both endpoints tells nobody: no other company answers for either side.
 * Resolved before the batch opens, like everything else this handler writes.
 */
async function claimAddedTargets(
  db: Db,
  authority: AttestationAuthority,
  vendorId: string,
): Promise<ClaimAddedTargets> {
  const holdsSource = authority.slots.includes('vendor_a');
  const holdsTarget = authority.slots.includes('vendor_b');
  if (holdsSource && holdsTarget) {
    return {
      recipients: [],
      recipientProductIsSource: false,
      adderProduct: null,
      integrationName: null,
    };
  }
  const recipientProductId = holdsSource ? authority.targetProductId : authority.sourceProductId;
  const adderProductId = holdsSource ? authority.sourceProductId : authority.targetProductId;
  const [vendorRows, adder, integration] = await Promise.all([
    db
      .select({ vendorId: productVendors.vendorId })
      .from(productVendors)
      .where(eq(productVendors.productId, recipientProductId)),
    db.query.products.findFirst({
      columns: { slug: true, name: true },
      where: eq(products.id, adderProductId),
    }),
    db.query.integrations.findFirst({
      columns: { name: true },
      where: eq(integrations.id, authority.integrationId),
    }),
  ]);
  return {
    // Sorted by id: an id ordering stays BINARY (`API_CONTRACTS.md` §3.2).
    recipients: [...new Set(vendorRows.map((row) => row.vendorId))]
      .filter((id) => id !== vendorId)
      .sort(),
    recipientProductIsSource: !holdsSource,
    adderProduct: adder ? { slug: adder.slug, name: adder.name } : null,
    integrationName: integration?.name ?? null,
  };
}

// ─── Version-stamp authority (§8.2) ──────────────────────────────────────────

interface VersionStampInput {
  introduced_version_id?: string | null;
  deprecated_version_id?: string | null;
}

interface VersionStamps {
  introducedVersionId: string | null;
  deprecatedVersionId: string | null;
}

/**
 * Resolve the version stamps for each slot the caller is about to write.
 *
 * §8.2: **the referenced version always belongs to the attesting side's own
 * endpoint product** — a `vendor_a` attestation stamps versions of product A. The
 * FK cannot express that, so it is enforced here. A version belonging to neither
 * of the caller's owned endpoints is a `400` naming the field; an unknown id
 * answers identically, so the response cannot be used to test whether a version
 * exists on some other product.
 *
 * A version belongs to exactly one product, so for a caller holding BOTH slots
 * the stamp lands on the matching slot and the other slot's stamp stays `null` —
 * anything else would have one endpoint asserting facts about the other's release
 * history, which is the boundary §8.2 draws.
 */
async function resolveVersionStamps(
  db: Db,
  authority: AttestationAuthority,
  input: VersionStampInput,
): Promise<(slot: AttestationSlot) => VersionStamps> {
  const requested = [input.introduced_version_id, input.deprecated_version_id].filter(
    (id): id is string => typeof id === 'string',
  );
  if (requested.length === 0) {
    return () => ({ introducedVersionId: null, deprecatedVersionId: null });
  }

  const rows = await db.query.productVersions.findMany({
    columns: { id: true, productId: true },
    where: inArray(productVersions.id, [...new Set(requested)]),
  });
  const productByVersion = new Map(rows.map((row) => [row.id, row.productId]));
  const ownedEndpoints = new Set(
    authority.slots.map((slot) => endpointProductFor(authority, slot)),
  );

  const assertOwned = (id: string | null | undefined, field: string): void => {
    if (typeof id !== 'string') return;
    const productId = productByVersion.get(id);
    if (!productId || !ownedEndpoints.has(productId)) {
      throw new ApiError(
        400,
        'VALIDATION_FAILED',
        'Version must belong to a product you own on this integration',
        { field },
      );
    }
  };
  assertOwned(input.introduced_version_id, 'introduced_version_id');
  assertOwned(input.deprecated_version_id, 'deprecated_version_id');

  return (slot) => {
    const endpoint = endpointProductFor(authority, slot);
    const stampFor = (id: string | null | undefined): string | null =>
      typeof id === 'string' && productByVersion.get(id) === endpoint ? id : null;
    return {
      introducedVersionId: stampFor(input.introduced_version_id),
      deprecatedVersionId: stampFor(input.deprecated_version_id),
    };
  };
}

// ─── Attestation row construction ────────────────────────────────────────────

interface NewAttestationInput {
  claimId: string;
  vendorId: string;
  asserted: boolean;
  note: string | null;
  now: string;
  stampsFor: (slot: AttestationSlot) => VersionStamps;
}

type AttestationRow = typeof attestations.$inferInsert;

/** One row per slot the caller owns — see rule 3 in the header. */
function newAttestationRows(
  slots: readonly AttestationSlot[],
  input: NewAttestationInput,
): AttestationRow[] {
  return slots.map((slot) => ({
    id: crypto.randomUUID(),
    claimId: input.claimId,
    source: slot,
    asserted: input.asserted,
    note: input.note,
    // The coarse ISO date stamps stay null: this surface writes the PRECISE
    // `*_version_id` form (§8.2). The dates remain the fallback for the claims
    // promote has written, which carry no version data at all.
    introducedAt: null,
    deprecatedAt: null,
    ...input.stampsFor(slot),
    retractedAt: null,
    attestedByVendorId: input.vendorId,
    createdAt: input.now,
    updatedAt: input.now,
  }));
}

function attestationAudit(
  c: VendorContext,
  action: 'attestation.created' | 'attestation.retracted',
  row: { id: string; source: string },
  context: { vendorId: string; claimId: string; integrationId: string },
  state: { beforeState?: unknown; afterState?: unknown },
): AuditLogEntry {
  const session = c.get('auth');
  return {
    actorId: session.userId,
    actorType: auditActorType(session),
    action,
    entityType: 'attestation',
    entityId: row.id,
    ...state,
    metadata: {
      source: AUDIT_SOURCE,
      vendorId: context.vendorId,
      claimId: context.claimId,
      integrationId: context.integrationId,
      slot: row.source,
    },
  };
}

// ─── The maintenance marker's vendor branch (AECI-616 / §13) ─────────────────
//
// `integrations.maintained_by` is what makes the pair page's header read
// `Vendor maintained` instead of `AEC Integrations maintained`, and
// `last_reviewed_at` is the date beside it. This surface is the ONLY writer of the
// `'vendor'` value — promote deliberately does not accept the column, so a routine
// promote push can never flip a record back (the AECI-520 / AECI-604 lesson).
//
// Both directions ride in the SAME `db.batch` as the attestation mutation (§26.1),
// each with its own `audit_log` row. They are pushed AFTER the attestation
// statements, because the retract direction's guard depends on the retraction
// having already applied — see `hasLiveVendorAttestation`.

/** The two vendor-authored `attestations.source` values, as a live-row filter. */
const liveVendorAttestationWhere = and(
  inArray(attestations.source, [...ATTESTATION_SLOTS]),
  liveAttestationsWhere,
);

/**
 * Does the integration still carry a live VENDOR attestation once `excludeIds` are
 * gone? Called pre-batch with the ids this request is about to retract, because a
 * pre-batch read cannot see a write the batch has not made yet — subtracting them
 * by hand is what makes the answer describe the post-commit world.
 *
 * Integration-grain on purpose: `liveAttestationsFor` is claim-grain, and one
 * integration carries many claims. Retracting a vendor's last attestation on ONE
 * claim must not un-vendor an integration where they still hold nine others.
 */
async function hasLiveVendorAttestation(
  db: Db,
  integrationId: string,
  excludeIds: readonly string[],
): Promise<boolean> {
  const rows = await db
    .select({ id: attestations.id })
    .from(attestations)
    .innerJoin(claims, eq(claims.id, attestations.claimId))
    .where(
      and(
        // `anchor_id` leads `claims_identity_key` (AECI-1484). The NOT NULL pins it
        // to the integrations arm, so this is exactly `integration_id = ?`.
        eq(claims.anchorId, integrationId),
        isNotNull(claims.integrationId),
        liveVendorAttestationWhere,
        excludeIds.length ? notInArray(attestations.id, [...excludeIds]) : undefined,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Flip the integration to vendor-maintained and stamp the review date.
 *
 * Unconditional, and therefore always a real state change worth an audit row: even
 * when the integration is already `'vendor'`, the vendor just re-asserted something
 * about it, and that IS the review `last_reviewed_at` records.
 */
function vendorMaintainedFlip(
  c: VendorContext,
  db: Db,
  authority: AttestationAuthority,
  now: string,
  context: { vendorId: string; claimId: string },
): { stmt: BatchStmt; audit: AuditLogEntry } {
  return {
    stmt: db
      .update(integrations)
      .set({ maintainedBy: 'vendor', lastReviewedAt: now })
      .where(eq(integrations.id, authority.integrationId)),
    audit: maintenanceAudit(c, authority, context, {
      beforeState: { maintained_by: authority.maintainedBy },
      afterState: { maintained_by: 'vendor', last_reviewed_at: now },
    }),
  };
}

/**
 * Hand the integration back to AECi once the last live vendor attestation is gone.
 *
 * `last_reviewed_at` is deliberately NOT cleared. The vendor's review genuinely
 * happened; retracting an assertion does not un-happen it, and blanking the date
 * would make a record that HAS been checked render as one that never has.
 *
 * Returns `null` when a live vendor attestation remains, so the batch carries no
 * no-op `UPDATE` and — more importantly — no audit row claiming a state change that
 * did not occur (§26.1).
 */
function aeciMaintainedFlip(
  c: VendorContext,
  db: Db,
  authority: AttestationAuthority,
  stillVendorMaintained: boolean,
  context: { vendorId: string; claimId: string },
): { stmt: BatchStmt; audit: AuditLogEntry } | null {
  if (stillVendorMaintained || authority.maintainedBy === 'aeci') return null;
  return {
    stmt: db
      .update(integrations)
      .set({ maintainedBy: 'aeci' })
      .where(eq(integrations.id, authority.integrationId)),
    audit: maintenanceAudit(c, authority, context, {
      beforeState: { maintained_by: authority.maintainedBy },
      afterState: { maintained_by: 'aeci' },
    }),
  };
}

function maintenanceAudit(
  c: VendorContext,
  authority: AttestationAuthority,
  context: { vendorId: string; claimId: string },
  state: { beforeState?: unknown; afterState?: unknown },
): AuditLogEntry {
  const session = c.get('auth');
  return {
    actorId: session.userId,
    actorType: auditActorType(session),
    action: 'integration.updated',
    entityType: 'integration',
    entityId: authority.integrationId,
    ...state,
    metadata: {
      source: AUDIT_SOURCE,
      vendorId: context.vendorId,
      claimId: context.claimId,
      integrationId: authority.integrationId,
      reason: 'maintenance-marker',
    },
  };
}

/** The audit `afterState` for a written attestation — the vendor's position, not
 *  the row's system columns. */
function attestationState(row: AttestationRow | RawAttestation): Record<string, unknown> {
  return {
    source: row.source,
    asserted: row.asserted,
    note: row.note ?? null,
    introduced_version_id: row.introducedVersionId ?? null,
    deprecated_version_id: row.deprecatedVersionId ?? null,
  };
}

// ─── GET /api/vendor/integrations ────────────────────────────────────────────

/** The vendors behind one endpoint product (AECI-1008). Two columns each: the
 *  owner picker needs an id and a name, nothing more. */
const endpointVendorsWith = {
  productVendors: {
    columns: { vendorId: true },
    with: { vendor: { columns: { id: true, companyName: true } } },
  },
} as const;

/** The list read's hydration. Column lists are deliberately narrow: this is
 *  roughly integrations × claims × attestations rows for one vendor. */
const vendorIntegrationConfig = {
  columns: {
    id: true,
    name: true,
    mechanismKind: true,
    mechanismName: true,
    poweredByProductId: true,
    // AECI-1008: every contestable column, so the portal can prefill a contest
    // with the current value, plus the owner for `is_owner` / `owner`.
    direction: true,
    description: true,
    listingUrl: true,
    docsUrl: true,
    website: true,
    mechanismUrl: true,
    pricingModel: true,
    maturity: true,
    builtByVendorId: true,
    // AECI-1010: the owner's claim and retire state. NOT a filter: a retired row is
    // listed for both endpoint vendors, which is what keeps this list and the
    // `integrations` freshness cursor on the same scope.
    claimedAt: true,
    retiredAt: true,
    // AECI-1046: who retired it, so the owner is offered Restore only on its own retire.
    retiredBy: true,
    // AECI-1150 / AECI-1154: the detail page's Ownership rows and the pricing link.
    origin: true,
    createdAt: true,
    maintainedBy: true,
    lastReviewedAt: true,
    pricingUrl: true,
  },
  with: {
    builtByVendor: { columns: { id: true, companyName: true } },
    // AECI-1008: each endpoint's vendors, for the `owner` contest picker.
    sourceProduct: { columns: productLinkColumns, with: endpointVendorsWith },
    targetProduct: { columns: productLinkColumns, with: endpointVendorsWith },
    claims: {
      // AECI-1153: `createdByVendorId` feeds `added_by` and never crosses the wire.
      columns: {
        id: true,
        direction: true,
        origin: true,
        createdByVendorId: true,
        createdAt: true,
      },
      with: {
        dataObject: { columns: { slug: true, name: true, displayOrder: true } },
        attestations: { columns: attestationColumns, where: liveAttestationsWhere },
        // AECI-2039: the owner's answer on a Sync Service pair.
        ownerAnswers: ownerAnswersRelationConfig,
        // AECI-2139: AECi's live correction. The flow reads as removed.
        aeciCorrections: aeciCorrectionsRelationConfig,
      },
    },
    // AECI-705: the connector delivering this edge, for the read-only
    // explanation. `poweredByProductId` rides in the column list too — the
    // predicate is the union, so the relation being null does NOT mean the edge
    // is attestable (53 of 132 powered edges in production have no promoted
    // connector product to link to). AECI-2039: its role and kind say whether the
    // row's owner maintains the flows.
    poweredByProduct: {
      columns: { ...productLinkColumns, productRole: true, connectorKind: true },
    },
    // AECI-1007: per-side links. The mapper keeps only the entry's own side.
    vendorLinks: { columns: { productId: true, kind: true, url: true } },
  },
} as const;

export function createListVendorIntegrationsHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const { db } = dbFor(c.env);

    // Ownership only — reading your own attestable surface is not the gated
    // capability, authoring is (§1). An unverified vendor sees an accurate
    // surface it cannot yet write to, rather than a 403 it cannot act on.
    const authorities = await resolveAttestationSlotsForVendor(db, vendorId);
    // A vendor whose products carry no integrations: a 200 with an empty attestable
    // list, not a 404 — the account is fine, it simply has nothing to attest on yet.
    // It may still OWN rows (AECI-1089): a third-party owner holds neither endpoint
    // of the rows it owns, so its owned list is all it has.
    if (authorities.size === 0) {
      return json(surfaceBody(c, [], await loadOwnedIntegrations(db, vendorId, new Set())));
    }

    // Query by the caller's OWNED PRODUCT ids, not by the integration ids the
    // authority map already holds. Both express the same set, but the product
    // list is bounded by the vendor's catalog (single digits, typically) while the
    // integration list is not — and every id becomes a bound parameter. Same
    // result, an order of magnitude fewer placeholders.
    const ownedProductIds = new Set<string>();
    for (const authority of authorities.values()) {
      for (const slot of authority.slots) {
        ownedProductIds.add(endpointProductFor(authority, slot));
      }
    }
    const owned = [...ownedProductIds];

    const rows = await db.query.integrations.findMany({
      ...vendorIntegrationConfig,
      where: or(
        inArray(integrations.sourceProductId, owned),
        inArray(integrations.targetProductId, owned),
      ),
    });

    // AECI-1153: which listed claims are in `conflict`, so their disagreement date
    // can be replayed in ONE extra read. Agreement is computed exactly as
    // `toVendorClaim` computes it, from the same live rows.
    const conflictIds = new Set<string>();
    for (const row of rows) {
      if (!authorities.has(row.id)) continue;
      for (const claim of row.claims) {
        if (computeAgreement(claim.attestations.map(toAgreementVote)) === 'conflict') {
          conflictIds.add(claim.id);
        }
      }
    }
    const raisedAt = await conflictStarts(db, [...conflictIds]);

    const surface: VendorIntegration[] = [];
    // AECI-2039: the rows this caller OWNS and maintains the flows of, though it also
    // makes an endpoint, so the row is here and not in `owned`. One flow read for all.
    const ownerFlowRows = new Map<
      string,
      { ctx: OwnerFlowContext; productA: ProductLink; productB: ProductLink; live: boolean }
    >();
    for (const row of rows) {
      // The authority map is the authority, not the `where` above — a row it does
      // not know about is not the caller's to see.
      const authority = authorities.get(row.id);
      if (!authority) continue;
      const attestable = !isConnectorPoweredEdge(row);
      // AECI-2039: on a claimed Sync Service row the owner maintains the flows.
      const ownerCtx = ownerFlowContextOf(row, attestable ? null : row.poweredByProduct);
      const callerKeepsFlows = row.builtByVendorId === vendorId && ownerMaintainsFlows(ownerCtx);
      if (callerKeepsFlows) {
        ownerFlowRows.set(row.id, {
          ctx: ownerCtx,
          productA: toOwnedProductLink(row.sourceProduct),
          productB: toOwnedProductLink(row.targetProduct),
          live: row.retiredAt === null,
        });
      }

      // ── ONE ENTRY PER OWNED ENDPOINT, NOT PER INTEGRATION (AECI-666) ───────
      // The portal files integrations under the product they touch, so an
      // integration whose endpoints the caller owns BOTH is listed twice — once
      // under each — with the directions mirrored between them. `slots` is
      // already exactly "the endpoints this caller owns", so it is the loop.
      //
      // The two entries share `id`: it is no longer unique across this list, and
      // `(id, context_product.id)` is the key. That is deliberate and is what the
      // client tracks by; see `VendorIntegrationSchema`.
      //
      // They also share ONE position — `slots`, `mine`, `counterparty` and
      // `agreement` are identical on both, because a write fills every slot the
      // caller owns (§2.1, and the retract argument on this module's header) and
      // §4 dedupes voters by vendor, so one company is one voter however many
      // endpoints it owns. Rendering it twice is a view of one fact, not two.
      for (const slot of authority.slots) {
        const contextIsSource = slot === 'vendor_a';
        surface.push({
          id: row.id,
          name: row.name,
          // Fails loud on an unknown value rather than shipping it — the same
          // data-integrity posture the public reads take (AECI-115).
          mechanism_kind: toMechanismKind(row.mechanismKind, row.id),
          mechanism_name: row.mechanismName,
          // AECI-705 — computed server-side and never re-derived in the browser:
          // the union predicate is non-obvious and a client copy would drift.
          attestable,
          powered_by: row.poweredByProduct ? toOwnedProductLink(row.poweredByProduct) : null,
          // AECI-1008. Computed per entry because `direction` is framed against
          // this entry's context product, like every other direction here.
          is_owner: row.builtByVendorId === vendorId,
          owner: row.builtByVendor
            ? { id: row.builtByVendor.id, name: row.builtByVendor.companyName }
            : null,
          claimed_at: row.claimedAt,
          retired_at: row.retiredAt,
          retired_by: effectiveRetiredBy({
            retired_at: row.retiredAt,
            retired_by: row.retiredBy,
          }),
          contestable_fields: contestableFieldsFor(row, contextIsSource),
          endpoint_vendors: endpointVendorsFor(row),
          // AECI-1007: the caller's own links, on this entry's context side only.
          own_links: toSideLinks(
            row.vendorLinks.filter(
              (link) =>
                link.productId === (contextIsSource ? row.sourceProduct.id : row.targetProduct.id),
            ),
          ),
          // AECI-1152: the OTHER side's stored links, read-only here. They are the
          // links the public pair page already shows for that product, so nothing
          // private crosses. Empty on a connector-powered row (decision 9), even
          // when a stranded link is stored, as the pair read does (§4.5.7).
          counterpart_links: attestable
            ? toSideLinks(
                row.vendorLinks.filter(
                  (link) =>
                    link.productId ===
                    (contextIsSource ? row.targetProduct.id : row.sourceProduct.id),
                ),
              )
            : { ...EMPTY_SIDE_LINKS },
          // AECI-1150 / AECI-1154: the integration row's own columns.
          origin: row.origin === 'vendor' ? 'vendor' : 'aeci',
          created_at: row.createdAt,
          maintained_by: row.maintainedBy === 'vendor' ? 'vendor' : 'aeci',
          last_reviewed_at: row.lastReviewedAt ?? null,
          pricing_url: row.pricingUrl ?? null,
          context_product: toOwnedProductLink(
            contextIsSource ? row.sourceProduct : row.targetProduct,
          ),
          other_product: toOwnedProductLink(
            contextIsSource ? row.targetProduct : row.sourceProduct,
          ),
          slots: [...authority.slots],
          claims: [...row.claims]
            // Vocabulary order, then slug — the same ordering the pair page's claim
            // lanes use, so a vendor sees its flows listed as readers do. Then
            // the direction as this frame shows it (outbound, both, inbound: the
            // order every direction picker lists), then the claim id, so two
            // flows of one data object never swap (AECI-1243). Slug and id are
            // tokens, so BINARY compares.
            .sort(
              (a, b) =>
                (a.dataObject.displayOrder ?? Number.MAX_SAFE_INTEGER) -
                  (b.dataObject.displayOrder ?? Number.MAX_SAFE_INTEGER) ||
                binaryCompare(a.dataObject.slug, b.dataObject.slug) ||
                DIRECTION_RANK[
                  claimDirectionForContext(a.direction as ClaimDirection, contextIsSource)
                ] -
                  DIRECTION_RANK[
                    claimDirectionForContext(b.direction as ClaimDirection, contextIsSource)
                  ] ||
                binaryCompare(a.id, b.id),
            )
            .map((claim) =>
              // The parent row's id, not `claim.integrationId`. AECI-721 made the
              // claim anchor polymorphic and therefore nullable, but this claim
              // arrived THROUGH `integrations.claims`, whose join is
              // `claims.integration_id = integrations.id` — so the parent id is
              // both non-null and provably the same value. Taking it from the row
              // states that instead of asserting past the type.
              toVendorClaim(
                claim,
                row.id,
                claim.attestations,
                vendorId,
                authority,
                contextIsSource,
                raisedAt.get(claim.id) ?? null,
                ownerVote(ownerCtx, claim.ownerAnswers),
                isAeciCorrected(claim),
              ),
            ),
          flows_maintained_by_owner: ownerMaintainsFlows(ownerCtx),
          // Filled below, after one flow read for every such row.
          owner_flows: null,
        });
      }
    }
    if (ownerFlowRows.size > 0) {
      const flows = await loadOwnedFlows(
        db,
        [...ownerFlowRows].map(([id, entry]) => ({ id, anchor: 'integration', ctx: entry.ctx })),
      );
      for (const entry of surface) {
        const held = ownerFlowRows.get(entry.id);
        if (!held) continue;
        entry.owner_flows = {
          product_a: held.productA,
          product_b: held.productB,
          editable: held.live,
          flows: flows.get(entry.id) ?? [],
        };
      }
    }
    // Context product first, so the per-product tab's slice is contiguous, then the
    // counterpart name — which is the order within a tab, and the order the flat
    // list used before it was filed by product.
    surface.sort(
      (a, b) =>
        compareText(a.context_product.name, b.context_product.name) ||
        compareText(a.other_product.name, b.other_product.name) ||
        // Two integrations between the same pair: the id settles it (AECI-1243).
        binaryCompare(a.id, b.id),
    );

    // AECI-1089: the rows the caller owns that the list above does not carry, from
    // both tables. Its own predicate (`lib/owned-integrations.ts`), which the
    // freshness cursor imports too (`STAGE_2_REALTIME_SPEC.md` §2.2).
    const ownedRows = await loadOwnedIntegrations(db, vendorId, new Set(authorities.keys()));

    // AECI-1237 (§11d.5): AECi's field locks on each row, so the owner's edit controls
    // render those fields read-only. Reads per anchor table on the partial unique
    // index, chunked under D1's bound-parameter cap, and only rows the caller sees.
    // AECI-1238 (§11d.7): AECi's value hides in the same wave, the same ids, so the
    // owner sees which values are off the public page and why. They stay editable.
    const integrationIds = [
      ...surface.map((entry) => entry.id),
      ...ownedRows.filter((row) => row.anchor === 'integration').map((row) => row.id),
    ];
    const pairIds = ownedRows.filter((row) => row.anchor === 'evidenced_pair').map((row) => row.id);
    const [integrationLocks, pairLocks, integrationHides, pairHides] = await Promise.all([
      // A lock's reason goes to the holder only (AECI-1668, §11d.5). Its source is
      // public, so every viewer gets it.
      lockedFieldsByEntity(db, 'integration', integrationIds, vendorId),
      lockedFieldsByEntity(db, 'connector_evidenced_pair', pairIds, vendorId),
      // The reason and source go to the holder only (§11d.7): the other endpoint's
      // vendor sees that a value is under review, not why.
      hiddenFieldsByEntity(db, 'integration', integrationIds, vendorId),
      hiddenFieldsByEntity(db, 'connector_evidenced_pair', pairIds, vendorId),
    ]);
    // AECI-2110 (§11e.6): an endpoint vendor's three rights on a Sync Service row, as
    // the Connectors section offers them on a delivered pair. One read set for all.
    const rights = await syncServiceRightsFor(
      db,
      vendorId,
      rows
        .filter(
          (row) => authorities.has(row.id) && row.poweredByProductId && row.retiredAt === null,
        )
        .map((row) => ({
          id: row.id,
          connectorProductId: row.poweredByProductId!,
          productAId: row.sourceProduct.id,
          productBId: row.targetProduct.id,
          builtByVendorId: row.builtByVendorId,
          claimedAt: row.claimedAt,
        })),
      'integration',
    );
    for (const entry of surface) {
      entry.locked_fields = integrationLocks.get(entry.id) ?? [];
      entry.hidden_fields = integrationHides.get(entry.id) ?? [];
      entry.sync_service_rights = rights.get(entry.id) ?? null;
    }
    for (const row of ownedRows) {
      const pair = row.anchor === 'evidenced_pair';
      row.locked_fields = (pair ? pairLocks : integrationLocks).get(row.id) ?? [];
      row.hidden_fields = (pair ? pairHides : integrationHides).get(row.id) ?? [];
    }

    return json(surfaceBody(c, surface, ownedRows, counterpartAddedUnanswered(surface)));
  };
}

/** The current value of every contestable field, in WIRE form for one frame
 *  (AECI-1008). One mapping, shared with the contest handlers through
 *  `lib/integration-contests.ts`, so the prefill and the stored snapshot agree. */
function contestableFieldsFor(
  row: Parameters<typeof storedFieldValue>[0],
  contextIsSource: boolean,
): ContestableFields {
  return Object.fromEntries(
    INTEGRATION_CONTEST_FIELDS.map((field) => [
      field,
      toWireValue(field, storedFieldValue(row, field), contextIsSource),
    ]),
  ) as ContestableFields;
}

/** Both endpoints' vendors, deduped by id and sorted by name (AECI-1008). A
 *  vendor owning both products appears once. */
function endpointVendorsFor(row: {
  sourceProduct: { productVendors: { vendor: { id: string; companyName: string } | null }[] };
  targetProduct: { productVendors: { vendor: { id: string; companyName: string } | null }[] };
}): VendorIntegration['endpoint_vendors'] {
  const byId = new Map<string, string>();
  for (const link of [...row.sourceProduct.productVendors, ...row.targetProduct.productVendors]) {
    if (link.vendor) byId.set(link.vendor.id, link.vendor.companyName);
  }
  return [...byId]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => compareText(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * AECI-1153 / `STAGE_2_ATTESTATIONS_SPEC.md` §7.6: distinct claim ids another
 * vendor added, still says Yes to, and the caller has not answered, on attestable,
 * live rows (`isAwaitingCounterpartAnswer`, narrowed by AECI-1315). Counted
 * from the very entries the response carries, so it can never disagree with them,
 * and by claim id, so an owns-both integration (listed twice) counts once.
 */
function counterpartAddedUnanswered(surface: readonly VendorIntegration[]): number {
  const ids = new Set<string>();
  for (const entry of surface) {
    if (!entry.attestable || entry.retired_at !== null) continue;
    for (const claim of entry.claims) {
      if (isAwaitingCounterpartAnswer(claim)) ids.add(claim.id);
    }
  }
  return ids.size;
}

function surfaceBody(
  c: VendorContext,
  integrations: VendorIntegration[],
  owned: OwnedIntegration[],
  counterpartAdded = 0,
): ListVendorIntegrationsResponse {
  const body: ListVendorIntegrationsResponse = {
    integrations,
    owned,
    counterpart_added_unanswered: counterpartAdded,
  };
  validateResponseInDev(c.env, () => ListVendorIntegrationsResponseSchema.parse(body));
  return body;
}

// ─── POST /api/vendor/claims ─────────────────────────────────────────────────

export function createVendorClaimHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const { db } = writeDb(c, dbFor);

    // Step 1 — shape only. The integration id is in the BODY here, so this must
    // precede the authority check; it touches no DB, so it leaks nothing.
    const payload = await parseJsonBody(c, CreateVendorClaimSchema);

    // Step 2 — authority (404) then the capability gate (403), in that order.
    const { resolved: authority, vendor } = await authorityAndVendor(db, vendorId, () =>
      resolveAttestationSlots(db, vendorId, payload.integration_id),
    );
    assertAttestableEdge(authority);
    assertIntegrationLive(authority);
    requireAttestationCapability(c, authority);

    // Step 3 — everything that can fail, resolved before the batch opens.
    // The frame is validated before it is used: a `context_product_id` naming an
    // endpoint the caller does not own would invert `direction` on the way in and
    // silently store the opposite flow (AECI-666).
    if (payload.context_product_id) assertContextProduct(authority, payload.context_product_id);
    const contextIsSource = contextIsSourceFor(authority, payload.context_product_id);
    const direction = claimDirectionFromContext(payload.direction, contextIsSource);

    const [resolveDataObject, stampsFor, endpoints, added] = await Promise.all([
      loadDataObjectResolver(db),
      resolveVersionStamps(db, authority, payload),
      endpointSlugs(db, authority),
      claimAddedTargets(db, authority, vendorId),
    ]);

    const dataObject: DataObjectTerm | undefined = resolveDataObject(payload.data_object);
    if (!dataObject) {
      // Find-only: the vocabulary is frozen and closed, and a vendor may no more
      // mint a term than promote can. Promote lands a miss in `skipped[]` because
      // it is a batch job; an interactive caller gets told (§5.2).
      throw new ApiError(400, 'VALIDATION_FAILED', `Unknown data object "${payload.data_object}"`, {
        field: 'data_object',
      });
    }

    // `claims_identity_key` is the guarantee; this read exists so a vendor gets a
    // 400 carrying the existing id — enough for the UI to pivot to `PUT` — rather
    // than a constraint violation surfacing as a 500. Same discipline as
    // `assertLabelFree` on the version CRUD.
    const clash = await db.query.claims.findFirst({
      columns: { id: true },
      // The identity key's own columns, so the read is one exact probe of
      // `claims_identity_key` (AECI-1484). The NOT NULL pins the anchor to the
      // integrations arm, keeping this exactly `integration_id = ?`.
      where: and(
        eq(claims.anchorId, authority.integrationId),
        isNotNull(claims.integrationId),
        eq(claims.dataObjectId, dataObject.id),
        eq(claims.direction, direction),
      ),
    });
    if (clash) {
      throw new ApiError(
        400,
        'VALIDATION_FAILED',
        `A "${dataObject.name}" claim already exists in that direction on this integration`,
        { field: 'data_object', details: { claim_id: clash.id } },
      );
    }

    const now = new Date().toISOString();
    const claimId = crypto.randomUUID();
    const provenance = claimProvenance(vendorId);
    const claimRow = {
      id: claimId,
      integrationId: authority.integrationId,
      dataObjectId: dataObject.id,
      direction,
      origin: provenance.origin,
      createdByVendorId: provenance.createdByVendorId,
      createdAt: now,
      updatedAt: now,
    };
    // Defence in depth for the §2.2 biconditional. `claimProvenance` already makes
    // the illegal pair unrepresentable; this catches a future edit that assembles
    // the two columns by hand.
    assertClaimProvenance(claimRow);

    const attestationRows = newAttestationRows(authority.slots, {
      claimId,
      vendorId,
      asserted: true,
      note: payload.note ?? null,
      now,
      stampsFor,
    });

    const claimAudit: AuditLogEntry = {
      actorId: session.userId,
      actorType: auditActorType(session),
      action: 'claim.created',
      entityType: 'claim',
      entityId: claimId,
      afterState: {
        integration_id: authority.integrationId,
        data_object_slug: dataObject.slug,
        direction,
        origin: provenance.origin,
      },
      metadata: {
        source: AUDIT_SOURCE,
        vendorId,
        claimId,
        integrationId: authority.integrationId,
        slots: [...authority.slots],
      },
    };
    // One audit row per attestation row, not one per request: the ledger tracks
    // rows, and §7.3's dedupe reads `audit_log` per slot.
    const attestationAudits = attestationRows.map((row) =>
      attestationAudit(
        c,
        'attestation.created',
        { id: row.id as string, source: row.source },
        { vendorId, claimId, integrationId: authority.integrationId },
        { afterState: attestationState(row) },
      ),
    );

    // A vendor-authored claim always makes the integration vendor-maintained
    // (AECI-616) — this is the strongest possible form of the signal: the vendor
    // did not merely confirm AECi's curation, they wrote the row.
    const maintenance = vendorMaintainedFlip(c, db, authority, now, { vendorId, claimId });

    // AECI-1153 / §7.6: one `claim_added` ledger row per vendor of the other
    // endpoint, in THIS batch, so a rolled-back add cannot leave a notification
    // about a row that never existed. No note: it is private (§5.2).
    const notificationAudits = added.recipients.map((recipient) =>
      claimAddedNotificationAudit(
        'portal-claim-added',
        { actorId: session.userId, actorType: auditActorType(session) },
        {
          vendorId: recipient,
          addedByVendorId: vendorId,
          addedByName: vendor.companyName ?? null,
          integrationId: authority.integrationId,
          integrationName: added.integrationName,
          claimId,
          dataObject: { slug: dataObject.slug, name: dataObject.name },
          direction: claimDirectionForContext(direction, added.recipientProductIsSource),
          counterpartProduct: added.adderProduct,
          pairSlugs: [endpoints.sourceSlug, endpoints.targetSlug],
        },
      ),
    );

    // AECI-1376: before the inserts below read it. The notification rows are skipped.
    stampCauseProductPlan(
      c,
      [claimAudit, ...attestationAudits, maintenance.audit],
      framedProductId(authority, contextIsSource),
    );
    const stmts: BatchStmt[] = [
      db.insert(claims).values(claimRow),
      db.insert(attestations).values(attestationRows),
      maintenance.stmt,
      auditInsert(db, vendorAuditEntry(c, claimAudit)),
      ...attestationAudits.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))),
      auditInsert(db, vendorAuditEntry(c, maintenance.audit)),
      ...notificationAudits.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))),
    ];
    await runBatch(db, stmts as BatchTuple);

    afterVendorWrite(
      c,
      attestationEditTags(endpoints.sourceSlug, endpoints.targetSlug),
      [claimAudit, ...attestationAudits, maintenance.audit, ...notificationAudits],
      recrawlFor(c, endpoints, authority, contextIsSource),
      db,
    );

    const live: RawAttestation[] = attestationRows.map((row) => ({
      id: row.id as string,
      source: row.source,
      asserted: row.asserted ?? true,
      note: row.note ?? null,
      attestedByVendorId: row.attestedByVendorId ?? null,
      retractedAt: null,
      introducedVersionId: row.introducedVersionId ?? null,
      deprecatedVersionId: row.deprecatedVersionId ?? null,
      updatedAt: now,
    }));
    const body: VendorClaimResponse = {
      claim: toVendorClaim(
        { ...claimRow, dataObject: { slug: dataObject.slug, name: dataObject.name } },
        // `AttestationAuthority` resolves only integration-anchored claims (its read
        // joins `integrations` and now says so explicitly), so this is the same id
        // the claim carries.
        authority.integrationId,
        live,
        vendorId,
        authority,
        // The SAME frame the write was interpreted under, so the echo the client
        // splices in reads the way the tab it was authored from does.
        contextIsSource,
      ),
    };
    validateResponseInDev(c.env, () => VendorClaimResponseSchema.parse(body));
    return json(body, { status: 201 });
  };
}

// ─── PUT /api/vendor/claims/:claimId/attestation ─────────────────────────────

export function createUpsertVendorAttestationHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const claimId = claimIdParam(c);
    const { db } = writeDb(c, dbFor);

    const { resolved } = await authorityAndVendor(db, vendorId, () =>
      resolveClaimAuthority(db, vendorId, claimId),
    );
    const { claim, authority } = resolved;
    assertAttestableEdge(authority);
    assertIntegrationLive(authority);
    requireAttestationCapability(c, authority);

    const payload = await parseJsonBody(c, UpsertVendorAttestationSchema);
    // Echo framing only — nothing stored by this write depends on it (AECI-666).
    // Still validated, so a bad id is a named 400 rather than a silently ignored
    // field that makes the echoed `direction` disagree with the tab that sent it.
    if (payload.context_product_id) assertContextProduct(authority, payload.context_product_id);
    const contextIsSource = contextIsSourceFor(authority, payload.context_product_id);

    // AECI-1151 / §5.2: a deny needs a reason. After the capability gate and the
    // body shape, so a caller who may not write never learns the rule, and before
    // anything is read or written. The rule is the shared `attestationNoteProblem`
    // the portal runs too. An existing deny with no note is untouched until its
    // author writes again, and this is that write.
    const noteProblem = attestationNoteProblem(payload.asserted, payload.note);
    if (noteProblem) {
      throw new ApiError(400, ApiErrorCode.ATTESTATION_NOTE_REQUIRED, noteProblem, {
        field: 'note',
      });
    }

    const [stampsFor, endpoints, dataObject, liveBefore, withdrawnThread] = await Promise.all([
      resolveVersionStamps(db, authority, payload),
      endpointSlugs(db, authority),
      loadClaimDataObject(db, claim.dataObjectId),
      liveAttestationsFor(db, claimId),
      // AECI-1536: the adder's No withdraws its added row (AECI-1315).
      !payload.asserted && isAdder(claim, vendorId)
        ? openThreadOnClaim(db, claimId)
        : Promise.resolve(null),
    ]);

    const now = new Date().toISOString();
    // Retracted by SLOT, not by vendor id — the partial unique index is per
    // `(claim, slot)`, so whatever holds a slot the caller owns has to go or the
    // insert below collides with it (header rule 4).
    const superseded = liveBefore.filter((row) =>
      authority.slots.includes(row.source as AttestationSlot),
    );
    const attestationRows = newAttestationRows(authority.slots, {
      claimId,
      vendorId,
      asserted: payload.asserted,
      note: payload.note ?? null,
      now,
      stampsFor,
    });

    const audits: AuditLogEntry[] = [
      ...superseded.map((row) =>
        attestationAudit(
          c,
          'attestation.retracted',
          row,
          { vendorId, claimId, integrationId: authority.integrationId },
          { beforeState: attestationState(row), afterState: { retracted_at: now } },
        ),
      ),
      ...attestationRows.map((row) =>
        attestationAudit(
          c,
          'attestation.created',
          { id: row.id as string, source: row.source },
          { vendorId, claimId, integrationId: authority.integrationId },
          { afterState: attestationState(row) },
        ),
      ),
    ];

    const stmts: BatchStmt[] = [];
    if (superseded.length > 0) {
      // FIRST. SQLite evaluates `attestations_slot_key` per statement, so the
      // insert below would collide with the very rows it supersedes.
      stmts.push(
        db
          .update(attestations)
          .set({ retractedAt: now, updatedAt: now })
          .where(
            and(
              eq(attestations.claimId, claimId),
              inArray(attestations.source, [...authority.slots]),
              liveAttestationsWhere,
            ),
          ),
      );
    }
    stmts.push(db.insert(attestations).values(attestationRows));
    // An upsert always leaves a live vendor attestation behind (`attestationRows` is
    // never empty — `authority.slots` cannot be), so this direction is unconditional
    // and the retract-side guard never applies here (AECI-616).
    const maintenance = vendorMaintainedFlip(c, db, authority, now, { vendorId, claimId });
    stmts.push(maintenance.stmt);
    audits.push(maintenance.audit);
    stampCauseProductPlan(c, audits, framedProductId(authority, contextIsSource));
    stmts.push(...audits.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))));
    const threadCloses = withdrawnThreadCloses(
      c,
      db,
      withdrawnThread,
      {
        vendorId,
        claimId,
        integrationId: authority.integrationId,
        causeProductId: framedProductId(authority, contextIsSource),
      },
      now,
    );
    stmts.push(...threadCloses.stmts);
    await runBatch(db, stmts as BatchTuple);

    afterVendorWrite(
      c,
      attestationEditTags(endpoints.sourceSlug, endpoints.targetSlug),
      // The close's row may not have landed: a thread closed by another write between
      // the read and the batch skips it (AECI-1544). Forward only the rows that exist.
      [...audits, ...(await landedAuditEntries(db, threadCloses.audits))],
      recrawlFor(c, endpoints, authority, contextIsSource),
      db,
    );

    // Composed in memory rather than re-read: the surviving rows are the live ones
    // in slots the caller does NOT own, plus what it just wrote. Re-reading would
    // cost a round-trip and could 404 a write that actually succeeded.
    const survivors = liveBefore.filter(
      (row) => !authority.slots.includes(row.source as AttestationSlot),
    );
    const live: RawAttestation[] = [
      ...survivors,
      ...attestationRows.map((row) => ({
        id: row.id as string,
        source: row.source,
        asserted: row.asserted ?? true,
        note: row.note ?? null,
        attestedByVendorId: row.attestedByVendorId ?? null,
        retractedAt: null,
        introducedVersionId: row.introducedVersionId ?? null,
        deprecatedVersionId: row.deprecatedVersionId ?? null,
        updatedAt: now,
      })),
    ];

    // AECI-1153: the echo carries `disagreement` like the list does. Replayed from
    // the committed history only when the write left the claim in `conflict`. The
    // write has already committed, so a failed read must not turn it into a 500:
    // the echo falls back to this write's instant, and the next list read corrects it.
    let raisedAt: string | null = null;
    if (computeAgreement(live.map(toAgreementVote)) === 'conflict') {
      try {
        raisedAt = (await conflictStarts(db, [claimId])).get(claimId) ?? now;
      } catch (err) {
        console.warn('conflictStarts read failed after a committed attestation write', {
          claimId,
          error: err instanceof Error ? err.message : String(err),
        });
        raisedAt = now;
      }
    }

    const body: VendorClaimResponse = {
      claim: toVendorClaim(
        { ...claim, dataObject },
        authority.integrationId,
        live,
        vendorId,
        authority,
        contextIsSource,
        raisedAt,
      ),
    };
    validateResponseInDev(c.env, () => VendorClaimResponseSchema.parse(body));
    return json(body);
  };
}

// ─── DELETE /api/vendor/claims/:claimId/attestation ──────────────────────────

export function createRetractVendorAttestationHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const claimId = claimIdParam(c);
    const { db } = writeDb(c, dbFor);

    const { resolved } = await authorityAndVendor(db, vendorId, () =>
      resolveClaimAuthority(db, vendorId, claimId),
    );
    const { claim, authority } = resolved;
    // NO `assertAttestableEdge` here, deliberately (AECI-705 / §14). An edge can
    // BECOME connector-powered after a vendor has attested — promote sets
    // `powered_by_product_id` late, and AECI-706's backfill writes it onto rows
    // that already exist. Gating retract would trap a vendor holding a position
    // it can no longer withdraw, which is a worse failure than the one the gate
    // prevents. Withdrawing is always allowed; only taking a new position is not.
    requireAttestationCapability(c, authority);

    const [endpoints, liveBefore, withdrawnThread] = await Promise.all([
      endpointSlugs(db, authority),
      liveAttestationsFor(db, claimId),
      // AECI-1536: the adder's cleared answer withdraws its added row (AECI-1315).
      isAdder(claim, vendorId) ? openThreadOnClaim(db, claimId) : Promise.resolve(null),
    ]);
    const superseded = liveBefore.filter(
      (row) =>
        authority.slots.includes(row.source as AttestationSlot) &&
        row.attestedByVendorId === vendorId,
    );
    // Nothing to retract. A 404 rather than an idempotent 204 because §26.1 wants
    // no audit row without a state change, and a 204 here would claim one happened.
    if (superseded.length === 0) {
      throw notFoundError('attestation', { id: claimId });
    }

    const now = new Date().toISOString();
    const audits = superseded.map((row) =>
      attestationAudit(
        c,
        'attestation.retracted',
        row,
        { vendorId, claimId, integrationId: authority.integrationId },
        { beforeState: attestationState(row), afterState: { retracted_at: now } },
      ),
    );

    // Does ANY live vendor attestation survive this retraction, anywhere on the
    // integration? Read pre-batch and subtract the rows about to be retracted — the
    // same read-then-decide shape `liveBefore` above uses. If none survives, the
    // record goes back to AECi's name; `last_reviewed_at` stays (AECI-616 / §13).
    const maintenance = aeciMaintainedFlip(
      c,
      db,
      authority,
      await hasLiveVendorAttestation(
        db,
        authority.integrationId,
        superseded.map((row) => row.id),
      ),
      { vendorId, claimId },
    );
    if (maintenance) audits.push(maintenance.audit);
    // AECI-1376: the same A-first fallback as the recrawl below.
    stampCauseProductPlan(c, audits, framedProductId(authority, contextIsSourceFor(authority)));

    // The row survives — `retracted_at` is set, never deleted — because §9's
    // version-diff timeline reads the append-only attestation history.
    const stmts: BatchStmt[] = [
      db
        .update(attestations)
        .set({ retractedAt: now, updatedAt: now })
        .where(
          and(
            eq(attestations.claimId, claimId),
            inArray(
              attestations.id,
              superseded.map((row) => row.id),
            ),
            liveAttestationsWhere,
          ),
        ),
      // After the retract, so a reader of the batch sees the two in causal order.
      ...(maintenance ? [maintenance.stmt] : []),
      ...audits.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))),
    ];
    const threadCloses = withdrawnThreadCloses(
      c,
      db,
      withdrawnThread,
      {
        vendorId,
        claimId,
        integrationId: authority.integrationId,
        causeProductId: framedProductId(authority, contextIsSourceFor(authority)),
      },
      now,
    );
    stmts.push(...threadCloses.stmts);
    await runBatch(db, stmts as BatchTuple);

    afterVendorWrite(
      c,
      attestationEditTags(endpoints.sourceSlug, endpoints.targetSlug),
      // The close's row may not have landed: a thread closed by another write between
      // the read and the batch skips it (AECI-1544). Forward only the rows that exist.
      [...audits, ...(await landedAuditEntries(db, threadCloses.audits))],
      // A retract carries no frame, so the A-first fallback names the product.
      recrawlFor(c, endpoints, authority, contextIsSourceFor(authority)),
      db,
    );
    return noContent();
  };
}

// ─── DELETE /api/vendor/claims/:claimId ──────────────────────────────────────

/**
 * A batch statement that ABORTS the batch unless the row is still deletable at commit
 * time: the `json()` abort, because D1 has no interactive transactions and a batch
 * cannot branch. Without it, an answer landing between the handler's read and the
 * batch would cascade away with the claim. It also covers two deletes racing, whose
 * loser would otherwise write a `claim.deleted` row for nothing.
 */
function claimDeleteSentinel(db: Db, claimId: string, vendorId: string) {
  return db
    .select({
      guard: sql`CASE WHEN NOT EXISTS (SELECT 1 FROM "claims" c WHERE c."id" = ${claimId})
        OR EXISTS (SELECT 1 FROM "attestations" a WHERE a."claim_id" = ${claimId}
          AND a."retracted_at" IS NULL
          AND (a."source" = 'aeci' OR a."attested_by_vendor_id" IS NULL
            OR a."attested_by_vendor_id" <> ${vendorId}))
        THEN json('claim-not-deletable') END`,
    })
    .from(ONE_ROW);
}

/**
 * True for a batch aborted by {@link claimDeleteSentinel} or by the thread guard in
 * `planClaimRemovedThreadCloses`. D1 reports both as `malformed JSON`, and both mean
 * the row changed under the delete, so they share one answer.
 */
function isClaimDeleteRaceError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const text = String((current as { message?: unknown }).message ?? current);
    if (/malformed JSON/i.test(text)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function claimNotDeletableError(): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.CLAIM_NOT_DELETABLE,
    'Another company or AEC Integrations has answered this row, so it cannot be deleted. You can still withdraw your own answer.',
  );
}

export function createDeleteVendorClaimHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const claimId = claimIdParam(c);
    const { db } = writeDb(c, dbFor);

    const { resolved } = await authorityAndVendor(db, vendorId, () =>
      resolveClaimAuthority(db, vendorId, claimId),
    );
    const { claim, authority } = resolved;
    // The retract's gates, and no edge or retired gate, for the retract's reason: the
    // row can become connector-powered or retired after the vendor added it, and taking
    // back what it added is a withdrawal, not a new position (ruled 2026-11-02).
    requireAttestationCapability(c, authority);
    if (!isAdder(claim, vendorId)) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the company that added this row can delete it.');
    }

    const [endpoints, rows, threads] = await Promise.all([
      endpointSlugs(db, authority),
      db
        .select({
          id: attestations.id,
          source: attestations.source,
          asserted: attestations.asserted,
          note: attestations.note,
          attestedByVendorId: attestations.attestedByVendorId,
          retractedAt: attestations.retractedAt,
          introducedVersionId: attestations.introducedVersionId,
          deprecatedVersionId: attestations.deprecatedVersionId,
          updatedAt: attestations.updatedAt,
        })
        .from(attestations)
        .where(eq(attestations.claimId, claimId)),
      loadThreadsOnClaims(db, [claimId]),
    ]);
    const live = rows.filter((row) => row.retractedAt === null);
    if (!canDeleteClaim(claim, live, vendorId)) throw claimNotDeletableError();

    const now = new Date().toISOString();
    const context = { vendorId, claimId, integrationId: authority.integrationId };
    const causeProductId = framedProductId(authority, contextIsSourceFor(authority));

    const audits: AuditLogEntry[] = [
      {
        actorId: session.userId,
        actorType: auditActorType(session),
        action: 'claim.deleted',
        entityType: 'claim',
        entityId: claimId,
        beforeState: {
          anchorId: authority.integrationId,
          dataObjectId: claim.dataObjectId,
          direction: claim.direction,
          origin: claim.origin,
        },
        // Retracted rows go with the claim too, the other company's included. The
        // count is the record of how many the cascade took (ruled 2026-11-02).
        metadata: { source: AUDIT_SOURCE, ...context, removedAttestations: rows.length },
      },
      ...live.map((row) =>
        attestationAudit(c, 'attestation.retracted', row, context, {
          beforeState: attestationState(row),
          afterState: { retracted_at: now },
        }),
      ),
    ];

    const maintenance = aeciMaintainedFlip(
      c,
      db,
      authority,
      await hasLiveVendorAttestation(
        db,
        authority.integrationId,
        live.map((row) => row.id),
      ),
      { vendorId, claimId },
    );
    if (maintenance) audits.push(maintenance.audit);

    // AECI-1536 (§15.5): a thread on the row is detached and closed `claim_removed`,
    // and both companies hear of it, before the DELETE that would SET NULL its claim.
    const detach = planClaimRemovedThreadCloses(db, {
      claim: { id: claimId, anchorId: authority.integrationId, dataObjectId: claim.dataObjectId },
      threads,
      now,
      actor: { actorId: session.userId, actorType: auditActorType(session) },
      metadata: { source: AUDIT_SOURCE, vendorId, integrationId: authority.integrationId },
    });
    audits.push(...detach.audits);

    stampCauseProductPlan(c, audits, causeProductId);

    const stmts: BatchStmt[] = [
      claimDeleteSentinel(db, claimId, vendorId),
      ...detach.stmts,
      db.delete(claims).where(eq(claims.id, claimId)),
      // A delete moves no MAX(updated_at), so `/api/vendor/updates` would not tell the
      // other company's open portal that the row is gone. This does.
      db
        .update(integrations)
        .set({ updatedAt: now })
        .where(eq(integrations.id, authority.integrationId)),
      ...(maintenance ? [maintenance.stmt] : []),
      ...audits.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))),
    ];
    try {
      await runBatch(db, stmts as BatchTuple);
    } catch (err) {
      if (isClaimDeleteRaceError(err)) throw claimNotDeletableError();
      throw err;
    }

    afterVendorWrite(
      c,
      attestationEditTags(endpoints.sourceSlug, endpoints.targetSlug),
      audits,
      // A delete carries no frame, so the A-first fallback names the product.
      recrawlFor(c, endpoints, authority, contextIsSourceFor(authority)),
      db,
    );
    return noContent();
  };
}

/**
 * Is the caller the company that ADDED this row (`STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §6.17.4)? Only its answer can withdraw the row (AECI-1315).
 */
function isAdder(claim: { origin: string; createdByVendorId: string | null }, vendorId: string) {
  return claim.origin === 'vendor' && claim.createdByVendorId === vendorId;
}

/**
 * The adder of a vendor-added row stopped saying Yes, so the row is withdrawn
 * (AECI-1315) and its open private thread closes `withdrawn`
 * (`STAGE_2_ATTESTATIONS_SPEC.md` §15.10), in the batch that writes the answer. A later
 * Yes does not reopen it. `onRace: 'skip'`: the audit row lands only while the thread
 * is still open, so a thread that closed in between costs nothing and never fails the
 * vendor's answer. A thread opened between the read and the batch stays open. The
 * entries are stamped like `vendorAuditEntry` stamps every vendor-surface row, and
 * the caller forwards them post-commit.
 */
function withdrawnThreadCloses(
  c: VendorContext,
  db: Db,
  thread: OpenThread | null,
  context: { vendorId: string; claimId: string; integrationId: string; causeProductId: string },
  now: string,
): { stmts: BatchStmt[]; audits: AuditLogEntry[] } {
  if (!thread) return { stmts: [], audits: [] };
  const session = c.get('auth');
  return threadCloseStatements(db, {
    threads: [thread],
    reason: 'withdrawn',
    now,
    actor: { actorId: session.userId, actorType: auditActorType(session) },
    metadata: {
      source: AUDIT_SOURCE,
      vendorId: context.vendorId,
      integrationId: context.integrationId,
    },
    stamp: {
      vendorId: sessionVendorId(c),
      vendorPlan: sessionVendorPlan(c),
      productPlan: sessionProductPlan(c, context.causeProductId),
    },
    onRace: 'skip',
  });
}

/** The claim's vocabulary term, for the response echo. */
async function loadClaimDataObject(
  db: Db,
  dataObjectId: string,
): Promise<{ slug: string; name: string }> {
  const row = await db.query.taxonomyDataObjects.findFirst({
    columns: { slug: true, name: true },
    where: eq(taxonomyDataObjects.id, dataObjectId),
  });
  // `claims.data_object_id` is a NOT NULL FK with ON DELETE RESTRICT, so a miss
  // is a corrupt row, not a caller error.
  if (!row) {
    throw new ApiError(500, 'INTERNAL_ERROR', 'Claim references a missing data object');
  }
  return row;
}

/** BINARY order for ids, slugs and enum tokens (AECI-1243). */
function binaryCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Outbound, both, inbound: the one order every direction list uses (AECI-1243). */
const DIRECTION_RANK: Record<ContextDirection, number> = { outbound: 0, both: 1, inbound: 2 };
