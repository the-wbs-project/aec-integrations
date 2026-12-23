import { Component, LOCALE_ID, computed, inject, input, output } from '@angular/core';

import type {
  CrawlGroup,
  FlooredBreakdown,
  FlooredCell,
  OtherCrawler,
  PerformanceProductRef,
  PerformanceSuggestion,
  VendorPerformanceResponse,
} from '@aeci/shared/api/vendor-performance';
import {
  AI_ASSISTANT_SOURCE_KEY,
  type CrawlDisplayGroup,
  MAX_SUGGESTIONS,
  SMALL_SAMPLE_VIEWS,
  type WithheldCause,
} from '@aeci/shared/api/vendor-performance-rules';

import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import {
  PERF_BAR_FILL,
  PERF_BAR_TRACK,
  PERF_CARD,
  PERF_FOOT,
  PERF_LABEL,
  PERF_MARK,
  PERF_NOTICE,
  PERF_OPERATOR_BOX,
  PERF_SKELETON,
  PERF_TABLE,
} from './performance-classes';
import { performanceFloorWording } from './performance-floor-wording';
import { formatCount, formatInstant } from './performance-format';
import { PerformanceHeading } from './performance-heading';
import { PerformanceSearch } from './performance-search';
import type { PerformanceQuery } from './performance-source';

export type PerformanceMode = 'operator' | 'vendor';

/** A floored cell as the page shows it in the active mode. */
interface ShownCell {
  readonly key: string;
  readonly label: string;
  /** The formatted count, or null when the cell is hidden from this reader. */
  readonly count: string | null;
  /** Vendor only: "Hidden for privacy", the same for a floored and a protecting cell. */
  readonly hiddenText: string | null;
  /** Operator only: the text marker quoting what a vendor sees instead. */
  readonly marker: string | null;
  /** Operator only: why the vendor does not see it, under the floor or protecting one. */
  readonly markerReason: string | null;
  readonly bar: number | null;
}

/**
 * §5.2 item 6, crawlers and discovery (AECI-941): crawls by purpose with the crawl
 * disclaimer, where visitors came from (claimed source and country, under the §2.4
 * floor), the search engines block (`performance-search.ts`), and at most three
 * suggestions.
 *
 * Three of the operator differences live here, driven by `mode` and the data:
 * - **Hidden cells.** The vendor sees "Hidden for privacy", listed last by key, with no
 *   total and nothing that says which hidden cell was small (`planSuppression`). The
 *   operator sees the exact count with a text marker and the total.
 * - **What is in Other.** Operator only, inside a dashed "Operator only" box. In vendor
 *   mode it is never rendered, even if a payload carried it.
 * - **Suggestions.** Links in vendor mode, plain text in operator mode.
 */
