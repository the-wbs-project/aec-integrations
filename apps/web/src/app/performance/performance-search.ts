import { Component, LOCALE_ID, computed, inject, input, output, signal } from '@angular/core';

import type {
  SearchEngineData,
  SearchPhraseWindow,
  VendorPerformanceResponse,
} from '@aeci/shared/api/vendor-performance';
import { SEARCH_CONSOLE_STALE_DAYS } from '@aeci/shared/api/vendor-performance-rules';

import type { StackedBarPoint } from '../admin/charts/chart-geometry';
import { StackedBarChart } from '../admin/charts/stacked-bar-chart';
import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import { PerformanceChangeCell } from './performance-change-cell';
import {
  PERF_CARD,
  PERF_DESC,
  PERF_FIGURE,
  PERF_FOOT,
  PERF_LABEL,
  PERF_NOTICE,
  PERF_OPERATOR_BOX,
  PERF_SEG,
  PERF_TABLE,
} from './performance-classes';
import {
  changeOf,
  formatCount,
  formatDay,
  formatInstant,
  formatPercent,
  formatPosition,
} from './performance-format';
import { PerformanceHeading } from './performance-heading';
import { PerformanceSearchPagesTable } from './performance-search-pages-table';
import type { PerformanceQuery } from './performance-source';

type SearchMeasure = 'impressions' | 'clicks';

/**
 * The search engines block of §5.2 item 6 (AECI-940): Google's figures for the vendor's
 * pages, then Bing, each on its own and never added together.
 *
 * States: not connected, failed, connected with figures, connected with nothing shown,
 * stale, and a window that is only partly stored. A day with no figure is an outlined
 * gap in the chart, never a zero. Days Google has not reported yet are normal, so they
 * get a quiet sentence. A day whose collection did not finish is hatched and gets a
 * notice, because it is a fault of ours.
 *
 * The top phrases are operator only (ruling X). In vendor mode they never render, even
 * if a payload carried them, and the vendor reader never sends them.
 */
