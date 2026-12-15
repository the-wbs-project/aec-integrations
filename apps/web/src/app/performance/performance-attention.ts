import { Component, LOCALE_ID, computed, inject, input } from '@angular/core';

import type { VendorPerformanceResponse } from '@aeci/shared/api/vendor-performance';

import { AecIcon } from '../shared/icon/icon';
import {
  PERF_CARD,
  PERF_DESC,
  PERF_FIGURE,
  PERF_FIGURE_WORDS,
  PERF_LABEL,
  PERF_SKELETON,
} from './performance-classes';
import { type PerformanceChange, changeOf, countOf, formatCount } from './performance-format';
import { PerformanceHeading } from './performance-heading';

/** One figure in a card: a count, or words in its place. */
interface Metric {
  readonly key: string;
  readonly label: string;
  /** The formatted count, or null when `words` stands in for it. */
  readonly figure: string | null;
  readonly words: string | null;
  readonly previous: string | null;
  readonly change: PerformanceChange | null;
  /** Why there is no comparison, when there is none. */
  readonly noCompare: string | null;
  readonly note: string | null;
}

/**
 * §5.2 item 2, attention and actions (AECI-941). Three cards: people viewing the pages,
 * visits sent to the vendor's sites, and automated requests. Views and clicks never
 * share a card, and nothing on the page runs a funnel across them. The previous period
 * is an absolute count beside the change ("5 more", "3 fewer"), never a percentage
 * (§2.3 rule 8). No comparison is drawn across a classifier version change (rule 10).
 */
@Component({
  selector: 'aec-perf-attention',
  imports: [AecIcon, PerformanceHeading],
  host: { class: 'block' },
  template: `
    <section [attr.aria-labelledby]="idPrefix() + '-s2-h'" data-perf-section="attention">
      <aec-perf-heading [level]="level()" [headingId]="idPrefix() + '-s2-h'"
        ><span i18n="@@performance.attention.heading">Attention and actions</span></aec-perf-heading
      >
      <p [class]="desc" i18n="@@performance.attention.desc">
        Views, clicks and crawls are different things, so each sits in its own group. None of them
        is a lead or a customer.
      </p>
      <div class="mt-4 grid gap-4 lg:grid-cols-[2fr_1fr_1.4fr]">
        @for (g of groups(); track g.key) {
          <section
            [class]="card"
            [attr.aria-labelledby]="idPrefix() + '-' + g.key + '-h'"
            [attr.data-perf-card]="g.key"
          >
            <aec-perf-heading
              [level]="level() + 1"
              look="group"
              [headingId]="idPrefix() + '-' + g.key + '-h'"
              >{{ g.title }}</aec-perf-heading
            >
            <div class="mt-3 grid gap-4" [class]="g.cols">
              @for (m of g.metrics; track m.key) {
                <div class="min-w-0" [attr.data-metric]="m.key">
                  <p [class]="labelClass" class="m-0">{{ m.label }}</p>
                  @if (loading()) {
                    <span [class]="skeleton" class="mt-2 h-8 w-20" aria-hidden="true"></span>&ngsp;
                    <span [class]="skeleton" class="mt-2 h-4 w-32" aria-hidden="true"></span>
                  } @else {
                    @if (m.figure !== null) {
                      <p [class]="figure" class="m-0">{{ m.figure }}</p>
                    } @else {
                      <p [class]="figureWords" class="m-0">{{ m.words }}</p>
                    }
                    @if (m.change; as c) {
                      <p
                        class="m-0 mt-1 flex flex-wrap items-center gap-x-3 text-t-13 text-(--text-secondary)"
                      >
                        <span class="inline-flex gap-1"
                          ><span i18n="@@performance.metric.previous">Previous period:</span>&ngsp;
                          <span class="tabular-nums text-(--text-primary)">{{
                            m.previous
                          }}</span></span
                        >&ngsp;
                        <span
                          class="inline-flex items-center gap-1 font-semibold text-(--text-primary)"
                          data-change
                        >
                          @switch (c.kind) {
                            @case ('more') {
                              <span class="inline-flex rotate-180"
                                ><aec-icon name="arrow-down" decorative [size]="3.5" /></span
                              >&ngsp;
                              <span i18n="@@performance.change.more">{{ fmt(c.diff) }} more</span>
                            }
                            @case ('fewer') {
                              <aec-icon name="arrow-down" decorative [size]="3.5" />
                              <span i18n="@@performance.change.fewer">{{ fmt(c.diff) }} fewer</span>
                            }
                            @case ('same') {
                              <span i18n="@@performance.change.same">Same as before</span>
                            }
                            @default {
                              <span i18n="@@performance.change.none">No change</span>
                            }
                          }
                        </span>
                      </p>
                    } @else if (m.noCompare) {
                      <p class="m-0 mt-1 text-t-13 text-(--text-secondary)">{{ m.noCompare }}</p>
                    }
                    @if (m.note) {
                      <p class="m-0 mt-2 text-t-13 text-(--text-secondary)">{{ m.note }}</p>
                    }
                  }
                </div>
              }
            </div>
          </section>
        }
      </div>
    </section>
  `,
})
export class PerformanceAttention {
  private readonly locale = inject(LOCALE_ID);

