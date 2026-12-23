import { Component, LOCALE_ID, computed, inject, input, signal } from '@angular/core';

import type {
  PerformanceSeriesEntry,
  VendorPerformanceResponse,
} from '@aeci/shared/api/vendor-performance';

import { StackedBarChart } from '../admin/charts/stacked-bar-chart';
import type { StackedBarPoint } from '../admin/charts/chart-geometry';
import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import { PERF_CARD, PERF_DESC, PERF_SEG, PERF_SKELETON, PERF_TABLE } from './performance-classes';
import { countOf, formatCount, formatDay } from './performance-format';
import { PerformanceHeading } from './performance-heading';

export type PerformanceMetric =
  | 'profile_views'
  | 'product_views'
  | 'pair_views'
  | 'outbound_clicks';

function valueOf(
  entry: PerformanceSeriesEntry | undefined,
  metric: PerformanceMetric,
): number | null {
  if (!entry || 'unavailable' in entry) return null;
  return entry[metric];
}

/**
 * §5.2 item 3, activity over time (AECI-941). One metric at a time, with the previous
 * period's count for the same day number as a grey tick on the same axis. No dual axes.
 * A day the report could not measure is an outlined gap, never a zero, and a degraded day
 * is hatched (§2.3 rule 7). "Show as table" swaps in the same figures as a table.
 *
 * Draws with `admin/charts/stacked-bar-chart.ts`, one series, in Forest: the brand
 * primary, not one of the admin-only series hues (`DESIGN.md` "Data visualization"),
 * because the vendor mount will carry this chart outside `/admin`.
 */
@Component({
  selector: 'aec-perf-activity',
  imports: [AecButton, AecIcon, PerformanceHeading, StackedBarChart],
  host: { class: 'block' },
  template: `
    <section [attr.aria-labelledby]="idPrefix() + '-s3-h'" data-perf-section="activity">
      <aec-perf-heading [level]="level()" [headingId]="idPrefix() + '-s3-h'"
        ><span i18n="@@performance.activity.heading">Activity over time</span></aec-perf-heading
      >
      <p [class]="desc" i18n="@@performance.activity.desc">
        One measure at a time. The grey mark on each day is the previous period's count for the same
        day, on the same scale. A day we could not measure is a gap, never a zero.
      </p>
      <div [class]="card" class="mt-4">
        <div class="flex flex-wrap items-start justify-between gap-3" data-perf-noprint>
          <div
            role="group"
            i18n-aria-label="@@performance.activity.metricGroup"
            aria-label="Measure"
            [class]="seg.seg"
          >
            @for (m of metrics(); track m.key) {
              <button
                type="button"
                [class]="seg.option"
                class="aria-disabled:cursor-not-allowed aria-disabled:text-(--text-secondary) aria-disabled:hover:bg-transparent"
                [attr.aria-pressed]="m.disabled ? null : metric() === m.key"
                [attr.aria-disabled]="m.disabled ? 'true' : null"
                [attr.aria-describedby]="
                  m.disabled ? idPrefix() + '-metric-' + m.key + '-why' : null
                "
                (click)="pick(m.key, m.disabled)"
                [attr.data-metric-button]="m.key"
              >
                @if (!m.disabled && metric() === m.key) {
                  <aec-icon name="check" decorative [size]="4" />
                }
                {{ m.label }}
              </button>
            }
          </div>
          @for (m of metrics(); track m.key) {
            @if (m.disabled) {
              <span class="sr-only" [id]="idPrefix() + '-metric-' + m.key + '-why'">{{
                m.why
              }}</span>
            }
          }
          <button
            aecButton
            variant="secondary"
            compact
            type="button"
            [attr.aria-pressed]="asTable()"
            (click)="asTable.set(!asTable())"
            data-perf-as-table
            i18n="@@performance.activity.asTable"
          >
            Show as table
          </button>
        </div>

        @if (loading() || !report()) {
          <span [class]="skeleton" class="mt-5 h-60 w-full" aria-hidden="true"></span>
        } @else {
          <p class="m-0 mt-4 text-t-14 text-(--text-primary)" data-perf-total-line>
            {{ totalLine() }}
          </p>
          @if (asTable()) {
            <div
              [class]="t.region"
              class="mt-4 max-h-96 overflow-y-auto"
              role="region"
              [attr.aria-labelledby]="idPrefix() + '-ct-cap'"
              tabindex="0"
              data-perf-chart-table
            >
              <table [class]="t.table">
                <caption [id]="idPrefix() + '-ct-cap'" [class]="t.caption">
                  {{
                    chartLabel()
                  }}
                </caption>
                <thead>
                  <tr>
                    <th scope="col" [class]="t.head" i18n="@@performance.activity.col.day">Day</th>
                    <th scope="col" [class]="t.headNum" i18n="@@performance.activity.col.now">
                      This period
                    </th>
                    <th scope="col" [class]="t.headNum" i18n="@@performance.activity.col.prev">
                      Previous period, same day number
                    </th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of tableRows(); track row.day) {
                    <tr>
                      <th scope="row" [class]="t.cell">{{ row.label }}</th>
                      <td [class]="t.num">{{ row.now }}</td>
                      <td [class]="t.num">{{ row.prev }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          } @else {
            <aec-stacked-bar-chart
              class="mt-4"
              heightClass="h-60"
              [points]="points()"
              [seriesLabels]="[seriesLabel()]"
              [seriesFills]="['var(--accent-primary)']"
              [label]="chartLabel()"
              [emptyLabel]="emptyLabel"
              [notMeasuredLabel]="notMeasuredLabel"
              [degradedLabel]="degradedLabel"
              [comparison]="comparison()"
              [comparisonLabel]="comparisonLabel()"
            />
          }
        }
      </div>
    </section>
  `,
})
export class PerformanceActivity {
  private readonly locale = inject(LOCALE_ID);

