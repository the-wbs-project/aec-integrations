import { InjectionToken } from '@angular/core';

import type {
  PerformancePairsPage,
  PerformanceProductsPage,
  PerformanceZeroMode,
  VendorPerformanceCompositionResponse,
  VendorPerformanceResponse,
} from '@aeci/shared/api/vendor-performance';
import type { PairTableSort, ProductTableSort } from '@aeci/shared/api/vendor-performance-rules';

/**
 * Where the Performance page gets its data (AECI-941, `VENDOR_PERFORMANCE_SPEC.md` §5.1).
 *
 * The page is one component with two mounts: the admin Insights tab now, the vendor
 * route at the handoff. It reads only through this token, so it holds no admin or
 * vendor-portal dependency of its own. Each mount provides a source: the admin tab an
 * HTTP source over `GET /api/admin/vendors/:id/performance...`, the preview route a
 * fixture source. Swapping one for the other is a one-provider change.
 *
 * **Types only from the contract.** The page is lazy, and one value import from
 * `vendor-performance.ts` would pull zod into its chunk. Constants come from the
 * zod-free `vendor-performance-rules.ts`.
 */

/** The page's own filters (§4.1). Both days or neither; `product` is an owned product id. */
export interface PerformanceQuery {
  readonly from?: string;
  readonly to?: string;
  readonly product?: string;
}

export type PerformanceTableKind = 'products' | 'pairs';

/** The sort keys each table accepts. */
export interface PerformanceTableSorts {
  products: ProductTableSort;
  pairs: PairTableSort;
}

/** The rows each table returns. */
export interface PerformanceTablePages {
  products: PerformanceProductsPage;
  pairs: PerformancePairsPage;
}

/** One page of a table: the summary query plus sort, direction, slice, search and zero mode. */
export interface PerformanceTableQuery<K extends PerformanceTableKind> extends PerformanceQuery {
  readonly sort: PerformanceTableSorts[K];
  readonly dir: 'asc' | 'desc';
  readonly offset: number;
  readonly limit: number;
  readonly q?: string;
  readonly zero?: PerformanceZeroMode;
}

export interface PerformanceSource {
  /** The summary: every section, and the first rows of each table. */
  summary(query: PerformanceQuery): Promise<VendorPerformanceResponse>;
  /** One page of the Products or Integrations table. */
  table<K extends PerformanceTableKind>(
    kind: K,
    query: PerformanceTableQuery<K>,
  ): Promise<PerformanceTablePages[K]>;
  /**
   * The CSV link for the query. The download button is a plain link to it. `null` while
   * the source has no export yet: the page says the download is not available yet.
   */
  exportHref(query: PerformanceQuery): string | null;
  /**
   * False while the source cannot produce suggestions yet, so an empty list reads as "not
   * available yet", not as "nothing to suggest". Absent means available.
   */
  readonly suggestionsAvailable?: boolean;
  /** Operator only, contract only: the panel that reads it waits for Chris's ruling. */
  composition?(query: PerformanceQuery): Promise<VendorPerformanceCompositionResponse>;
}

export const PERFORMANCE_SOURCE = new InjectionToken<PerformanceSource>('PERFORMANCE_SOURCE');

/**
 * The vendor endpoint's gate refused the read (§4.3, `analytics.view`). A source
 * rejects with this so the vendor mount can render the "No entitlement" state
 * (§5.3). The admin read has no capability gate, so the operator mount never sees it.
 * `connectorOnly` picks the connector wording, which must not imply the vendor can buy in.
 */
export class PerformanceNoEntitlementError extends Error {
  constructor(readonly connectorOnly: boolean) {
    super('Performance is not part of this plan');
    this.name = 'PerformanceNoEntitlementError';
  }
}

/**
 * Today's UTC day, `YYYY-MM-DD`. The period presets end yesterday (§5.2 item 1). A
 * token so the preview and the specs can pin the date their fixtures were made for.
 */
export const PERFORMANCE_TODAY = new InjectionToken<() => string>('PERFORMANCE_TODAY', {
  factory: () => () => new Date().toISOString().slice(0, 10),
});
