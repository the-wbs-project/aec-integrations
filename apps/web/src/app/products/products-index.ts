import { Component, computed, inject } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';

import type { ProductsListResponse } from '@aeci/shared';

import { MY_STACK_ON } from '../account/stack/my-stack-flag';
import { StackBrowseFilter } from '../account/stack/stack-browse-filter';
import { StackBrowseLead } from '../account/stack/stack-browse-lead';
import { StackResultCount, createStackResultCount } from '../account/stack/stack-result-count';
import { createStackRowMatches } from '../account/stack/stack-row-matches';
import { StackSessionEnded } from '../account/stack/stack-session-ended';
import { createStackSort } from '../account/stack/stack-sort';
import { StackZeroResults } from '../account/stack/stack-zero-results';
import { listingCanonicalUrl } from '../core/canonical';
import { BROWSE_HEADER_CLASS } from '../layouts/browse-header';
import { BrowseLayout } from '../layouts/browse-layout';
import { FacetSidebar } from '../shared/facets/facet-sidebar';
import { ListingToolbar } from '../shared/listing-toolbar/listing-toolbar';
import { createListingView } from '../shared/listing-toolbar/listing-view';
import { productSortOptions } from '../shared/listing-toolbar/product-sort-options';
import { MailingListSignup } from '../shared/mailing-list-signup/mailing-list-signup';
import { createPaginatedIndex } from '../shared/paginated-index/paginated-index-controller';

import { PRODUCTS_INDEX_REQUEST } from './products-index.config';
import { PaginationFooter } from '../shared/pagination/pagination-footer';

import { EmptyState } from '../shared/empty-state/empty-state';

import { ProductCardGrid } from './product-card-grid';
import { ProductTable } from './product-table';
import { AecBreadcrumb, homeCrumb, type BreadcrumbItem } from '../shared/breadcrumb/breadcrumb';

/**
 * Phase 2.12 (AECI-58) product index. Composes two features:
 *
 * - AECI-143 — `BrowseLayout` with the API-backed `aec-facet-sidebar` in the
 *   `filters` slot. Taxonomy cross-filters (`category` / `audience` / `phase` /
 *   `trade`, term slug lists since AECI-2572) ride the URL via `passthroughParams`, so the grid re-fetches the
 *   filtered list when the sidebar navigates; each filter combination is a
 *   distinct query string, so the native Workers Cache keys each under its own
 *   edge entry.
 * - AECI-190 — inside the `grid` slot, the catalog renders in one of two views,
 *   a buyer-facing card grid (default) or a dense table, switched by a toolbar
 *   toggle, with sort moved from clickable column headers to a `<select>`.
 *   AECI-657 lifted that toolbar out to `aec-listing-toolbar` + the shared
 *   `createListingView` / `productSortOptions` pair, because the taxonomy browse
 *   pages needed the same control and had shipped without one (STAGE_1_SPEC.md
 *   §4.5). This page's behaviour is unchanged by the move; the sort list gained
 *   "Most integrations", the third option §4.5 named, and AECI-636 PR-B retired
 *   it again (a count of integrations is not a ranking signal).
 *
 * The fetch/sort/pagination/error pipeline lives in the shared
 * `createPaginatedIndex` controller (AECI-107), here in **append mode**: the
 * catalog is an infinite-scroll list (`aec-pagination-footer`) that accumulates
 * pages as the reader nears the end. Page 1 SSRs (via `productsIndexResolver`)
 * and edge-caches; later pages
 * append client-side and the page number is driven internally, so it never
 * enters the URL. `?sort=` and the facet params stay URL-owned (cache-safe,
 * shareable, SSR-correct); `?view=` is owned here. Every navigation merges, so
 * they coexist. `view` is deliberately NOT a cookie — `/products` is edge-cached
 * and SSR must stay visitor-state-neutral — and is kept out of the fetch params
 * so it never forks the data cache (the rows are identical in both views).
 * Default sort: `created DESC` (Phase 2 §7.4); `perPage` fixed at 24 (§7.1),
 * hard-clamped at 100 server-side.
 *
 * SSR: cached 5 min at the edge with `Cache-Tag: route:index, index:products`
 * (set by the SSR Worker via `cacheTagInputsForPath`). Page 1 is prefetched by
 * `productsIndexResolver` through the service binding and handed to the grid via
 * `TransferState` (AECI-746) — until that shipped, this route server-rendered its
 * "Couldn't load products" branch to every crawler. `<link rel="canonical">` drops
 * the filters and view (query params, stripped by the meta layer — §20.6) and
 * keeps only `?page=` (AECI-803), which it follows on every navigation
 * (AECI-1904, `canonicalPath`). The card grid's "broken-grid" featured lead is gated to page 1
 * at the newest sort (`showFeatured`) so its "Recently added" claim stays
 * truthful even with filters applied.
 */
