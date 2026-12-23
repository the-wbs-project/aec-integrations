import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input, output } from '@angular/core';

import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import { SortHeader } from '../shared/sort-header/sort-header';
import { PERF_CARD } from './performance-classes';
import { PerformanceChangeCell } from './performance-change-cell';
import { PerformanceHeading } from './performance-heading';
import { PerformanceTableBase } from './performance-table-base';

/**
 * §5.2 item 4, products (AECI-941). A sortable table: views, integration page views,
 * outbound clicks and the change in views. Selecting a product narrows the whole page.
 *
 * Large vendors (ruled 2026-12-15): the top 10 rows by the active sort, then "Show 25
 * more"; the heading shows "10 of 100"; a search box once the table has more than 10
 * rows; rows with no activity fold into one line with "Show them". Sort runs on the
 * server over the whole list. A vendor with 10 rows or fewer sees none of these controls.
 */
@Component({
  selector: 'aec-perf-products-table',
  imports: [
    AecButton,
    AecIcon,
    NgTemplateOutlet,
    PerformanceChangeCell,
    PerformanceHeading,
    SortHeader,
  ],
  host: { class: 'block' },
  template: `
    @let s = state;
    <section [attr.aria-labelledby]="idPrefix() + '-s4-h'" data-perf-section="products">
      <aec-perf-heading [level]="level()" [headingId]="idPrefix() + '-s4-h'"
        ><span i18n="@@performance.products.heading">Products</span>&ngsp;
        @if (large()) {
          <span class="sr-only">,</span>&ngsp;
          <span class="ms-2 text-t-14 font-normal text-(--text-secondary)" data-perf-count>{{
            countText()
          }}</span>
        }
      </aec-perf-heading>
      <div [class]="card" class="mt-4">
        @if (s.hasSearch()) {
          <div
            class="relative mb-4 max-w-sm"
            role="search"
            [attr.aria-label]="searchLabel()"
            data-perf-noprint
          >
            <label [for]="idPrefix() + '-ps'" class="sr-only">{{ searchLabel() }}</label>
            <span
              class="pointer-events-none absolute start-3 top-1/2 flex -translate-y-1/2 text-(--text-secondary)"
            >
              <aec-icon name="search" decorative [size]="4" />
            </span>
            <input
              [id]="idPrefix() + '-ps'"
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
          <p class="m-0 mb-3 text-t-14" data-perf-unlisted-toggle data-perf-noprint>
            <button
              type="button"
              [class]="linkButton"
              [attr.aria-controls]="idPrefix() + '-pt-cap'"
              (click)="toggleUnlisted()"
            >
              {{ unlistedToggleText() }}
            </button>
          </p>
        }
        <div
          [class]="t.region"
          role="region"
          [attr.aria-labelledby]="idPrefix() + '-pt-cap'"
          tabindex="0"
        >
          <table
            [class]="t.table"
            class="min-w-[40rem]"
            [attr.aria-busy]="s.phase() === 'reloading' ? 'true' : null"
          >
            <caption
              [id]="idPrefix() + '-pt-cap'"
              [class]="t.caption"
              i18n="@@performance.products.caption"
            >
              Products, with views, integration page views and outbound clicks in this period
            </caption>
            <thead>
              <tr>
                <th
                  scope="col"
                  aec-sort-header
                  [class]="t.head"
                  sortKey="name"
                  [label]="labels.name"
                  [activeSort]="s.sortKey()"
                  [direction]="dirFor('name')"
                  (sortChange)="onSort($event)"
                ></th>
                <th
                  scope="col"
                  aec-sort-header
                  [class]="t.headNum"
                  sortKey="views"
                  [label]="labels.views"
                  [activeSort]="s.sortKey()"
                  [direction]="dirFor('views')"
                  (sortChange)="onSort($event)"
                ></th>
                <th
                  scope="col"
                  aec-sort-header
                  [class]="t.headNum"
                  sortKey="pair_views"
                  [label]="labels.pairViews"
                  [activeSort]="s.sortKey()"
                  [direction]="dirFor('pair_views')"
                  (sortChange)="onSort($event)"
                ></th>
                @if (clicksCollected()) {
                  <th
                    scope="col"
                    aec-sort-header
                    [class]="t.headNum"
                    sortKey="outbound_clicks"
                    [label]="labels.clicks"
                    [activeSort]="s.sortKey()"
                    [direction]="dirFor('outbound_clicks')"
                    (sortChange)="onSort($event)"
                  ></th>
                }
                <th
                  scope="col"
                  aec-sort-header
                  [class]="t.head"
                  sortKey="change"
                  [label]="labels.change"
                  [activeSort]="s.sortKey()"
                  [direction]="dirFor('change')"
                  (sortChange)="onSort($event)"
                ></th>
              </tr>
            </thead>
            <tbody [class.opacity-60]="s.phase() === 'reloading'">
              @for (row of s.rows(); track row.product.id; let i = $index) {
                <ng-container
                  *ngTemplateOutlet="rowTpl; context: { $implicit: row, i: i, list: 'main' }"
                />
              } @empty {
                <tr>
                  <td [attr.colspan]="cols()" [class]="t.cell" class="text-(--text-secondary)">
                    @if (s.search()) {
                      <span i18n="@@performance.products.noMatch"
                        >No product with views matches this search.</span
                      >
                    } @else {
                      <span i18n="@@performance.products.noneActive"
                        >No product had views in this period.</span
                      >
                    }
                  </td>
                </tr>
              }
              @if (s.failed()) {
                <tr>
                  <td [attr.colspan]="cols()" [class]="t.cell" role="alert">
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
                  <td [attr.colspan]="cols()" [class]="t.cell">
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
                        i18n="@@performance.products.remaining"
                        >{s.remaining(), plural,
                          =1 {1 more product with views}
                          other {{{ fmt(s.remaining()) }} more products with views}
                        }</span
                      >
                    </span>
                  </td>
                </tr>
              }
              @if (s.zeroActivity() > 0) {
                <tr data-perf-fold>
                  <td [attr.colspan]="cols()" [class]="t.cell">
                    <span class="flex flex-wrap items-center gap-3">
                      <span
                        class="text-t-14 text-(--text-secondary)"
                        i18n="@@performance.products.fold"
                        >{s.zeroActivity(), plural,
                          =1 {1 product had no views in this period.}
                          other {{{ fmt(s.zeroActivity()) }} products had no views in this period.}
                        }</span
                      >
                      <button
                        type="button"
                        [class]="linkButton"
                        [attr.aria-expanded]="s.zeroOpen()"
                        [attr.aria-controls]="idPrefix() + '-pz'"
                        (click)="s.toggleZero()"
                        data-perf-noprint
                      >
                        @if (s.zeroOpen()) {
                          <span i18n="@@performance.table.hideThem">Hide them</span>
                        } @else {
                          <span i18n="@@performance.table.showThem">Show them</span>
                        }
                      </button>
                    </span>
                  </td>
                </tr>
              }
            </tbody>
            <tbody [id]="idPrefix() + '-pz'" [hidden]="!s.zeroOpen()">
              @for (row of s.zeroRows(); track row.product.id; let i = $index) {
                <ng-container
                  *ngTemplateOutlet="rowTpl; context: { $implicit: row, i: i, list: 'zero' }"
                />
              }
              @if (s.zeroFailed()) {
                <tr>
                  <td [attr.colspan]="cols()" [class]="t.cell" role="alert">
                    <span class="me-3 font-semibold" i18n="@@performance.table.failed"
                      >The table did not load.</span
                    >
                    <button
                      type="button"
                      [class]="linkButton"
                      (click)="s.moreZero()"
                      i18n="@@performance.table.retry"
                    >
                      Try again
                    </button>
                  </td>
                </tr>
              }
              @if (s.zeroOpen() && s.zeroRemaining() > 0) {
                <tr data-perf-noprint>
                  <td [attr.colspan]="cols()" [class]="t.cell">
                    <button
                      aecButton
                      variant="secondary"
                      compact
                      type="button"
                      [disabled]="s.zeroPhase() !== 'idle'"
                      (click)="s.moreZero()"
                    >
                      <span i18n="@@performance.table.showMore">Show {{ zeroStep() }} more</span>
                    </button>
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        <p [class]="foot">
          <span i18n="@@performance.products.foot"
            >Select a product to narrow the whole page to it. An integration page counts once for
            each of your products on it, so the rows do not add up to your total.</span
          >&ngsp;
          @if (large()) {
            {{ coverText() }}
          }
          @if (!clicksCollected()) {
            <span i18n="@@performance.products.noClicks"
              >Outbound clicks are not available yet, so that column is left out.</span
            >
          }
        </p>
      </div>
    </section>

    <ng-template #rowTpl let-row let-i="i" let-list="list">
      <tr
        [class]="row.product.id === selectedId() ? t.rowSelected : t.row"
        [attr.data-list]="list"
        [attr.data-row-index]="i"
      >
        <th
          scope="row"
          [class]="t.rowHead"
          tabindex="-1"
          data-row-head
          class="focus-visible:outline-3 focus-visible:-outline-offset-3"
        >
          @if (row.unlisted) {
            <!-- Not on the public site: never the product filter, so no button. -->
            <span class="font-semibold text-(--text-primary)">{{ row.product.name }}</span>
          } @else {
            <button
              type="button"
              class="cursor-pointer rounded-mark text-start font-semibold text-(--text-primary) underline decoration-(--border-strong) underline-offset-3 hover:text-(--accent-primary) hover:decoration-current focus-visible:outline-3 focus-visible:outline-offset-2"
              [attr.aria-pressed]="row.product.id === selectedId()"
              (click)="productPick.emit(row.product.id === selectedId() ? null : row.product.id)"
            >
              {{ row.product.name }}
            </button>
          }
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
          @if (row.product.id === selectedId()) {
            <span [class]="t.sub" i18n="@@performance.products.only"
              >Showing only this product</span
            >
          }
        </th>
        <td [class]="t.num">{{ fmt(row.views) }}</td>
        <td [class]="t.num">{{ fmt(row.pair_views) }}</td>
        @if (clicksCollected()) {
          <td [class]="t.num">
            {{ row.outbound_clicks === null ? '' : fmt(row.outbound_clicks) }}
          </td>
        }
        <td [class]="t.cell">
          <aec-perf-change
            [change]="change(row.views, row.previous?.views ?? null)"
            [previous]="row.previous?.views ?? null"
          />
        </td>
      </tr>
    </ng-template>
  `,
})
export class PerformanceProductsTable extends PerformanceTableBase<'products'> {
  /** The picked product, which the row marks. */
  readonly selectedId = input<string | null>(null);
  readonly productPick = output<string | null>();

