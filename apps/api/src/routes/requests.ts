/**
 * Vendor-request endpoints (AECI-128) — Drizzle/D1 (ADR 0016 / AECI-253). The
 * claim & correction submission forms.
 *
 *   POST /api/requests/correction     — insert a `kind:'correction'` row.
 *   POST /api/requests/claim          — insert a `kind:'claim'` row.
 *
 * A typed-in listing from the claim dialog (`POST /api/requests/listing`, AECI-1293) is
 * NOT a kind here: it has no target, so it lives in `listing_requests`
 * (`routes/listing-requests.ts`). A claim carries the dialog's "Additional comments"
 * as the existing `body`. The plan question is gone (AECI-1365): an old client may
 * still send the key, and the schema strips it.
 *
 * Contracts: `CorrectionRequestSchema` / `ClaimRequestSchema` from `@aeci/shared`.
 * Rows land in `vendor_requests` (Phase 2 Spec §5.1) with `status:'open'` and
 * `linear_issue_id:null`.
 *
 * **A claim is on the company** (AECI-1364, `docs/VENDOR_SIGNUP_PROCESS.md` decision 1).
 * The wire still accepts `target_type: 'product'`, so every shipped form keeps working,
 * but `resolveClaimTarget` normalises it: the row is stored with `target_type =
 * 'vendor'` and the product's vendor id, and the product is kept in
 * `context_product_id` ("Came from" for the reviewer). A correction is about a listing,
 * so it keeps its product target.
 *
 * **An anonymous claim waits on its emailed link** (AECI-1435, ADR 0043). Unless the
 * visitor is signed in with the typed address, the submit only parks the claim in
 * `request_confirmations` and emails a confirm link (`lib/request-confirmations.ts`).
 * Everything below then runs at confirm (`routes/request-confirmations.ts`), through
 * `submitClaimNow`, with the pending row's id as the claim's id.
 *
 * **A claim from an address that already manages another company is stored rejected**
 * (AECI-1420, ruled 2026-10-19; at confirm since AECI-1435). Before the batch, a
 * lookup-only account check (`checkClaimAccount`) asks whether the typed address
 * holds a seat on another vendor or is a staff account. If so, the same batch writes the row `rejected` by the system,
 * the claim is not routed to owners, and the claimant gets the reasoned
 * `claim-rejected` instead of the receipt. The signed-in submit's 201 and its message
 * are unchanged. The confirm page does say why (ruled 2026-10-21): the click proved
 * the mailbox, so `POST /api/requests/confirm` answers `status: 'rejected'`.
 *
 * Each submit is one atomic `db.batch` (the §26.1 invariant, AECI-249): the
 * `vendor_requests` insert + the `workflow_instance` (`vendor_claim` |
 * `correction_request`, `current_state:'open'`) + its genesis `workflow_transitions`
 * row (`null → open`) + the `vendor_request.created` audit. Ids are generated up
 * front so nothing depends on batch return values. The best-effort §26.5 forwards
 * (§26.5) and the §6.4 Linear issue creation run AFTER commit via `waitUntil`.
 *
 * AECI-215 (Phase 6.8) computes two **informational** signals at submit time (never
 * automating approval): `domain_match` — submitter-email vs target-vendor-website
 * registrable domain (`lib/domain-match.ts`) — and a duplicate pointer
 * (`duplicate_of_request_id`, §7.2). Both persist on the row and feed the Linear
 * issue. The rest of the Phase 6 moderation pipeline (bidirectional sync, admin
 * views, rate limiting) is owned elsewhere; rows sit `open` for it to pick up.
 */

import {
  ApiErrorCode,
  claimantTitle,
  ClaimRequestSchema,
  type StoredClaimRequest,
  ClaimTargetResponseSchema,
  CorrectionRequestSchema,
  normalizeFoundVia,
  RequestTargetTypeSchema,
  type ClaimRequest,
  type ClaimTargetResponse,
  type FoundVia,
  type RequestKind,
  type RequestSubmitResponse,
  type RequestTargetType,
} from '@aeci/shared';
import { type AuditLogEntry } from '@aeci/shared/audit-log';
import { type WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, asc, eq, or } from 'drizzle-orm';
import type { Context } from 'hono';
import type { ZodType } from 'zod';

import { getDb, type Db } from '../db/client';
import { forwardAuditBatch } from '../lib/moderation-forward';
import { products, vendorRequests, vendors, workflowInstances } from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { visibleProductWhere, visibleVendorWhere } from '../lib/listing-visibility';
import { json } from '../http';
import {
  auditInsert,
  workflowTransitionInsert,
  type BatchStmt,
  type BatchTuple,
} from '../lib/audit';
import {
  agreementAcceptanceStatements,
  claimBoxFor,
  currentPolicyVersions,
  type AcceptancePolicyVersions,
  type AcceptanceRequestEvidence,
} from '../lib/agreement-acceptances';
import { loadLegalInForce } from '../lib/legal-in-force';
import { computeDomainMatch } from '../lib/domain-match';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import {
  claimAutoRejectedDedupeKey,
  sendClaimDecisionEmail,
  sendClaimReceivedEmail,
  sendClaimSubmittedNotification,
  type ClaimOfferAlert,
  type ClaimRejectionReason,
} from '../lib/email';
import {
  ACCOUNT_CONFLICT_REASON,
  SYSTEM_CLAIM_SOURCE,
  accountConflictEmailReason,
  accountConflictMetadata,
  checkClaimAccount,
  resolveClaimantIdentity,
  type ClaimAccountCheck,
} from '../lib/claimant-identity';
import { CLAIM_TERMINAL_OUTCOME } from '../lib/vendor-grant';
import {
  createLinearIssueForRequest,
  drizzleLinearStore,
  type LinearIssueOutcome,
} from '../lib/linear';
import { NOTIFIED_REQUEST_KINDS } from '../lib/request-links';
import { claimTargetIsPureConnector } from '../lib/vendor-product-roles';
import { emailOwnersOfRoutedClaim } from '../lib/claim-owner-routing';
import { vendorHasOwnerSeat } from '../lib/owner-seat';
import { createPendingConfirmation } from '../lib/request-confirmations';
import {
  claimOfferClaimedStatements,
  findClaimOfferByToken,
  isClaimOfferGuardAbort,
  offerIsLive,
  type ClaimOfferRow,
} from '../lib/claim-offers';
import { approveClaim, type SendClaimDecisionEmail } from './admin-claims';
import { adminVendorRequestConfig, type RawAdminVendorRequestRow } from '../lib/drizzle-helpers';
import { noopPushRequestResolution } from '../lib/linear';
import type { SeatGrantCheckDeps } from '../lib/authz';
import { logToPosthog } from '../posthog';
import {
  sessionMatchesTypedEmail,
  verifiedSessionEmail,
  type SessionEmailResolver,
} from '../lib/session-email';
import { runBatch } from '../db/batch';

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function parseJsonBody<T>(c: Context<{ Bindings: Env }>, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, 'MALFORMED_REQUEST', 'Request body is not valid JSON');
  }
  // ZodError bubbles to `errorHandler()` → canonical VALIDATION_FAILED envelope.
  return schema.parse(raw);
}

