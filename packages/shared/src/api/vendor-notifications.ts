import { z } from 'zod';

import { VendorIntegrationClaimNotificationSchema } from './integration-claims';
import { VendorIntegrationCreateNotificationSchema } from './integration-create';
import {
  IntegrationRetiredBySchema,
  VendorIntegrationRetireNotificationSchema,
} from './integration-retire';
import { VendorIntegrationUpdateNotificationSchema } from './integration-edits';
import { VendorIntegrationMoveNotificationSchema } from './integration-move';
import { VendorIntegrationMoveRequestNotificationSchema } from './integration-move-requests';
import { ContextDirectionSchema } from './integrations';
import { ListingHideKindSchema } from './listing-hides';
import { PRODUCT_REQUEST_OUTCOMES } from './product-requests';
import { VendorPairRightNotificationSchema } from './sync-service-pair-rights';
import { ThreadCloseCauseSchema, ThreadClosedReasonSchema } from './vendor-threads';

/**
 * Vendor notification list (`GET /api/vendor/notifications`, AECI-302 /
 * `STAGE_2_ATTESTATIONS_SPEC.md` §7.2), behind the `requireVendor()` guard.
 *
 * The §7 detector sweep runs daily, emails the vendor's seats, and records every
 * successful send in `audit_log` (`action: 'notification.sent'`). That ledger is
 * the anti-nag suppression store **and** this endpoint's backing table — §7.3's
 * "no separate store". So the shapes below describe *what was sent*, not live
 * state: a row is a historical record of a nudge, and it stays accurate even
 * after the underlying claim is re-curated or the conflict is resolved.
 *
 * Two consequences of reading a ledger rather than a live query:
 *
 * 1. **Every field is a snapshot** taken at send time (product names, the data
 *    object, the pair path). Nothing here is re-joined on read — that is what
 *    makes the list free, and what keeps a year-old notification legible after
 *    the claim it names has moved on.
 * 2. **`vendor_id` never crosses the wire.** As everywhere on `/api/vendor/*`,
 *    the caller's vendor comes from the session and scopes the query server-side.
 *    Ledger rows the sweep wrote for **AECi ops** (the ops halves of
 *    `claim-denied` and `open-conflict`) carry a null vendor and can therefore
 *    never match a vendor caller. That is structural isolation, not a `WHERE`
 *    clause someone has to remember: `claim-denied` writes BOTH an ops row and a
 *    counterparty row, and only the second one is addressed to a vendor id.
 *
 * Since AECI-1008 the same ledger also carries **contest** rows, written by the
 * contest handlers rather than the sweep, so the list is a union on `kind` (see
 * `VendorNotificationSchema` below).
 *
 * i18n note: framework-agnostic package (no `$localize`) — the Angular dashboard
 * (AECI-606) renders its own copy from `detector`.
 */

/**
 * The §7.1 detector kinds. `cross-grain` is deliberately absent: it was **dropped**
 * at build (see §7.1 / §11) because its proposed definition — the same
 * `data_object` claimed with contradictory directions through *different mechanism
 * rows* on the same product pair — fires on legitimate data, since two mechanisms
 * genuinely can move the same object in opposite directions.
 *
 * `claim-denied` was `aeci-denied` until AECI-961, which dropped both halves of
 * that name: the detector is no longer gated on an AECi-seeded claim, and it is
 * no longer ops-only — it now also notifies the counterparty vendor, so its rows
 * DO appear on this endpoint. The rename was taken while production held zero
 * attestation notifications; there were no ledger rows to migrate.
 */
export const ATTESTATION_DETECTORS = [
  'silent-counterparty',
  'open-conflict',
  'stale-version',
  'claim-denied',
] as const;

export type AttestationDetector = (typeof ATTESTATION_DETECTORS)[number];

/** The counterpart product a notification is about, as captured at send time. */
export const NotificationProductRefSchema = z.object({
  slug: z.string(),
  name: z.string(),
});
export type NotificationProductRef = z.infer<typeof NotificationProductRefSchema>;

