/**
 * Phase 3.10 (AECI-143) scoped facet-count endpoint — Drizzle/D1 (ADR 0016 /
 * AECI-253).
 *
 *   GET /api/products/facets — per taxonomy dimension, the count of products per
 *   term under the *other* active filters (disjunctive faceting).
 *
 * For each dimension the scoped count joins the dimension's link table to
 * `products`, applies `buildProductsWhere(query, dim)` (every active filter EXCEPT
 * that dimension's own clause), and groups by term. Terms are listed in editorial
 * order to match the flat list endpoints, except audiences, which read A to Z by name
 * (AECI-1242). A term with no matching product counts 0.
 *
 * `trades` (§5.5a / AECI-541) is the fourth dimension and behaves identically —
 * including the zero-count listing, which is the common case there: the facet is
 * sparse by design (`TRADES_VOCABULARY.md` §1.1). No publication gate is applied
 * here; the sidebar decides what to render.
 *
 * `connector_kinds` (AECI-1662) is the fifth group, the "Connector type" filter. It is
 * not a taxonomy: one entry per stored kind, always both, in vocabulary order, each
 * counting the products `connectorKindWhere` matches under the other active filters.
 */

import {
  CONNECTOR_KINDS,
  ProductFacetsQuerySchema,
  ProductFacetsResponseSchema,
  type ProductFacetsQuery,
  type ProductFacetsResponse,
} from '@aeci/shared';
import { and, asc, count, eq, sql, type SQL } from 'drizzle-orm';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Context } from 'hono';

import { getDb, type Db } from '../db/client';
import {
  productAudiences,
  productCategories,
  productPhases,
  products,
  productTrades,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
} from '../db/schema';
import type { Env } from '../env';
import { json } from '../http';
import { textAsc } from '../lib/collation';
import { displayOrderAsc } from '../lib/display-order';
import {
  buildProductsWhere,
  connectorKindWhere,
  toTaxonomyTermWithCount,
} from '../lib/drizzle-helpers';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';

type TermRow = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  displayOrder: number | null;
};

function withCounts(terms: TermRow[], counts: Array<{ termId: string; value: number }>) {
  const byTerm = new Map(counts.map((r) => [r.termId, r.value]));
  return terms.map((t) => toTaxonomyTermWithCount({ ...t, productCount: byTerm.get(t.id) ?? 0 }));
}

/**
 * The facet counts for one filter state. The one builder behind
 * `GET /api/products/facets` and its "Works with my stack" twin,
 * `GET /api/account/stack/products/facets` (AECI-2219), so the two cannot drift.
 *
 * `narrow` is an extra WHERE clause ANDed onto every count, the same clause
 * `readProductsPage` takes. It can only lower a count. The term lists and their order
 * never read it.
 *
 * With `narrow` the terms are counted here, not by a `GROUP BY` (AECI-2659). SQLite sorts
 * to group, and D1 bills the sorted rows as rows read, so grouping cost a second read of
 * every product-to-term row. `CROSS JOIN` holds SQLite to walking the narrowed products
 * and then their terms, never the whole link table.
 */