/**
 * Resolve a `(target_type, slug)` pair to the entity's UUID **and** display name.
 * The form addresses its target by slug (it never holds a UUID), and
 * `vendor_requests.target_id` has no FK (the table is loose-polymorphic), so
 * resolving here both yields the id and guards against orphan rows. A missing
 * target → canonical 404, which the form surfaces. The name is for the Linear
 * issue title only (not stored on the row); products carry `name`, vendors
 * `company_name`, so we normalise per type.
 */
async function resolveTarget(
  db: Db,
  targetType: RequestTargetType,
  slug: string,
): Promise<{ id: string; name: string; websiteUrl: string | null }> {
  // The domain-match check (§7.1) compares against the *target vendor's* website.
  // For a vendor target that's the vendor's own `website`; for a product target it's
  // the product's PRIMARY vendor (via `product_vendors.is_primary`) — not the
  // product's own `website` field. A product with no primary vendor → null → the
  // caller resolves `manual_review`.
  if (targetType === 'product') {
    const row = await db.query.products.findFirst({
      columns: { id: true, name: true },
      // AECI-1238: a hidden listing takes no request through the form. The email
      // route to support stays open.
      where: and(eq(products.slug, slug), visibleProductWhere),
      with: {
        productVendors: {
          columns: { isPrimary: true },
          with: { vendor: { columns: { website: true } } },
        },
      },
    });
    if (!row) throw notFoundError('product', { slug });
    const primary = row.productVendors.find((pv) => pv.isPrimary);
    return { id: row.id, name: row.name, websiteUrl: primary?.vendor?.website ?? null };
  }

  const row = await db.query.vendors.findFirst({
    columns: { id: true, companyName: true, website: true },
    where: and(eq(vendors.slug, slug), visibleVendorWhere),
  });
  if (!row) throw notFoundError('vendor', { slug });
  return { id: row.id, name: row.companyName, websiteUrl: row.website ?? null };
}

/** A product named in a claim, kept as the claim's context (AECI-1364). */
interface ContextProduct {
  id: string;
  name: string;
  slug: string;
}

/**
 * AECI-1828: the other product of an empty pair, for a correction sent from the pair
 * page. A slug that resolves to no listed product records nothing extra: the request
 * still lands on its target, as a plain correction.
 */
async function resolvePairProduct(db: Db, slug: string): Promise<ContextProduct | null> {
  const row = await db.query.products.findFirst({
    columns: { id: true, name: true, slug: true },
    where: and(eq(products.slug, slug), visibleProductWhere),
  });
  return row ?? null;
}

/** The company a claim is stored against (`resolveClaimTarget`). */
export interface ClaimTarget {
  id: string;
  name: string;
  slug: string;
  websiteUrl: string | null;
  contextProduct: ContextProduct | null;
}

/**
 * Resolve a CLAIM's `(target_type, slug)` to the company it claims (AECI-1364,
 * `docs/VENDOR_SIGNUP_PROCESS.md` decision 1: a claim is on the company, never a
 * product). A vendor target resolves as `resolveTarget` does. A product target
 * resolves to the product's vendor: the `is_primary` row, else any `product_vendors`
 * row (the lowest vendor id, so the pick is stable). That is the same choice
 * `GET /api/products/:slug` makes for its `vendor` field, so the name the claim page
 * shows is the company the row records. The product comes back as `contextProduct`.
 *
 * A product with no `product_vendors` row has no company to claim. It returns the
 * same `404 NOT_FOUND` a missing product does, so the claim dialog offers "Ask us to add it
 * instead" (`VENDOR_PROGRAM_PAGE_SPEC.md` §15.2).
 */
export async function resolveClaimTarget(
  db: Db,
  targetType: RequestTargetType,
  slug: string,
): Promise<ClaimTarget> {
  if (targetType === 'vendor') {
    const row = await db.query.vendors.findFirst({
      columns: { id: true, companyName: true, slug: true, website: true },
      // AECI-1238: a hidden company is not claimable through the form.
      where: and(eq(vendors.slug, slug), visibleVendorWhere),
    });
    if (!row) throw notFoundError('vendor', { slug });
    return {
      id: row.id,
      name: row.companyName,
      slug: row.slug,
      websiteUrl: row.website ?? null,
      contextProduct: null,
    };
  }

  const row = await db.query.products.findFirst({
    columns: { id: true, name: true, slug: true },
    where: and(eq(products.slug, slug), visibleProductWhere),
    with: {
      productVendors: {
        columns: { isPrimary: true },
        with: {
          vendor: { columns: { id: true, companyName: true, slug: true, website: true } },
        },
      },
    },
  });
  if (!row) throw notFoundError('product', { slug });
  const links = row.productVendors
    .filter((pv) => pv.vendor)
    .sort((a, b) => (a.vendor.id < b.vendor.id ? -1 : a.vendor.id > b.vendor.id ? 1 : 0));
  const vendor = (links.find((pv) => pv.isPrimary) ?? links[0])?.vendor;
  if (!vendor) throw notFoundError('product', { slug });
  return {
    id: vendor.id,
    name: vendor.companyName,
    slug: vendor.slug,
    websiteUrl: vendor.website ?? null,
    contextProduct: { id: row.id, name: row.name, slug: row.slug },
  };
}

/**
 * Duplicate probe (§7.2 / §23.2): an existing `open` request for the same target
 * (`target_type`+`target_id`) that shares this submit's `kind` OR `submitter_email`.
 * Returns the EARLIEST match (the "original") — the row we point
 * `duplicate_of_request_id` at and reference in the Linear note — or `null`.
 * **Informational only**; vendor requests flag duplicates (sometimes legitimate),
 * they never block.
 *
 * A claim's target is always the company since AECI-1364, so a claim sent from a
 * product page and one sent from the company page dedupe together. A claim stored
 * before that change keeps its product target and does not match a new one.
 */
