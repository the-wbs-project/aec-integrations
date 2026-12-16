/**
 * Claim offers (AECI-2428, ADR 0062, `API_CONTRACTS.md` §6.16).
 *
 * Admin, behind `requireAdmin()` (`rateLimit('write')` on the writes):
 *
 *   GET   /api/admin/vendors/:id/claim-offers — the vendor's offers and counts per label.
 *   POST  /api/admin/vendors/:id/claim-offers — make an offer. Returns the link once.
 *   PATCH /api/admin/claim-offers/:id         — cancel an offer.
 *
 * Public, `rateLimit('token', { by: 'ip' })`, called by `/claims/offer` from the browser:
 *
 *   POST /api/claim-offers/peek  — what the page shows. Stamps `opened_at`, and
 *                                  `signed_in_at` when the session is the offered address.
 *   POST /api/claim-offers/start — the button. Stamps `started_at`.
 *
 * The token travels in the body, never in an API URL. A public answer names the vendor
 * and whether the session matches, never the offered address.
 *
 * The claim itself goes through `POST /api/requests/claim` with `offer_token`
 * (`routes/requests.ts`). Nothing here writes a claim, a seat or a cacheable page, so
 * nothing here purges.
 */

import {
  AdminClaimOffersResponseSchema,
  ApiErrorCode,
  ClaimOfferPeekResponseSchema,
  ClaimOfferTokenSchema,
  CreateClaimOfferResponseSchema,
  CreateClaimOfferSchema,
  CreateEmailOptOutResponseSchema,
  CreateEmailOptOutSchema,
  EraseClaimInvitationDataResponseSchema,
  EraseClaimInvitationDataSchema,
  UpdateClaimOfferResponseSchema,
  UpdateClaimOfferSchema,
  claimOfferState,
  type AdminClaimOffersResponse,
  type ClaimOfferLabelCounts,
  type ClaimOfferPeekResponse,
  type CreateClaimOfferResponse,
  type CreateEmailOptOutResponse,
  type EraseClaimInvitationDataResponse,
  type UpdateClaimOfferResponse,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import { desc, eq, inArray } from 'drizzle-orm';
import type { Context } from 'hono';
import type { ZodType } from 'zod';

import { getDb } from '../db/client';
import { claimOffers, emailOptOuts, vendorRequests, vendors } from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { type BatchTuple } from '../lib/audit';
import type { AuthzVariables } from '../lib/authz';
import {
  CLAIM_OFFER_ADMIN_SOURCE,
  cancelClaimOfferStatements,
  claimOfferLink,
  createClaimOfferStatements,
  findClaimOfferByToken,
  isClaimOfferGuardAbort,
  newClaimOfferToken,
  offerIsLive,
  offerStamps,
  stampClaimOffer,
  toAdminClaimOffer,
} from '../lib/claim-offers';
import { checkClaimAccount, resolveClaimantIdentity } from '../lib/claimant-identity';
import {
  EMAIL_OPT_OUT_SOURCE,
  createEmailOptOutStatements,
  eraseClaimInvitationDataStatements,
  findEmailOptOuts,
} from '../lib/email-opt-outs';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { forwardAuditBatch } from '../lib/moderation-forward';
import { vendorHasOwnerSeat } from '../lib/owner-seat';
import {
  sessionMatchesTypedEmail,
  verifiedSessionEmail,
  type SessionEmailResolver,
} from '../lib/session-email';

type AdminContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;
type PublicContext = Context<{ Bindings: Env }>;

async function parseJsonBody<T, E extends { Bindings: Env }>(
  c: Context<E>,
  schema: ZodType<T>,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, 'MALFORMED_REQUEST', 'Request body is not valid JSON');
  }
  return schema.parse(raw);
}

/** The site origin the link is built on. The request's own origin when the env var is
 *  unset (local dev), which is the SSR Worker's host behind the service binding. */
function siteOrigin<E extends { Bindings: Env }>(c: Context<E>): string {
  const configured = c.env.PUBLIC_SITE_URL?.trim();
  return configured ? configured.replace(/\/$/, '') : new URL(c.req.url).origin;
}

