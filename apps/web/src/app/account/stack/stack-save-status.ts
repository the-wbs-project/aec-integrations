import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AecIcon } from '../../shared/icon/icon';
import { stackFailureText } from './stack-failure';
import { StackSaveState, type StackSaveLine } from './stack-save-state';
import { StackSessionEnded } from './stack-session-ended';

/** The statuses that confirm the product is on the list, with a check and the link. */
const CONFIRMED: ReadonlySet<StackSaveLine> = new Set([
  'added',
  'saved-to',
  'already',
  'moved',
  'restored',
]);

/**
 * `aec-stack-save-status`: the status row under the product hero's actions (AECI-2508,
 * mock-ups 1c to 1e, `docs/MY_STACK_SPEC.md` §6). AECI-2565 moved the group choice into
 * the button's menus, so the row holds no control but Undo and "View my stack".
 *
 * For a signed-in reader only, after hydration. The row keeps a fixed 44px height from
 * the moment the reader is known (mock-up 1c), so saving, removing and the status line
 * move nothing. One line at a time:
 *
 *  - "Saved to your stack. View my stack", or "Saved to Field tools." when the reader
 *    chose a group from the button's list;
 *  - "Moved to Field tools." after a group was chosen in the "In my stack" menu;
 *  - "Removed from your stack. Undo". Undo saves it again, in each group it was in;
 *  - saving, the 200-product limit and each failure, in the wording every My stack
 *    surface shares (`stack-failure.ts`, AECI-2551). A failed Undo keeps Undo, so the
 *    reader can try again. A failed move can be tried again from the menu. A session
 *    that ended shows "Your session has ended. Sign in again" (`aec-stack-session-ended`).
 *
 * The sentence is a polite live region, in the DOM before the first press, so every
 * change is announced. The controls (Undo, "View my stack") sit beside it, outside the
 * region, so their labels are never read as part of the line. Undo hands focus to the
 * main button. Nothing here reaches analytics beyond the store's counts.
 *
 * The row reserves one 44px line. A long group name may wrap it on a phone.
 */
@Component({
  selector: 'aec-stack-save-status',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecIcon, RouterLink, StackSessionEnded],
  host: { class: 'ph-no-capture block' },
  template: `
    @if (state.view() === 'reader') {
      <div
        class="mt-3 flex min-h-11 flex-wrap items-center gap-x-5 gap-y-2 text-t-14 text-(--text-on-brand)"
        data-testid="stack-save-status-row"
      >
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <!-- The announced region holds the sentence only. Undo and "View my stack" sit
             beside it, so a screen reader never reads their labels as part of the line. -->
          <p
            class="flex items-center gap-x-2"
            role="status"
            aria-live="polite"
            data-testid="stack-save-status"
          >
            @if (confirmed()) {
              <aec-icon name="check" decorative [size]="4" />
            }
            @switch (state.status()) {
              @case ('saving') {
                <span i18n="@@myStack.save.saving">Saving…</span>
              }
              @case ('removing') {
                <span i18n="@@myStack.save.removing">Removing…</span>
              }
              @case ('added') {
                <span i18n="@@myStack.save.added">Saved to your stack.</span>
              }
              @case ('already') {
                <span i18n="@@myStack.save.already">Already in your stack.</span>
              }
              @case ('saved-to') {
                <span i18n="@@myStack.save.savedTo">Saved to {{ groupLabel() }}.</span>
              }
              @case ('moved') {
                <span i18n="@@myStack.save.movedTo">Moved to {{ groupLabel() }}.</span>
              }
              @case ('restored') {
                <span i18n="@@myStack.save.restored">Back in your stack.</span>
              }
              @case ('removed') {
                <span i18n="@@myStack.save.removed">Removed from your stack.</span>
              }
              @default {
                @if (failureText(); as text) {
                  <span>{{ text }}</span>
                }
              }
            }
          </p>
          @if (sessionEnded()) {
            <!-- The session ended (AECI-2551). The press is kept, so the save completes
                 after sign-in, as the signed-out button does. -->
            <aec-stack-session-ended tone="on-brand" />
          }
          @if (state.status() === 'removed' || state.status() === 'undo-failed') {
            <button
              type="button"
              [class]="linkClass"
              (click)="undo()"
              data-testid="stack-save-undo"
              i18n="@@myStack.save.undo"
            >
              Undo
            </button>
          }
          @if (confirmed() || (state.status() === 'save-failed' && state.failure() === 'limit')) {
            <a
              routerLink="/account/stack"
              [class]="linkClass"
              data-testid="stack-save-view"
              i18n="@@myStack.save.view"
              >View my stack</a
            >
          }
        </div>
      </div>
    }
  `,
})
export class StackSaveStatus {
  protected readonly state = inject(StackSaveState);

  /** A Bone link on Forest with a permanent underline and the Bone ring, 44px tall. */
  protected readonly linkClass =
    'inline-flex min-h-11 items-center rounded-mark font-semibold text-(--text-on-brand) underline underline-offset-3 hover:decoration-2 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--focus-ring-on-brand)';

  /**
   * Undo goes away as it acts, so focus moves to the main button first, before the line
   * changes (AECI-2476). The button then reads "In my stack" again.
   */
  protected undo(): void {
    this.state.focusToggle();
    void this.state.undo();
  }

  /** A failed line's sentence. Empty for a session that ended: the step says it. */
  protected readonly failureText = computed(() => {
    const failure = this.state.failure();
    return failure === null || !this.state.status()?.endsWith('-failed')
      ? null
      : stackFailureText(failure);
  });

  protected readonly sessionEnded = computed(
    () => this.state.failure() === 'session' && !!this.state.status()?.endsWith('-failed'),
  );

  protected readonly confirmed = computed(() => {
    const status = this.state.status();
    return status !== null && CONFIRMED.has(status);
  });

  /** The group a "Saved to" or "Moved to" line names. `null` is "Ungrouped". */
  protected readonly groupLabel = computed(
    () => this.state.statusGroup() ?? $localize`:@@myStack.save.ungrouped:Ungrouped`,
  );
}