export async function readProductFacets(
  db: Db,
  query: ProductFacetsQuery,
  narrow?: SQL,
): Promise<ProductFacetsResponse> {
  // `and()` drops an undefined operand, so with no `narrow` each clause is the
  // public endpoint's own, unchanged.
  const where = (dim: Parameters<typeof buildProductsWhere>[2]) =>
    and(buildProductsWhere(db, query, dim), narrow);

  /** One dimension's counts: its products per term, under every other active filter. */
  const termCounts = async (
    dim: 'category' | 'audience' | 'phase' | 'trade',
    link: SQLiteTable,
    productId: SQLiteColumn,
    termId: SQLiteColumn,
  ): Promise<Array<{ termId: string; value: number }>> => {
    const term = sql<string>`${termId}`;
    const joined = eq(products.id, productId);
    if (!narrow) {
      return db
        .select({ termId: term, value: count() })
        .from(link)
        .innerJoin(products, joined)
        .where(where(dim))
        .groupBy(termId);
    }
    const links = await db
      .select({ termId: term })
      .from(products)
      .crossJoin(link)
      .where(and(joined, where(dim)));
    const tally = new Map<string, number>();
    for (const row of links) tally.set(row.termId, (tally.get(row.termId) ?? 0) + 1);
    return [...tally].map(([id, value]) => ({ termId: id, value }));
  };

  const [
    catTerms,
    catCounts,
    audTerms,
    audCounts,
    phaseTerms,
    phaseCounts,
    tradeTerms,
    tradeCounts,
    kindCounts,
  ] = await Promise.all([
    db
      .select({
        id: taxonomyCategories.id,
        slug: taxonomyCategories.slug,
        name: taxonomyCategories.name,
        description: taxonomyCategories.description,
        displayOrder: taxonomyCategories.displayOrder,
      })
      .from(taxonomyCategories)
      .orderBy(
        ...displayOrderAsc(taxonomyCategories.displayOrder),
        textAsc(taxonomyCategories.name),
      ),
    termCounts(
      'category',
      productCategories,
      productCategories.productId,
      productCategories.categoryId,
    ),
    db
      .select({
        id: taxonomyAudiences.id,
        slug: taxonomyAudiences.slug,
        name: taxonomyAudiences.name,
        description: taxonomyAudiences.description,
        displayOrder: taxonomyAudiences.displayOrder,
      })
      .from(taxonomyAudiences)
      // Audiences read A to Z, not in curated `display_order` (AECI-1242): that
      // order is disciplines then job titles, which reads as unsorted here.
      .orderBy(textAsc(taxonomyAudiences.name), asc(taxonomyAudiences.slug)),
    termCounts(
      'audience',
      productAudiences,
      productAudiences.productId,
      productAudiences.audienceId,
    ),
    db
      .select({
        id: taxonomyPhases.id,
        slug: taxonomyPhases.slug,
        name: taxonomyPhases.name,
        description: taxonomyPhases.description,
        displayOrder: taxonomyPhases.displayOrder,
      })
      .from(taxonomyPhases)
      .orderBy(...displayOrderAsc(taxonomyPhases.displayOrder), textAsc(taxonomyPhases.name)),
    termCounts('phase', productPhases, productPhases.productId, productPhases.phaseId),
    db
      .select({
        id: taxonomyTrades.id,
        slug: taxonomyTrades.slug,
        name: taxonomyTrades.name,
        description: taxonomyTrades.description,
        displayOrder: taxonomyTrades.displayOrder,
      })
      .from(taxonomyTrades)
      .orderBy(...displayOrderAsc(taxonomyTrades.displayOrder), textAsc(taxonomyTrades.name)),
    termCounts('trade', productTrades, productTrades.productId, productTrades.tradeId),
    db
      .select({ kind: products.connectorKind, value: count() })
      .from(products)
      .where(and(where('connector_kind'), connectorKindWhere(CONNECTOR_KINDS)))
      .groupBy(products.connectorKind),
  ]);

  return {
    categories: withCounts(catTerms, catCounts),
    audiences: withCounts(audTerms, audCounts),
    phases: withCounts(phaseTerms, phaseCounts),
    trades: withCounts(tradeTerms, tradeCounts),
    connector_kinds: CONNECTOR_KINDS.map((kind) => ({
      kind,
      product_count: kindCounts.find((row) => row.kind === kind)?.value ?? 0,
    })),
  };
}

export function createProductFacetsHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const query = ProductFacetsQuerySchema.parse(
      Object.fromEntries(new URL(c.req.url).searchParams),
    );
    const { db } = dbFor(c.env);
    const body = await readProductFacets(db, query);

    validateResponseInDev(c.env, () => {
      ProductFacetsResponseSchema.parse(body);
    });

    return json(body);
  };
}
