/**
 * Integration field contests, vendor side (`/api/vendor/*`, AECI-1008 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b) — Drizzle/D1.
 *
 *   POST /api/vendor/integrations/:id/contests   — submit a contest (201).
 *                                                  The id may name a connector-evidenced
 *                                                  pair (AECI-1092, §11b.13).
 *   GET  /api/vendor/contests                    — `{ submitted, received }`.
 *   POST /api/vendor/contests/:id/withdraw       — the submitter withdraws.
 *   POST /api/vendor/contests/:id/decision       — the owner accepts or declines.
 *
 * `routes/vendor.ts` holds the narrative of this surface's invariants. Five rules
 * of this module's own:
 *
 * ── 1. A SEAT IS THE WHOLE GATE ─────────────────────────────────────────────
 * `requireVendor()` only. No `requireCapability`, no Verified check, and no
 * entitlement step, on a connector-powered row too: AECI-1663 (ruling 14) retired
 * the AECI-1092 entitlement test on the owner's decision there. This is a
 * named exception to §6.14's "writes are entitlement-gated": a contest asks AECi
 * or the owner to fix a fact on a public page, and gating that behind a paid tier
 * would make accuracy something a vendor buys. It writes nothing public itself.
 *
 * ── 2. AUTHORITY IS DERIVED, AND A MISS IS A 404 ────────────────────────────
 * Who may contest is "owns an endpoint in `product_vendors`", resolved through
 * `resolveAttestationSlots` (the one implementation of that rule). A contest the
 * caller neither filed nor decides is a 404 indistinguishable from one that does
 * not exist. The owner of an integration gets a 403 instead, because by then it
 * has proven it owns the row and the integration's existence is disclosed.
 *
 * One exception (AECI-1225, §11b.2): the vendor named in `built_by_vendor_id` on a
 * seeded (`origin = 'aeci'`), unclaimed row may file an `owner` contest, a
 * "self-disclaim" saying the row is not its own. It needs no endpoint: a connector
 * vendor named as owner holds neither, and it is the one being asked. It routes to
 * AECi like every `owner` contest, and an in-batch guard refuses it if the row was
 * claimed or re-pointed meanwhile.
 *
 * ── 3. ORDER: AUTHORITY → OWNER → SHAPE → VALUE → DUPLICATE ─────────────────
 * The integration id is a path param, so ownership is proven before the body is
 * read (`vendor-product-versions.ts`'s order, not `vendor-attestations.ts`'s). A
 * `400` from the body therefore never answers a request that should have been a
 * flat `404`.
 *
 * ── 4. EVERY TRANSITION IS ONE BATCH ────────────────────────────────────────
 * The contest write, its `workflow_transitions` row (on a `correction_request`
 * instance), its `audit_log` row, and the `notification.sent` row for the other
 * side all commit together (§26.1). The decision handlers guard their UPDATE on
 * `status = 'open'` and follow it IMMEDIATELY with `contestStillOpenSentinel`,
 * which aborts the batch when that UPDATE matched nothing. So the loser of a race
 * writes nothing at all — no audit row, no transition, no catalog change, and
 * above all no notification telling the other side the wrong outcome — and
 * answers `409 CONTEST_NOT_OPEN`. Every other statement goes after the sentinel.
 *
 * ── 5. ONLY AN OWNER ACCEPT WRITES THE CATALOG ──────────────────────────────
 * It applies the value, transfers maintenance to the vendor (§13.9, the sixth
 * vendor-authorized catalog write site), and purges the pair page plus both
 * product pages. Nothing else here purges: a contest row is on no public page.
 */

