import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AecSelect, type AecSelectOption } from '../../shared/aec-select/aec-select';
import { AecIcon } from '../../shared/icon/icon';
import { StackSaveState, type StackSaveLine } from './stack-save-state';

/** The statuses that confirm the product is on the list, with a check and the link. */
const CONFIRMED: ReadonlySet<StackSaveLine> = new Set(['added', 'already', 'moved', 'restored']);

/**
 * `aec-stack-save-status`: the status row under the product hero's actions (AECI-2508,
 * mock-ups 1c to 1e, `docs/MY_STACK_SPEC.md` §6).
 *
 * For a signed-in reader only, after hydration. The row keeps a fixed 44px height from
 * the moment the reader is known (mock-up 1c), so saving, removing and the status line
 * move nothing. One line at a time:
 *
 *  - "Saved to your stack. View my stack", and an "Add to a group" select when the reader
 *    has groups. Picking a group moves the item this visit saved;
 *  - "Removed from your stack. Undo". Undo saves it again, in each group it was in;
 *  - saving, the 200-product limit and each failure.
 *
 * The sentence is a polite live region, in the DOM before the first press, so every
 * change is announced. The controls (Undo, "View my stack", the group select) sit beside
 * it, outside the region, so their labels are never read as part of the line. Undo hands
 * focus to the toggle, and the select keeps focus while it moves the item. Nothing here
 * reaches analytics beyond the store's counts.
 *
 * The row reserves one 44px line. On a phone, when the group select shows, it may grow
 * to two lines (mock-up 1d, `MY_STACK_SPEC.md` §6).
 */
@Component({
  selector: 'aec-stack-save-status',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecIcon, AecSelect, RouterLink],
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
              @case ('moved') {
                <span i18n="@@myStack.save.moved">Saved to {{ groupLabel() }}.</span>
              }
              @case ('restored') {
                <span i18n="@@myStack.save.restored">Back in your stack.</span>
              }
              @case ('removed') {
                <span i18n="@@myStack.save.removed">Removed from your stack.</span>
              }
              @case ('limit') {
                <span i18n="@@myStack.save.limit"
                  >Your stack is full. Remove a product from it first.</span
                >
              }
              @case ('save-failed') {
                <span i18n="@@myStack.save.failed">Could not save. Try again.</span>
              }
              @case ('remove-failed') {
                <span i18n="@@myStack.save.removeFailed">Could not remove it. Try again.</span>
              }
              @case ('move-failed') {
                <span i18n="@@myStack.save.moveFailed">Could not move it. Try again.</span>
              }
            }
          </p>
          @if (state.status() === 'removed') {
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
          @if (confirmed() || state.status() === 'limit') {
            <a
              routerLink="/account/stack"
              [class]="linkClass"
              data-testid="stack-save-view"
              i18n="@@myStack.save.view"
              >View my stack</a
            >
          }
        </div>
        @if (groupOptions(); as options) {
          <aec-select
            tone="on-brand"
            [labelHidden]="true"
            [label]="groupPickerLabel"
            [placeholder]="groupPickerLabel"
            [options]="options"
            [value]="state.savedItem()?.group_id ?? null"
            [disabled]="state.busy()"
            (changed)="state.moveTo($event)"
            data-testid="stack-save-group"
          />
        }
      </div>
    }
  `,
})
export class StackSaveStatus {
  protected readonly state = inject(StackSaveState);

  protected readonly groupPickerLabel = $localize`:@@myStack.save.groupPicker:Add to a group`;

  /** A Bone link on Forest with a permanent underline and the Bone ring, 44px tall. */
  protected readonly linkClass =
    'inline-flex min-h-11 items-center rounded-mark font-semibold text-(--text-on-brand) underline underline-offset-3 hover:decoration-2 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--focus-ring-on-brand)';

  /**
   * Undo goes away as it acts, so focus moves to the toggle first, before the line
   * changes (AECI-2476). The toggle then reads "In my stack" again.
   */
  protected undo(): void {
    this.state.focusToggle();
    void this.state.undo();
  }

  protected readonly confirmed = computed(() => {
    const status = this.state.status();
    return status !== null && CONFIRMED.has(status);
  });

  /** The group the saved item sits in, for "Saved to Field tools." */
  protected readonly groupLabel = computed(() => {
    const groupId = this.state.savedItem()?.group_id ?? null;
    return this.state.groups().find((g) => g.id === groupId)?.label ?? '';
  });

  /**
   * "Add to a group", once the reader has groups and this visit saved the product.
   * "Ungrouped" is offered only once the item sits in a group, so the closed select
   * reads "Add to a group" until the reader picks one.
   */
  protected readonly groupOptions = computed<readonly AecSelectOption[] | null>(() => {
    const item = this.state.savedItem();
    const groups = this.state.groups();
    const status = this.state.status();
    if (item === null || groups.length === 0 || status === null || !CONFIRMED.has(status)) {
      return null;
    }
    const options: AecSelectOption[] = groups.map((g) => ({ value: g.id, label: g.label }));
    if (item.group_id !== null) {
      options.unshift({
        value: null,
        label: $localize`:@@myStack.save.ungrouped:Ungrouped`,
      });
    }
    return options;
  });
}
