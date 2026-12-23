import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import {
  FILTER_INPUT_CLASS,
  FILTER_LABEL_CLASS,
  FILTER_LEGEND_CLASS,
  FILTER_ROW_CLASS,
} from '../../shared/facets/filter-row';
import { StackBrowseFilter } from './stack-browse-filter';

/** Per-instance ids and radio group name. Deterministic per render. */
let nextScopeName = 0;

/**
 * `aec-stack-browse-filter`: the "Works with my stack" group at the top of the browse
 * filter panel (AECI-2219, `MY_STACK_SPEC.md` §13).
 *
 * Drawn with the panel's own row parts (`shared/facets/filter-row.ts`), so it reads as
 * one more filter group. A checkbox turns the filter on. When the reader has groups,
 * "Match against" lists them as checkboxes (AECI-2564), each a group with a listed
 * product. None ticked is the whole stack, which a hint under the legend says. There
 * is no "My whole stack" box: it would be a box that unticks the others, which a
 * checkbox list never does, and it would say the same as ticking nothing.
 *
 * With two or more ticked, two radios follow: "Works with any of these" (the default)
 * and "Works with all of these". They go away, and back to "any", below two. The
 * choice applies to the match count on each row as well.
 *
 * Ticking a group turns the main checkbox on, and unticking the main checkbox unticks
 * every group (AECI-2681). So a ticked group is always in effect.
 *
 * Renders nothing until a signed-in reader's list has loaded after hydration, so the
 * server HTML never holds it. With a listed product saved it shows the filter. With
 * none it shows the empty-stack prompt instead, on a wide screen (AECI-2509, ruling 9).
 * A signed-out reader sees neither (ruled 2026-11-26). The state is not in the URL
 * (§15 ruling 7). The group labels shown are the reader's own, on their own screen.
 */
@Component({
  selector: 'aec-stack-browse-filter',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  // The prompt is wide-screen only, so then the host itself hides below `md` and
  // takes no gap in the phone's drawer.
  host: { '[class]': 'hostClass()' },
  template: `
    @if (filter.available()) {
      <fieldset class="min-w-0 border-0 p-0" data-testid="stack-browse-filter">
        <legend [class]="legendClass" i18n="@@myStack.filter.legend">My stack</legend>
        <label [class]="rowClass">
          <input
            type="checkbox"
            [class]="inputClass"
            [checked]="filter.active()"
            (change)="onToggle($event)"
            data-testid="stack-filter-toggle"
          />
          <span [class]="labelClass" i18n="@@myStack.filter.toggle">Works with my stack</span>
        </label>

        @if (filter.scopeOptions().length > 0) {
          <fieldset
            class="mt-2 min-w-0 border-0 p-0 ps-8"
            [attr.aria-describedby]="hintId"
            data-testid="stack-filter-scope"
          >
            <legend
              class="mb-0.5 p-0 text-t-13 text-(--text-secondary)"
              i18n="@@myStack.filter.scope"
            >
              Match against
            </legend>
            <p
              [id]="hintId"
              class="mb-1 text-t-13 text-(--text-secondary)"
              data-testid="stack-filter-scope-hint"
              i18n="@@myStack.filter.scope.hint"
            >
              Leave all unticked to match your whole stack.
            </p>
            @for (option of filter.scopeOptions(); track option.id) {
              <label [class]="rowClass" [attr.title]="option.label">
                <input
                  type="checkbox"
                  [class]="inputClass"
                  [value]="option.id"
                  [checked]="filter.groupIds().includes(option.id)"
                  (change)="onGroup(option.id, $event)"
                  data-testid="stack-filter-group"
                />
                <span [class]="labelClass">{{ option.label }}</span>
              </label>
            }

            @if (filter.groupIds().length >= 2) {
              <fieldset
                class="mt-2 min-w-0 border-0 border-t border-(--border-default) p-0 pt-2"
                data-testid="stack-filter-match"
              >
                <legend class="sr-only" i18n="@@myStack.filter.match.legend">
                  How to match the ticked groups
                </legend>
                <label [class]="rowClass">
                  <input
                    type="radio"
                    [class]="inputClass"
                    [name]="matchName"
                    value="any"
                    [checked]="filter.match() === 'any'"
                    (change)="filter.setMatch('any')"
                    data-testid="stack-filter-match-any"
                  />
                  <span [class]="labelClass" i18n="@@myStack.filter.match.any"
                    >Works with any of these</span
                  >
                </label>
                <label [class]="rowClass">
                  <input
                    type="radio"
                    [class]="inputClass"
                    [name]="matchName"
                    value="all"
                    [checked]="filter.match() === 'all'"
                    (change)="filter.setMatch('all')"
                    data-testid="stack-filter-match-all"
                  />
                  <span [class]="labelClass" i18n="@@myStack.filter.match.all"
                    >Works with all of these</span
                  >
                </label>
              </fieldset>
            }
          </fieldset>
        }
      </fieldset>
    } @else if (filter.emptyPrompt()) {
      <!-- AECI-2509, ruling 9 (mock-up 5d): a signed-in reader with nothing listed
           saved gets one line where the filter would be, on a wide screen only. On a
           phone this panel is a closed drawer, so the line sits above the list
           instead (aec-stack-browse-lead, R5). The filter itself stays hidden. -->
      <div class="min-w-0" data-testid="stack-browse-prompt">
        <p [class]="legendClass" i18n="@@myStack.filter.legend">My stack</p>
        <a
          routerLink="/account/stack"
          class="flex min-h-11 items-center rounded-mark text-t-14 leading-[1.45] text-(--accent-primary) underline underline-offset-2 transition-colors hover:text-(--accent-primary-hover) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
          i18n="@@myStack.browse.emptyPrompt"
          >Save the software you use to see what works with it.</a
        >
      </div>
    }
  `,
})
export class StackBrowseFilterControl {
  protected readonly filter = inject(StackBrowseFilter);

  protected readonly legendClass = FILTER_LEGEND_CLASS;
  protected readonly rowClass = FILTER_ROW_CLASS;
  protected readonly inputClass = FILTER_INPUT_CLASS;
  protected readonly labelClass = FILTER_LABEL_CLASS;
  private readonly uid = nextScopeName++;
  protected readonly hintId = `aec-stack-filter-scope-hint-${this.uid}`;
  protected readonly matchName = `aec-stack-filter-match-${this.uid}`;

  protected readonly hostClass = computed(() =>
    !this.filter.available() && this.filter.emptyPrompt()
      ? 'ph-no-capture hidden md:block'
      : 'ph-no-capture empty:hidden',
  );

  protected onToggle(event: Event): void {
    this.filter.setEnabled((event.target as HTMLInputElement).checked);
  }

  protected onGroup(groupId: string, event: Event): void {
    this.filter.setGroupTicked(groupId, (event.target as HTMLInputElement).checked);
  }
}