@Component({
  selector: 'aec-perf-search',
  imports: [
    AecButton,
    AecIcon,
    PerformanceChangeCell,
    PerformanceHeading,
    PerformanceSearchPagesTable,
    StackedBarChart,
  ],
  host: { class: 'block' },
  template: `
    <div [class]="card" data-perf-block="search" [attr.data-perf-search]="state()">
      <aec-perf-heading [level]="level()" look="group" [headingId]="idPrefix() + '-sc-h'"
        ><span i18n="@@performance.search.heading">Search engines</span></aec-perf-heading
      >
      <p [class]="desc" i18n="@@performance.search.desc">
        How often your pages appeared in search results, and how often people clicked through.
        Google and Bing are shown apart, never added together.
      </p>

      <section class="mt-5" [attr.aria-labelledby]="idPrefix() + '-eng-google'">
        <aec-perf-heading
          [level]="level() + 1"
          look="block"
          [headingId]="idPrefix() + '-eng-google'"
          ><span i18n="@@performance.search.google">Google</span></aec-perf-heading
        >
        @if (state() === 'off') {
          <p class="m-0 mt-2 max-w-measure text-t-14 text-(--text-primary)">
            <strong i18n="@@performance.search.googleOffLead">Not connected yet.</strong>&ngsp;
            <span i18n="@@performance.search.googleOff"
              >No figures have been collected from Google Search Console. Nothing for you to do: AEC
              Integrations connects it for every listing.</span
            >
          </p>
        } @else if (state() === 'failed') {
          <div
            class="mt-2 flex flex-wrap items-center gap-3"
            role="alert"
            data-perf-failed="search"
          >
            <p
              class="m-0 text-t-14 font-semibold text-(--text-primary)"
              i18n="@@performance.search.googleFailed"
            >
              Google figures did not load.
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
        } @else if (google(); as g) {
          @if (g.stale) {
            <p [class]="notice" class="mt-3 flex items-start gap-2" data-perf-search-stale>
              <span class="mt-0.5 inline-flex"><aec-icon name="clock" decorative [size]="4" /></span
              >&ngsp;
              <span>{{ staleText() }}</span>
            </p>
          }
          @if (gapText(); as gap) {
            <p [class]="notice" class="mt-3" data-perf-search-gap>{{ gap }}</p>
          }

          @if (g.totals; as now) {
            <dl
              class="m-0 mt-4 grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4"
              data-perf-search-totals
            >
              <div class="min-w-0">
                <dt [class]="label" i18n="@@performance.search.clicks">Clicks from results</dt>
                <dd class="m-0">
                  <span class="block" [class]="figure">{{ fmt(now.clicks) }}</span>
                  @if (g.previous; as before) {
                    <aec-perf-change
                      class="mt-1 text-t-13"
                      [change]="change(now.clicks, before.clicks)"
                      [previous]="before.clicks"
                    />
                  }
                </dd>
              </div>
              <div class="min-w-0">
                <dt [class]="label" i18n="@@performance.search.shown">Shown in results</dt>
                <dd class="m-0">
                  <span class="block" [class]="figure">{{ fmt(now.impressions) }}</span>
                  @if (g.previous; as before) {
                    <aec-perf-change
                      class="mt-1 text-t-13"
                      [change]="change(now.impressions, before.impressions)"
                      [previous]="before.impressions"
                    />
                  }
                </dd>
              </div>
              @if (now.impressions > 0) {
                <div class="min-w-0">
                  <dt [class]="label" i18n="@@performance.search.rate">Click rate</dt>
                  <dd class="m-0">
                    <span class="block" [class]="figure">{{ rate(now.ctr) }}</span>
                    @if (g.previous; as before) {
                      <span class="mt-1 block text-t-13 text-(--text-secondary)">{{
                        previousText(rate(before.ctr))
                      }}</span>
                    }
                  </dd>
                </div>
                <div class="min-w-0">
                  <dt [class]="label" i18n="@@performance.search.position">Average position</dt>
                  <dd class="m-0">
                    <span class="block" [class]="figure">{{ position(now.position) }}</span>
                    @if (g.previous; as before) {
                      <span class="mt-1 block text-t-13 text-(--text-secondary)">{{
                        previousText(position(before.position))
                      }}</span>
                    }
                  </dd>
                </div>
              }
            </dl>
          }
          <p class="m-0 mt-4 max-w-measure text-t-13 text-(--text-secondary)" data-perf-coverage>
            {{ coverageText() }}
          </p>

          @if (g.totals && g.totals.impressions === 0) {
            <p
              class="m-0 mt-4 max-w-measure text-t-14 text-(--text-primary)"
              data-perf-search-empty
              i18n="@@performance.search.nothingShown"
            >
              Google did not show any of your pages on the days collected. That is a measured zero.
              New pages often take weeks to appear.
            </p>
          } @else if (g.totals) {
            <div class="mt-5 flex flex-wrap items-start justify-between gap-3" data-perf-noprint>
              <div
                role="group"
                i18n-aria-label="@@performance.search.measureGroup"
                aria-label="Search measure"
                [class]="seg.seg"
              >
                @for (m of measures; track m.key) {
                  <button
                    type="button"
                    [class]="seg.option"
                    [attr.aria-pressed]="measure() === m.key"
                    (click)="measure.set(m.key)"
                    [attr.data-search-measure]="m.key"
                  >
                    @if (measure() === m.key) {
                      <aec-icon name="check" decorative [size]="4" />
                    }
                    {{ m.label }}
                  </button>
                }
              </div>
              <button
                aecButton
                variant="secondary"
                compact
                type="button"
                [attr.aria-pressed]="asTable()"
                (click)="asTable.set(!asTable())"
                data-search-as-table
              >
                <span i18n="@@performance.activity.asTable">Show as table</span>
              </button>
            </div>
            @if (asTable()) {
              <div
                [class]="t.region"
                class="mt-4 max-h-96 overflow-y-auto"
                role="region"
                [attr.aria-labelledby]="idPrefix() + '-sd-cap'"
                tabindex="0"
              >
                <table [class]="t.table" data-search-day-table>
                  <caption
                    [id]="idPrefix() + '-sd-cap'"
                    [class]="t.caption"
                    i18n="@@performance.search.dayCaption"
                  >
                    Google figures per day
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col" [class]="t.head" i18n="@@performance.activity.col.day">
                        Day
                      </th>
                      <th scope="col" [class]="t.headNum" i18n="@@performance.search.col.clicks">
                        Clicks
                      </th>
                      <th scope="col" [class]="t.headNum" i18n="@@performance.search.col.shown">
                        Shown
                      </th>
                      <th scope="col" [class]="t.headNum" i18n="@@performance.search.col.rate">
                        Click rate
                      </th>
                      <th scope="col" [class]="t.headNum" i18n="@@performance.search.col.position">
                        Position
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (d of dayRows(); track d.day) {
                      <tr>
                        <th scope="row" [class]="t.cell">{{ d.label }}</th>
                        @if (d.gap) {
                          <td colspan="4" [class]="t.num" class="text-(--text-secondary)">
                            {{ d.gap }}
                          </td>
                        } @else {
                          <td [class]="t.num">{{ d.clicks }}</td>
                          <td [class]="t.num">{{ d.shown }}</td>
                          <td [class]="t.num">{{ d.rate }}</td>
                          <td [class]="t.num">{{ d.position }}</td>
                        }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else {
              <aec-stacked-bar-chart
                class="mt-4"
                heightClass="h-48"
                [points]="points()"
                [seriesLabels]="[measureLabel()]"
                [seriesFills]="['var(--accent-primary)']"
                [label]="chartLabel()"
                [emptyLabel]="noFigure"
                [notMeasuredLabel]="noFigure"
                [degradedLabel]="missingLabel"
              />
            }

            <aec-perf-search-pages-table
              class="mt-6"
              [level]="level() + 2"
              [idPrefix]="idPrefix()"
              [page]="g.pages"
              [query]="query()"
              [mode]="mode()"
              (unlistedShown)="unlistedShown.emit($event)"
            />
          }

          @if (mode() === 'operator' && g.phrases; as phrases) {
            <div [class]="operatorBox" class="mt-5" data-perf-operator-only="phrases">
              <p class="m-0 flex items-start gap-2 text-t-14 text-(--text-primary)">
                <span class="mt-0.5 inline-flex"><aec-icon name="eye" decorative [size]="4" /></span
                >&ngsp;
                <span class="max-w-measure"
                  ><strong i18n="@@performance.operatorOnly">Operator only.</strong>&ngsp;
                  <span i18n="@@performance.search.phrasesLead"
                    >Top search phrases for these pages. The vendor sees none of them, here or in
                    the CSV.</span
                  ></span
                >
              </p>
              @if ('unavailable' in phrases) {
                <p
                  class="m-0 mt-3 text-t-14 font-semibold"
                  role="alert"
                  i18n="@@performance.search.phrasesFailed"
                >
                  Search phrases did not load.
                </p>
              } @else if (phrases.windows.length === 0) {
                <p
                  class="m-0 mt-3 text-t-14 text-(--text-secondary)"
                  i18n="@@performance.search.phrasesNone"
                >
                  No 28-day window that touches this period is collected yet.
                </p>
              } @else {
                <p
                  class="m-0 mt-2 max-w-measure text-t-13 text-(--text-secondary)"
                  i18n="@@performance.search.phrasesWindows"
                >
                  Phrases are collected over 28-day windows, not per day. A new window starts each
                  week, so windows overlap and never add up.
                </p>
                <div
                  role="group"
                  i18n-aria-label="@@performance.search.windowGroup"
                  aria-label="28-day window"
                  [class]="seg.seg"
                  class="mt-3"
                  data-perf-noprint
                >
                  @for (w of phrases.windows; track w.to; let i = $index) {
                    <button
                      type="button"
                      [class]="seg.option"
                      [attr.aria-pressed]="windowIndex() === i"
                      (click)="chosenWindow.set(i)"
                      data-phrase-window
                    >
                      @if (windowIndex() === i) {
                        <aec-icon name="check" decorative [size]="4" />
                      }
                      {{ windowLabel(w) }}
                    </button>
                  }
                </div>
                @if (phraseWindow(); as w) {
                  <div
                    [class]="t.region"
                    class="mt-3"
                    role="region"
                    [attr.aria-labelledby]="idPrefix() + '-ph-cap'"
                    tabindex="0"
                  >
                    <table [class]="t.table" class="min-w-[36rem]">
                      <caption
                        [id]="idPrefix() + '-ph-cap'"
                        class="pb-2 text-start text-t-14 font-semibold text-(--text-primary)"
                        i18n="@@performance.search.phrasesCaption"
                      >
                        Top phrases, 28 days
                        {{
                          windowLabel(w)
                        }}
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col" [class]="t.head" i18n="@@performance.search.col.phrase">
                            Phrase
                          </th>
                          <th
                            scope="col"
                            [class]="t.headNum"
                            i18n="@@performance.search.col.clicks"
                          >
                            Clicks
                          </th>
                          <th scope="col" [class]="t.headNum" i18n="@@performance.search.col.shown">
                            Shown
                          </th>
                          <th
                            scope="col"
                            [class]="t.headNum"
                            i18n="@@performance.search.col.position"
                          >
                            Position
                          </th>
                          <th scope="col" [class]="t.headNum" i18n="@@performance.search.col.pages">
                            Pages
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        @for (p of w.phrases; track p.query) {
                          <tr>
                            <th scope="row" [class]="t.rowHead" class="font-normal wrap-anywhere">
                              {{ p.query }}
                            </th>
                            <td [class]="t.num">{{ fmt(p.clicks) }}</td>
                            <td [class]="t.num">{{ fmt(p.impressions) }}</td>
                            <td [class]="t.num">{{ position(p.position) }}</td>
                            <td [class]="t.num">{{ fmt(p.pages) }}</td>
                          </tr>
                        } @empty {
                          <tr>
                            <td
                              colspan="5"
                              [class]="t.cell"
                              class="text-(--text-secondary)"
                              i18n="@@performance.search.phrasesEmpty"
                            >
                              Google named no phrase for these pages in this window.
                            </td>
                          </tr>
                        }
                      </tbody>
                    </table>
                  </div>
                }
                <p [class]="foot" i18n="@@performance.search.phrasesFoot">
                  Google leaves out rare phrases, and we keep the top 10 per page, so these figures
                  can be lower than the page totals.
                </p>
              }
            </div>
          }
        }
      </section>

      <section
        class="mt-6 border-t border-(--border-default) pt-5"
        [attr.aria-labelledby]="idPrefix() + '-eng-bing'"
        data-perf-search-bing
      >
        <aec-perf-heading [level]="level() + 1" look="block" [headingId]="idPrefix() + '-eng-bing'"
          ><span i18n="@@performance.search.bing">Bing</span></aec-perf-heading
        >
        <p class="m-0 mt-2 max-w-measure text-t-14 text-(--text-primary)">
          <strong i18n="@@performance.search.bingOffLead">Not connected yet.</strong>&ngsp;
          <span i18n="@@performance.search.bingOff"
            >We do not collect figures from Bing Webmaster Tools yet, for any listing.</span
          >
        </p>
      </section>
    </div>
  `,
})
export class PerformanceSearch {
  private readonly locale = inject(LOCALE_ID);

