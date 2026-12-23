/**
 * Phase 2.8 (AECI-54) products endpoints — Drizzle/D1 (ADR 0016 / AECI-253).
 *
 *   GET /api/products         — paginated, filterable, sortable list.
 *   GET /api/products/:slug   — single product detail with full hydration.
 *
 * Contracts:
 *   - Query shape: `ProductsListQuerySchema` from `@aeci/shared`.
 *   - Response shape: `ProductsListResponseSchema` (list) / `ProductDetailSchema`
 *     (detail). Hydration depth per `docs/API_CONTRACTS.md` §3.4.
 *   - Sort defaults & direction: §7.4 (resolved by `lib/sort.ts`).
 *   - `Cache-Control: private, no-store` applied by `json()`.
 */

import {
  ProductDetailSchema,
  ProductsListQuerySchema,
  ProductsListResponseSchema,
  type ProductDetail,
  type ProductsListQuery,
  type ProductsListResponse,
} from '@aeci/shared';
import { and, asc, count, desc, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb, type Db } from '../db/client';
import {
  connectorEvidencedPairs,
  fieldHides,
  integrations,
  productCategories,
  productVendors,
  products,
  reviews,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { textAsc } from '../lib/collation';
import { reachablePartnerProductIdsQuery, toReachablePartnerIds } from '../lib/connector-reach';
import {
  buildProductsWhere,
  EMBED_REVIEWS_PAGE_SIZE,
  productDetailConfig,
  productListConfig,
  publicReviewColumns,
  toProductDetail,
  toProductListItem,
} from '../lib/drizzle-helpers';
import { maskProductDetail } from '../lib/field-hide-mask';
import {
  evidencedPairHidesQuery,
  groupHides,
  integrationHidesQuery,
  productHidesQuery,
  vendorHidesQuery,
} from '../lib/field-hides';
import { visibleProductWhere } from '../lib/listing-visibility';
import {
  evidencedPairCorrectionsQuery,
  groupCorrections,
  integrationCorrectionsQuery,
  productCorrectionsQuery,
} from '../lib/field-corrections';
import { reportMissingVendors, validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import { productExtensionQueries } from '../lib/product-extensions';
import {
  inModuleFamilyOf,
  productModuleQueries,
  withProductModuleFields,
} from '../lib/product-module-read';
import { groupVendorResponses, publishedVendorResponsesQuery } from '../lib/review-responses';
import {
  attachReviewExtras,
  groupReviewUpdates,
  publishedReviewUpdatesQuery,
} from '../lib/review-updates';
import { resolveProductOrderBy } from '../lib/sort';
import { orderUsefulness, phaseDisplayOrdersQuery, toPhaseOrderMap } from '../lib/usefulness-order';

/**
 * One page of the products list: the filters, the sort, the paging and the total. The
 * one builder behind `GET /api/products` and the "Works with my stack" filter
 * (`GET /api/account/stack/products`, AECI-2217), so the two cannot drift.
 *
 * `narrow` is an extra WHERE clause ANDed onto the filters. It can only remove
 * products. It never reaches the ORDER BY, which comes from `query.sort` alone (and the
 * `search` text, for the picker-only `name_prefix`)
 * (`MY_STACK_SPEC.md` §13: the filter changes which products appear, never their order).
 *
 * With `narrow` the page's ids are picked first and only those rows load their vendors
 * (AECI-2659). SQLite works out a row's relations before it sorts, so the one-step form
 * read the vendors of every match to show one page of them.
 */
export async function readProductsPage(
  db: Db,
  query: ProductsListQuery,
  narrow?: SQL,
): Promise<ProductsListResponse> {
  const filters = buildProductsWhere(db, query);
  const where = narrow ? and(filters, narrow) : filters;
  const orderBy = resolveProductOrderBy(query.sort, query.search);
  const offset = (query.page - 1) * query.perPage;
  const pageWhere = narrow
    ? inArray(
        products.id,
        db
          .select({ id: products.id })
          .from(products)
          .where(where)
          .orderBy(...orderBy)
          .limit(query.perPage)
          .offset(offset),
      )
    : where;

  const [rows, countRows] = await Promise.all([
    db.query.products.findMany({
      ...productListConfig,
      where: pageWhere,
      orderBy,
      limit: query.perPage,
      offset: narrow ? 0 : offset,
    }),
    db.select({ value: count() }).from(products).where(where),
  ]);

  return {
    data: rows.map(toProductListItem),
    page: query.page,
    perPage: query.perPage,
    total: countRows[0]?.value ?? 0,
  };
}

export function createProductsListHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const query = ProductsListQuerySchema.parse(
      Object.fromEntries(new URL(c.req.url).searchParams),
    );

    const { db } = dbFor(c.env);
    const body = await readProductsPage(db, query);

    reportMissingVendors(c, body.data);

    validateResponseInDev(c.env, () => {
      ProductsListResponseSchema.parse(body);
    });

    return json(body);
  };
}

