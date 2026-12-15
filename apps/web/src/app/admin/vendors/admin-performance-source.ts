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
 * The summary, products and pairs reads are live (AECI-940). The CSV export and the
 * suggestions are not built yet, so `exportHref` returns null and
 * `suggestionsAvailable` is false: the page says each is not available yet. When the
 * export ships, return its link from `exportHref`.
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

  /** The reader returns no suggestions yet: the page says they are not available yet. */
  readonly suggestionsAvailable = false;

  /** The export endpoint has not shipped yet: the page says the CSV is not available. */
  exportHref(_query: PerformanceQuery): string | null {
    return null;
  }

  composition(query: PerformanceQuery): Promise<VendorPerformanceCompositionResponse> {
    return firstValueFrom(
      this.http.get<VendorPerformanceCompositionResponse>(
        `${this.base()}/composition${queryString(query)}`,
      ),
    );
  }
}