  readonly level = input.required<number>();
  readonly idPrefix = input.required<string>();
  readonly mode = input.required<'operator' | 'vendor'>();
  readonly report = input.required<VendorPerformanceResponse>();
  readonly query = input.required<PerformanceQuery>();
  readonly retry = output<void>();
  readonly unlistedShown = output<boolean>();

  protected readonly t = PERF_TABLE;
  protected readonly seg = PERF_SEG;
  protected readonly card = PERF_CARD;
  protected readonly desc = PERF_DESC;
  protected readonly foot = PERF_FOOT;
  protected readonly figure = PERF_FIGURE;
  protected readonly label = PERF_LABEL;
  protected readonly notice = PERF_NOTICE;
  protected readonly operatorBox = PERF_OPERATOR_BOX;

  protected readonly measure = signal<SearchMeasure>('impressions');
  protected readonly asTable = signal(false);
  protected readonly chosenWindow = signal(0);

  protected readonly measures: readonly { key: SearchMeasure; label: string }[] = [
    { key: 'impressions', label: $localize`:@@performance.search.shown:Shown in results` },
    { key: 'clicks', label: $localize`:@@performance.search.clicks:Clicks from results` },
  ];
  protected readonly noFigure = $localize`:@@performance.search.noFigure:No figure`;
  protected readonly missingLabel = $localize`:@@performance.search.missingDay:Not collected`;