@Component({
  selector: 'aec-perf-discovery',
  imports: [AecButton, AecIcon, PerformanceHeading, PerformanceSearch],
  host: { class: 'block' },
  template: `
    <section [attr.aria-labelledby]="idPrefix() + '-s6-h'" data-perf-section="discovery">
      <aec-perf-heading [level]="level()" [headingId]="idPrefix() + '-s6-h'"
        ><span i18n="@@performance.discovery.heading"
          >Crawlers and discovery</span
        ></aec-perf-heading
      >

      @if (loading() || !report()) {
        <div [class]="card" class="mt-4 grid gap-3" aria-hidden="true">
          <span [class]="skeleton" class="h-5 w-1/3"></span>&ngsp;
          <span [class]="skeleton" class="h-12 w-full"></span>&ngsp;
          <span [class]="skeleton" class="h-4 w-2/3"></span>&ngsp;
          <span [class]="skeleton" class="h-4 w-1/2"></span>
        </div>
      } @else {
        <!-- ── Crawls by purpose ── -->
        <div [class]="card" class="mt-4" data-perf-block="crawls">
          <aec-perf-heading [level]="level() + 1" look="group" [headingId]="idPrefix() + '-cr-h'"
            ><span i18n="@@performance.crawls.heading">Crawls by purpose</span></aec-perf-heading
          >
          <p
            [class]="notice"
            class="mt-3 max-w-measure"
            data-perf-disclaimer
            i18n="@@performance.crawls.disclaimer"
          >
            A crawl is one request for one of your pages by an automated client. It does not mean
            the page was indexed, used to train a model, or cited in an answer.
          </p>
          @if (crawlsFailed()) {
            <div
              class="mt-4 flex flex-wrap items-center gap-3"
              role="alert"
              data-perf-failed="crawls"
            >
              <p class="m-0 text-t-14 font-semibold text-(--text-primary)">
                {{ crawlsFailedText() }}
              </p>
              <button
                aecButton
                variant="secondary"
                compact
                type="button"
                (click)="retry.emit()"
                data-perf-noprint
              >
                <aec-icon name="refresh" decorative [size]="4" />
                <span i18n="@@performance.retry">Try again</span>
              </button>
            </div>
          }
          @if (crawlGroups(); as groups) {
            @if (share(); as sh) {
              <div class="mt-4">
                <p class="m-0 text-t-14 text-(--text-primary)">{{ sh.text }}</p>
                <div
                  class="mt-2 flex h-3 w-full overflow-hidden rounded-pill bg-(--surface-sunken)"
                  aria-hidden="true"
                >
                  <span
                    class="block h-full bg-(--accent-primary)"
                    [style.width.%]="sh.namedPct"
                  ></span
                  >&ngsp;
                  <span
                    class="block h-full"
                    style="background-image: repeating-linear-gradient(45deg, var(--text-secondary) 0 1px, transparent 1px 4px)"
                    [style.width.%]="100 - sh.namedPct"
                  ></span>
                </div>
              </div>
            }
            <div
              [class]="t.region"
              class="mt-4"
              role="region"
              [attr.aria-labelledby]="idPrefix() + '-cr-cap'"
              tabindex="0"
            >
              <table [class]="t.table" class="min-w-[36rem]">
                <caption
                  [id]="idPrefix() + '-cr-cap'"
                  [class]="t.caption"
                  i18n="@@performance.crawls.caption"
                >
                  Crawls by purpose
                </caption>
                <thead>
                  <tr>
                    <th scope="col" [class]="t.head" i18n="@@performance.crawls.col.purpose">
                      Purpose
                    </th>
                    <th scope="col" [class]="t.head" i18n="@@performance.crawls.col.crawlers">
                      Crawlers
                    </th>
                    <th scope="col" [class]="t.head" class="w-1/4">
                      <span class="sr-only" i18n="@@performance.crawls.col.share">Share</span>
                    </th>
                    <th scope="col" [class]="t.headNum" i18n="@@performance.crawls.col.count">
                      Crawls
                    </th>
                  </tr>
                </thead>
                <tbody>
                  @for (g of groups; track g.group) {
                    @if (g.group === 'other') {
                      <tr data-crawl-group="other" class="border-t-2 border-(--border-strong)">
                        <th scope="row" [class]="t.rowHead">
                          {{ groupName(g.group) }}
                          <span [class]="t.sub">{{ otherShareText(g.count) }}</span>
                        </th>
                        <td
                          [class]="t.cell"
                          class="text-(--text-secondary)"
                          i18n="@@performance.crawls.otherWho"
                        >
                          Every crawler we do not name
                        </td>
                        <td
                          [class]="t.cell"
                          class="text-t-13 text-(--text-secondary)"
                          i18n="@@performance.crawls.notOnScale"
                        >
                          Not on this scale
                        </td>
                        <td [class]="t.num">{{ fmt(g.count) }}</td>
                      </tr>
                    } @else {
                      <tr [attr.data-crawl-group]="g.group">
                        <th scope="row" [class]="t.rowHead">
                          {{ groupName(g.group) }}
                          @if (g.group === 'assistant_fetch') {
                            <span [class]="t.sub" i18n="@@performance.crawls.assistantNote"
                              >Each one means a person asked an AI assistant a question and the
                              assistant opened your page to answer it.</span
                            >
                          }
                        </th>
                        <td [class]="t.cell" class="text-t-13 text-(--text-secondary)">
                          {{ crawlerList(g) }}
                        </td>
                        <td [class]="t.cell">
                          <span [class]="barTrack" aria-hidden="true"
                            ><span [class]="barFill" [style.width.%]="barPct(g.count)"></span
                          ></span>
                        </td>
                        <td [class]="t.num">{{ fmt(g.count) }}</td>
                      </tr>
                    }
                  }
                </tbody>
              </table>
            </div>
            <p [class]="foot" i18n="@@performance.crawls.foot">
              The bars compare the named groups with each other. Other is left out of the bars so it
              does not flatten them. Its count is exact. AI crawler history starts Sep 9, 2026.
            </p>
          }

          @if (mode() === 'operator' && otherCrawlers(); as others) {
            <div [class]="operatorBox" class="mt-5" data-perf-operator-only="other">
              <p class="m-0 flex items-start gap-2 text-t-14 text-(--text-primary)">
                <span class="inline-flex mt-0.5"><aec-icon name="eye" decorative [size]="4" /></span
                >&ngsp;
                <span
                  ><strong i18n="@@performance.operatorOnly">Operator only.</strong>&ngsp;
                  <span i18n="@@performance.other.lead"
                    >What is inside "Other". The vendor sees only the Other count, here and in the
                    CSV.</span
                  ></span
                >
              </p>
              @if (others.length > 0) {
                <div
                  [class]="t.region"
                  class="mt-3"
                  role="region"
                  [attr.aria-labelledby]="idPrefix() + '-oth-cap'"
                  tabindex="0"
                >
                  <table [class]="t.table" class="min-w-[28rem]">
                    <caption
                      [id]="idPrefix() + '-oth-cap'"
                      class="pb-2 text-start text-t-14 font-semibold text-(--text-primary)"
                      i18n="@@performance.other.caption"
                    >
                      What is in Other
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col" [class]="t.head" i18n="@@performance.other.col.crawler">
                          Crawler
                        </th>
                        <th scope="col" [class]="t.head" class="w-1/3">
                          <span class="sr-only" i18n="@@performance.crawls.col.share">Share</span>
                        </th>
                        <th scope="col" [class]="t.headNum" i18n="@@performance.crawls.col.count">
                          Crawls
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      @for (o of others; track o.bot_name ?? '') {
                        <tr>
                          <th scope="row" [class]="t.rowHead">{{ o.bot_name ?? unnamedBot }}</th>
                          <td [class]="t.cell">
                            <span [class]="barTrack" aria-hidden="true"
                              ><span [class]="barFill" [style.width.%]="otherBarPct(o.count)"></span
                            ></span>
                          </td>
                          <td [class]="t.num">{{ fmt(o.count) }}</td>
                        </tr>
                      }
                      <tr>
                        <th scope="row" [class]="t.rowHead" i18n="@@performance.other.total">
                          Other, total
                        </th>
                        <td [class]="t.cell"></td>
                        <td [class]="t.num" class="font-semibold">{{ fmt(otherTotal()) }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              } @else {
                <p
                  class="m-0 mt-2 text-t-14 text-(--text-secondary)"
                  i18n="@@performance.other.none"
                >
                  No crawler counted under Other in this period.
                </p>
              }
            </div>
          } @else if (mode() === 'operator' && otherFailed()) {
            <div [class]="operatorBox" class="mt-5" role="alert" data-perf-operator-only="other">
              <p class="m-0 text-t-14 font-semibold">{{ failedText(otherLabel) }}</p>
            </div>
          }
        </div>

        <!-- ── Where visitors came from ── -->
        <div [class]="card" class="mt-4" data-perf-block="sources">
          <aec-perf-heading [level]="level() + 1" look="group" [headingId]="idPrefix() + '-src-h'"
            ><span i18n="@@performance.sources.heading"
              >Where visitors came from</span
            ></aec-perf-heading
          >
          <p
            class="m-0 mt-2 max-w-measure text-t-14 text-(--text-secondary)"
            i18n="@@performance.sources.desc"
          >
            Sources count arrivals by people, by the site their browser said they came from.
            Countries count every view by people. A source is what the browser reported, so it can
            be wrong. "Direct or not recorded" mixes typed addresses, bookmarks and browsers that
            send nothing.
          </p>
          <p
            class="m-0 mt-2 max-w-measure text-t-14 text-(--text-secondary)"
            i18n="@@performance.sources.aiDesc"
            data-perf-ai-note
          >
            "AI assistants" counts arrivals where ChatGPT, Perplexity, Gemini, Claude or Copilot
            told us it sent the visitor. Many send nothing, so the real number is higher.
          </p>
          <div class="mt-4 grid gap-6 lg:grid-cols-2">
            @for (b of breakdowns(); track b.key) {
              <div class="min-w-0" [attr.data-perf-breakdown]="b.key">
                <aec-perf-heading
                  [level]="level() + 2"
                  look="block"
                  [headingId]="idPrefix() + '-' + b.key + '-h'"
                  >{{ b.title }}</aec-perf-heading
                >
                @switch (b.state) {
                  @case ('failed') {
                    <div class="mt-2 flex flex-wrap items-center gap-3" role="alert">
                      <p class="m-0 text-t-14 font-semibold">{{ failedText(b.title) }}</p>
                      <button
                        aecButton
                        variant="secondary"
                        compact
                        type="button"
                        (click)="retry.emit()"
                        data-perf-noprint
                      >
                        <span i18n="@@performance.retry">Try again</span>
                      </button>
                    </div>
                  }
                  @case ('none') {
                    <p
                      class="m-0 mt-2 text-t-14 text-(--text-secondary)"
                      data-perf-withheld
                      i18n="@@performance.sources.none"
                    >
                      No views by people in this period.
                    </p>
                  }
                  @case ('small') {
                    <p
                      class="m-0 mt-2 text-t-14 text-(--text-secondary)"
                      data-perf-withheld
                      [attr.data-perf-withheld-cause]="b.cause"
                    >
                      {{ withheldText(b.cause, b.rows) }}
                    </p>
                  }
                  @default {
                    <div
                      [class]="t.region"
                      class="mt-2"
                      role="region"
                      [attr.aria-labelledby]="idPrefix() + '-' + b.key + '-h'"
                      tabindex="0"
                    >
                      <table [class]="t.table">
                        <thead>
                          <tr>
                            <th scope="col" [class]="t.head">{{ b.column }}</th>
                            <th scope="col" [class]="t.head" class="w-1/3">
                              <span class="sr-only" i18n="@@performance.crawls.col.share"
                                >Share</span
                              >
                            </th>
                            <!-- What the table counts: arrivals for sources, views for countries. -->
                            <th scope="col" [class]="t.headNum">{{ b.countLabel }}</th>
                          </tr>
                        </thead>
                        <tbody>
                          @for (c of b.cells; track c.key) {
                            <tr [attr.data-cell]="c.key">
                              <th scope="row" [class]="t.rowHead" class="font-normal">
                                {{ c.label }}
                                @if (c.marker) {
                                  <!-- Operator only: under the name, so the count column
                                       stays narrow. What the vendor sees, then why. -->
                                  <span class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span [class]="mark" class="ms-0" data-floor-marker>{{
                                      c.marker
                                    }}</span>
                                    <span
                                      class="text-t-12 text-(--text-secondary)"
                                      data-floor-reason
                                      >{{ c.markerReason }}</span
                                    >
                                  </span>
                                }
                              </th>
                              <td [class]="t.cell">
                                @if (c.bar !== null) {
                                  <span [class]="barTrack" aria-hidden="true"
                                    ><span [class]="barFill" [style.width.%]="c.bar"></span
                                  ></span>
                                }
                              </td>
                              <td [class]="t.num">
                                @if (c.count !== null) {
                                  {{ c.count }}
                                } @else {
                                  <span class="text-(--text-secondary)" data-floor>{{
                                    c.hiddenText
                                  }}</span>
                                }
                              </td>
                            </tr>
                          }
                          @if (b.total !== null) {
                            <tr data-perf-breakdown-total>
                              <th
                                scope="row"
                                [class]="t.rowHead"
                                i18n="@@performance.sources.total"
                              >
                                Total
                              </th>
                              <td [class]="t.cell"></td>
                              <td [class]="t.num" class="font-semibold">{{ b.total }}</td>
                            </tr>
                          }
                        </tbody>
                      </table>
                    </div>
                    @if (b.withheldFromVendor) {
                      <p
                        [class]="foot"
                        data-perf-operator-only="withheld"
                        [attr.data-perf-withheld-cause]="b.cause"
                      >
                        <span [class]="mark" class="ms-0 me-1">{{
                          b.cause === 'too_few_views'
                            ? floor.markerWithheldFew
                            : floor.markerWithheldGroups
                        }}</span
                        >&ngsp;
                        <span>{{
                          b.cause === 'too_few_views'
                            ? floor.withheldFootFew
                            : floor.withheldFootGroups
                        }}</span>
                      </p>
                    }
                  }
                }
              </div>
            }
          </div>
          @if (mode() === 'vendor' && anyHidden()) {
            <p [class]="foot" data-perf-hidden-foot i18n="@@performance.floor.vendorFootCounts">
              A cell marked "Hidden for privacy" is hidden to protect small counts. Some count fewer
              than 5. Others are hidden beside them, so the hidden cells together count 5 or more.
              The tables carry no total for the same reason.
            </p>
          }
          @if (mode() === 'operator') {
            <p [class]="foot" data-perf-operator-only="floor">{{ floor.operatorFoot }}</p>
          }
        </div>

        <!-- ── Search engines ── -->
        <aec-perf-search
          class="mt-4"
          [level]="level() + 1"
          [idPrefix]="idPrefix()"
          [mode]="mode()"
          [report]="report()!"
          [query]="query()"
          (retry)="retry.emit()"
          (unlistedShown)="unlistedShown.emit($event)"
        />

        <!-- ── Suggestions ── -->
        @if (suggestions().length > 0) {
          <div [class]="card" class="mt-4" data-perf-block="suggestions">
            <aec-perf-heading [level]="level() + 1" look="group" [headingId]="idPrefix() + '-sg-h'"
              ><span i18n="@@performance.suggest.heading">Worth a look</span></aec-perf-heading
            >
            <ol class="m-0 mt-3 grid list-none gap-3 p-0">
              @for (s of suggestions(); track $index) {
                <li
                  class="flex items-start gap-3 border-b border-(--border-default) pb-3 last:border-b-0"
                  data-suggestion
                >
                  <span class="inline-flex mt-1 text-(--text-secondary)"
                    ><aec-icon name="pen" decorative [size]="4"
                  /></span>
                  <div class="min-w-0">
                    <p class="m-0 text-t-14 text-(--text-primary)">{{ s.text }}</p>
                    @if (mode() === 'vendor') {
                      <a
                        [href]="s.href"
                        class="mt-1 inline-block rounded-mark text-t-14 font-semibold text-(--accent-primary) underline underline-offset-3 hover:text-(--accent-primary-hover)"
                        data-suggestion-link
                        >{{ s.action }}</a
                      >
                    } @else {
                      <p class="m-0 mt-1 text-t-13 text-(--text-secondary)" data-suggestion-plain>
                        {{ vendorAction(s.action) }}
                      </p>
                    }
                  </div>
                </li>
              }
            </ol>
            <p [class]="foot" i18n="@@performance.suggest.foot">
              Each one comes from the figures above. None of them changes where your listings rank,
              and we cannot promise they bring more visitors.
            </p>
          </div>
        }
      }
    </section>
  `,
})
export class PerformanceDiscovery {
  private readonly locale = inject(LOCALE_ID);

