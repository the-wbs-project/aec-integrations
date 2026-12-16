/**
 * Every vendor-scoped `audit_log.action` (AECI-1192, `DATABASE_SCHEMA.md` §8.4).
 *
 * A row with one of these actions is ABOUT a vendor, so its writer must set
 * `audit_log.vendor_id`. `apps/api/src/routes/audit-vendor-id-writers.spec.ts`
 * fails the build when a writer of a listed action omits it, and when a
 * `/api/vendor/*` route writes an audit row without `vendorAuditEntry`.
 *
 * AECI-1194 reuses this list as the allow-list for the vendor change-history
 * read: only `receipt: true` actions are shown to the vendor.
 *
 * `kind` names the usual writer, for the history page's "who" column default:
 *  - `vendor-edit`: a vendor seat changed its own records through the portal;
 *  - `aeci-override`: an AECi operator acted on something the vendor holds;
 *  - `system`: a cron, a sweep or an ops tool, with no human actor.
 * Several actions have more than one writer (`product.updated` is written by a
 * vendor edit, an admin logo override and a seat hand-back). The row's own
 * `actor_type` and `metadata.source` decide which one a given row is. `kind` is
 * only the default.
 *
 * Adding a vendor-scoped action means adding it here. The spec then holds its
 * writer to the `vendor_id` rule.
 */

/** Who usually writes the action. See the module comment. */
export type AuditVendorActionKind = 'vendor-edit' | 'aeci-override' | 'system';

/** One registry entry. `receipt` says whether the vendor's history shows it. */
export interface AuditVendorAction {
  kind: AuditVendorActionKind;
  receipt: boolean;
}

