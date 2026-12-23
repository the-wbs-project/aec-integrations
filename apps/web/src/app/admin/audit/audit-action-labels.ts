/**
 * `audit_log.action` rendered in English (AECI-694).
 *
 * The audit trail printed the raw token (`vendor_entitlement.expiry_warned`) in
 * monospace and nothing else, which made the platform's only ledger readable
 * exclusively by someone who already knew the vocabulary. This maps the ~40
 * strings actually written by the API to a short sentence-case phrase. The raw
 * token stays on screen underneath it: an operator correlating a row against a
 * log line or a `db.batch` still needs the exact value.
 *
 * ── THE FALLBACK IS LOAD-BEARING, NOT POLITENESS ─────────────────────────────
 * `AdminAuditRowSchema.action` is a plain `z.string()` and `entity_type` carries
 * no CHECK, both on purpose: a new writer anywhere in the API must not turn this
 * screen into a 500 (`packages/shared/src/api/admin-vendors.ts`). On top of that
 * `audit_log` is hard-excluded from the retention prune, so today's reader is
 * parsing rows written by code that no longer exists. An unmapped action
 * therefore has to render as something sensible, which is what
 * {@link humanizeAction} does. Never convert this map to a closed union.
 *
 * ── WHAT THIS CANNOT SAY, AND WHY ────────────────────────────────────────────
 * `metadata` is NOT on the wire. `GET /api/admin/vendors/:id/audit` selects
 * `before_state` / `after_state` and deliberately omits `metadata`, so `source`,
 * `vendor_id`, the changed `fields` array and any operator `reason` are all
 * invisible here. Descriptions must be derivable from `action` alone; anything
 * richer ("changed 3 fields", "via the vendor portal") needs the handler and the
 * response schema to carry metadata first, which is a separate API change.
 *
 * One action family is TEMPLATED at its call site and so is expanded here
 * rather than pattern-matched:
 *   - `${seatRole}.banned|unbanned` for `reviewer` / `vendor_admin`
 *     (admin-reviewers.ts, role-aware since AECI-524)
 *
 * `category.created` / `audience.created` / `phase.created` were templated in
 * promote.ts too. Promote stopped minting terms in AECI-1048, so nothing writes
 * them now. They stay mapped because `audit_log` rows are kept four years and production
 * holds rows with them.
 */

import { compareText } from '@aeci/shared/text-sort';

/**
 * The closed part of an open vocabulary. Keys are exactly the action strings
 * emitted by an `auditInsert` call site in `apps/api/src`; the values are what an
 * operator reads.
 */