  readonly level = input.required<number>();
  readonly idPrefix = input.required<string>();
  readonly mode = input.required<PerformanceMode>();
  readonly report = input<VendorPerformanceResponse | null>(null);
  readonly loading = input(false);
  /**
   * The crawl figures from an earlier load of the same filters, kept when a later load of
   * that section failed (§5.3 "Partial failure": available sections stay, a stale one
   * shows its time and an inline retry).
   */
  readonly keptCrawls = input<{ groups: readonly CrawlGroup[]; at: string } | null>(null);
  /** The page's filters, for the Google pages table's own reads. */
  readonly query = input<PerformanceQuery>({});
  readonly retry = output<void>();
  /** The Google pages table lists the rows not on the public site, or stopped. */
  readonly unlistedShown = output<boolean>();

  protected readonly t = PERF_TABLE;
  protected readonly card = PERF_CARD;
  protected readonly foot = PERF_FOOT;
  protected readonly notice = PERF_NOTICE;
  protected readonly operatorBox = PERF_OPERATOR_BOX;
  protected readonly mark = PERF_MARK;
  protected readonly label = PERF_LABEL;
  protected readonly skeleton = PERF_SKELETON;
  protected readonly barTrack = PERF_BAR_TRACK;
  protected readonly barFill = PERF_BAR_FILL;