  protected readonly google = computed<SearchEngineData | null>(() => {
    const g = this.report().search.google;
    return 'unavailable' in g ? null : g;
  });

  protected readonly state = computed<'off' | 'failed' | 'on'>(() => {
    const g = this.report().search.google;
    if (!('unavailable' in g)) return 'on';
    return g.unavailable === 'failed' ? 'failed' : 'off';
  });

  protected fmt(n: number): string {
    return formatCount(n, this.locale);
  }

  protected rate(ctr: number | null): string {
    return ctr === null ? this.notReported : formatPercent(ctr, this.locale);
  }

  protected position(position: number | null): string {
    return position === null ? this.notReported : formatPosition(position, this.locale);
  }

  private readonly notReported = $localize`:@@performance.search.noPosition:Not reported`;

  protected change(now: number, before: number) {
    return changeOf(now, before);
  }

  protected previousText(value: string): string {
    return $localize`:@@performance.search.previousValue:Previous period: ${value}:VALUE:`;
  }

  // ── Coverage ──

  protected readonly staleText = computed(() => {
    const g = this.google();
    if (!g) return '';
    const when = formatInstant(g.last_pulled_at, this.locale);
    const through = formatDay(g.coverage.newest_day, this.locale, true);
    return $localize`:@@performance.search.staleDays:Google data is out of date. We last collected it on ${when}:WHEN:, more than ${SEARCH_CONSOLE_STALE_DAYS}:DAYS: days ago. The figures stop on ${through}:THROUGH:.`;
  });

