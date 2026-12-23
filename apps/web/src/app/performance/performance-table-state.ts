import { computed, signal } from '@angular/core';

import {
  DEFAULT_SEARCH_PAGE_SORT,
  DEFAULT_TABLE_SORT,
  TABLE_FIRST_ROWS,
  TABLE_SEARCH_MIN_ROWS,
  TABLE_STEP_ROWS,
  defaultTableDir,
} from '@aeci/shared/api/vendor-performance-rules';

import type {
  PerformanceQuery,
  PerformanceSource,
  PerformanceTableKind,
  PerformanceTablePages,
  PerformanceTableSorts,
} from './performance-source';

/** Type-ahead pause before a table search goes out, in ms (the house combobox pause). */
export const PERFORMANCE_SEARCH_DEBOUNCE_MS = 250;

/** The sort each table opens on: the order the summary's first rows are in. */
const DEFAULT_SORTS: PerformanceTableSorts = {
  products: DEFAULT_TABLE_SORT,
  pairs: DEFAULT_TABLE_SORT,
  search_pages: DEFAULT_SEARCH_PAGE_SORT,
};

type RowOf<K extends PerformanceTableKind> = PerformanceTablePages[K]['rows'][number];

/** Which list a focus request points into: the active rows, or the unfolded no-activity rows. */
export type PerformanceTableList = 'main' | 'zero';

export interface PerformanceFocusRequest {
  readonly list: PerformanceTableList;
  readonly index: number;
}

/**
 * The state of one Performance table (AECI-941, §1.1 amendment point 1): the rows held,
 * the sort, the search and the folded no-activity rows.
 *
 * - The summary seeds the first 10 rows. A sort or search change asks for the first 10
 *   again. "Show 25 more" asks for `offset = rows held`, `limit = 25` and appends.
 * - **A generation counter drops stale answers.** Every reload, and every new summary,
 *   bumps it. An answer that comes back under an older generation is ignored, so a slow
 *   reply to an old sort can never overwrite the rows of a newer one.
 * - After "Show 25 more" the state asks the component to focus the first new row, and
 *   hands one sentence ("Showing 35 of 100 products") to the page's one polite region.
 * - **The "not on the public site" toggle** (ruled 2026-12-16, P and Q). `unlisted` is the
 *   count of rows with activity the public site does not show. The control renders only
 *   when it is above zero. Off by default, and off again on every new summary. On, the
 *   first rows are asked again with `unlisted: 'include'`, and every later step keeps it,
 *   so sort, search and paging run over the one list.
 */
export class PerformanceTableState<K extends PerformanceTableKind> {
  readonly rows = signal<readonly RowOf<K>[]>([]);
  /** Rows with activity that match the search. The heading's "10 of 100". */
  readonly total = signal(0);
  /** Rows with no activity that match the search. The folded line's count. */
  readonly zeroActivity = signal(0);
  /** Rows with activity the public site does not show, matching the search. */
  readonly unlisted = signal(0);
  /** Whether the table lists them. Off by default. */
  readonly showUnlisted = signal(false);
  /** Every row the table has before any search, so the search box does not vanish while a search narrows it. */
  readonly size = signal(0);
  /** The active sort key. Named `sortKey`, not `sort`, so a read is not an array sort. */
  readonly sortKey = signal<PerformanceTableSorts[K]>(
    DEFAULT_TABLE_SORT as PerformanceTableSorts[K],
  );
  readonly dir = signal<'asc' | 'desc'>('desc');
  readonly search = signal('');
  readonly phase = signal<'idle' | 'reloading' | 'more'>('idle');
  readonly failed = signal(false);

  readonly zeroOpen = signal(false);
  readonly zeroRows = signal<readonly RowOf<K>[]>([]);
  readonly zeroPhase = signal<'idle' | 'loading'>('idle');
  readonly zeroFailed = signal(false);

  readonly focusRequest = signal<PerformanceFocusRequest | null>(null);

  readonly hasSearch = computed(() => this.size() > TABLE_SEARCH_MIN_ROWS);
  readonly remaining = computed(() => Math.max(0, this.total() - this.rows().length));
  readonly zeroRemaining = computed(() =>
    Math.max(0, this.zeroActivity() - this.zeroRows().length),
  );

