/**
 * The admin Insights tab's data source (AECI-941, `VENDOR_PERFORMANCE_SPEC.md` §4.3).
 *
 * `HttpPerformanceSource` reads the operator endpoints (AECI-940), written against the
 * contract in `@aeci/shared/api/vendor-performance`:
 *
 *   GET /api/admin/vendors/:id/performance              summary, with the suggestions
 *   GET /api/admin/vendors/:id/performance/products     one page of the Products table
 *   GET /api/admin/vendors/:id/performance/pairs        one page of the Integrations table
 *   GET /api/admin/vendors/:id/performance/search-pages one page of the Google pages table
 *   GET /api/admin/vendors/:id/performance/export       CSV (a plain link)
 *
 * The operator-only composition read has its own panel, `admin-vendor-composition.ts`,
 * so it comes out whole if Chris declines it.
 *
 * Browser-only, like every admin read: the calls run from `afterNextRender`, and the
 * same-origin request carries the session cookie that `requireAdmin()` checks.
 */
import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import type { VendorPerformanceResponse } from '@aeci/shared/api/vendor-performance';

import {
  PerformanceSessionError,
  type PerformanceExportQuery,
  type PerformanceQuery,
  type PerformanceSource,
  type PerformanceTableKind,
  type PerformanceTablePages,
  type PerformanceTableQuery,
} from '../../performance/performance-source';

export function queryString(query: object): string {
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

  /** A 401 or 403 rejects with `PerformanceSessionError`, so only then does the page
   *  mention the session. */
  async summary(query: PerformanceQuery): Promise<VendorPerformanceResponse> {
    try {
      return await firstValueFrom(
        this.http.get<VendorPerformanceResponse>(`${this.base()}${queryString(query)}`),
      );
    } catch (err) {
      if (err instanceof HttpErrorResponse && (err.status === 401 || err.status === 403)) {
        throw new PerformanceSessionError();
      }
      throw err;
    }
  }

  table<K extends PerformanceTableKind>(
    kind: K,
    query: PerformanceTableQuery<K>,
  ): Promise<PerformanceTablePages[K]> {
    const path = kind === 'search_pages' ? 'search-pages' : kind;
    return firstValueFrom(
      this.http.get<PerformanceTablePages[K]>(`${this.base()}/${path}${queryString(query)}`),
    );
  }

  /** A plain link: the browser sends the session cookie, and the file downloads. */
  exportHref(query: PerformanceExportQuery): string {
    return `${this.base()}/export${queryString(query)}`;
  }
}