import {
  addContestDays,
  ApiErrorCode,
  CONTEST_PROTEST_FILING_DAYS,
  contestFieldsFor,
  PORTAL_WITHDRAWN_FIELDS,
  ListVendorContestsQuerySchema,
  contestValueProblem,
  isSyncService,
  DecideContestSchema,
  ListVendorContestsResponseSchema,
  SubmitIntegrationContestSchema,
  VENDOR_CONTEST_LIST_CAP,
  VendorContestResponseSchema,
  type ContestAnchorKind,
  type ContestNotificationEvent,
  type IntegrationContestField,
  type ListVendorContestsResponse,
  type VendorContest,
  type VendorContestResponse,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import type { FieldHideEntityType, FieldOverrideEntityType as LockEntity } from '@aeci/shared';
import type { WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';

import { getDb, type Db } from '../db/client';
import {
  integrationFieldChallenges,
  productVendors,
  products,
  vendors,
  workflowInstances,
} from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { logToPosthog } from '../posthog';
import {
  resolveAttestationSlots,
  resolveEvidencedPairSlots,
  vendorsForEvidencedPairSlots,
  vendorsForIntegrationSlots,
  type AttestationAuthority,
} from '../lib/attestation-authority';
import {
  auditInsert,
  workflowTransitionInsert,
  type BatchStmt,
  type BatchTuple,
  landedAuditEntries,
} from '../lib/audit';
import { auditActorType } from '../lib/authz';
import { vendorEditHideClears } from '../lib/field-hides';
import {
  assertFieldsUnlocked,
  fieldsUnlockedSentinel,
  lockRaceRefusal,
} from '../lib/field-overrides';
import {
  emailContestSubmittedToOwner,
  emailOwnerDecline,
  type ProtestEmailDeps,
} from '../lib/contest-protest-emails';
import { sendContestSubmittedNotification, type ContestAlertRouteReason } from '../lib/email';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import {
  anchorColumns,
  anchorEntityType,
  anchorMetadata,
  anchorPurgeTags,
  anchorUpdate,
  anchorUpdatedAction,
  anchorWriteMarkers,
  CONTEST_ENTITY_TYPE,
  CONTEST_FIELD_COLUMNS,
  contestAnchorLiveSentinel,
  contestAnchorOf,
  contestAnchorWhere,
  contestNotificationAudit,
  contestValueLabel,
  hydratedTarget,
  hydrateContests,
  isIntegrationClaimed,
  loadContestTarget,
  locateContestAnchor,
  receivedContestsWhere,
  routeContest,
  routesAsConnectorPowered,
  storedFieldValue,
  submittedContestsWhere,
  toStorageValue,
  toWireValue,
  type ContestAnchor,
  type ContestHydration,
  type ContestRow,
  type ContestTarget,
  type IntegrationClaimedPredicate,
  contestConnectorHolderSentinel,
  contestIntegrationStateSentinel,
  contestStillOpenSentinel,
  isContestRaceError,
} from '../lib/integration-contests';
import type { ContestPortalNotificationId } from '../lib/notifications/registry';
import { isConnectorPoweredEdge } from '../lib/connector-powered';
import { isClaimed } from '../lib/integration-claims';
import { ownedEndpointIds } from '../lib/integration-owner-writes';
import { ownerSeatLapsed } from '../lib/vendor-handback';
import {
  protestSubmitRefusal,
  submitterProtestFields,
  toContestProtest,
} from '../lib/contest-protests';
import { assertIntegrationLive, integrationRetiredError } from '../lib/live-integration';
import { publicSiteBase } from '../lib/public-urls';
import { dispatchOwnerWriteSearch, syncOwnerWriteSearch } from './integration-retire-write';
import { pairCacheTag } from './promote-pair';
import { attestationEditRecrawl } from './vendor-recrawl';
import {
  afterVendorWrite,
  AUDIT_SOURCE,
  isMaintenanceTransfer,
  maintenanceTransferColumns,
  parseJsonBody,
  vendorRecrawlEnabled,
  sessionVendorId,
  ownedSideProductId,
  withRecrawlProduct,
  type VendorContext,
  vendorAuditEntry,
  stampCauseProductPlan,
} from './vendor-shared';
import { contestWorkflowStmts } from '../lib/workflow-restore';
import { runBatch } from '../db/batch';

/** `workflow_instances.workflow_type` for a contest. Reused, not added: the CHECK
 *  is closed and opening it is a table recreate (§11b). `entity_id` is the
 *  contest id, which can never collide with a `vendor_requests` id. */
export const CONTEST_WORKFLOW_TYPE = 'correction_request';

/** `workflow_instances.final_outcome` per terminal contest status. */
const FINAL_OUTCOME = {
  accepted: 'approved',
  declined: 'rejected',
  withdrawn: 'cancelled',
} as const;

type TerminalStatus = keyof typeof FINAL_OUTCOME;

// ─── Small helpers ───────────────────────────────────────────────────────────

function idParam(c: VendorContext, name: 'id'): string {
  const value = c.req.param(name);
  if (!value) {
    throw new ApiError(400, 'VALIDATION_FAILED', `Missing ${name}`, { field: name });
  }
  return value;
}

/** The caller's owned product ids — the frame for every direction it reads. */
async function ownedProductSet(db: Db, vendorId: string): Promise<Set<string>> {
  const rows = await db
    .select({ productId: productVendors.productId })
    .from(productVendors)
    .where(eq(productVendors.vendorId, vendorId));
  return new Set(rows.map((r) => r.productId));
}

/** Endpoint A unless the caller owns only endpoint B. Same fallback
 *  `POST /api/vendor/claims` uses when no `context_product_id` is sent. */
function frameIsSource(owned: ReadonlySet<string>, sourceId: string, targetId: string): boolean {
  if (owned.has(sourceId)) return true;
  return !owned.has(targetId);
}

const WITHDRAWN_FIELDS: ReadonlySet<string> = new Set<string>(PORTAL_WITHDRAWN_FIELDS);

/** A stored field the portal no longer offers (AECI-1155). */
function isPortalWithdrawnField(field: string): boolean {
  return WITHDRAWN_FIELDS.has(field);
}

/** Row → wire, for either side. Returns `null` for a row whose integration is gone
 *  (the FK cascades, so only a concurrent delete can produce one).
 *
 *  `viewerVendorId` and `now` drive the AECI-1009 submitter-side fields (the
 *  protest window and the cooldown). They are sent only to the vendor that filed
 *  the contest; the owner's copy of the same row carries `null` in each. */
export function toVendorContest(
  row: ContestRow,
  hydration: ContestHydration,
  owned: ReadonlySet<string>,
  viewerVendorId: string | null = null,
  now: string = new Date().toISOString(),
): VendorContest | null {
  const integration = hydratedTarget(hydration, row);
  if (!integration) return null;
  const contextIsSource = frameIsSource(
    owned,
    integration.sourceProduct.id,
    integration.targetProduct.id,
  );
  const context = contextIsSource ? integration.sourceProduct : integration.targetProduct;
  const other = contextIsSource ? integration.targetProduct : integration.sourceProduct;
  const field = row.field as IntegrationContestField;
  const vendorRef = (id: string) => ({ id, name: hydration.vendorNames.get(id) ?? '' });
  return {
    id: row.id,
    integration_id: integration.id,
    anchor: integration.anchor,
    integration_name: integration.name,
    context_product: {
      id: context.id,
      name: context.name,
      slug: context.slug,
      logo_url: context.logoUrl,
    },
    other_product: { id: other.id, name: other.name, slug: other.slug, logo_url: other.logoUrl },
    field,
    current_value: toWireValue(field, row.currentValue, contextIsSource),
    proposed_value: toWireValue(field, row.proposedValue, contextIsSource),
    current_label: contestValueLabel(field, row.currentValue, hydration.vendorNames),
    proposed_label: contestValueLabel(field, row.proposedValue, hydration.vendorNames),
    reason: row.reason,
    routed_to: row.routedTo as VendorContest['routed_to'],
    status: row.status as VendorContest['status'],
    submitter_vendor: vendorRef(row.submitterVendorId),
    owner_vendor: row.ownerVendorId ? vendorRef(row.ownerVendorId) : null,
    decision_note: row.decisionNote,
    decided_at: row.decidedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    protest: toContestProtest(row),
    ...(viewerVendorId !== null && row.submitterVendorId === viewerVendorId
      ? submitterProtestFields(row, integration, now)
      : {
          protest_opens_at: null,
          protest_closes_at: null,
          protest_basis: null,
          cooldown_until: null,
        }),
  };
}

export async function echo(
  c: VendorContext,
  db: Db,
  vendorId: string,
  row: ContestRow,
  status = 200,
): Promise<Response> {
  const [hydration, owned] = await Promise.all([
    hydrateContests(db, [row]),
    ownedProductSet(db, vendorId),
  ]);
  const contest = toVendorContest(row, hydration, owned, vendorId);
  if (!contest) throw notFoundError('contest', { id: row.id });
  const body: VendorContestResponse = { contest };
  validateResponseInDev(c.env, () => VendorContestResponseSchema.parse(body));
  return json(body, { status });
}

/** Both endpoint slugs, for the pair-page purge, the notification snapshot and
 *  the recrawl. */
export async function endpointSlugs(
  db: Db,
  sourceId: string,
  targetId: string,
): Promise<readonly [string, string] | null> {
  const rows = await db
    .select({ id: products.id, slug: products.slug })
    .from(products)
    .where(inArray(products.id, [sourceId, targetId]));
  const slug = new Map(rows.map((r) => [r.id, r.slug]));
  const a = slug.get(sourceId);
  const b = slug.get(targetId);
  return a && b ? [a, b] : null;
}

/**
 * The shared tail of a decision: the transition row plus the workflow instance
 * moving to its terminal state. Submit creates the instance, but the legal retention
 * prune deletes it four years after its last action and the FK sets `workflow_id` to
 * NULL (AECI-1913). Then the instance is re-created under its deterministic id and
 * relinked to the contest (`lib/workflow-restore.ts`), so the transition is never lost
 * and never detached.
 */
export function closeWorkflow(
  db: Db,
  row: ContestRow,
  toState: TerminalStatus,
  entry: Omit<WorkflowTransitionEntry, 'workflowId' | 'fromState' | 'toState'>,
  now: string,
): { stmts: BatchStmt[]; transition: WorkflowTransitionEntry } {
  const instance = contestWorkflowStmts(db, row, 'contest', now, {
    currentState: toState,
    completedAt: now,
    finalOutcome: FINAL_OUTCOME[toState],
  });
  const transition: WorkflowTransitionEntry = {
    ...entry,
    workflowId: instance.workflowId,
    fromState: 'open',
    toState,
  };
  return { stmts: [...instance.stmts, workflowTransitionInsert(db, transition)], transition };
}

/**
 * Run a decision batch whose first two statements are the guarded
 * `UPDATE … WHERE status = 'open'` and {@link contestStillOpenSentinel}. A lost
 * race aborts the WHOLE batch — no audit row, no transition, no notification, no
 * catalog write — and answers `409 CONTEST_NOT_OPEN`. Any other error rethrows.
 * Returns the committed row for the echo.
 */
export async function runGuardedContestBatch(
  db: Db,
  id: string,
  stmts: BatchStmt[],
  // AECI-1237: an accept also carries `fieldsUnlockedSentinel`. Its abort looks like
  // every other sentinel's, so the caller passes the re-read that names it.
  lockRace?: () => Promise<ApiError | null>,
): Promise<ContestRow> {
  try {
    await runBatch(db, stmts as BatchTuple);
  } catch (error) {
    if (!isContestRaceError(error)) throw error;
    const locked = lockRace ? await lockRace() : null;
    if (locked) throw locked;
    const current = await db.query.integrationFieldChallenges.findFirst({
      columns: { status: true },
      where: eq(integrationFieldChallenges.id, id),
    });
    // Still open means the contest sentinel passed and the integration-state one
    // tripped (`contestIntegrationStateSentinel`, AECI-1005).
    if (current?.status === 'open') {
      throw new ApiError(
        409,
        ApiErrorCode.CONTEST_INTEGRATION_CHANGED,
        'The integration was claimed or its owner changed while you were deciding. Reload and decide again.',
      );
    }
    throw contestNotOpen(current?.status ?? 'closed');
  }
  const row = await db.query.integrationFieldChallenges.findFirst({
    where: eq(integrationFieldChallenges.id, id),
  });
  if (!row) throw notFoundError('contest', { id });
  return row;
}

function contestNotOpen(status: string): ApiError {
  return new ApiError(409, ApiErrorCode.CONTEST_NOT_OPEN, `This contest is already ${status}.`);
}

function isOpenContestConflict(error: unknown): boolean {
  const text = String((error as { cause?: unknown })?.cause ?? '') + String(error);
  return /integration_field_challenges_open_key|UNIQUE constraint failed: integration_field_challenges/.test(
    text,
  );
}

// ─── POST /api/vendor/integrations/:id/contests ──────────────────────────────

/**
 * The submit route, for either anchor.
 *
 * `claimed` is the routing predicate. It defaults to {@link isIntegrationClaimed},
 * the real `claimed_at` test since AECI-1005 replaced the stub, and stays a
 * parameter so a spec can pin either route without seeding a claim.
 *
 * The path id may name a `connector_evidenced_pairs` row (AECI-1092), found the way
 * the AECI-1089 claim and the AECI-1090 edit find it on the same `/integrations/:id`
 * path: `integrations` first, then the pairs (`locateContestAnchor`). An evidenced
 * pair is contested exactly as an `integrations` row is: the same endpoint-vendor
 * check (its evidenced arm, `resolveEvidencedPairSlots`), the same owner refusal,
 * the same checks and the same routing, over the eleven fields that table has. An
 * id in neither table falls through to the integrations check and its flat 404, so
 * the lookup discloses nothing. `anchorKind` pins the table in a spec.
 */
export function createSubmitContestHandler(
  dbFor: DbFactory = getDb,
  claimed: IntegrationClaimedPredicate = isIntegrationClaimed,
  anchorKind?: ContestAnchorKind,
  sendAlert: SendContestAlert = sendContestSubmittedNotification,
  notifyOwner: NotifyContestOwner = emailContestSubmittedToOwner,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const id = idParam(c, 'id');
    const { db } = writeDb(c, dbFor);
    const anchor: ContestAnchor = anchorKind
      ? { kind: anchorKind, id }
      : await locateContestAnchor(db, id);

    // 1. Authority, alone in its wave: an endpoint vendor, the row's named owner
    //    (AECI-1225, `null` slots), or a flat 404.
    const authority = await resolveContestAuthority(db, vendorId, anchor);

    const [target, vendor] = await Promise.all([
      loadContestTarget(db, anchor),
      db.query.vendors.findFirst({ columns: { id: true }, where: eq(vendors.id, vendorId) }),
    ]);
    if (!vendor) throw notFoundError('vendor', { id: vendorId });
    if (!target) throw notFoundError('integration', { id: anchor.id });

    // 2. The owner cannot contest its own integration, with one exception (AECI-1225):
    //    the vendor named on a seeded, unclaimed row may say it is not its own. That is
    //    an `owner` contest, checked once the body names the field (step 3b).
    const selfDisclaim = target.builtByVendorId === vendorId;
    if (selfDisclaim && !selfDisclaimable(target)) throw ownIntegration();
    // AECI-2045 (§11b.2): no slots and not the named owner means the caller passed as
    // the vendor of the row's Sync Service connector product. It may ask only to be
    // recorded as the owner itself (checked once the body is parsed, step 3b).
    const connectorHolder = authority === null && !selfDisclaim;
    // 2b. A retired row takes no new contest (AECI-1010). Its owner withdrew it, and
    //     the retire closed every open contest on it as withdrawn.
    assertIntegrationLive(target);

    // 3. Shape. A field the portal does not offer is a shape error. Two cases:
    //    `website` and `mechanism_url` are stored but no longer offered anywhere
    //    (AECI-1155 / §6.17.11), and an evidenced pair has no `mechanism_kind`
    //    (§11b.13). The schema still parses both, because it is the STORED enum an
    //    existing contest reads through.
    const payload = await parseJsonBody(c, SubmitIntegrationContestSchema);
    const field = payload.field;
    // 3b. The owner may contest only `owner`, and only to name someone else.
    if (selfDisclaim && field !== 'owner') throw ownIntegration();
    // AECI-2045: the connector holder's one request: "record us as the owner".
    if (connectorHolder && (field !== 'owner' || payload.proposed_value !== vendorId)) {
      throw connectorOwnerOnly(field !== 'owner');
    }
    if (!(contestFieldsFor(anchor.kind) as readonly string[]).includes(field)) {
      throw new ApiError(
        400,
        'VALIDATION_FAILED',
        isPortalWithdrawnField(field)
          ? // AECI-2039: no longer says AEC Integrations keeps it up to date. Promote
            // writes nothing to a claimed row, so that was false there.
            `${field} can no longer be contested.`
          : `${field} cannot be contested on an integration delivered through a connector product`,
        { field: 'field' },
      );
    }
    // 3c. AECI-1237 (§11d.5): a field AECi corrected and locked takes no contest. No
    //     owner could accept it, and the value is AECi's, which the vendor disputes
    //     with AECi directly (§11d.4).
    await assertFieldsUnlocked(db, anchorEntityType(anchor.kind) as LockEntity, anchor.id, [field]);
    // A named owner holding neither endpoint has no slots, so no context product.
    const owned = authority
      ? authority.slots.map((slot) =>
          slot === 'vendor_a' ? authority.sourceProductId : authority.targetProductId,
        )
      : [];
    if (payload.context_product_id && !owned.includes(payload.context_product_id)) {
      throw new ApiError(
        400,
        'VALIDATION_FAILED',
        'context_product_id must be one of your own products on this integration',
        { field: 'context_product_id' },
      );
    }
    const contextIsSource = payload.context_product_id
      ? payload.context_product_id === authority?.sourceProductId
      : (authority?.slots.includes('vendor_a') ?? true);

    // 4. Value — a business rule per field, so 422 rather than 400.
    const wire = payload.proposed_value;
    const problem = contestValueProblem(field, wire);
    if (problem) {
      throw new ApiError(422, ApiErrorCode.CONTEST_INVALID_VALUE, problem, {
        field: 'proposed_value',
      });
    }
    // AECI-2045: the connector holder names itself, which is not an endpoint vendor.
    if (field === 'owner' && wire !== null && !connectorHolder) {
      const slotVendors =
        anchor.kind === 'evidenced_pair'
          ? await vendorsForEvidencedPairSlots(db, [anchor.id])
          : await vendorsForIntegrationSlots(db, [anchor.id]);
      const slots = slotVendors.get(anchor.id);
      const endpointVendors = new Set([
        ...(slots?.slots.vendor_a ?? []),
        ...(slots?.slots.vendor_b ?? []),
      ]);
      if (!endpointVendors.has(wire)) {
        throw new ApiError(
          422,
          ApiErrorCode.CONTEST_INVALID_VALUE,
          'The proposed owner must be one of the vendors of this integration’s two products',
          { field: 'proposed_value' },
        );
      }
    }
    const proposedValue = toStorageValue(field, wire, contextIsSource);
    const currentValue = storedFieldValue(target, field);
    if (proposedValue === currentValue) {
      throw new ApiError(
        422,
        ApiErrorCode.CONTEST_NO_CHANGE,
        'The proposed value is the same as the current value.',
        { field: 'proposed_value' },
      );
    }

    // 5. One open contest per (anchor, field, vendor). The partial unique index is
    //    the guarantee; this read turns the common case into a clean 409.
    const duplicate = await db.query.integrationFieldChallenges.findFirst({
      columns: { id: true },
      where: and(
        contestAnchorWhere(anchor),
        eq(integrationFieldChallenges.field, field),
        eq(integrationFieldChallenges.submitterVendorId, vendorId),
        eq(integrationFieldChallenges.status, 'open'),
      ),
    });
    if (duplicate) throw duplicateContest(duplicate.id);

    // 6. AECI-1009 (§11b.12.8): an open protest on this field, then a lost
    //    protest's 90-day cooldown, which any change to the value lifts.
    const refusal = await protestSubmitRefusal(db, {
      anchor,
      field,
      vendorId,
      liveValue: currentValue,
      now: new Date().toISOString(),
    });
    if (refusal) throw refusal;

    const pairSlugs = await endpointSlugs(db, target.sourceProductId, target.targetProductId);
    const draft = {
      anchor,
      target,
      field,
      currentValue,
      proposedValue,
      reason: payload.reason,
      pairSlugs,
      selfDisclaim,
      connectorHolder,
    };

    // 7. Route and write, in one batch.
    const plan = await planSubmit(db, c, vendorId, draft, claimed);
    try {
      await runBatch(db, plan.stmts as BatchTuple);
    } catch (error) {
      // Two submits raced past the read above; the index caught the second.
      if (isOpenContestConflict(error)) throw duplicateContest(null);
      if (!isContestRaceError(error)) throw error;
      // A `json()` abort: the live sentinel, or the self-disclaim one. Re-read to tell
      // them apart, because the D1 error does not carry the token.
      const now = await loadContestTarget(db, anchor);
      if (!now || now.retiredAt) throw integrationRetiredError();
      // An abort the re-read cannot explain as a retire: nothing was written, so
      // answer 409 rather than a raw D1 error.
      throw new ApiError(
        409,
        ApiErrorCode.CONTEST_INTEGRATION_CHANGED,
        'The integration’s owner changed while you were filing. Nothing was sent. Try again.',
      );
    }
    // No purge: nothing public changed. The forward still runs.
    afterVendorWrite(c, [], plan.audits);
    // AECI-1132: an AECi-routed contest has no vendor to notify, so email AECi.
    if (plan.row.routedTo === 'aeci') {
      c.executionCtx.waitUntil(alertAeciOfContest(c, db, plan.row, draft, claimed, sendAlert));
    }
    // AECI-1942 (§11b.8): an owner-routed contest starts the owner's 30-day answer
    // window, so its seats get an email beside the portal row. After the commit, so a
    // lost race sends nothing.
    if (plan.row.routedTo === 'owner' && plan.row.ownerVendorId) {
      c.executionCtx.waitUntil(notifyOwner(c, db, plan.row));
    }
    return echo(c, db, vendorId, plan.row, 201);
  };
}

/** The operator alert seam, injectable so a spec can capture what was sent. */
export type SendContestAlert = typeof sendContestSubmittedNotification;

/** The owner email seam (AECI-1942), injectable so a spec can capture the call. */
export type NotifyContestOwner = (c: VendorContext, db: Db, row: ContestRow) => Promise<void>;

/** Why the contest reached AECi (§11b.4), in the order `planSubmit` decides it. */
function contestRouteReason(
  row: ContestRow,
  target: ContestTarget,
  claimed: IntegrationClaimedPredicate,
): ContestAlertRouteReason {
  if (row.field === 'owner' && row.submitterVendorId === row.ownerVendorId) {
    return 'owner-self-disclaim';
  }
  if (row.field === 'owner') return 'owner-field';
  if (row.ownerSeatLapsedAt) return 'owner-seat-lapsed';
  if (target.builtByVendorId === null || !claimed(target)) return 'unclaimed';
  return 'owner-cannot-decide';
}

/**
 * Email AECi about a contest it now has to decide (AECI-1132, §11b.8). Runs after
 * commit inside `waitUntil`. It never rejects: the vendor-name read is best effort,
 * and `sendContestSubmittedNotification` resolves every failure to an outcome.
 */
async function alertAeciOfContest(
  c: VendorContext,
  db: Db,
  row: ContestRow,
  draft: SubmitDraft,
  claimed: IntegrationClaimedPredicate,
  sendAlert: SendContestAlert,
): Promise<void> {
  try {
    const ids = [row.submitterVendorId];
    if (row.field === 'owner') {
      for (const value of [row.currentValue, row.proposedValue]) if (value) ids.push(value);
    }
    const named = await db
      .select({ id: vendors.id, name: vendors.companyName })
      .from(vendors)
      .where(inArray(vendors.id, ids));
    const names = new Map(named.map((v) => [v.id, v.name]));
    const label = (value: string | null): string | null =>
      row.field === 'owner' ? (contestValueLabel('owner', value, names) ?? value) : value;
    await sendAlert(c, {
      contestId: row.id,
      integrationName: draft.target.name ?? draft.pairSlugs?.join(' and ') ?? draft.anchor.id,
      field: row.field,
      currentValue: label(row.currentValue),
      proposedValue: label(row.proposedValue),
      reason: row.reason,
      submitterVendorName: names.get(row.submitterVendorId) ?? row.submitterVendorId,
      routeReason: contestRouteReason(row, draft.target, claimed),
      pairSlugs: draft.pairSlugs,
    });
  } catch (error) {
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level: 'warn',
      message: `Contest alert failed for ${row.id}`,
      outcome: error instanceof Error ? error.message : String(error),
    });
  }
}

