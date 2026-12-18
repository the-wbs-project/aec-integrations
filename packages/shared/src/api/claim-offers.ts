import { z } from 'zod';

import { ConfirmRequestSchema } from './requests';

/**
 * Claim offers (AECI-2428, ADR 0062). An offer is a claim link we make in admin for
 * one email address at one vendor. Its link goes into an invitation email. The
 * recipient presses one button, signs in as that address, and sends the usual claim
 * form. On submit the claim is approved at once (`approve`) or goes to AECi's queue
 * (`queue`). Either way it skips the emailed confirm link (AECI-1435).
 *
 * Rules the wire carries:
 *  - Opening the link stamps `opened_at`, and nothing else. Mail scanners open links.
 *  - Only the button (`POST /api/claim-offers/start`) stamps `started_at`.
 *  - The offer is used only by a claim sent while signed in as the offered address.
 *    Any other claim is a normal claim.
 *  - One live offer per address per vendor. An offer lives {@link CLAIM_OFFER_DAYS} days.
 *
 * The offered address never leaves the admin surface: the public answers name the
 * vendor and say whether the signed-in address matches, never which address it is.
 */

/** How long an offer link works. Ruled in the issue (AECI-2428). */
export const CLAIM_OFFER_DAYS = 30;

/** How long an offer that led to no claim is kept after it ends (privacy policy). */
export const CLAIM_OFFER_RETENTION_DAYS = 400;

/** `approve`: the claim is approved on submit. `queue`: it goes to AECi's queue. */
export const ClaimOfferModeSchema = z.enum(['approve', 'queue']);

/**
 * Why we may email the address (Chris's outreach rule 1, 2026-12-07, and
 * `docs/runbooks/claim-offers.md`): `us`, a United States work address; `group_b`, a
 * group B country with its condition met; `contacted`, they wrote to us first.
 */
export const ClaimOfferBasisSchema = z.enum(['us', 'group_b', 'contacted']);
export type ClaimOfferBasis = z.infer<typeof ClaimOfferBasisSchema>;

/** Where an opt-out was found: our opt-out list, a mailing list unsubscribe, an
 *  account's marketing mute, or a spam complaint on an email we sent. */
export const EmailOptOutSourceSchema = z.enum([
  'opt_out_list',
  'mailing_list',
  'marketing_muted',
  'complaint',
]);
export type EmailOptOutSource = z.infer<typeof EmailOptOutSourceSchema>;
export type ClaimOfferMode = z.infer<typeof ClaimOfferModeSchema>;

/**
 * An offer's state, derived from its stamps (never stored). Later states win:
 * cancelled, then claimed, then expired, then the furthest funnel step reached.
 */
export const ClaimOfferStateSchema = z.enum([
  'created',
  'opened',
  'started',
  'signed_in',
  'claimed',
  'expired',
  'cancelled',
]);
export type ClaimOfferState = z.infer<typeof ClaimOfferStateSchema>;

/** The stamps {@link claimOfferState} reads. */
export interface ClaimOfferStamps {
  expiresAt: string;
  openedAt: string | null;
  startedAt: string | null;
  signedInAt: string | null;
  claimedAt: string | null;
  cancelledAt: string | null;
}

/** The one place an offer's state is decided. The expiry instant is expired. */
export function claimOfferState(o: ClaimOfferStamps, now: Date): ClaimOfferState {
  if (o.cancelledAt) return 'cancelled';
  if (o.claimedAt) return 'claimed';
  if (Date.parse(o.expiresAt) <= now.getTime()) return 'expired';
  if (o.signedInAt) return 'signed_in';
  if (o.startedAt) return 'started';
  if (o.openedAt) return 'opened';
  return 'created';
}

/** True while the link can still be used. */
export function claimOfferLive(o: ClaimOfferStamps, now: Date): boolean {
  const state = claimOfferState(o, now);
  return state !== 'cancelled' && state !== 'claimed' && state !== 'expired';
}

// ─── Admin ───────────────────────────────────────────────────────────────────

/** `POST /api/admin/vendors/:id/claim-offers`. */
export const CreateClaimOfferSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, 'The email address is required.')
    .email('Enter a valid email address.')
    .max(200)
    .transform((v) => v.toLowerCase()),
  mode: ClaimOfferModeSchema,
  /** Free text for the wording track, e.g. `A` or `B`. Blank stores NULL. */
  label: z.string().trim().max(40, 'Keep the label under 40 characters.').default(''),
  /**
   * The admin ticked "I checked who owns this company" for a vendor with a parent
   * company. Required only then: without it such an offer is refused with
   * `422 CLAIM_OFFER_PARENT_UNACKNOWLEDGED`.
   */
  parent_ack: z.boolean().optional(),
  /** Required. No basis, no link. */
  basis: ClaimOfferBasisSchema,
  /**
   * Required only when the address opted out: what the person said when they asked to
   * claim. Allowed only with basis `contacted`. Without it such an offer is refused
   * with `409 CLAIM_OFFER_OPTED_OUT`.
   */
  opt_out_override_note: z.string().trim().max(1000).optional(),
});
export type CreateClaimOffer = z.infer<typeof CreateClaimOfferSchema>;
export type CreateClaimOfferInput = z.input<typeof CreateClaimOfferSchema>;

/** `PATCH /api/admin/claim-offers/:id`. Cancel is the only action. */
export const UpdateClaimOfferSchema = z.object({ action: z.literal('cancel') });
export type UpdateClaimOffer = z.infer<typeof UpdateClaimOfferSchema>;