async function detectDuplicate(
  db: Db,
  args: {
    kind: RequestKind;
    targetType: RequestTargetType;
    targetId: string;
    submitterEmail: string;
  },
): Promise<{ id: string; linearIssueId: string | null } | null> {
  const row = await db.query.vendorRequests.findFirst({
    columns: { id: true, linearIssueId: true },
    where: and(
      eq(vendorRequests.status, 'open'),
      eq(vendorRequests.targetType, args.targetType),
      eq(vendorRequests.targetId, args.targetId),
      or(
        eq(vendorRequests.kind, args.kind),
        eq(vendorRequests.submitterEmail, args.submitterEmail),
      ),
    ),
    orderBy: asc(vendorRequests.createdAt),
  });
  if (!row) return null;
  return { id: row.id, linearIssueId: row.linearIssueId ?? null };
}

interface RequestInsert {
  targetType: RequestTargetType;
  /** Resolved by `resolveTarget`; the row's `target_id`. */
  targetId: string;
  /** Target display name — Linear issue title only, never stored on the row. */
  targetName: string;
  /** The TARGET's slug, carried into the audit metadata for traceability. For a
   *  claim sent from a product page this is the company's slug (AECI-1364). */
  slug: string;
  /** AECI-1364: the product page a claim came from, or null. Its id is the row's
   *  `context_product_id`; its name and slug feed the metadata, the Linear issue and
   *  the claim alert. Always null for a correction. */
  contextProduct: ContextProduct | null;
  /** Target vendor's website — input to the domain-match check; never stored. */
  websiteUrl: string | null;
  submitterEmail: string;
  submitterName: string | null;
  submitterRole: string | null;
  /** AECI-847: claimant-supplied LinkedIn profile, an identity signal for the
   *  reviewer. Claim-only — the correction handler always passes `null`. */
  submitterLinkedinUrl: string | null;
  /** AECI-1617: the signer's title and the company's legal name. Claim-only, and null
   *  on a pending claim stored before these fields. Copied to the acceptance row. */
  submitterTitle: string | null;
  companyLegalName: string | null;
  body: string;
  sourceUrl: string | null;
  /** AECI-1063 (`docs/ANALYTICS.md` §11b): the self-reported channel, normalised by
   *  `normalizeFoundVia`. Claim-only; the correction handler passes null for both.
   *  The detail is stored but never put in audit metadata (ANALYTICS.md §2). */
  foundVia: FoundVia | null;
  foundViaDetail: string | null;
  /** AECI-1368: set when this claim is routed to the company's owners first (the
   *  vendor has an unbanned owner seat). The submit instant, else null. Always null
   *  for a correction. A column, so it rides `rowData` into the insert. */
  routedToOwnersAt: string | null;
  /** AECI-1972: the company has an owner seat, but the form did not show the routed
   *  notice, so the claim was not routed. Recorded in the audit metadata so the queue
   *  can tell why a claim on a company with owners came to AECi. Not a column: it is
   *  stripped before the insert. */
  routingWithheld?: boolean;
  /** AECI-1420: the submit-time account check found the address already holds a seat
   *  on another company, or is a staff account. The row is then written already
   *  `rejected`, by the system, in the same batch. Always null for a correction. Not
   *  a column: it is stripped before the insert. */
  rejectedAtSubmit: AccountConflict | null;
}

type AccountConflict = Extract<ClaimAccountCheck, { outcome: 'conflict' }>;

/**
 * What the confirm path of an anonymous claim changes in the shared core (AECI-1435,
 * ADR 0043). Absent on a signed-in claim and on every correction, which take today's
 * path unchanged.
 */
export interface CreateRequestOptions {
  /** The pending `request_confirmations.id`, used as the `vendor_requests.id`. A
   *  second confirm then trips the PK, and the whole batch rolls back. */
  requestId?: string;
  /** The vendor terms evidence captured at submit: the version shown, the IP and the
   *  user agent. The acceptance's time is the confirm's. */
  acceptance?: {
    version: string;
    /** AECI-1619: the policy versions stored at submit, or null on a legacy row. */
    policyVersions: AcceptancePolicyVersions | null;
    evidence: AcceptanceRequestEvidence;
  };
  /** Statements appended to the batch (the confirmed-row update and its audit row),
   *  and their audit entries for the post-commit forward. */
  extra?: { stmts: BatchStmt[]; auditEntries: AuditLogEntry[] };
  /** `metadata.confirmation`: how the typed address was shown to be the claimant's.
   *  `session` for a signed-in match, `email` for a clicked link. Claims only. */
  confirmation?: 'session' | 'email';
  /** AECI-2428: the claim offer this claim uses. Stored as `claim_offer_id` and named
   *  in the audit metadata. The offer's own statements ride `extra`. */
  claimOfferId?: string;
  /**
   * AECI-2428: the claim is about to be approved on submit, so no Linear issue and no
   * "we will review it" receipt. If the approval then fails, the claim is an ordinary
   * open claim: the submit handler sends the receipt, and the §6.7 reconciliation
   * sweep opens the Linear issue. The operator alert still goes.
   */
  approveOnSubmit?: boolean;
  /** The claim offer's label, for the operator alert's "Claim offer" row. */
  claimOfferLabel?: string | null;
  /**
   * Settles with whether the approval on submit worked. Never rejects. The operator
   * alert waits for it, so it says the claim is already approved, or that the
   * approval failed and the claim needs review. Without it, an `approveOnSubmit`
   * claim's alert reads as a failed approval, which still sends the operator to look.
   */
  offerApproval?: Promise<boolean>;
}

/** The `201` message of a claim that went in. */
export const CLAIM_RECEIVED_MESSAGE =
  'Your claim has been received. We will review it and follow up by email.';

/** The `201` message of a claim that waits on the emailed link (AECI-1435). */
export const CLAIM_CONFIRM_MESSAGE =
  'Check your email. Your claim is not sent until you click the link we emailed you.';

/** Insert the row + open its workflow instance/genesis transition + write the
 *  audit entry, all in one atomic `db.batch`; return the request id. */
