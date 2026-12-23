import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, signal } from '@angular/core';

import type {
  PerformancePairRow,
  PerformanceProductRef,
} from '@aeci/shared/api/vendor-performance';

import { pairDisplayNames } from '@aeci/shared/api/vendor-performance-rules';
import { compareText } from '@aeci/shared/text-sort';

import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import { SortHeader } from '../shared/sort-header/sort-header';
import { PERF_CARD, PERF_DESC } from './performance-classes';
import { PerformanceChangeCell } from './performance-change-cell';
import { PerformanceHeading } from './performance-heading';
import { PerformanceTableBase } from './performance-table-base';

/**
 * §5.2 item 5, integration interest (AECI-941). The products table's columns plus crawls
 * and assistant fetches, one row per integration whatever the page orientation (§2.3
 * rule 5). A row with outbound clicks opens to show them split into to you, shared and
 * elsewhere, by who owns the destination (§3.2). Paging, search and the zero fold are the
 * products table's (ruled 2026-12-15). A row with no views still lists its crawls.
 */
@Component({
  selector: 'aec-perf-pairs-table',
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
    <section [attr.aria-labelledby]="idPrefix() + '-s5-h'" data-perf-section="pairs">
      <aec-perf-heading [level]="level()" [headingId]="idPrefix() + '-s5-h'"
        ><span i18n="@@performance.pairs.heading">Integrations</span>&ngsp;
        @if (large()) {
          <span class="sr-only">,</span>&ngsp;
          <span class="ms-2 text-t-14 font-normal text-(--text-secondary)" data-perf-count>{{
            countText()
          }}</span>
        }
      </aec-perf-heading>
      <p [class]="desc" i18n="@@performance.pairs.desc">
        Every integration page that names one of your products. Buyers often meet you here first, so
        it carries the same weight as your product pages.
      </p>
      <div [class]="card" class="mt-4">
        @if (s.hasSearch()) {
          <div
            class="relative mb-4 max-w-sm"
            role="search"
            [attr.aria-label]="searchLabel()"
            data-perf-noprint
          >
            <label [for]="idPrefix() + '-is'" class="sr-only">{{ searchLabel() }}</label>
            <span
              class="pointer-events-none absolute start-3 top-1/2 flex -translate-y-1/2 text-(--text-secondary)"
            >
              <aec-icon name="search" decorative [size]="4" />
            </span>
            <input
              [id]="idPrefix() + '-is'"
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
              [attr.aria-controls]="idPrefix() + '-it-cap'"
              (click)="toggleUnlisted()"
            >
              {{ unlistedToggleText() }}
            </button>
          </p>
        }
        <div
          [class]="t.region"
          role="region"
          [attr.aria-labelledby]="idPrefix() + '-it-cap'"
          tabindex="0"
        >
          <table
            [class]="t.table"
            class="min-w-[56rem]"
            [attr.aria-busy]="s.phase() === 'reloading' ? 'true' : null"
          >
            <caption
              [id]="idPrefix() + '-it-cap'"
              [class]="t.caption"
              i18n="@@performance.pairs.caption"
            >
              Integration pages that name one of your products, with views, crawls, assistant
              fetches and outbound clicks
            </caption>
            <thead>
              <tr>
                @if (clicksCollected()) {
                  <th scope="col" [class]="t.head">
                    <span class="sr-only" i18n="@@performance.pairs.col.details">Details</span>
                  </th>
                }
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
                  sortKey="crawls"
                  [label]="labels.crawls"
                  [activeSort]="s.sortKey()"
                  [direction]="dirFor('crawls')"
                  (sortChange)="onSort($event)"
                ></th>
                <th
                  scope="col"
                  aec-sort-header
                  [class]="t.headNum"
                  sortKey="assistant_fetches"
                  [label]="labels.assistant"
                  [activeSort]="s.sortKey()"
                  [direction]="dirFor('assistant_fetches')"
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
              @for (row of s.rows(); track row.pair_key; let i = $index) {
                <ng-container
                  *ngTemplateOutlet="rowTpl; context: { $implicit: row, i: i, list: 'main' }"
                />
              } @empty {
                <tr>
                  <td [attr.colspan]="cols()" [class]="t.cell" class="text-(--text-secondary)">
                    @if (s.search()) {
                      <span i18n="@@performance.pairs.noMatch"
                        >No integration with views matches this search.</span
                      >
                    } @else {
                      <span i18n="@@performance.pairs.noneActive"
                        >No integration page was viewed by a person in this period. Their crawls
                        still count in the totals.</span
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
                        i18n="@@performance.pairs.remaining"
                        >{s.remaining(), plural,
                          =1 {1 more integration with views}
                          other {{{ fmt(s.remaining()) }} more integrations with views}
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
                        i18n="@@performance.pairs.fold"
                        >{s.zeroActivity(), plural,
                          =1 {
                            1 integration had no views by people in this period. Its crawls still
                            count in the totals.
                          }
                          other {
                            {{ fmt(s.zeroActivity()) }} integrations had no views by people in this
                            period. Their crawls still count in the totals.
                          }
                        }</span
                      >
                      <button
                        type="button"
                        [class]="linkButton"
                        [attr.aria-expanded]="s.zeroOpen()"
                        [attr.aria-controls]="idPrefix() + '-iz'"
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
            <tbody [id]="idPrefix() + '-iz'" [hidden]="!s.zeroOpen()">
              @for (row of s.zeroRows(); track row.pair_key; let i = $index) {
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
          <span i18n="@@performance.pairs.foot"
            >Both page orientations count as one integration.</span
          >&ngsp;
          @if (clicksCollected()) {
            <span i18n="@@performance.pairs.footOpen"
              >Open a row to see where its outbound clicks went.</span
            >
          } @else {
            <span i18n="@@performance.pairs.noClicks"
              >Outbound clicks are not available yet, so that column is left out.</span
            >
          }
          @if (large()) {
            {{ coverText() }}
          }
        </p>
      </div>
    </section>

    <ng-template #rowTpl let-row let-i="i" let-list="list">
      @let open = isOpen(row.pair_key);
      @let names = ordered(row);
      <tr [class]="open ? t.rowOpen : t.row" [attr.data-list]="list" [attr.data-row-index]="i">
        @if (clicksCollected()) {
          <td [class]="t.disclosure">
            @if (clickTotal(row) > 0) {
              <button
                type="button"
                class="inline-flex size-11 cursor-pointer items-center justify-center rounded-control text-(--text-secondary) hover:bg-(--surface-sunken) hover:text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-2"
                [attr.aria-expanded]="open"
                [attr.aria-controls]="idPrefix() + '-x-' + list + i"
                (click)="toggle(row.pair_key)"
                data-pair-toggle
              >
                <span class="inline-flex" [class.rotate-180]="open"
                  ><aec-icon name="chevron-down" decorative [size]="5" /></span
                >&ngsp;
                <span class="sr-only" i18n="@@performance.pairs.toggle"
                  >Outbound clicks for {{ names[0].name }} and {{ names[1].name }}</span
                >
              </button>
            }
          </td>
        }
        <th
          scope="row"
          [class]="t.rowHead"
          tabindex="-1"
          data-row-head
          class="focus-visible:outline-3 focus-visible:-outline-offset-3"
        >
          <span class="flex flex-wrap items-center gap-x-2">
            <span>{{ names[0].name }}</span
            >&ngsp;
            <span class="inline-flex text-(--text-secondary)"
              ><aec-icon name="two-way" decorative [size]="4" /></span
            >&ngsp; <span class="sr-only" i18n="@@performance.pairs.and">and</span>&ngsp;
            <span>{{ names[1].name }}</span> </span
          >&ngsp;
          @if (!row.unlisted) {
            <span [class]="t.sub">{{ relationText(row) }}</span>
          } @else {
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
        <td [class]="t.num">{{ fmt(row.views) }}</td>
        <td [class]="t.num">{{ crawlFigure(row.crawls) }}</td>
        <td [class]="t.num">{{ crawlFigure(row.assistant_fetches) }}</td>
        @if (clicksCollected()) {
          <td [class]="t.num">{{ fmt(clickTotal(row)) }}</td>
        }
        <td [class]="t.cell">
          <aec-perf-change
            [change]="change(row.views, row.previous?.views ?? null)"
            [previous]="row.previous?.views ?? null"
          />
        </td>
      </tr>
      @if (clicksCollected() && clickTotal(row) > 0) {
        <tr
          [class]="t.detailRow"
          [id]="idPrefix() + '-x-' + list + i"
          [hidden]="!open"
          data-pair-detail
        >
          <td [attr.colspan]="cols()" [class]="t.detailCell">
            <div [class]="t.detailInner">
              <p
                class="m-0 pt-2 text-t-14 text-(--text-primary)"
                i18n="@@performance.pairs.splitLead"
              >
                {{ fmt(clickTotal(row)) }} outbound clicks from this integration page, split by who
                owns the site the link leads to.
              </p>
              <dl class="m-0 mt-3 grid gap-4 sm:grid-cols-3">
                <div>
                  <dt
                    class="text-t-13 font-semibold text-(--text-secondary)"
                    i18n="@@performance.pairs.toYou"
                  >
                    To you
                  </dt>
                  <dd class="m-0">
                    <span class="block font-display text-t-20 font-semibold tabular-nums">{{
                      fmt(row.outbound_clicks!.to_you)
                    }}</span
                    >&ngsp;
                    <span
                      class="text-t-13 text-(--text-secondary)"
                      i18n="@@performance.pairs.toYouDesc"
                      >Your own website and docs links. These count in "Outbound clicks to
                      you".</span
                    >
                  </dd>
                </div>
                <div>
                  <dt
                    class="text-t-13 font-semibold text-(--text-secondary)"
                    i18n="@@performance.pairs.shared"
                  >
                    Shared
                  </dt>
                  <dd class="m-0">
                    <span class="block font-display text-t-20 font-semibold tabular-nums">{{
                      fmt(row.outbound_clicks!.shared)
                    }}</span
                    >&ngsp;
                    <span
                      class="text-t-13 text-(--text-secondary)"
                      i18n="@@performance.pairs.sharedDesc"
                      >A link AEC Integrations shows on this page that leads to another listing.
                      Shown beside yours, never added to it.</span
                    >
                  </dd>
                </div>
                <div>
                  <dt
                    class="text-t-13 font-semibold text-(--text-secondary)"
                    i18n="@@performance.pairs.elsewhere"
                  >
                    Elsewhere
                  </dt>
                  <dd class="m-0">
                    <span class="block font-display text-t-20 font-semibold tabular-nums">{{
                      fmt(row.outbound_clicks!.elsewhere)
                    }}</span
                    >&ngsp;
                    <span
                      class="text-t-13 text-(--text-secondary)"
                      i18n="@@performance.pairs.elsewhereDesc"
                      >The other company's own website and docs links.</span
                    >
                  </dd>
                </div>
              </dl>
            </div>
          </td>
        </tr>
      }
    </ng-template>
  `,
})
export class PerformancePairsTable extends PerformanceTableBase<'pairs'> {
  protected readonly card = PERF_CARD;
  protected readonly desc = PERF_DESC;
  private readonly opened = signal<ReadonlySet<string>>(new Set());

  protected readonly labels = {
    name: $localize`:@@performance.pairs.col.name:Integration`,
    views: $localize`:@@performance.products.col.views:Views`,
    crawls: $localize`:@@performance.pairs.col.crawls:Crawls`,
    assistant: $localize`:@@performance.pairs.col.assistant:Assistant fetches`,
    clicks: $localize`:@@performance.pairs.col.clicks:Outbound clicks`,
    change: $localize`:@@performance.products.col.change:Change in views`,
  };

  protected readonly kind = 'pairs' as const;

  protected readonly cols = computed(() => (this.clicksCollected() ? 7 : 5));
  protected readonly large = computed(() => this.state.hasSearch());

  protected readonly countText = computed(() => {
    const shown = this.fmt(this.state.rows().length);
    const total = this.fmt(this.state.total());
    return $localize`:@@performance.table.count:${shown}:SHOWN: of ${total}:TOTAL:`;
  });

  protected readonly searchLabel = computed(() => {
    const n = this.fmt(this.state.size());
    return $localize`:@@performance.pairs.search:Search ${n}:COUNT: integrations`;
  });

  protected readonly coverText = computed(() => {
    const n = this.fmt(this.state.size());
    return $localize`:@@performance.pairs.cover:Search and "Show more" reach all ${n}:COUNT: listed integrations.`;
  });

  protected showingText(shown: number, total: number): string {
    return total === 1
      ? $localize`:@@performance.pairs.live.one:Showing ${shown}:SHOWN: of 1 integration`
      : $localize`:@@performance.pairs.live.many:Showing ${this.fmt(shown)}:SHOWN: of ${this.fmt(total)}:TOTAL: integrations`;
  }

  protected isOpen(key: string): boolean {
    return this.opened().has(key);
  }

  protected toggle(key: string): void {
    this.opened.update((set) => {
      const next = new Set(set);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  protected clickTotal(row: PerformancePairRow): number {
    const c = row.outbound_clicks;
    return c ? c.to_you + c.shared + c.elsewhere : 0;
  }

  /**
   * The pair's two products A to Z (`pairDisplayNames`), the order the `name` sort uses,
   * so a sorted table reads in the order it was sorted.
   */
  protected ordered(
    row: PerformancePairRow,
  ): readonly [PerformanceProductRef, PerformanceProductRef] {
    const [a, b] = row.products;
    const [first] = pairDisplayNames(a.name, b.name, compareText);
    return first === a.name ? [a, b] : [b, a];
  }

  /** A crawl figure, or a dash when the crawl read failed (a `partial_failure` note says so). */
  protected crawlFigure(n: number | null): string {
    return n === null ? '–' : this.fmt(n);
  }

  protected relationText(row: PerformancePairRow): string {
    if (row.owns_both) {
      return $localize`:@@performance.pairs.ownsBoth:Both products are yours. Counted once in your totals.`;
    }
    const via = row.relation.via?.name ?? '';
    switch (row.relation.tier) {
      case 'delivered':
        return $localize`:@@performance.pairs.delivered:Native integration`;
      case 'reachable':
        return via
          ? $localize`:@@performance.pairs.reachableVia:Reachable through ${via}:VIA:`
          : $localize`:@@performance.pairs.reachable:Reachable through a connector`;
      case 'buildable':
        return $localize`:@@performance.pairs.buildable:Buildable with an API`;
      default:
        return $localize`:@@performance.pairs.noEdge:A pair page with no integration on record`;
    }
  }
}
