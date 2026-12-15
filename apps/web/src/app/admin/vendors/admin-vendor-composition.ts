import { HttpClient } from '@angular/common/http';
import {
  Component,
  computed,
  effect,
  inject,
  input,
  LOCALE_ID,
  signal,
  untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type { VendorPerformanceCompositionResponse } from '@aeci/shared/api/vendor-performance';
import type { CompositionReason } from '@aeci/shared/api/vendor-performance-rules';

import { PERF_FOOT, PERF_SKELETON, PERF_TABLE } from '../../performance/performance-classes';
import { formatCount, formatDay } from '../../performance/performance-format';
import { PerformanceHeading } from '../../performance/performance-heading';
import type { PerformanceQuery } from '../../performance/performance-source';
import { AecButton } from '../../shared/button/button';
import { AecIcon } from '../../shared/icon/icon';
import { queryString } from './admin-performance-source';

type Composition = VendorPerformanceCompositionResponse;
type ClassKey = keyof Composition['totals'];

const CLASS_KEYS: readonly ClassKey[] = [
  'browser_with_human_evidence',
  'unresolved',
  'unclassified',
  'unclassified_day',
];

/**
 * "What the counted views are made of": the Insights tab's operator-only composition
 * panel (AECI-941) over `GET /api/admin/vendors/:id/performance/composition` (AECI-940).
 *
 * PENDING RULING 2026-12-15. The panel is a proposal Chris has not ruled on. It is
 * self-contained: it lives only on the admin tab, owns its own read, and nothing in the
 * shared Performance page knows it exists. If Chris declines it, this file, its spec and
 * its one line in `admin-vendor-insights.ts` come out with the API route.
 *
 * Lazy: nothing is fetched until the operator opens it. Once open, it follows the page's
 * filters, so it describes the same rows the report counts.
 */
@Component({
  selector: 'aec-admin-vendor-composition',
  imports: [AecButton, AecIcon, PerformanceHeading],
  host: { class: 'block' },
  template: `
    <section [class]="card" [attr.aria-labelledby]="idPrefix + '-h'" data-composition>
      <aec-perf-heading [level]="headingLevel()" look="group" [headingId]="idPrefix + '-h'"
        ><span i18n="@@admin.composition.heading"
          >What the counted views are made of</span
        ></aec-perf-heading
      >
      <p class="m-0 mt-2 flex items-start gap-2 text-t-14 text-(--text-primary)">
        <span class="inline-flex mt-0.5"><aec-icon name="eye" decorative [size]="4" /></span>&ngsp;
        <span
          ><strong i18n="@@performance.operatorOnly">Operator only.</strong>&ngsp;
          <span i18n="@@admin.composition.lead"
            >A proposal, not yet ruled. Every visit by a person to this vendor's pages in the
            period, by the first reason it was left out, and the counted views by traffic class. The
            vendor never sees this.</span
          ></span
        >
      </p>

      @if (!open()) {
        <button
          aecButton
          variant="secondary"
          type="button"
          class="mt-4"
          [attr.aria-controls]="idPrefix + '-body'"
          aria-expanded="false"
          (click)="show()"
          data-composition-open
        >
          <span i18n="@@admin.composition.show">Show the composition</span>
        </button>
      } @else {
        <div [id]="idPrefix + '-body'" class="mt-4" [attr.aria-busy]="loading()">
          @if (failed()) {
            <div role="alert" class="flex flex-wrap items-center gap-3" data-composition-error>
              <p class="m-0 text-t-14 font-semibold" i18n="@@admin.composition.failed">
                The composition did not load.
              </p>
              <button aecButton variant="secondary" type="button" (click)="load()">
                <span i18n="@@admin.composition.retry">Try again</span>
              </button>
            </div>
          } @else if (data(); as c) {
            <p class="m-0 text-t-14 text-(--text-secondary)" data-composition-window>
              {{ windowText(c) }}
            </p>
            <div class="mt-4 grid gap-6 lg:grid-cols-2">
              <div
                [class]="t.region"
                role="region"
                [attr.aria-labelledby]="idPrefix + '-rc'"
                tabindex="0"
              >
                <table [class]="t.table" class="min-w-[24rem]" data-composition-reasons>
                  <caption
                    [id]="idPrefix + '-rc'"
                    class="pb-2 text-start text-t-14 font-semibold text-(--text-primary)"
                    i18n="@@admin.composition.reasonsCaption"
                  >
                    Visits by people, by reason
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col" [class]="t.head" i18n="@@admin.composition.col.reason">
                        Reason
                      </th>
                      <th scope="col" [class]="t.headNum" i18n="@@admin.composition.col.rows">
                        Rows
                      </th>
                      <th scope="col" [class]="t.headNum" i18n="@@admin.composition.col.arrival">
                        Arrivals
                      </th>
                      <th scope="col" [class]="t.headNum" i18n="@@admin.composition.col.spa">
                        In-app
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (r of c.reasons; track r.reason) {
                      <tr [attr.data-reason]="r.reason">
                        <th scope="row" [class]="t.rowHead" class="font-normal">
                          {{ reasonLabel(r.reason) }}
                        </th>
                        <td [class]="t.num">{{ fmt(r.rows) }}</td>
                        <td [class]="t.num">{{ fmt(r.arrival) }}</td>
                        <td [class]="t.num">{{ fmt(r.spa) }}</td>
                      </tr>
                    }
                  </tbody>
                  <tfoot>
                    <tr data-composition-candidates>
                      <th scope="row" [class]="t.rowHead" i18n="@@admin.composition.total">
                        All visits by people
                      </th>
                      <td [class]="t.num" class="font-semibold">{{ fmt(c.candidates) }}</td>
                      <td [class]="t.num" class="font-semibold">
                        {{ fmt(c.navigation.arrival) }}
                      </td>
                      <td [class]="t.num" class="font-semibold">{{ fmt(c.navigation.spa) }}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              <div
                [class]="t.region"
                role="region"
                [attr.aria-labelledby]="idPrefix + '-cc'"
                tabindex="0"
              >
                <table [class]="t.table" data-composition-classes>
                  <caption
                    [id]="idPrefix + '-cc'"
                    class="pb-2 text-start text-t-14 font-semibold text-(--text-primary)"
                    i18n="@@admin.composition.classesCaption"
                  >
                    Counted views, by traffic class
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col" [class]="t.head" i18n="@@admin.composition.col.class">
                        Class
                      </th>
                      <th scope="col" [class]="t.headNum" i18n="@@admin.composition.col.views">
                        Views
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (k of classKeys; track k) {
                      <tr [attr.data-class]="k">
                        <th scope="row" [class]="t.rowHead" class="font-normal">
                          {{ classLabel(k) }}
                        </th>
                        <td [class]="t.num">{{ fmt(c.totals[k]) }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            </div>
            <p [class]="foot" data-composition-days>{{ daysText(c) }}</p>
            @for (n of c.notes; track n.code) {
              <p [class]="foot" [attr.data-composition-note]="n.code">{{ n.message }}</p>
            }
          } @else {
            <span class="sr-only" i18n="@@admin.composition.loading">Loading the composition</span>
            <span [class]="skeleton" class="h-40 w-full" aria-hidden="true"></span>
          }
        </div>
      }
    </section>
  `,
})
export class AdminVendorComposition {
  private readonly http = inject(HttpClient);
  private readonly locale = inject(LOCALE_ID);

  readonly vendorId = input.required<string>();
  readonly query = input.required<PerformanceQuery>();
  readonly headingLevel = input(4);

  protected readonly idPrefix = 'aec-composition';
  /** The page's white card, dashed like every operator-only box: never colour alone. */
  protected readonly card =
    'min-w-0 rounded-card border-2 border-dashed border-(--border-strong) bg-(--surface-base) p-4 md:p-6';
  protected readonly foot = PERF_FOOT;
  protected readonly skeleton = PERF_SKELETON;
  protected readonly t = PERF_TABLE;
  protected readonly classKeys = CLASS_KEYS;

  protected readonly open = signal(false);
  protected readonly data = signal<Composition | null>(null);
  protected readonly failed = signal(false);
  protected readonly loading = computed(() => this.open() && !this.data() && !this.failed());
  /** Drops an answer that a later request has already replaced. */
  private generation = 0;

  constructor() {
    // Once open, follow the page's filters.
    effect(() => {
      this.query();
      this.vendorId();
      if (untracked(this.open)) untracked(() => void this.load());
    });
  }

  protected show(): void {
    this.open.set(true);
    void this.load();
  }

  protected async load(): Promise<void> {
    const gen = ++this.generation;
    this.data.set(null);
    this.failed.set(false);
    const url = `/api/admin/vendors/${encodeURIComponent(this.vendorId())}/performance/composition${queryString(this.query())}`;
    try {
      const body = await firstValueFrom(this.http.get<Composition>(url));
      if (gen === this.generation) this.data.set(body);
    } catch {
      if (gen === this.generation) this.failed.set(true);
    }
  }

  protected fmt(n: number): string {
    return formatCount(n, this.locale);
  }

  protected windowText(c: Composition): string {
    const from = formatDay(c.window.from, this.locale, true);
    const to = formatDay(c.window.to, this.locale, true);
    return $localize`:@@admin.composition.window:${from}:FROM: to ${to}:TO:, the current period only.`;
  }

  protected daysText(c: Composition): string {
    const classified = this.fmt(c.classified_days);
    const days = this.fmt(c.window.days);
    const versions = c.versions.map((v) => v.version).join(', ');
    return versions
      ? $localize`:@@admin.composition.days:The classifier has run on ${classified}:N: of ${days}:DAYS: days, on version ${versions}:VERSIONS:.`
      : $localize`:@@admin.composition.daysNone:The classifier has run on ${classified}:N: of ${days}:DAYS: days.`;
  }

  protected reasonLabel(r: CompositionReason): string {
    switch (r) {
      case 'counted':
        return $localize`:@@admin.composition.reason.counted:Counted`;
      case 'internal':
        return $localize`:@@admin.composition.reason.internal:Internal traffic`;
      case 'owner_visit':
        return $localize`:@@admin.composition.reason.owner:The vendor's own visits`;
      case 'identified_automation':
        return $localize`:@@admin.composition.reason.identified:Identified automation`;
      default:
        return $localize`:@@admin.composition.reason.suspected:Suspected automation`;
    }
  }

  protected classLabel(k: ClassKey): string {
    switch (k) {
      case 'browser_with_human_evidence':
        return $localize`:@@admin.composition.class.human:Browser with human evidence`;
      case 'unresolved':
        return $localize`:@@admin.composition.class.unresolved:Unresolved`;
      case 'unclassified':
        return $localize`:@@admin.composition.class.unclassified:No class on a classified day`;
      default:
        return $localize`:@@admin.composition.class.unclassifiedDay:On a day not yet classified`;
    }
  }
}