async function createRequest(
  c: Context<{ Bindings: Env }>,
  db: Db,
  kind: RequestKind,
  insert: RequestInsert,
  opts: CreateRequestOptions = {},
): Promise<string> {
  // Phase 6.8 (AECI-215): compute the two informational signals BEFORE the insert —
  // so the row persists the real `domain_match` (not the `'pending'` default) and the
  // duplicate probe never self-matches the row we're about to create. Both are hints
  // for the admin; neither gates the submit.
  const domainMatch = computeDomainMatch(insert.submitterEmail, insert.websiteUrl);
  const duplicate = await detectDuplicate(db, {
    kind,
    targetType: insert.targetType,
    targetId: insert.targetId,
    submitterEmail: insert.submitterEmail,
  });

  // `slug`/`targetName` are metadata/title only; `websiteUrl` is a domain-match input.
  // None are columns, so they're stripped before the insert.
  const {
    slug,
    targetName,
    websiteUrl: _websiteUrl,
    contextProduct,
    rejectedAtSubmit,
    routingWithheld,
    ...rowData
  } = insert;
  const workflowType = kind === 'claim' ? 'vendor_claim' : 'correction_request';
  // Shared metadata for the audit row and the genesis workflow transition.
  const metadata = {
    source: 'request-form',
    kind,
    target_type: insert.targetType,
    target_id: insert.targetId,
    slug,
    domain_match: domainMatch,
    duplicate_of_request_id: duplicate?.id ?? null,
    // AECI-1828: a correction from an empty pair page records the pair's other product.
    ...(kind === 'correction' && contextProduct
      ? { pair_product_id: contextProduct.id, pair_product_slug: contextProduct.slug }
      : {}),
    // AECI-1364: the product page a claim came from. Claims only: a correction's
    // audit row leaves the keys out rather than recording them as null.
    ...(kind === 'claim'
      ? {
          context_product_id: contextProduct?.id ?? null,
          context_product_slug: contextProduct?.slug ?? null,
          // AECI-1368: whether the claim went to the company's owners first.
          routed_to_owners: insert.routedToOwnersAt !== null,
          // AECI-1972: an owner seat exists, but the form never showed the notice.
          ...(routingWithheld ? { routing_withheld: 'notice_not_shown' } : {}),
          // AECI-1435: how the address was shown to be the claimant's.
          ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
          // AECI-2428: the claim offer it used, and whether it is approved on submit.
          ...(opts.claimOfferId
            ? {
                claim_offer_id: opts.claimOfferId,
                approve_on_submit: opts.approveOnSubmit === true,
              }
            : {}),
          // AECI-1063: the self-reported channel, the enum only. Never the detail:
          // this metadata is forwarded to PostHog Logs (docs/ANALYTICS.md §2).
          found_via: insert.foundVia,
        }
      : {}),
  };

  // Ids generated up front so the batch needs no return values. A confirmed claim
  // takes its pending row's id (AECI-1435).
  const requestId = opts.requestId ?? crypto.randomUUID();
  const workflowId = crypto.randomUUID();

  // AECI-1366: a claim carries the vendor terms acceptance (the box on the form,
  // `ClaimFormSchema.accepted_terms`). The server stamps
  // the version in force and the request's IP and user agent; the client sends neither.
  // Profile, vendor and billing account stay null until the approval links them
  // (`linkClaimAcceptanceStatements`, matched on `vendor_request_id`). The rows ride the
  // claim's own batch, so a failed batch writes neither the claim nor the acceptance.
  //
  // AECI-1435: a confirmed anonymous claim is accepted at confirm. The version, IP and
  // user agent are the submit's, from the pending row; the time is now.
  // AECI-1689: the versions in force now. A published upcoming Vendor Terms version is
  // in force from its effective moment, before bump day. No D1 read unless one can be.
  const acceptedAt = new Date();
  const inForce = kind === 'claim' ? await loadLegalInForce(db, acceptedAt) : null;
  const acceptance =
    kind === 'claim' && inForce
      ? agreementAcceptanceStatements(db, {
          document: 'vendor_terms',
          version: opts.acceptance?.version ?? inForce.agreements.vendor_terms,
          inForce,
          source: 'claim',
          email: insert.submitterEmail,
          vendorRequestId: requestId,
          acceptedAt: acceptedAt.toISOString(),
          requestHeaders: c.req.raw.headers,
          evidence: opts.acceptance?.evidence ?? null,
          signer: {
            name: insert.submitterName,
            title: insert.submitterTitle,
            companyLegalName: insert.companyLegalName,
          },
          // AECI-1615 ruling 16: the claim form's vendor terms box (`vendor-terms-box.ts`).
          checkbox: claimBoxFor(
            opts.acceptance?.version ?? inForce.agreements.vendor_terms,
            inForce,
          ),
          // AECI-1619: the policy versions the box named. A confirm carries the submit's.
          policyVersions: opts.acceptance
            ? opts.acceptance.policyVersions
            : currentPolicyVersions(inForce),
          actorId: null,
          actorType: 'user',
        })
      : null;

  // Phase 6.2 (AECI-209): the workflow instance mirrors the request `status`, then
  // the genesis transition records `null → open`. Lean — no guarded FSM (§26.3).
  // `linearIssueId` stays null (Phase 6.4 fills it post-commit); the submit is
  // anonymous so `initiatedBy`/`actorId` are null.
  const workflowEntry: WorkflowTransitionEntry = {
    workflowId,
    fromState: null,
    toState: 'open',
    reason: 'request submitted',
    metadata,
  };
  const auditEntry: AuditLogEntry = {
    actorType: 'user',
    action: 'vendor_request.created',
    entityType: 'vendor_request',
    entityId: requestId,
    metadata,
  };

  // AECI-1420: a claim from an address that already holds a seat on another company
  // (or a staff account) is written ALREADY rejected, in this same batch. Not by
  // appending `rejectClaimStatements`: its sentinel and guarded UPDATE exist for a row
  // that is already there. The trail still reads what happened: the genesis
  // transition and the `vendor_request.created` row, then an `open → rejected`
  // transition and a `vendor_claim.rejected` row, both by the system (null actor).
  const rejectedAt = rejectedAtSubmit ? new Date().toISOString() : null;
  const reject = rejectedAtSubmit
    ? autoRejectEntries({
        requestId,
        workflowId,
        vendorId: insert.targetId,
        check: rejectedAtSubmit,
      })
    : null;

  const stmts: BatchStmt[] = [
    db.insert(vendorRequests).values({
      id: requestId,
      kind,
      ...rowData,
      contextProductId: contextProduct?.id ?? null,
      claimOfferId: opts.claimOfferId ?? null,
      domainMatch,
      duplicateOfRequestId: duplicate?.id ?? null,
      ...(rejectedAt ? { status: 'rejected', resolvedAt: rejectedAt, resolvedById: null } : {}),
    }),
    db.insert(workflowInstances).values({
      id: workflowId,
      workflowType,
      entityId: requestId,
      ...(rejectedAt
        ? {
            currentState: 'rejected',
            completedAt: rejectedAt,
            finalOutcome: CLAIM_TERMINAL_OUTCOME.rejected,
          }
        : { currentState: 'open' }),
    }),
    workflowTransitionInsert(db, workflowEntry),
    auditInsert(db, auditEntry),
    ...(reject
      ? [workflowTransitionInsert(db, reject.workflowEntry), auditInsert(db, reject.auditEntry)]
      : []),
    // AFTER the claim insert: the acceptance's `vendor_request_id` FK names it.
    ...(acceptance?.stmts ?? []),
    // AECI-1435: the confirmed-row update and its audit row.
    ...(opts.extra?.stmts ?? []),
  ];
  await runBatch(db, stmts as BatchTuple);

  // Best-effort §26.5 forwards AFTER the atomic commit, in ONE request (AECI-1112).
  forwardAuditBatch(
    c,
    [
      auditEntry,
      ...(reject ? [reject.auditEntry] : []),
      ...(acceptance ? [acceptance.auditEntry] : []),
      ...(opts.extra?.auditEntries ?? []),
    ],
    reject ? [workflowEntry, reject.workflowEntry] : [workflowEntry],
    'request-form',
  );

  // Phase 6.4 (AECI-211): create the Linear issue out-of-band so it never blocks
  // the 201. `createLinearIssueForRequest` never throws (it logs + meters every
  // failure and leaves the row `open`/`linear_issue_id=null` for the §6.7
  // reconciliation sweep), so `waitUntil` never sees a rejection.
  //
  // AECI-861: the claim operator alert is SEQUENCED AFTER this, not fired beside
  // it. Both used to be independent `waitUntil`s, which meant the mail was composed
  // while the issue was still being created and could never name it. Chaining costs
  // nothing — both already ran off-request — and buys the operator a working link.
  // One `waitUntil`, so the two together stay inside a single extension window.
  //
  // AECI-1420: a claim rejected at submit gets NO Linear issue. It needs no operator
  // work, and the Linear webhook does not guard a terminal D1 status, so any touch on
  // the issue would move the claim `rejected → open`. The §6.7 sweep reads only `open`
  // rows, so it never creates one later either. The alert below still goes.
  //
  // AECI-2428: a claim approved on submit gets none either. Its approval would close
  // the issue in a race with the create. If the approval fails, the claim stays open
  // with no issue, and the §6.7 sweep creates it.
  const linearDone: Promise<LinearIssueOutcome | null> =
    rejectedAtSubmit || opts.approveOnSubmit
      ? Promise.resolve(null)
      : createLinearIssueForRequest(c, drizzleLinearStore(db, 'request-submit'), {
          notification: 'linear-request-issue',
          requestId,
          workflowId,
          kind,
          targetType: insert.targetType,
          targetName,
          slug,
          submitterEmail: insert.submitterEmail,
          submitterName: insert.submitterName,
          submitterTitle: claimantTitle(insert.submitterTitle, insert.submitterRole),
          submitterLinkedinUrl: insert.submitterLinkedinUrl,
          contextProduct,
          body: insert.body,
          sourceUrl: insert.sourceUrl,
          // Phase 6.8 signals: `domainMatch:'no_match'` adds the `domain-check-pending`
          // label; a duplicate adds an informational note on the issue (§7.1/§7.2).
          domainMatch,
          duplicateOfRequestId: duplicate?.id ?? null,
          duplicateLinearIssueId: duplicate?.linearIssueId ?? null,
        });

  // Operator alert on claim INTAKE — the support inbox learns a claim landed and gets
  // the ticket link in the same message. CLAIMS ONLY: a correction is a low-stakes
  // data fix, a claim asserts control of a listing. `kind` is the gate rather than a
  // separate claim-only code path, so admitting corrections later is a predicate
  // change here and nothing else. Fail-open (absent
  // `SUPPORT_EMAIL`/`RESEND_API_KEY` → `'skipped'`), so it can never delay or
  // fail the 201.
  //
  // AECI-1366: the claimant's receipt (`claim-received`) follows the alert in the same
  // chain. It goes to the typed address, so it is bounded to one per address per UTC
  // day (`claimReceivedDedupeKey`), and it carries no link that grants anything.
  //
  // The §6.7 sweep re-sends this alert under the same key when its retry creates the
  // issue (AECI-1203). The ledger makes that send a `duplicate` unless Resend refused
  // this one. The stuck-request alert covers a create that never succeeds. The key makes a
  // replayed `waitUntil` a ledger `duplicate`, not a second email.
  c.executionCtx.waitUntil(
    linearDone.then(async (outcome) => {
      if (!NOTIFIED_REQUEST_KINDS.has(kind)) return;
      // AECI-1367: the neutral connector-vendor flag. Never throws.
      const connectorVendor = await claimTargetIsPureConnector(
        db,
        insert.targetType,
        insert.targetId,
      );
      // AECI-2428: a claim offer approves on submit AFTER this commit, so the alert
      // waits for that outcome. Otherwise it would ask the operator to review a claim
      // that is already approved.
      const claimOffer: ClaimOfferAlert | null = opts.claimOfferId
        ? {
            label: opts.claimOfferLabel ?? null,
            outcome: !opts.approveOnSubmit
              ? 'queued'
              : (await (opts.offerApproval ?? Promise.resolve(false)))
                ? 'approved'
                : 'approval_failed',
          }
        : null;
      return sendClaimSubmittedNotification(c, {
        connectorVendor,
        claimOffer,
        dedupeKey: `claim-submitted-alert:${requestId}`,
        entity: { type: 'vendor_request', id: requestId },
        requestId,
        targetName,
        targetType: insert.targetType,
        slug,
        submitterEmail: insert.submitterEmail,
        submitterName: insert.submitterName,
        submitterTitle: claimantTitle(insert.submitterTitle, insert.submitterRole),
        submitterLinkedinUrl: insert.submitterLinkedinUrl,
        contextProduct,
        domainMatch,
        duplicateOfRequestId: duplicate?.id ?? null,
        linearIssueUrl: outcome?.status === 'created' ? outcome.issueUrl : null,
        routedToOwnersAt: insert.routedToOwnersAt,
        autoRejected: rejectedAtSubmit ? accountConflictEmailReason(rejectedAtSubmit) : null,
      })
        .then(async () =>
          // AECI-1420: an auto-rejected claim gets the reasoned `claim-rejected`
          // INSTEAD of the receipt. It goes to the address that holds the seat, so it
          // tells nobody anything they do not know. Bounded per address per UTC day,
          // because the address is typed on an anonymous form.
          // AECI-2428: a claim approved on submit gets the approval email instead.
          // When the approval fails, the submit handler sends this receipt itself.
          opts.approveOnSubmit && !rejectedAtSubmit
            ? undefined
            : rejectedAtSubmit
              ? sendClaimDecisionEmail(c, {
                  decision: 'rejected',
                  to: insert.submitterEmail,
                  targetName,
                  reason: accountConflictEmailReason(rejectedAtSubmit),
                  dedupeKey: await claimAutoRejectedDedupeKey(insert.submitterEmail),
                  entity: { type: 'vendor_request', id: requestId },
                })
              : sendClaimReceivedEmail(c, {
                  to: insert.submitterEmail,
                  subject: {
                    kind: 'claim',
                    requestId,
                    companyName: targetName,
                    contextProductName: contextProduct?.name ?? null,
                    routedToOwnersAt: insert.routedToOwnersAt,
                  },
                }),
        )
        .then(() => undefined);
    }),
  );

  // AECI-1368: a claim on a company with an owner seat goes to those owners first.
  // Post-commit and best-effort: the claim is in their Seats section whatever the
  // mail does. Bounded per vendor per day (`lib/claim-owner-routing.ts`).
  if (insert.routedToOwnersAt !== null) {
    c.executionCtx.waitUntil(
      emailOwnersOfRoutedClaim(c, db, {
        requestId,
        vendorId: insert.targetId,
        routedToOwnersAt: insert.routedToOwnersAt,
        submitterEmail: insert.submitterEmail,
        submitterName: insert.submitterName,
        submitterTitle: claimantTitle(insert.submitterTitle, insert.submitterRole),
        submitterLinkedinUrl: insert.submitterLinkedinUrl,
        body: insert.body,
        contextProductName: contextProduct?.name ?? null,
      }),
    );
  }

  return requestId;
}