/**
 * One notification the §7 sweep sent to this vendor (`kind: 'attestation'`).
 *
 * `id` is the `audit_log` row id — stable, so the dashboard can key a list on it.
 * `pair_path` is the site-relative product-pair page
 * (`/products/{context}/integrations/{other}`), or `null` when either product had
 * no slug at send time. `counterpart_product` is null for `stale-version`, which
 * is about the vendor's own assertion rather than about the other side.
 *
 * `kind` is OPTIONAL on this member, and that is deliberate. It was added by
 * AECI-1008 when contest rows joined the feed, and the SSR and API Workers deploy
 * per-commit but not atomically: a client must still read a pre-AECI-1008 row,
 * which carries no `kind`, as an attestation. The server always sends it now.
 */
export const VendorAttestationNotificationSchema = z.object({
  kind: z.literal('attestation').optional(),
  id: z.string().uuid(),
  detector: z.enum(ATTESTATION_DETECTORS),
  claim_id: z.string().uuid(),
  integration_id: z.string().uuid(),
  data_object: NotificationProductRefSchema.nullable(),
  counterpart_product: NotificationProductRefSchema.nullable(),
  pair_path: z.string().nullable(),
  created_at: z.string(),
});
export type VendorAttestationNotification = z.infer<typeof VendorAttestationNotificationSchema>;

/**
 * What happened to a contest that this row tells the vendor about (AECI-1008 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b). The recipient is always "the other side":
 * `submitted` and `withdrawn` go to the owner, the decisions go to the submitter.
 * `closed_by_retire` (AECI-1010) also goes to the submitter: the owner, or since
 * AECI-1046 AEC Integrations, retired the integration, and the retire closed the open
 * contest as withdrawn. `retired_by` on the row says which. `closed_by_move`
 * (AECI-1120) also goes to the submitter: a promote moved the edge into the
 * connector tier, which has no `mechanism_kind`, and closed its open contest on it.
 */
export const CONTEST_NOTIFICATION_EVENTS = [
  'submitted',
  'withdrawn',
  'accepted',
  'declined',
  'closed_by_retire',
  'closed_by_move',
  // AECI-1009 protests (§11b.12.10). `protested` and `protest_withdrawn` reach the
  // owner, `protest_replied` the submitter, and the two decisions reach BOTH sides,
  // told apart by `recipient_role`.
  'protested',
  'protest_replied',
  'protest_withdrawn',
  'protest_upheld',
  'protest_rejected',
] as const;
export type ContestNotificationEvent = (typeof CONTEST_NOTIFICATION_EVENTS)[number];

/**
 * One contest event addressed to this vendor (`kind: 'contest'`, AECI-1008).
 *
 * Written by the contest handlers as a `notification.sent` audit row in the SAME
 * batch as the transition, so it is a snapshot like every other row here: the
 * field and the integration's name as they were when the event happened. There is
 * no email behind it; the portal feed is the whole delivery.
 */
export const VendorContestNotificationSchema = z.object({
  kind: z.literal('contest'),
  id: z.string().uuid(),
  event: z.enum(CONTEST_NOTIFICATION_EVENTS),
  contest_id: z.string().uuid(),
  integration_id: z.string().uuid(),
  integration_name: z.string().nullable(),
  field: z.string(),
  /**
   * On a `closed_by_retire` row only (AECI-1046): who retired the integration.
   * Absent on every other event, and on a retire close written before AECI-1046,
   * which was always the owner's. The admin's reason is never on this row.
   */
  retired_by: IntegrationRetiredBySchema.optional(),
  pair_path: z.string().nullable(),
  created_at: z.string(),
  /** AECI-1009. Which side this row addresses, on the two protest decisions. */
  recipient_role: z.enum(['submitter', 'owner']).nullable().default(null),
  /** AECI-1009. On an owner `declined`: the last instant a protest may be filed. */
  protest_closes_at: z.string().nullable().default(null),
  /** AECI-1009. On `protested`: the owner's reply deadline. */
  reply_due_at: z.string().nullable().default(null),
  /** AECI-1009. On `protest_rejected`: when the submitter may contest the field again. */
  cooldown_until: z.string().nullable().default(null),
  /**
   * AECI-2453. On a `closed_by_move` row: `integration_moved` when the owner or AECi
   * moved the integration to another product (§4.9.7), `null` on promote's move into
   * the connector tier (AECI-1120) and on every older row.
   */
  cause: z.enum(['integration_moved']).nullable().optional(),
});
export type VendorContestNotification = z.infer<typeof VendorContestNotificationSchema>;

