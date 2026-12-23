import { Component, computed } from '@angular/core';

import type { PerformanceSearchPageRow } from '@aeci/shared/api/vendor-performance';
import { pairDisplayNames } from '@aeci/shared/api/vendor-performance-rules';
import { compareText } from '@aeci/shared/text-sort';

import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import { SortHeader } from '../shared/sort-header/sort-header';
import { formatPercent, formatPosition } from './performance-format';
import { PerformanceHeading } from './performance-heading';
import { PerformanceTableBase } from './performance-table-base';

/**
 * The vendor's pages in Google results (AECI-940, `VENDOR_PERFORMANCE_SPEC.md` §5.2 item
 * 6). It behaves like the Products and Integrations tables: the top 10 rows, "Show 25
 * more", a search box past 10 rows, server sorts and the "not on the public site"
 * toggle. It has no folded rows, because Google reports only pages it showed. One row
 * per address, so a page's path sits under its name.
 */
@Component({
  selector: 'aec-perf-search-pages-table',
  imports: [AecButton, AecIcon, PerformanceHeading, SortHeader],
  host: { class: 'block' },
  template: `
    @let s = state;
    <aec-perf-heading [level]="level()" look="block" [headingId]="idPrefix() + '-gp-h'"
      ><span i18n="@@performance.search.pagesHeading">Your pages in Google results</span>&ngsp;
      @if (s.hasSearch()) {
        <span class="sr-only">,</span>&ngsp;
        <span class="ms-2 font-normal text-(--text-secondary)" data-perf-count>{{
          countText()
        }}</span>
      }
    </aec-perf-heading>
    @if (s.hasSearch()) {
      <div
        class="relative mt-3 max-w-sm"
        role="search"
        [attr.aria-label]="searchLabel()"
        data-perf-noprint
      >
        <label [for]="idPrefix() + '-gps'" class="sr-only">{{ searchLabel() }}</label>
        <span
          class="pointer-events-none absolute start-3 top-1/2 flex -translate-y-1/2 text-(--text-secondary)"
        >
          <aec-icon name="search" decorative [size]="4" />
        </span>
        <input
          [id]="idPrefix() + '-gps'"
          type="search"
          [class]="searchInput"
          [placeholder]="searchLabel()"
          [value]="s.search()"
          (input)="onSearch($event)"
          data-perf-table-search
        />
      </div>
    }
    @if (s.unlisted() > 0) {
      <p class="m-0 mt-3 text-t-14" data-perf-unlisted-toggle data-perf-noprint>
        <button
          type="button"
          [class]="linkButton"
          [attr.aria-controls]="idPrefix() + '-gp-cap'"
          (click)="toggleUnlisted()"
        >
          {{ unlistedToggleText() }}
        </button>
      </p>
    }
    <div
      [class]="t.region"
      class="mt-3"
      role="region"
      [attr.aria-labelledby]="idPrefix() + '-gp-cap'"
      tabindex="0"
    >
      <table
        [class]="t.table"
        class="min-w-[40rem]"
        [attr.aria-busy]="s.phase() === 'reloading' ? 'true' : null"
      >
        <caption
          [id]="idPrefix() + '-gp-cap'"
          [class]="t.caption"
          i18n="@@performance.search.pagesCaptionFull"
        >
          Your pages in Google results, with clicks, times shown, click rate and average position in
          this period
        </caption>
        <thead>
          <tr>
            @for (c of columns; track c.key) {
              <th
                scope="col"
                aec-sort-header
                [class]="c.key === 'name' ? t.head : t.headNum"
                [sortKey]="c.key"
                [label]="c.label"
                [activeSort]="s.sortKey()"
                [direction]="dirFor(c.key)"
                (sortChange)="onSort($event)"
              ></th>
            }
          </tr>
        </thead>
        <tbody [class.opacity-60]="s.phase() === 'reloading'">
          @for (row of s.rows(); track row.url; let i = $index) {
            <tr [class]="t.row" data-list="main" [attr.data-row-index]="i">
              <th
                scope="row"
                [class]="t.rowHead"
                tabindex="-1"
                data-row-head
                class="focus-visible:outline-3 focus-visible:-outline-offset-3"
              >
                <span class="font-semibold text-(--text-primary)">{{ pageName(row) }}</span>
                <span [class]="t.sub" class="wrap-anywhere">{{ path(row) }}</span>
                @if (row.unlisted) {
                  <span class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1" data-perf-unlisted>
                    <span [class]="unlistedBadge">{{ notListedText }}</span>
                    @if (unlistedReasonText(row.unlisted); as why) {
                      <span class="text-t-12 text-(--text-secondary)" data-perf-unlisted-reason>{{
                        why
                      }}</span>
                    }
                  </span>
                }
              </th>
              <td [class]="t.num">{{ fmt(row.clicks) }}</td>
              <td [class]="t.num">{{ fmt(row.impressions) }}</td>
              <td [class]="t.num">{{ rate(row.ctr) }}</td>
              <td [class]="t.num">{{ position(row.position) }}</td>
            </tr>
          } @empty {
            <tr>
              <td colspan="5" [class]="t.cell" class="text-(--text-secondary)">
                @if (s.search()) {
                  <span i18n="@@performance.search.noMatch">No page matches this search.</span>
                } @else {
                  <span i18n="@@performance.search.noPages"
                    >None of the pages Google showed is on the public site now.</span
                  >
                }
              </td>
            </tr>
          }
          @if (s.failed()) {
            <tr>
              <td colspan="5" [class]="t.cell" role="alert">
                <span class="me-3 font-semibold" i18n="@@performance.table.failed"
                  >The table did not load.</span
                >
                <button
                  type="button"
                  [class]="linkButton"
                  (click)="s.reload()"
                  i18n="@@performance.table.retry"
                >
                  Try again
                </button>
              </td>
            </tr>
          }
          @if (s.remaining() > 0) {
            <tr data-perf-noprint data-perf-more>
              <td colspan="5" [class]="t.cell">
                <span class="flex flex-wrap items-center gap-3">
                  <button
                    aecButton
                    variant="secondary"
                    compact
                    type="button"
                    [disabled]="s.phase() !== 'idle'"
                    (click)="s.more()"
                  >
                    <span i18n="@@performance.table.showMore">Show {{ step() }} more</span>
                  </button>
                  <span
                    class="text-t-13 text-(--text-secondary)"
                    i18n="@@performance.search.remaining"
                    >{s.remaining(), plural,
                      =1 {1 more page}
                      other {{{ fmt(s.remaining()) }} more pages}
                    }</span
                  >
                </span>
              </td>
            </tr>
          }
        </tbody>
      </table>
    </div>
    <p [class]="foot" i18n="@@performance.search.pagesFoot">
      One row per address, so a page whose address changed has a row for each. An integration page
      is one row, whichever of your products it names. Position 1 is the top of the results.
    </p>
  `,
})
export class PerformanceSearchPagesTable extends PerformanceTableBase<'search_pages'> {
  protected readonly kind = 'search_pages' as const;

