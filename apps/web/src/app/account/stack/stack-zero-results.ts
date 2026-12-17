import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';

import { AecButton } from '../../shared/button/button';
import { EmptyState } from '../../shared/empty-state/empty-state';
import { clearedListingFilters, hasListingFilters } from '../../shared/facets/facet-sidebar';
import type { TaxonomyKind } from '../../shared/taxonomy-badge/taxonomy-badge';
import { focusStackFilterControl } from './stack-browse-lead';
import { StackBrowseFilter } from './stack-browse-filter';

/**
 * `aec-stack-zero-results`: what an empty list says while "Works with my stack" is on
 * (AECI-2509, `MY_STACK_SPEC.md` §13, mock-ups 5b and 5c). Two messages, so the
 * reader knows which filter emptied the list:
 *
 *  - Only the stack filter on: "No listed product has a recorded integration with
 *    your stack yet." and "Show all products", which turns the filter off (5b). On a
 *    taxonomy term page the term narrows the list too, so the sentence names it.
 *  - Other filters on too: "Nothing that works with your stack matches these
 *    filters." and "Clear the other filters", which clears every filter in the URL but
 *    the page's own term, and keeps the stack filter on (5c).
 *
 * With groups ticked, each sentence names them in place of "your stack", as the count
 * line does (AECI-2476, AECI-2564): "with Field tools", "with Field tools or Office",
 * "with both Field tools and Office". The labels are the reader's own, on their own
 * screen. When "all" emptied the list, "Match any of these groups" sits beside "Show
 * all products": it switches to "any" and keeps the groups ticked (AECI-2564).
 *
 * Each button's control goes away when it acts, so focus moves to the filter itself
 * (`focusStackFilterControl`). The page mounts this only while the filter is on,
 * which is never during SSR.
 */
@Component({
  selector: 'aec-stack-zero-results',
  changeDetection: ChangeDetectionStrategy.OnPush,
  // AECI-2550: private to analytics (`ph-no-capture`): it can name a group.
  host: { class: 'ph-no-capture' },
  imports: [AecButton, EmptyState],
  template: `
    <aec-empty-state data-testid="stack-zero">
      @let group = filter.scopePhrase();
      @if (otherFilters()) {
        @if (group !== null) {
          <p class="text-(--text-primary)" i18n="@@myStack.browse.zero.otherFiltersGroup">
            Nothing that works with {{ group }} matches these filters.
          </p>
        } @else {
          <p class="text-(--text-primary)" i18n="@@myStack.browse.zero.otherFilters">
            Nothing that works with your stack matches these filters.
          </p>
        }
        <p class="mt-4">
          <button
            aecButton
            variant="secondary"
            type="button"
            (click)="clearOthers()"
            data-testid="stack-zero-clear-others"
            i18n="@@myStack.browse.zero.clearOthers"
          >
            Clear the other filters
          </button>
        </p>
      } @else {
        @if (termName(); as term) {
          @if (group !== null) {
            <p class="text-(--text-primary)" i18n="@@myStack.browse.zero.termGroup">
              No listed product in {{ term }} has a recorded integration with {{ group }} yet.
            </p>
          } @else {
            <p class="text-(--text-primary)" i18n="@@myStack.browse.zero.term">
              No listed product in {{ term }} has a recorded integration with your stack yet.
            </p>
          }
        } @else if (group !== null) {
          <p class="text-(--text-primary)" i18n="@@myStack.browse.zero.stackOnlyGroup">
            No listed product has a recorded integration with {{ group }} yet.
          </p>
        } @else {
          <p class="text-(--text-primary)" i18n="@@myStack.browse.zero.stackOnly">
            No listed product has a recorded integration with your stack yet.
          </p>
        }
        <p class="mt-4 flex flex-wrap justify-center gap-3">
          @if (matchingAll()) {
            <!-- AECI-2564: "all" emptied the list. "Any" is the nearer way out. -->
            <button
              aecButton
              variant="secondary"
              type="button"
              (click)="matchAny()"
              data-testid="stack-zero-match-any"
              i18n="@@myStack.browse.zero.matchAny"
            >
              Match any of these groups
            </button>
          }
          <button
            aecButton
            variant="secondary"
            type="button"
            (click)="showAll()"
            data-testid="stack-zero-show-all"
            i18n="@@myStack.browse.zero.showAll"
          >
            Show all products
          </button>
        </p>
      }
    </aec-empty-state>
  `,
})
export class StackZeroResults {
  protected readonly filter = inject(StackBrowseFilter);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly doc = inject(DOCUMENT);

  /** A taxonomy term page's locked dimension. `/products` passes none. */
  readonly lockedKind = input<TaxonomyKind>();
  /** A taxonomy term page's term name, for the stack-only sentence. */
  readonly termName = input<string | null>(null);

  private readonly queryParamMap = toSignal(this.route.queryParamMap, { requireSync: true });

  /** True when a filter other than the stack filter (and the page's term) is on. */
  protected readonly otherFilters = computed(() =>
    hasListingFilters(this.queryParamMap(), this.lockedKind()),
  );

  /** True when "all" of two or more ticked groups is what emptied the list. */
  protected readonly matchingAll = computed(
    () => this.filter.groupIds().length >= 2 && this.filter.match() === 'all',
  );

  protected matchAny(): void {
    this.filter.setMatch('any');
    // The button goes away. The "any" radio is where the choice lives now, on a wide
    // screen. On a phone it is in the closed drawer, so focus goes to "Filters".
    const radio = this.doc.querySelector<HTMLElement>('[data-testid="stack-filter-match-any"]');
    if (radio && radio.getClientRects().length > 0) radio.focus();
    else focusStackFilterControl(this.doc);
  }

  protected showAll(): void {
    this.filter.setEnabled(false);
    focusStackFilterControl(this.doc);
  }

  protected clearOthers(): void {
    // Both browse pages page in append mode and keep `?page=` out of the URL, as the
    // panel's own "Clear filters" does there (`resetsPage` false).
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: clearedListingFilters(this.lockedKind(), false),
      queryParamsHandling: 'merge',
      scroll: 'manual',
    });
    focusStackFilterControl(this.doc);
  }
}