  readonly level = input.required<number>();
  readonly idPrefix = input.required<string>();
  readonly report = input<VendorPerformanceResponse | null>(null);
  readonly loading = input(false);
  /** The window spans a classifier change: no comparison is drawn across it (§2.3 rule 10). */
  readonly seam = input(false);

  protected readonly t = PERF_TABLE;
  protected readonly seg = PERF_SEG;
  protected readonly card = PERF_CARD;
  protected readonly desc = PERF_DESC;
  protected readonly skeleton = PERF_SKELETON;

  protected readonly asTable = signal(false);
  private readonly chosen = signal<PerformanceMetric>('product_views');

  protected readonly notMeasuredLabel = $localize`:@@performance.activity.notMeasured:Not measured`;
  protected readonly degradedLabel = $localize`:@@performance.activity.degraded:Not fully measured`;
  protected readonly emptyLabel = $localize`:@@performance.activity.empty:No day in this period was measured.`;

  private readonly labels: Record<PerformanceMetric, string> = {
    profile_views: $localize`:@@performance.metric.profile:Company profile views`,
    product_views: $localize`:@@performance.metric.product:Product page views`,
    pair_views: $localize`:@@performance.metric.pair:Integration page views`,
    outbound_clicks: $localize`:@@performance.metric.clicks:Outbound clicks to you`,
  };

  /** The measure inside a sentence ("71 product page views in this period"). */
  private readonly nouns: Record<PerformanceMetric, string> = {
    profile_views: $localize`:@@performance.noun.profile:company profile views`,
    product_views: $localize`:@@performance.noun.product:product page views`,
    pair_views: $localize`:@@performance.noun.pair:integration page views`,
    outbound_clicks: $localize`:@@performance.noun.clicks:outbound clicks to you`,
  };

  protected readonly metrics = computed(() => {
    const r = this.report();
    const picked = r?.scope.product != null;
    const clicks = r ? r.measurement.outbound_clicks === 'available' : true;
    return (Object.keys(this.labels) as PerformanceMetric[]).map((key) => {
      const disabled =
        (key === 'profile_views' && picked) || (key === 'outbound_clicks' && !clicks);
      return {
        key,
        label: this.labels[key],
        disabled,
        why:
          key === 'profile_views'
            ? $localize`:@@performance.activity.profileNa:Not applicable while one product is picked.`
            : $localize`:@@performance.activity.clicksNa:Outbound clicks are not available yet.`,
      };
    });
  });

