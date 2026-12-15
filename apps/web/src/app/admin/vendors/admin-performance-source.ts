/**
 * The admin Insights tab's data sources (AECI-941, `VENDOR_PERFORMANCE_SPEC.md` §4.3).
 *
 * `HttpPerformanceSource` reads the operator endpoints, written against the contract
 * in `@aeci/shared/api/vendor-performance`:
 *
 *   GET /api/admin/vendors/:id/performance              summary
 *   GET /api/admin/vendors/:id/performance/products     one page of the Products table
 *   GET /api/admin/vendors/:id/performance/pairs        one page of the Integrations table
 *   GET /api/admin/vendors/:id/performance/export       CSV (a plain link)
 *   GET /api/admin/vendors/:id/performance/composition  operator only
 *
 * **It is not the default yet.** The endpoints land in AECI-940's second PR. Until then
 * `ADMIN_PERFORMANCE_USES_SAMPLE_DATA` keeps the tab on the fixture source, and the tab
 * says so in a line above the page. Flipping the flag is the whole switch.
 *
 * Browser-only, like every admin read: the calls run from `afterNextRender`, and the
 * same-origin request carries the session cookie that `requireAdmin()` checks.
 */
import { HttpClient, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import type {
  VendorPerformanceCompositionResponse,
  VendorPerformanceResponse,
} from '@aeci/shared/api/vendor-performance';

import type {
  PerformanceQuery,
  PerformanceSource,
  PerformanceTableKind,
  PerformanceTablePages,
  PerformanceTableQuery,
} from '../../performance/performance-source';

/**
 * SAMPLE DATA SWITCH. `true` until the admin performance endpoints merge (AECI-940).
 * While it is `true` the Insights tab renders fixtures, never a real vendor's numbers.
 */
export const ADMIN_PERFORMANCE_USES_SAMPLE_DATA = true;

function queryString(query: object): string {
  let params = new HttpParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params = params.set(key, String(value));
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

export class HttpPerformanceSource implements PerformanceSource {
  constructor(
    private readonly http: HttpClient,
    private readonly vendorId: string,
  ) {}

  private base(): string {
    return `/api/admin/vendors/${encodeURIComponent(this.vendorId)}/performance`;
  }

  summary(query: PerformanceQuery): Promise<VendorPerformanceResponse> {
    return firstValueFrom(
      this.http.get<VendorPerformanceResponse>(`${this.base()}${queryString(query)}`),
    );
  }

  table<K extends PerformanceTableKind>(
    kind: K,
    query: PerformanceTableQuery<K>,
  ): Promise<PerformanceTablePages[K]> {
    const path = kind === 'products' ? 'products' : 'pairs';
    return firstValueFrom(
      this.http.get<PerformanceTablePages[K]>(`${this.base()}/${path}${queryString(query)}`),
    );
  }

  exportHref(query: PerformanceQuery): string {
    return `${this.base()}/export${queryString(query)}`;
  }

  composition(query: PerformanceQuery): Promise<VendorPerformanceCompositionResponse> {
    return firstValueFrom(
      this.http.get<VendorPerformanceCompositionResponse>(
        `${this.base()}/composition${queryString(query)}`,
      ),
    );
  }
}