interface SubmitDraft {
  anchor: ContestAnchor;
  target: ContestTarget;
  field: IntegrationContestField;
  currentValue: string | null;
  proposedValue: string | null;
  reason: string;
  pairSlugs: readonly [string, string] | null;
  /** The row's named owner says the row is not its own (AECI-1225). */
  selfDisclaim: boolean;
  /** AECI-2045: the caller passed only as the vendor of the row's Sync Service
   *  connector product, asking to be recorded as the owner. Re-asserted at commit. */
  connectorHolder?: boolean;
}

/**
 * Route one contest and build its submit batch (§11b.4, with ruling A on a
 * connector-powered row). The owner's plan never routes (AECI-1663 retired ruling E).
 */
async function planSubmit(
  db: Db,
  c: VendorContext,
  vendorId: string,
  draft: SubmitDraft,
  claimed: IntegrationClaimedPredicate,
): Promise<{
  stmts: BatchStmt[];
  audits: AuditLogEntry[];
  row: ContestRow;
}> {
  const session = c.get('auth');
  const { anchor, target, field } = draft;
  // Ruling A, forward-looking: a `mechanism_kind` contest whose proposal would make the
  // row connector-powered goes to AECi too (`routesAsConnectorPowered`, shared with
  // the seat return).
  const connectorPowered = routesAsConnectorPowered(target, field, draft.proposedValue);
  const route = routeContest(target, field, claimed, { connectorPowered });
  // AECI-989: an owner with no unbanned seat cannot answer. The contest goes to
  // AECi, stamped so an unban routes it back (`lib/vendor-handback.ts`).
  const seatLapsed =
    route.routedTo === 'owner' &&
    route.ownerVendorId !== null &&
    (await ownerSeatLapsed(db, route.ownerVendorId));
  const routedTo: typeof route.routedTo = seatLapsed ? 'aeci' : route.routedTo;
  const { ownerVendorId } = route;

  const now = new Date().toISOString();
  const contestId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const row: ContestRow = {
    id: contestId,
    ...anchorColumns(anchor),
    field,
    currentValue: draft.currentValue,
    proposedValue: draft.proposedValue,
    reason: draft.reason,
    submitterVendorId: vendorId,
    submittedBy: session.userId,
    routedTo,
    ownerVendorId,
    status: 'open',
    decisionNote: null,
    decidedBy: null,
    decidedAt: null,
    upstreamLinearIssueId: null,
    upstreamLinearIssueUrl: null,
    workflowId,
    ownerSeatLapsedAt: seatLapsed ? now : null,
    ...EMPTY_PROTEST_COLUMNS,
    createdAt: now,
    updatedAt: now,
  };
  const metadata = {
    source: AUDIT_SOURCE,
    vendorId,
    contestId,
    ...anchorMetadata(anchor),
    field,
    routedTo,
    ...(draft.selfDisclaim ? { selfDisclaim: true } : {}),
  };
  const audit: AuditLogEntry = {
    actorId: session.userId,
    actorType: auditActorType(session),
    action: 'integration.contest.submitted',
    entityType: CONTEST_ENTITY_TYPE,
    entityId: contestId,
    afterState: {
      field,
      current_value: draft.currentValue,
      proposed_value: draft.proposedValue,
      routed_to: routedTo,
      owner_vendor_id: ownerVendorId,
    },
    metadata,
  };
  const transition: WorkflowTransitionEntry = {
    workflowId,
    fromState: null,
    toState: 'open',
    actorId: session.userId,
    reason: 'contest submitted',
    metadata,
  };
  const audits: AuditLogEntry[] = [audit];
  if (routedTo === 'owner' && ownerVendorId) {
    audits.push(
      contestNotificationAudit(
        'portal-contest-submitted',
        { actorId: session.userId, actorType: auditActorType(session) },
        {
          vendorId: ownerVendorId,
          contestId,
          integrationId: anchor.id,
          ...(anchor.kind === 'evidenced_pair' ? { anchor: 'evidenced_pair' as const } : {}),
          integrationName: target.name,
          field,
          event: 'submitted',
          pairSlugs: draft.pairSlugs,
        },
      ),
    );
  }

  const stmts: BatchStmt[] = [
    // The instance first: the contest's `workflow_id` FK points at it.
    db.insert(workflowInstances).values({
      id: workflowId,
      workflowType: CONTEST_WORKFLOW_TYPE,
      entityId: contestId,
      currentState: 'open',
      initiatedBy: session.userId,
      initiatedAt: now,
    }),
    db.insert(integrationFieldChallenges).values(row),
    // AECI-1010: a retire that committed after the read above would otherwise leave
    // an open contest on a retired row, which the retire's own close missed.
    contestAnchorLiveSentinel(db, anchor),
    // AECI-1225: a self-disclaim stands only while the row is unclaimed and still names
    // the caller. A claim or a promote re-point landing first aborts the batch.
    ...(draft.selfDisclaim
      ? [contestIntegrationStateSentinel(db, anchor, { claimed: false, ownerVendorId: vendorId })]
      : []),
    // AECI-2042 review: the connector holder's authority is read before the batch, so
    // it is asserted again here. A connector change, a kind change or a lost seat on the
    // connector product landing first aborts the batch.
    ...(draft.connectorHolder && draft.target.poweredByProductId
      ? [contestConnectorHolderSentinel(db, anchor, vendorId, draft.target.poweredByProductId)]
      : []),
    workflowTransitionInsert(db, transition),
    ...audits.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))),
  ];
  return { stmts, audits, row };
}

