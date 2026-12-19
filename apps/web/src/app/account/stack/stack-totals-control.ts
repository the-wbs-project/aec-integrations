import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  signal,
} from '@angular/core';

import { Analytics } from '../../analytics/analytics';
import { AecButton } from '../../shared/button/button';
import { AccountApi } from '../account-api';
import { MyStackStore } from './my-stack-store';
import { stackFailureText, type StackFailure } from './stack-failure';
import { StackSessionEnded } from './stack-session-ended';

/** Gives each copy of the control its own element ids: it renders in several places. */
let nextId = 0;

/**
 * `aec-stack-totals-control`: whether the reader's stack counts toward vendor totals
 * (AECI-2501, `docs/MY_STACK_SPEC.md` §6, ruling 37, mock-up 6a).
 *
 * A sentence that says the state and one button that changes it. Chris ruled on
 * 2026-12-10 that it is not a switch: a switch that was off but meant "counted" read as
 * opt-in. Counted is the default: "Your stack counts toward vendor totals." with "Leave
 * me out". Left out: "Your stack is left out of vendor totals." with "Count me in".
 *
 * One component for every place the setting shows: the "My stack" card on `/account`,
 * the first-save notice and the stack page's privacy card. Every copy reads the setting
 * from `MyStackStore` and writes it through the store, so they never disagree.
 *
 * ── SAVING ─────────────────────────────────────────────────────────────────
 * The sentence and the button change the moment the button is pressed. The save runs
 * through `PATCH /api/account/stack/settings`. On a failure the state goes back and an
 * error says nothing changed, in the wording every My stack surface shares
 * (`stack-failure.ts`, AECI-2551): a `429` says to wait a minute, and a session that
 * ended shows "Sign in again" (`aec-stack-session-ended`), back to this page. A second
 * press while a save runs does nothing.
 *
 * ── ACCESSIBILITY ──────────────────────────────────────────────────────────
 * The state sentence and the help text describe the button (`aria-describedby`), so a
 * screen reader on "Leave me out" also hears what is true now. The button keeps focus
 * and stays enabled while saving (`aria-disabled`), so focus never drops to the page.
 * One visible status line, a polite live region, says "Saving…" and then what was
 * saved. A failure is a separate `role="alert"`.
 *
 * Renders nothing until the store has the list, so it adds nothing to a server render.
 */
@Component({
  selector: 'aec-stack-totals-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecButton, StackSessionEnded],
  host: { class: 'ph-no-capture block' },
  template: `
    @if (ready()) {
      <div data-testid="stack-totals">
        <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p [id]="stateId" [class]="stateClass()" data-testid="stack-totals-state">
            @if (excluded()) {
              <ng-container i18n="@@myStack.totals.stateOut"
                >Your stack is left out of vendor totals.</ng-container
              >
            } @else {
              <ng-container i18n="@@myStack.totals.stateIn"
                >Your stack counts toward vendor totals.</ng-container
              >
            }
          </p>
          <button
            aecButton
            [variant]="onBrand() ? 'on-brand-secondary' : 'secondary'"
            type="button"
            class="shrink-0"
            [attr.aria-describedby]="showHelp() ? stateId + ' ' + helpId : stateId"
            [attr.aria-disabled]="saving() ? 'true' : null"
            (click)="toggle()"
            data-testid="stack-totals-button"
          >
            @if (excluded()) {
              <ng-container i18n="@@myStack.totals.countMeIn">Count me in</ng-container>
            } @else {
              <ng-container i18n="@@myStack.totals.leaveMeOut">Leave me out</ng-container>
            }
          </button>
        </div>
        @if (showHelp()) {
          <p
            [id]="helpId"
            class="mt-2 max-w-prose text-sm leading-relaxed text-(--text-secondary)"
            i18n="@@myStack.totals.help"
          >
            Vendors on a paid plan may see roughly how many accounts list each of their products.
            They never see who. This applies from the next monthly total.
          </p>
        }
        <!-- Always in the DOM, so a screen reader is watching it before the first
             press. Empty, it has no height. -->
        <p
          class="text-sm font-semibold"
          [class]="onBrand() ? 'text-(--text-on-brand)' : 'text-(--text-primary)'"
          [class.mt-2]="status() !== ''"
          role="status"
          aria-live="polite"
          data-testid="stack-totals-status"
        >
          {{ status() }}
        </p>
        @if (failure() === 'session') {
          @if (showSessionStep()) {
            <aec-stack-session-ended class="mt-2" [tone]="tone()" />
          }
        } @else if (failure(); as kind) {
          <p
            class="mt-2 text-sm font-semibold"
            [class]="onBrand() ? 'text-(--text-on-brand)' : 'text-(--status-error)'"
            role="alert"
            data-testid="stack-totals-error"
          >
            @if (kind === 'rate') {
              {{ rateText }}
            } @else {
              <ng-container i18n="@@myStack.totals.failed"
                >Could not save that change. Your setting has not changed. Try again.</ng-container
              >
            }
          </p>
        }
      </div>
    }
  `,
})
export class StackTotalsControl {
  private readonly store = inject(MyStackStore);
  private readonly api = inject(AccountApi);
  private readonly analytics = inject(Analytics);