  private generation = 0;
  private query: PerformanceQuery = {};
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly kind: () => K,
    private readonly source: () => PerformanceSource,
    private readonly announce: (text: string) => void,
    private readonly showing: (shown: number, total: number) => string,
    private readonly failedText: () => string,
  ) {}

  /** A new summary: its first rows replace everything, and any answer in flight is dropped. */
  reset(page: PerformanceTablePages[K], query: PerformanceQuery): void {
    this.cancelTimer();
    this.generation++;
    this.query = query;
    this.rows.set(page.rows as readonly RowOf<K>[]);
    this.total.set(page.total);
    this.zeroActivity.set(page.zero_activity);
    this.unlisted.set(page.unlisted);
    this.showUnlisted.set(false);
    this.size.set(page.total + page.zero_activity);
    const sort = DEFAULT_SORTS[this.kind()];
    this.sortKey.set(sort);
    this.dir.set(defaultTableDir(sort));
    this.search.set('');
    this.phase.set('idle');
    this.failed.set(false);
    this.closeZero();
    this.focusRequest.set(null);
  }

  /** The "Show N not on the public site" control: lists them, or hides them again. */
  setShowUnlisted(on: boolean): void {
    this.showUnlisted.set(on);
    void this.reload();
  }

  setSort(sort: PerformanceTableSorts[K], dir: 'asc' | 'desc'): void {
    this.sortKey.set(sort);
    this.dir.set(dir);
    void this.reload();
  }

  /** The search box's input. The request waits 250 ms after the last keystroke. */
  setSearch(text: string): void {
    this.search.set(text);
    this.cancelTimer();
    this.generation++;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.reload();
    }, PERFORMANCE_SEARCH_DEBOUNCE_MS);
  }

  /** The first rows again, under the current sort and search. */
  async reload(): Promise<void> {
    this.cancelTimer();
    const mine = ++this.generation;
    this.phase.set('reloading');
    this.failed.set(false);
    try {
      const page = await this.fetch(0, TABLE_FIRST_ROWS, 'exclude');
      if (mine !== this.generation) return;
      this.rows.set(page.rows as readonly RowOf<K>[]);
      this.total.set(page.total);
      this.zeroActivity.set(page.zero_activity);
      this.unlisted.set(page.unlisted);
      this.closeZero();
      this.phase.set('idle');
      this.announce(this.showing(page.rows.length, page.total));
    } catch {
      if (mine !== this.generation) return;
      this.phase.set('idle');
      this.failed.set(true);
      this.announce(this.failedText());
    }
  }

  /** "Show 25 more": the next rows, appended, with focus on the first new one. */
  async more(): Promise<void> {
    if (this.phase() !== 'idle') return;
    const mine = this.generation;
    const held = this.rows().length;
    this.phase.set('more');
    this.failed.set(false);
    try {
      const page = await this.fetch(held, TABLE_STEP_ROWS, 'exclude');
      if (mine !== this.generation) return;
      const added = page.rows as readonly RowOf<K>[];
      this.rows.update((rows) => [...rows, ...added]);
      this.total.set(page.total);
      this.zeroActivity.set(page.zero_activity);
      this.phase.set('idle');
      if (added.length > 0) this.focusRequest.set({ list: 'main', index: held });
      this.announce(this.showing(this.rows().length, page.total));
    } catch {
      if (mine !== this.generation) return;
      this.phase.set('idle');
      this.failed.set(true);
      this.announce(this.failedText());
    }
  }

  /** "Show them": the rows with no activity, first step. Pressed again, it folds them away. */
  async toggleZero(): Promise<void> {
    if (this.zeroOpen()) {
      this.closeZero();
      return;
    }
    this.zeroOpen.set(true);
    await this.moreZero();
  }

  async moreZero(): Promise<void> {
    if (this.zeroPhase() !== 'idle') return;
    const mine = this.generation;
    const held = this.zeroRows().length;
    this.zeroPhase.set('loading');
    this.zeroFailed.set(false);
    try {
      const page = await this.fetch(held, TABLE_STEP_ROWS, 'only');
      if (mine !== this.generation || !this.zeroOpen()) return;
      const added = page.rows as readonly RowOf<K>[];
      this.zeroRows.update((rows) => [...rows, ...added]);
      this.zeroActivity.set(page.zero_activity);
      this.zeroPhase.set('idle');
      if (added.length > 0) this.focusRequest.set({ list: 'zero', index: held });
      this.announce(this.showing(this.zeroRows().length, page.zero_activity));
    } catch {
      if (mine !== this.generation) return;
      this.zeroPhase.set('idle');
      this.zeroFailed.set(true);
      this.announce(this.failedText());
    }
  }

  /** Stop the debounce timer and drop anything in flight. Called when the table goes away. */
  dispose(): void {
    this.cancelTimer();
    this.generation++;
  }

  private closeZero(): void {
    this.zeroOpen.set(false);
    this.zeroRows.set([]);
    this.zeroPhase.set('idle');
    this.zeroFailed.set(false);
  }

  private fetch(
    offset: number,
    limit: number,
    zero: 'exclude' | 'only',
  ): Promise<PerformanceTablePages[K]> {
    const q = this.search().trim();
    return this.source().table(this.kind(), {
      ...this.query,
      sort: this.sortKey(),
      dir: this.dir(),
      offset,
      limit,
      zero,
      unlisted: this.showUnlisted() ? 'include' : 'exclude',
      ...(q ? { q } : {}),
    });
  }

  private cancelTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
