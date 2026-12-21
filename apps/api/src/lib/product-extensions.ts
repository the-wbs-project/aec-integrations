/**
 * The `product_extensions` read for product detail (AECI-710 / Stage 1.5 §13.3b).
 *
 * An extension is a product built INSIDE a host: a Revit add-in, a Dynamics 365
 * vertical. There is no boundary for data to cross, so the relation is not an
 * integration edge. It never joins `integrations_as_*`, and it never reaches
 * `integration_count` or any §13.5 lockstep site. This module is its only reader.
 */
import { and, asc, eq, inArray, ne, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import { productExtensions, products } from '../db/schema';

import { textAsc } from './collation';
import { productListConfig } from './drizzle-helpers';
import { visibleProductWhere } from './listing-visibility';
import { isExtensionRow, isModuleRow } from './product-relations';
import { runBatch } from '../db/batch';

/**
 * Both directions for `productId`, each sorted by name through `textAsc` with the
 * `id` tiebreaker (`API_CONTRACTS.md` §3.2). Two un-awaited queries, each a
 * subquery on the `product_extensions` primary key or its host index, which
 * product detail puts in its one `db.batch` (AECI-1507). `productId` may be a
 * scalar subquery (`productIdBySlug`) as well as an id.
 *
 * Unbounded on purpose. Production's largest host lists three extensions
 * (2026-09-23), and a silent cap would render an incomplete list with no way to
 * see the rest.
 */
export function productExtensionQueries(db: Db, productId: string | SQL) {
  const orderBy = [textAsc(products.name), asc(products.id)];
  return {
    hosts: db.query.products.findMany({
      ...productListConfig,
      // AECI-1238: a hidden host or extension is not listed.
      where: and(
        visibleProductWhere,
        inArray(
          products.id,
          db
            .select({ id: productExtensions.hostProductId })
            .from(productExtensions)
            .where(and(eq(productExtensions.productId, productId), isExtensionRow)),
        ),
      ),
      orderBy,
    }),
    extensions: db.query.products.findMany({
      ...productListConfig,
      where: and(
        visibleProductWhere,
        inArray(
          products.id,
          db
            .select({ id: productExtensions.productId })
            .from(productExtensions)
            .where(and(eq(productExtensions.hostProductId, productId), isExtensionRow)),
        ),
      ),
      orderBy,
    }),
  };
}

/**
 * Slugs of the parents `productId` names NOW, of every kind, plus a module's siblings,
 * for the promote cache-purge hook (`CACHE_STRATEGY.md` §3 rule 7, `STAGE_1_5_SPEC.md`
 * §14.12(c)). Read post-commit, so it is the pushed set.
 *
 * - An extension's host lists it under "Products built within".
 * - A module's platform lists it under "Products on {platform}" (AECI-2344).
 * - A module's siblings show the rows filed on it in their "Through {platform}" lane. A
 *   NEWLY linked module is the one case their embedded tags cannot reach, because
 *   their cached pages do not carry its tag yet.
 *
 * Two statements in one round trip. The name is kept from §13.3b so the promote hook
 * and the proposal accept stay one call each.
 */
export async function extensionHostSlugs(db: Db, productId: string): Promise<string[]> {
  const [parents, siblings] = await runBatch(db, [
    db
      .select({ slug: products.slug })
      .from(productExtensions)
      .innerJoin(products, eq(products.id, productExtensions.hostProductId))
      .where(eq(productExtensions.productId, productId)),
    db
      .select({ slug: products.slug })
      .from(productExtensions)
      .innerJoin(products, eq(products.id, productExtensions.productId))
      .where(
        and(
          isModuleRow,
          ne(productExtensions.productId, productId),
          inArray(
            productExtensions.hostProductId,
            db
              .select({ id: productExtensions.hostProductId })
              .from(productExtensions)
              .where(and(eq(productExtensions.productId, productId), isModuleRow)),
          ),
        ),
      ),
  ]);
  return [...new Set([...parents, ...siblings].map((r) => r.slug))];
}