/**
 * Who may contest this row (rule 2). An endpoint vendor gets its slots. The vendor
 * named in `built_by_vendor_id` but holding neither endpoint, such as a connector
 * vendor, gets `null`: it may file only a self-disclaim (AECI-1225). Everyone else
 * gets the endpoint resolver's flat 404, so the row's existence is not disclosed.
 */
async function resolveContestAuthority(
  db: Db,
  vendorId: string,
  anchor: ContestAnchor,
): Promise<AttestationAuthority | null> {
  try {
    return anchor.kind === 'evidenced_pair'
      ? await resolveEvidencedPairSlots(db, vendorId, anchor.id)
      : await resolveAttestationSlots(db, vendorId, anchor.id);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    const target = await loadContestTarget(db, anchor);
    if (target?.builtByVendorId === vendorId) return null;
    // AECI-2045 (§11b.2): the vendor of the row's Sync Service connector product may
    // ask to be recorded as its owner. `null` slots, like the named owner above.
    if (target && (await holdsSyncServiceConnector(db, vendorId, target))) return null;
    throw error;
  }
}

/**
 * AECI-2045: does the caller's vendor hold the row's connector product, and is that
 * product a Sync Service? An Integration platform's or a blank-kind connector's
 * vendor stays outside (the flat 404).
 */