/** The vendor's offers, newest first, with each linked claim's status. */
async function listOffers(
  db: ReturnType<DbFactory>['db'],
  vendorId: string,
  now: Date,
): Promise<{ offers: AdminClaimOffersResponse['offers']; byLabel: ClaimOfferLabelCounts[] }> {
  const rows = await db
    .select()
    .from(claimOffers)
    .where(eq(claimOffers.vendorId, vendorId))
    .orderBy(desc(claimOffers.createdAt), desc(claimOffers.id));
  const claimIds = rows.map((r) => r.claimRequestId).filter((id): id is string => !!id);
  const statuses = new Map<string, string>();
  // In chunks: D1 caps a statement at 100 bound parameters.
  for (let i = 0; i < claimIds.length; i += 90) {
    const claims = await db
      .select({ id: vendorRequests.id, status: vendorRequests.status })
      .from(vendorRequests)
      .where(inArray(vendorRequests.id, claimIds.slice(i, i + 90)));
    for (const claim of claims) statuses.set(claim.id, claim.status);
  }
  const offers = rows.map((r) =>
    toAdminClaimOffer(r, r.claimRequestId ? (statuses.get(r.claimRequestId) ?? null) : null, now),
  );

  // Counts per label. A step counts when the offer reached it, whatever came after.
  const counts = new Map<string | null, ClaimOfferLabelCounts>();
  for (const r of rows) {
    const entry = counts.get(r.label) ?? {
      label: r.label,
      offers: 0,
      started: 0,
      signed_in: 0,
      claimed: 0,
    };
    entry.offers += 1;
    if (r.startedAt) entry.started += 1;
    if (r.signedInAt) entry.signed_in += 1;
    if (r.claimedAt) entry.claimed += 1;
    counts.set(r.label, entry);
  }
  const byLabel = [...counts.values()].sort((a, b) =>
    a.label === null ? 1 : b.label === null ? -1 : compareText(a.label, b.label),
  );
  return { offers, byLabel };
}

async function loadVendor(db: ReturnType<DbFactory>['db'], vendorId: string) {
  const vendor = await db.query.vendors.findFirst({
    columns: { id: true, companyName: true, parentCompany: true, ownershipType: true },
    where: eq(vendors.id, vendorId),
  });
  if (!vendor) throw notFoundError('vendor', { id: vendorId });
  return vendor;
}

/** True when the vendor records a parent: the free-text parent, or `subsidiary`. */
function hasParent(vendor: { parentCompany: string | null; ownershipType: string | null }) {
  return !!vendor.parentCompany?.trim() || vendor.ownershipType === 'subsidiary';
}

// ─── Admin ───────────────────────────────────────────────────────────────────

/** `GET /api/admin/vendors/:id/claim-offers`. */
export function createAdminClaimOffersListHandler(
  dbFor: DbFactory = getDb,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const vendorId = c.req.param('id') ?? '';
    const { db } = dbFor(c.env);
    const vendor = await loadVendor(db, vendorId);
    const now = new Date();
    const [{ offers, byLabel }, hasOwner] = await Promise.all([
      listOffers(db, vendorId, now),
      vendorHasOwnerSeat(db, vendorId),
    ]);
    const body: AdminClaimOffersResponse = {
      offers,
      by_label: byLabel,
      parent_company: hasParent(vendor)
        ? vendor.parentCompany?.trim() || vendor.ownershipType
        : null,
      has_owner: hasOwner,
    };
    validateResponseInDev(c.env, () => AdminClaimOffersResponseSchema.parse(body));
    return json(body);
  };
}

/**
 * `POST /api/admin/vendors/:id/claim-offers`. Refuses, writing nothing:
 *  - an address that already holds a seat on another vendor, or a staff account
 *    (`409 GRANT_CONFLICT`, the AECI-1420 check the claim would fail anyway);
 *  - a vendor with a parent company, unless `parent_ack` (`422`);
 *  - a second live offer for the address at this vendor (`409 CLAIM_OFFER_EXISTS`).
 */
export function createCreateClaimOfferHandler(
  dbFor: DbFactory = getDb,
  resolveIdentity: typeof resolveClaimantIdentity = resolveClaimantIdentity,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const vendorId = c.req.param('id') ?? '';
    const payload = await parseJsonBody(c, CreateClaimOfferSchema);
    const { db } = writeDb(c, dbFor);
    const vendor = await loadVendor(db, vendorId);

    if (hasParent(vendor) && payload.parent_ack !== true) {
      throw new ApiError(
        422,
        ApiErrorCode.CLAIM_OFFER_PARENT_UNACKNOWLEDGED,
        'This company has a parent company. Confirm you checked who should claim it.',
        { field: 'parent_ack' },
      );
    }

    const account = await checkClaimAccount(
      db,
      c.env,
      { email: payload.email, vendorId },
      resolveIdentity,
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

    const now = new Date();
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
      createdBy: c.get('auth').userId,
      now,
    });
    try {
      await db.batch(built.stmts as BatchTuple);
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
    forwardAuditBatch(c, [built.auditEntry], [], CLAIM_OFFER_ADMIN_SOURCE);

    const body: CreateClaimOfferResponse = {
      offer: toAdminClaimOffer(built.row, null, now),
      link: claimOfferLink(siteOrigin(c), token),
    };
    validateResponseInDev(c.env, () => CreateClaimOfferResponseSchema.parse(body));
    return json(body, { status: 201 });
  };
}