@Component({
  selector: 'app-products-index',
  imports: [
    AecBreadcrumb,
    BrowseLayout,
    FacetSidebar,
    ListingToolbar,
    EmptyState,
    ProductCardGrid,
    ProductTable,
    PaginationFooter,
    MailingListSignup,
    StackBrowseLead,
    StackResultCount,
    StackSessionEnded,
    StackZeroResults,
  ],
  template: `
    <aec-browse-layout>
      <!-- The page header roles (mock-up 10): the h1 takes the Headline role from
           the global h1 rule, the lede the Lede role. Ruling 8 of 2026-11-16
           drops the count from the lede: it followed the filters and could read
           "(0 in total)". The footer's "Showing X of Y" is the one count. -->
      <div slot="header">
        <aec-breadcrumb [items]="crumbs" />
        <h1 [class]="headerClass.title" i18n="@@products.index.title">Products</h1>
        <p [class]="headerClass.lede" i18n="@@products.index.lede">
          Every AEC software product indexed on AEC Integrations.
        </p>
      </div>

      <aec-facet-sidebar slot="filters" [resetsPage]="false" />

      <div slot="grid" class="space-y-6">
        <!-- AECI-2509: on a phone, the "Works with my stack" chip or the empty-stack
             prompt above the list (mock-ups 5d, 5e). Post-hydration only. -->
        <!-- Only while the tier's switch is on (§1, AECI-2476): off, no aec-stack-*
             host renders. Tier state, so the server HTML is the same for every visitor. -->
        @if (stackOn) {
          <aec-stack-browse-lead class="mb-4" />
        }
        <aec-listing-toolbar
          [sortOptions]="stackSort.options()"
          [sort]="stackSort.value()"
          [view]="listingView.view()"
          (sortChange)="stackSort.change($event)"
          (viewChange)="listingView.set($event)"
        />
        <!-- AECI-2509: "42 products work with your stack" while the filter is on
             (mock-up 5a). A polite live region, empty in the server HTML. -->
        @if (stackOn) {
          <aec-stack-result-count [count]="stackCount()" />
        }

        <!-- AECI-2681: the session ended while the filter was on. The step every My
             stack surface shows, with its sign-in link back to this page. -->
        @if (idx.error() && stackFilter.sessionEnded()) {
          <aec-stack-session-ended class="ph-no-capture" />
        }

        <!-- Append mode: dim only while a filter/sort RESET refetches (page 1),
             keeping the current results on screen (no blank flash). Loading MORE
             pages never dims; the accumulated cards stay bright and only the
             footer shows a spinner. aria-busy announces the in-flight reset. -->
        <div
          [class]="'transition-opacity duration-200'"
          [class.opacity-60]="idx.reloading()"
          [class.pointer-events-none]="idx.reloading()"
          [attr.aria-busy]="idx.reloading() ? 'true' : null"
        >
          @if (idx.items().length > 0) {
            @switch (listingView.view()) {
              @case ('table') {
                <aec-product-table
                  [rows]="idx.items()"
                  [stackMatches]="stackMatches.bySlug()"
                  [stackScope]="stackMatches.scope()"
                  [stackSaved]="stackMatches.savedSlugs()"
                />
              }
              @default {
                <aec-product-card-grid
                  [products]="idx.items()"
                  [featuredLead]="showFeatured()"
                  [stackMatches]="stackMatches.bySlug()"
                  [stackScope]="stackMatches.scope()"
                  [stackSaved]="stackMatches.savedSlugs()"
                />
              }
            }

            <aec-pagination-footer
              class="mt-6 block border-t border-(--border-default) pt-6"
              [loadedCount]="idx.loadedCount()"
              [total]="idx.total()"
              [hasMore]="idx.hasMore()"
              [pending]="idx.pending()"
              [nextHref]="nextHref()"
              (loadMore)="idx.loadMore()"
            />
          } @else if (idx.pending() || stackFilter.checkingSession()) {
            <p
              class="py-12 text-center text-(--text-secondary)"
              aria-busy="true"
              i18n="@@products.index.loading"
            >
              Loading products…
            </p>
          } @else if (idx.error()) {
            @if (!stackFilter.sessionEnded()) {
              <p class="py-12 text-center text-(--text-secondary)" i18n="@@products.index.error">
                Couldn't load products. Refresh to try again.
              </p>
            }
          } @else if (stackFilter.active()) {
            <!-- AECI-2509: which filter emptied the list (mock-ups 5b, 5c). -->
            <aec-stack-zero-results />
          } @else {
            <aec-empty-state>
              <p i18n="@@products.index.empty">No products match these filters.</p>
            </aec-empty-state>
          }
        </div>
      </div>
    </aec-browse-layout>

    <aec-mailing-list-signup />
  `,
})
export class ProductsIndex {
  protected readonly headerClass = BROWSE_HEADER_CLASS;

