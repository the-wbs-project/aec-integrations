import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  Injector,
  input,
  signal,
  viewChild,
} from '@angular/core';

import type { StackMatch } from '@aeci/shared';

import type { StackFilterScope } from '../../analytics/analytics';
import { AgreementBadge } from '../../products/agreement-badge';

/** Per-instance id for the expanded list, the toggle's `aria-controls` target. */
let nextListId = 0;

/** How many matched names the closed line shows before "and N more". */
const SHOWN = 2;

/**
 * `aec-stack-match-list`: under a browse row, how many of the reader's stack products
 * it integrates with, and which (AECI-2219, rebuilt to mock-up 5a in AECI-2509,
 * `MY_STACK_SPEC.md` §13 "Match count", plan finding 5.2).
 *
 * ── CLOSED ────────────────────────────────────────────────────────────────
 * "Works with N products in your stack", then a line of names: one name, two names
 * joined by "and", or the first two and an "and N more" button. With one or two
 * matches the button reads "Details". The verification labels are not shown closed:
 * a "Listed by AEC Integrations" pill on every name buried the names (PLAN.md §6).
 *
 * ── OPEN ──────────────────────────────────────────────────────────────────
 * The button expands the list in place: every matched product with its
 * `aec-agreement-badge`, then "Show fewer". So a reader can check the number: every
 * match is reachable (§13). A match whose edges list no flow has no agreement state
 * (`agreement: null`) and shows "Listed by AEC Integrations", which is what it is.
 * Opening moves focus to the list, so a screen reader reads it. Closing returns focus
 * to the button that opened it.
 *
 * The open state is this row's own, in memory. It is never in the URL, storage or
 * analytics, and a new page of rows starts closed.
 *
 * Renders nothing for no matches. With the filter off most rows match nothing, and a
 * line on each would bury the ones that do.
 *
 * Plain text names, no links: on a card the whole card is the product's link, and a
 * second link inside it would nest. The buttons sit above the card's stretched link
 * (`relative z-10`), so a click on one never opens the product.
 *
 * Post-hydration only. The pages mount it from the reader's matches, which never load
 * during SSR.
 */
@Component({
  selector: 'aec-stack-match-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgreementBadge],
  host: { class: 'ph-no-capture block empty:hidden' },
  template: `
    @let count = matches().length;
    @if (count > 0) {
      <div
        class="flex flex-col"
        [class.gap-1]="!expanded()"
        [class.gap-2]="expanded()"
        data-testid="stack-match-list"
      >
        @if (scope() === 'groups') {
          <p
            class="text-t-13 font-semibold text-(--text-primary)"
            i18n="@@myStack.matches.countGroups"
          >
            {count, plural,
              =1 {Works with 1 product in these groups}
              other {Works with {{ count }} products in these groups}
            }
          </p>
        } @else if (scope() === 'group') {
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

        @if (expanded()) {
          <ul
            #list
            [id]="listId"
            tabindex="-1"
            class="flex flex-col gap-1.5 rounded-mark focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
            data-testid="stack-match-full"
          >
            @for (match of matches(); track match.product.id) {
              <li class="flex flex-wrap items-center gap-x-2 gap-y-1 text-t-13">
                <span class="min-w-0 text-(--text-primary)">{{ match.product.name }}</span>
                <aec-agreement-badge [agreement]="match.agreement ?? 'unverified'" />
              </li>
            }
          </ul>
          <p class="text-t-13 leading-normal text-(--text-primary)">
            <button
              #toggle
              type="button"
              [class]="buttonClass"
              aria-expanded="true"
              [attr.aria-controls]="listId"
              (click)="collapse()"
              data-testid="stack-match-toggle"
              i18n="@@myStack.matches.showFewer"
            >
              Show fewer
            </button>
          </p>
        } @else {
          <p class="text-t-13 leading-normal text-(--text-primary)" data-testid="stack-match-line">
            {{ namesLine() }}
            <button
              #toggle
              type="button"
              [class]="buttonClass"
              aria-expanded="false"
              [attr.aria-controls]="listId"
              (click)="expand()"
              data-testid="stack-match-toggle"
            >
              @if (hidden() > 0) {
                <ng-container i18n="@@myStack.matches.more">{hidden(), plural,
                  other {and {{ hidden() }} more}
                }</ng-container>
              } @else {
                <ng-container i18n="@@myStack.matches.details">Details</ng-container>
              }
            </button>
          </p>
        }
      </div>
    }
  `,
})
export class StackMatchList {
  private readonly injector = inject(Injector);

  /** The matched stack products, in scope, name order from the API. */
  readonly matches = input.required<readonly StackMatch[]>();
  /** Whole stack or one group, for the count's wording. */
  readonly scope = input<StackFilterScope>('stack');

  /** This row's own open state. In memory only. */
  protected readonly expanded = signal(false);
  protected readonly listId = `aec-stack-match-list-${nextListId++}`;

  /**
   * A 44px target in the line, drawn as a link-weight word (mock-up 5a). The negative
   * block margin keeps the line's height while the target stays tall.
   */
  protected readonly buttonClass =
    'relative z-10 -my-3 inline-flex min-h-11 cursor-pointer items-center rounded-mark border-0 bg-transparent p-0 align-baseline font-semibold text-(--accent-primary) underline underline-offset-2 transition-colors hover:text-(--accent-primary-hover) focus-visible:outline-3 focus-visible:outline-offset-0 focus-visible:outline-(--accent-primary)';

  private readonly list = viewChild<ElementRef<HTMLElement>>('list');
  private readonly toggle = viewChild<ElementRef<HTMLButtonElement>>('toggle');

  /** How many matches the closed line leaves out. */
  protected readonly hidden = computed(() => Math.max(0, this.matches().length - SHOWN));

  /** The closed line's names: "A", "A and B", or "A, B" before "and N more". */
  protected readonly namesLine = computed(() => {
    const names = this.matches().map((m) => m.product.name);
    const first = names[0] ?? '';
    const second = names[1];
    if (second === undefined) return first;
    if (names.length === SHOWN) {
      return $localize`:@@myStack.matches.namesTwo:${first}:FIRST: and ${second}:SECOND:`;
    }
    return $localize`:@@myStack.matches.namesFirstTwo:${first}:FIRST:, ${second}:SECOND:`;
  });

  protected expand(): void {
    this.expanded.set(true);
    afterNextRender(() => this.list()?.nativeElement.focus(), { injector: this.injector });
  }

  protected collapse(): void {
    this.expanded.set(false);
    afterNextRender(() => this.toggle()?.nativeElement.focus(), { injector: this.injector });
  }
}