  /** The operator's words for hidden cells, one PENDING RULING 2026-12-15 block. */
  protected readonly floor = performanceFloorWording();
  protected readonly unnamedBot = $localize`:@@performance.other.unnamed:No crawler name`;
  protected readonly crawlsLabel = $localize`:@@performance.crawls.label:Crawl counts`;
  protected readonly otherLabel = $localize`:@@performance.other.label:The Other breakdown`;

  protected fmt(n: number): string {
    return formatCount(n, this.locale);
  }

  protected failedText(what: string): string {
    return $localize`:@@performance.failed:${what}:WHAT: did not load.`;
  }

  // ── Crawls ──

  protected readonly crawlsFailed = computed(() => {
    const c = this.report()?.crawls;
    return !!c && !('groups' in c);
  });

  protected readonly crawlGroups = computed<readonly CrawlGroup[] | null>(() => {
    const c = this.report()?.crawls;
    if (c && 'groups' in c) return c.groups;
    return this.keptCrawls()?.groups ?? null;
  });

  protected readonly crawlsFailedText = computed(() => {
    const kept = this.keptCrawls();
    if (!kept) return this.failedText(this.crawlsLabel);
    const when = formatInstant(kept.at, this.locale);
    return $localize`:@@performance.crawls.failedKept:Crawl counts did not load. Showing the figures from ${when}:WHEN:.`;
  });