/** `PATCH /api/admin/claim-offers/:id` — cancel. Only a live offer can be cancelled. */
export function createUpdateClaimOfferHandler(
  dbFor: DbFactory = getDb,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const id = c.req.param('id') ?? '';
    await parseJsonBody(c, UpdateClaimOfferSchema);
    const { db } = writeDb(c, dbFor);
    const offer = await db.query.claimOffers.findFirst({ where: eq(claimOffers.id, id) });
    if (!offer) throw notFoundError('claim_offer', { id });

    const now = new Date();
    const notLive = () =>
      new ApiError(
        422,
        ApiErrorCode.INVALID_STATE_TRANSITION,
        `This offer is ${claimOfferState(offerStamps(offer), now)}. Only a live offer can be cancelled.`,
      );
    if (!offerIsLive(offer, now)) throw notLive();

    const built = cancelClaimOfferStatements(db, { offer, actorId: c.get('auth').userId, now });
    try {
      await db.batch(built.stmts as BatchTuple);
    } catch (error) {
      // The offer was claimed, cancelled or expired between the read and the batch.
      if (isClaimOfferGuardAbort(error)) throw notLive();
      throw error;
    }
    forwardAuditBatch(c, [built.auditEntry], [], CLAIM_OFFER_ADMIN_SOURCE);

    const after = { ...offer, cancelledAt: now.toISOString(), cancelledBy: c.get('auth').userId };
    const body: UpdateClaimOfferResponse = { offer: toAdminClaimOffer(after, null, now) };
    validateResponseInDev(c.env, () => UpdateClaimOfferResponseSchema.parse(body));
    return json(body);
  };
}

function optedOutError(sources: readonly string[]): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.CLAIM_OFFER_OPTED_OUT,
    'This address opted out of our email. Make an offer only if they asked to claim, with basis "They contacted us first" and a note.',
    { details: { sources } },
  );
}

/**
 * `POST /api/admin/email-opt-outs` (AECI-2428, Chris's outreach rule 2): record that an
 * address asked us not to email it again, most often a "no" reply to an invitation.
 * With `claim_offer_id`, that offer is cancelled in the same batch when still live.
 * An address already listed answers `created: false` and writes nothing new.
 */
export function createEmailOptOutHandler(
  dbFor: DbFactory = getDb,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const payload = await parseJsonBody(c, CreateEmailOptOutSchema);
    const { db } = writeDb(c, dbFor);
    const now = new Date();
    const offer = payload.claim_offer_id
      ? await db.query.claimOffers.findFirst({
          where: eq(claimOffers.id, payload.claim_offer_id),
        })
      : undefined;
    if (payload.claim_offer_id && (!offer || offer.email !== payload.email)) {
      throw notFoundError('claim_offer', { id: payload.claim_offer_id });
    }
    const liveOffer = offer && offerIsLive(offer, now) ? offer : null;
    const existing = await db.query.emailOptOuts.findFirst({
      columns: { id: true },
      where: eq(emailOptOuts.email, payload.email),
    });
    if (existing && !liveOffer) {
      const body: CreateEmailOptOutResponse = { created: false, offer_cancelled: false };
      return json(body);
    }
    const actorId = c.get('auth').userId;
    const built = existing
      ? (() => {
          const cancel = cancelClaimOfferStatements(db, { offer: liveOffer!, actorId, now });
          return { stmts: cancel.stmts, auditEntries: [cancel.auditEntry] };
        })()
      : createEmailOptOutStatements(db, {
          email: payload.email,
          note: payload.note,
          claimOfferId: payload.claim_offer_id ?? null,
          liveOffer,
          actorId,
          now,
        });
    try {
      await db.batch(built.stmts as BatchTuple);
    } catch (error) {
      // The offer was claimed, cancelled or expired between the read and the batch.
      if (isClaimOfferGuardAbort(error)) {
        throw new ApiError(
          409,
          ApiErrorCode.INVALID_STATE_TRANSITION,
          'The offer changed while you were recording the opt-out. Nothing was saved. Reload and try again.',
        );
      }
      throw error;
    }
    forwardAuditBatch(c, built.auditEntries, [], EMAIL_OPT_OUT_SOURCE);
    const body: CreateEmailOptOutResponse = {
      created: !existing,
      offer_cancelled: liveOffer !== null,
    };
    validateResponseInDev(c.env, () => CreateEmailOptOutResponseSchema.parse(body));
    return json(body, { status: 201 });
  };
}