async function holdsSyncServiceConnector(
  db: Db,
  vendorId: string,
  target: Pick<ContestTarget, 'poweredByProductId'>,
): Promise<boolean> {
  const connectorId = target.poweredByProductId;
  if (!connectorId) return false;
  const [held, product] = await Promise.all([
    db.query.productVendors.findFirst({
      columns: { productId: true },
      where: and(eq(productVendors.productId, connectorId), eq(productVendors.vendorId, vendorId)),
    }),
    db.query.products.findFirst({
      columns: { productRole: true, connectorKind: true },
      where: eq(products.id, connectorId),
    }),
  ]);
  return Boolean(held && product && isSyncService(product.productRole, product.connectorKind));
}

/** AECI-2045: what the connector holder may not file. */
function connectorOwnerOnly(wrongField: boolean): ApiError {
  return wrongField
    ? new ApiError(
        403,
        ApiErrorCode.CONTEST_CONNECTOR_OWNER_ONLY,
        'Your company delivers this integration but is not its owner, so you can only ask to be recorded as the owner.',
      )
    : new ApiError(422, ApiErrorCode.CONTEST_INVALID_VALUE, 'Name your own company as the owner.', {
        field: 'proposed_value',
      });
}

/**
 * May the row's named owner say it is not its own (AECI-1225)? Only on a seeded row
 * nobody has claimed. A claimed row is the owner's to edit, retire or hand back, and
 * a vendor-created row is the vendor's own by construction.
 */