  private readonly namedMax = computed(() =>
    Math.max(
      1,
      ...(this.crawlGroups() ?? []).filter((g) => g.group !== 'other').map((g) => g.count),
    ),
  );

  private readonly crawlTotal = computed(() =>
    (this.crawlGroups() ?? []).reduce((a, g) => a + g.count, 0),
  );

  protected barPct(count: number): number {
    return count === 0 ? 0 : Math.max(1.5, (100 * count) / this.namedMax());
  }

  protected groupName(group: CrawlDisplayGroup): string {
    switch (group) {
      case 'search_indexing':
        return $localize`:@@performance.crawls.group.search:Search indexing`;
      case 'ai_search_indexing':
        return $localize`:@@performance.crawls.group.aiSearch:AI search indexing`;
      case 'ai_training':
        return $localize`:@@performance.crawls.group.training:AI training`;
      case 'assistant_fetch':
        return $localize`:@@performance.crawls.group.assistant:On-demand assistant fetch`;
      default:
        return $localize`:@@performance.crawls.group.other:Other`;
    }
  }

  protected crawlerList(g: CrawlGroup): string {
    if (g.crawlers.length === 0) return $localize`:@@performance.crawls.noneRecorded:None recorded`;
    return g.crawlers.map((c) => `${c.bot_name} ${this.fmt(c.count)}`).join(', ');
  }

