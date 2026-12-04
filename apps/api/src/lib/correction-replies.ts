/**
 * AECI-1948: the email that tells a correction's sender what AECi decided
 * (`docs/ADMIN_PANEL_SPEC.md` §5.17b, registry id `correction-decided`).
 *
 * `PATCH /api/admin/requests/:id` calls {@link emailCorrectionDecision} in `waitUntil`
 * after its batch commits, so a failed send can never undo the decision, and the
 * audit row stays in the batch with the status write. The sender never throws, and
 * it warns and counts a failure itself (`lib/email.ts`), so the operator's screen is
 * the same whatever Resend answers.
 *
 * AECI-1195's reply box is meant to reuse this: it adds a `reply` kind to
 * `CorrectionReply` and its own dedupe key, and calls the same sender.
 */

import type { LinkRef } from '@aeci/shared';

import {
  sendCorrectionReplyEmail,
  type CorrectionReply,
  type EmailContext,
  type EmailOutcome,
} from './email';

export type SendCorrectionReply = typeof sendCorrectionReplyEmail;

/** `correction-decided:{requestId}`. A correction is decided once. */
export const correctionDecidedDedupeKey = (requestId: string): string =>
  `correction-decided:${requestId}`;

export interface CorrectionDecisionEmailInput {
  requestId: string;
  submitterEmail: string;
  sentAt: string;
  targetType: 'product' | 'vendor';
  /** The hydrated target, or `null` when the row is gone. */
  target: LinkRef | null;
  reply: CorrectionReply;
}

/** The public page of a correction's listing. */
export function correctionListingPath(type: 'product' | 'vendor', slug: string): string {
  return type === 'product' ? `/products/${slug}` : `/vendors/${slug}`;
}

/** Send the outcome email. Resolves to the sender's outcome; never throws. */
export async function emailCorrectionDecision(
  c: EmailContext,
  input: CorrectionDecisionEmailInput,
  send: SendCorrectionReply = sendCorrectionReplyEmail,
): Promise<EmailOutcome> {
  return send(c, {
    to: input.submitterEmail,
    requestId: input.requestId,
    listing: input.target
      ? {
          name: input.target.name,
          path: correctionListingPath(input.targetType, input.target.slug),
        }
      : null,
    sentAt: input.sentAt,
    reply: input.reply,
    dedupeKey: correctionDecidedDedupeKey(input.requestId),
  });
}