  protected readonly columns = [
    { key: 'name', label: $localize`:@@performance.search.col.page:Page` },
    { key: 'clicks', label: $localize`:@@performance.search.col.clicks:Clicks` },
    { key: 'impressions', label: $localize`:@@performance.search.col.shown:Shown` },
    { key: 'ctr', label: $localize`:@@performance.search.col.rate:Click rate` },
    { key: 'position', label: $localize`:@@performance.search.col.position:Position` },
  ] as const;

  protected readonly countText = computed(() => {
    const shown = this.fmt(this.state.rows().length);
    const total = this.fmt(this.state.total());
    return $localize`:@@performance.table.count:${shown}:SHOWN: of ${total}:TOTAL:`;
  });

  protected readonly searchLabel = computed(() => {
    const n = this.fmt(this.state.size());
    return $localize`:@@performance.search.searchPages:Search ${n}:COUNT: pages`;
  });

  protected pageName(row: PerformanceSearchPageRow): string {
    switch (row.entity.type) {
      case 'product':
        return row.entity.product.name;
      case 'vendor':
        return $localize`:@@performance.search.companyPage:Company profile`;
      case 'pair': {
        const [a, b] = pairDisplayNames(
          row.entity.products[0].name,
          row.entity.products[1].name,
          compareText,
        );
        return $localize`:@@performance.search.pairPage:${a}:A: and ${b}:B:`;
      }
    }
  }

  /** The address without the host: every row is on our one host. */
  protected path(row: PerformanceSearchPageRow): string {
    return row.url.replace(/^https?:\/\/[^/]+/, '') || '/';
  }

  protected rate(ctr: number | null): string {
    return ctr === null ? '' : formatPercent(ctr, this.locale);
  }

  protected position(position: number | null): string {
    return position === null
      ? $localize`:@@performance.search.noPosition:Not reported`
      : formatPosition(position, this.locale);
  }

  protected showingText(shown: number, total: number): string {
    return total === 1
      ? $localize`:@@performance.search.live.one:Showing ${shown}:SHOWN: of 1 page`
      : $localize`:@@performance.search.live.many:Showing ${this.fmt(shown)}:SHOWN: of ${this.fmt(total)}:TOTAL: pages`;
  }
}