  /** The chosen measure, or product page views when the chosen one is not available now. */
  protected readonly metric = computed<PerformanceMetric>(() => {
    const m = this.chosen();
    return this.metrics().find((x) => x.key === m)?.disabled ? 'product_views' : m;
  });

  protected readonly seriesLabel = computed(() => this.labels[this.metric()]);

  protected pick(key: PerformanceMetric, disabled: boolean): void {
    if (!disabled) this.chosen.set(key);
  }

  private dayLabel(day: string): string {
    return formatDay(day, this.locale);
  }

  protected readonly points = computed<StackedBarPoint[]>(() => {
    const r = this.report();
    if (!r) return [];
    const metric = this.metric();
    const claimed = r.measurement.claimed_at;
    const seamNote = r.notes.find((n) => n.code === 'classification_version_seam');
    const seamDay = seamNote ? String(seamNote.params?.['changed_on'] ?? '') : '';
    const claimText = $localize`:@@performance.activity.claimed:You claimed this listing`;
    const seamText = $localize`:@@performance.activity.seam:How we filter automation changed`;
    return r.series.map((entry) => {
      const value = valueOf(entry, metric);
      const boundary: string[] = [];
      if (claimed && entry.day === claimed && claimed > r.window.from) boundary.push(claimText);
      if (seamDay && entry.day === seamDay) boundary.push(seamText);
      return {
        label: this.dayLabel(entry.day),
        segments: [value ?? 0],
        notMeasured: value === null,
        degraded: 'unavailable' in entry && entry.reason === 'degraded',
        ...(boundary.length > 0 ? { boundaryBefore: boundary } : {}),
      };
    });
  });

  /** The previous period's value per day; null where it was not measured or not comparable. */
  protected readonly comparison = computed<(number | null)[] | null>(() => {
    const r = this.report();
    if (!r || this.seam()) return null;
    const metric = this.metric();
    const values = r.previous_series.map((e) => valueOf(e, metric));
    return values.some((v) => v !== null) ? values : null;
  });

  protected readonly comparisonLabel = computed(() => {
    const r = this.report();
    if (!r) return '';
    const from = formatDay(r.window.previous.from, this.locale);
    const to = formatDay(r.window.previous.to, this.locale, true);
    return $localize`:@@performance.activity.prevLegend:Previous period, ${from}:FROM: to ${to}:TO:`;
  });

  protected readonly chartLabel = computed(() => {
    const r = this.report();
    if (!r) return '';
    const from = formatDay(r.window.from, this.locale);
    const to = formatDay(r.window.to, this.locale, true);
    return $localize`:@@performance.activity.chartLabel:${this.seriesLabel()}:MEASURE: per day, ${from}:FROM: to ${to}:TO:`;
  });

  protected readonly totalLine = computed(() => {
    const r = this.report();
    if (!r) return '';
    const metric = this.metric();
    const total = countOf(r.totals[metric]);
    const measure = this.nouns[metric];
    if (!total) return '';
    const now = formatCount(total.current, this.locale);
    if (total.previous === null || this.seam()) {
      return $localize`:@@performance.activity.totalOnly:${now}:COUNT: ${measure}:MEASURE: in this period.`;
    }
    const prev = formatCount(total.previous, this.locale);
    return $localize`:@@performance.activity.total:${now}:COUNT: ${measure}:MEASURE: in this period. ${prev}:PREV: in the previous period.`;
  });

  protected readonly tableRows = computed(() => {
    const r = this.report();
    if (!r) return [];
    const metric = this.metric();
    const fmt = (v: number | null) =>
      v === null ? this.notMeasuredLabel : formatCount(v, this.locale);
    return r.series.map((entry, i) => ({
      day: entry.day,
      label: formatDay(entry.day, this.locale, true),
      now: fmt(valueOf(entry, metric)),
      prev: this.seam() ? '' : fmt(valueOf(r.previous_series[i], metric)),
    }));
  });
}