function selfDisclaimable(target: Pick<ContestTarget, 'origin' | 'claimedAt'>): boolean {
  return target.origin === 'aeci' && target.claimedAt === null;
}

function ownIntegration(): ApiError {
  return new ApiError(
    403,
    ApiErrorCode.CONTEST_OWN_INTEGRATION,
    'Your company owns this integration, so you can edit it rather than contest it. ' +
      'On a row AEC Integrations added that you have not claimed, you can only say it is not yours.',
  );
}

/** Every AECI-1009 protest column, empty. A new contest carries no protest. */
const EMPTY_PROTEST_COLUMNS = {
  protestStatus: null,
  protestBasis: null,
  protestReason: null,
  protestEvidence: null,
  protestedBy: null,
  protestedAt: null,
  protestReplyDueAt: null,
  protestReply: null,
  protestReplyEvidence: null,
  protestRepliedBy: null,
  protestRepliedAt: null,
  protestDecisionNote: null,
  protestDecidedBy: null,
  protestDecidedAt: null,
  protestWorkflowId: null,
} satisfies Partial<ContestRow>;

function duplicateContest(existingId: string | null): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.CONTEST_DUPLICATE,
    'You already have an open contest on this field of this integration.',
    existingId ? { details: { contest_id: existingId } } : {},
  );
}

// ─── GET /api/vendor/contests ────────────────────────────────────────────────

/**
 * The caller's contests, both sides. Scoped by `submittedContestsWhere` ∪
 * `receivedContestsWhere`, whose union is `vendorContestsWhere` — the predicate
 * the `contests` cursor on `GET /api/vendor/updates` imports. Not rate-limited
 * and not audited: it is a read.
 *
 * `?integration_id=` (AECI-1153 / `API_CONTRACTS.md` §6.14) narrows both lists to
 * one anchor row, in either table. It is ANDed onto each side's own vendor
 * predicate, so it can only NARROW the caller's rows: an unknown or foreign id is
 * `200 { submitted: [], received: [] }`, never a `404`, and probes nothing. The
 * cap and the order apply after the filter, so the integration page sees that
 * integration's whole history. Bounded, not indexed: the vendor predicate runs on
 * the submitter and owner indexes, and the anchor test is a residual predicate
 * over that one vendor's contests.
 *
 * Each list is most recently updated first (AECI-1009), `id` as the tiebreaker, and capped at
 * `VENDOR_CONTEST_LIST_CAP`. The cursor reports on the whole scope, so an edit to
 * a row past the cap moves it without changing what the list shows. That costs
 * one wasted refetch and nothing else, and a vendor with more than 100 contests on
 * one side is not a case launch has to serve.
 */
export function createListVendorContestsHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const { db } = dbFor(c.env);
    // Parsed before any read: a bad id is a 400 naming `integration_id`.
    const query = ListVendorContestsQuerySchema.parse(
      Object.fromEntries(new URL(c.req.url).searchParams),
    );
    const anchorFilter = query.integration_id
      ? or(
          eq(integrationFieldChallenges.integrationId, query.integration_id),
          eq(integrationFieldChallenges.evidencedPairId, query.integration_id),
        )
      : undefined;

    // AECI-1009: newest ACTIVITY first. A protest can land on a contest filed months
    // ago, and under `created_at` that row could sit past the cap and never show
    // while the cursor still moved for it.
    const order = [desc(integrationFieldChallenges.updatedAt), asc(integrationFieldChallenges.id)];
    const [submitted, received, owned] = await Promise.all([
      db
        .select()
        .from(integrationFieldChallenges)
        .where(and(submittedContestsWhere(vendorId), anchorFilter))
        .orderBy(...order)
        .limit(VENDOR_CONTEST_LIST_CAP),
      db
        .select()
        .from(integrationFieldChallenges)
        .where(and(receivedContestsWhere(vendorId), anchorFilter))
        .orderBy(...order)
        .limit(VENDOR_CONTEST_LIST_CAP),
      ownedProductSet(db, vendorId),
    ]);
    const hydration = await hydrateContests(db, [...submitted, ...received]);
    const now = new Date().toISOString();
    const map = (rows: ContestRow[]) =>
      rows
        .map((row) => toVendorContest(row, hydration, owned, vendorId, now))
        .filter((row): row is VendorContest => row !== null);

    const body: ListVendorContestsResponse = {
      submitted: map(submitted),
      received: map(received),
    };
    validateResponseInDev(c.env, () => ListVendorContestsResponseSchema.parse(body));
    return json(body);
  };
}

// ─── POST /api/vendor/contests/:id/withdraw ──────────────────────────────────