/** One offer as admin sees it. */
export const AdminClaimOfferSchema = z.object({
  id: z.string().uuid(),
  vendor_id: z.string(),
  email: z.string(),
  mode: ClaimOfferModeSchema,
  label: z.string().nullable(),
  basis: ClaimOfferBasisSchema,
  opt_out_override_note: z.string().nullable(),
  state: ClaimOfferStateSchema,
  created_by: z.string().nullable(),
  created_at: z.string(),
  expires_at: z.string(),
  opened_at: z.string().nullable(),
  started_at: z.string().nullable(),
  signed_in_at: z.string().nullable(),
  claimed_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  /** The claim the offer led to, and that claim's status now. */
  claim_request_id: z.string().nullable(),
  claim_status: z.string().nullable(),
});
export type AdminClaimOffer = z.infer<typeof AdminClaimOfferSchema>;

/** Counts per label: the measure. Opens are listed but are not interest. */
export const ClaimOfferLabelCountsSchema = z.object({
  label: z.string().nullable(),
  offers: z.number().int(),
  started: z.number().int(),
  signed_in: z.number().int(),
  claimed: z.number().int(),
});
export type ClaimOfferLabelCounts = z.infer<typeof ClaimOfferLabelCountsSchema>;

/** How many labels `known_labels` carries at most. */
export const CLAIM_OFFER_KNOWN_LABELS_MAX = 50;

/** `GET /api/admin/vendors/:id/claim-offers`. */
export const AdminClaimOffersResponseSchema = z.object({
  offers: z.array(AdminClaimOfferSchema),
  by_label: z.array(ClaimOfferLabelCountsSchema),
  /**
   * Labels already used on any vendor's offers, most recently used first, at most
   * `CLAIM_OFFER_KNOWN_LABELS_MAX` (AECI-2581). The create form suggests them, so one
   * batch keeps one label across vendors. A new label is still free text.
   */
  known_labels: z.array(z.string()),
  /** The vendor's free-text parent company, or null. The create form warns on it. */
  parent_company: z.string().nullable(),
  /** The vendor has an unbanned owner seat: an offer becomes a request to the owners. */
  has_owner: z.boolean(),
});
export type AdminClaimOffersResponse = z.infer<typeof AdminClaimOffersResponseSchema>;

/** `201` from the create. `link` is shown once: only the token's hash is stored. */
export const CreateClaimOfferResponseSchema = z.object({
  offer: AdminClaimOfferSchema,
  link: z.string().url(),
});
export type CreateClaimOfferResponse = z.infer<typeof CreateClaimOfferResponseSchema>;

/** `200` from the cancel. */
export const UpdateClaimOfferResponseSchema = z.object({ offer: AdminClaimOfferSchema });
export type UpdateClaimOfferResponse = z.infer<typeof UpdateClaimOfferResponseSchema>;

// ─── Public ──────────────────────────────────────────────────────────────────

/** Body for `POST /api/claim-offers/peek` and `/start`: the link's token. */
export const ClaimOfferTokenSchema = ConfirmRequestSchema;
export type ClaimOfferToken = z.infer<typeof ClaimOfferTokenSchema>;

/**
 * `200` from `peek` and `start`. A dead offer (unknown, expired, cancelled or used)
 * still names its vendor when it can, so the page can send the visitor to that
 * vendor's normal claim page. `signed_in_match` is set only when the request carried
 * a session: true when the session's address is the offered one.
 */
export const ClaimOfferPeekResponseSchema = z.object({
  status: z.enum(['live', 'dead']),
  vendor: z.object({ name: z.string(), slug: z.string() }).nullable(),
  signed_in_match: z.boolean().optional(),
});
export type ClaimOfferPeekResponse = z.infer<typeof ClaimOfferPeekResponseSchema>;

/**
 * `POST /api/admin/email-opt-outs`: record that an address asked us not to email it
 * again (Chris's outreach rule 2). With `claim_offer_id`, a live offer for the address
 * is cancelled in the same batch.
 */
export const CreateEmailOptOutSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, 'The email address is required.')
    .email('Enter a valid email address.')
    .max(200)
    .transform((v) => v.toLowerCase()),
  note: z.string().trim().min(1, 'Say what the person asked.').max(1000),
  claim_offer_id: z.string().uuid().optional(),
});
export type CreateEmailOptOutInput = z.input<typeof CreateEmailOptOutSchema>;

export const CreateEmailOptOutResponseSchema = z.object({
  /** False when the address was already on the list. */
  created: z.boolean(),
  /** True when a live offer was cancelled with it. */
  offer_cancelled: z.boolean(),
});
export type CreateEmailOptOutResponse = z.infer<typeof CreateEmailOptOutResponseSchema>;

/**
 * `POST /api/admin/claim-offers/erase`: a person asked us to delete their data.
 * Deletes every claim offer for the address, at every company, and its opt-out.
 */
export const EraseClaimInvitationDataSchema = z.object({
  email: CreateEmailOptOutSchema.shape.email,
});
export type EraseClaimInvitationDataInput = z.input<typeof EraseClaimInvitationDataSchema>;

export const EraseClaimInvitationDataResponseSchema = z.object({
  offers_deleted: z.number().int(),
  opt_out_deleted: z.boolean(),
});
export type EraseClaimInvitationDataResponse = z.infer<
  typeof EraseClaimInvitationDataResponseSchema
>;
