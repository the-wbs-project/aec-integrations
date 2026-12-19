import { Component, LOCALE_ID, computed, inject, input, output, signal } from '@angular/core';

import type { VendorPerformanceResponse } from '@aeci/shared/api/vendor-performance';
import { MAX_WINDOW_DAYS, WINDOW_PRESET_DAYS } from '@aeci/shared/api/vendor-performance-rules';

import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import { PERF_LABEL, PERF_SEG, PERF_SKELETON } from './performance-classes';
import {
  type PerformancePeriod,
  addDays,
  formatDay,
  formatInstant,
  isFirstUse,
  periodOf,
  queryForPeriod,
  spanDays,
} from './performance-format';
import { PerformanceHeading } from './performance-heading';
import { PerformanceProductPicker } from './performance-product-picker';
import type { PerformanceQuery } from './performance-source';

/**
 * §5.2 item 1, period and scope (AECI-941): the period toggle, the product filter, and a
 * facts line with the dates, the comparison window, UTC, the measurement start, the
 * claim date, the last update and the automation filter version.
 *
 * The toolbar stays on screen while the report reloads, so focus on a period button or
 * in the picker survives a filter change. The facts line shows skeletons meanwhile.
 */
@Component({
  selector: 'aec-perf-scope',
  imports: [AecButton, AecIcon, PerformanceHeading, PerformanceProductPicker],
  host: { class: 'block' },
  template: `
    <section [attr.aria-labelledby]="idPrefix() + '-scope-h'" data-perf-section="scope">
      <aec-perf-heading [level]="level()" [headingId]="idPrefix() + '-scope-h'" class="sr-only"
        ><span i18n="@@performance.scope.heading">Period and products</span></aec-perf-heading
      >
      <div class="flex flex-wrap items-end gap-x-8 gap-y-4" data-perf-noprint>
        <div [class]="seg.group">
          <span
            [id]="idPrefix() + '-period-l'"
            [class]="labelClass"
            i18n="@@performance.period.label"
            >Period</span
          >
          <div role="group" [attr.aria-labelledby]="idPrefix() + '-period-l'" [class]="seg.seg">
            @for (p of periods; track p.key) {
              <button
                type="button"
                [class]="seg.option"
                [attr.aria-pressed]="period() === p.key"
                (click)="pickPeriod(p.key)"
                [attr.data-period]="p.key"
              >
                @if (period() === p.key) {
                  <aec-icon name="check" decorative [size]="4" />
                }
                {{ p.label }}
              </button>
            }
          </div>
        </div>
        @if (customOpen()) {
          <form
            method="dialog"
            class="flex flex-wrap items-end gap-3"
            (submit)="applyCustom($event)"
            [attr.aria-labelledby]="idPrefix() + '-range-l'"
            data-perf-custom
          >
            <span [id]="idPrefix() + '-range-l'" class="sr-only" i18n="@@performance.range.label"
              >Custom dates</span
            >
            <div class="flex flex-col gap-2">
              <label
                [for]="idPrefix() + '-from'"
                [class]="labelClass"
                i18n="@@performance.range.from"
                >From</label
              >
              <input
                [id]="idPrefix() + '-from'"
                type="date"
                [min]="earliest()"
                [max]="yesterday()"
                [value]="customFrom()"
                (input)="customFrom.set(valueOf($event))"
                [attr.aria-describedby]="idPrefix() + '-range-help'"
                class="aec-field-control min-h-11 rounded-control border bg-(--surface-base) px-3 text-t-14 text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
              />
            </div>
            <div class="flex flex-col gap-2">
              <label [for]="idPrefix() + '-to'" [class]="labelClass" i18n="@@performance.range.to"
                >To</label
              >
              <input
                [id]="idPrefix() + '-to'"
                type="date"
                [min]="earliest()"
                [max]="yesterday()"
                [value]="customTo()"
                (input)="customTo.set(valueOf($event))"
                [attr.aria-describedby]="idPrefix() + '-range-help'"
                class="aec-field-control min-h-11 rounded-control border bg-(--surface-base) px-3 text-t-14 text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
              />
            </div>
            <button
              aecButton
              variant="secondary"
              compact
              type="submit"
              i18n="@@performance.range.apply"
            >
              Show these dates
            </button>
            <p [id]="idPrefix() + '-range-help'" class="w-full text-t-13 text-(--text-secondary)">
              {{ rangeHelp() }}
            </p>
            @if (rangeError()) {
              <p class="w-full text-t-13 font-semibold text-(--status-error)" role="alert">
                {{ rangeError() }}
              </p>
            }
          </form>
        }
        @if (products().length > 0) {
          <aec-perf-product-picker
            [inputId]="idPrefix() + '-product'"
            [products]="products()"
            [selected]="selectedProduct()"
            (productChange)="pickProduct($event)"
            (announce)="announce.emit($event)"
          />
        }
      </div>

      @if (selectedProduct(); as p) {
        <p
          class="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-control bg-(--accent-primary-soft) px-4 py-3 text-t-14 text-(--text-primary)"
          data-perf-narrowed
        >
          <span>
            <span i18n="@@performance.narrowed.lead">The page now shows</span>&ngsp;
            <strong>{{ p.name }}</strong
            >&ngsp;
            <span i18n="@@performance.narrowed.tail"
              >only. Company profile views belong to no product, so they show as not
              applicable.</span
            >
          </span>
          <button
            type="button"
            class="cursor-pointer rounded-mark font-semibold text-(--accent-primary) underline underline-offset-3 focus-visible:outline-3 focus-visible:outline-offset-2"
            (click)="pickProduct(null)"
            data-perf-noprint
            i18n="@@performance.narrowed.clear"
          >
            Show all products
          </button>
        </p>
      }

      <dl
        class="mt-5 grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-x-6 gap-y-3 border-t border-(--border-default) pt-4"
        data-perf-facts
      >
        @for (f of facts(); track f.key) {
          <div class="min-w-0" [attr.data-fact]="f.key">
            <dt [class]="labelClass">{{ f.term }}</dt>
            <dd class="m-0 mt-1 text-t-14 text-(--text-primary)">
              @if (loading()) {
                <span [class]="skeleton" class="mt-1 h-4 w-28" aria-hidden="true"></span>
              } @else {
                {{ f.value }}
              }
            </dd>
          </div>
        }
      </dl>
    </section>
  `,
})
export class PerformanceScope {
  private readonly locale = inject(LOCALE_ID);