/**
 * Another vendor added a data row to an integration on one of this vendor's
 * products (`kind: 'claim_added'`, AECI-1153 / `STAGE_2_ATTESTATIONS_SPEC.md` §7.6).
 *
 * Written by `POST /api/vendor/claims` as a `notification.sent` audit row in the
 * SAME batch as the claim, one per vendor of the OTHER endpoint. An event, not a
 * detector: it is not in {@link ATTESTATION_DETECTORS} and suppresses nothing. The
 * portal feed is the whole delivery; nothing is emailed. Every field is a snapshot
 * taken at add time. **The row never carries the note**, which is private to the
 * other company and AEC Integrations (§5.2); the page reads it live from
 * `counterparty.note`.
 */
export const VendorClaimAddedNotificationSchema = z.object({
  kind: z.literal('claim_added'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  claim_id: z.string().uuid(),
  integration_id: z.string().uuid(),
  integration_name: z.string().nullable(),
  data_object: NotificationProductRefSchema,
  /** Caller-relative, framed against the RECIPIENT's own product. */
  direction: ContextDirectionSchema,
  /** The adding vendor's name at add time. */
  added_by_name: z.string().nullable(),
  /** The adding vendor's product, as the recipient sees "the other product". */
  counterpart_product: NotificationProductRefSchema.nullable(),
  pair_path: z.string().nullable(),
  created_at: z.string(),
});
export type VendorClaimAddedNotification = z.infer<typeof VendorClaimAddedNotificationSchema>;

/**
 * A review of one of this vendor's products was approved (`kind: 'review'`,
 * AECI-1180 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.12).
 *
 * Written by `PATCH /api/admin/reviews/:id` with `approve`, one row per owning
 * vendor of the product (primary or not), in the SAME batch as the approval. Every
 * owner gets it on every plan: knowing what is said about your product is not a
 * paid feature. The seats are also emailed (`vendor-review-published`). Every
 * field is a snapshot taken at approval time. No reviewer data is on the row.
 */
export const VendorReviewNotificationSchema = z.object({
  kind: z.literal('review'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  /** `published` (an approve) or `withdrawn` (AECI-2339: the reviewer withdrew a
   *  published review, registry id `portal-review-withdrawn`). Defaults for skew. */
  event: z.enum(['published', 'withdrawn']).default('published'),
  review_id: z.string().uuid(),
  product: NotificationProductRefSchema,
  review_title: z.string(),
  created_at: z.string(),
});
export type VendorReviewNotification = z.infer<typeof VendorReviewNotificationSchema>;

/** What AECi decided about the vendor's reply (§11c.6). */
export const REVIEW_RESPONSE_NOTIFICATION_EVENTS = ['approved', 'rejected', 'removed'] as const;
export type ReviewResponseNotificationEvent = (typeof REVIEW_RESPONSE_NOTIFICATION_EVENTS)[number];

/**
 * AECi decided this vendor's reply to a review (`kind: 'review_response'`,
 * AECI-1180 / §11c.12).
 *
 * Written by `PATCH /api/admin/review-responses/:id` in the decision batch, to the
 * reply's vendor. `reason` is the moderator's reason on `rejected` and `removed`,
 * which the vendor is shown (ruling 7), and `null` on `approved`. No email: the
 * portal feed is the whole delivery, as for contests.
 */
export const VendorReviewResponseNotificationSchema = z.object({
  kind: z.literal('review_response'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  event: z.enum(REVIEW_RESPONSE_NOTIFICATION_EVENTS),
  response_id: z.string().uuid(),
  review_id: z.string().uuid(),
  product: NotificationProductRefSchema,
  reason: z.string().nullable(),
  created_at: z.string(),
});
export type VendorReviewResponseNotification = z.infer<
  typeof VendorReviewResponseNotificationSchema
>;

/**
 * A reviewer published an update to a review of one of this vendor's products
 * (`kind: 'review_update'`, AECI-1613, registry id `portal-review-update`).
 *
 * Written by `PATCH /api/admin/review-updates/:id` with `approve`, one row per
 * owning vendor of the product, in the approve batch. Every owner gets it on every
 * plan, as `review`. `rerated` says the update changed the ratings. No reviewer
 * data and no update text: the portal shows the update on the review itself.
 */
export const VendorReviewUpdateNotificationSchema = z.object({
  kind: z.literal('review_update'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  update_id: z.string().uuid(),
  review_id: z.string().uuid(),
  product: NotificationProductRefSchema,
  review_title: z.string(),
  rerated: z.boolean(),
  created_at: z.string(),
});
export type VendorReviewUpdateNotification = z.infer<typeof VendorReviewUpdateNotificationSchema>;

/**
 * What AEC Integrations changed on a record the vendor holds (AECI-1159,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d). An AECi retire or restore is not here: it
 * stays an `integration_retire` row, which carries the reason on the owner's row.
 *
 *   - `field_overridden`: AECi accepted a contest that changed a field the vendor
 *     holds as the integration's owner. Goes to the displaced owner.
 *   - `logo_overridden`: AECi replaced or removed the vendor's company logo or a
 *     product logo. `logo_cleared` is true on a removal.
 *   - `seat_revoked`: AECi removed one of the vendor's seats. Goes to the vendor,
 *     which is its remaining seats. With no seat left nothing is written.
 *   - `field_corrected` (AECI-1237, §11d.5): AECi corrected a field on a record the
 *     vendor holds and locked it, so the vendor cannot change it back. Goes to the
 *     holding vendor. Carries the new `value`.
 *   - `field_lock_lifted` (AECI-1237): AECi lifted that lock. The vendor may edit the
 *     field again. The value stays as AECi set it.
 *   - `license_revoked` (AECI-1371, E4.2): AECi ended one of the vendor's Managed
 *     licenses now. `license_product` names the product it was on, which is on Free
 *     from now; `null` when it was unassigned and no product changed plan.
 *   - `license_release_approved` (AECI-1373, `VENDOR_SIGNUP_PROCESS.md` decision 11):
 *     AECi approved the vendor's early-unassign request. The license is back in the
 *     vendor's pool, still live, and the product in `record_subject` is on Free.
 *     `reason` echoes the owner's own request reason.
 *   - `license_release_declined` (AECI-1373): AECi declined it. The license stays on
 *     the product until renewal. `reason` is AECi's decline reason.
 *   - `listing_hidden` (AECI-1238, §11d.6): AECi took the company or product in
 *     `record_subject` off the public site. `hide_kind` says why. The portal keeps
 *     working and edits still save.
 *   - `listing_restored` (AECI-1238): AECi put it back. `reason` is the restore reason.
 *   - `field_hidden` (AECI-1238, §11d.7): AECi hid one value (`field`) from the public
 *     page while it checks it. The field stays editable, and saving a change to it
 *     ends the hide. Named like `field_corrected`: `record_subject` on a company or
 *     product, the integration fields on an integration.
 *   - `field_hide_cleared` (AECI-1238): the value is back on the public page, or AECi
 *     replaced it. `hide_clear_kind` says how. A vendor's own edit that ends the hide
 *     writes no notice: the vendor did it.
 *   - `flow_corrected` (AECI-2139, `STAGE_2_ATTESTATIONS_SPEC.md` §14.10): AECi removed
 *     one data flow (`data_object_name`) from the owner's Sync Service integration, on
 *     the public source in `source_url`. `flow_redirected` is true when AECi also listed
 *     it in the right direction. The rest of the integration stays listed, and the
 *     owner cannot undo it. Goes to the row's owner.
 *   - `flow_correction_lifted` (AECI-2139): AECi lifted that correction. The owner
 *     maintains the flow again. `reason` is the lift reason.
 *   - `integration_moved` (AECI-2452, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.9): AECi
 *     moved an integration the vendor maintains from `move_from_product` to
 *     `move_to_product`. Goes to the row's owner. The other vendors of the old and new
 *     pair get the generic `integration_move` row, with no reason.
 */
export const AECI_OVERRIDE_NOTIFICATION_EVENTS = [
  'field_overridden',
  'logo_overridden',
  'seat_revoked',
  'field_corrected',
  'field_lock_lifted',
  'license_revoked',
  'license_release_approved',
  'license_release_declined',
  'listing_hidden',
  'listing_restored',
  'field_hidden',
  'field_hide_cleared',
  'flow_corrected',
  'flow_correction_lifted',
  'integration_moved',
] as const;
export type AeciOverrideNotificationEvent = (typeof AECI_OVERRIDE_NOTIFICATION_EVENTS)[number];

/** The record a `logo_overridden` row is about. */
export const AeciOverrideLogoSubjectSchema = z.object({
  type: z.enum(['vendor', 'product']),
  slug: z.string(),
  name: z.string(),
});
export type AeciOverrideLogoSubject = z.infer<typeof AeciOverrideLogoSubjectSchema>;

/**
 * The company or product a `field_corrected` or `field_lock_lifted` row is about
 * (AECI-1237). An integration is named by `integration_id`, `integration_name` and
 * `pair_path` instead, as on `field_overridden`.
 */
export const AeciOverrideRecordSubjectSchema = AeciOverrideLogoSubjectSchema;
export type AeciOverrideRecordSubject = AeciOverrideLogoSubject;

/**
 * One AECi override addressed to this vendor (`kind: 'aeci_override'`, AECI-1159).
 *
 * Written in the SAME batch as the override, as a `notification.sent` audit row.
 * Every vendor gets it on every plan: there is no tier rule. `reason` is AECi's
 * vendor-visible reason. The admin's internal note is never on the row. The other
 * fields are snapshots and are `null` where the event has no such thing.
 */
export const VendorAeciOverrideNotificationSchema = z.object({
  kind: z.literal('aeci_override'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  event: z.enum(AECI_OVERRIDE_NOTIFICATION_EVENTS),
  reason: z.string(),
  /** `field_overridden`: the integration and the contested field. */
  integration_id: z.string().uuid().nullable().default(null),
  integration_name: z.string().nullable().default(null),
  field: z.string().nullable().default(null),
  pair_path: z.string().nullable().default(null),
  /** `logo_overridden`: the company or product whose logo changed. */
  logo_subject: AeciOverrideLogoSubjectSchema.nullable().default(null),
  /** `logo_overridden`: AECi removed the logo rather than replacing it. */
  logo_cleared: z.boolean().default(false),
  /** `seat_revoked`: the removed seat's display name, when it had one. */
  seat_name: z.string().nullable().default(null),
  /**
   * AECI-1237, `field_corrected` and `field_lock_lifted` on a company or product.
   * `field` names the field, in the record's own wire name. On an integration the
   * three integration fields above are set instead. AECI-1373: on the two
   * `license_release_*` events, the product the license was on, or `null` when it is
   * gone.
   */
  record_subject: AeciOverrideRecordSubjectSchema.nullable().default(null),
  /** AECI-1237, `field_corrected`: the value AECi set, as text. `null` when it
   *  cleared the field, and on every other event. */
  value: z.string().nullable().default(null),
  /** AECI-1371, `license_revoked`: the product the license was on, now on Free.
   *  `null` for an unassigned license, and on every other event. */
  license_product: NotificationProductRefSchema.nullable().default(null),
  /** AECI-1238, `listing_hidden`: why AECi hid the listing in `record_subject`.
   *  `null` on every other event. */
  hide_kind: ListingHideKindSchema.nullable().default(null),
  /** AECI-1238, `field_hide_cleared`: `restored` (the value stands) or `corrected`
   *  (AECi replaced it). `null` on every other event. */
  hide_clear_kind: z.enum(['restored', 'corrected']).nullable().default(null),
  /** AECI-2139, `flow_corrected` and `flow_correction_lifted`: the flow's data type and
   *  the public source AECi read. `null` on every other event. */
  data_object_name: z.string().nullable().default(null),
  source_url: z.string().nullable().default(null),
  /** AECI-2139, `flow_corrected`: AECi also listed the flow in the right direction. */
  flow_redirected: z.boolean().default(false),
  /** AECI-2452, `integration_moved`: the product the integration left and the one it
   *  joined. `pair_path` is the new pair page. `null` on every other event. */
  move_from_product: NotificationProductRefSchema.nullable().default(null),
  move_to_product: NotificationProductRefSchema.nullable().default(null),
  created_at: z.string(),
});
export type VendorAeciOverrideNotification = z.infer<typeof VendorAeciOverrideNotificationSchema>;

/**
 * AECi decided one of this vendor's product requests (`kind: 'product_request'`,
 * AECI-1377 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.6).
 *
 * Written by `PATCH /api/admin/product-requests/:id` in the decision batch, to the
 * requesting vendor (registry id `portal-product-request-decided`). The seat that
 * asked is also emailed (`product-request-decided`). Every field is a snapshot
 * taken at decision time.
 *
 *   - `event`: the decision, `added`, `already_listed` or `declined`.
 *   - `request_name`: the name the vendor typed.
 *   - `product`: the catalog product an `added` or `already_listed` decision linked,
 *     `null` on `declined`. On `already_listed` its `name` is the catalog name.
 *   - `context_product`: the vendor's own product the request came from. The call to
 *     action is its Integrations tab with `?create=open&counterpart={product.slug}`.
 *   - `reason`: the decline reason, which the vendor is shown (ruled 2026-10-15).
 *     `null` on the other two. Never an internal note.
 */
export const VendorProductRequestNotificationSchema = z.object({
  kind: z.literal('product_request'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  event: z.enum(PRODUCT_REQUEST_OUTCOMES),
  request_id: z.string().uuid(),
  request_name: z.string(),
  product: NotificationProductRefSchema.nullable(),
  context_product: NotificationProductRefSchema.nullable(),
  reason: z.string().nullable(),
  created_at: z.string(),
});
export type VendorProductRequestNotification = z.infer<
  typeof VendorProductRequestNotificationSchema
>;

/**
 * The other company wrote on a private row thread (`kind: 'thread_message'`,
 * AECI-1539 / `STAGE_2_ATTESTATIONS_SPEC.md` §15.8, registry id
 * `portal-thread-message`).
 *
 * Written by `POST /api/vendor/claims/:claimId/thread/messages` (AECI-1535) as a
 * `notification.sent` audit row in the SAME batch as the message, one per message,
 * to the other company on the thread. Nothing is emailed for it on its own: the
 * daily digest carries a line instead (AECI-1537). Every field is a snapshot taken
 * at post time. **The row never carries the message** (§15.7): the portal reads the
 * text live from the thread, under its own guard. The portal links the row to the
 * thread's page by `thread_id` (AECI-1551).
 */
export const VendorThreadMessageNotificationSchema = z.object({
  kind: z.literal('thread_message'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  thread_id: z.string().uuid(),
  message_id: z.string().uuid(),
  claim_id: z.string().uuid(),
  integration_id: z.string().uuid(),
  data_object: NotificationProductRefSchema,
  /** The sending company's name at post time. */
  from_vendor_name: z.string().nullable(),
  pair_path: z.string().nullable(),
  created_at: z.string(),
});
export type VendorThreadMessageNotification = z.infer<typeof VendorThreadMessageNotificationSchema>;

/**
 * A private row thread closed (`kind: 'thread_closed'`, AECI-1548 /
 * `STAGE_2_ATTESTATIONS_SPEC.md` §15.8, registry id `portal-thread-closed`).
 *
 * Written in the close's batch, one row per company on the thread, for every
 * close reason (§15.10). The portal links it to the thread's page by id
 * (`GET /api/vendor/threads/:threadId`), one way a vendor reaches a thread whose
 * row was deleted. The Conversations list is the other (AECI-1551). `data_object` is `null` only when neither the claim nor
 * the thread's anchor snapshot names one. **The row never carries a message**
 * (§15.7).
 */
export const VendorThreadClosedNotificationSchema = z.object({
  kind: z.literal('thread_closed'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  thread_id: z.string().uuid(),
  closed_reason: ThreadClosedReasonSchema,
  data_object: NotificationProductRefSchema.nullable(),
  /** The company on the other side of the thread, at close time. */
  other_vendor_name: z.string().nullable(),
  /** AECI-2452: why a `claim_removed` close happened, when it was not a delete.
   *  `integration_moved`: AECi moved the integration to another product and this
   *  company left it (§4.9.9, ruling 6). `null` on every other close. */
  cause: ThreadCloseCauseSchema.nullable().default(null),
  created_at: z.string(),
});
export type VendorThreadClosedNotification = z.infer<typeof VendorThreadClosedNotificationSchema>;

/** One row of the feed. Discriminated on `kind`; see the attestation member for
 *  why its `kind` may be absent. `integration_claim` joined in AECI-1005
 *  (`VendorIntegrationClaimNotificationSchema` in `./integration-claims`), and
 *  `integration_retire` in AECI-1010 (`./integration-retire`), and
 *  `integration_update` in AECI-1006 (`./integration-edits`), and
 *  `integration_create` in AECI-1011 (`./integration-create`), and `claim_added` in
 *  AECI-1153 (above), and `review` and `review_response` in AECI-1180 (above), and
 *  `aeci_override` in AECI-1159 (above), and `product_request` in AECI-1377 (above), and
 *  `thread_message` in AECI-1539, and `thread_closed` in AECI-1548 (above), and
 *  `review_update` in AECI-1613 (above). */
export const VendorNotificationSchema = z.union([
  VendorContestNotificationSchema,
  VendorIntegrationClaimNotificationSchema,
  VendorIntegrationRetireNotificationSchema,
  VendorIntegrationUpdateNotificationSchema,
  VendorIntegrationCreateNotificationSchema,
  VendorClaimAddedNotificationSchema,
  VendorReviewNotificationSchema,
  VendorReviewResponseNotificationSchema,
  VendorReviewUpdateNotificationSchema,
  VendorAeciOverrideNotificationSchema,
  VendorProductRequestNotificationSchema,
  VendorThreadMessageNotificationSchema,
  VendorThreadClosedNotificationSchema,
  // AECI-2042: a veto or a Sync Service pair report.
  VendorPairRightNotificationSchema,
  // AECI-2453: an integration moved to another product (§4.9.7).
  VendorIntegrationMoveNotificationSchema,
  // AECI-2449: a move request sent to AECi, and AECi's answer (§4.9.8).
  VendorIntegrationMoveRequestNotificationSchema,
  VendorAttestationNotificationSchema,
]);
export type VendorNotification = z.infer<typeof VendorNotificationSchema>;

/** Narrow a feed row to the attestation member. `kind` absent counts as
 *  attestation, which is what every pre-AECI-1008 row is. Every other member
 *  carries an explicit `kind`, so this names them rather than testing for one.
 *  **A new member must be named here**, or its rows read as attestation rows
 *  (`claim_added` since AECI-1153, `review` and `review_response` since
 *  AECI-1180, `aeci_override` since AECI-1159, `product_request` since AECI-1377,
 *  `thread_message` since AECI-1539, `thread_closed` since AECI-1548,
 *  `review_update` since AECI-1613, `integration_move` since AECI-2453,
 *  `integration_move_request` since AECI-2449). */
export function isAttestationNotification(
  notification: VendorNotification,
): notification is VendorAttestationNotification {
  return (
    notification.kind !== 'contest' &&
    notification.kind !== 'integration_claim' &&
    notification.kind !== 'integration_retire' &&
    notification.kind !== 'integration_update' &&
    notification.kind !== 'integration_create' &&
    notification.kind !== 'claim_added' &&
    notification.kind !== 'review' &&
    notification.kind !== 'review_response' &&
    notification.kind !== 'review_update' &&
    notification.kind !== 'aeci_override' &&
    notification.kind !== 'product_request' &&
    notification.kind !== 'thread_message' &&
    notification.kind !== 'thread_closed' &&
    notification.kind !== 'pair_right' &&
    notification.kind !== 'integration_move' &&
    notification.kind !== 'integration_move_request'
  );
}

export const ListVendorNotificationsResponseSchema = z.object({
  notifications: z.array(VendorNotificationSchema),
});
export type ListVendorNotificationsResponse = z.infer<typeof ListVendorNotificationsResponseSchema>;