  /** Named crawlers against Other, at true size, once (the wireframe's "How Other is drawn"). */
  protected readonly share = computed(() => {
    const groups = this.crawlGroups();
    const total = this.crawlTotal();
    if (!groups || total === 0) return null;
    const other = groups.find((g) => g.group === 'other')?.count ?? 0;
    const named = total - other;
    const namedPct = (100 * named) / total;
    const n = this.fmt(named);
    const all = this.fmt(total);
    return {
      namedPct,
      text: $localize`:@@performance.crawls.share:${n}:NAMED: of ${all}:TOTAL: crawls came from crawlers we name. The rest came from the many we do not, and sit in "Other".`,
    };
  });

  protected otherShareText(count: number): string {
    const total = this.crawlTotal();
    const pct = total === 0 ? 0 : Math.round((100 * count) / total);
    return $localize`:@@performance.crawls.otherShare:${pct}:PCT:% of all crawls. Too large to share the bars.`;
  }

  /** Operator only. Never read in vendor mode, whatever the payload holds. */
  protected readonly otherCrawlers = computed<readonly OtherCrawler[] | null>(() => {
    if (this.mode() !== 'operator') return null;
    const o = this.report()?.other_crawlers;
    return Array.isArray(o) ? o : null;
  });

  protected readonly otherFailed = computed(() => {
    const o = this.report()?.other_crawlers;
    return this.mode() === 'operator' && !!o && !Array.isArray(o);
  });

