import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

import { AecButton } from '../../shared/button/button';
import { FIELD_HINT_CLASS, FIELD_INPUT_CLASS } from '../../shared/form-field/form-field-classes';
import { isReplayedEvent } from '../../core/event-replay';
import { CONSOLE_LABEL_CLASS } from '../console/console-table';
import { QUEUE_FAILED_CLASS } from '../reviews/queue-classes';
import type { RequestDecisionChoice, RequestDecisionOption } from './request-decision';

/**
 * AECI-2483: the body of a `/admin/requests` decision dialog (`ADMIN_PANEL_SPEC.md`
 * §5.17a). Each section renders it inside its one `aec-admin-form-dialog`, whose title
 * is the option's `formLabel` and whose description is its `summary`. The contract of
 * the whole decision is on `RequestDecision` (`request-decision.ts`).
 *
 * It holds the fields the decision takes and the reason rule. Anything projected sits
 * first (the product picker, the move's name and internal note). Then the reason: a
 * required one on a decline, the option's `note` on an accept that asks for one. An
 * empty required reason sends nothing, shows "Enter a reason" and focuses the field.
 * Then the section's refusal in a `role="alert"` (`{idBase}-error`), a primary confirm
 * for an accept or a danger confirm for a decline, and Cancel.
 *
 * The dialog recreates the panel on every open, so a draft never outlives its dialog.
 * No live region of its own: the dialog keeps one.
 */
@Component({
  selector: 'aec-request-decision-panel',
  imports: [AecButton],
  templateUrl: './request-decision-panel.html',
  host: { class: 'block' },
})
export class RequestDecisionPanel {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  /** The prefix of every id the panel renders (`request-{id}`). */
  readonly idBase = input.required<string>();
  /** The decision this dialog confirms. */
  readonly option = input.required<RequestDecisionOption>();
  /** Who sees the reason ("The vendor sees this reason."). Read with the field. */
  readonly reasonHint = input.required<string>();
  /** Native cap on the reason. The API's own maximum. */
  readonly reasonMaxLength = input.required<number>();
  /** True while the decision runs. */
  readonly busy = input(false);
  /** The section's refusal, or null. */
  readonly error = input<string | null>(null);

  readonly confirmed = output<RequestDecisionChoice>();
  /** Cancel. The section closes the dialog. */
  readonly cancelled = output<void>();

  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;

  protected readonly reason = signal('');
  /** The panel's own refusal: an empty reason. */
  protected readonly reasonError = signal<string | null>(null);
  /** The one message the alert shows: the section's refusal, else the empty reason. */
  protected readonly message = computed(() => this.error() ?? this.reasonError());

  protected cancel(): void {
    if (this.busy()) return;
    this.cancelled.emit();
  }

  /**
   * Escape on an open list inside the panel (the product picker's) closes that list
   * only. The CDK closes the dialog from a listener on the document, so the event stops
   * here. The list's own handler on its input has already run.
   */
  protected onEscape(event: Event): void {
    const target = event.target as HTMLElement | null;
    if (target?.getAttribute('aria-expanded') !== 'true') return;
    event.stopPropagation();
  }

  protected onReason(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
    this.reasonError.set(null);
  }

  protected submit(event: Event): void {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
    const option = this.option();
    if (this.busy()) return;
    const reason = option.kind === 'decline' || option.note ? this.reason().trim() : '';
    if (option.kind === 'decline' && reason === '') {
      this.refuseEmpty(
        $localize`:@@admin.requests.decision.reasonRequired:Enter a reason. A decline always needs one.`,
      );
      return;
    }
    if (option.kind === 'accept' && option.note?.required && reason === '') {
      this.refuseEmpty(
        $localize`:@@admin.requests.decision.noteRequired:Enter a reason. This decision always needs one.`,
      );
      return;
    }
    this.reasonError.set(null);
    this.confirmed.emit({ key: option.key, reason });
  }

  /** The reason field's description: the hint, then any refusal. The summary is the
   *  dialog's own description, read when it opens. */
  protected reasonDescribedBy(): string {
    const base = this.idBase();
    return `${base}-reason-hint${this.message() ? ` ${base}-error` : ''}`;
  }

  private refuseEmpty(message: string): void {
    this.reasonError.set(message);
    const id = `${this.idBase()}-reason`;
    afterNextRender(
      { write: () => this.host.nativeElement.querySelector<HTMLElement>(`[id="${id}"]`)?.focus() },
      { injector: this.injector },
    );
  }
}
