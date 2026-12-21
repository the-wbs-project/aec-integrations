/**
 * Machine-readable error codes returned in `ApiError.error.code`. Stable
 * identifiers — messages localize, codes do not. Sourced from the table in
 * docs/API_CONTRACTS.md §4. Keep this in sync with that document.
 */
export const ApiErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  MALFORMED_REQUEST: 'MALFORMED_REQUEST',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  REVIEW_DUPLICATE: 'REVIEW_DUPLICATE',
  REVIEW_BANNED: 'REVIEW_BANNED',
  // AECI-1176 vendor replies to reviews (`API_CONTRACTS.md` §4,
  // `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.6). `EXISTS`, `REMOVED` and `WRONG_STATE` are
  // 409 with `details.status`; `NO_CHANGE` is 422 with `field: 'body'`.
  REVIEW_RESPONSE_EXISTS: 'REVIEW_RESPONSE_EXISTS',
  REVIEW_RESPONSE_REMOVED: 'REVIEW_RESPONSE_REMOVED',
  REVIEW_RESPONSE_WRONG_STATE: 'REVIEW_RESPONSE_WRONG_STATE',
  // AECI-1177: an admin decision named a version (`expected_updated_at`) the vendor
  // has since replaced, by an edit or a withdraw-and-resubmit (409, §11c.7).
  REVIEW_RESPONSE_CHANGED: 'REVIEW_RESPONSE_CHANGED',
  REVIEW_RESPONSE_NO_CHANGE: 'REVIEW_RESPONSE_NO_CHANGE',
  // AECI-1613 reviewer updates to published reviews (`API_CONTRACTS.md` §4). Both 409
  // with `details.status`. `PENDING`: the review already has an update waiting for
  // moderation. `WRONG_STATE`: an admin action named an update that is not in the
  // action's from-state, or lost a race to another moderator. Nothing was written.
  REVIEW_UPDATE_PENDING: 'REVIEW_UPDATE_PENDING',
  REVIEW_UPDATE_WRONG_STATE: 'REVIEW_UPDATE_WRONG_STATE',
  ENTITLEMENT_REQUIRED: 'ENTITLEMENT_REQUIRED',
  SLUG_CONFLICT: 'SLUG_CONFLICT',
  GRANT_CONFLICT: 'GRANT_CONFLICT',
  CATALOG_VENDOR_MANAGED: 'CATALOG_VENDOR_MANAGED',
  // AECI-724: the inverse gate. A mapping edit on a catalogue the review app still
  // authors would be overwritten by the next sync page, so it is refused (409).
  CATALOG_REVIEW_MANAGED: 'CATALOG_REVIEW_MANAGED',
  // AECI-724: the edit would collide with another mapping on the same stub — the same
  // product twice, or a second stub-level decision (409).
  MAPPING_CONFLICT: 'MAPPING_CONFLICT',
  // AECI-2036: `PATCH /api/admin/products/:id/connector-kind` named an `application`
  // product. Only a `connector` or `hybrid` product carries a kind (409). Nothing is
  // written. `details.product_role` names the role the product has.
  CONNECTOR_KIND_NOT_CONNECTOR: 'CONNECTOR_KIND_NOT_CONNECTOR',
  // AECI-2046: `PATCH /api/admin/products/:id/sync-facts` named a product that is not a
  // Sync Service (`isSyncService`). Only a Sync Service carries the three curated facts
  // (409). Nothing is written. `details` names the role and the kind the product has.
  SYNC_FACTS_NOT_SYNC_SERVICE: 'SYNC_FACTS_NOT_SYNC_SERVICE',
  // AECI-2343: `PUT /api/admin/products/:id/module-of` (`STAGE_1_5_SPEC.md` §14.7a) was
  // refused by one of promote's module-link checks (409). Nothing is written.
  // `details.reason` is one of `MODULE_LINK_REFUSAL_REASONS`.
  MODULE_LINK_REFUSED: 'MODULE_LINK_REFUSED',
  INVALID_STATE_TRANSITION: 'INVALID_STATE_TRANSITION',
  // AECI-1203: `PATCH /api/admin/reviews/:id` lost a race with another moderator.
  // Both passed the pending check, the other batch committed first, and this one
  // rolled back (409). Nothing was written and no email was sent.
  REVIEW_ALREADY_MODERATED: 'REVIEW_ALREADY_MODERATED',
  // AECI-1333: a claim decision (an AECi approve or reject, an owner accept or
  // decline) lost a race. The claim was decided, or the 7-day fallback took it from
  // the owners, between the read and the batch. The whole batch rolled back (409),
  // `details.status` is the claim's status now. Nothing was written, no email sent.
  CLAIM_ALREADY_DECIDED: 'CLAIM_ALREADY_DECIDED',
  // AECI-1008 integration field contests (`API_CONTRACTS.md` §4).
  CONTEST_OWN_INTEGRATION: 'CONTEST_OWN_INTEGRATION',
  CONTEST_DUPLICATE: 'CONTEST_DUPLICATE',
  CONTEST_NOT_OPEN: 'CONTEST_NOT_OPEN',
  CONTEST_ROUTED_TO_OWNER: 'CONTEST_ROUTED_TO_OWNER',
  CONTEST_NO_CHANGE: 'CONTEST_NO_CHANGE',
  // AECI-2045 (§11b.2): the vendor that holds a Sync Service pair's connector product,
  // and is not its owner, may file only an `owner` contest that names itself.
  CONTEST_CONNECTOR_OWNER_ONLY: 'CONTEST_CONNECTOR_OWNER_ONLY',
  // AECI-2045: the admin owner write takes only a connector-delivered row.
  INTEGRATION_NOT_CONNECTOR_DELIVERED: 'INTEGRATION_NOT_CONNECTOR_DELIVERED',
  // AECI-1151: a deny (`asserted: false`) with no reason. `field: 'note'` (400).
  ATTESTATION_NOTE_REQUIRED: 'ATTESTATION_NOTE_REQUIRED',
  // AECI-1245: another company or AECi holds a live answer on the row.
  CLAIM_NOT_DELETABLE: 'CLAIM_NOT_DELETABLE',
  CONTEST_INVALID_VALUE: 'CONTEST_INVALID_VALUE',
  // AECI-1005: the integration was claimed, or its owner changed, while an admin
  // decided a contest on it. The whole decision batch rolled back.
  CONTEST_INTEGRATION_CHANGED: 'CONTEST_INTEGRATION_CHANGED',
  // AECI-1006: an AECi accept of a content contest on a claimed row whose column no
  // longer holds the value recorded at submit (usually the owner edited it).
  CONTEST_VALUE_STALE: 'CONTEST_VALUE_STALE',
  // AECI-1009 protests (`API_CONTRACTS.md` §4), all 409. `PROTEST_NOT_AVAILABLE`
  // carries `details.reason`. The two CONTEST_ codes answer a NEW contest: one on a
  // field with an open protest, and one inside a lost protest's 90-day cooldown.
  PROTEST_NOT_AVAILABLE: 'PROTEST_NOT_AVAILABLE',
  PROTEST_NOT_OPEN: 'PROTEST_NOT_OPEN',
  PROTEST_REPLY_EXISTS: 'PROTEST_REPLY_EXISTS',
  PROTEST_REPLY_CLOSED: 'PROTEST_REPLY_CLOSED',
  CONTEST_PROTEST_OPEN: 'CONTEST_PROTEST_OPEN',
  CONTEST_COOLDOWN: 'CONTEST_COOLDOWN',
  // AECI-1005 integration ownership claims (`API_CONTRACTS.md` §4).
  INTEGRATION_NOT_OWNER: 'INTEGRATION_NOT_OWNER',
  INTEGRATION_OWNER_UNKNOWN: 'INTEGRATION_OWNER_UNKNOWN',
  INTEGRATION_ALREADY_CLAIMED: 'INTEGRATION_ALREADY_CLAIMED',
  // AECI-1005 Q1 ruling (2026-09-22): decision 9 blocks the claim too in v1.
  INTEGRATION_CONNECTOR_POWERED: 'INTEGRATION_CONNECTOR_POWERED',
  // AECI-2047 (409): the owner's claim of an `integrations` row still marked as
  // delivered through a connector AECi has not recorded (`mechanism_kind = 'iPaaS'`
  // with no `powered_by_product_id`). A claimed row never moves, and promote would
  // move this one to `connector_evidenced_pairs` once the connector is recorded.
  INTEGRATION_CONNECTOR_UNRESOLVED: 'INTEGRATION_CONNECTOR_UNRESOLVED',
  // `INTEGRATION_ENTITLEMENT_REQUIRED` (AECI-1089) is retired: AECI-1663 (ruling 14)
  // dropped the entitlement gate on owner writes to connector-powered rows, its only
  // raiser (`API_CONTRACTS.md` §4).
  // AECI-1005: a promote planned against an unclaimed integration that was claimed
  // before its batch committed. The batch rolls back; re-push and the fence skips it.
  INTEGRATION_CLAIMED_DURING_PROMOTE: 'INTEGRATION_CLAIMED_DURING_PROMOTE',
  // AECI-1010 retire/restore (`API_CONTRACTS.md` §4), all 409. `INTEGRATION_RETIRED`
  // answers a retire of a row already retired AND any other vendor write on a retired
  // row (an attestation, a contest, an owner edit). `INTEGRATION_NOT_RETIRED` answers a
  // restore of a live row. `INTEGRATION_NOT_CLAIMED` answers the owner of an unclaimed
  // row: retire, restore and the AECI-1006 owner edit are owner writes, and ownership
  // is taken by the claim.
  INTEGRATION_RETIRED: 'INTEGRATION_RETIRED',
  INTEGRATION_NOT_RETIRED: 'INTEGRATION_NOT_RETIRED',
  INTEGRATION_NOT_CLAIMED: 'INTEGRATION_NOT_CLAIMED',
  // AECI-1010: a retire or restore lost a race (a contest filed, the row changed)
  // and the re-read finds no refusal to give. Nothing was written; reload and retry.
  INTEGRATION_CHANGED_WHILE_SAVING: 'INTEGRATION_CHANGED_WHILE_SAVING',
  // AECI-2448 the owner's move (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.7, `API_CONTRACTS.md`
  // §6.14), all 409 and each with the new status check in `details`.
  // `INTEGRATION_MOVE_DUPLICATE`: the new pair already has a record (lane 5, ruling 2).
  // `INTEGRATION_MOVE_NEEDS_AECI`: a change of company with the leaving company's
  // statements attached (lane 3). `INTEGRATION_MOVE_OUTCOME_CHANGED`: the body expected
  // lane 1 and the check now says lane 2. `INTEGRATION_MOVE_FRAME_CONFLICT`: the new pair
  // reverses the A and B order and one data object holds both one-way flows and a two-way
  // one, so no direction is free to rotate through. Nothing is written for any of them.
  INTEGRATION_MOVE_DUPLICATE: 'INTEGRATION_MOVE_DUPLICATE',
  INTEGRATION_MOVE_NEEDS_AECI: 'INTEGRATION_MOVE_NEEDS_AECI',
  INTEGRATION_MOVE_OUTCOME_CHANGED: 'INTEGRATION_MOVE_OUTCOME_CHANGED',
  INTEGRATION_MOVE_FRAME_CONFLICT: 'INTEGRATION_MOVE_FRAME_CONFLICT',
  // AECI-2449 the request to AECi (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8, `API_CONTRACTS.md`
  // §6.14), all 409. `INTEGRATION_MOVE_NOT_NEEDED`: the status check says the caller can
  // make the move itself (lane 1 or 2), with the check in `details`.
  // `INTEGRATION_MOVE_REQUEST_EXISTS`: the vendor already has an open request on the row
  // (the partial unique index). `INTEGRATION_MOVE_REQUEST_NOT_OPEN`: a withdraw of a
  // request that is no longer open. Nothing is written for any of them.
  INTEGRATION_MOVE_NOT_NEEDED: 'INTEGRATION_MOVE_NOT_NEEDED',
  INTEGRATION_MOVE_REQUEST_EXISTS: 'INTEGRATION_MOVE_REQUEST_EXISTS',
  INTEGRATION_MOVE_REQUEST_NOT_OPEN: 'INTEGRATION_MOVE_REQUEST_NOT_OPEN',
  // AECI-2452 the AECi move (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.9, `API_CONTRACTS.md`
  // §6.10), both 409. `INTEGRATION_MOVE_PROMOTE_WRITABLE`: promote still writes the row, so
  // its fix belongs in the review app, or the next promote would undo the move.
  // `INTEGRATION_MOVE_REQUEST_STALE`: an accept of a request whose row no longer has the
  // endpoints it was filed against. Nothing is written for either.
  INTEGRATION_MOVE_PROMOTE_WRITABLE: 'INTEGRATION_MOVE_PROMOTE_WRITABLE',
  INTEGRATION_MOVE_REQUEST_STALE: 'INTEGRATION_MOVE_REQUEST_STALE',
  // AECI-989: a seat revoke or ban lost a race with another seat write on the same
  // vendor (a double-click, or two seats removed at once), so the planned hand-back
  // or contest re-route no longer matches the seats left. Nothing was written.
  // AECI-1589: also a license grant (generic or ban-term) whose batch found every
  // owner seat banned by a ban that committed mid-request.
  VENDOR_SEATS_CHANGED: 'VENDOR_SEATS_CHANGED',
  // AECI-1623: every `/api/vendor/*` call of a suspended vendor's seat (403), and a seat
  // invite redeemed while it is suspended (409). `details` names the vendor.
  VENDOR_SUSPENDED: 'VENDOR_SUSPENDED',
  // AECI-1623: a ban of a vendor's last unbanned seat (409). Nothing was written. Ending
  // a vendor is Suspend then Terminate, from the vendor page.
  VENDOR_LAST_SEAT_USE_SUSPEND: 'VENDOR_LAST_SEAT_USE_SUSPEND',
  // AECI-1949: a ban with `reject_pending: true` whose person has more pending items
  // than one batch may reject (422). Nothing was written. Reject some from the
  // filtered queues first.
  BAN_REJECT_TOO_MANY: 'BAN_REJECT_TOO_MANY',
  // AECI-1949: a ban with `reject_pending: true` lost a race: one of the person's
  // pending items was decided, edited or added between the read and the batch (409).
  // Nothing was written, the ban included. Reload the counts and confirm again.
  BAN_PENDING_CHANGED: 'BAN_PENDING_CHANGED',
  // AECI-2232: an approve of a pending review, review update or vendor reply whose
  // author is banned (409). Nothing was written. Reject still works. Unban the author
  // first to approve it.
  AUTHOR_BANNED: 'AUTHOR_BANNED',
  // AECI-1623: a suspend of a vendor already suspended (409), or a lift, resend or
  // terminate with no open suspension (409).
  VENDOR_SUSPENSION_STATE: 'VENDOR_SUSPENSION_STATE',
  // AECI-1623: a terminate before the notice was confirmed sent, or before 7 full days
  // since it (409). There is no early path.
  VENDOR_SUSPENSION_WINDOW_OPEN: 'VENDOR_SUSPENSION_WINDOW_OPEN',
  // AECI-1623: a terminate whose `expected_gross_cents` no longer matches Stripe (409).
  // The operator confirmed a number, so reload and confirm the new one.
  VENDOR_TERMINATION_REFUND_CHANGED: 'VENDOR_TERMINATION_REFUND_CHANGED',
  // AECI-1623: a terminate that could not read the vendor's payments from Stripe (503).
  // Nothing was written.
  VENDOR_TERMINATION_STRIPE_UNAVAILABLE: 'VENDOR_TERMINATION_STRIPE_UNAVAILABLE',
  // `ENTITLEMENT_CHANGED` (AECI-1353) is retired: its only raiser, the entitlement
  // activate, was deleted by AECI-1358 (`API_CONTRACTS.md` §4).
  // AECI-1370: `POST /api/admin/vendors/:id/licenses` with a `grant_id` whose licenses
  // exist but do not match this request (another quantity, source, end date, reference
  // or billing account), or a grant that lost a race on the license ids (409).
  // Nothing was written. An exact repeat is a 200 replay, never this.
  LICENSE_GRANT_CONFLICT: 'LICENSE_GRANT_CONFLICT',
  // AECI-1615: `POST /api/vendor/license-grants/:id/accept` naming a version that is not
  // the grant's pinned Managed Plan Agreement version (409). The page is stale: reload
  // and read the version the grant pins. Nothing was written.
  LICENSE_GRANT_VERSION_CHANGED: 'LICENSE_GRANT_VERSION_CHANGED',
  // AECI-1615: `POST /api/vendor/license-grants/:id/accept` on a grant that is no longer
  // waiting: accepted, withdrawn, expired, or past its end date (422). `details.state`
  // names which. Nothing was written.
  LICENSE_GRANT_NOT_PENDING: 'LICENSE_GRANT_NOT_PENDING',
  // AECI-1615: `POST /api/vendor/license-grants/:id/accept` when a ban-term product left
  // the vendor (its `product_vendors` row went) between the read and the batch (409).
  // Nothing was written. A retry lands that subscription in the pool.
  LICENSE_GRANT_PRODUCTS_CHANGED: 'LICENSE_GRANT_PRODUCTS_CHANGED',
  // AECI-1371: `PATCH /api/admin/licenses/:id` `extend` or `reference` on a license
  // whose source is `stripe` (409). Stripe owns that license's term and its invoice.
  // Nothing was written. A revoke of a Stripe license is allowed.
  LICENSE_SOURCE_STRIPE: 'LICENSE_SOURCE_STRIPE',
  // AECI-1589: `POST /api/admin/vendors/:id/licenses/ban-term` (409). The vendor has no
  // unbanned `vendor_admin` seat, so licenses for the ban term would land on a banned
  // vendor. Also `POST /api/admin/vendors/:id/licenses` when the vendor has seats and
  // every one is banned (a never-claimed vendor is still grantable). Unban a seat
  // first. Nothing was written.
  VENDOR_STILL_BANNED: 'VENDOR_STILL_BANNED',
  // AECI-1589: `POST /api/admin/vendors/:id/licenses/ban-term` (409). A product the
  // request names already holds a live license (any account), so a second one would
  // break `licenses_live_product_idx`. Nothing was written.
  LICENSE_PRODUCT_ALREADY_LICENSED: 'LICENSE_PRODUCT_ALREADY_LICENSED',
  // AECI-1046 admin retire/restore. `INTEGRATION_RETIRED_BY_AECI` (403) answers the
  // owner's restore of a row AECi retired: only an admin restores an admin retire.
  // `INTEGRATION_RETIRED_BY_OWNER` (409) answers an admin restore of a row its owner
  // retired: the owner controls its own retire. `INTEGRATION_NOT_VENDOR_HELD` (409)
  // answers an admin retire or restore of an AECi-held row, which promote, the review
  // app and the retraction tools own.
  INTEGRATION_RETIRED_BY_AECI: 'INTEGRATION_RETIRED_BY_AECI',
  INTEGRATION_RETIRED_BY_OWNER: 'INTEGRATION_RETIRED_BY_OWNER',
  INTEGRATION_NOT_VENDOR_HELD: 'INTEGRATION_NOT_VENDOR_HELD',
  // AECI-1006 owner edits (`API_CONTRACTS.md` §4): a value that is wrong for its field.
  INTEGRATION_INVALID_VALUE: 'INTEGRATION_INVALID_VALUE',
  // AECI-2040 (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.7): a Sync Service adds its own pair.
  // `CONNECTOR_NOT_SYNC_SERVICE` (422) answers a connector product the caller holds that
  // is not a Sync Service: an Integration platform, an unclassified connector or an
  // application. `INTEGRATION_ALREADY_ON_RECORD` (409) answers a pair that is already on
  // record through the same connector, in either table, live or retired; `details` names
  // the row so the portal can open it (claim or restore it instead).
  CONNECTOR_NOT_SYNC_SERVICE: 'CONNECTOR_NOT_SYNC_SERVICE',
  INTEGRATION_ALREADY_ON_RECORD: 'INTEGRATION_ALREADY_ON_RECORD',
  // AECI-2042 (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11e): an endpoint vendor's rights on a
  // Sync Service pair. `INTEGRATION_VETOED` (409) answers a restore, a re-create or a
  // report on a row an endpoint vendor's veto took off the site. `SYNC_SERVICE_RIGHT_NOT_AVAILABLE`
  // (403) answers a veto, existence report or data flow report on a row whose connector
  // is not a Sync Service (a native row, an Integration platform, a blank kind).
  // `SYNC_SERVICE_RIGHT_OWN_INTEGRATION` (403) answers the pair's owner or its Sync Service
  // vendor trying to use an endpoint vendor's right. `VETO_DUPLICATE` (409): this vendor
  // already has a veto in force on the pair. `VETO_NOT_IN_FORCE` (409): a withdraw or lift
  // of a veto that already ended. `VETO_PAIR_CHANGED` (409): the row, its connector, its
  // owner or the caller's hold on an endpoint changed between the gate and the commit,
  // so nothing was written. `PAIR_CONTEST_DUPLICATE` (409): the vendor already has
  // the same report open. `PAIR_CONTEST_NOT_OPEN` (409): a decision or withdraw on a
  // closed report. `PAIR_CONTEST_CHANGED` (409): the pair or its owner changed while
  // deciding, or while a report was being filed. `PAIR_PROTEST_NOT_ALLOWED` (409): no
  // protest basis, or one already filed.
  // `PAIR_PROTEST_NOT_OPEN` (409): a decision or withdraw on a closed protest.
  INTEGRATION_VETOED: 'INTEGRATION_VETOED',
  SYNC_SERVICE_RIGHT_NOT_AVAILABLE: 'SYNC_SERVICE_RIGHT_NOT_AVAILABLE',
  SYNC_SERVICE_RIGHT_OWN_INTEGRATION: 'SYNC_SERVICE_RIGHT_OWN_INTEGRATION',
  VETO_DUPLICATE: 'VETO_DUPLICATE',
  VETO_NOT_IN_FORCE: 'VETO_NOT_IN_FORCE',
  VETO_PAIR_CHANGED: 'VETO_PAIR_CHANGED',
  PAIR_CONTEST_DUPLICATE: 'PAIR_CONTEST_DUPLICATE',
  PAIR_CONTEST_NOT_OPEN: 'PAIR_CONTEST_NOT_OPEN',
  PAIR_CONTEST_CHANGED: 'PAIR_CONTEST_CHANGED',
  PAIR_PROTEST_NOT_ALLOWED: 'PAIR_PROTEST_NOT_ALLOWED',
  PAIR_PROTEST_NOT_OPEN: 'PAIR_PROTEST_NOT_OPEN',
  // AECI-2192 (ruling 66): the Sync Service's objection to a removal.
  // `VETO_OBJECTION_DUPLICATE` (409): an objection to this removal is already open.
  // `VETO_OBJECTION_NOT_OPEN` (409): a decision on an objection already decided or
  // closed, or one the removal's end closed meanwhile.
  VETO_OBJECTION_DUPLICATE: 'VETO_OBJECTION_DUPLICATE',
  VETO_OBJECTION_NOT_OPEN: 'VETO_OBJECTION_NOT_OPEN',
  // AECI-2139 (`STAGE_2_ATTESTATIONS_SPEC.md` §14.10): AECi corrects one data flow on a
  // claimed Sync Service pair. `FLOW_CORRECTION_NOT_AVAILABLE` (403): the row's connector
  // is not a Sync Service, so AECi corrects its flows upstream. `FLOW_ALREADY_CORRECTED`
  // (409): the flow already carries a live correction. `FLOW_CORRECTION_LIFTED` (409): a
  // lift of a correction already lifted. `FLOW_CORRECTED_BY_AECI` (409): an owner write
  // on a flow AECi corrected; nothing was written. `FLOW_DIRECTION_REMOVED_BY_OWNER` (409):
  // a direction correction whose right-direction flow the owner removed; remove instead.
  // `FLOW_NO_CHANGE` (422): a direction correction to the flow's current direction.
  FLOW_CORRECTION_NOT_AVAILABLE: 'FLOW_CORRECTION_NOT_AVAILABLE',
  FLOW_ALREADY_CORRECTED: 'FLOW_ALREADY_CORRECTED',
  FLOW_CORRECTION_LIFTED: 'FLOW_CORRECTION_LIFTED',
  FLOW_CORRECTED_BY_AECI: 'FLOW_CORRECTED_BY_AECI',
  FLOW_DIRECTION_REMOVED_BY_OWNER: 'FLOW_DIRECTION_REMOVED_BY_OWNER',
  FLOW_NO_CHANGE: 'FLOW_NO_CHANGE',
  // AECI-1237 admin field corrections (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.5).
  // `FIELD_LOCKED_BY_AECI` (409) answers a vendor write that would change a field AECi
  // corrected and locked; `details.fields` names them. `FIELD_OVERRIDE_ACTIVE` (409)
  // answers an admin correction of a field that already carries an unlifted lock.
  // `FIELD_OVERRIDE_LIFTED` (409) answers a lift of a lock already lifted.
  // `FIELD_OVERRIDE_NOT_VENDOR_HELD` (409) answers a correction on a record no vendor
  // holds, which promote and the review app own.
  FIELD_LOCKED_BY_AECI: 'FIELD_LOCKED_BY_AECI',
  FIELD_OVERRIDE_ACTIVE: 'FIELD_OVERRIDE_ACTIVE',
  FIELD_OVERRIDE_LIFTED: 'FIELD_OVERRIDE_LIFTED',
  FIELD_OVERRIDE_NOT_VENDOR_HELD: 'FIELD_OVERRIDE_NOT_VENDOR_HELD',
  // AECI-1238 listing hide (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.6), all 409.
  // `LISTING_HIDDEN` answers a hide of a listing already hidden. `LISTING_NOT_HIDDEN`
  // answers a restore of a listing on the public site. `LISTING_HIDDEN_WITH_VENDOR`
  // answers a product restore whose active hide is its company's: restore the company.
  // `LISTING_CHANGED_WHILE_SAVING` answers a hide or restore that lost a race.
  LISTING_HIDDEN: 'LISTING_HIDDEN',
  LISTING_NOT_HIDDEN: 'LISTING_NOT_HIDDEN',
  LISTING_HIDDEN_WITH_VENDOR: 'LISTING_HIDDEN_WITH_VENDOR',
  LISTING_CHANGED_WHILE_SAVING: 'LISTING_CHANGED_WHILE_SAVING',
  // AECI-1238 value hide (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.7), all 409.
  // `FIELD_HIDE_ACTIVE` answers a hide of a field already hidden.
  // `FIELD_HIDE_CLEARED` answers a restore or status reply on a hide already cleared.
  // A field off the hide allow-list is a 400 `VALIDATION_FAILED` naming `field`.
  // AECI-2315 removed `FIELD_HIDE_NOT_VENDOR_HELD`: a hide now works on any record.
  FIELD_HIDE_ACTIVE: 'FIELD_HIDE_ACTIVE',
  FIELD_HIDE_CLEARED: 'FIELD_HIDE_CLEARED',
  // AECI-1011: a vendor created (or took) a row that strongly matches an integration
  // this promote planned to insert, de-route or update, after the plan read and before
  // the batch. The batch rolls back; re-push and the VENDOR_OWNED_TWIN guard skips
  // that write, unless it is an UPDATE of a row that already matched the new vendor
  // row, which the re-push writes. A claim on the updated row itself is
  // INTEGRATION_CLAIMED_DURING_PROMOTE.
  VENDOR_OWNED_TWIN_CREATED_DURING_PROMOTE: 'VENDOR_OWNED_TWIN_CREATED_DURING_PROMOTE',
  // AECI-1110: a contest on an edge this promote moves between `integrations` and
  // `connector_evidenced_pairs` was filed, withdrawn or decided after the plan read and
  // before the batch. The batch rolls back; re-push and the move re-anchors the new set.
  CONTEST_CHANGED_DURING_PROMOTE: 'CONTEST_CHANGED_DURING_PROMOTE',
  // AECI-1536: a private row thread on an edge this promote moves into
  // `connector_evidenced_pairs` was opened or closed after the plan read and before the
  // batch. The batch rolls back; re-push and the move closes the threads as they stand.
  THREAD_CHANGED_DURING_PROMOTE: 'THREAD_CHANGED_DURING_PROMOTE',
  // AECI-2439: a connector mapping, surface or (AECI-2440) reach claim a page planned to replace on its natural
  // key was moved or changed by another write after the plan read and before the batch.
  // The replacement sentinel rolls the page back; re-send it and the page re-plans.
  CONNECTOR_ROW_CHANGED_DURING_PROMOTE: 'CONNECTOR_ROW_CHANGED_DURING_PROMOTE',
  // AECI-2343 (`STAGE_1_5_SPEC.md` §14.6): the platform a promote was linking a module to
  // became a module, or the product gained a module, after the plan read and before the
  // batch. The nesting sentinel rolls the batch back; re-push and the link is refused.
  MODULE_LINK_CHANGED_DURING_PROMOTE: 'MODULE_LINK_CHANGED_DURING_PROMOTE',
  // AECI-1415 (ADR 0042): a vendor this promote planned as unowned became owned (a
  // claim approval or seat provision stamped `vendors.owned_at`) after the plan read
  // and before the batch. The batch rolls back; re-push and the ownership fence skips
  // that vendor's rows.
  VENDOR_OWNED_DURING_PROMOTE: 'VENDOR_OWNED_DURING_PROMOTE',
  // AECI-1416: another promote stored a proposal for the same product ref (the
  // `product_proposals_ref_key` unique index) after this one's plan read and before its
  // batch. The batch rolls back; re-push and the plan refuses the ref as already sent.
  PRODUCT_PROPOSED_DURING_PROMOTE: 'PRODUCT_PROPOSED_DURING_PROMOTE',
  // AECI-1416: the vendor a planned proposal was addressed to stopped owning its records
  // (the admin "Return records to AECi") after the plan read and before the batch. The
  // batch rolls back; re-push and the product is created normally.
  VENDOR_RETURNED_DURING_PROMOTE: 'VENDOR_RETURNED_DURING_PROMOTE',
  // AECI-1416: `POST /api/admin/vendors/:id/return-to-aeci` (409). A promote stored a new
  // open product proposal for the vendor between the return's read and its batch, so the
  // return would have deleted a proposal its audit row does not list. Nothing was written.
  VENDOR_PROPOSALS_CHANGED: 'VENDOR_PROPOSALS_CHANGED',
  // AECI-1417: `POST /api/vendor/proposals/:id/accept` and `/decline`, both 409.
  // `PROPOSAL_ALREADY_DECIDED`: the proposal is accepted or declined already, by another
  // owner or another tab. `PROPOSAL_VENDOR_MISSING` (accept only): a vendor the proposal
  // links no longer exists, so the product would be half-linked. Nothing was written.
  PROPOSAL_ALREADY_DECIDED: 'PROPOSAL_ALREADY_DECIDED',
  PROPOSAL_VENDOR_MISSING: 'PROPOSAL_VENDOR_MISSING',
  // AECI-1415: `POST /api/admin/vendors/:id/return-to-aeci`, all 409.
  // `VENDOR_NOT_OWNED`: the vendor's records are AECi's already (`owned_at` is NULL).
  // AECI-1417 reuses it on `POST /api/vendor/proposals/:id/accept`: the addressed vendor
  // no longer owns its record, so an owner click may not create a product under it.
  // AECI-1424 reuses it on `POST /api/vendor/products`: the caller's company does not own
  // its record, so an owner may not add a product to it from the portal.
  // `VENDOR_HAS_SEATS`: the vendor still holds a `vendor_admin` seat, banned or not.
  // Revoke every seat first. Nothing was written.
  VENDOR_NOT_OWNED: 'VENDOR_NOT_OWNED',
  VENDOR_HAS_SEATS: 'VENDOR_HAS_SEATS',
  // AECI-1618: `POST /api/vendor/products/:id/removal-election`, both 409.
  // `REMOVAL_ELECTION_CLOSED`: no plan ended on this product in the last 30 UTC days, it
  // holds a live one, or the plan ended by termination. `REMOVAL_ELECTION_EMPTY`: the
  // window is open and no field qualifies. Nothing was written.
  REMOVAL_ELECTION_CLOSED: 'REMOVAL_ELECTION_CLOSED',
  REMOVAL_ELECTION_EMPTY: 'REMOVAL_ELECTION_EMPTY',
  // AECI-1618: `POST` and `DELETE /api/admin/vendors/:id/brand-assets/hold`, both 409.
  // `BRAND_ASSETS_NOT_PENDING`: this company has no removal pending, or already has a
  // hold. `BRAND_ASSETS_NOT_HELD`: there is no hold to lift. Nothing was written.
  BRAND_ASSETS_NOT_PENDING: 'BRAND_ASSETS_NOT_PENDING',
  BRAND_ASSETS_NOT_HELD: 'BRAND_ASSETS_NOT_HELD',
  // AECI-1223: `GET /api/admin/email/sends` was given an `address`. An address must never
  // reach a request URL, which both Workers log; the search is a POST body (400).
  ADDRESS_NOT_ALLOWED_IN_URL: 'ADDRESS_NOT_ALLOWED_IN_URL',
  // AECI-1224: `PUT /api/admin/email/switches/:key` tried to pause an entry the registry
  // marks always-on (400). Resuming one is allowed.
  NOTIFICATION_NOT_PAUSABLE: 'NOTIFICATION_NOT_PAUSABLE',
  // AECI-1224: the switch moved between the read and the write, from another tab (409).
  NOTIFICATION_SWITCH_CHANGED: 'NOTIFICATION_SWITCH_CHANGED',
  // AECI-1377 product requests (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.6).
  // `PRODUCT_REQUEST_EXISTS` (409) answers a vendor's request when the same vendor
  // already has an OPEN request whose name matches, trimmed and case-insensitive;
  // `details.request_id` names it. `PRODUCT_NOT_PROMOTED` (422) answers an admin
  // `added` or `already_listed` decision whose `product_id` is not a promoted product.
  PRODUCT_REQUEST_EXISTS: 'PRODUCT_REQUEST_EXISTS',
  PRODUCT_NOT_PROMOTED: 'PRODUCT_NOT_PROMOTED',
  // AECI-1373 early-unassign requests (`VENDOR_SIGNUP_PROCESS.md` decision 11), all 409.
  // `LICENSE_NOT_ASSIGNED`: the license is ended or on no product, so there is nothing to
  // free (the vendor ask), or it ended, was unassigned or moved product since the owner
  // asked (the admin approve). `RELEASE_REQUEST_OPEN`: the license already has an open
  // request; `details.request_id` names it. `RELEASE_REQUEST_NOT_OPEN`: the admin
  // decided a request another admin already decided.
  LICENSE_NOT_ASSIGNED: 'LICENSE_NOT_ASSIGNED',
  RELEASE_REQUEST_OPEN: 'RELEASE_REQUEST_OPEN',
  RELEASE_REQUEST_NOT_OPEN: 'RELEASE_REQUEST_NOT_OPEN',
  // AECI-1388 (E5.2) vendor license assignment (`VENDOR_SIGNUP_PROCESS.md` §3 step 6),
  // all 409. `LICENSE_NOT_LIVE`: the license has ended, so it cannot go on a product.
  // `LICENSE_ALREADY_ASSIGNED`: the license is already on a product; moving it is an
  // early-unassign request (decision 11). `PRODUCT_ALREADY_LICENSED`: the product
  // already holds a live license from any vendor, a co-owner included.
  LICENSE_NOT_LIVE: 'LICENSE_NOT_LIVE',
  LICENSE_ALREADY_ASSIGNED: 'LICENSE_ALREADY_ASSIGNED',
  PRODUCT_ALREADY_LICENSED: 'PRODUCT_ALREADY_LICENSED',
  // AECI-2044 (ruling 6 on AECI-2035, `STAGE_2_SPEC.md` §8.8), all 409, nothing written.
  // `PRODUCT_NOT_SUBSCRIBABLE`: the assign named a product that cannot hold a Managed
  // subscription: a `connector` whose kind is Integration platform or blank
  // (`productTakesSubscription`). `details` carries `product_role` and `connector_kind`.
  // `NO_SUBSCRIBABLE_PRODUCT`: a checkout, an add or an admin grant for a vendor that owns
  // products and none of them can hold a subscription. `CONNECTOR_KIND_SUBSCRIBED`: the
  // admin kind change would leave a product that holds a live subscription unable to
  // hold one. Move or end the subscription first.
  PRODUCT_NOT_SUBSCRIBABLE: 'PRODUCT_NOT_SUBSCRIBABLE',
  NO_SUBSCRIBABLE_PRODUCT: 'NO_SUBSCRIBABLE_PRODUCT',
  CONNECTOR_KIND_SUBSCRIBED: 'CONNECTOR_KIND_SUBSCRIBED',
  // AECI-1501 (E9.3) Stripe purchase routes (`API_CONTRACTS.md` §4, §6.14).
  // `STRIPE_UNAVAILABLE` (503): this tier does not sell through Stripe right now
  // (`STRIPE_CHECKOUT_ENABLED` off, or a key, portal config or site URL unset).
  // `STRIPE_SUBSCRIPTION_EXISTS` (409): checkout while a live Stripe subscription in the
  // same interval exists; add licenses to it instead. `LICENSE_INTERVAL_MISMATCH` (409):
  // checkout in the other interval; intervals never mix on one account.
  // `STRIPE_SUBSCRIPTION_REQUIRED` (409): add or portal with no live Stripe subscription.
  // `STRIPE_PAYMENT_INCOMPLETE` (409): add whose pro-rated invoice was not paid (a
  // declined card, 3-D Secure); Stripe left a `pending_update` and the old quantity.
  STRIPE_UNAVAILABLE: 'STRIPE_UNAVAILABLE',
  STRIPE_SUBSCRIPTION_EXISTS: 'STRIPE_SUBSCRIPTION_EXISTS',
  LICENSE_INTERVAL_MISMATCH: 'LICENSE_INTERVAL_MISMATCH',
  STRIPE_SUBSCRIPTION_REQUIRED: 'STRIPE_SUBSCRIPTION_REQUIRED',
  STRIPE_PAYMENT_INCOMPLETE: 'STRIPE_PAYMENT_INCOMPLETE',
  // AECI-1865: `UNUSED_SUBSCRIPTIONS_UNACKNOWLEDGED` (409): checkout or add that would
  // leave subscriptions on no product, without `unused_acknowledged` equal to the count
  // the server works out. `details.unused` names it.
  UNUSED_SUBSCRIPTIONS_UNACKNOWLEDGED: 'UNUSED_SUBSCRIPTIONS_UNACKNOWLEDGED',
  // AECI-1535 private row threads (`API_CONTRACTS.md` §4, `STAGE_2_ATTESTATIONS_SPEC.md`
  // §15.6). `THREAD_NOT_ATTESTABLE` (409): the row is not attestable by two companies
  // (§15.2). `THREAD_CLOSED` (409): a write to a closed thread. `MESSAGE_NOT_AUTHOR`
  // (403): deleting another author's message, after the 404 guard.
  THREAD_NOT_ATTESTABLE: 'THREAD_NOT_ATTESTABLE',
  THREAD_CLOSED: 'THREAD_CLOSED',
  MESSAGE_NOT_AUTHOR: 'MESSAGE_NOT_AUTHOR',
  // AECI-1616 (counsel Q9, §15.17): a company's first post to the other company on an
  // integration carries no acknowledgment of the private-thread rules (409). Nothing
  // is written. The portal shows the acknowledgment and the seat sends again.
  THREAD_ACK_REQUIRED: 'THREAD_ACK_REQUIRED',
  // AECI-1688 legal version publish (`API_CONTRACTS.md` §4, `POST /api/admin/legal-versions`),
  // checked in this order. `LEGAL_PUBLISH_DISABLED` (409): `LEGAL_PUBLISH_ENABLED` is not
  // "true" on this tier. `LEGAL_VERSION_NOT_UPCOMING` (422): the version is not the
  // document's entry in `LEGAL_AGREEMENT_UPCOMING_VERSIONS`. `LEGAL_VERSION_EXISTS` (409):
  // it is already published, including the loser of a race on the unique index.
  // `LEGAL_NOTICE_WINDOW` (422): the moment has passed, or it takes effect less than 30
  // days out and is neither the document's first version (AECI-2478) nor a Vendor Terms or
  // policy change with an expedited reason.
  // `LEGAL_PDF_MISSING` (409): the CI-built PDF is absent from `UPLOADS`, is not a PDF, or
  // is over 5 MB. Nothing is written on any of them.
  LEGAL_PUBLISH_DISABLED: 'LEGAL_PUBLISH_DISABLED',
  LEGAL_VERSION_NOT_UPCOMING: 'LEGAL_VERSION_NOT_UPCOMING',
  LEGAL_VERSION_EXISTS: 'LEGAL_VERSION_EXISTS',
  LEGAL_NOTICE_WINDOW: 'LEGAL_NOTICE_WINDOW',
  LEGAL_PDF_MISSING: 'LEGAL_PDF_MISSING',
  // AECI-1620 notice re-send (`POST /api/admin/legal-versions/:id/notice`), after the
  // `LEGAL_PUBLISH_DISABLED` gate and a 404 for an unknown id. `LEGAL_NOTICE_NOT_MATERIAL`
  // (409): the version is not a material change, so it has no notice. `LEGAL_NOTICE_TOO_LATE`
  // (422): the version has already taken effect, and the notice would say it has not.
  // `LEGAL_NOTICE_ENQUEUE_FAILED` (503): the audience read or a queue send failed. The
  // partial outcome IS recorded on the row with its audit row; send again to finish.
  LEGAL_NOTICE_NOT_MATERIAL: 'LEGAL_NOTICE_NOT_MATERIAL',
  LEGAL_NOTICE_TOO_LATE: 'LEGAL_NOTICE_TOO_LATE',
  LEGAL_NOTICE_ENQUEUE_FAILED: 'LEGAL_NOTICE_ENQUEUE_FAILED',
  // AECI-1677 the portal acceptance screen (`API_CONTRACTS.md` §4, §6.14 "Legal
  // acceptance"). `LEGAL_ACCEPTANCE_REQUIRED` (403): a vendor write while the Vendor Terms
  // are in force and the company holds no acceptance of a version in force (ruling 24).
  // `details` names the document and version to accept. `LEGAL_ACCEPTANCE_NOT_PENDING`
  // (422): `POST /api/vendor/legal-acceptance` named a version this company cannot accept
  // right now: not in force and not a published version that needs acceptance, or
  // already accepted. Nothing is written on either.
  LEGAL_ACCEPTANCE_REQUIRED: 'LEGAL_ACCEPTANCE_REQUIRED',
  LEGAL_ACCEPTANCE_NOT_PENDING: 'LEGAL_ACCEPTANCE_NOT_PENDING',
  // AECI-1665 the copyright notice log (`API_CONTRACTS.md` §4, `PATCH
  // /api/admin/dmca-notices/:id`). `DMCA_NOTICE_CHANGED` (409): the row's `updated_at` is
  // no longer the `expected_updated_at` the page sent, because another tab or admin saved
  // it first. Nothing was written. Reload and edit again.
  DMCA_NOTICE_CHANGED: 'DMCA_NOTICE_CHANGED',
  // AECI-1638 litigation holds (`API_CONTRACTS.md` §4, `/api/admin/litigation-holds`).
  // `LITIGATION_HOLD_EXISTS` (409): an open hold of that scope already exists, globally or
  // for that vendor. One open hold per scope. `LITIGATION_HOLD_RELEASED` (409): the hold
  // was already released. Nothing is written on either.
  LITIGATION_HOLD_EXISTS: 'LITIGATION_HOLD_EXISTS',
  LITIGATION_HOLD_RELEASED: 'LITIGATION_HOLD_RELEASED',
  // AECI-2356 operator erasure (`POST /api/admin/users/:id/erase`, `API_CONTRACTS.md` §4).
  // `ERASURE_ADDRESS_UNKNOWN` (422): the account has no sign-in record, or one with no
  // email. The address-matched statements could not run, so nothing is erased.
  ERASURE_ADDRESS_UNKNOWN: 'ERASURE_ADDRESS_UNKNOWN',
  // AECI-2405 the seat-grant sign-in check (`API_CONTRACTS.md` §4, `AUTH_AND_RLS.md` §3.2).
  // `ACCOUNT_LOGIN_UNVERIFIED` (403): the account that would take a vendor seat is
  // unconfirmed, or has a sign-in method we could not confirm. `details.path` names the
  // grant. Nothing but the refusal's audit row is written.
  ACCOUNT_LOGIN_UNVERIFIED: 'ACCOUNT_LOGIN_UNVERIFIED',
  // AECI-2428 claim offers (`API_CONTRACTS.md` §4, `/api/admin/vendors/:id/claim-offers`).
  // `CLAIM_OFFER_EXISTS` (409): a live offer for that address at that vendor already
  // exists. `CLAIM_OFFER_PARENT_UNACKNOWLEDGED` (422): the vendor has a parent company
  // and the form did not send `parent_ack`. Nothing is written on either.
  CLAIM_OFFER_EXISTS: 'CLAIM_OFFER_EXISTS',
  CLAIM_OFFER_PARENT_UNACKNOWLEDGED: 'CLAIM_OFFER_PARENT_UNACKNOWLEDGED',
  // `CLAIM_OFFER_OPTED_OUT` (409): the address opted out of our email (Chris's outreach
  // rule 2). `details.sources` names where. Allowed only with basis `contacted` and an
  // `opt_out_override_note`. Nothing is written.
  CLAIM_OFFER_OPTED_OUT: 'CLAIM_OFFER_OPTED_OUT',
  // AECI-2574 the admin MCP server's consent page (`API_CONTRACTS.md` §4, §6.16a). 400:
  // the consent handle expired, was used already, or belongs to another browser (the
  // binding cookie is missing). `details.oauth_error` is the library's error code.
  // Nothing is written. Start the sign-in again from the client.
  OAUTH_CONSENT_INVALID: 'OAUTH_CONSENT_INVALID',
  // AECI-2216 My stack (`docs/MY_STACK_SPEC.md` §3, `API_CONTRACTS.md` §4). 422: the
  // write would take the account past 200 items or 20 groups. `details.limit` is
  // `items` or `groups`, `details.max` the cap. Nothing is written.
  STACK_LIMIT: 'STACK_LIMIT',
  // AECI-2501 My stack (`docs/MY_STACK_SPEC.md` §6, `API_CONTRACTS.md` §4). 409: a
  // group create or rename names a label the account already uses on another group,
  // ignoring case. The response carries no label. Nothing is written.
  STACK_GROUP_DUPLICATE: 'STACK_GROUP_DUPLICATE',
  RATE_LIMITED: 'RATE_LIMITED',
  // AECI-770: a verified session has no `profiles` row and the self-heal could not
  // create one (503). Retryable. Distinct from UNAUTHENTICATED, which says "sign in
  // again" and never helped this user.
  PROFILE_UNAVAILABLE: 'PROFILE_UNAVAILABLE',
  DEPENDENCY_FAILURE: 'DEPENDENCY_FAILURE',
  // AECI-2618 (ADR 0065 §2.5 item 3, `API_CONTRACTS.md` §4.1b): the tier is in a write
  // freeze. 503 with `Retry-After`. Every write route answers it while the
  // `ops:write-freeze` flag is set, and so does any request whose database write the
  // client refused. Nothing was written. Try again after the freeze.
  WRITE_FROZEN: 'WRITE_FROZEN',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ApiErrorCode = (typeof ApiErrorCode)[keyof typeof ApiErrorCode];