  protected readonly otherTotal = computed(() =>
    (this.otherCrawlers() ?? []).reduce((a, o) => a + o.count, 0),
  );

  protected otherBarPct(count: number): number {
    const max = Math.max(1, ...(this.otherCrawlers() ?? []).map((o) => o.count));
    return Math.max(1.5, (100 * count) / max);
  }

  // ── Sources and countries ──

  private readonly regionNames = computed(() => {
    try {
      return new Intl.DisplayNames([this.locale], { type: 'region' });
    } catch {
      return null;
    }
  });

  private cellLabel(kind: 'sources' | 'countries', key: string): string {
    if (kind === 'sources') {
      if (key === AI_ASSISTANT_SOURCE_KEY) {
        return $localize`:@@performance.sources.ai:AI assistants`;
      }
      return key.toLowerCase() === 'direct'
        ? $localize`:@@performance.sources.direct:Direct or not recorded`
        : key;
    }
    if (key === 'unknown' || key.length !== 2) {
      return $localize`:@@performance.countries.unknown:Not recorded`;
    }
    return this.regionNames()?.of(key.toUpperCase()) ?? key;
  }

  private shownCells(kind: 'sources' | 'countries', cells: readonly FlooredCell[]): ShownCell[] {
    const operator = this.mode() === 'operator';
    const flagged = (c: FlooredCell) => c.count !== null && (c.below_floor || c.complementary);
    // Vendor mode never shows a flagged cell's number, even if a payload carried one.
    const seen = (c: FlooredCell): number | null =>
      c.count === null || (!operator && flagged(c)) ? null : c.count;
    const visibleMax = Math.max(1, ...cells.filter((c) => !flagged(c)).map((c) => seen(c) ?? 0));
    const words = this.floor;
    return cells.map((c) => {
      const count = seen(c);
      const marked = operator && c.count !== null && flagged(c);
      return {
        key: c.key,
        label: this.cellLabel(kind, c.key),
        count: count === null ? null : this.fmt(count),
        hiddenText: count === null ? words.hiddenCell : null,
        marker: marked ? words.marker : null,
        markerReason: marked ? (c.complementary ? words.reasonProtects : words.reasonBelow) : null,
        bar: count !== null && !flagged(c) ? (100 * count) / visibleMax : null,
      };
    });
  }

  /** Vendor mode: whether any table hides a cell, for the one footnote that explains it. */
  protected readonly anyHidden = computed(() =>
    this.breakdowns().some((b) => b.cells.some((c) => c.hiddenText !== null)),
  );

