/**
 * AECI-694 — `describeAuditAction`.
 *
 * Two things are worth pinning. First, that every action the API actually writes
 * has a description: an unmapped one degrades to a humanised token, which is
 * correct behaviour for an unknown action but would silently hide a mapping this
 * build was supposed to have. Second, that the degradation works at all, because
 * `audit_log.action` is a free `z.string()` by contract and the table is excluded
 * from the retention prune, so this renderer meets rows written by code that no
 * longer exists.
 *
 * Named `*.component.spec.ts` for the RUNNER, not because it tests a component:
 * the labels are `$localize` messages, and `$localize` only exists in the Angular
 * test target (`@angular/localize/init` comes in with the build's polyfills).
 * Vitest's node environment has no such global.
 */
import { STACK_AUDIT_ACTIONS } from '@aeci/shared';
import { describe, expect, it } from 'vitest';

import { describeAuditAction, isKnownAuditAction } from './audit-action-labels';

/**
 * Every action string emitted by an `auditInsert` call site in `apps/api/src`,
 * with the TEMPLATED family expanded: `${seatRole}.banned|unbanned` over
 * reviewer/vendor_admin (admin-reviewers.ts, role-aware since AECI-524).
 *
 * If a new writer lands in the API, this list and the map both need the entry;
 * that is the point of asserting over it.
 */
const EMITTED_ACTIONS = [
  'vendor.created',
  'vendor.updated',
  'product.created',
  'product.updated',
  'product.extension_created',
  // AECI-2343 (`STAGE_1_5_SPEC.md` §14.6): promote, proposal accept and the admin link route.
  'product.module_linked',
  'product.module_unlinked',
  'product.data_objects_updated',
  'integration.created',
  'integration.updated',
  // AECI-1008. `declined` is templated (`integration.contest.${status}`) in both
  // decision handlers, so it has no literal to grep for; it is listed by hand.
  'integration.contest.submitted',
  'integration.contest.withdrawn',
  'integration.contest.accepted',
  'integration.contest.declined',
  'integration.contest.linear_linked',
  // AECI-1009. The two decisions are chosen in one expression, so listed by hand.
  'integration.contest.lapsed',
  'integration.contest.protested',
  'integration.contest.protest_replied',
  'integration.contest.protest_withdrawn',
  'integration.contest.protest_upheld',
  'integration.contest.protest_rejected',
  'promote.blocked',
  'product_proposal.created',
  'product_proposal.accepted',
  'product_proposal.declined',
  'claim.created',
  'claim.deleted',
  'claim.converted',
  'attestation.created',
  'attestation.retracted',
  'product_version.created',
  'product_version.updated',
  'product_version.deleted',
  // AECI-1216, the three "Looks right" routes.
  'vendor.reviewed',
  'product.reviewed',
  'product.integrations_reviewed',
  'review.submitted',
  'review.approved',
  'review.rejected',
  'review.removed',
  'vendor_request.created',
  'vendor_request.resolved',
  'vendor_request.rejected',
  'vendor_request.status_changed',
  'vendor_request.linear_linked',
  'vendor_claim.granted',
  'vendor_claim.rejected',
  'vendor_claim.seat_revoked',
  'vendor_claim.note_updated',
  'vendor_seat.invited',
  'vendor_seat.invite_resent',
  'vendor_seat.invite_revoked',
  'vendor_seat.invite_accepted',
  'vendor_entitlement.set',
  'vendor_entitlement.renewed',
  'vendor_entitlement.cleared',
  'vendor_entitlement.granted',
  'vendor_entitlement.expiry_warned',
  'reviewer.banned',
  'reviewer.unbanned',
  'vendor_admin.banned',
  'vendor_admin.unbanned',
  // AECI-1623, routes/admin-vendor-suspension.ts and lib/vendor-termination.ts.
  'vendor.suspended',
  'vendor.suspension_notice_sent',
  'vendor.suspension_stage_2_started',
  'vendor.suspension_lifted',
  'vendor.abuse_cost_logged',
  'vendor.abuse_cost_voided',
  'vendor.terminated',
  'vendor.claim_ended',
  'vendor.claim_restored',
  'vendor.brand_assets_removed',
  'vendor.brand_assets_removal_completed',
  'vendor.brand_assets_hold_set',
  'vendor.brand_assets_hold_lifted',
  'product.authored_content_removed',
  'vendor.termination_refund_paid',
  'vendor.termination_refund_failed',
  'profile.created',
  'profile.updated',
  'account.deleted',
  // AECI-1665, routes/admin-dmca-notices.ts.
  'dmca_notice.created',
  'dmca_notice.updated',
  // AECI-1638, routes/admin-litigation-holds.ts.
  'litigation_hold.placed',
  'litigation_hold.released',
  'notification.sent',
  'retention.pruned',
  // AECI-1636, lib/acceptance-evidence-removal.ts.
  'agreement.evidence_removed',
  'terms.accepted',
  'terms.evidence_removed',
  'indexnow.drained',
  'vendor_plan_pricing.set',
  'vendor_plan_pricing.cleared',
  'billing_account.created',
  // AECI-1354, `ops:backfill-licenses`.
  'billing_account.backfilled',
  // AECI-1352, `LICENSE_ACTION` in lib/license.ts.
  'license.granted',
  'license.assigned',
  'license.unassigned',
  'license.release_at_renewal_set',
  'license.release_at_renewal_cleared',
  'license.cancel_at_term_end_set',
  'license.cancel_at_term_end_cleared',
  'license.lapsed',
  'license.released',
  'license.revoked',
  // AECI-1589, the last-seat ban.
  'license.banned',
  'license.term_changed',
  // AECI-1373, early-unassign requests.
  'license.release_requested',
  'license.release_approved',
  'license.release_declined',
  // AECI-1356 cutover, `ops:backfill-licenses` stamp reconcile.
  'license.expiry_stamp_reconciled',
  // AECI-1356, lib/entitlement-expiry.ts.
  'license.expiry_warned',
  // AECI-2216 (routes/my-stack.ts): read from the one list, so a new stack action
  // without a label fails here.
  ...Object.values(STACK_AUDIT_ACTIONS),
] as const;

