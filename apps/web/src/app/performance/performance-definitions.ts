import { DOCUMENT } from '@angular/common';
import { Component, computed, inject, input } from '@angular/core';

import { MAX_WINDOW_DAYS, SMALL_GROUP_FLOOR } from '@aeci/shared/api/vendor-performance-rules';

import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import { PERF_CARD } from './performance-classes';
import { PerformanceHeading } from './performance-heading';

/**
 * §5.2 item 7, download and definitions (AECI-941). The CSV button is a plain link to the
 * source's export URL, and "Print report" prints the page through its own print styles
 * (§4.2: there is no server-rendered PDF). Then every §2 counting rule in plain words,
 * always on the page, never behind a disclosure.
 */
@Component({
  selector: 'aec-perf-definitions',
  imports: [AecButton, AecIcon, PerformanceHeading],
  host: { class: 'block' },
  template: `
    <section
      [id]="idPrefix() + '-defs'"
      [attr.aria-labelledby]="idPrefix() + '-s7-h'"
      data-perf-section="definitions"
    >
      <aec-perf-heading [level]="level()" [headingId]="idPrefix() + '-s7-h'"
        ><span i18n="@@performance.defs.heading">Download and definitions</span></aec-perf-heading
      >
      <div [class]="card" class="mt-4">
        <div class="flex flex-wrap items-center justify-between gap-4" data-perf-noprint>
          <p
            class="m-0 max-w-measure text-t-14 text-(--text-secondary)"
            i18n="@@performance.defs.csvDesc"
          >
            The CSV has one row per day per measure, and the dates, notes and definitions at the
            top, so it reads on its own.
          </p>
          <div class="flex flex-wrap gap-3">
            <a aecButton variant="secondary" [href]="exportHref()" download data-perf-csv>
              <aec-icon name="download" decorative [size]="4" />
              <span i18n="@@performance.defs.csv">Download CSV</span>
            </a>
            <button aecButton variant="secondary" type="button" (click)="print()" data-perf-print>
              <span i18n="@@performance.defs.print">Print report</span>
            </button>
          </div>
        </div>
        <aec-perf-heading
          [level]="level() + 1"
          look="group"
          [headingId]="idPrefix() + '-def-h'"
          class="mt-6 block"
          ><span i18n="@@performance.defs.howWeCount">How we count</span></aec-perf-heading
        >
        <dl class="m-0 mt-3 grid gap-x-8 gap-y-4 md:grid-cols-2" data-perf-defs>
          @for (d of defs(); track d.key) {
            <div class="min-w-0" [attr.data-def]="d.key">
              <dt class="text-t-14 font-semibold text-(--text-primary)">{{ d.term }}</dt>
              <dd class="m-0 mt-1 text-t-14 text-(--text-secondary)">{{ d.text }}</dd>
            </div>
          }
        </dl>
      </div>
    </section>
  `,
})
export class PerformanceDefinitions {
  private readonly document = inject(DOCUMENT);

  readonly level = input.required<number>();
  readonly idPrefix = input.required<string>();
  readonly exportHref = input.required<string>();
  /** The classifier version in force for the window, or null when no day is classified. */
  readonly classifierVersion = input<string | null>(null);
  /** The operator sees one more sentence on clicks. The vendor wording is an AECI-2499
   *  handoff item (`VENDOR_PERFORMANCE_SPEC.md` §3.8). */
  readonly mode = input<'operator' | 'vendor'>('vendor');

  protected readonly card = PERF_CARD;

  protected print(): void {
    this.document.defaultView?.print();
  }