  /** A real gap: days we should hold and do not, or days Google's answer was cut. */
  protected readonly gapText = computed(() => {
    const c = this.google()?.coverage;
    if (!c) return null;
    const parts: string[] = [];
    if (c.days_missing === 1) {
      parts.push(
        $localize`:@@performance.search.missing.one:1 day in this period was not collected. It is a gap, not a zero, and the totals leave it out.`,
      );
    } else if (c.days_missing > 1) {
      parts.push(
        $localize`:@@performance.search.missing.many:${c.days_missing}:DAYS: days in this period were not collected. They are gaps, not zeros, and the totals leave them out.`,
      );
    }
    if (c.days_truncated > 0) {
      parts.push(
        $localize`:@@performance.search.truncated:Google's answer was cut at its row limit on some days (${c.days_truncated}:DAYS:), so those figures are a floor.`,
      );
    }
    return parts.length > 0 ? parts.join(' ') : null;
  });

  /** The quiet line: what the figures cover, and why the newest days have none. */
  protected readonly coverageText = computed(() => {
    const g = this.google();
    if (!g) return '';
    const c = g.coverage;
    const days = this.report().window.days;
    const pulled = formatDay(g.last_pulled_at.slice(0, 10), this.locale, true);
    const parts: string[] = [];
    if (c.days_stored === 0) {
      parts.push(
        $localize`:@@performance.search.noneStored:No day of this period is collected yet, so there are no figures to show.`,
      );
    } else {
      parts.push(
        $localize`:@@performance.search.covers:These figures cover ${c.days_stored}:STORED: of the ${days}:DAYS: days in this period.`,
      );
    }
    if (c.days_waiting > 0 && !g.stale) {
      parts.push(
        c.days_waiting === 1
          ? $localize`:@@performance.search.waiting.one:The newest day is not in yet. Google reports a day 2 to 3 days later, and we collect once a week.`
          : $localize`:@@performance.search.waiting.many:The newest ${c.days_waiting}:DAYS: days are not in yet. Google reports a day 2 to 3 days later, and we collect once a week.`,
      );
    }
    if (c.days_before_collection > 0) {
      const from = formatDay(c.stored_from, this.locale, true);
      parts.push(
        $localize`:@@performance.search.before:Figures start on ${from}:FROM:. Days before that are missing, not zero.`,
      );
    }
    if (c.days_stored > 0 && g.previous === null) {
      parts.push(
        $localize`:@@performance.search.notCompared:There is no comparison, because it needs every day of this period and the one before.`,
      );
    }
    if (!g.stale) {
      parts.push($localize`:@@performance.search.lastCollected:Last collected ${pulled}:WHEN:.`);
    }
    return parts.join(' ');
  });