/**
 * The system reject rows of a claim stored rejected at submit (AECI-1420). The same
 * shape `rejectClaimStatements` gives a hand reject (`lib/vendor-grant.ts`), with a
 * null actor, `actorType: 'system'` and `source: 'system'`, so an account-conflict
 * reject reads the same whether the submit or the owner Accept caught it.
 */
function autoRejectEntries(p: {
  requestId: string;
  workflowId: string;
  vendorId: string;
  check: AccountConflict;
}): { auditEntry: AuditLogEntry; workflowEntry: WorkflowTransitionEntry } {
  const metadata = {
    source: SYSTEM_CLAIM_SOURCE,
    kind: 'claim',
    target_type: 'vendor',
    target_id: p.vendorId,
    ...accountConflictMetadata(p.check),
    reason: ACCOUNT_CONFLICT_REASON,
  };
  return {
    auditEntry: {
      actorId: null,
      actorType: 'system',
      vendorId: p.vendorId,
      action: 'vendor_claim.rejected',
      entityType: 'vendor_request',
      entityId: p.requestId,
      beforeState: { status: 'open' },
      afterState: { status: 'rejected' },
      metadata,
    },
    workflowEntry: {
      workflowId: p.workflowId,
      fromState: 'open',
      toState: 'rejected',
      actorId: null,
      reason: ACCOUNT_CONFLICT_REASON,
      metadata,
    },
  };
}

