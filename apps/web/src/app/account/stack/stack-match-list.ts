import { Component, input } from '@angular/core';

import type { StackMatch } from '@aeci/shared';

import type { StackFilterScope } from '../../analytics/analytics';
import { AgreementBadge } from '../../products/agreement-badge';

/**
 * `aec-stack-match-list`: under a browse row, how many of the reader's stack products
 * it integrates with, and which, each with its verification state (AECI-2219,
 * `MY_STACK_SPEC.md` §13 "Match count", plan finding 5.2). The names let the reader
 * check the number.
 *
 * Renders nothing for no matches. A row the reader cannot use is not labelled "none":
 * with the filter off most rows match nothing, and a line on each would bury the ones
 * that do.
 *
 * The badge is the pair page's `aec-agreement-badge`. A match whose edges list no flow
 * has no agreement state (`agreement: null`). It shows "Listed by AEC Integrations",
 * which is what it is: no company has confirmed anything about it.
 *
 * Plain text, no links: on a card the whole card is the product's link, and a second
 * link inside it would nest. The stack product's own page is one click from
 * `/account/stack`.
 *
 * Post-hydration only. The pages mount it from the reader's matches, which never load
 * during SSR.
 */
@Component({
  selector: 'aec-stack-match-list',
  imports: [AgreementBadge],
  host: { class: 'block empty:hidden' },
  template: `
    @let count = matches().length;
    @if (count > 0) {
      <div class="flex flex-col gap-2" data-testid="stack-match-list">
        @if (scope() === 'group') {
          <p
            class="text-t-13 font-semibold text-(--text-primary)"
            i18n="@@myStack.matches.countGroup"
          >
            {count, plural,
              =1 {Works with 1 product in this group}
              other {Works with {{ count }} products in this group}
            }
          </p>
        } @else {
          <p
            class="text-t-13 font-semibold text-(--text-primary)"
            i18n="@@myStack.matches.countStack"
          >
            {count, plural,
              =1 {Works with 1 product in your stack}
              other {Works with {{ count }} products in your stack}
            }
          </p>
        }
        <ul class="flex flex-col gap-1.5">
          @for (match of matches(); track match.product.id) {
            <li class="flex flex-wrap items-center gap-x-2 gap-y-1 text-t-13">
              <span class="min-w-0 text-(--text-primary)">{{ match.product.name }}</span>
              <aec-agreement-badge [agreement]="match.agreement ?? 'unverified'" />
            </li>
          }
        </ul>
      </div>
    }
  `,
})
export class StackMatchList {
  /** The matched stack products, in scope, name order from the API. */
  readonly matches = input.required<readonly StackMatch[]>();
  /** Whole stack or one group, for the count's wording. */
  readonly scope = input<StackFilterScope>('stack');
}
