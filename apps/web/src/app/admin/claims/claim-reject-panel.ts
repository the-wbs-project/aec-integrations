import { Component, input, output, signal } from '@angular/core';

import { AecButton } from '../../shared/button/button';
import { FIELD_HINT_CLASS, FIELD_INPUT_CLASS } from '../../shared/form-field/form-field-classes';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { CONSOLE_LABEL_CLASS } from '../console/console-table';
import { QUEUE_FAILED_CLASS } from '../reviews/queue-classes';

/**
 * AECI-2549: the body of the claim Reject dialog, on `/admin/claims` and
 * `/admin/claims/:id`. Each page renders it inside its one `aec-admin-form-dialog`,
 * whose title says what the dialog does and whose subtitle names the claim.
 *
 * It holds the optional internal reason (recorded in the audit log, never emailed:
 * the claimant email is neutral, §9), the page's refusal as a `role="alert"`, a
 * danger confirm and Cancel. The page owns the PATCH, `busy` and `error`, and
 * closes the dialog on Cancel. The dialog recreates the panel on every open, so a
 * draft never outlives its dialog. No live region of its own: the dialog keeps one.
 */
@Component({
  selector: 'aec-claim-reject-panel',
  imports: [AecButton, AecFormSubmit],
  host: { class: 'block' },
  template: `
    @let id = claimId();
    <form method="dialog" novalidate (aecSubmit)="confirm()" class="grid gap-2">
      <label
        [attr.for]="'claim-reason-' + id"
        [class]="labelClass"
        i18n="@@admin.claims.reject.label"
      >
        Internal reason (optional)
      </label>
      <p
        [id]="'claim-reason-' + id + '-help'"
        [class]="hintClass"
        i18n="@@admin.claims.reject.help"
      >
        Recorded in the audit log, not shared with the claimant. The rejection email is neutral.
      </p>
      <textarea
        [id]="'claim-reason-' + id"
        rows="3"
        [attr.aria-describedby]="
          'claim-reason-' + id + '-help' + (error() ? ' claim-' + id + '-reject-failed' : '')
        "
        [value]="reason()"
        (input)="onInput($event)"
        [class]="inputClass"
        class="min-h-24 resize-y py-3"
      ></textarea>
      @if (error(); as message) {
        <p [id]="'claim-' + id + '-reject-failed'" [class]="failedClass" role="alert">
          {{ message }}
        </p>
      }
      <div class="mt-2 flex flex-wrap gap-3">
        <button
          aecButton
          variant="danger"
          compact
          type="submit"
          [disabled]="busy()"
          data-testid="claim-reject-confirm"
        >
          @if (busy()) {
            <span i18n="@@admin.claims.rejecting">Rejecting…</span>
          } @else {
            <span i18n="@@admin.claims.reject.confirm">Confirm rejection</span>
          }
        </button>
        <button
          aecButton
          variant="ghost"
          type="button"
          (click)="cancel()"
          [disabled]="busy()"
          i18n="@@admin.claims.form.cancel2"
        >
          Cancel
        </button>
      </div>
    </form>
  `,
})
export class ClaimRejectPanel {
  /** The claim being rejected: the stem of every id the panel renders. */
  readonly claimId = input.required<string>();
  /** True while the page's PATCH runs. */
  readonly busy = input(false);
  /** The page's refusal, or null. */
  readonly error = input<string | null>(null);

  /** The trimmed internal reason; empty when none was given. */
  readonly confirmed = output<string>();
  /** Cancel. The page closes the dialog. */
  readonly cancelled = output<void>();

  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;

  protected readonly reason = signal('');

  protected onInput(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
  }

  protected confirm(): void {
    if (this.busy()) return;
    this.confirmed.emit(this.reason().trim());
  }

  protected cancel(): void {
    if (this.busy()) return;
    this.cancelled.emit();
  }
}
