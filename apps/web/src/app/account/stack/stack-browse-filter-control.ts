import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import {
  FILTER_INPUT_CLASS,
  FILTER_LABEL_CLASS,
  FILTER_LEGEND_CLASS,
  FILTER_ROW_CLASS,
} from '../../shared/facets/filter-row';
import { StackBrowseFilter } from './stack-browse-filter';

/** Per-instance radio group name. Deterministic per render. */
let nextScopeName = 0;

/**
 * `aec-stack-browse-filter`: the "Works with my stack" group at the top of the browse
 * filter panel (AECI-2219, `MY_STACK_SPEC.md` §13).
 *
 * Drawn with the panel's own row parts (`shared/facets/filter-row.ts`), so it reads as
 * one more filter group. A checkbox turns the filter on. When the reader has groups,
 * a radio list under it picks what to match against: the whole stack or one group.
 * The choice applies to the match count on each row as well, with the filter on or off.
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
          <fieldset class="mt-2 min-w-0 border-0 p-0 ps-8" data-testid="stack-filter-scope">
            <legend
              class="mb-1 p-0 text-t-13 text-(--text-secondary)"
              i18n="@@myStack.filter.scope"
            >
              Match against
            </legend>
            <label [class]="rowClass">
              <input
                type="radio"
                [class]="inputClass"
                [name]="scopeName"
                value=""
                [checked]="filter.groupId() === null"
                (change)="filter.setGroup(null)"
              />
              <span [class]="labelClass" i18n="@@myStack.filter.scope.all">My whole stack</span>
            </label>
            @for (option of filter.scopeOptions(); track option.id) {
              <label [class]="rowClass">
                <input
                  type="radio"
                  [class]="inputClass"
                  [name]="scopeName"
                  [value]="option.id"
                  [checked]="filter.groupId() === option.id"
                  (change)="filter.setGroup(option.id)"
                />
                <span [class]="labelClass">{{ option.label }}</span>
              </label>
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
  protected readonly scopeName = `aec-stack-filter-scope-${nextScopeName++}`;

  protected readonly hostClass = computed(() =>
    !this.filter.available() && this.filter.emptyPrompt()
      ? 'ph-no-capture hidden md:block'
      : 'ph-no-capture empty:hidden',
  );

  protected onToggle(event: Event): void {
    this.filter.setEnabled((event.target as HTMLInputElement).checked);
  }
}
