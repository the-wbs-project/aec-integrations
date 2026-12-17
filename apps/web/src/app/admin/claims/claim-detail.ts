import { DatePipe } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';

import { AecButton } from '../../shared/button/button';
import { Chip } from '../../shared/chip/chip';
import { foundViaLabel } from '../../shared/found-via/found-via-labels';
import {
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { injectInPageHref } from '../../shared/in-page-href';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';

import type {
  AdminAuditRow,
  AdminClaimDetail,
  ClaimDuplicateSibling,
  ModerateClaimInput,
} from '@aeci/shared';

import { AdminBreadcrumbStore } from '../admin-breadcrumb.store';
import { ADMIN_DETAIL_FALLBACK_LABELS } from '../admin-nav';
import { AuditTrail } from '../audit/audit-trail';
import { AdminClaimsApi } from './admin-claims-api';
import { ClaimDecision } from './claim-decision';
import { claimModerationFailure } from './claim-moderation-error';
import { ClaimRejectPanel } from './claim-reject-panel';
import {
  AdminDialogBody,
  AdminFormDialog,
  injectRefocus,
  type AdminFormDialogResult,
} from '../console/admin-form-dialog';
import { AdminSummaryStore } from '../admin-summary.store';
import { claimantAccountLabel } from './claimant-account-label';
import { DomainMatchSignal } from './domain-match-signal';
import { isStatus } from '../http-status';
import { productRolesLabel } from '../product-roles/product-roles-label';
import { seatLabel } from '../seat-label';
import { ownedIntegrationsLabel } from '../product-roles/owned-integrations-label';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_LABEL_CLASS,
  CONSOLE_PANEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import { adminStatusTone, type AdminStatusKey } from '../console/status-tones';
import { QUEUE_BODY_CLASS, QUEUE_FAILED_CLASS } from '../reviews/queue-classes';
import {
  CONSOLE_FACTS_CLASS,
  CONSOLE_FACT_VALUE_CLASS,
  CONSOLE_FOREST_LINK_CLASS,
  CONSOLE_NEUTRAL_BOX_CLASS,
} from '../console/console-detail';

/** Same page size as the vendor and connector trails. */
const AUDIT_PAGE_SIZE = 25;

/**
 * AECI-739 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §5.2 — one vendor claim, at
 * `/admin/claims/:id`, rendered in the `AdminShell` layout's outlet.
 *
 * **Why this screen exists.** §5.2 tells an operator that a pure-connector
 * vendor's claim must be neither granted (an unconditional `verified` entitlement
 * plus the badge) nor rejected (a real decline email to exactly the party we want
 * a relationship with) — it is PARKED as `open` and routed to the partnership
 * track out of band. Until this route, the product had nowhere to record that:
 * step 6 sent the conversation to Linear comments "so nobody looks for an
 * in-product home that does not exist", and the console showed a lengthening
 * queue of open claims with no visible reason why any of them was parked.
 * AECI-1367 retired parking: a pure-connector claim is approved like any other,
 * and the queue shows a neutral "contact them directly" flag. The note stays as
 * the record of what was said out of band.
 *
 * Seven sections, all read together — which is why this is a FLAT child of
 * `/admin` with no per-route resolver, exactly like `/admin/vendors/:id` and
 * `/admin/users/:id`: a route per tab would buy nothing but resolvers. The gate is
 * the parent's `adminSummaryResolver`; this page paints its shell during SSR and
 * fetches in `afterNextRender`, so it never reads a cookie or a session directly.
 *
 * 1. **Claim** — submitter, target, status, body, source and Linear links.
 * 2. **Verification signals** — the same evidence the queue row carries,
 *    including the §5.2 payer test through the SHARED `productRolesLabel`, so the
 *    two screens cannot describe one vendor differently.
 * 3. **Operator note** — the write this issue adds. Free text, admin-only, never
 *    emailed, writable at every status.
 * 4. **Duplicate explanation** — §5.2 step 5's trap made legible.
 * 5. **In-review explainer** — shown only at that status.
 * 6. **Audit trail** (AECI-1276) — the claim's own `vendor_request` rows through
 *    the shared `<aec-audit-trail>`. This is where the note's history lives, so
 *    the note help text's promise is kept on the same page. It loads on its own,
 *    after the claim, and fails soft: a trail error never hides the claim. It
 *    loads fresh every time the page opens and refetches after a note save. A
 *    Managed grant's `vendor_entitlement.granted` row is filed against the vendor
 *    and stays on `/admin/vendors/:id`.
 *
 * 7. **Decision** (AECI-1947) — Grant and Reject, through the queue's own
 *    `<aec-claim-decision>`: the same flags and confirm step, and the same Reject
 *    dialog with its optional note (AECI-2549), so the claim is decided beside its
 *    evidence and both places behave alike. A
 *    decided claim shows its outcome and no controls. A decision of an `open`
 *    claim ticks the shared nav badge down, as the queue does.
 *
 * One boundary this screen deliberately does NOT cross: **it does not manage the
 * plan**. Licenses are the plan (AECI-1375), and they live on the vendor's Billing
 * tab, which this page links to rather than re-rendering.
 */
@Component({
  selector: 'aec-claim-detail',
  imports: [
    AdminDialogBody,
    AdminFormDialog,
    AecButton,
    AecFormSubmit,
    AuditTrail,
    Chip,
    ClaimDecision,
    ClaimRejectPanel,
    DatePipe,
    DomainMatchSignal,
    NewTabIcon,
    RouterLink,
  ],
  templateUrl: './claim-detail.html',
})
export class ClaimDetail {
  private readonly api = inject(AdminClaimsApi);
  private readonly route = inject(ActivatedRoute);
  /** `{path}#admin-claim-duplicate`. A bare `#id` resolves against `<base href="/">` (AECI-1839). */
  protected readonly duplicateHref = injectInPageHref('admin-claim-duplicate');

  private readonly breadcrumbs = inject(AdminBreadcrumbStore);
  private readonly summaryStore = inject(AdminSummaryStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly refocus = injectRefocus();
  private readonly rejectDialog = viewChild.required(AdminFormDialog);

  // AECI-2111: the console's detail page (mock-up 14): flat panels, labelled facts.
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly factsClass = CONSOLE_FACTS_CLASS;
  protected readonly valueClass = CONSOLE_FACT_VALUE_CLASS;
  protected readonly bodyClass = QUEUE_BODY_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  protected readonly neutralBoxClass = CONSOLE_NEUTRAL_BOX_CLASS;
  protected readonly inlineLinkClass = CONSOLE_FOREST_LINK_CLASS;
  protected readonly tableLinkClass = CONSOLE_TABLE.link;
  protected readonly fieldLabelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  /** The duplicate chip's link: no underline of its own, the chip is the target. */
  protected readonly chipLinkClass =
    'inline-flex rounded-pill no-underline hover:opacity-80 focus-visible:outline-3 focus-visible:outline-offset-3';
  protected readonly tone = adminStatusTone;

  protected readonly claimId = signal(this.route.snapshot.paramMap.get('id') ?? '');
  protected readonly claim = signal<AdminClaimDetail | null>(null);

  /** A claim has no name of its own — what an operator recognises it by is its
   *  TARGET, which is what the heading and the breadcrumb's last crumb both show.
   *  `targetFallbackLabel` already carries the "target row is gone" case (the
   *  claim outlives a retracted product), and before the fetch resolves it shows
   *  the same word the trail does, from the one place that word is defined. */
  protected readonly headingLabel = computed(() => {
    const claim = this.claim();
    if (!claim) return ADMIN_DETAIL_FALLBACK_LABELS['claims'] ?? '';
    return claim.target?.name ?? this.targetFallbackLabel(claim.target_type);
  });

  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  /** 404 (unknown id) and 422 (the id is a CORRECTION, which moderates through
   *  `/admin/requests`) are two different wrong turns and get two different
   *  messages — a shared "not found" would send an operator looking for a row
   *  that exists. */
  protected readonly notFound = signal(false);
  protected readonly notAClaim = signal(false);

  /** The textarea's working value — the note as edited, not as stored. */
  protected readonly noteDraft = signal('');
  protected readonly notePending = signal(false);
  protected readonly noteFailed = signal('');

  /** True while a Grant or Reject runs. */
  protected readonly decisionPending = signal(false);
  /** A refused grant's message, shown under the decision. */
  protected readonly decisionFailed = signal<string | null>(null);
  /** The Reject dialog's refusal (AECI-2549). */
  protected readonly rejectError = signal<string | null>(null);
  /** The rejected claim, shown once the dialog has closed. */
  private rejectedOnClose: AdminClaimDetail | null = null;

  /** The page's ONE polite live region: a note save changes text already on
   *  screen, so without an announcement it is silent to a screen reader. */
  protected readonly liveMessage = signal('');

  // ── Audit (AECI-1276) ──────────────────────────────────────────────────────
  // Page-owned state, the same set `/admin/connectors/:id` keeps. The trail
  // component is display-only.
  protected readonly auditRows = signal<readonly AdminAuditRow[]>([]);
  protected readonly auditTotal = signal(0);
  protected readonly auditPage = signal(1);
  protected readonly auditPerPage = AUDIT_PAGE_SIZE;
  protected readonly auditLoading = signal(true);
  protected readonly auditFailed = signal(false);
  protected readonly auditEmailsAvailable = signal(true);

  constructor() {
    afterNextRender(() => {
      void this.load();
    });

    // AECI-777 — feed the shell's breadcrumb. An effect rather than a line inside
    // `load()` so a refetch republishes too (the note save re-sets `claim`), and so
    // the id travels with the label (the store keys on it to reject a label left
    // over from the last page).
    effect(() => {
      if (this.claim()) this.breadcrumbs.publish(this.claimId(), this.headingLabel());
    });
  }

  private async load(): Promise<void> {
    const id = this.claimId();
    if (!id) {
      this.notFound.set(true);
      this.loading.set(false);
      return;
    }
    this.loadFailed.set(false);
    this.notFound.set(false);
    this.notAClaim.set(false);
    this.loading.set(true);
    try {
      const claim = await this.api.getClaim(id);
      this.claim.set(claim);
      this.noteDraft.set(claim.admin_notes ?? '');
      // Only once the id is known to be a claim. A 404 or 422 has no trail to
      // show, and the trail's own failure never touches the flags above.
      void this.loadAudit();
    } catch (err) {
      // Structural, not `instanceof` — the admin bundle is lazily chunked, so an
      // error built in one chunk and caught in another can fail an identity check.
      if (isStatus(err, 404)) this.notFound.set(true);
      else if (isStatus(err, 422)) this.notAClaim.set(true);
      else this.loadFailed.set(true);
      this.claim.set(null);
    } finally {
      this.loading.set(false);
    }
  }

  protected retry(): void {
    void this.load();
  }

  // ── Operator note ──────────────────────────────────────────────────────────

  protected onNoteInput(event: Event): void {
    this.noteDraft.set((event.target as HTMLTextAreaElement).value);
  }

  /** True when the draft differs from what is stored — drives the Save button's
   *  disabled state. A no-op save is a legal 200 server-side, but offering it is
   *  just a way to make an operator wonder whether anything happened. */
  protected noteDirty(): boolean {
    const stored = this.claim()?.admin_notes ?? '';
    return this.noteDraft().trim() !== stored.trim();
  }

  protected revertNote(): void {
    this.noteDraft.set(this.claim()?.admin_notes ?? '');
    this.noteFailed.set('');
  }

  /**
   * Save (or clear) the note. No confirm step, deliberately: a note is text, it is
   * reversible, and every version is preserved in the audit trail — the
   * ask-then-confirm ceremony on `/admin/vendors/:id`'s revoke and
   * `/admin/users/:id`'s ban is there because those are not.
   *
   * Blank saves as `null` (cleared), so "empty the box and save" and "clear" are
   * one action. The response IS the committed state, so the page patches in place
   * rather than refetching.
   */
  protected async saveNote(): Promise<void> {
    const id = this.claimId();
    if (!id || this.notePending()) return;
    const next = this.noteDraft().trim() ? this.noteDraft().trim() : null;

    this.notePending.set(true);
    this.noteFailed.set('');
    try {
      const updated = await this.api.saveNotes(id, next);
      this.claim.set(updated);
      this.noteDraft.set(updated.admin_notes ?? '');
      // The save wrote a `vendor_claim.note_updated` row (or nothing, on a no-op).
      // Back to page 1, where the newest row is.
      this.auditPage.set(1);
      void this.loadAudit();
      this.liveMessage.set(
        next === null
          ? $localize`:@@admin.claims.detail.note.announce.cleared:Operator note cleared.`
          : $localize`:@@admin.claims.detail.note.announce.saved:Operator note saved.`,
      );
    } catch (err) {
      this.noteFailed.set(this.noteErrorMessage(err));
      // A failed save moves focus to its message (the console's danger-pattern rule).
      afterNextRender(
        {
          write: () =>
            this.host.nativeElement.querySelector<HTMLElement>('#admin-claim-note-failed')?.focus(),
        },
        { injector: this.injector },
      );
    } finally {
      this.notePending.set(false);
    }
  }

  // ── Decision (AECI-1947) ───────────────────────────────────────────────────

  /**
   * Grant, from `<aec-claim-decision>`. The same PATCH and the same refusal reading
   * as the queue (`claimModerationFailure`). On success the page shows the decision
   * at once from the response, then reloads the claim and its trail, so the signals
   * reworded for the new status and the decision's audit row both appear. Focus
   * moves to the outcome, because the controls it was on are gone.
   *
   * The nav badge counts `open` claims only, so an `in_review` decision leaves it
   * alone, and an "already decided" refusal never decrements: whoever won already did.
   */
  protected async approve(): Promise<void> {
    const claim = this.claim();
    if (!claim || this.decisionPending()) return;
    const wasOpen = claim.status === 'open';
    this.decisionFailed.set(null);
    this.decisionPending.set(true);
    try {
      const res = await this.api.moderate(claim.id, { action: 'approve' });
      this.claim.set(this.decided(claim, res.request, true));
      if (wasOpen) this.summaryStore.decrement('claims');
      this.liveMessage.set(
        $localize`:@@admin.claims.announce.approvedFree:Claim approved on the Free plan: vendor access was activated.`,
      );
      this.focusAfterRender('admin-claim-outcome');
      await this.refreshAfterDecision();
    } catch (err) {
      const failure = claimModerationFailure(err);
      if (failure.kind === 'alreadyDecided') {
        this.liveMessage.set(this.alreadyDecidedMessage());
        await this.refreshAfterDecision();
        this.focusAfterRender('admin-claim-outcome');
      } else {
        this.decisionFailed.set(failure.message);
        this.focusAfterRender(`claim-${claim.id}-failed`);
      }
    } finally {
      this.decisionPending.set(false);
    }
  }

  /** AECI-2549: Reject opens the page's dialog. Runs in the opener's click. */
  protected openReject(): void {
    this.decisionFailed.set(null);
    this.rejectError.set(null);
    this.rejectedOnClose = null;
    this.rejectDialog().open();
  }

  /**
   * The Reject dialog's confirm: the queue's PATCH and refusal reading, with the
   * optional internal note. On success, or when the claim was already decided, the
   * dialog closes and `onRejectClosed` shows the outcome. Any other refusal keeps
   * the dialog open with the message inside it.
   */
  protected async confirmReject(reason: string): Promise<void> {
    const claim = this.claim();
    if (!claim || this.decisionPending()) return;
    const wasOpen = claim.status === 'open';
    const input: ModerateClaimInput = { action: 'reject', ...(reason ? { reason } : {}) };
    this.rejectError.set(null);
    this.decisionPending.set(true);
    try {
      const res = await this.api.moderate(claim.id, input);
      this.decisionPending.set(false);
      if (wasOpen) this.summaryStore.decrement('claims');
      this.rejectedOnClose = this.decided(claim, res.request, false);
      this.rejectDialog().finish($localize`:@@admin.claims.announce.rejected:Claim rejected.`);
    } catch (err) {
      this.decisionPending.set(false);
      const failure = claimModerationFailure(err);
      if (failure.kind === 'alreadyDecided') {
        this.rejectDialog().finish(this.alreadyDecidedMessage(), { reload: true });
      } else {
        this.rejectError.set(failure.message);
      }
    }
  }

  /** The dialog has closed, so the page is visible again (AECI-2126). The rejected
   *  claim shows, the region announces, then the claim and its trail reload. Focus
   *  goes to the outcome, since Reject is gone. Cancel leaves focus on Reject. */
  protected async onRejectClosed(result: AdminFormDialogResult): Promise<void> {
    const rejected = this.rejectedOnClose;
    this.rejectedOnClose = null;
    this.rejectError.set(null);
    if (rejected) {
      this.claim.set(rejected);
      this.refocus(['admin-claim-outcome']);
    }
    if (result.message) this.liveMessage.set(result.message);
    if (!rejected && !result.reload) return;
    await this.refreshAfterDecision();
    // After a lost race the outcome appears only once the claim has reloaded.
    if (!rejected) this.refocus(['admin-claim-outcome']);
  }

  /** The claim as the PATCH left it, before the reload. */
  private decided(
    claim: AdminClaimDetail,
    request: { status: AdminClaimDetail['status']; resolved_at: string | null },
    granted: boolean,
  ): AdminClaimDetail {
    return { ...claim, status: request.status, resolved_at: request.resolved_at, granted };
  }

  private alreadyDecidedMessage(): string {
    return $localize`:@@admin.claims.detail.decision.announce.alreadyDecided:This claim was already decided. The page now shows that decision.`;
  }

  /** Reload the claim and its trail after a decision. A failed reload keeps what is
   *  on screen: the decision itself has already landed. The note draft is left
   *  alone, so an unsaved edit survives. */
  private async refreshAfterDecision(): Promise<void> {
    try {
      this.claim.set(await this.api.getClaim(this.claimId()));
    } catch {
      // Keep the claim as shown. The next open reads it fresh.
    }
    this.auditPage.set(1);
    void this.loadAudit();
  }

  /** Only open / in-review claims can be decided. */
  protected isDecided(status: AdminClaimDetail['status']): boolean {
    return status === 'resolved' || status === 'rejected';
  }

  /** The decided claim's outcome, worded like the "Claimant account" signal. */
  protected outcomeLabel(claim: AdminClaimDetail): string {
    if (claim.status === 'rejected') {
      return $localize`:@@admin.claims.detail.decision.outcome.rejected:Rejected. No vendor account was granted.`;
    }
    return claim.granted
      ? $localize`:@@admin.claims.detail.decision.outcome.granted:Approved. A vendor account was granted.`
      : $localize`:@@admin.claims.detail.decision.outcome.resolvedNoGrant:Resolved without a grant.`;
  }

  private focusAfterRender(elementId: string): void {
    afterNextRender(
      {
        write: () =>
          this.host.nativeElement.querySelector<HTMLElement>(`[id="${elementId}"]`)?.focus(),
      },
      { injector: this.injector },
    );
  }

  // ── Audit trail (AECI-1276) ────────────────────────────────────────────────

  protected goToAuditPage(page: number): void {
    this.auditPage.set(page);
    void this.loadAudit();
  }

  protected retryAudit(): void {
    void this.loadAudit();
  }

  private async loadAudit(): Promise<void> {
    const id = this.claimId();
    if (!id) return;
    this.auditLoading.set(true);
    this.auditFailed.set(false);
    try {
      const response = await this.api.listAudit(id, {
        page: this.auditPage(),
        perPage: this.auditPerPage,
      });
      this.auditRows.set(response.data);
      this.auditTotal.set(response.total);
      this.auditEmailsAvailable.set(response.actor_emails_available);
    } catch {
      this.auditFailed.set(true);
      this.auditRows.set([]);
      this.auditTotal.set(0);
    } finally {
      this.auditLoading.set(false);
    }
  }

  /** 404 means the claim went away underneath us (nothing else on this endpoint
   *  can 404), so say that rather than "try again" — retrying cannot help. */
  private noteErrorMessage(err: unknown): string {
    if (isStatus(err, 404)) {
      return $localize`:@@admin.claims.detail.note.error.gone:This claim no longer exists. Your note was not saved.`;
    }
    return $localize`:@@admin.claims.detail.note.error.generic:We couldn't save the note. Your session may have expired.`;
  }

  // ── Labels ─────────────────────────────────────────────────────────────────

  protected statusLabel(status: AdminClaimDetail['status']): string {
    switch (status) {
      case 'open':
        return $localize`:@@admin.claims.detail.status.open:Open`;
      case 'in_review':
        return $localize`:@@admin.claims.detail.status.inReview:In review`;
      case 'resolved':
        return $localize`:@@admin.claims.detail.status.resolved:Approved`;
      case 'rejected':
        return $localize`:@@admin.claims.detail.status.rejected:Rejected`;
    }
  }

  /** The chip tone for a claim status. Exhaustive, so a new status is a compile error. */
  protected statusTone(status: AdminClaimDetail['status']) {
    let key: AdminStatusKey;
    switch (status) {
      case 'open':
        key = 'open';
        break;
      case 'in_review':
        key = 'inReview';
        break;
      case 'resolved':
        key = 'approved';
        break;
      case 'rejected':
        key = 'rejected';
        break;
    }
    return adminStatusTone(key);
  }

  /** The "Claimant account" signal, worded for the claim's status (AECI-1278).
   *  The SAME helper `/admin/claims` uses. */
  protected readonly accountLabel = claimantAccountLabel;

  /** The §5.2 payer test as one readable line — the SAME helper `/admin/claims`
   *  and `/admin/vendors/:id` use. */
  protected readonly roleBreakdownLabel = productRolesLabel;
  /** The §5.2 step 1a owner signal (AECI-1041), shared with the queue. */
  protected readonly ownedLabel = ownedIntegrationsLabel;

  protected targetFallbackLabel(type: AdminClaimDetail['target_type']): string {
    return type === 'product'
      ? $localize`:@@admin.claims.detail.target.unknownProduct:Unknown product`
      : $localize`:@@admin.claims.detail.target.unknownVendor:Unknown vendor`;
  }

  protected targetRouterLink(claim: AdminClaimDetail): string[] | null {
    if (!claim.target) return null;
    return claim.target_type === 'product'
      ? ['/products', claim.target.slug]
      : ['/vendors', claim.target.slug];
  }

  /** Display name, else email (AECI-1277) — the rule shared with the roster. */
  protected readonly seatLabel = seatLabel;
  /** AECI-1063: the "Found us via" channel label, shared with the form. */
  protected readonly foundViaLabel = foundViaLabel;

  /**
   * FALLBACK person link (AECI-847): a pre-built LinkedIn people-search URL from
   * the claimant's name, falling back to their email. Rendered only when the
   * claimant supplied no `submitter_linkedin_url` of their own. A LINK only — the
   * reviewer opens it deliberately and no claimant data leaves AECi at render time
   * (§8.3(4)); real person-lookup providers stay a deferred DPA/GDPR call (§11).
   *
   * Duplicated from `ClaimQueue.linkedInSearchUrl` rather than shared: it is four
   * lines with no state, and the two surfaces are already parallel copies by
   * design (§5.1 "the surface is a /admin/requests clone").
   */
  protected linkedInSearchUrl(claim: AdminClaimDetail): string {
    const keywords = claim.submitter_name?.trim()
      ? claim.submitter_name.trim()
      : claim.submitter_email;
    return `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(keywords)}`;
  }

  /** Which of the queue's two duplicate rules this sibling matched. */
  protected matchReasonLabel(reason: ClaimDuplicateSibling['match_reason']): string {
    return reason === 'target'
      ? $localize`:@@admin.claims.detail.duplicate.reason.target:Same claimed target`
      : $localize`:@@admin.claims.detail.duplicate.reason.submitter:Same submitter and target`;
  }
}