  protected readonly card = PERF_CARD;

  protected readonly labels = {
    name: $localize`:@@performance.products.col.name:Product`,
    views: $localize`:@@performance.products.col.views:Views`,
    pairViews: $localize`:@@performance.products.col.pairViews:Integration page views`,
    clicks: $localize`:@@performance.products.col.clicks:Outbound clicks to you`,
    change: $localize`:@@performance.products.col.change:Change in views`,
  };

  protected readonly kind = 'products' as const;

  protected readonly cols = computed(() => (this.clicksCollected() ? 5 : 4));
  protected readonly large = computed(() => this.state.hasSearch());

  protected readonly countText = computed(() => {
    const shown = this.fmt(this.state.rows().length);
    const total = this.fmt(this.state.total());
    return $localize`:@@performance.table.count:${shown}:SHOWN: of ${total}:TOTAL:`;
  });

  protected readonly searchLabel = computed(() => {
    const n = this.fmt(this.state.size());
    return $localize`:@@performance.products.search:Search ${n}:COUNT: products`;
  });

  protected readonly coverText = computed(() => {
    const n = this.fmt(this.state.size());
    return $localize`:@@performance.products.cover:Search and "Show more" reach all ${n}:COUNT: listed products.`;
  });

  protected showingText(shown: number, total: number): string {
    return total === 1
      ? $localize`:@@performance.products.live.one:Showing ${shown}:SHOWN: of 1 product`
      : $localize`:@@performance.products.live.many:Showing ${this.fmt(shown)}:SHOWN: of ${this.fmt(total)}:TOTAL: products`;
  }
}
