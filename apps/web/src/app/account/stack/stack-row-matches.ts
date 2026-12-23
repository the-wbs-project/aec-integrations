import { type Signal, afterNextRender, computed, effect, inject } from '@angular/core';

import type { ProductListItem, StackMatch } from '@aeci/shared';

import type { StackFilterScope } from '../../analytics/analytics';
import { StackBrowseFilter } from './stack-browse-filter';

/** A browse page's match counts: each row's matches by product slug, and their scope. */
export interface StackRowMatches {
  /**
   * The matched stack products per row, keyed by the row's slug, or `null` while the
   * feature is unavailable (signed out, off, empty, during SSR). A row with no entry
   * is still being read and shows nothing.
   */
  readonly bySlug: Signal<ReadonlyMap<string, readonly StackMatch[]> | null>;
  /** Whole stack or one group, for the row's wording. */
  readonly scope: Signal<StackFilterScope>;
  /**
   * The slugs of the rows the reader saved, for the "In your stack" mark, or `null`
   * while the list is not loaded (signed out, off, during SSR). With the filter on or
   * off (mock-up 5a, AECI-2509).
   */
  readonly savedSlugs: Signal<ReadonlySet<string> | null>;
}

/**
 * The match count for a browse page's rows (AECI-2219, `MY_STACK_SPEC.md` §13 "Match
 * count"). Call in a field initializer, beside `createPaginatedIndex`.
 *
 * After hydration it finds the reader and reads their list (`StackBrowseFilter`), then
 * asks `GET /api/account/stack/matches` about the rows on screen, a page at a time, as
 * "Load more" adds them. It shows with the filter on or off, for any reader with a
 * stack. Nothing here runs during SSR, so the cached HTML never carries a count.
 *
 * Keyed by slug, not id, so `aec-product-table` keeps its `ProductRow` shape, which
 * `/search` also fills. A slug is unique in the catalog.
 */
export function createStackRowMatches(
  items: () => readonly Pick<ProductListItem, 'id' | 'slug'>[],
): StackRowMatches {
  const filter = inject(StackBrowseFilter);

  afterNextRender(() => void filter.reconcile());

  // Ask about every row on screen that has no answer yet. `loadMatches` skips the
  // ones it has, so a "Load more" asks about the new page only.
  effect(() => {
    if (!filter.available()) return;
    const ids = items().map((row) => row.id);
    if (ids.length > 0) void filter.loadMatches(ids);
  });

  const bySlug = computed<ReadonlyMap<string, readonly StackMatch[]> | null>(() => {
    const scoped = filter.scopedMatches();
    if (scoped === null) return null;
    const out = new Map<string, readonly StackMatch[]>();
    for (const row of items()) {
      const matches = scoped.get(row.id);
      if (matches !== undefined) out.set(row.slug, matches);
    }
    return out;
  });

  const savedSlugs = computed<ReadonlySet<string> | null>(() => {
    const saved = filter.savedProductIds();
    if (saved === null) return null;
    return new Set(
      items()
        .filter((row) => saved.has(row.id))
        .map((row) => row.slug),
    );
  });

  return { bySlug, scope: filter.scope, savedSlugs };
}