export function createWithdrawContestHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const id = idParam(c, 'id');
    const { db } = writeDb(c, dbFor);

    // Submitter only. Anyone else — including the owner — gets the same 404 an
    // unknown id gets.
    const row = await db.query.integrationFieldChallenges.findFirst({
      where: and(
        eq(integrationFieldChallenges.id, id),
        eq(integrationFieldChallenges.submitterVendorId, vendorId),
      ),
    });
    if (!row) throw notFoundError('contest', { id });
    if (row.status !== 'open') throw contestNotOpen(row.status);

    const now = new Date().toISOString();
    const metadata = {
      source: AUDIT_SOURCE,
      vendorId,
      contestId: id,
      ...anchorMetadata(contestAnchorOf(row)),
      field: row.field,
    };
    const audits: AuditLogEntry[] = [
      {
        actorId: session.userId,
        actorType: auditActorType(session),
        action: 'integration.contest.withdrawn',
        entityType: CONTEST_ENTITY_TYPE,
        entityId: id,
        beforeState: { status: 'open' },
        afterState: { status: 'withdrawn' },
        metadata,
      },
    ];
    const notify = await notificationFor('portal-contest-withdrawn', db, row, session, 'withdrawn');
    if (notify) audits.push(notify);
    const workflow = closeWorkflow(
      db,
      row,
      'withdrawn',
      { actorId: session.userId, reason: 'contest withdrawn', metadata },
      now,
    );

    const after = await runGuardedContestBatch(db, id, [
      db
        .update(integrationFieldChallenges)
        .set({ status: 'withdrawn', updatedAt: now })
        .where(
          and(eq(integrationFieldChallenges.id, id), eq(integrationFieldChallenges.status, 'open')),
        ),
      // Immediately after the guarded UPDATE, before everything else.
      contestStillOpenSentinel(db, id),
      ...workflow.stmts,
      ...audits.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))),
    ]);
    afterVendorWrite(c, [], audits);
    return echo(c, db, vendorId, after);
  };
}

/**
 * The `notification.sent` row for the other side of a contest event, or `null`
 * when there is no vendor on the other side. `submitted` / `withdrawn` go to the
 * owner, and only when the contest is owner-routed (an AECi-routed contest has no
 * vendor decider to tell). `accepted` / `declined` always go to the submitter.
 */
export async function notificationFor(
  notification: ContestPortalNotificationId,
  db: Db,
  row: ContestRow,
  actor: { userId: string; role: string },
  event: ContestNotificationEvent,
  extra: { protestClosesAt?: string } = {},
): Promise<AuditLogEntry | null> {
  const toOwner = event === 'submitted' || event === 'withdrawn';
  const recipient = toOwner
    ? row.routedTo === 'owner'
      ? row.ownerVendorId
      : null
    : row.submitterVendorId;
  if (!recipient) return null;
  const anchor = contestAnchorOf(row);
  const integration = await loadContestTarget(db, anchor);
  const pairSlugs = integration
    ? await endpointSlugs(db, integration.sourceProductId, integration.targetProductId)
    : null;
  return contestNotificationAudit(
    notification,
    { actorId: actor.userId, actorType: auditActorType(actor) },
    {
      vendorId: recipient,
      contestId: row.id,
      integrationId: anchor.id,
      ...(anchor.kind === 'evidenced_pair' ? { anchor: 'evidenced_pair' as const } : {}),
      integrationName: integration?.name ?? null,
      field: row.field as IntegrationContestField,
      event,
      pairSlugs,
      ...extra,
    },
  );
}

// ─── POST /api/vendor/contests/:id/decision ──────────────────────────────────