/**
 * The product's id as a scalar subquery on `products_slug` (AECI-1507). Every
 * product-detail read keys on this rather than on a fetched id, so all of them run
 * in one `db.batch`: one D1 round trip, one connection. An unknown slug makes it
 * NULL, and every keyed read then returns nothing.
 */
function productIdBySlug(db: Db, slug: string): SQL {
  // AECI-1238: a hidden product resolves to NULL, so every keyed read is empty too.
  return sql`${db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.slug, slug), visibleProductWhere))}`;
}

/**
 * `related_products`: the first 6 products, A to Z by name, sharing at least one
 * category with the page product, excluding itself. Ruling R1 (AECI-1732): the list
 * was never on a page before AECI-1785, so it is a new list and reads A to Z. The
 * name is case-folded (`textAsc`) and `id` breaks a tie, so the cut at six is total.
 * Neither input reads a plan: a rename is a correction request, and category
 * membership is a Free capability. A product with no category has none.
 */
function relatedProductsQuery(db: Db, productId: SQL) {
  const pageCategories = db
    .select({ id: productCategories.categoryId })
    .from(productCategories)
    .where(eq(productCategories.productId, productId));
  return db.query.products.findMany({
    ...productListConfig,
    where: and(
      ne(products.id, productId),
      // AECI-1238: a hidden product is never a related product.
      visibleProductWhere,
      inArray(
        products.id,
        db
          .select({ id: productCategories.productId })
          .from(productCategories)
          .where(inArray(productCategories.categoryId, pageCategories)),
      ),
    ),
    orderBy: [textAsc(products.name), asc(products.id)],
    limit: 6,
  });
}

