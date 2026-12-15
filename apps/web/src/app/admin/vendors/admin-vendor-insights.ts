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

import { PerformancePage } from '../../performance/performance-page';
import {
  PERFORMANCE_SOURCE,
  type PerformanceQuery,
  type PerformanceSource,
  type PerformanceTableKind,
  type PerformanceTableQuery,
} from '../../performance/performance-source';
import { HttpPerformanceSource } from './admin-performance-source';
import { AdminVendorComposition } from './admin-vendor-composition';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
 * It is the page's own data source (`useExisting` below), so the HTTP source over
 * `GET /api/admin/vendors/:id/performance...` follows the vendor in the route. The
 * preview route keeps the fixtures. The filters live in the URL (`?tab=insights&from=&to=&product=`), so a
 * link to a period is shareable and the page reloads from it.
 *
 * The vendor page owns the one live region, so this mount turns the Performance
 * page's own region off and forwards its announcements up.
 */
@Component({
  selector: 'aec-admin-vendor-insights',
  imports: [PerformancePage, AdminVendorComposition],
  providers: [{ provide: PERFORMANCE_SOURCE, useExisting: forwardRef(() => AdminVendorInsights) }],
  host: { class: 'block' },
  template: `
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
      <!-- PENDING RULING 2026-12-15: remove this line with the panel if declined. -->
      <aec-admin-vendor-composition class="mt-6" [vendorId]="id" [query]="query()" />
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

  private readonly params = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });

  /** The URL's filters while the tab is open; the last ones seen while it is not. */
  protected readonly query = linkedSignal<ParamMap | null, PerformanceQuery>({
    source: () => (this.active() ? this.params() : null),
    computation: (params: ParamMap | null, previous) =>
      params ? performanceQueryFromParams((k) => params.get(k)) : (previous?.value ?? {}),
  });

  private readonly source = computed(() => new HttpPerformanceSource(this.http, this.vendorId()));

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
