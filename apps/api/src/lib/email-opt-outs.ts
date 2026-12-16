/**
 * Email opt-outs (AECI-2428, Chris's outreach rule 2, 2026-12-07, ADR 0062).
 *
 * Creating a claim offer refuses an address that opted out of our email, wherever the
 * opt-out is stored. There are four stores, and {@link findEmailOptOuts} reads them all:
 *
 *   - `email_opt_outs`: the address replied "no" to an invitation, or otherwise asked
 *     us not to email it. Recorded from the Claim offers panel
 *     (`POST /api/admin/email-opt-outs`). This is where a reply opt-out goes.
 *   - `mailing_list.unsubscribed_at`: a mailing list unsubscribe (AECI-537).
 *   - `notification_preferences.marketing_muted_at`: an account's marketing opt-out
 *     (AECI-1305). Read only when the address has an account.
 *   - `notification_delivery_events`: a spam complaint on any email we sent, matched by
 *     `recipientHash` (AECI-1198).
 *
 * An opt-out is kept until the person asks us to delete it. Account erasure does not
 * delete it, so it keeps working. `POST /api/admin/claim-offers/erase` does.
 */
import type { EmailOptOutSource } from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { and, eq, isNotNull, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  claimOffers,
  emailOptOuts,
  mailingList,
  notificationDeliveryEvents,
  notificationPreferences,
} from '../db/schema';
import { auditInsert, type BatchStmt } from './audit';
import { cancelClaimOfferStatements, type ClaimOfferRow } from './claim-offers';
import { recipientHash } from './hash';

export const EMAIL_OPT_OUT_ENTITY_TYPE = 'email_opt_out';
export const EMAIL_OPT_OUT_CREATED_ACTION = 'email_opt_out.created';
export const CLAIM_INVITATION_ERASED_ACTION = 'claim_offer.erased';
export const EMAIL_OPT_OUT_SOURCE = 'admin-email-opt-outs';

/** Every store that holds an opt-out for `email`. Empty when none does. */
export async function findEmailOptOuts(
  db: Db,
  email: string,
  userId: string | null,
): Promise<EmailOptOutSource[]> {
  const address = email.trim().toLowerCase();
  const hash = await recipientHash(address);
  const [listed, unsubscribed, muted, complained] = await Promise.all([
    db.query.emailOptOuts.findFirst({
      columns: { id: true },
      where: eq(emailOptOuts.email, address),
    }),
    db
      .select({ id: mailingList.id })
      .from(mailingList)
      .where(
        and(sql`lower(${mailingList.email}) = ${address}`, isNotNull(mailingList.unsubscribedAt)),
      )
      .limit(1),
    userId
      ? db
          .select({ id: notificationPreferences.profileId })
          .from(notificationPreferences)
          .where(
            and(
              eq(notificationPreferences.profileId, userId),
              isNotNull(notificationPreferences.marketingMutedAt),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
    db
      .select({ id: notificationDeliveryEvents.id })
      .from(notificationDeliveryEvents)
      .where(
        and(
          eq(notificationDeliveryEvents.recipientHash, hash),
          eq(notificationDeliveryEvents.eventType, 'complained'),
        ),
      )
      .limit(1),
  ]);
  const out: EmailOptOutSource[] = [];
  if (listed) out.push('opt_out_list');
  if (unsubscribed.length > 0) out.push('mailing_list');
  if (muted.length > 0) out.push('marketing_muted');
  if (complained.length > 0) out.push('complaint');
  return out;
}

/**
 * The opt-out batch: the insert and its `email_opt_out.created` audit row, plus the
 * cancel of the offer the person replied to, when it is still live. The audit row
 * holds no address: the entity id points at the row, which erasure deletes.
 */
export function createEmailOptOutStatements(
  db: Db,
  p: {
    email: string;
    note: string;
    claimOfferId: string | null;
    liveOffer: ClaimOfferRow | null;
    actorId: string;
    now: Date;
  },
): { stmts: BatchStmt[]; auditEntries: AuditLogEntry[] } {
  const id = crypto.randomUUID();
  const nowIso = p.now.toISOString();
  const auditEntry: AuditLogEntry = {
    actorId: p.actorId,
    actorType: 'admin',
    action: EMAIL_OPT_OUT_CREATED_ACTION,
    entityType: EMAIL_OPT_OUT_ENTITY_TYPE,
    entityId: id,
    vendorId: p.liveOffer?.vendorId ?? null,
    afterState: { source: 'claim_offer_reply' },
    metadata: { source: EMAIL_OPT_OUT_SOURCE, claim_offer_id: p.claimOfferId },
  };
  const stmts: BatchStmt[] = [
    db.insert(emailOptOuts).values({
      id,
      email: p.email.trim().toLowerCase(),
      source: 'claim_offer_reply',
      note: p.note,
      claimOfferId: p.claimOfferId,
      createdBy: p.actorId,
      createdAt: nowIso,
    }),
    auditInsert(db, auditEntry),
  ];
  const auditEntries = [auditEntry];
  if (p.liveOffer) {
    const cancel = cancelClaimOfferStatements(db, {
      offer: p.liveOffer,
      actorId: p.actorId,
      now: p.now,
    });
    stmts.push(...cancel.stmts);
    auditEntries.push(cancel.auditEntry);
  }
  return { stmts, auditEntries };
}

/**
 * The erase batch for a person who asked us to delete their data: every claim offer
 * for the address, at every company, and its opt-out. One `claim_offer.erased` audit
 * row with the counts and no address.
 */
export function eraseClaimInvitationDataStatements(
  db: Db,
  p: { email: string; offers: number; optOut: boolean; actorId: string },
): { stmts: BatchStmt[]; auditEntry: AuditLogEntry } {
  const address = p.email.trim().toLowerCase();
  const auditEntry: AuditLogEntry = {
    actorId: p.actorId,
    actorType: 'admin',
    action: CLAIM_INVITATION_ERASED_ACTION,
    entityType: 'claim_offer',
    entityId: crypto.randomUUID(),
    afterState: { offers_deleted: p.offers, opt_out_deleted: p.optOut },
    metadata: { source: EMAIL_OPT_OUT_SOURCE },
  };
  return {
    stmts: [
      db.delete(claimOffers).where(eq(claimOffers.email, address)),
      db.delete(emailOptOuts).where(eq(emailOptOuts.email, address)),
      auditInsert(db, auditEntry),
    ],
    auditEntry,
  };
}