export function createDecideContestHandler(
  dbFor: DbFactory = getDb,
  emailDeps: ProtestEmailDeps = {},
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const id = idParam(c, 'id');
    const { db } = writeDb(c, dbFor);

    // Only the decider: owner-routed, with the caller as the snapshot owner.
    // Everyone else, the submitter included, gets the unknown-id 404.
    const row = await db.query.integrationFieldChallenges.findFirst({
      where: and(eq(integrationFieldChallenges.id, id), receivedContestsWhere(vendorId)),
    });
    if (!row) throw notFoundError('contest', { id });
    if (row.status !== 'open') throw contestNotOpen(row.status);

    // AECI-1005 review: the decider was frozen at SUBMIT, so re-check that the caller
    // still owns the row now. An AECi owner accept can reassign a claimed row (and
    // re-routes its open contests to AECi in the same batch); a caller that lost the
    // row, or a row that is no longer claimed, must not decide. The same condition
    // is re-asserted inside the batch by `contestIntegrationStateSentinel` below.
    // AECI-1092: the row may be an evidenced pair; both tables carry the same columns.
    const anchor = contestAnchorOf(row);
    const target = await loadContestTarget(db, anchor);
    if (!target || !isClaimed(target) || target.builtByVendorId !== vendorId) {
      throw new ApiError(
        409,
        ApiErrorCode.CONTEST_INTEGRATION_CHANGED,
        'Your company is no longer the owner of this integration, so AEC Integrations decides this contest.',
      );
    }
    // No entitlement step on a connector-powered row (AECI-1663, ruling 14): the seat
    // is the whole gate, as on any row.

    const payload = await parseJsonBody(c, DecideContestSchema);
    const status = payload.decision === 'accept' ? 'accepted' : 'declined';
    const note = payload.note ?? null;
    const now = new Date().toISOString();
    const field = row.field as IntegrationContestField;
    const metadata = {
      source: AUDIT_SOURCE,
      vendorId,
      contestId: id,
      ...anchorMetadata(anchor),
      field,
    };

    const audits: AuditLogEntry[] = [
      {
        actorId: session.userId,
        actorType: auditActorType(session),
        action: `integration.contest.${status}`,
        entityType: CONTEST_ENTITY_TYPE,
        entityId: id,
        beforeState: { status: 'open' },
        afterState: { status, decision_note: note },
        metadata,
      },
    ];
    const stmts: BatchStmt[] = [
      db
        .update(integrationFieldChallenges)
        .set({
          status,
          decisionNote: note,
          decidedBy: session.userId,
          decidedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(integrationFieldChallenges.id, id),
            eq(integrationFieldChallenges.status, 'open'),
            // AECI-1092: still this caller's to decide. A re-route to AECi (an owner
            // reassignment, or a seat lapse) that commits between the
            // read above and this batch leaves the row open but no longer owner-routed,
            // and the old owner must not decide it.
            receivedContestsWhere(vendorId),
          ),
        ),
      // Immediately after the guarded UPDATE: a lost race aborts the batch here,
      // before the catalog write, the audit rows and the notification.
      contestStillOpenSentinel(db, id),
      // AECI-1005 review: and the caller must still hold the claimed row when the
      // batch runs, or a reassignment landing mid-decision is decided by the old owner.
      contestIntegrationStateSentinel(db, anchor, {
        claimed: true,
        ownerVendorId: vendorId,
      }),
    ];

    let tags: string[] = [];
    let pairSlugs: readonly [string, string] | null = null;
    let lockRace: (() => Promise<ApiError | null>) | undefined;
    // AECI-1238 (§11d.7): the field the accept CHANGES, so a hide on it ends below.
    let hideChanged: string[] = [];
    if (status === 'accepted') {
      // `owner` never routes to a vendor (§11b), so this is unreachable short of a
      // corrupt row. Refuse rather than write a column no accept may touch. The same
      // holds for `mechanism_kind` on a connector-powered row (ruling A), and that
      // column does not exist on an evidenced pair at all.
      if (field === 'owner' || (field === 'mechanism_kind' && target.connectorPowered)) {
        throw new ApiError(500, 'INTERNAL_ERROR', `A ${field} contest cannot be owner-decided`);
      }
      // AECI-1092 review: the owner may not make its own row connector-powered through
      // a contest, exactly as its edit may not (`vendor-integration-edits.ts`). A
      // contest routed before AECI-1092 can still propose `iPaaS` or `integrator` to
      // the owner, so the accept is refused on the row as it would be. Declining stays
      // open, and AECi can still decide it through the admin queue.
      if (
        field === 'mechanism_kind' &&
        isConnectorPoweredEdge({
          poweredByProductId: target.poweredByProductId,
          mechanismKind: row.proposedValue,
        })
      ) {
        throw new ApiError(
          422,
          ApiErrorCode.INTEGRATION_INVALID_VALUE,
          'A connector-delivered integration type cannot be set here',
          { field: 'mechanism_kind' },
        );
      }
      // AECI-1237 (§11d.5): an owner accept writes the column, so a field AECi
      // corrected and locked refuses it as the owner's edit would. Declining stays open.
      await assertFieldsUnlocked(db, anchorEntityType(anchor.kind) as LockEntity, anchor.id, [
        field,
      ]);
      const lockSentinel = fieldsUnlockedSentinel(
        db,
        anchorEntityType(anchor.kind) as LockEntity,
        anchor.id,
        [field],
      );
      if (lockSentinel) stmts.push(lockSentinel);
      lockRace = () =>
        lockRaceRefusal(db, anchorEntityType(anchor.kind) as LockEntity, anchor.id, [field]);
      const column = CONTEST_FIELD_COLUMNS[field];
      const before = storedFieldValue(target, field);
      if (before !== row.proposedValue) hideChanged = [field];
      const purge = await anchorPurgeTags(db, target, pairCacheTag);
      pairSlugs = purge.pairSlugs;
      tags = purge.tags;
      stmts.push(
        // Runs only if the sentinels above passed, i.e. this request won.
        anchorUpdate(db, anchor, {
          [column]: row.proposedValue,
          ...maintenanceTransferColumns(now),
          // Explicit, as the AECI-1090 owner edit does: it moves the owned-rows cursor.
          updatedAt: now,
          // AECI-1614: the owner chose this value, so it is the owner's write. Only when
          // the value moves.
          ...(before !== row.proposedValue ? { vendorEditedAt: now } : {}),
        }),
      );
      audits.push({
        actorId: session.userId,
        actorType: auditActorType(session),
        action: anchorUpdatedAction(anchor.kind),
        entityType: anchorEntityType(anchor.kind),
        entityId: anchor.id,
        beforeState: {
          [field]: before,
          maintained_by: target.maintainedBy,
          last_reviewed_at: target.lastReviewedAt,
        },
        afterState: {
          [field]: row.proposedValue,
          maintained_by: 'vendor',
          last_reviewed_at: now,
        },
        metadata: {
          ...metadata,
          reason: 'contest-accepted',
          // Present only on the hand-changing save, never as `false` (§13.9).
          ...(isMaintenanceTransfer(target) ? { maintenanceTransfer: true } : {}),
          // The AECI-1089/1090 carve-out markers, so an owner accept and an owner
          // edit on the same row audit identically.
          ...anchorWriteMarkers(target),
        },
      });
    }
    // AECI-1009: an OWNER decline can be protested to AECi for 30 days, and the
    // notification says until when. This is the owner's decision route, so it is
    // always an owner decision; an AECi decline never carries the date.
    const protestClosesAt =
      status === 'declined' ? addContestDays(now, CONTEST_PROTEST_FILING_DAYS) : null;
    const notify = await notificationFor(
      'portal-contest-decided-by-owner',
      db,
      row,
      session,
      status,
      protestClosesAt ? { protestClosesAt } : {},
    );
    if (notify) audits.push(notify);
    const workflow = closeWorkflow(
      db,
      row,
      status,
      { actorId: session.userId, reason: note ?? `contest ${status}`, metadata },
      now,
    );
    // AECI-1184 / AECI-1376: the endpoint the deciding owner's vendor sells, source
    // (A) first, is the cause product. `null` for a third-party owner. Read before
    // the batch, and only on an accept, the one decision that changes a public page.
    // One value for the audit stamp and the recrawl below.
    const causeProductId =
      status === 'accepted'
        ? ownedSideProductId(
            await ownedEndpointIds(db, vendorId, target),
            target.sourceProductId,
            target.targetProductId,
          )
        : null;
    stampCauseProductPlan(c, audits, causeProductId);
    // AECI-1238 (§11d.7): the owner chose the new value, so this is the owner's edit
    // and a hide on the field ends in this batch, as `PATCH /api/vendor/integrations`.
    const hideClear = await vendorEditHideClears(db, {
      entityType: anchorEntityType(anchor.kind) as FieldHideEntityType,
      entityId: anchor.id,
      changedFields: hideChanged,
      actor: { actorId: session.userId, actorType: auditActorType(session) },
      stampEntry: (entry) => {
        stampCauseProductPlan(c, entry, causeProductId);
        return vendorAuditEntry(c, entry);
      },
      at: now,
      source: AUDIT_SOURCE,
    });
    stmts.push(
      ...workflow.stmts,
      ...audits.map((entry) => auditInsert(db, vendorAuditEntry(c, entry))),
      ...hideClear.stmts,
    );
    const after = await runGuardedContestBatch(db, id, stmts, lockRace);
    const landedClears = hideClear.audits.length
      ? await landedAuditEntries(db, hideClear.audits)
      : [];

    // The owner edit's tail (AECI-1090): a by-id Algolia sync of the record, behind
    // promote's `dispatchHook` watchdog. The integrations index holds evidenced pairs
    // too, and the by-id path reads both tables.
    if (status === 'accepted') {
      dispatchOwnerWriteSearch(
        c,
        'vendor-contest-algolia',
        syncOwnerWriteSearch(
          c,
          db,
          { integrations: [anchor.id], products: [], vendors: [] },
          'aeci.api.vendor.contest_algolia_sync_failed',
        ),
      );
    }

    const base = publicSiteBase(c.env);
    const recrawl =
      status === 'accepted' && pairSlugs && vendorRecrawlEnabled(c) && base
        ? attestationEditRecrawl(base, pairSlugs[0], pairSlugs[1])
        : undefined;
    afterVendorWrite(
      c,
      tags,
      [...audits, ...landedClears],
      withRecrawlProduct(recrawl, causeProductId),
      db,
    );
    // AECI-1205 (§11b.12.10): the submitter's seats get the 30-day protest window by
    // email too. After the commit, so a lost race sends nothing.
    if (protestClosesAt) {
      c.executionCtx.waitUntil(
        emailOwnerDecline(c, db, row, { decisionNote: note, protestClosesAt }, emailDeps),
      );
    }
    return echo(c, db, vendorId, after);
  };
}
