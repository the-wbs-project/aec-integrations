import { Component, inject } from '@angular/core';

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
 * Renders nothing until a signed-in reader's list with a listed product has loaded
 * (`StackBrowseFilter.available`). So the server HTML never holds it, and a signed-out
 * reader or an empty stack never sees it (ruled 2026-11-26). The state is not in the
 * URL (§15 ruling 7). The group labels shown are the reader's own, on their own screen.
 */
@Component({
  selector: 'aec-stack-browse-filter',
  host: { class: 'empty:hidden' },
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

  protected onToggle(event: Event): void {
    this.filter.setEnabled((event.target as HTMLInputElement).checked);
  }
}