/** The registry. Keys are `audit_log.action` values. */
export const AUDIT_VENDOR_ACTIONS = {
  // ── The vendor's company and product records ──────────────────────────────
  'vendor.updated': { kind: 'vendor-edit', receipt: true },
  'vendor.reviewed': { kind: 'vendor-edit', receipt: true },
  'product.updated': { kind: 'vendor-edit', receipt: true },
  'product.reviewed': { kind: 'vendor-edit', receipt: true },
  'product.integrations_reviewed': { kind: 'vendor-edit', receipt: true },
  'product_version.created': { kind: 'vendor-edit', receipt: true },
  'product_version.updated': { kind: 'vendor-edit', receipt: true },
  'product_version.deleted': { kind: 'vendor-edit', receipt: true },
  // AECI-1417: an owner decides a product proposal (`routes/vendor-proposals.ts`). Both
  // are the vendor's own acts, so both are receipts. The accept's `product.created`
  // row is not listed: promote writes that action too, with no vendor on it.
  // AECI-1618. The claim ended or came back, the daily job removed vendor-set logos, an
  // operator held or lifted that, and an owner seat blanked its text after Managed ended.
  // The operator hold is internal, so it is not a receipt.
  'vendor.claim_ended': { kind: 'aeci-override', receipt: true },
  'vendor.claim_restored': { kind: 'aeci-override', receipt: true },
  'vendor.brand_assets_removed': { kind: 'system', receipt: true },
  'vendor.brand_assets_removal_completed': { kind: 'system', receipt: false },
  'vendor.brand_assets_hold_set': { kind: 'aeci-override', receipt: false },
  'vendor.brand_assets_hold_lifted': { kind: 'aeci-override', receipt: false },
  'product.authored_content_removed': { kind: 'vendor-edit', receipt: true },
  'product_proposal.accepted': { kind: 'vendor-edit', receipt: true },
  'product_proposal.declined': { kind: 'vendor-edit', receipt: true },

  // ── Integrations the vendor owns or attests ───────────────────────────────
  'claim.created': { kind: 'vendor-edit', receipt: true },
  'attestation.created': { kind: 'vendor-edit', receipt: true },
  'attestation.retracted': { kind: 'vendor-edit', receipt: true },
  // AECI-2039: the owner of a Sync Service pair answers a flow on it.
  'claim_owner_answer.created': { kind: 'vendor-edit', receipt: true },
  'claim_owner_answer.retracted': { kind: 'vendor-edit', receipt: true },
  'integration.created': { kind: 'vendor-edit', receipt: true },
  'integration.claimed': { kind: 'vendor-edit', receipt: true },
  'integration.updated': { kind: 'vendor-edit', receipt: true },
  'integration.link_set': { kind: 'vendor-edit', receipt: true },
  'integration.link_removed': { kind: 'vendor-edit', receipt: true },
  'integration.retired': { kind: 'vendor-edit', receipt: true },
  'integration.restored': { kind: 'vendor-edit', receipt: true },
  'connector_mapping.updated': { kind: 'vendor-edit', receipt: true },

  // ── Field contests and protests ───────────────────────────────────────────
  'integration.contest.submitted': { kind: 'vendor-edit', receipt: true },
  'integration.contest.withdrawn': { kind: 'vendor-edit', receipt: true },
  'integration.contest.accepted': { kind: 'vendor-edit', receipt: true },
  'integration.contest.declined': { kind: 'vendor-edit', receipt: true },
  'integration.contest.protested': { kind: 'vendor-edit', receipt: true },
  'integration.contest.protest_replied': { kind: 'vendor-edit', receipt: true },
  'integration.contest.protest_withdrawn': { kind: 'vendor-edit', receipt: true },
  'integration.contest.protest_upheld': { kind: 'aeci-override', receipt: true },
  'integration.contest.protest_rejected': { kind: 'aeci-override', receipt: true },
  // AECI-2042: an endpoint vendor's rights on a Sync Service pair. `vendor_id` is the
  // vendor that filed the veto or the report. The lift and AECi's decisions are AECi's.
  // Five are not receipts: the history read binds every receipt action as a parameter
  // and must stay under D1's cap (`vendor-history.spec.ts`). The portal's report list
  // shows those five states.
  'integration.vetoed': { kind: 'vendor-edit', receipt: true },
  'integration.veto_withdrawn': { kind: 'vendor-edit', receipt: true },
  'integration.veto_lifted': { kind: 'aeci-override', receipt: true },
  'integration.pair_contest.submitted': { kind: 'vendor-edit', receipt: true },
  'integration.pair_contest.withdrawn': { kind: 'vendor-edit', receipt: false },
  'integration.pair_contest.accepted': { kind: 'vendor-edit', receipt: true },
  'integration.pair_contest.declined': { kind: 'vendor-edit', receipt: true },
  'integration.pair_contest.protested': { kind: 'vendor-edit', receipt: false },
  'integration.pair_contest.protest_withdrawn': { kind: 'vendor-edit', receipt: false },
  'integration.pair_contest.protest_upheld': { kind: 'aeci-override', receipt: false },
  'integration.pair_contest.protest_rejected': { kind: 'aeci-override', receipt: false },
  // AECI-2558: a report moved to AECi because its owner's ownership ended. `vendor_id`
  // is the former owner. Not a receipt, for the same cap.
  'integration.pair_contest.rerouted': { kind: 'system', receipt: false },
  // AECI-2192 (ruling 66): the Sync Service's objection to a removal. `vendor_id` is the
  // objecting vendor. Not receipts, for the same D1 parameter cap: the owner's removed
  // list shows the objection and its outcome.
  'integration.veto_objection.filed': { kind: 'vendor-edit', receipt: false },
  'integration.veto_objection.accepted': { kind: 'aeci-override', receipt: false },
  'integration.veto_objection.declined': { kind: 'aeci-override', receipt: false },
  'integration.contest.lapsed': { kind: 'system', receipt: true },
  'integration.contest.rerouted': { kind: 'system', receipt: true },
  'integration.contest.seat_stamp_cleared': { kind: 'system', receipt: true },

  // ── Replies to reviews ────────────────────────────────────────────────────
  'review_response.submitted': { kind: 'vendor-edit', receipt: true },
  'review_response.edited': { kind: 'vendor-edit', receipt: true },
  'review_response.withdrawn': { kind: 'vendor-edit', receipt: true },
  'review_response.approved': { kind: 'aeci-override', receipt: true },
  'review_response.rejected': { kind: 'aeci-override', receipt: true },
  'review_response.removed': { kind: 'aeci-override', receipt: true },

  // ── Seats ─────────────────────────────────────────────────────────────────
  'vendor_seat.invited': { kind: 'vendor-edit', receipt: true },
  'vendor_seat.invite_resent': { kind: 'vendor-edit', receipt: true },
  'vendor_seat.invite_revoked': { kind: 'vendor-edit', receipt: true },
  'vendor_seat.invite_accepted': { kind: 'vendor-edit', receipt: true },
  'vendor_seat.provisioned': { kind: 'aeci-override', receipt: true },
  // AECI-2405: a seat grant refused for a sign-in we could not confirm. Not a receipt:
  // it changed nothing, and the operator follows it up from the alert.
  'vendor_seat.grant_refused': { kind: 'system', receipt: false },
  'vendor_claim.granted': { kind: 'aeci-override', receipt: true },
  'vendor_claim.seat_revoked': { kind: 'aeci-override', receipt: true },
  // A claim routed to the company's owners (AECI-1368, STAGE_2_VENDOR_PORTAL_SPEC.md
  // §11a.10). Both rows carry `vendor_id` = the claimed company. Not receipts: an
  // owner accept rides the same batch as the `vendor_seat.invited` receipt when it
  // mails an invite, and the fallback only moves who decides an undecided claim.
  'vendor_claim.owner_accepted': { kind: 'vendor-edit', receipt: false },
  'vendor_claim.owner_fallback': { kind: 'system', receipt: false },
  'vendor_admin.banned': { kind: 'aeci-override', receipt: true },
  'vendor_admin.unbanned': { kind: 'aeci-override', receipt: true },
  // A seat's own mute setting. About the seat, not the listing.
  'notification_preferences.updated': { kind: 'vendor-edit', receipt: false },

  // ── The plan ──────────────────────────────────────────────────────────────
  'vendor_entitlement.set': { kind: 'aeci-override', receipt: true },
  'vendor_entitlement.granted': { kind: 'aeci-override', receipt: true },
  'vendor_entitlement.renewed': { kind: 'aeci-override', receipt: true },
  'vendor_entitlement.cleared': { kind: 'aeci-override', receipt: true },
  'vendor_entitlement.expiry_warned': { kind: 'system', receipt: true },
  // The display-only price overrides (ruling 2026-10-08, STAGE_2_PAID_TIERS_SPEC.md
  // §13.13), retired by AECI-1357. Kept so historical rows still classify. Not
  // receipts: the row's before/after names the admin's commercial terms.
  'vendor_plan_pricing.set': { kind: 'aeci-override', receipt: false },
  'vendor_plan_pricing.cleared': { kind: 'aeci-override', receipt: false },
  // The billing account licenses sit on (AECI-1351, VENDOR_SIGNUP_PROCESS.md §2
  // decision 18). Created with the first owner seat. Not a receipt: the vendor never
  // acted, and the Billing tab (E5) shows the account itself.
  'billing_account.created': { kind: 'aeci-override', receipt: false },
  // An owner set or cleared the billing email from the Billing tab (AECI-1389, decision
  // 16). A receipt: it is the vendor's own edit. Audit only, no message (ruling
  // 2026-10-16). The history read shows the field name, never the address.
  'billing_account.email_changed': { kind: 'vendor-edit', receipt: true },
  // The company's legal name (AECI-1625): an owner or AECi set or cleared it, or a claim
  // approval filled it while empty. A receipt: the vendor sees who changed it. The value
  // is company data, not personal data, so the row carries it.
  'vendor.legal_name_changed': { kind: 'vendor-edit', receipt: true },
  // The E1.5 back-fill (AECI-1354, `ops:backfill-licenses`): one row per vendor whose
  // account and licenses it wrote. An ops tool, so `system`. Not a receipt.
  'billing_account.backfilled': { kind: 'system', receipt: false },
  // The account was linked to its Stripe customer (AECI-1501, E9.3): the first checkout
  // creates the customer and records its id before Stripe Checkout opens. Not a
  // receipt: an id the vendor never sees.
  'billing_account.stripe_customer_linked': { kind: 'vendor-edit', receipt: false },
  // License changes (AECI-1352, `apps/api/src/lib/license.ts`). Filed under the
  // billing account, with `vendor_id` filled. E5 (AECI-1388) decided: the owner's own
  // license acts (assign, release at renewal) are receipts, shown on the Changes page
  // as the vendor's own edits. `receipt` only feeds the history allow-list; it sends
  // nothing. The rest stay off: E1.4's dual-write would otherwise show every grant
  // twice beside `vendor_entitlement.set`, and the Billing tab shows the licenses.
  'license.granted': { kind: 'aeci-override', receipt: false },
  'license.assigned': { kind: 'vendor-edit', receipt: true },
  'license.unassigned': { kind: 'aeci-override', receipt: false },
  'license.release_at_renewal_set': { kind: 'vendor-edit', receipt: true },
  'license.release_at_renewal_cleared': { kind: 'vendor-edit', receipt: true },
  'license.cancel_at_term_end_set': { kind: 'aeci-override', receipt: false },
  'license.cancel_at_term_end_cleared': { kind: 'aeci-override', receipt: false },
  'license.lapsed': { kind: 'system', receipt: false },
  'license.released': { kind: 'aeci-override', receipt: false },
  'license.revoked': { kind: 'aeci-override', receipt: false },
  // AECI-1589: the ban of a vendor's last unbanned seat ended the license now
  // (`end_reason = 'banned'`). An operator's moderation act. Not a receipt.
  'license.banned': { kind: 'aeci-override', receipt: false },
  // AECI-1353: a license's term moved (the entitlement renewal's dual-write).
  'license.term_changed': { kind: 'aeci-override', receipt: false },
  // AECI-1373 (E4.4): an owner asked to free a license early, and AECi's decision. The
  // approve row is written by the license builder (`unassignLicenseStatements`).
  'license.release_requested': { kind: 'vendor-edit', receipt: false },
  'license.release_approved': { kind: 'aeci-override', receipt: false },
  'license.release_declined': { kind: 'aeci-override', receipt: false },
  // AECI-1356 cutover: `ops:backfill-licenses` copied the entitlement's expiry-notice
  // stamp onto a vendor's live licenses of the same term. One row per vendor. An ops
  // tool, so `system`. Not a receipt.
  'license.expiry_stamp_reconciled': { kind: 'system', receipt: false },
  // A legal agreement accepted (AECI-1362, `lib/agreement-acceptances.ts`): the vendor
  // terms at claim, the Managed Plan Agreement at checkout. Filed under the acceptance,
  // with `vendor_id` filled when the caller knows it. Not a receipt: E5's Billing tab
  // shows the acceptance rows themselves.
  'agreement.accepted': { kind: 'vendor-edit', receipt: false },
  // A license grant waiting for an owner's accept (AECI-1615, `lib/license-grants.ts`).
  // Filed under the grant (`entity_type = 'license_grant'`). None is a receipt, like
  // `agreement.accepted`: the Billing tab shows the grant and the acceptance rows.
  'license_grant.created': { kind: 'aeci-override', receipt: false },
  'license_grant.accepted': { kind: 'vendor-edit', receipt: false },
  'license_grant.withdrawn': { kind: 'aeci-override', receipt: false },
  'license_grant.expired': { kind: 'system', receipt: false },
  // AECI-1356: the expiry sweep warned an account that its licenses end soon. One
  // row per notice, filed under the account. A receipt, like the
  // `vendor_entitlement.expiry_warned` it replaces: "we warned you on date X".
  'license.expiry_warned': { kind: 'system', receipt: true },
  // A claim's acceptances linked to the seat, vendor and billing account at approval
  // (AECI-1367, `linkClaimAcceptanceStatements`). Filed under the claim. Not a receipt.
  'agreement.linked': { kind: 'aeci-override', receipt: false },

  // ── AECi field corrections with a lock (AECI-1237, §11d.5) ────────────────
  // `integration.*` covers both anchor tables, as `integration.updated` does; the
  // row's `entity_type` says which.
  'vendor.field_overridden': { kind: 'aeci-override', receipt: true },
  'vendor.override_lifted': { kind: 'aeci-override', receipt: true },
  'product.field_overridden': { kind: 'aeci-override', receipt: true },
  'product.override_lifted': { kind: 'aeci-override', receipt: true },
  'integration.field_overridden': { kind: 'aeci-override', receipt: true },
  'integration.override_lifted': { kind: 'aeci-override', receipt: true },

  // ── AECi's correction of one data flow (AECI-2139, attestations spec §14.10) ──
  // Filed under the correction (`entity_type 'claim_aeci_correction'`), with the
  // row's owner in `vendor_id`. Not receipts: the history read binds one parameter per
  // receipt action and sits at D1's cap (`vendor-history.spec.ts`). The owner reads the
  // correction in its portal messages and on its flows panel instead.
  'claim_aeci_correction.created': { kind: 'aeci-override', receipt: false },
  'claim_aeci_correction.retracted': { kind: 'aeci-override', receipt: false },

  // ── AECi listing hides (AECI-1238, §11d.6) ────────────────────────────────
  // A company hide writes `vendor.hidden` plus one `product.hidden` per product it
  // cascaded to. The restore mirrors it. Receipts: the vendor sees them in history.
  'vendor.hidden': { kind: 'aeci-override', receipt: true },
  'vendor.restored': { kind: 'aeci-override', receipt: true },
  'product.hidden': { kind: 'aeci-override', receipt: true },
  'product.restored': { kind: 'aeci-override', receipt: true },

  // ── AECi value hides (AECI-1238, §11d.7) ──────────────────────────────────
  // A hide and its end. A clear is an admin restore, an AECi correction, or the
  // vendor's own edit (`metadata.clearKind`), so its `kind` is only the default. The
  // status reply records what AECi told the requester: internal, so not a receipt.
  'vendor.field_hidden': { kind: 'aeci-override', receipt: true },
  'vendor.field_hide_cleared': { kind: 'aeci-override', receipt: true },
  'vendor.field_hide_status_reply': { kind: 'aeci-override', receipt: false },
  'product.field_hidden': { kind: 'aeci-override', receipt: true },
  'product.field_hide_cleared': { kind: 'aeci-override', receipt: true },
  'product.field_hide_status_reply': { kind: 'aeci-override', receipt: false },
  'integration.field_hidden': { kind: 'aeci-override', receipt: true },
  'integration.field_hide_cleared': { kind: 'aeci-override', receipt: true },
  'integration.field_hide_status_reply': { kind: 'aeci-override', receipt: false },

  // ── Connector catalogues ──────────────────────────────────────────────────
  'connector_catalog.managed_by_vendor': { kind: 'aeci-override', receipt: true },
  'connector_catalog.managed_by_review': { kind: 'aeci-override', receipt: true },

  // ── Product requests (AECI-1377, STAGE_2_VENDOR_PORTAL_SPEC.md §4.7.6) ──
  // A vendor asking AECi to add the other product of an integration, and AECi's
  // decision. Not receipts: the vendor's own list and the Messages row show them.
  'product_request.created': { kind: 'vendor-edit', receipt: false },
  'product_request.added': { kind: 'aeci-override', receipt: false },
  'product_request.already_listed': { kind: 'aeci-override', receipt: false },
  'product_request.declined': { kind: 'aeci-override', receipt: false },

  // ── Not receipts ──────────────────────────────────────────────────────────
  // The Messages ledger. `vendor_id` is the RECIPIENT; the feed is its reader.
  'notification.sent': { kind: 'system', receipt: false },
  // An ops retraction. The vendor no longer exists to read a history.
  'vendor.deleted': { kind: 'system', receipt: false },
} as const satisfies Record<string, AuditVendorAction>;

/** One vendor-scoped action. */
export type AuditVendorActionName = keyof typeof AUDIT_VENDOR_ACTIONS;

/** Every vendor-scoped action, in registry order. */
export const AUDIT_VENDOR_ACTION_NAMES = Object.keys(
  AUDIT_VENDOR_ACTIONS,
) as AuditVendorActionName[];

/** The actions the vendor's change history shows (AECI-1194's allow-list). */
export const AUDIT_VENDOR_RECEIPT_ACTIONS = AUDIT_VENDOR_ACTION_NAMES.filter(
  (action) => AUDIT_VENDOR_ACTIONS[action].receipt,
);

/** Whether an action is vendor-scoped. */
export function isAuditVendorAction(action: string): action is AuditVendorActionName {
  return Object.prototype.hasOwnProperty.call(AUDIT_VENDOR_ACTIONS, action);
}