export function createProductDetailHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const slug = c.req.param('slug');
    if (!slug) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing product slug', { field: 'slug' });
    }

    const { db } = dbFor(c.env);
    const productId = productIdBySlug(db, slug);
    // First page of approved reviews, newest-first; `id` tiebreaks ties. The reply
    // query below reads the same page as a subquery, so the two must keep the same
    // where, order and limit.
    const approvedReviewsWhere = and(
      eq(reviews.productId, productId),
      eq(reviews.status, 'approved'),
    );
    const firstReviewPageIds = db
      .select({ id: reviews.id })
      .from(reviews)
      .where(approvedReviewsWhere)
      .orderBy(desc(reviews.createdAt), asc(reviews.id))
      .limit(EMBED_REVIEWS_PAGE_SIZE);
    const extensionQueries = productExtensionQueries(db, productId);
    const moduleQueries = productModuleQueries(db, productId);

    // One `db.batch`, so one D1 round trip (AECI-1507). Every statement keys on
    // the slug subquery, so none waits on another's result.
    const [
      [row],
      relatedProducts,
      reviewRows,
      replyRows,
      updateRows,
      reachRows,
      extensionHosts,
      extensions,
      phaseRows,
      productCorrections,
      integrationCorrections,
      evidencedCorrections,
      productHideRows,
      integrationHideRows,
      evidencedHideRows,
      vendorHideRows,
      moduleOfRows,
      moduleRows,
      siblingRows,
      dataObjectRows,
      sharedAsSourceRows,
      sharedAsTargetRows,
      sharedPairsAsARows,
      sharedPairsAsBRows,
    ] = await db.batch([
      // `findMany` with `limit: 1`, never `findFirst`: drizzle 0.45's D1 batch maps
      // an empty `findFirst` result as `[undefined]` and throws, so an unknown slug
      // would 500 instead of 404 (`test/d1.ts` mirrors the crash).
      db.query.products.findMany({
        ...productDetailConfig,
        // AECI-1238: a hidden product 404s, exactly like an unknown slug.
        where: and(eq(products.slug, slug), visibleProductWhere),
        limit: 1,
      }),
      relatedProductsQuery(db, productId),
      db.query.reviews.findMany({
        columns: publicReviewColumns,
        where: approvedReviewsWhere,
        orderBy: [desc(reviews.createdAt), asc(reviews.id)],
        limit: EMBED_REVIEWS_PAGE_SIZE,
      }),
      // Published vendor replies for that page, through the one §11c.11 predicate
      // the reviews list also uses (§11c.14, AECI-1178).
      publishedVendorResponsesQuery(db, firstReviewPageIds),
      // Approved reviewer updates for the same page (AECI-1613), through the one
      // predicate the reviews list also uses.
      publishedReviewUpdatesQuery(db, firstReviewPageIds),
      // §13.7's reach count (AECI-892). Its own statement rather than an entry in
      // `productDetailConfig`, because the relational `with:` hydrates ROWS and
      // this needs an aggregate.
      reachablePartnerProductIdsQuery(db, productId),
      // §13.3b (AECI-710): hosts this product is built within, and the products
      // built within it. Not integrations; see `lib/product-extensions.ts`.
      extensionQueries.hosts,
      extensionQueries.extensions,
      // "How teams use it" phase groups sort by the vocabulary's lifecycle
      // order, which the stored block does not carry (`lib/usefulness-order.ts`).
      phaseDisplayOrdersQuery(db),
      // AECi's corrections (AECI-1614), three statements on the slug subquery. They add
      // no round trip and no query per row. The endpoint rows only: the powered hub
      // renders no caption.
      productCorrectionsQuery(db, eq(products.id, productId)),
      integrationCorrectionsQuery(
        db,
        or(
          eq(integrations.sourceProductId, productId),
          eq(integrations.targetProductId, productId),
          // §14.10 (AECI-2344): a "Through {platform}" row carries its corrections as a
          // direct row does, so the key widens to the family as the hides key does.
          inModuleFamilyOf(db, productId, integrations.sourceProductId),
          inModuleFamilyOf(db, productId, integrations.targetProductId),
        ),
      ),
      evidencedPairCorrectionsQuery(
        db,
        or(
          eq(connectorEvidencedPairs.productAId, productId),
          eq(connectorEvidencedPairs.productBId, productId),
          // AECI-2407: a connector-delivered pair in the "Through {platform}" lane, filed
          // on the platform or a sibling, carries its corrections as on its own page.
          inModuleFamilyOf(db, productId, connectorEvidencedPairs.productAId),
          inModuleFamilyOf(db, productId, connectorEvidencedPairs.productBId),
        ),
      ),
      // AECi's active value hides (AECI-1238 §11d.7), masked below: the product, every
      // row the page renders (endpoint and powered), and its vendors' two facts in
      // `vendor_facts`. Same keys as the reads above, so no round trip is added.
      productHidesQuery(db, eq(products.id, productId)),
      integrationHidesQuery(
        db,
        or(
          eq(integrations.sourceProductId, productId),
          eq(integrations.targetProductId, productId),
          eq(integrations.poweredByProductId, productId),
          // §14.8 (AECI-2344): the "Through {platform}" lane's rows, filed on the
          // platform or a sibling. A hide masks a shared row as it masks a direct one.
          inModuleFamilyOf(db, productId, integrations.sourceProductId),
          inModuleFamilyOf(db, productId, integrations.targetProductId),
        ),
      ),
      evidencedPairHidesQuery(
        db,
        or(
          eq(connectorEvidencedPairs.productAId, productId),
          eq(connectorEvidencedPairs.productBId, productId),
          eq(connectorEvidencedPairs.connectorProductId, productId),
          // AECI-2407: the lane's connector-delivered pairs. A hide masks them as it
          // masks the pair on its own record's page.
          inModuleFamilyOf(db, productId, connectorEvidencedPairs.productAId),
          inModuleFamilyOf(db, productId, connectorEvidencedPairs.productBId),
        ),
      ),
      vendorHidesQuery(
        db,
        and(
          inArray(
            vendors.id,
            db
              .select({ id: productVendors.vendorId })
              .from(productVendors)
              .where(eq(productVendors.productId, productId)),
          ),
          inArray(fieldHides.field, ['company_size', 'ownership_type']),
        ),
      ),
      // §14.5, §14.8, §14.9 (AECI-2344): the module relation, the data lists and the
      // "Through {platform}" lane's superset. Eight statements on the slug subquery, so
      // they add no round trip. See `lib/product-module-read.ts`. AECI-2407: the last
      // two read the connector-delivered pairs.
      moduleQueries.moduleOf,
      moduleQueries.modules,
      moduleQueries.siblings,
      moduleQueries.dataObjects,
      moduleQueries.sharedAsSource,
      moduleQueries.sharedAsTarget,
      moduleQueries.sharedPairsAsA,
      moduleQueries.sharedPairsAsB,
    ]);

    if (!row) throw notFoundError('product', { slug });

    const corrections = groupCorrections(
      productCorrections,
      integrationCorrections,
      evidencedCorrections,
    );
    const unmasked = toProductDetail(
      row,
      relatedProducts,
      attachReviewExtras(
        reviewRows,
        groupVendorResponses(replyRows),
        groupReviewUpdates(updateRows),
      ),
      toReachablePartnerIds(reachRows),
      { hosts: extensionHosts, extensions },
      corrections,
    );
    // §14.5, §14.8, §14.9, §14.14 (AECI-2344): the module relation, the lane and the
    // "Data it holds" caption, applied before the hides so a shared row is masked too.
    const detail = maskProductDetail(
      withProductModuleFields(unmasked, row, corrections, {
        moduleOf: moduleOfRows,
        modules: moduleRows,
        siblings: siblingRows,
        dataObjects: dataObjectRows,
        sharedAsSource: sharedAsSourceRows,
        sharedAsTarget: sharedAsTargetRows,
        sharedPairsAsA: sharedPairsAsARows,
        sharedPairsAsB: sharedPairsAsBRows,
      }),
      groupHides(productHideRows, integrationHideRows, evidencedHideRows, vendorHideRows),
    );
    const body: ProductDetail = {
      ...detail,
      usefulness: orderUsefulness(detail.usefulness, toPhaseOrderMap(phaseRows)),
    };

    reportMissingVendors(c, [
      body,
      ...body.related_products,
      ...body.extension_of,
      ...body.extensions,
      ...(body.module_of ? [body.module_of] : []),
      ...body.modules,
    ]);

    validateResponseInDev(c.env, () => {
      ProductDetailSchema.parse(body);
    });

    return json(body);
  };
}