const ACTION_LABELS: Readonly<Record<string, string>> = {
  // ── Catalog, written by the promote Workflow (actor: system) ──────────────
  'vendor.created': $localize`:@@admin.audit.action.vendorCreated:Vendor added to the catalog`,
  'vendor.updated': $localize`:@@admin.audit.action.vendorUpdated:Vendor record updated`,
  // AECI-1415: the one action that moves ownership back to AECi.
  'vendor.records_returned': $localize`:@@admin.audit.action.vendorRecordsReturned:Vendor records returned to AECi`,
  // AECI-1623: suspend, then terminate. `entity_type` is `vendor_suspension`.
  'vendor.suspended': $localize`:@@admin.audit.action.vendorSuspended:Vendor suspended`,
  'vendor.suspension_notice_sent': $localize`:@@admin.audit.action.vendorSuspensionNoticeSent:Suspension notice confirmed sent`,
  'vendor.suspension_stage_2_started': $localize`:@@admin.audit.action.vendorSuspensionStage2:Suspension stage 2 started`,
  'vendor.suspension_lifted': $localize`:@@admin.audit.action.vendorSuspensionLifted:Vendor suspension lifted`,
  'vendor.abuse_cost_logged': $localize`:@@admin.audit.action.vendorAbuseCostLogged:Abuse cost logged`,
  'vendor.abuse_cost_voided': $localize`:@@admin.audit.action.vendorAbuseCostVoided:Abuse cost voided`,
  'vendor.terminated': $localize`:@@admin.audit.action.vendorTerminated:Vendor terminated`,
  'vendor.termination_refund_paid': $localize`:@@admin.audit.action.vendorTerminationRefundPaid:Termination refund paid`,
  'vendor.termination_refund_failed': $localize`:@@admin.audit.action.vendorTerminationRefundFailed:Termination refund failed`,
  // AECI-1618: the claim end, the removal job, the operator hold and the owner's election.
  'vendor.claim_ended': $localize`:@@admin.audit.action.vendorClaimEnded:Vendor claim ended`,
  'vendor.claim_restored': $localize`:@@admin.audit.action.vendorClaimRestored:Vendor claim restored`,
  'vendor.brand_assets_removed': $localize`:@@admin.audit.action.vendorBrandAssetsRemoved:Vendor-set logos removed`,
  'vendor.brand_assets_removal_completed': $localize`:@@admin.audit.action.vendorBrandAssetsRemovalCompleted:Logo removal completed`,
  'vendor.brand_assets_hold_set': $localize`:@@admin.audit.action.vendorBrandAssetsHoldSet:Logo removal held`,
  'vendor.brand_assets_hold_lifted': $localize`:@@admin.audit.action.vendorBrandAssetsHoldLifted:Logo removal hold lifted`,
  'product.authored_content_removed': $localize`:@@admin.audit.action.productAuthoredContentRemoved:Vendor text removed by election`,
  'product.created': $localize`:@@admin.audit.action.productCreated:Product added to the catalog`,
  'product.updated': $localize`:@@admin.audit.action.productUpdated:Product record updated`,
  'product.extension_created': $localize`:@@admin.audit.action.productExtensionCreated:Product extension created`,
  'product.module_linked': $localize`:@@admin.audit.action.productModuleLinked:Product linked to its platform`,
  'product.module_unlinked': $localize`:@@admin.audit.action.productModuleUnlinked:Product unlinked from its platform`,
  'product.data_objects_updated': $localize`:@@admin.audit.action.productDataObjectsUpdated:Product data list updated`,
  'integration.created': $localize`:@@admin.audit.action.integrationCreated:Integration added`,
  'integration.updated': $localize`:@@admin.audit.action.integrationUpdated:Integration updated`,
  'integration.retired': $localize`:@@admin.audit.action.integrationRetired:Integration retired`,
  'integration.restored': $localize`:@@admin.audit.action.integrationRestored:Integration restored`,
  // Historical since AECI-1048: promote no longer mints taxonomy terms.
  'category.created': $localize`:@@admin.audit.action.categoryCreated:Category term created`,
  'audience.created': $localize`:@@admin.audit.action.audienceCreated:Audience term created`,
  'phase.created': $localize`:@@admin.audit.action.phaseCreated:Phase term created`,
  'promote.blocked': $localize`:@@admin.audit.action.promoteBlocked:Promote blocked by a guard`,
  // AECI-1416: a new product for an owned vendor, stored for the owner to decide.
  'product_proposal.created': $localize`:@@admin.audit.action.productProposalCreated:Product proposed to the vendor`,
  // AECI-1417: the owner's decision.
  'product_proposal.accepted': $localize`:@@admin.audit.action.productProposalAccepted:Proposed product accepted by the vendor`,
  'product_proposal.declined': $localize`:@@admin.audit.action.productProposalDeclined:Proposed product declined by the vendor`,

  // ── Claims and vendor positions ───────────────────────────────────────────
  //
  // The ACTION KEYS stay `attestation.*` — they are `audit_log.action` values
  // already written to rows this panel still has to render, and nothing prunes
  // that table (§26.6). Renaming a key would orphan every historical row behind
  // the humanized fallback.
  //
  // The LABELS say "position", which is the word the vendor portal has always
  // shown for the same act: `vendor.attest.live.cleared` renders "Position
  // withdrawn." and `vendor.attest.stance.none` renders "No position yet". These
  // two labels were the only place in the whole rendered site — public, portal,
  // console — that said "attestation" at a reader, so they were the only place
  // the console disagreed with the portal about what a vendor had just done.
  'claim.created': $localize`:@@admin.audit.action.claimCreated:Integration claim recorded`,
  'claim.deleted': $localize`:@@admin.audit.action.claimDeleted:Integration claim removed`,
  'claim.converted': $localize`:@@admin.audit.action.claimConverted:Claim reassigned to the vendor`,
  'attestation.created': $localize`:@@admin.audit.action.attestationCreated:Vendor position added`,
  'attestation.retracted': $localize`:@@admin.audit.action.attestationRetracted:Vendor position withdrawn`,
  'claim_owner_answer.created': $localize`:@@admin.audit.action.ownerFlowAnswered:Owner answered a data flow`,
  'claim_owner_answer.retracted': $localize`:@@admin.audit.action.ownerFlowAnswerCleared:Owner answer on a data flow withdrawn`,
  'claim_aeci_correction.created': $localize`:@@admin.audit.action.flowCorrected:AECi corrected a data flow`,
  'claim_aeci_correction.retracted': $localize`:@@admin.audit.action.flowCorrectionLifted:AECi lifted a data flow correction`,

  // ── Product versions, written from the vendor portal ──────────────────────
  'product_version.created': $localize`:@@admin.audit.action.versionCreated:Product version added`,
  'product_version.updated': $localize`:@@admin.audit.action.versionUpdated:Product version updated`,
  'product_version.deleted': $localize`:@@admin.audit.action.versionDeleted:Product version removed`,

  // ── "Looks right" (AECI-1216): a seat confirmed a record with no change ────
  'vendor.reviewed': $localize`:@@admin.audit.action.vendorReviewed:Vendor confirmed company details`,
  'product.reviewed': $localize`:@@admin.audit.action.productReviewed:Vendor confirmed product details`,
  'product.integrations_reviewed': $localize`:@@admin.audit.action.productIntegrationsReviewed:Vendor confirmed integration list`,

  // ── Reviews ───────────────────────────────────────────────────────────────
  'review.submitted': $localize`:@@admin.audit.action.reviewSubmitted:Review submitted`,
  'review.approved': $localize`:@@admin.audit.action.reviewApproved:Review approved`,
  'review.rejected': $localize`:@@admin.audit.action.reviewRejected:Review rejected`,
  // AECI-1643: an admin took a published review down.
  'review.removed': $localize`:@@admin.audit.action.reviewRemoved:Published review removed`,

  // ── Requests (the form to Linear pipeline) ────────────────────────────────
  'vendor_request.created': $localize`:@@admin.audit.action.requestCreated:Request filed`,
  // AECI-1435: an anonymous claim or listing request waiting on its emailed link.
  'request_confirmation.created': $localize`:@@admin.audit.action.requestConfirmationCreated:Confirm link emailed`,
  'request_confirmation.confirmed': $localize`:@@admin.audit.action.requestConfirmationConfirmed:Request confirmed by email`,
  'request_confirmation.expired': $localize`:@@admin.audit.action.requestConfirmationExpired:Expired confirm links removed`,
  // AECI-1636: the daily sweep removed the IP address and browser from acceptances
  // older than 90 days. One row per batch, no vendor.
  'agreement.evidence_removed': $localize`:@@admin.audit.action.agreementEvidenceRemoved:IP address and browser removed from acceptances`,
  // AECI-1637: the sign-in Terms of Service acceptance, and its 90-day evidence sweep.
  'terms.accepted': $localize`:@@admin.audit.action.termsAccepted:Terms of Service accepted`,
  'terms.evidence_removed': $localize`:@@admin.audit.action.termsEvidenceRemoved:IP address and browser removed from Terms acceptances`,
  'vendor_request.resolved': $localize`:@@admin.audit.action.requestResolved:Request approved`,
  'vendor_request.rejected': $localize`:@@admin.audit.action.requestRejected:Request rejected`,
  'vendor_request.status_changed': $localize`:@@admin.audit.action.requestStatusChanged:Request status changed in Linear`,
  // AECI-591: the submit handler or the reconcile sweep linked the request's issue.
  'vendor_request.linear_linked': $localize`:@@admin.audit.action.requestLinearLinked:Linear issue linked to request`,

  // ── Claim approval and the seats it grants ────────────────────────────────
  'vendor_claim.granted': $localize`:@@admin.audit.action.claimGranted:Vendor claim approved`,
  'vendor_claim.rejected': $localize`:@@admin.audit.action.claimRejected:Vendor claim rejected`,
  'vendor_claim.seat_revoked': $localize`:@@admin.audit.action.seatRevoked:Portal seat revoked`,
  // AECI-1368: a claim routed to the company's owners, accepted by one of them, or
  // handed back to AECi by the 7-day fallback cron.
  'vendor_claim.owner_accepted': $localize`:@@admin.audit.action.claimOwnerAccepted:Vendor claim accepted by a company owner`,
  'vendor_claim.owner_fallback': $localize`:@@admin.audit.action.claimOwnerFallback:Vendor claim handed back to AECi after owner review`,
  // AECI-739. These rows carry the operator note in `before_state`/`after_state`,
  // which is what makes the audit trail the note's HISTORY rather than the column.
  // They surface here because `/admin/vendors/:id`'s trail is scoped partly by
  // `entity_type='vendor_request'` over the vendor's claims.
  'vendor_claim.note_updated': $localize`:@@admin.audit.action.claimNoteUpdated:Operator note updated on a claim`,
  // AECI-740. The pair to `seat_revoked`, and the only row that records a seat
  // being CREATED outside a claim grant. The label says "no entitlement" out loud
  // because that is the whole distinction from `vendor_claim.granted` directly
  // above it — the same action from the reader's point of view, minus the paid
  // account (`STAGE_2_SPEC.md` §8.9(2)).
  'vendor_seat.provisioned': $localize`:@@admin.audit.action.seatProvisioned:Portal seat added (no entitlement)`,
  'vendor_seat.invited': $localize`:@@admin.audit.action.seatInvited:Seat invitation sent`,
  'vendor_seat.invite_resent': $localize`:@@admin.audit.action.seatInviteResent:Seat invitation re-sent`,
  'vendor_seat.invite_revoked': $localize`:@@admin.audit.action.seatInviteRevoked:Seat invitation revoked`,
  'vendor_seat.invite_accepted': $localize`:@@admin.audit.action.seatInviteAccepted:Seat invitation accepted`,
  // AECI-2405. `entity_type = 'vendor'`; `metadata.target_user_id` names the account.
  'vendor_seat.grant_refused': $localize`:@@admin.audit.action.seatGrantRefused:Seat refused: a sign-in we could not confirm`,

  // ── Integration field contests (AECI-1008). `entity_type` on these rows is
  //    `integration_field_challenge`. An accept by AECi writes no catalog data,
  //    so its label says the decision was recorded, not that the field changed.
  'integration.contest.submitted': $localize`:@@admin.audit.action.contestSubmitted:Change request filed`,
  'integration.contest.withdrawn': $localize`:@@admin.audit.action.contestWithdrawn:Change request withdrawn`,
  'integration.contest.accepted': $localize`:@@admin.audit.action.contestAccepted:Change request accepted`,
  'integration.contest.declined': $localize`:@@admin.audit.action.contestDeclined:Change request declined`,
  // AECI-591: the accept handler or the reconcile sweep linked the `REVIEW - ` issue.
  'integration.contest.linear_linked': $localize`:@@admin.audit.action.contestLinearLinked:Linear issue linked to change request`,
  // AECI-1009. `lapsed` is a contest the owner left unanswered for 30 days, turned
  // into a decline by the protest that followed. The protest decisions are advice.
  'integration.contest.lapsed': $localize`:@@admin.audit.action.contestLapsed:Change request unanswered for 30 days`,
  'integration.contest.protested': $localize`:@@admin.audit.action.contestProtested:Change request appealed to AEC Integrations`,
  'integration.contest.protest_replied': $localize`:@@admin.audit.action.contestProtestReplied:Owner replied to an appeal`,
  'integration.contest.protest_withdrawn': $localize`:@@admin.audit.action.contestProtestWithdrawn:Appeal withdrawn`,
  'integration.contest.protest_upheld': $localize`:@@admin.audit.action.contestProtestUpheld:Appeal: AEC Integrations agreed with the submitter`,
  'integration.contest.protest_rejected': $localize`:@@admin.audit.action.contestProtestRejected:Appeal: AEC Integrations agreed with the owner`,

  // ── Entitlements. `entity_id` on these rows is the VENDOR id, not the
  //    entitlement row id, so the whole trail shares one index key. ──────────
  'vendor_entitlement.set': $localize`:@@admin.audit.action.entitlementSet:Entitlement set`,
  'vendor_entitlement.renewed': $localize`:@@admin.audit.action.entitlementRenewed:Entitlement renewed`,
  'vendor_entitlement.cleared': $localize`:@@admin.audit.action.entitlementCleared:Entitlement cleared`,
  'vendor_entitlement.granted': $localize`:@@admin.audit.action.entitlementGranted:Entitlement granted with a claim approval`,
  'vendor_entitlement.expiry_warned': $localize`:@@admin.audit.action.entitlementExpiryWarned:Entitlement expiry warning sent`,
  // The retired display-only plan price overrides (§13.13, retired by AECI-1357).
  // Kept so historical rows still render. `entity_id` is the vendor id.
  'vendor_plan_pricing.set': $localize`:@@admin.audit.action.planPricingSet:Plan price override set`,
  'vendor_plan_pricing.cleared': $localize`:@@admin.audit.action.planPricingCleared:Plan price reset to default`,
  // The billing account (AECI-1351). `entity_id` is the ACCOUNT id; `vendor_id` names the vendor.
  'billing_account.created': $localize`:@@admin.audit.action.billingAccountCreated:Billing account created`,
  // AECI-1389: an owner set or cleared the billing email. Before/after hold the address.
  'billing_account.email_changed': $localize`:@@admin.audit.action.billingEmailChanged:Billing email changed`,
  'vendor.legal_name_changed': $localize`:@@admin.audit.action.legalNameChanged:Company legal name changed`,
  // AECI-1354: the one-off back-fill wrote the account and its licenses (`after_state`).
  'billing_account.backfilled': $localize`:@@admin.audit.action.billingAccountBackfilled:Billing account and subscriptions back-filled`,
  // Licenses (AECI-1352). Filed under the billing account; `metadata.license_id` names
  // the license, and `product_id` the product it is or was on.
  'license.granted': $localize`:@@admin.audit.action.licenseGranted:Subscription granted`,
  'license.assigned': $localize`:@@admin.audit.action.licenseAssigned:Subscription put on a product`,
  'license.unassigned': $localize`:@@admin.audit.action.licenseUnassigned:Subscription taken off a product early`,
  'license.release_at_renewal_set': $localize`:@@admin.audit.action.licenseReleaseSet:Subscription set to free at renewal`,
  'license.release_at_renewal_cleared': $localize`:@@admin.audit.action.licenseReleaseCleared:Subscription no longer freed at renewal`,
  'license.cancel_at_term_end_set': $localize`:@@admin.audit.action.licenseCancelSet:Subscription set to end at term end`,
  'license.cancel_at_term_end_cleared': $localize`:@@admin.audit.action.licenseCancelCleared:Subscription set to renew again`,
  'license.lapsed': $localize`:@@admin.audit.action.licenseLapsed:Subscription ended at term end`,
  'license.released': $localize`:@@admin.audit.action.licenseReleased:Subscription released`,
  'license.revoked': $localize`:@@admin.audit.action.licenseRevoked:Subscription ended by AECi`,
  'license.banned': $localize`:@@admin.audit.action.licenseBanned:Subscription ended: vendor banned`,
  'license.term_changed': $localize`:@@admin.audit.action.licenseTermChanged:Subscription term changed`,
  // AECI-1373: early-unassign requests. Filed under the billing account like the rest.
  'license.release_requested': $localize`:@@admin.audit.action.licenseReleaseRequested:Early unassign requested`,
  'license.release_approved': $localize`:@@admin.audit.action.licenseReleaseApproved:Early unassign approved, subscription back in the pool`,
  'license.release_declined': $localize`:@@admin.audit.action.licenseReleaseDeclined:Early unassign declined`,
  // AECI-1356 cutover: the back-fill copied the entitlement's expiry-notice stamp onto
  // the vendor's live licenses (`metadata.license_ids`).
  'license.expiry_stamp_reconciled': $localize`:@@admin.audit.action.licenseExpiryStampReconciled:Plan-ending notice marked as sent on subscriptions`,
  'license.expiry_warned': $localize`:@@admin.audit.action.licenseExpiryWarned:Subscription end reminder sent`,

  // ── Moderation. Role-aware since AECI-524: the same endpoint writes
  //    `reviewer.*` or `vendor_admin.*` depending on the target's role. ──────
  'reviewer.banned': $localize`:@@admin.audit.action.reviewerBanned:Reviewer banned`,
  'reviewer.unbanned': $localize`:@@admin.audit.action.reviewerUnbanned:Reviewer reinstated`,
  'vendor_admin.banned': $localize`:@@admin.audit.action.vendorAdminBanned:Vendor admin banned`,
  'vendor_admin.unbanned': $localize`:@@admin.audit.action.vendorAdminUnbanned:Vendor admin reinstated`,

  // ── Accounts ──────────────────────────────────────────────────────────────
  'profile.created': $localize`:@@admin.audit.action.profileCreated:Account profile created`,
  'profile.updated': $localize`:@@admin.audit.action.profileUpdated:Account profile updated`,
  'account.deleted': $localize`:@@admin.audit.action.accountDeleted2:Account deleted`,

  // ── My stack (AECI-2216). The rows name the kind of change only, never a product or
  // a label (`MY_STACK_SPEC.md` §4.3), so the descriptions say no more than that.
  'stack.item_added': $localize`:@@admin.audit.action.stackItemAdded:Product saved to stack`,
  'stack.item_removed': $localize`:@@admin.audit.action.stackItemRemoved:Product removed from stack`,
  'stack.item_moved': $localize`:@@admin.audit.action.stackItemMoved:Stack product moved to another group`,
  'stack.group_created': $localize`:@@admin.audit.action.stackGroupCreated:Stack group created`,
  'stack.group_renamed': $localize`:@@admin.audit.action.stackGroupRenamed:Stack group renamed`,
  'stack.group_deleted': $localize`:@@admin.audit.action.stackGroupDeleted:Stack group deleted`,
  'stack.groups_reordered': $localize`:@@admin.audit.action.stackGroupsReordered:Stack groups reordered`,
  'stack.deleted': $localize`:@@admin.audit.action.stackDeleted:Whole stack deleted`,
  'stack.notice_seen': $localize`:@@admin.audit.action.stackNoticeSeen:Stack privacy notice shown`,
  'stack.totals_switch_changed': $localize`:@@admin.audit.action.stackTotalsSwitchChanged:Stack vendor-totals switch changed`,
  'stack.employer_deleted': $localize`:@@admin.audit.action.stackEmployerDeleted:Stack deleted on an employer's notice`,
  'stack.restore_replayed': $localize`:@@admin.audit.action.stackRestoreReplayed:Stack deletion re-run after a database restore`,

  // ── Connector lane (AECI-720 flips, AECI-714 sync) ────────────────────────
  // The sync row is included deliberately: on `/admin/connectors/:id` it is the
  // durable record of when a vendor's feed last delivered anything, so it must
  // read as prose rather than fall through `humanizeAction` to "Connector
  // catalog synced".
  'connector_catalog.managed_by_vendor': $localize`:@@admin.audit.action.connectorHandedToVendor:Catalogue handed to a vendor (review lane frozen)`,
  'connector_catalog.managed_by_review': $localize`:@@admin.audit.action.connectorReclaimed:Catalogue reclaimed (review lane re-opened)`,
  'connector_catalog.synced': $localize`:@@admin.audit.action.connectorSynced:Catalogue feed delivered`,
  // AECI-724. Filed under the catalogue, so it sits on the same tab as the handover.
  'connector_mapping.updated': $localize`:@@admin.audit.action.connectorMappingUpdated:Listing mapping edited`,

  // ── Email (AECI-1224) ─────────────────────────────────────────────────────
  'notification_settings.updated': $localize`:@@admin.audit.action.notificationSwitchUpdated:Sending switch changed`,

  // ── Copyright notices (AECI-1665) ─────────────────────────────────────────
  'dmca_notice.created': $localize`:@@admin.audit.action.dmcaNoticeCreated:Copyright notice logged`,
  'dmca_notice.updated': $localize`:@@admin.audit.action.dmcaNoticeUpdated:Copyright notice edited`,

  // ── Litigation holds (AECI-1638) ──────────────────────────────────────────
  'litigation_hold.placed': $localize`:@@admin.audit.action.litigationHoldPlaced:Litigation hold placed`,
  'litigation_hold.released': $localize`:@@admin.audit.action.litigationHoldReleased:Litigation hold released`,

  // ── System ────────────────────────────────────────────────────────────────
  'notification.sent': $localize`:@@admin.audit.action.notificationSent:Notification sent`,
  'retention.pruned': $localize`:@@admin.audit.action.retentionPruned:Old records pruned`,
  // The daily IndexNow drain (AECI-826 / AECI-1136). One row per run that removed
  // buffered URLs — either because they were submitted to Bing/Yandex, or because
  // they aged out unsent. `metadata.reason` tells the two apart, and metadata is
  // not on this wire, so the label has to cover both honestly.
  'indexnow.drained': $localize`:@@admin.audit.action.indexnowDrained:Search-engine ping queue drained`,
  // AECI-946. The operator side of the same problem IndexNow solves for Bing and
  // Yandex: Google accepts no ping, so a row is cleared by hand from
  // `/admin/reindex`. One row per URL cleared. Since AECI-1185 the clear says
  // whether indexing was requested (`metadata.outcome`), and only a `requested`
  // clear writes a `recrawl_submissions` row. Metadata is not on this wire, so
  // the label covers both outcomes and claims no request.
  'reindex.cleared': $localize`:@@admin.audit.action.reindexCleared:Re-index worklist row cleared`,
  // AECI-1236: the daily URL Inspection run removing worklist rows Google had
  // already re-crawled since the page changed. One summary row per batch, with
  // every cleared URL in `metadata.rows`.
  'reindex.auto_cleared': $localize`:@@admin.audit.action.reindexAutoCleared:Re-index rows cleared by the daily Google check`,
  // AECI-2585: Search Console answered "Quota exceeded" during a manual run, recorded
  // through the admin MCP tool `reindex_record_quota_stop`. The URL stays queued.
  'reindex.quota_stopped': $localize`:@@admin.audit.action.reindexQuotaStopped:Search Console quota stop recorded`,
};

/**
 * Turn an unmapped `entity.verb` token into a readable phrase:
 * `data_object.created` becomes "Data object created".
 *
 * Deliberately dumb. It is a graceful degradation for an action this build has
 * never heard of, not a second vocabulary, so it must never guess at meaning.
 */
function humanizeAction(action: string): string {
  const words = action.replace(/[._]+/g, ' ').trim();
  if (!words) return action;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What happened, in English. Never throws and never returns an empty string. */
export function describeAuditAction(action: string): string {
  return ACTION_LABELS[action] ?? humanizeAction(action);
}

/** True when this build recognises the action. Used only by the spec, to assert
 *  the map and the fallback are exercised separately. */
export function isKnownAuditAction(action: string): boolean {
  return action in ACTION_LABELS;
}

/**
 * Every action this build has a label for, A to Z. The suggestion list behind
 * the `/admin/audit` action filter (AECI-653). A suggestion only: the filter is
 * a free string, because the ledger holds actions this map has never heard of.
 */
export function knownAuditActions(): readonly string[] {
  return Object.keys(ACTION_LABELS).sort(compareText);
}