describe('describeAuditAction', () => {
  it('has a description for every action the API writes', () => {
    const unmapped = EMITTED_ACTIONS.filter((action) => !isKnownAuditAction(action));
    expect(unmapped).toEqual([]);
  });

  it('never returns the raw token for a known action', () => {
    for (const action of EMITTED_ACTIONS) {
      const described = describeAuditAction(action);
      expect(described).not.toBe(action);
      expect(described.trim()).not.toBe('');
    }
  });

  it('covers both halves of the role-aware ban family', () => {
    // The endpoint picks the prefix from the target's role, so a `vendor_admin`
    // ban must not read as a reviewer ban (AECI-524).
    expect(describeAuditAction('reviewer.banned')).toContain('Reviewer');
    expect(describeAuditAction('vendor_admin.banned')).toContain('Vendor admin');
    expect(describeAuditAction('reviewer.unbanned')).not.toBe(
      describeAuditAction('reviewer.banned'),
    );
  });

  it('still describes the taxonomy-mint actions nothing writes any more (AECI-1048)', () => {
    // Promote minted terms until AECI-1048 and production holds those rows.
    // `audit_log` rows are kept four years (AECI-1638), so the labels must outlive the writer.
    for (const entity of ['category', 'audience', 'phase']) {
      expect(isKnownAuditAction(`${entity}.created`)).toBe(true);
    }
  });

  it('names every contest transition distinctly (AECI-1008)', () => {
    const labels = ['submitted', 'withdrawn', 'accepted', 'declined'].map((status) =>
      describeAuditAction(`integration.contest.${status}`),
    );
    expect(new Set(labels).size).toBe(4);
    expect(describeAuditAction('integration.contest.accepted')).toBe('Change request accepted');
  });

  it('humanises an action this build has never heard of', () => {
    // The documented case: `docs/DATABASE_SCHEMA.md` §8.4 lists a
    // `data_object.created` writer that does not exist in the code today.
    expect(describeAuditAction('data_object.created')).toBe('Data object created');
    expect(isKnownAuditAction('data_object.created')).toBe(false);
  });

  it('degrades instead of throwing on a malformed action', () => {
    expect(describeAuditAction('')).toBe('');
    expect(describeAuditAction('...')).toBe('...');
    expect(describeAuditAction('noseparator')).toBe('Noseparator');
  });
});