// ─── Handlers ────────────────────────────────────────────────────────────────

export function createCorrectionSubmitHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const payload = await parseJsonBody(c, CorrectionRequestSchema);
    const { db } = writeDb(c, dbFor);
    const target = await resolveTarget(db, payload.target_type, payload.slug);
    // AECI-1828: a correction from an empty pair page names the pair's other product.
    // Products only, never the target itself, and only a listed product.
    const pairProduct =
      payload.pair_slug && payload.target_type === 'product' && payload.pair_slug !== payload.slug
        ? await resolvePairProduct(db, payload.pair_slug)
        : null;

    const requestId = await createRequest(c, db, 'correction', {
      targetType: payload.target_type,
      targetId: target.id,
      targetName: target.name,
      slug: payload.slug,
      contextProduct: pairProduct,
      websiteUrl: target.websiteUrl,
      submitterEmail: payload.submitter_email,
      submitterName: null,
      submitterTitle: null,
      companyLegalName: null,
      submitterRole: null,
      submitterLinkedinUrl: null,
      body: payload.body,
      sourceUrl: payload.source_url ? payload.source_url : null,
      foundVia: null,
      foundViaDetail: null,
      routedToOwnersAt: null,
      rejectedAtSubmit: null,
    });
    const body: RequestSubmitResponse = {
      request_id: requestId,
      // AECI-1205: no correction email exists, so this no longer promises one.
      message:
        'Your correction has been received. We will review it and update the listing if it needs a change.',
      // A correction never waits on an emailed link (AECI-1435): it grants nothing.
      confirmation_required: false,
    };
    return json(body, { status: 201 });
  };
}

/** What {@link submitClaimNow} did, for the confirm page's receipt. */
export interface SubmittedClaim {
  requestId: string;
  /** Routed to the company's owners first (AECI-1368). */
  routed: boolean;
  /**
   * Why the AECI-1420 account check stored it rejected, or null when it did not. The
   * same reason the reasoned `claim-rejected` email states. The confirm page shows it
   * (the clicker proved the mailbox). The signed-in submit's receipt does not.
   */
  rejection: ClaimRejectionReason | null;
  /** AECI-2428: the claim used an `approve` offer and was not rejected or routed, so
   *  the caller approves it now. False on every other claim. */
  approveOnSubmit: boolean;
}

/** {@link submitClaimNow}'s options: the shared core's, plus the claim offer. */
export interface SubmitClaimOptions extends CreateRequestOptions {
  /**
   * AECI-2428: a live offer for this vendor and this signed-in address. The claim
   * records it, and its batch marks the offer claimed behind a sentinel, so a second
   * submit or a cancel that commits first rolls the whole claim back.
   */
  offer?: ClaimOfferRow;
}

/**
 * Send a claim in: the account check, owner routing and the shared core. The
 * signed-in path of `POST /api/requests/claim` calls it at submit. The confirm
 * (`POST /api/requests/confirm`, AECI-1435) calls it with the pending row's payload,
 * so the AECI-1420 check, the routing (`routed_to_owners_at` is the confirm time, so
 * the owners' 7 days start then), the duplicate probe and the domain match all run
 * when the address is shown to be the claimant's. Routing needs an owner seat now AND
 * the payload's `routed_notice_shown` (AECI-1972), which the parked payload keeps
 * from the submit.
 */
