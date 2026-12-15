import { HttpClient } from '@angular/common/http';
import {
  Component,
  computed,
  forwardRef,
  inject,
  input,
  linkedSignal,
  output,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, type ParamMap, Router } from '@angular/router';

import {
  FixturePerformanceSource,
  performanceFixture,
} from '../../performance/performance-fixtures';
import { PerformancePage } from '../../performance/performance-page';
import {
  PERFORMANCE_SOURCE,
  PERFORMANCE_TODAY,
  type PerformanceQuery,
  type PerformanceSource,
  type PerformanceTableKind,
  type PerformanceTableQuery,
} from '../../performance/performance-source';
import {
  ADMIN_PERFORMANCE_USES_SAMPLE_DATA,
  HttpPerformanceSource,
} from './admin-performance-source';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The sample world the tab shows until the endpoints merge. */
const SAMPLE_FIXTURE = performanceFixture('default');

/**
 * Reads the page's filters out of the URL. A malformed value is dropped rather than
 * sent, so a hand-edited link shows the default report instead of a 400.
 */
export function performanceQueryFromParams(get: (key: string) => string | null): PerformanceQuery {
  const from = get('from');
  const to = get('to');
  const product = get('product');
  const days = from && to && DAY.test(from) && DAY.test(to) && from <= to ? { from, to } : {};
  return { ...days, ...(product && UUID.test(product) ? { product } : {}) };
}

/**
 * The admin vendor page's **Insights** tab (AECI-941, `ADMIN_PANEL_SPEC.md` §5.7):
 * the shared Performance page in operator mode, for this vendor.
 *
 * It is the page's own data source (`useExisting` below), so it can pick the source
 * per vendor: fixtures while `ADMIN_PERFORMANCE_USES_SAMPLE_DATA` is on, the HTTP
 * source after. The filters live in the URL (`?tab=insights&from=&to=&product=`), so a
 * link to a period is shareable and the page reloads from it.
 *
 * The vendor page owns the one live region, so this mount turns the Performance
 * page's own region off and forwards its announcements up.
 */
@Component({
  selector: 'aec-admin-vendor-insights',
  imports: [PerformancePage],
  providers: [
    { provide: PERFORMANCE_SOURCE, useExisting: forwardRef(() => AdminVendorInsights) },
    {
      provide: PERFORMANCE_TODAY,
      useFactory: () =>
        ADMIN_PERFORMANCE_USES_SAMPLE_DATA
          ? () => SAMPLE_FIXTURE.today
          : () => new Date().toISOString().slice(0, 10),
    },
  ],
  host: { class: 'block' },
  template: `
    @if (sample) {
      <p
        class="mb-6 rounded-control border border-dashed border-(--border-strong) bg-(--surface-sunken) px-4 py-3 text-t-14 text-(--text-primary)"
        data-insights-sample
        i18n="@@admin.vendors.insights.sample"
      >
        Sample data. This tab shows a made-up vendor until the performance reader ships. None of
        these numbers are this vendor's.
      </p>
    }
    <!-- Keyed on the vendor, so a move to another vendor's page mounts a fresh report. -->
    @for (id of [vendorId()]; track id) {
      <aec-performance-page
        mode="operator"
        [headingLevel]="3"
        [subjectName]="vendorName()"
        [query]="query()"
        (queryChange)="mirror($event)"
        [liveRegion]="false"
        (announce)="announce.emit($event)"
      />
    }
  `,
})
export class AdminVendorInsights implements PerformanceSource {
  private readonly http = inject(HttpClient);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  readonly vendorId = input.required<string>();
  readonly vendorName = input.required<string>();
  /** False while another tab is open: the report stays mounted but ignores the URL, so
   *  the other tab's query string does not reload it. */
  readonly active = input(true);
  readonly announce = output<string>();

  protected readonly sample = ADMIN_PERFORMANCE_USES_SAMPLE_DATA;

  private readonly params = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });

  /** The URL's filters while the tab is open; the last ones seen while it is not. */
  protected readonly query = linkedSignal<ParamMap | null, PerformanceQuery>({
    source: () => (this.active() ? this.params() : null),
    computation: (params: ParamMap | null, previous) =>
      params ? performanceQueryFromParams((k) => params.get(k)) : (previous?.value ?? {}),
  });

  private readonly source = computed<PerformanceSource>(() =>
    this.sample
      ? new FixturePerformanceSource(SAMPLE_FIXTURE, 'operator')
      : new HttpPerformanceSource(this.http, this.vendorId()),
  );

  /** Writes the filters into the URL, keeping `?tab=` and dropping a cleared filter. */
  protected mirror(q: PerformanceQuery): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { from: q.from ?? null, to: q.to ?? null, product: q.product ?? null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  summary(q: PerformanceQuery) {
    return this.source().summary(q);
  }

  table<K extends PerformanceTableKind>(kind: K, q: PerformanceTableQuery<K>) {
    return this.source().table(kind, q);
  }

  exportHref(q: PerformanceQuery): string {
    return this.source().exportHref(q);
  }
}
