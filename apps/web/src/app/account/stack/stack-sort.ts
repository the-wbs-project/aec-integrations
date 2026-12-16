import { type Signal, computed, inject } from '@angular/core';

import type { ListingSortOption } from '../../shared/listing-toolbar/listing-sort-select';
import { STACK_MATCHES_SORT, StackBrowseFilter } from './stack-browse-filter';

/** What the sort control reads from a browse page's paged list. */
export interface StackSortSource {
  /** The URL's `?sort=`, validated. */
  readonly sort: Signal<string>;
  /** Writes a `?sort=` key to the URL. */
  onSortChange(key: string): void;
}

/** The browse page's sort control, with "Most matches with my stack" folded in. */
export interface StackSort {
  readonly options: Signal<readonly ListingSortOption[]>;
  readonly value: Signal<string>;
  change(key: string): void;
}

/**
 * The sort control on a browse page while "Works with my stack" may be on (AECI-2564,
 * `MY_STACK_SPEC.md` §13, ruled 2026-12-16). Call in a field initializer, after
 * `createPaginatedIndex`.
 *
 * While the filter is on, the options gain "Most matches with my stack", last. Choosing
 * it sets `StackBrowseFilter.sortByMatches`, in memory only: it never writes `?sort=`,
 * so the URL keeps the reader's last URL sort. Choosing any other sort turns it off and
 * writes that sort to the URL as before. With the filter off the option is gone and the
 * control shows the URL's sort again. During SSR the filter is never on, so the server
 * HTML offers the public sorts only, the same for every reader.
 *
 * The option carries `noCapture`, so neither it nor the trigger showing it is captured
 * by analytics (§4.4).
 */
export function createStackSort(
  source: StackSortSource,
  base: readonly ListingSortOption[],
): StackSort {
  const filter = inject(StackBrowseFilter);
  const matches: ListingSortOption = {
    value: STACK_MATCHES_SORT,
    label: $localize`:@@myStack.sort.matches:Most matches with my stack`,
    noCapture: true,
  };
  const options = computed<readonly ListingSortOption[]>(() =>
    filter.active() ? [...base, matches] : base,
  );
  const value = computed(() => (filter.sortByMatches() ? STACK_MATCHES_SORT : source.sort()));
  return {
    options,
    value,
    change(key: string): void {
      if (key === STACK_MATCHES_SORT) {
        filter.setSortByMatches(true);
        return;
      }
      filter.setSortByMatches(false);
      source.onSortChange(key);
    },
  };
}