  readonly level = input.required<number>();
  readonly idPrefix = input.required<string>();
  readonly report = input<VendorPerformanceResponse | null>(null);
  readonly loading = input(false);
  /** The window spans a classifier change: counts stay, comparisons go. */
  readonly seam = input(false);
  /** Valid zero: a zero figure reads "None recorded". */
  readonly zero = input(false);

  protected readonly card = PERF_CARD;
  protected readonly desc = PERF_DESC;
  protected readonly labelClass = PERF_LABEL;
  protected readonly figure = PERF_FIGURE;
  protected readonly figureWords = PERF_FIGURE_WORDS;
  protected readonly skeleton = PERF_SKELETON;

  protected fmt(n: number): string {
    return formatCount(n, this.locale);
  }

  protected readonly groups = computed(() => {
    const r = this.report();
    const t = r?.totals;
    const metric = (
      key: string,
      label: string,
      value: { current: number; previous: number | null } | null,
      words: string | null,
      note: string | null = null,
    ): Metric => {
      if (!value) {
        return {
          key,
          label,
          figure: null,
          words,
          previous: null,
          change: null,
          noCompare: null,
          note,
        };
      }
      const zeroWords =
        this.zero() && value.current === 0
          ? $localize`:@@performance.metric.noneRecorded:None recorded`
          : null;
      const comparable = !this.seam() && value.previous !== null;
      return {
        key,
        label,
        figure: zeroWords ? null : this.fmt(value.current),
        words: zeroWords,
        previous: value.previous === null ? null : this.fmt(value.previous),
        change: comparable ? changeOf(value.current, value.previous) : null,
        noCompare: this.seam()
          ? $localize`:@@performance.metric.noCompareSeam:Not compared: how we filter automation changed in this period.`
          : value.previous === null
            ? $localize`:@@performance.metric.noPrevious:Not compared: the previous period is not fully measured.`
            : null,
        note,
      };
    };
    const profile = t ? countOf(t.profile_views) : null;
    const clicks = t ? countOf(t.outbound_clicks) : null;
    const crawlsFailed =
      t && 'unavailable' in t.crawls
        ? $localize`:@@performance.metric.crawlsFailed:Did not load`
        : null;
    return [
      {
        key: 'views',
        title: $localize`:@@performance.card.views:People viewing your pages`,
        cols: 'sm:grid-cols-3',
        metrics: [
          metric(
            'profile_views',
            $localize`:@@performance.metric.profile:Company profile views`,
            profile,
            $localize`:@@performance.metric.notApplicable:Not applicable`,
            t && !profile
              ? $localize`:@@performance.metric.profileNa:Your company profile is not a product page. Show all products to see this count.`
              : null,
          ),
          metric(
            'product_views',
            $localize`:@@performance.metric.product:Product page views`,
            t?.product_views ?? null,
            null,
          ),
          metric(
            'pair_views',
            $localize`:@@performance.metric.pair:Integration page views`,
            t?.pair_views ?? null,
            null,
          ),
        ],
      },
      {
        key: 'clicks',
        title: $localize`:@@performance.card.clicks:Visits sent to your sites`,
        cols: '',
        metrics: [
          metric(
            'outbound_clicks',
            $localize`:@@performance.metric.clicks:Outbound clicks to you`,
            clicks,
            $localize`:@@performance.metric.notCollected:Not available yet`,
            t && !clicks
              ? $localize`:@@performance.metric.clicksNotCollected:We do not record outbound clicks in a form this page can read yet. This shows a count once we do.`
              : $localize`:@@performance.metric.clicksConsent:Outbound clicks are counted only for visitors who accepted analytics, so the real number is higher.`,
          ),
        ],
      },
      {
        key: 'automated',
        title: $localize`:@@performance.card.automated:Automated requests`,
        cols: 'sm:grid-cols-2',
        metrics: [
          metric(
            'crawls',
            $localize`:@@performance.metric.crawls:Crawls`,
            t ? countOf(t.crawls) : null,
            crawlsFailed,
          ),
          metric(
            'assistant_fetches',
            $localize`:@@performance.metric.assistant:Assistant fetches`,
            t ? countOf(t.assistant_fetches) : null,
            crawlsFailed,
          ),
        ],
      },
    ];
  });
}
