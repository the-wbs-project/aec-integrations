import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AecIcon } from '../../shared/icon/icon';
import { StackBrowseFilter } from './stack-browse-filter';

/**
 * Put focus back on the filter after a control that turned it off has gone away: the
 * "Works with my stack" checkbox when it is on screen (a wide screen), else the
 * "Filters" button that opens the closed drawer (a phone). So the keyboard user is
 * left where the filter lives, not on the page body.
 */
export function focusStackFilterControl(doc: Document): void {
  const toggle = doc.querySelector<HTMLElement>('[data-testid="stack-filter-toggle"]');
  if (toggle && toggle.getClientRects().length > 0) {
    toggle.focus();
    return;
  }
  doc.querySelector<HTMLElement>('button[aria-controls="aec-facet-panel"]')?.focus();
}

/**
 * `aec-stack-browse-lead`: the phone's line above the product list (AECI-2509,
 * `MY_STACK_SPEC.md` §13, mock-ups 5d and 5e). Below the `md` breakpoint only, where
 * the filter panel is a closed drawer.
 *
 *  - While "Works with my stack" is on: a "Works with my stack" chip with a close
 *    button that turns the filter off (5e). The drawer hides the checkbox, so the
 *    chip is how a phone reader sees, and ends, the filter.
 *  - For a signed-in reader with no listed product saved: "Save the software you use
 *    to see what works with it.", linking to `/account/stack` (5d, ruling 9). It sits
 *    here, not in the drawer (R5). The filter stays hidden.
 *
 * Neither shows signed out, while the tier's switch is off, or during SSR: both read
 * `StackBrowseFilter`, which loads the reader's list after hydration only. So the
 * server HTML is the same for every reader (`CACHE_STRATEGY.md` §6.1).
 */
@Component({
  selector: 'aec-stack-browse-lead',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, AecIcon],
  host: { class: 'ph-no-capture block empty:hidden md:hidden' },
  template: `
    @if (filter.active()) {
      <span
        class="inline-flex min-h-11 items-center gap-1 rounded-pill border border-(--border-strong) bg-(--surface-raised) ps-4 pe-0 text-t-14 font-semibold text-(--text-primary)"
        data-testid="stack-filter-chip"
      >
        <span i18n="@@myStack.filter.chip">Works with my stack</span>
        <button
          type="button"
          class="-my-px inline-flex size-11 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent text-(--text-secondary) transition-colors hover:text-(--text-primary) focus-visible:outline-3 focus-visible:-outline-offset-3 focus-visible:outline-(--accent-primary)"
          i18n-aria-label="@@myStack.filter.chip.close"
          aria-label="Turn off Works with my stack"
          (click)="turnOff()"
          data-testid="stack-filter-chip-close"
        >
          <aec-icon name="x" [size]="4" decorative />
        </button>
      </span>
    } @else if (filter.emptyPrompt()) {
      <p>
        <a
          routerLink="/account/stack"
          class="flex min-h-11 items-center rounded-mark text-t-14 leading-[1.45] text-(--accent-primary) underline underline-offset-2 transition-colors hover:text-(--accent-primary-hover) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
          data-testid="stack-empty-prompt"
          i18n="@@myStack.browse.emptyPrompt"
          >Save the software you use to see what works with it.</a
        >
      </p>
    }
  `,
})
export class StackBrowseLead {
  protected readonly filter = inject(StackBrowseFilter);
  private readonly doc = inject(DOCUMENT);

  protected turnOff(): void {
    this.filter.setEnabled(false);
    focusStackFilterControl(this.doc);
  }
}
