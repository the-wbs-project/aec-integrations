import { DatePipe } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

import { CLAIM_OWNER_REVIEW_DAYS, claimOwnerReviewDeadline, type AdminClaim } from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { CONSOLE_CAPTION_CLASS } from '../console/console-table';
import { CONSOLE_NEUTRAL_BOX_CLASS, CONSOLE_NOTICE_CLASS } from '../console/console-detail';
import { QUEUE_FAILED_CLASS, QUEUE_FORM_CLASS, QUEUE_HELP_CLASS } from '../reviews/queue-classes';
import { ClaimAccountConflict, claimantSeatConflict } from './claim-account-conflict';

/**
 * AECI-1947 — the claim decision: the flags an operator weighs, then Grant and
 * Reject, and Grant's confirm step. Lifted out of the `/admin/claims`
 * queue row so `/admin/claims/:id` decides a claim the same way (DESIGN.md "The
 * Same-Behavior Rule"). The queue is the anchor: every string, id and focus move
 * is the queue's, unchanged.
 *
 * **What it renders.** The owner-routed or owner-fallback line (AECI-1368) and the
 * neutral connector-vendor flag (AECI-1367), on an open or in-review claim only.
 * The account-conflict box (AECI-1420) at any status, as before. Then, on an open
 * or in-review claim only, the two secondary openers, the form one of them opens,
 * and the parent's failure message.
 *
 * **What it owns.** Which form is open and the reject note. Opening a form moves
 * focus into it, and Cancel or Escape closes it and returns focus to its opener.
 *
 * **What the parent owns.** The PATCH and everything after it. `(approve)` and
 * `(reject)` ask for the decision; the parent sets `busy` while it runs, and on a
 * refusal sets `error` and moves focus to `claim-{id}-failed`. `(formOpened)` fires
 * when either form opens, so the parent can clear a stale failure. The form never
 * needs closing: on success the claim leaves the queue, or its status stops being
 * actionable and the controls go. Failures are worded in one place,
 * `claim-moderation-error.ts`.
 *
 * No live region of its own: each page keeps exactly one.
 */
@Component({
  selector: 'aec-claim-decision',
  imports: [AecButton, AecFormSubmit, ClaimAccountConflict, DatePipe],
  templateUrl: './claim-decision.html',
  // The queue row and the detail panel both lay their decision out as one grid. An
  // empty host (a decided claim with no conflict) takes no gap.
  host: { class: 'grid min-w-0 content-start gap-4 empty:hidden' },
})
export class ClaimDecision {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  /** The claim being decided. `AdminClaimDetail` extends `AdminClaim`, so both pages pass theirs. */
  readonly claim = input.required<AdminClaim>();
  /** Id of the element that names the claim, so every decision button says which one it decides. */
  readonly describedBy = input.required<string>();
  /** True while this claim's PATCH runs. */
  readonly busy = input(false);
  /** The parent's failure message for this claim, or null. */
  readonly error = input<string | null>(null);

  readonly approve = output<void>();
  /** Reject was pressed: the parent opens its Reject dialog from this click. */
  readonly rejectOpened = output<void>();
  readonly formOpened = output<void>();

  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly neutralBoxClass = CONSOLE_NEUTRAL_BOX_CLASS;
  protected readonly helpClass = QUEUE_HELP_CLASS;
  protected readonly formClass = QUEUE_FORM_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;

  /** Grant's confirm is open. It has no field since AECI-1367. */
  protected readonly approveOpen = signal(false);

  /** The owners' review window, in days, for the "did not decide" line (AECI-1368).
   *  Read from the shared constant so the copy cannot drift from the fallback cron. */
  protected readonly reviewDays = CLAIM_OWNER_REVIEW_DAYS;

  /** Only open / in-review claims can be decided; terminal claims are read-only. */
  protected isActionable(status: AdminClaim['status']): boolean {
    return status === 'open' || status === 'in_review';
  }

  /** AECI-1420: the claimant's address is a site admin or holds a seat on another
   *  vendor. The red box shows and Grant is disabled; Reject stays enabled. The
   *  server's `409 GRANT_CONFLICT` stays as the backstop for a stale page. */
  protected hasConflict(claim: AdminClaim): boolean {
    return claimantSeatConflict(claim) !== null;
  }

  /** The conflict box's id, which the disabled Grant names in `aria-describedby`. */
  protected conflictBoxId(claimId: string): string {
    return `claim-account-conflict-${claimId}`;
  }

  /** When a routed claim comes back to AECi (AECI-1368): the shared 7-day rule. */
  protected ownerDeadline(routedToOwnersAt: string): string {
    return claimOwnerReviewDeadline(routedToOwnersAt);
  }

  /** Open the approve confirmation. Grant disables itself, so focus moves to the
   *  form's one sentence: what a grant does is heard before the confirm button. */
  protected openApprove(): void {
    this.formOpened.emit();
    this.approveOpen.set(true);
    this.focusAfterRender(`claim-${this.claim().id}-approve-help`);
  }

  /** Reject asks the parent for its dialog. Runs in the click, so `open()` is safe. */
  protected openReject(): void {
    this.rejectOpened.emit();
  }

  /** Cancel or Escape in Grant's confirm: close it and return focus to Grant. */
  protected cancelApprove(): void {
    if (this.busy()) return;
    this.approveOpen.set(false);
    this.focusAfterRender(`claim-${this.claim().id}-grant`);
  }

  protected confirmApprove(): void {
    if (this.busy()) return;
    this.approve.emit();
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
}
