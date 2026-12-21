/**
 * Make a claim offer (AECI-2428, ADR 0062, `API_CONTRACTS.md` §6.16), shared by every
 * channel that makes one (AECI-2574).
 *
 * Two callers: the admin form's route (`POST /api/admin/vendors/:id/claim-offers`) and
 * the admin MCP server's `create_claim_offer` tool (`lib/admin-mcp/`). Each parses its
 * own input and names its actor and its audit source. The rules, the batch and the
 * forward live here, so neither channel can skip one (the shared-function rule recorded
 * on AECI-2337, `docs/CODE_REVIEW_CHECKLIST.md` "Authorization model").
 *
 * Refuses, writing nothing:
 *  - an unknown vendor (`404 NOT_FOUND`);
 *  - a vendor with a parent company, unless `parent_ack` (`422`);
 *  - an address that holds a seat on another vendor, or a staff account
 *    (`409 GRANT_CONFLICT`, the AECI-1420 check the claim would fail anyway);
 *  - an address that opted out, unless basis `contacted` with a note (`409`);
 *  - a second live offer for the address at this vendor (`409 CLAIM_OFFER_EXISTS`).
 *
 * The caller must already have proved the actor is an admin. This function does not.
 */

import { ApiErrorCode, type CreateClaimOffer, type CreateClaimOfferResponse } from '@aeci/shared';
import { eq } from 'drizzle-orm';

import type { Db } from '../db/client';
import { vendors } from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { type BatchTuple } from './audit';
import {
  claimOfferLink,
  createClaimOfferStatements,
  isClaimOfferGuardAbort,
  newClaimOfferToken,
  toAdminClaimOffer,
} from './claim-offers';
import { checkClaimAccount, resolveClaimantIdentity } from './claimant-identity';
import { findEmailOptOuts } from './email-opt-outs';
import { forwardAuditBatch, type ForwardContext } from './moderation-forward';
import { runBatch } from '../db/batch';

export interface CreateClaimOfferOptions {
  vendorId: string;
  /** The admin making the offer. Stored as `created_by` and named on the audit row. */
  actorId: string;
  /** The audit source: `admin-claim-offers` (the form) or `admin-mcp`. */
  source: string;
  /** The site origin the link is built on, with no trailing slash. */
  siteOrigin: string;
  /** Where the post-commit audit forward is scheduled. */
  forward: ForwardContext;
  now?: Date;
  resolveIdentity?: typeof resolveClaimantIdentity;
}

/** The vendor's id, name and parent fields, or `404 NOT_FOUND`. */
export async function loadClaimOfferVendor(db: Db, vendorId: string) {
  const vendor = await db.query.vendors.findFirst({
    columns: { id: true, companyName: true, parentCompany: true, ownershipType: true },
    where: eq(vendors.id, vendorId),
  });
  if (!vendor) throw notFoundError('vendor', { id: vendorId });
  return vendor;
}

/** True when the vendor records a parent: the free-text parent, or `subsidiary`. */
export function vendorHasParent(vendor: {
  parentCompany: string | null;
  ownershipType: string | null;
}): boolean {
  return !!vendor.parentCompany?.trim() || vendor.ownershipType === 'subsidiary';
}

function optedOutError(sources: readonly string[]): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.CLAIM_OFFER_OPTED_OUT,
    'This address opted out of our email. Make an offer only if they asked to claim, with basis "They contacted us first" and a note.',
    { details: { sources } },
  );
}

/** Make the offer. Returns the answer the admin route sends, link included. */
export async function createClaimOffer(
  db: Db,
  env: Env,
  payload: CreateClaimOffer,
  opts: CreateClaimOfferOptions,
): Promise<CreateClaimOfferResponse> {
  const { vendorId } = opts;
  const vendor = await loadClaimOfferVendor(db, vendorId);

  if (vendorHasParent(vendor) && payload.parent_ack !== true) {
    throw new ApiError(
      422,
      ApiErrorCode.CLAIM_OFFER_PARENT_UNACKNOWLEDGED,
      'This company has a parent company. Confirm you checked who should claim it.',
      { field: 'parent_ack' },
    );
  }

  const account = await checkClaimAccount(
    db,
    env,
    { email: payload.email, vendorId },
    opts.resolveIdentity ?? resolveClaimantIdentity,
  );
  // Chris's outreach rule 2: an address that opted out gets no offer, unless the
  // person wrote to us asking to claim, said here in a note.
  const optedOut = await findEmailOptOuts(
    db,
    payload.email,
    account.outcome === 'clear' ? (account.userId ?? null) : null,
  );
  const overrideNote = payload.opt_out_override_note?.trim() || null;
  if (optedOut.length > 0 && (overrideNote === null || payload.basis !== 'contacted')) {
    throw optedOutError(optedOut);
  }

  if (account.outcome === 'conflict') {
    throw new ApiError(
      409,
      ApiErrorCode.GRANT_CONFLICT,
      account.conflict === 'already_admin'
        ? 'This address is a staff account. It cannot claim a company.'
        : 'This address already holds a seat on another company.',
      { details: { reason: account.conflict } },
    );
  }

  const now = opts.now ?? new Date();
  const { token, tokenHash } = await newClaimOfferToken();
  const built = createClaimOfferStatements(db, {
    id: crypto.randomUUID(),
    vendorId,
    email: payload.email,
    mode: payload.mode,
    label: payload.label ? payload.label : null,
    basis: payload.basis,
    // Kept only when it was needed.
    optOutOverrideNote: optedOut.length > 0 ? overrideNote : null,
    tokenHash,
    createdBy: opts.actorId,
    now,
    source: opts.source,
  });
  try {
    await runBatch(db, built.stmts as BatchTuple);
  } catch (error) {
    if (isClaimOfferGuardAbort(error)) {
      // Two sentinels share the abort. An opt-out recorded since the check is one.
      const late = await findEmailOptOuts(db, payload.email, null);
      if (late.length > 0 && optedOut.length === 0) throw optedOutError(late);
      throw new ApiError(
        409,
        ApiErrorCode.CLAIM_OFFER_EXISTS,
        'This address already has a live offer for this company. Cancel it first.',
      );
    }
    throw error;
  }
  forwardAuditBatch(opts.forward, [built.auditEntry], [], opts.source);

  return {
    offer: toAdminClaimOffer(built.row, null, now),
    link: claimOfferLink(opts.siteOrigin, token),
  };
}
