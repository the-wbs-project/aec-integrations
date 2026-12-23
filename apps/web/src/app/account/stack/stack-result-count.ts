import {
  ChangeDetectionStrategy,
  Component,
  type Signal,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
} from '@angular/core';

import { StackBrowseFilter } from './stack-browse-filter';

/** What the count reads from a browse page's paged list. */
export interface StackCountSource {
  readonly total: Signal<number | null>;
  readonly reloading: Signal<boolean>;
  readonly error: Signal<unknown>;
}

/**
 * The number the count line shows: the filtered list's total, from the page the
 * filtered endpoint already returned. No new request (§13).
 *
 * `null` while the filter is off, before its first answer, and after an error. While
 * a change refetches (a group, a facet, a sort), the last answer stays, so the line
 * does not blink; the list dims at the same time. Call in a field initializer after
 * `createPaginatedIndex`.
 *
 * It also watches the list for a `404` while the filter is on (AECI-2564): a ticked
 * group deleted in another tab, or the switch gone off. The filter re-reads the
 * reader's list, the gone group drops out, and the list reads again without it. A `401`
 * goes through the session rule there too (AECI-2681).
 */
export function createStackResultCount(source: StackCountSource): Signal<number | null> {
  const filter = inject(StackBrowseFilter);
  effect(() => {
    const error = source.error();
    if (error != null) filter.recoverFromError(error);
    else if (!source.reloading() && source.total() !== null) filter.listAnswered();
  });
  const count = linkedSignal<
    { active: boolean; reloading: boolean; failed: boolean; total: number | null },
    number | null
  >({
    source: () => ({
      active: filter.active(),
      reloading: source.reloading(),
      failed: source.error() != null,
      total: source.total(),
    }),
    computation: (now, previous) => {
      if (!now.active || now.failed) return null;
      // Turned on just now: the total on hand is still the public list's.
      if (now.reloading) return previous?.source.active ? previous.value : null;
      return now.total;
    },
  });
  return count;
}

/**
 * `aec-stack-result-count`: "42 products work with your stack" above the list while
 * "Works with my stack" is on (AECI-2509, `MY_STACK_SPEC.md` §13, mock-up 5a). With
 * groups ticked it names them (`StackBrowseFilter.scopePhrase`, AECI-2564): "12
 * products work with Field tools", "with Field tools or Office" ("any"), "with both
 * Field tools and Office" ("all"). The labels are the reader's own, on their own screen.
 * Hidden at zero, where the zero-results message speaks instead.
 *
 * A polite live region, so a change of filter is announced once the list answers.
 * The region is always in the page, empty, so it exists before it first speaks; the
 * host is `display: contents` and adds no space while empty. Empty for every reader in
 * the server HTML (`CACHE_STRATEGY.md` §6.1).
 */
@Component({
  selector: 'aec-stack-result-count',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'ph-no-capture contents' },
  template: `
    <p
      role="status"
      [class]="shown() ? 'mb-6 text-t-16 font-semibold text-(--text-primary)' : 'sr-only'"
      data-testid="stack-result-count"
    >
      @if (shown()) {
        @let n = count() ?? 0;
        @if (filter.scopePhrase(); as label) {
          <ng-container i18n="@@myStack.browse.countGroup">{n, plural,
            =1 {1 product works with {{ label }}}
            other {{{ n }} products work with {{ label }}}
          }</ng-container>
        } @else {
          <ng-container i18n="@@myStack.browse.countStack">{n, plural,
            =1 {1 product works with your stack}
            other {{{ n }} products work with your stack}
          }</ng-container>
        }
      }
    </p>
  `,
})
export class StackResultCount {
  protected readonly filter = inject(StackBrowseFilter);

  /** From {@link createStackResultCount}. */
  readonly count = input<number | null>(null);

  protected readonly shown = computed(() => this.filter.active() && (this.count() ?? 0) > 0);
}