  readonly level = input.required<number>();
  readonly idPrefix = input.required<string>();
  readonly query = input.required<PerformanceQuery>();
  readonly today = input.required<string>();
  /** The last report that loaded. Kept while a new one loads, so the toolbar stays. */
  readonly report = input<VendorPerformanceResponse | null>(null);
  readonly loading = input(false);
  readonly queryChange = output<PerformanceQuery>();
  readonly announce = output<string>();

  protected valueOf(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  protected readonly seg = PERF_SEG;
  protected readonly labelClass = PERF_LABEL;
  protected readonly skeleton = PERF_SKELETON;

  protected readonly periods: readonly { key: PerformancePeriod; label: string }[] = [
    ...WINDOW_PRESET_DAYS.map((d) => ({
      key: d as PerformancePeriod,
      label:
        d === 1
          ? $localize`:@@performance.period.yesterday:Yesterday`
          : $localize`:@@performance.period.days:${d}:DAYS: days`,
    })),
    { key: 'custom', label: $localize`:@@performance.period.custom:Custom` },
  ];

  /** The Custom button opens the date fields; a custom query keeps them open. */
  private readonly customPressed = signal(false);
  protected readonly period = computed<PerformancePeriod>(() =>
    this.customPressed() ? 'custom' : periodOf(this.query(), this.today()),
  );
  protected readonly customOpen = computed(() => this.period() === 'custom');

  protected readonly yesterday = computed(() => addDays(this.today(), -1));
  protected readonly earliest = computed(
    () =>
      this.report()?.measurement.earliest_available_day ?? addDays(this.today(), -MAX_WINDOW_DAYS),
  );
  protected readonly customFrom = signal('');
  protected readonly customTo = signal('');
  protected readonly rangeError = signal('');

  protected readonly rangeHelp = computed(() => {
    const date = formatDay(this.earliest(), this.locale, true);
    return $localize`:@@performance.range.help:Earliest available: ${date}:DATE:. Days older than ${MAX_WINDOW_DAYS}:MAX: days are not kept here. Dates are UTC days.`;
  });

  protected readonly products = computed(() => this.report()?.scope.products ?? []);
  protected readonly selectedProduct = computed(() => {
    const id = this.query().product;
    return id ? (this.products().find((p) => p.id === id) ?? null) : null;
  });

  protected readonly facts = computed(() => {
    const r = this.report();
    const l = this.locale;
    const out: { key: string; term: string; value: string }[] = [];
    const range = (from: string, to: string) =>
      $localize`:@@performance.facts.range:${formatDay(from, l)}:FROM: to ${formatDay(to, l, true)}:TO:`;
    out.push({
      key: 'showing',
      term: $localize`:@@performance.facts.showing:Showing`,
      value: r ? range(r.window.from, r.window.to) : '',
    });
    const firstUse = r ? isFirstUse(r) : false;
    out.push({
      key: 'compared',
      term: $localize`:@@performance.facts.compared:Compared with`,
      value: !r
        ? ''
        : firstUse
          ? $localize`:@@performance.facts.comparedNothing:Nothing yet`
          : range(r.window.previous.from, r.window.previous.to),
    });
    out.push({
      key: 'dates',
      term: $localize`:@@performance.facts.dates:Dates`,
      value: $localize`:@@performance.facts.utc:UTC days`,
    });
    out.push({
      key: 'since',
      term: $localize`:@@performance.facts.since:Measured since`,
      value: r ? formatDay(r.measurement.started_at, l, true) : '',
    });
    if (r && r.window.days > 90) {
      out.push({
        key: 'earliest',
        term: $localize`:@@performance.facts.earliest:Earliest available`,
        value: formatDay(r.measurement.earliest_available_day, l, true),
      });
    }
    if (r?.measurement.outbound_clicks_from) {
      out.push({
        key: 'clicks',
        term: $localize`:@@performance.facts.clicksFrom:Clicks collected from`,
        value: formatDay(r.measurement.outbound_clicks_from, l, true),
      });
    }
    if (!r || r.measurement.claimed_at) {
      out.push({
        key: 'claimed',
        term: $localize`:@@performance.facts.claimed:You claimed this listing`,
        value: r?.measurement.claimed_at ? formatDay(r.measurement.claimed_at, l, true) : '',
      });
    }
    out.push({
      key: 'updated',
      term: $localize`:@@performance.facts.updated:Last updated`,
      value: r ? formatInstant(r.measurement.last_refreshed_at, l) : '',
    });
    out.push({
      key: 'filter',
      term: $localize`:@@performance.facts.filter:How we filter automation`,
      value: !r
        ? ''
        : (r.measurement.classifier_version ??
          $localize`:@@performance.facts.filterNone:Not checked yet for these days`),
    });
    return out;
  });

  protected pickPeriod(key: PerformancePeriod): void {
    if (key === 'custom') {
      const q = this.query();
      const r = this.report();
      this.customFrom.set(q.from ?? r?.window.from ?? '');
      this.customTo.set(q.to ?? r?.window.to ?? '');
      this.rangeError.set('');
      this.customPressed.set(true);
      return;
    }
    this.customPressed.set(false);
    this.queryChange.emit(queryForPeriod(this.query(), key, this.today()));
  }

  protected applyCustom(event: Event): void {
    event.preventDefault();
    const from = this.customFrom();
    const to = this.customTo();
    const error = this.checkRange(from, to);
    this.rangeError.set(error);
    if (error) return;
    this.customPressed.set(false);
    const product = this.query().product;
    this.queryChange.emit({ from, to, ...(product ? { product } : {}) });
  }

  protected pickProduct(id: string | null): void {
    const { from, to } = this.query();
    this.queryChange.emit({
      ...(from && to ? { from, to } : {}),
      ...(id ? { product: id } : {}),
    });
  }

  private checkRange(from: string, to: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return $localize`:@@performance.range.errorMissing:Pick a start day and an end day.`;
    }
    if (to < from)
      return $localize`:@@performance.range.errorOrder:The end day is before the start day.`;
    if (to > this.yesterday()) {
      return $localize`:@@performance.range.errorFuture:The last complete day is yesterday. Pick an end day up to yesterday.`;
    }
    if (from < this.earliest() || spanDays(from, to) > MAX_WINDOW_DAYS) {
      return this.rangeHelp();
    }
    return '';
  }
}