export async function submitClaimNow(
  c: Context<{ Bindings: Env }>,
  db: Db,
  payload: ClaimRequest | StoredClaimRequest,
  target: ClaimTarget,
  resolveIdentity: typeof resolveClaimantIdentity,
  { offer, ...opts }: SubmitClaimOptions = {},
): Promise<SubmittedClaim> {
  // AECI-1420: one account belongs to one company (`STAGE_2_SPEC.md` §8.3). A
  // lookup-only check, for every claim: `target.id` is the VENDOR (a product claim
  // was normalised by `resolveClaimTarget`), so a seat elsewhere is a conflict and a
  // seat here is not. `unavailable` (no Supabase creds, GoTrue down) proceeds exactly
  // as before. The admin queue's banner catches what got through.
  const account = await checkClaimAccount(
    db,
    c.env,
    { email: payload.submitter_email, vendorId: target.id },
    resolveIdentity,
  );
  const rejectedAtSubmit = account.outcome === 'conflict' ? account : null;
  // AECI-1368: one owner predicate (`lib/owner-seat.ts`). Status stays `open`. A
  // claim rejected here is never routed: the owners have nothing to decide.
  //
  // AECI-1972 (ruling 61): the owners see the claimant's name, title, work email,
  // LinkedIn link and note, so a claim routes only when the form showed the notice
  // that says so (`routed_notice_shown`). Without it (a failed lookup, a bundle from
  // before the field, a seat granted after the form loaded) the claim is stored as a
  // claim on a company with no owner seat is, and AECi decides it.
  const hasOwnerSeat = !rejectedAtSubmit && (await vendorHasOwnerSeat(db, target.id));
  const noticeShown = payload.routed_notice_shown === true;
  const routedToOwnersAt = hasOwnerSeat && noticeShown ? new Date().toISOString() : null;

  // AECI-2428: an `approve` offer approves on submit, unless the account check
  // rejected the claim or the company has an owner seat. With owners, the offer is an
  // ordinary request to them (routed) or to AECi (notice not shown).
  const approveOnSubmit = !!offer && offer.mode === 'approve' && !rejectedAtSubmit && !hasOwnerSeat;
  if (offer) {
    const requestId = opts.requestId ?? crypto.randomUUID();
    const claimed = claimOfferClaimedStatements(db, { offer, requestId, now: new Date() });
    opts = {
      ...opts,
      requestId,
      claimOfferId: offer.id,
      approveOnSubmit,
      claimOfferLabel: offer.label,
      extra: {
        stmts: [...(opts.extra?.stmts ?? []), ...claimed.stmts],
        auditEntries: [...(opts.extra?.auditEntries ?? []), claimed.auditEntry],
      },
    };
  }

  const requestId = await createRequest(
    c,
    db,
    'claim',
    {
      targetType: 'vendor',
      targetId: target.id,
      targetName: target.name,
      slug: target.slug,
      contextProduct: target.contextProduct,
      websiteUrl: target.websiteUrl,
      submitterEmail: payload.submitter_email,
      submitterName: payload.submitter_name,
      // AECI-1649: the form no longer asks for a role. Only a pending claim stored
      // before that change carries one.
      submitterRole: ('submitter_role' in payload && payload.submitter_role) || null,
      // Optional field: the form submits `''` when the claimant skipped it, and an
      // empty string is not an absent signal to anything downstream. Store NULL.
      submitterLinkedinUrl: payload.submitter_linkedin_url ? payload.submitter_linkedin_url : null,
      // AECI-1617: absent only on a pending claim stored before the fields shipped.
      submitterTitle: payload.submitter_title || null,
      companyLegalName: payload.company_legal_name || null,
      body: payload.body,
      sourceUrl: null,
      // AECI-1063: `''` stores NULL; a detail without a follow-up choice is dropped.
      ...normalizeFoundVia(payload),
      routedToOwnersAt,
      routingWithheld: hasOwnerSeat && !noticeShown,
      rejectedAtSubmit,
    },
    opts,
  );
  return {
    requestId,
    routed: routedToOwnersAt !== null,
    rejection: rejectedAtSubmit ? accountConflictEmailReason(rejectedAtSubmit) : null,
    approveOnSubmit,
  };
}

/**
 * `POST /api/requests/claim`.
 *
 * **Who skips the emailed link** (AECI-1435, ADR 0043). A signed-in visitor whose
 * VERIFIED session email (`verifiedSessionEmail`, the strict verifier) is the typed
 * address is the claimant already, so the claim goes straight in, exactly as before.
 * Anyone else, including a failed verify, gets the confirm path: the claim is parked in
 * `request_confirmations` and the `claim-confirm` email goes to the typed address.
 * Nothing else runs until the link is clicked.
 *
 * The target resolves first on both paths, so a dead listing still answers `404` and
 * the dialog can offer "Ask us to add it instead".
 */
export function createClaimSubmitHandler(
  dbFor: DbFactory = getDb,
  resolveIdentity: typeof resolveClaimantIdentity = resolveClaimantIdentity,
  sessionEmail: SessionEmailResolver = verifiedSessionEmail,
  approval: OfferApprovalDeps = {},
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const parsed = await parseJsonBody(c, ClaimRequestSchema);
    // AECI-2428: the offer token is never parked with an anonymous claim, and never
    // stored. Only the offer's id is, and only when the offer is used.
    const { offer_token: offerToken, ...payload } = parsed;
    const { db } = writeDb(c, dbFor);
    // AECI-1364: a product target is normalised to its company here.
    const target = await resolveClaimTarget(db, payload.target_type, payload.slug);

    const session = await sessionEmail(c);
    if (sessionMatchesTypedEmail(session, payload.submitter_email)) {
      // AECI-2428: the offer counts only for its own vendor and its own address, and
      // only while live. Anything else is today's signed-in claim.
      const offer = offerToken
        ? await usableClaimOffer(db, offerToken, target.id, session)
        : undefined;
      // AECI-2428: the operator alert waits on this, so it can say the claim is
      // already approved. Settled in `finally`, so a throw never leaves it hanging.
      let settleApproval: (approved: boolean) => void = () => undefined;
      const offerApproval = new Promise<boolean>((resolve) => {
        settleApproval = resolve;
      });
      let approved = false;
      let submitted: SubmittedClaim;
      try {
        submitted = await submitClaimNow(c, db, payload, target, resolveIdentity, {
          confirmation: 'session',
          offer,
          offerApproval,
        }).catch((error: unknown) => {
          // A second submit, or a cancel or expiry that committed first, trips the
          // offer's sentinel and rolls the claim back. The page shows the offer is gone.
          if (offer && isClaimOfferGuardAbort(error)) {
            throw new ApiError(
              409,
              ApiErrorCode.INVALID_STATE_TRANSITION,
              'This invitation was already used or has ended. Nothing was sent.',
            );
          }
          throw error;
        });
        approved =
          offer && submitted.approveOnSubmit
            ? await approveOfferClaim(c, db, resolveIdentity, approval, offer, submitted.requestId)
            : false;
      } finally {
        settleApproval(approved);
      }
      const body: RequestSubmitResponse = {
        request_id: submitted.requestId,
        message: approved ? CLAIM_APPROVED_MESSAGE : CLAIM_RECEIVED_MESSAGE,
        confirmation_required: false,
        ...(offer ? { approved } : {}),
      };
      return json(body, { status: 201 });
    }

    // The payload is stored as validated. The confirm re-parses it with the same
    // schema and resolves the target again, because the listing may change in 7 days.
    const { id } = await createPendingConfirmation(c, db, {
      kind: 'claim',
      targetType: 'vendor',
      targetId: target.id,
      email: payload.submitter_email,
      payload,
      subject: {
        kind: 'claim',
        companyName: target.name,
        contextProductName: target.contextProduct?.name ?? null,
      },
    });
    const body: RequestSubmitResponse = {
      request_id: id,
      message: CLAIM_CONFIRM_MESSAGE,
      confirmation_required: true,
    };
    return json(body, { status: 201 });
  };
}

