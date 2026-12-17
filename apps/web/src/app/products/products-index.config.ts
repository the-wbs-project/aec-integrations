/**
 * The `/products` listing REQUEST shape (AECI-746).
 *
 * Separate from `products-index.ts` on purpose. The prefetch resolver imports this.
 * When that resolver was eager, importing the request shape from the component
 * module dragged the whole `ProductsIndex` into the initial bundle (~100 kB over
 * the 1 MB budget). The resolver loads lazily since AECI-2465
 * (`core/lazy-resolver.ts`), but it runs before the component is needed, so it
 * stays small. The component's `meta` block also calls `canonicalUrl()`, which runs
 * `inject()` and fails route extraction with NG0203 at module scope.
 *
 * So this file holds only plain data. The component spreads it and adds the
 * `meta` / presentation half; the resolver takes it as-is. One definition of the
 * request means the prefetched request line and the requested one cannot diverge.
 */
import {
  PRODUCT_DEFAULT_SORT,
  PRODUCT_VALID_SORTS,
} from '../shared/listing-toolbar/product-sort-keys';
import type { PaginatedIndexRequestConfig } from '../shared/paginated-index/paginated-index-request';

export const PRODUCTS_INDEX_REQUEST: PaginatedIndexRequestConfig = {
  apiPath: '/api/products',
  // Shared with the toolbar's own option list (AECI-657), NOT re-listed here: a
  // literal set would let the control offer a key the controller rejects. Imported
  // from `product-sort-keys` rather than `product-sort-options` because that
  // sibling calls `$localize` and this file stays plain data — see above.
  validSorts: PRODUCT_VALID_SORTS,
  defaultSort: PRODUCT_DEFAULT_SORT,
  // AECI-143 / AECI-544 — taxonomy cross-filters set by the facet sidebar ride
  // the URL. Must stay in step with `DIMENSIONS` in `facet-sidebar.ts` and
  // `LISTING_CACHE_KEY_PARAMS` in `core/listing-cache-key-params.ts`. AECI-1662
  // adds the sidebar's "Connector type" list (`CONNECTOR_KIND_PARAM`). Every one is
  // part of the request line, so the SSR TransferState key carries it too.
  // AECI-2572: the four dimensions ride as term slug lists, the API's same names.
  passthroughParams: ['category', 'audience', 'phase', 'trade', 'connector_kind'],
};