  protected readonly crumbs: BreadcrumbItem[] = [
    homeCrumb(),
    { label: $localize`:@@products.index.breadcrumbs.current:Products` },
  ];

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  /**
   * AECI-2219 — "Works with my stack" (`MY_STACK_SPEC.md` §13). Browser only, after
   * hydration: while it is on, the list reads `GET /api/account/stack/products`
   * through the same controller, with the same paging, sort and filters. Declared
   * before `idx`, which reads it.
   */
  protected readonly stackFilter = inject(StackBrowseFilter);
  /** The tier's My stack switch (§1). Off, no My stack host renders on this page. */
  protected readonly stackOn = inject(MY_STACK_ON);

  /** `?view=` ownership — shared with the taxonomy browse pages (AECI-657). */
  protected readonly listingView = createListingView();

  protected readonly idx = createPaginatedIndex<ProductsListResponse>({
    ...PRODUCTS_INDEX_REQUEST,
    // Accumulate pages for the scroll-based listing UX (page 1 SSRs via
    // `productsIndexResolver` + edge-caches; pages 2..N append client-side).
    mode: 'append',
    meta: {
      entity: 'index',
      name: $localize`:@@products.index.metaName:Products`,
      description: $localize`:@@products.index.metaDescription:The directory of every AEC software product on AEC Integrations. Sortable by name, recency, last update, rating, and review count.`,
      // AECI-803 — page 2+ self-canonicalises instead of declaring itself a
      // duplicate of page 1. Read from the SNAPSHOT, not the `queryParamMap`
      // signal: this runs once at construction on the server and again on the
      // first client evaluation, and both see the same `?page=`, so the SSR HTML
      // and the hydrated head agree (the drift ADR 0011 guards against).
      canonical: listingCanonicalUrl('/products', this.route.snapshot.queryParamMap.get('page')),
    },
    // AECI-1904 — and keep following `?page=` afterwards. Append mode never writes
    // it, but a navigation can: `/products?page=2`, then the header link to
    // `/products`, reuses this component.
    canonicalPath: () => '/products',
    requestOverride: () => {
      const request = this.stackFilter.request();
      return (
        request && {
          apiPath: request.listPath,
          // The scope, then the list-only "Most matches" sort (AECI-2564).
          params: { ...request.params, ...request.listParams },
          revision: request.revision,
        }
      );
    },
  });

  /** AECI-2219 — each row's match count, with the filter on or off. Post-hydration. */
  protected readonly stackMatches = createStackRowMatches(() => this.idx.items());

  protected readonly sortOptions = productSortOptions();

  /** AECI-2509 — the count line's number while the filter is on. No new request. */
  protected readonly stackCount = createStackResultCount(this.idx);

  /**
   * AECI-2564 — the sort control, with "Most matches with my stack" while the filter
   * is on. That one is in memory only, never `?sort=`. Post-hydration.
   */
  protected readonly stackSort = createStackSort(this.idx, this.sortOptions);

  /** Featured lead only when truthful: the buffer starts at page 1 at the newest sort. */
  protected readonly showFeatured = computed(
    () =>
      !this.stackFilter.sortByMatches() &&
      this.idx.sort() === 'created' &&
      this.idx.firstPage() === 1,
  );

  /** Absolute `?page=N+1` URL (current params merged) for the footer's real anchor / no-JS path. */
  protected readonly nextHref = computed<string | null>(() => {
    if (!this.idx.hasMore()) return null;
    const tree = this.router.createUrlTree([], {
      relativeTo: this.route,
      queryParams: { page: this.idx.highestPage() + 1 },
      queryParamsHandling: 'merge',
    });
    return this.router.serializeUrl(tree);
  });
}