/** The `201` message of a claim a claim offer approved on submit (AECI-2428). */
export const CLAIM_APPROVED_MESSAGE =
  'Your claim is approved. You can open your company portal now.';

/** What the approval on submit needs beyond the submit's own seams. Test seams. */
export interface OfferApprovalDeps {
  sendDecisionEmail?: SendClaimDecisionEmail;
  grantCheck?: SeatGrantCheckDeps;
}

/**
 * The offer a claim may use: live, for this vendor, and for the signed-in address.
 * Undefined otherwise, which makes the claim an ordinary signed-in claim.
 */
async function usableClaimOffer(
  db: Db,
  token: string,
  vendorId: string,
  session: string | null,
): Promise<ClaimOfferRow | undefined> {
  const found = await findClaimOfferByToken(db, token);
  if (!found?.vendor || found.offer.vendorId !== vendorId) return undefined;
  if (!offerIsLive(found.offer, new Date())) return undefined;
  if (!sessionMatchesTypedEmail(session, found.offer.email)) return undefined;
  return found.offer;
}

/**
 * Approve a claim an `approve` offer sent (AECI-2428, ADR 0062). The admin Approve's
 * own code (`approveClaim`), with the offer's creator as the approver and
 * `actorType: 'system'`: every check runs, the AECI-2405 sign-in check included.
 *
 * The claim is already committed, open. Any failure leaves it that way, an ordinary
 * claim in AECi's queue: this sends the receipt the submit held back, and the §6.7
 * sweep opens its Linear issue. Returns whether the claim was approved.
 */
async function approveOfferClaim(
  c: Context<{ Bindings: Env }>,
  db: Db,
  resolveIdentity: typeof resolveClaimantIdentity,
  deps: OfferApprovalDeps,
  offer: ClaimOfferRow,
  requestId: string,
): Promise<boolean> {
  try {
    if (!offer.createdBy) throw new Error('claim offer has no creator to approve as');
    const existing = (await db.query.vendorRequests.findFirst({
      ...adminVendorRequestConfig,
      where: eq(vendorRequests.id, requestId),
    })) as RawAdminVendorRequestRow | undefined;
    if (!existing) throw new Error(`claim ${requestId} not found after commit`);
    await approveClaim(
      // The public route has no admin session. `approveClaim` reads none when it is
      // given its actor, and the sign-in check takes the same actor.
      c as unknown as Parameters<typeof approveClaim>[0],
      db,
      resolveIdentity,
      deps.sendDecisionEmail ?? (sendClaimDecisionEmail as SendClaimDecisionEmail),
      // The claim has no Linear issue (`approveOnSubmit`), so there is nothing to close.
      noopPushRequestResolution,
      deps.grantCheck ?? {},
      {
        existing,
        reason: offer.label
          ? `Approved on submit by claim offer ${offer.id} (label ${offer.label}).`
          : `Approved on submit by claim offer ${offer.id}.`,
        actorId: offer.createdBy,
        actorType: 'system',
        grantPath: 'claim_offer',
      },
    );
    return true;
  } catch (error) {
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level: 'warn',
      message: `claim offer ${offer.id}: approval on submit failed, claim ${requestId} left open`,
      error: error instanceof Error ? error.message : String(error),
      source: 'claim-offer',
    });
    // The claim is committed. A failed read here must not turn the 201 into a 500.
    await sendOfferFallbackReceipt(c, db, offer, requestId).catch(() => undefined);
    return false;
  }
}

/** The receipt an offer claim gets when its approval on submit failed (AECI-2428). */
async function sendOfferFallbackReceipt(
  c: Context<{ Bindings: Env }>,
  db: Db,
  offer: ClaimOfferRow,
  requestId: string,
): Promise<void> {
  const companyName = await db.query.vendors
    .findFirst({ columns: { companyName: true }, where: eq(vendors.id, offer.vendorId) })
    .then((v) => v?.companyName ?? '');
  const claimant = await db.query.vendorRequests.findFirst({
    columns: { submitterEmail: true, routedToOwnersAt: true },
    where: eq(vendorRequests.id, requestId),
  });
  if (claimant) {
    c.executionCtx.waitUntil(
      sendClaimReceivedEmail(c, {
        to: claimant.submitterEmail,
        subject: {
          kind: 'claim',
          requestId,
          companyName,
          contextProductName: null,
          routedToOwnersAt: claimant.routedToOwnersAt,
        },
      }).then(() => undefined),
    );
  }
}

// ─── GET /api/requests/claim-target/:type/:slug (AECI-1368) ──────────────────

/**
 * The company a claim on `(type, slug)` would be stored against, and whether it has
 * an unbanned owner seat (`has_seats`), so the claim form can tell the claimant
 * before submit that the company's team decides first
 * (`STAGE_2_VENDOR_PORTAL_SPEC.md` §8.1a and §11a.10).
 *
 * It resolves through `resolveClaimTarget`, the same function the submit uses, so
 * the two cannot disagree about the company, and a slug the submit would 404 is a
 * 404 here. `has_seats` is `vendorHasOwnerSeat`, the predicate the submit routes on. The
 * submit also needs `routed_notice_shown` from the form (AECI-1972), so a form that
 * never got this answer sends a claim that is not routed.
 *
 * Public and read-only. `json()` sets `private, no-store`: the answer changes the
 * moment a seat is granted, so no layer may cache it. No `rateLimit()`, because reads
 * are never rate-limited (`waf-rate-limits.md` §6). Zone Rule A matches POST only, so
 * it does not apply to this GET either.
 */
export function createClaimTargetHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const type = RequestTargetTypeSchema.safeParse(c.req.param('type'));
    const slug = c.req.param('slug') ?? '';
    // An unknown type is a 404 like an unknown slug: there is nothing to claim there.
    if (!type.success || slug.length === 0) {
      throw notFoundError('product', { slug });
    }
    const { db } = dbFor(c.env);
    const target = await resolveClaimTarget(db, type.data, slug);
    const body: ClaimTargetResponse = {
      vendor_id: target.id,
      has_seats: await vendorHasOwnerSeat(db, target.id),
    };
    validateResponseInDev(c.env, () => ClaimTargetResponseSchema.parse(body));
    return json(body);
  };
}