  // ── Chart ──

  protected readonly measureLabel = computed(
    () => this.measures.find((m) => m.key === this.measure())!.label,
  );

  protected readonly points = computed<StackedBarPoint[]>(() => {
    const measure = this.measure();
    return (this.google()?.series ?? []).map((d) => {
      const gap = 'unavailable' in d;
      return {
        label: formatDay(d.day, this.locale),
        segments: [gap ? 0 : d[measure]],
        notMeasured: gap,
        degraded: gap && d.reason === 'missing',
      };
    });
  });

  protected readonly chartLabel = computed(() => {
    const w = this.report().window;
    const from = formatDay(w.from, this.locale);
    const to = formatDay(w.to, this.locale, true);
    return $localize`:@@performance.search.chartLabel:Google, ${this.measureLabel()}:MEASURE: per day, ${from}:FROM: to ${to}:TO:`;
  });

  protected readonly dayRows = computed(() =>
    (this.google()?.series ?? []).map((d) => {
      const label = formatDay(d.day, this.locale, true);
      if ('unavailable' in d) {
        return { day: d.day, label, gap: this.gapLabel(d.reason) };
      }
      return {
        day: d.day,
        label,
        gap: null,
        clicks: this.fmt(d.clicks),
        shown: this.fmt(d.impressions),
        rate: d.ctr === null ? '' : this.rate(d.ctr),
        position: d.impressions === 0 ? '' : this.position(d.position),
      };
    }),
  );

  private gapLabel(reason: 'waiting' | 'missing' | 'before_collection'): string {
    switch (reason) {
      case 'waiting':
        return $localize`:@@performance.search.day.waiting:Not in yet`;
      case 'missing':
        return this.missingLabel;
      case 'before_collection':
        return $localize`:@@performance.search.day.before:Before collection started`;
    }
  }

  // ── Phrases, operator only ──

  private readonly windows = computed<readonly SearchPhraseWindow[]>(() => {
    const p = this.mode() === 'operator' ? this.google()?.phrases : undefined;
    return p && 'windows' in p ? p.windows : [];
  });
  /** The chosen window, or the newest when a new report holds fewer. */
  protected readonly windowIndex = computed(() =>
    this.chosenWindow() < this.windows().length ? this.chosenWindow() : 0,
  );
  protected readonly phraseWindow = computed(() => this.windows()[this.windowIndex()] ?? null);

  protected windowLabel(w: SearchPhraseWindow): string {
    const from = formatDay(w.from, this.locale);
    const to = formatDay(w.to, this.locale);
    return $localize`:@@performance.search.windowRange:${from}:FROM: to ${to}:TO:`;
  }
}