  /**
   * `on-brand` inside the product hero's first-save notice, on the Forest ground
   * (AECI-2508, mock-up 1e): Bone text, the on-brand secondary button, the sentence at
   * 14px. `default` on a white page.
   */
  readonly tone = input<'default' | 'on-brand'>('default');
  /**
   * The help text under the sentence. The first-save notice hides it: its own second
   * sentence already says what vendors may see (mock-up 1e, `MY_STACK_SPEC.md` §6).
   */
  readonly showHelp = input(true);

  /**
   * Whether this copy shows its own "Sign in again" step when the session ended. The
   * stack page shows one step for the whole page, so its copy sets this to `false`.
   */
  readonly showSessionStep = input(true);

  protected readonly onBrand = computed(() => this.tone() === 'on-brand');

  protected readonly stateClass = computed(
    () =>
      'min-w-0 flex-[1_1_12rem] leading-snug font-semibold max-sm:basis-full ' +
      (this.onBrand() ? 'text-t-14 text-(--text-on-brand)' : 'text-t-16 text-(--text-primary)'),
  );

  private readonly uid = nextId++;
  protected readonly stateId = `aec-stack-totals-state-${this.uid}`;
  protected readonly helpId = `aec-stack-totals-help-${this.uid}`;

  /** Shown once the store has read the list. Off or failed, nothing renders. */
  protected readonly ready = computed(() => this.store.settings() !== null);

  /**
   * True when the stack is left out. Follows the stored setting, and is set ahead of it
   * while a save runs, so the page answers the press at once.
   */
  protected readonly excluded = linkedSignal(
    () => this.store.settings()?.excluded_from_totals ?? false,
  );
  protected readonly saving = signal(false);
  /** Why the last save failed, or `null`. One wording with every surface (AECI-2551). */
  protected readonly failure = signal<StackFailure | null>(null);
  protected readonly rateText = stackFailureText('rate');
  /** The visible status line, also the polite live region. */
  protected readonly status = signal('');

  protected async toggle(): Promise<void> {
    if (this.saving()) return;
    const previous = this.excluded();
    const next = !previous;
    this.excluded.set(next);
    this.failure.set(null);
    this.saving.set(true);
    this.status.set($localize`:@@myStack.totals.saving:Saving…`);
    try {
      const res = await this.store.write(() => this.api.updateStackSettings(next));
      const saved = res.settings.excluded_from_totals;
      this.excluded.set(saved);
      this.analytics.stackTotalsSwitchChanged({ excluded: saved });
      // One line for both directions: the sentence above already says the new state
      // (AECI-2476), so the status only confirms the save and when it takes effect.
      this.status.set(
        $localize`:@@myStack.totals.saved:Saved. This applies from the next monthly total.`,
      );
    } catch (err) {
      this.excluded.set(previous);
      this.status.set('');
      this.failure.set(this.store.failureOf(err));
    } finally {
      this.saving.set(false);
    }
  }
}
