import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';

import { AecButton } from '../../shared/button/button';
import { FIELD_HINT_CLASS, FIELD_INPUT_CLASS } from '../../shared/form-field/form-field-classes';
import { isReplayedEvent } from '../../core/event-replay';
import { CONSOLE_LABEL_CLASS } from '../console/console-table';
import { QUEUE_FAILED_CLASS, QUEUE_FORM_CLASS, QUEUE_HELP_CLASS } from '../reviews/queue-classes';

/** One decision an open request offers: an opener and the confirm panel it opens. */
export interface RequestDecisionOption {
  /** Stable key, also the opener's id suffix (`{idBase}-{key}`). */
  readonly key: string;
  /** `accept` confirms with no field; `decline` needs a reason. */
  readonly kind: 'accept' | 'decline';
  /** The opener's label ("Resolve", "Approve", "Decline"). */
  readonly label: string;
  /** The panel's accessible name ("Decline the early unassign of …"). */
  readonly formLabel: string;
  /** What the decision does, in one or two sentences. Read before the confirm. */
  readonly summary: string;
  readonly confirmLabel: string;
  /** The confirm reads this while the decision runs ("Rejecting…"). */
  readonly busyLabel: string;
  /** The opener is blocked; the row says why. */
  readonly disabled?: boolean;
  /**
   * An optional note on an accept (AECI-1948: the corrections section's Resolve, whose
   * note is emailed to the sender). The panel then shows a textarea that may be left
   * empty, under this label and hint, and emits the note as `reason`. Ignored on a
   * decline, whose reason is always required. `required` (AECI-2452: the move request
   * section's "Move it", an AECi override whose reason the owner reads) makes the
   * field required, with the decline's rule: empty sends nothing and keeps focus.
   */
  readonly note?: { readonly label: string; readonly hint: string; readonly required?: boolean };
}

/** What `(confirmed)` emits: the decision and its trimmed reason. On an accept it is
 *  the optional note, `''` when none was written or the accept takes none. */
export interface RequestDecisionChoice {
  readonly key: string;
  readonly reason: string;
}

/**
 * AECI-1950: the one decision of every section on `/admin/requests` (Chris's ruling,
 * option A, 2026-12-03; `docs/ADMIN_PANEL_SPEC.md` §5.17a). The early-unassign
 * section was the model.
 *
 * **What it always does.** Each decision is a secondary opener. No decision acts on
 * one click: every opener swaps the openers for one inline panel that states what
 * the decision does, then a primary confirm for an accept or a danger confirm for a
 * decline, and Cancel. A decline always takes a reason. An empty reason sends
 * nothing, shows "Enter a reason" and keeps focus on the field. Opening an accept
 * focuses its summary, so the consequence is heard before the confirm. Opening a
 * decline focuses the reason, which the summary and the hint describe. Cancel and
 * Escape close the panel and return focus to its opener. Escape that closes an open
 * list inside the panel (the product picker's) is left to that list.
 *
 * **What the parent owns.** The write and everything after it. `(opened)` fires with
 * the key when a panel opens, so the parent can clear a stale failure and render
 * fields of its own: anything projected sits between the summary and the reason
 * (the product picker on Added and Already listed). The parent keeps one panel open
 * per section: it passes `held` false to every other row, which closes theirs.
 * `(cancelled)` fires on Cancel and Escape. `(confirmed)` asks for the
 * decision. An accept with a `note` shows an optional textarea before the confirm
 * (AECI-1948). The parent sets `busy` while it runs, and on a refusal sets `error` and
 * moves focus to `{idBase}-error`. On success the row is decided, so the parent
 * stops rendering this component and shows the outcome instead.
 *
 * No live region of its own: each section keeps exactly one.
 */