  protected readonly defs = computed(() => {
    const version = this.classifierVersion();
    return [
      {
        key: 'counts',
        term: $localize`:@@performance.def.counts.term:Counts, not people`,
        text: $localize`:@@performance.def.counts:Every number here is a count of page requests after the rules below. None is a count of people, and no figure names or follows a visitor.`,
      },
      {
        key: 'view',
        term: $localize`:@@performance.def.view.term:View`,
        text: $localize`:@@performance.def.view:One page load or in-site move to one of your pages by a person. Visits we judge to be automated are left out, and so are visits by AEC Integrations staff and by people signed in to your portal seats.`,
      },
      {
        key: 'own',
        term: $localize`:@@performance.def.own.termViews:Your own views`,
        text: $localize`:@@performance.def.ownViews:We leave out views by your team only while they are signed in. We cannot recognise your team when they are signed out, so those views count.`,
      },
      {
        key: 'pair',
        term: $localize`:@@performance.def.pair.term:Integration page view`,
        text: $localize`:@@performance.def.pair:A view of a page about an integration that names one of your products. It counts once for each of your products on it, and once in your total. Both page orientations are one integration.`,
      },
      {
        key: 'click',
        term: $localize`:@@performance.def.click.term:Outbound click`,
        text:
          $localize`:@@performance.def.click:A click from one of our pages to another site. Outbound clicks are counted only for visitors who accepted analytics, so the real number is higher. To you: your own site or docs. Shared: a link we show that leads to another listing. Elsewhere: everything else. A click is not a lead.` +
          (this.mode() === 'operator'
            ? ' ' +
              $localize`:@@performance.def.clickOperator:Click totals come from analytics the browser reports, so a third party can inflate them. Views are counted by our servers and cannot be inflated that way.`
            : ''),
      },
      {
        key: 'crawl',
        term: $localize`:@@performance.def.crawl.term:Crawl`,
        text: $localize`:@@performance.def.crawl:One request by an automated client. We name a few crawlers and group them by what they are for. Every other crawler is counted in Other. A crawl is a request. It is not indexing, not inclusion in a model, and not a citation.`,
      },
      {
        key: 'assistant',
        term: $localize`:@@performance.def.assistant.term:Assistant fetch`,
        text: $localize`:@@performance.def.assistant:A request an AI assistant made while answering someone's question. It is the closest thing we can see to an AI answer sending you a reader.`,
      },
      {
        key: 'source',
        term: $localize`:@@performance.def.source.term:Source`,
        text: $localize`:@@performance.def.source:The site a visitor's browser said it came from. We cannot check that claim, and a browser can report it wrongly or not at all, so a source is what the browser claimed.`,
      },
      {
        key: 'search',
        term: $localize`:@@performance.def.search.term:Search figures`,
        text: $localize`:@@performance.def.search:Google reports these, not our own records. Shown counts how often one of your pages appeared in a result list. Click rate is clicks divided by times shown. Average position is weighted by times shown, and 1 is the top. An integration page counts once in your total. Google's days are in Pacific time, so they do not line up exactly with the UTC days elsewhere on this page.`,
      },
      {
        key: 'unlisted',
        term: $localize`:@@performance.def.unlisted.term:Rows and totals`,
        text: $localize`:@@performance.def.unlisted:The tables list only what the public site shows. A product taken off the site has no row. Neither does an integration that was retired or removed, or that touches a product taken off the site. Their views still count in the totals and the chart, so the rows can add up to less.`,
      },
      {
        key: 'previous',
        term: $localize`:@@performance.def.previous.term:Previous period`,
        text: $localize`:@@performance.def.previous:The same number of days just before the period shown. Changes are counts, never a percentage.`,
      },
      {
        key: 'unknown',
        term: $localize`:@@performance.def.unknown.term:Unknown is not zero`,
        text: $localize`:@@performance.def.unknown:A day we could not measure is a gap in the chart. Zero means we measured and found nothing.`,
      },
      {
        key: 'claim',
        term: $localize`:@@performance.def.claim.term:Before you claimed`,
        text: $localize`:@@performance.def.claim:Days before you claimed a listing are the organic baseline, marked "You claimed this listing" in the chart. Growth after a claim is not caused by the claim.`,
      },
      {
        key: 'filter',
        term: $localize`:@@performance.def.filter.term:Automation filter`,
        text: version
          ? $localize`:@@performance.def.filterView:We judge each view with a set of checks. The checks are a heuristic. When they change, we date the change here and do not compare across it. This period uses version ${version}:VERSION:.`
          : $localize`:@@performance.def.filterNoneView:We judge each view with a set of checks. The checks are a heuristic. When they change, we date the change here and do not compare across it. No day in this period has been checked yet.`,
      },
      {
        key: 'floor',
        term: $localize`:@@performance.def.floor.term:Small groups`,
        text: $localize`:@@performance.def.floorHiddenCounts:A source with fewer than ${SMALL_GROUP_FLOOR}:FLOOR: arrivals, or a country with fewer than ${SMALL_GROUP_FLOOR}:FLOOR: views, shows as "Hidden for privacy", here and in the CSV. When needed, more cells are hidden beside it, so that at least 2 cells, together counting ${SMALL_GROUP_FLOOR}:FLOOR: or more, are hidden. These tables have no total row, because a total would reveal those cells.`,
      },
      {
        key: 'dates',
        term: $localize`:@@performance.def.dates.term:Dates and history`,
        text: $localize`:@@performance.def.datesSearch:Days are UTC days, except Google's. This page keeps ${MAX_WINDOW_DAYS}:DAYS: days.`,
      },
    ];
  });
}