/**
 * `POST /api/admin/claim-offers/erase` (AECI-2428): a person asked us by email to delete
 * their data. Deletes every claim offer for the address, at every company, and its
 * opt-out, with one audit row that holds the counts and no address. The account
 * erasure covers people with an account. This covers people with none
 * (`docs/runbooks/account-requests.md`).
 */
export function createEraseClaimInvitationDataHandler(
  dbFor: DbFactory = getDb,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const payload = await parseJsonBody(c, EraseClaimInvitationDataSchema);
    const { db } = writeDb(c, dbFor);
    const offers = await db
      .select({ id: claimOffers.id })
      .from(claimOffers)
      .where(eq(claimOffers.email, payload.email));
    const optOut = await db.query.emailOptOuts.findFirst({
      columns: { id: true },
      where: eq(emailOptOuts.email, payload.email),
    });
    const body: EraseClaimInvitationDataResponse = {
      offers_deleted: offers.length,
      opt_out_deleted: optOut !== undefined,
    };
    if (offers.length === 0 && !optOut) return json(body);
    const built = eraseClaimInvitationDataStatements(db, {
      email: payload.email,
      offers: offers.length,
      optOut: optOut !== undefined,
      actorId: c.get('auth').userId,
    });
    await db.batch(built.stmts as BatchTuple);
    forwardAuditBatch(c, [built.auditEntry], [], EMAIL_OPT_OUT_SOURCE);
    validateResponseInDev(c.env, () => EraseClaimInvitationDataResponseSchema.parse(body));
    return json(body);
  };
}

// ─── Public ──────────────────────────────────────────────────────────────────

/**
 * `POST /api/claim-offers/peek` and `/start`. Both answer the same shape. `peek`
 * stamps `opened_at` (and `signed_in_at` on a matching session). `start` stamps
 * `started_at`. A dead offer is a 200 with `status: 'dead'`, never an error, so the
 * page can send the visitor to the vendor's normal claim page. An unknown token is
 * dead with no vendor.
 */
export function createClaimOfferPeekHandler(
  kind: 'peek' | 'start',
  dbFor: DbFactory = getDb,
  sessionEmail: SessionEmailResolver = verifiedSessionEmail,
): (c: PublicContext) => Promise<Response> {
  return async (c) => {
    const { token } = await parseJsonBody(c, ClaimOfferTokenSchema);
    const { db } = writeDb(c, dbFor);
    const now = new Date();
    const found = await findClaimOfferByToken(db, token);

    let body: ClaimOfferPeekResponse;
    if (!found || !found.vendor) {
      body = { status: 'dead', vendor: null };
    } else if (!offerIsLive(found.offer, now)) {
      body = { status: 'dead', vendor: { name: found.vendor.name, slug: found.vendor.slug } };
    } else {
      const session = await sessionEmail(c);
      const match =
        session === null ? undefined : sessionMatchesTypedEmail(session, found.offer.email);
      // Telemetry stamps, best-effort: a failed stamp never fails the page.
      const stamps: Promise<void>[] = [
        stampClaimOffer(db, found.offer.id, kind === 'peek' ? 'opened' : 'started', now),
      ];
      if (match === true) stamps.push(stampClaimOffer(db, found.offer.id, 'signed_in', now));
      await Promise.all(stamps).catch((error: unknown) => {
        console.warn('claim-offers: stamp failed', error instanceof Error ? error.message : error);
      });
      body = {
        status: 'live',
        vendor: { name: found.vendor.name, slug: found.vendor.slug },
        ...(match === undefined ? {} : { signed_in_match: match }),
      };
    }
    validateResponseInDev(c.env, () => ClaimOfferPeekResponseSchema.parse(body));
    return json(body);
  };
}