@Component({
  selector: 'aec-request-decision',
  imports: [AecButton],
  templateUrl: './request-decision.html',
  host: { class: 'grid min-w-0 content-start gap-4' },
})
export class RequestDecision {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  /** The prefix of every id the decision renders, unique per row (`request-{id}`). */
  readonly idBase = input.required<string>();
  /** Id of the element that names the request, so each button says which one it decides. */
  readonly describedBy = input.required<string>();
  readonly options = input.required<readonly RequestDecisionOption[]>();
  /** Who sees the reason ("The vendor sees this reason."). Read with the field. */
  readonly reasonHint = input.required<string>();
  /** Native cap on the reason. The API's own maximum. */
  readonly reasonMaxLength = input.required<number>();
  /** True while this row's decision runs. */
  readonly busy = input(false);
  /** The parent's refusal for this row, or null. */
  readonly error = input<string | null>(null);
  /** False while another row of the section holds the open panel. One panel at a
   *  time per section, so this one closes and drops its draft. */
  readonly held = input(true);

  readonly opened = output<string>();
  readonly confirmed = output<RequestDecisionChoice>();
  readonly cancelled = output<void>();

  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly helpClass = QUEUE_HELP_CLASS;
  protected readonly formClass = QUEUE_FORM_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;

  /** The key of the open panel, if any. */
  protected readonly openKey = signal<string | null>(null);
  protected readonly reason = signal('');
  /** The panel's own refusal: an empty reason. */
  protected readonly reasonError = signal<string | null>(null);

  protected readonly open = computed(
    () => this.options().find((o) => o.key === this.openKey()) ?? null,
  );
  /** The one message the alert shows: the parent's refusal, else the empty reason. */
  protected readonly message = computed(() => this.error() ?? this.reasonError());

  constructor() {
    // Another row opened its panel: close this one.
    effect(() => {
      if (this.held()) return;
      untracked(() => {
        this.openKey.set(null);
        this.reason.set('');
        this.reasonError.set(null);
      });
    });
  }

  protected start(option: RequestDecisionOption): void {
    if (option.disabled) return;
    this.reason.set('');
    this.reasonError.set(null);
    this.openKey.set(option.key);
    this.opened.emit(option.key);
    this.focusAfterRender(
      option.kind === 'decline' ? `${this.idBase()}-reason` : `${this.idBase()}-summary`,
    );
  }

  /** Cancel or Escape: close the panel and return focus to its opener. */
  protected dismiss(): void {
    if (this.busy()) return;
    const key = this.openKey();
    this.openKey.set(null);
    this.reason.set('');
    this.reasonError.set(null);
    this.cancelled.emit();
    if (key) this.focusAfterRender(`${this.idBase()}-${key}`);
  }

  protected onEscape(event: Event): void {
    // An open list inside the panel (the product picker) closes first.
    const target = event.target as HTMLElement | null;
    if (target?.getAttribute('aria-expanded') === 'true') return;
    this.dismiss();
  }

  protected onReason(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
    this.reasonError.set(null);
  }

  protected submit(event: Event): void {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
    const option = this.open();
    if (!option || this.busy()) return;
    const reason = option.kind === 'decline' || option.note ? this.reason().trim() : '';
    if (option.kind === 'decline' && reason === '') {
      this.reasonError.set(
        $localize`:@@admin.requests.decision.reasonRequired:Enter a reason. A decline always needs one.`,
      );
      this.focusAfterRender(`${this.idBase()}-reason`);
      return;
    }
    if (option.kind === 'accept' && option.note?.required && reason === '') {
      this.reasonError.set(
        $localize`:@@admin.requests.decision.noteRequired:Enter a reason. This decision always needs one.`,
      );
      this.focusAfterRender(`${this.idBase()}-reason`);
      return;
    }
    this.reasonError.set(null);
    this.confirmed.emit({ key: option.key, reason });
  }

  /** The reason field's description: the summary, the hint, then any refusal. */
  protected reasonDescribedBy(): string {
    const base = this.idBase();
    return `${base}-summary ${base}-reason-hint${this.message() ? ` ${base}-error` : ''}`;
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
