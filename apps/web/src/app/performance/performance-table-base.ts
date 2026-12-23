import {
  DestroyRef,
  Directive,
  ElementRef,
  Injector,
  LOCALE_ID,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  untracked,
} from '@angular/core';

import type { UnlistedMark } from '@aeci/shared/api/vendor-performance';
import {
  TABLE_STEP_ROWS,
  type UnlistedReason,
  defaultTableDir,
} from '@aeci/shared/api/vendor-performance-rules';

import {
  PERF_FOOT,
  PERF_LINK_BUTTON,
  PERF_SEARCH_INPUT,
  PERF_TABLE,
  PERF_UNLISTED_BADGE,
} from './performance-classes';
import { type PerformanceChange, changeOf, formatCount } from './performance-format';
import { PerformanceLive } from './performance-live';
import {
  PERFORMANCE_SOURCE,
  type PerformanceQuery,
  type PerformanceTableKind,
  type PerformanceTablePages,
  type PerformanceTableSorts,
} from './performance-source';
import { PerformanceTableState } from './performance-table-state';

/**
 * What the Products, Integrations and Google pages tables share (AECI-941): the state, the sort
 * headers' direction, focus on the first new row, the change cell and the counts.
 * Each table keeps its own template, because their rows differ.
 */
@Directive()
export abstract class PerformanceTableBase<K extends PerformanceTableKind> {
  protected readonly locale = inject(LOCALE_ID);
  private readonly live = inject(PerformanceLive);
  private readonly sourceRef = inject(PERFORMANCE_SOURCE);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);

  /** Which table this is. Read lazily, at fetch time, so a subclass field can set it. */
  protected abstract readonly kind: K;

  readonly level = input.required<number>();
  readonly idPrefix = input.required<string>();
  /** The summary's first page of this table. A new one resets the table. */
  readonly page = input.required<PerformanceTablePages[K]>();
  readonly query = input.required<PerformanceQuery>();
  /** False while outbound clicks are not collected: the click column is left out. */
  readonly clicksCollected = input(true);
  /** The window spans a classifier change: no change column comparison (§2.3 rule 10). */
  readonly seam = input(false);
  /** Operator mode shows why an unlisted row is off the public site. */
  readonly mode = input<'operator' | 'vendor'>('vendor');
  /** The "not on the public site" toggle changed: the page asks the CSV to match. */
  readonly unlistedShown = output<boolean>();

  protected readonly t = PERF_TABLE;
  protected readonly foot = PERF_FOOT;
  protected readonly linkButton = PERF_LINK_BUTTON;
  protected readonly searchInput = PERF_SEARCH_INPUT;
  protected readonly unlistedBadge = PERF_UNLISTED_BADGE;
  protected readonly notListedText = $localize`:@@performance.unlisted.mark:Not on the public site`;

  /** "Showing 35 of 100 products". */
  protected abstract showingText(shown: number, total: number): string;

  readonly state = new PerformanceTableState<K>(
    () => this.kind,
    () => this.sourceRef,
    (text) => this.live.announce(text),
    (shown, total) => this.showingText(shown, total),
    () => $localize`:@@performance.table.failedLive:The table did not load. Try again.`,
  );

  /** Rows a "Show more" adds: 25, or what is left. */
  protected readonly step = computed(() => Math.min(TABLE_STEP_ROWS, this.state.remaining()));
  protected readonly zeroStep = computed(() =>
    Math.min(TABLE_STEP_ROWS, this.state.zeroRemaining()),
  );

  constructor() {
    this.destroyRef.onDestroy(() => this.state.dispose());

    effect(() => {
      const page = this.page();
      const query = this.query();
      untracked(() => this.state.reset(page, query));
    });

    // After "Show 25 more", focus the first new row's header cell, so a keyboard user
    // lands on what was added rather than on a button that may have gone.
    effect(() => {
      const request = this.state.focusRequest();
      if (!request) return;
      afterNextRender(
        () => {
          const cell = this.host.nativeElement.querySelector<HTMLElement>(
            `[data-list="${request.list}"][data-row-index="${request.index}"] [data-row-head]`,
          );
          cell?.focus();
          untracked(() => this.state.focusRequest.set(null));
        },
        { injector: this.injector },
      );
    });
  }

  /** "Show 3 not on the public site", or "Hide the 3 not on the public site" while on. */
  protected readonly unlistedToggleText = computed(() => {
    const n = this.fmt(this.state.unlisted());
    return this.state.showUnlisted()
      ? $localize`:@@performance.unlisted.hide:Hide the ${n}:COUNT: not on the public site`
      : $localize`:@@performance.unlisted.show:Show ${n}:COUNT: not on the public site`;
  });

  protected toggleUnlisted(): void {
    const on = !this.state.showUnlisted();
    this.state.setShowUnlisted(on);
    this.unlistedShown.emit(on);
  }

  /** Operator mode only: why the row is off the public site. A vendor row has no reason. */
  protected unlistedReasonText(mark: UnlistedMark | undefined): string | null {
    if (this.mode() !== 'operator' || !mark || !('reasons' in mark)) return null;
    return mark.reasons.map((r) => this.reasonLabel(r)).join(', ');
  }

  private reasonLabel(reason: UnlistedReason): string {
    switch (reason) {
      case 'retired':
        return $localize`:@@performance.unlisted.retired:Retired`;
      case 'vetoed':
        return $localize`:@@performance.unlisted.vetoed:Vetoed`;
      default:
        return $localize`:@@performance.unlisted.productHidden:Product hidden`;
    }
  }

  protected fmt(n: number): string {
    return formatCount(n, this.locale);
  }

  /** The direction a header shows: the live one when active, else its natural one. */
  protected dirFor(key: PerformanceTableSorts[K]): 'ascending' | 'descending' {
    const dir = this.state.sortKey() === key ? this.state.dir() : defaultTableDir(key);
    return dir === 'asc' ? 'ascending' : 'descending';
  }

  protected onSort(event: { key: string; order: 'asc' | 'desc' }): void {
    this.state.setSort(event.key as PerformanceTableSorts[K], event.order);
  }

  protected onSearch(event: Event): void {
    this.state.setSearch((event.target as HTMLInputElement).value);
  }

  protected change(current: number, previous: number | null): PerformanceChange | null {
    return this.seam() ? null : changeOf(current, previous);
  }
}