  protected readonly breakdowns = computed(() => {
    const r = this.report();
    const make = (
      key: 'sources' | 'countries',
      title: string,
      column: string,
      countLabel: string,
      b: FlooredBreakdown | undefined,
    ) => {
      const base = {
        key,
        title,
        column,
        countLabel,
        cells: [] as ShownCell[],
        total: null as string | null,
        rows: 0,
        withheldFromVendor: false,
        cause: null as WithheldCause | null,
      };
      if (!b) return { ...base, state: 'none' as const };
      if ('unavailable' in b) {
        if (b.unavailable === 'failed') return { ...base, state: 'failed' as const };
        return {
          ...base,
          state: b.rows === 0 ? ('none' as const) : ('small' as const),
          rows: b.rows,
          cause: b.cause,
        };
      }
      if (b.cells.length === 0) return { ...base, state: 'none' as const };
      return {
        ...base,
        state: 'cells' as const,
        cells: this.shownCells(key, b.cells),
        // No total beside floored cells in the vendor view (§2.4), whatever the payload holds.
        total: this.mode() === 'operator' && b.total !== undefined ? this.fmt(b.total) : null,
        // Operator only: the vendor sees this table withheld, and why.
        withheldFromVendor: this.mode() === 'operator' && b.small_sample === true,
        cause: b.withheld_cause ?? null,
      };
    };
    return [
      make(
        'sources',
        $localize`:@@performance.sources.title:Claimed source`,
        $localize`:@@performance.sources.col.source:Source`,
        $localize`:@@performance.sources.col.arrivals:Arrivals`,
        r?.sources,
      ),
      make(
        'countries',
        $localize`:@@performance.countries.title:Country`,
        $localize`:@@performance.countries.col:Country`,
        $localize`:@@performance.countries.col.views:Views`,
        r?.countries,
      ),
    ];
  });

  /**
   * One message per cause (ruled 2026-12-16). Only "too few views" says more views would
   * show the table. A table withheld to protect small groups never says so: more views in
   * the period would not necessarily show it.
   */
  protected withheldText(cause: WithheldCause | null, rows: number): string {
    if (cause === 'protects_small_groups') {
      return $localize`:@@performance.sources.withheldGroups:Withheld to protect small groups. Any table we could show here would let a small count be worked out.`;
    }
    const n = this.fmt(rows);
    return $localize`:@@performance.sources.tooFewViews:Too few views in this period to break down. Breakdowns show once a period has ${SMALL_SAMPLE_VIEWS}:MIN: or more views. This one has ${n}:ROWS:.`;
  }

  // ── Suggestions ──

  protected readonly suggestions = computed(() =>
    (this.report()?.suggestions ?? [])
      .slice(0, MAX_SUGGESTIONS)
      .map((s) => ({ ...this.suggestionText(s), href: s.href })),
  );

  protected vendorAction(action: string): string {
    return $localize`:@@performance.suggest.vendorAction:Vendor action: ${action}:ACTION:`;
  }

  private pairName(products: readonly [PerformanceProductRef, PerformanceProductRef]): string {
    const own = new Set(this.report()?.scope.products.map((p) => p.id) ?? []);
    const [a, b] =
      own.has(products[1].id) && !own.has(products[0].id) ? [products[1], products[0]] : products;
    return $localize`:@@performance.suggest.pair:${a.name}:A: and ${b.name}:B:`;
  }

  private suggestionText(s: PerformanceSuggestion): { text: string; action: string } {
    switch (s.kind) {
      case 'unconfirmed_flows': {
        const pair = this.pairName(s.products);
        const views = this.fmt(s.views);
        return {
          text: $localize`:@@performance.suggest.flows:${pair}:PAIR: had ${views}:VIEWS: views. You have not confirmed ${s.unconfirmed}:N: of its data flows.`,
          action: $localize`:@@performance.suggest.flowsAction:Review the data flows`,
        };
      }
      case 'missing_docs_link': {
        const pair = this.pairName(s.products);
        return {
          text: s.via
            ? $localize`:@@performance.suggest.docsVia:${pair}:PAIR: connects through ${s.via.name}:VIA:, and your side of it has no docs link.`
            : s.outbound_clicks === null && s.views !== undefined
              ? $localize`:@@performance.suggest.docsViews:${pair}:PAIR: had ${this.fmt(s.views)}:VIEWS: views, and your side of it has no docs link.`
              : $localize`:@@performance.suggest.docs:${pair}:PAIR: has outbound clicks, and your side of it has no docs link.`,
          action: $localize`:@@performance.suggest.docsAction:Add a docs link`,
        };
      }
      default: {
        const views = this.fmt(s.views);
        return {
          text: $localize`:@@performance.suggest.usefulness:${s.product.name}:PRODUCT: had ${views}:VIEWS: views. Its "How teams use it" field is empty.`,
          action: $localize`:@@performance.suggest.usefulnessActionTab:Fill in "How teams use it"`,
        };
      }
    }
  }
}
