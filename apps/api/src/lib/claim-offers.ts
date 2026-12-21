/**
 * Claim offers (AECI-2428, ADR 0062, `DATABASE_SCHEMA.md` §8.1d).
 *
 * An admin makes an offer for one email address at one vendor and pastes its link into
 * an invitation email. The page behind the link (`/claims/offer`) names the vendor and
 * has one button. The button asks the visitor to sign in as the offered address. The
 * claim they then send skips the emailed confirm link, and with `mode = 'approve'` it is
 * approved on submit (`routes/requests.ts`).
 *
 * This module holds what the admin routes, the public routes and the claim submit share:
 * the token, the lookups, the guarded statements and the retention prune.
 *
 * **What the audit rows carry.** They are forwarded to PostHog, so they carry the
 * vendor, the mode and the label, never the email, the token or its hash.
 */

import {
  CLAIM_OFFER_DAYS,
  CLAIM_OFFER_RETENTION_DAYS,
  claimOfferLive,
  claimOfferState,
  type AdminClaimOffer,
  type ClaimOfferBasis,
  type ClaimOfferMode,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { claimOffers, emailOptOuts, vendors } from '../db/schema';
import { auditInsert, type BatchStmt, type BatchTuple } from './audit';
import { ONE_ROW } from './integration-claims';
import { confirmationTokenHash, newConfirmationToken } from './request-confirmations';
import { runBatch } from '../db/batch';

export const CLAIM_OFFER_ENTITY_TYPE = 'claim_offer';
export const CLAIM_OFFER_CREATED_ACTION = 'claim_offer.created';
export const CLAIM_OFFER_CANCELLED_ACTION = 'claim_offer.cancelled';
export const CLAIM_OFFER_CLAIMED_ACTION = 'claim_offer.claimed';
export const CLAIM_OFFER_PRUNED_ACTION = 'claim_offer.pruned';

/** `metadata.source` on the admin routes' forwards. */
export const CLAIM_OFFER_ADMIN_SOURCE = 'admin-claim-offers';
/** The audit source of an offer made through the admin MCP server (AECI-2574). */
export const CLAIM_OFFER_MCP_SOURCE = 'admin-mcp';
/** `metadata.source` on the prune's audit row. */
export const CLAIM_OFFER_PRUNE_SOURCE = 'claim-offer-prune';

/** Most rows one prune run deletes. The next daily run continues. */
export const CLAIM_OFFER_PRUNE_CAP = 500;

/** The `json()` token the two sentinels raise. */
const CLAIM_OFFER_SENTINEL_TOKEN = 'claim-offer-guard';

const DAY_MS = 86_400_000;

export type ClaimOfferRow = typeof claimOffers.$inferSelect;

/** A fresh link token and its stored hash. The token is returned to the admin once. */
export async function newClaimOfferToken(): Promise<{ token: string; tokenHash: string }> {
  const token = newConfirmationToken();
  return { token, tokenHash: await confirmationTokenHash(token) };
}

/** `created_at` plus {@link CLAIM_OFFER_DAYS}. */
export function claimOfferExpiresAt(now: Date): string {
  return new Date(now.getTime() + CLAIM_OFFER_DAYS * DAY_MS).toISOString();
}

/** The link the admin copies. The token rides `?token=`, the one parameter the
 *  PostHog sanitizer strips (`posthog-url-sanitizer.ts`). */
export function claimOfferLink(siteOrigin: string, token: string): string {
  const url = new URL('/claims/offer', siteOrigin);
  url.searchParams.set('token', token);
  return url.toString();
}

/** The row's stamps, in the shape `claimOfferState` reads. */
export function offerStamps(o: ClaimOfferRow) {
  return {
    expiresAt: o.expiresAt,
    openedAt: o.openedAt,
    startedAt: o.startedAt,
    signedInAt: o.signedInAt,
    claimedAt: o.claimedAt,
    cancelledAt: o.cancelledAt,
  };
}

/** A row as admin sees it. `claimStatus` is the linked claim's status, or null. */
export function toAdminClaimOffer(
  o: ClaimOfferRow,
  claimStatus: string | null,
  now: Date,
): AdminClaimOffer {
  return {
    id: o.id,
    vendor_id: o.vendorId,
    email: o.email,
    mode: o.mode as ClaimOfferMode,
    label: o.label,
    basis: o.basis as ClaimOfferBasis,
    opt_out_override_note: o.optOutOverrideNote,
    state: claimOfferState(offerStamps(o), now),
    created_by: o.createdBy,
    created_at: o.createdAt,
    expires_at: o.expiresAt,
    opened_at: o.openedAt,
    started_at: o.startedAt,
    signed_in_at: o.signedInAt,
    claimed_at: o.claimedAt,
    cancelled_at: o.cancelledAt,
    claim_request_id: o.claimRequestId,
    claim_status: claimStatus,
  };
}

/** SQL for "this offer can still be used", at `nowIso`. */
function liveWhere(nowIso: string) {
  return and(
    isNull(claimOffers.cancelledAt),
    isNull(claimOffers.claimedAt),
    gt(claimOffers.expiresAt, nowIso),
  );
}

/** The offer a token names, with its vendor, or undefined. A vendor deleted under the
 *  offer leaves `vendor` null, which every caller treats as dead. */
export async function findClaimOfferByToken(
  db: Db,
  token: string,
): Promise<
  { offer: ClaimOfferRow; vendor: { id: string; name: string; slug: string } | null } | undefined
> {
  const tokenHash = await confirmationTokenHash(token);
  const offer = await db.query.claimOffers.findFirst({
    where: eq(claimOffers.tokenHash, tokenHash),
  });
  if (!offer) return undefined;
  const vendor = await db.query.vendors.findFirst({
    columns: { id: true, companyName: true, slug: true },
    where: eq(vendors.id, offer.vendorId),
  });
  return {
    offer,
    vendor: vendor ? { id: vendor.id, name: vendor.companyName, slug: vendor.slug } : null,
  };
}

/** True when the offer can be used now. */
export function offerIsLive(offer: ClaimOfferRow, now: Date): boolean {
  return claimOfferLive(offerStamps(offer), now);
}

/** The three funnel stamps. Telemetry, not domain state: no audit row (ADR 0022). */
export type ClaimOfferStamp = 'opened' | 'started' | 'signed_in';

/**
 * Set one funnel stamp the first time only, and only on a live offer. A guarded UPDATE,
 * so a second visit and a race both change nothing.
 */
export async function stampClaimOffer(
  db: Db,
  offerId: string,
  stamp: ClaimOfferStamp,
  now: Date,
): Promise<void> {
  const nowIso = now.toISOString();
  const column =
    stamp === 'opened'
      ? claimOffers.openedAt
      : stamp === 'started'
        ? claimOffers.startedAt
        : claimOffers.signedInAt;
  const set =
    stamp === 'opened'
      ? { openedAt: nowIso }
      : stamp === 'started'
        ? { startedAt: nowIso }
        : { signedInAt: nowIso };
  await db
    .update(claimOffers)
    .set(set)
    .where(and(eq(claimOffers.id, offerId), isNull(column), liveWhere(nowIso)));
}

/** True for the error the offer sentinels raise, in D1 or SQLite. Any `json()`
 *  sentinel raises "malformed JSON", so a batch with another one re-reads to know. */
export function isClaimOfferGuardAbort(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const text = String((current as { message?: unknown }).message ?? current);
    if (/malformed JSON/i.test(text) || text.includes(CLAIM_OFFER_SENTINEL_TOKEN)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// ─── Create and cancel ──────────────────────────────────────────────────────

export interface CreateClaimOfferParams {
  id: string;
  vendorId: string;
  email: string;
  mode: ClaimOfferMode;
  label: string | null;
  basis: ClaimOfferBasis;
  /** Set only when the address had opted out and the person asked to claim. */
  optOutOverrideNote: string | null;
  tokenHash: string;
  createdBy: string;
  now: Date;
  /** The channel, written to the audit row's metadata. Defaults to the admin form. */
  source?: string;
}

/**
 * The create batch: a sentinel that aborts when a live offer for the same address at
 * the same vendor exists, the insert, and the `claim_offer.created` audit row. "Live"
 * depends on the clock, so no index can hold the rule.
 */
export function createClaimOfferStatements(
  db: Db,
  p: CreateClaimOfferParams,
): { stmts: BatchStmt[]; auditEntry: AuditLogEntry; row: ClaimOfferRow } {
  const nowIso = p.now.toISOString();
  const row: ClaimOfferRow = {
    id: p.id,
    vendorId: p.vendorId,
    email: p.email.trim().toLowerCase(),
    tokenHash: p.tokenHash,
    mode: p.mode,
    label: p.label,
    basis: p.basis,
    optOutOverrideNote: p.optOutOverrideNote,
    createdBy: p.createdBy,
    createdAt: nowIso,
    expiresAt: claimOfferExpiresAt(p.now),
    openedAt: null,
    startedAt: null,
    signedInAt: null,
    claimedAt: null,
    claimRequestId: null,
    cancelledAt: null,
    cancelledBy: null,
  };
  const auditEntry: AuditLogEntry = {
    actorId: p.createdBy,
    actorType: 'admin',
    action: CLAIM_OFFER_CREATED_ACTION,
    entityType: CLAIM_OFFER_ENTITY_TYPE,
    entityId: p.id,
    vendorId: p.vendorId,
    afterState: { mode: p.mode, label: p.label, basis: p.basis, expires_at: row.expiresAt },
    metadata: {
      source: p.source ?? CLAIM_OFFER_ADMIN_SOURCE,
      mode: p.mode,
      label: p.label,
      basis: p.basis,
      // The note itself stays on the offer row, which erasure deletes.
      opt_out_override: p.optOutOverrideNote !== null,
    },
  };
  const guard = db
    .select({
      guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${claimOffers}
          WHERE ${claimOffers.vendorId} = ${p.vendorId}
            AND ${claimOffers.email} = ${row.email}
            AND ${claimOffers.cancelledAt} IS NULL
            AND ${claimOffers.claimedAt} IS NULL
            AND ${claimOffers.expiresAt} > ${nowIso})
        THEN json(${CLAIM_OFFER_SENTINEL_TOKEN}) END`,
    })
    .from(ONE_ROW);
  // An opt-out recorded after the handler's check, before this batch, aborts it too.
  // Skipped when the operator overrode an opt-out.
  const optOutGuard =
    p.optOutOverrideNote === null
      ? db
          .select({
            guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${emailOptOuts}
                WHERE ${emailOptOuts.email} = ${row.email})
              THEN json(${CLAIM_OFFER_SENTINEL_TOKEN}) END`,
          })
          .from(ONE_ROW)
      : null;
  return {
    stmts: [
      guard,
      ...(optOutGuard ? [optOutGuard] : []),
      db.insert(claimOffers).values(row),
      auditInsert(db, auditEntry),
    ],
    auditEntry,
    row,
  };
}

/** The live offer for this address at this vendor, if any. */
export async function findLiveClaimOffer(
  db: Db,
  vendorId: string,
  email: string,
  now: Date,
): Promise<ClaimOfferRow | undefined> {
  return db.query.claimOffers.findFirst({
    where: and(
      eq(claimOffers.vendorId, vendorId),
      eq(claimOffers.email, email.trim().toLowerCase()),
      liveWhere(now.toISOString()),
    ),
  });
}

/** The cancel: a guarded UPDATE (only a live offer) and its audit row. The caller
 *  checks the offer is live first; a race leaves the UPDATE a no-op, so the route
 *  re-reads and reports what it found. */
export function cancelClaimOfferStatements(
  db: Db,
  p: { offer: ClaimOfferRow; actorId: string; now: Date },
): { stmts: BatchStmt[]; auditEntry: AuditLogEntry } {
  const nowIso = p.now.toISOString();
  const auditEntry: AuditLogEntry = {
    actorId: p.actorId,
    actorType: 'admin',
    action: CLAIM_OFFER_CANCELLED_ACTION,
    entityType: CLAIM_OFFER_ENTITY_TYPE,
    entityId: p.offer.id,
    vendorId: p.offer.vendorId,
    beforeState: { cancelled_at: null },
    afterState: { cancelled_at: nowIso },
    metadata: { source: CLAIM_OFFER_ADMIN_SOURCE, mode: p.offer.mode, label: p.offer.label },
  };
  const guard = db
    .select({
      guard: sql`CASE WHEN NOT EXISTS (SELECT 1 FROM ${claimOffers}
          WHERE ${claimOffers.id} = ${p.offer.id}
            AND ${claimOffers.cancelledAt} IS NULL
            AND ${claimOffers.claimedAt} IS NULL
            AND ${claimOffers.expiresAt} > ${nowIso})
        THEN json(${CLAIM_OFFER_SENTINEL_TOKEN}) END`,
    })
    .from(ONE_ROW);
  return {
    stmts: [
      guard,
      db
        .update(claimOffers)
        .set({ cancelledAt: nowIso, cancelledBy: p.actorId })
        .where(eq(claimOffers.id, p.offer.id)),
      auditInsert(db, auditEntry),
    ],
    auditEntry,
  };
}

// ─── The claim ───────────────────────────────────────────────────────────────

/**
 * Appended to the claim's own batch when a claim uses an offer: a sentinel that aborts
 * the whole batch unless the offer is still live, the UPDATE that marks it claimed, and
 * the `claim_offer.claimed` audit row. A second submit, or a cancel that commits first,
 * rolls the claim back with it.
 */
export function claimOfferClaimedStatements(
  db: Db,
  p: { offer: ClaimOfferRow; requestId: string; now: Date },
): { stmts: BatchStmt[]; auditEntry: AuditLogEntry } {
  const nowIso = p.now.toISOString();
  const auditEntry: AuditLogEntry = {
    actorId: null,
    actorType: 'user',
    action: CLAIM_OFFER_CLAIMED_ACTION,
    entityType: CLAIM_OFFER_ENTITY_TYPE,
    entityId: p.offer.id,
    vendorId: p.offer.vendorId,
    beforeState: { claimed_at: null },
    afterState: { claimed_at: nowIso, claim_request_id: p.requestId },
    metadata: {
      source: 'request-form',
      mode: p.offer.mode,
      label: p.offer.label,
      vendor_request_id: p.requestId,
    },
  };
  const guard = db
    .select({
      guard: sql`CASE WHEN NOT EXISTS (SELECT 1 FROM ${claimOffers}
          WHERE ${claimOffers.id} = ${p.offer.id}
            AND ${claimOffers.cancelledAt} IS NULL
            AND ${claimOffers.claimedAt} IS NULL
            AND ${claimOffers.expiresAt} > ${nowIso})
        THEN json(${CLAIM_OFFER_SENTINEL_TOKEN}) END`,
    })
    .from(ONE_ROW);
  return {
    stmts: [
      guard,
      db
        .update(claimOffers)
        .set({ claimedAt: nowIso, claimRequestId: p.requestId })
        .where(eq(claimOffers.id, p.offer.id)),
      auditInsert(db, auditEntry),
    ],
    auditEntry,
  };
}

// ─── Retention ───────────────────────────────────────────────────────────────

export interface ClaimOfferPruneResult {
  deleted: number;
  capped: number;
  auditEntry: AuditLogEntry | null;
}

/**
 * Delete every offer that led to no claim and ended more than
 * {@link CLAIM_OFFER_RETENTION_DAYS} days ago (expired, or cancelled), up to
 * {@link CLAIM_OFFER_PRUNE_CAP}, with one summary audit row in the same batch (the
 * scheduled-delete rule, ADR 0022). A claimed offer stays with its claim. Run by the
 * daily confirmation-expiry job (`scheduled.ts`).
 */
export async function runClaimOfferPrune(
  db: Db,
  deps: { now?: Date } = {},
): Promise<ClaimOfferPruneResult> {
  const now = deps.now ?? new Date();
  const cutoff = new Date(now.getTime() - CLAIM_OFFER_RETENTION_DAYS * DAY_MS).toISOString();
  const ended = and(
    isNull(claimOffers.claimedAt),
    or(
      lte(claimOffers.expiresAt, cutoff),
      and(isNotNull(claimOffers.cancelledAt), lte(claimOffers.cancelledAt, cutoff)),
    ),
  );
  const rows = await db
    .select({ id: claimOffers.id })
    .from(claimOffers)
    .where(ended)
    .orderBy(asc(claimOffers.expiresAt), asc(claimOffers.id))
    .limit(CLAIM_OFFER_PRUNE_CAP + 1);
  const batch = rows.slice(0, CLAIM_OFFER_PRUNE_CAP);
  const capped = rows.length > batch.length ? 1 : 0;
  if (batch.length === 0) return { deleted: 0, capped: 0, auditEntry: null };

  const auditEntry: AuditLogEntry = {
    actorId: null,
    actorType: 'system',
    action: CLAIM_OFFER_PRUNED_ACTION,
    entityType: CLAIM_OFFER_ENTITY_TYPE,
    metadata: {
      source: CLAIM_OFFER_PRUNE_SOURCE,
      table: 'claim_offers',
      cutoff,
      rowsDeleted: batch.length,
    },
  };
  const stmts: BatchStmt[] = [
    db
      .delete(claimOffers)
      .where(
        inArray(
          claimOffers.id,
          db
            .select({ id: claimOffers.id })
            .from(claimOffers)
            .where(ended)
            .orderBy(asc(claimOffers.expiresAt), asc(claimOffers.id))
            .limit(CLAIM_OFFER_PRUNE_CAP),
        ),
      ),
    auditInsert(db, auditEntry),
  ];
  await runBatch(db, stmts as BatchTuple);
  return { deleted: batch.length, capped, auditEntry };
}
