/**
 * The My stack match reads as they were before AECI-2659, kept for one purpose:
 * `lib/my-stack-equivalence.spec.ts` checks that the reads that replaced them give the
 * same answers. Nothing in the app imports this. It is the simple statement of the rule
 * (one WHERE clause, the live predicate as written), so when the matching rule changes on
 * purpose, change it here too. If that becomes a burden, delete both files.
 *
 * {@link listBefore} and {@link facetCountsBefore} are the old halves of
 * `readProductsPage` and `readProductFacets`.
 */

import {
  integrationAgreement,
  type AgreementState,
  type ProductFacetsQuery,
  type ProductsListQuery,
  type ProductsListResponse,
  type StackGroupMatch,
  type StackMatch,
  type StackMatchesResponse,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import { and, asc, count, desc, eq, ne, or, sql, type Column, type SQL } from 'drizzle-orm';
import { alias, unionAll } from 'drizzle-orm/sqlite-core';

import type { Db } from '../db/client';
import {
  connectorEvidencedPairs,
  integrations,
  productAudiences,
  productCategories,
  productPhases,
  products,
  productTrades,
  stackGroups,
  stackItems,
} from '../db/schema';
import { textAsc } from '../lib/collation';
import {
  buildProductsWhere,
  connectorEvidencedPairDetailConfig,
  partnerProductLinkConfig,
  productListConfig,
  toProductListItem,
  productDetailIntegrationConfig,
  toProductIntegrationItem,
  toProductIntegrationItemFromEvidencedPair,
} from '../lib/drizzle-helpers';
import { liveEvidencedPairWhere, liveIntegrationWhere } from '../lib/live-integration';
import { stackListedOn } from '../lib/my-stack';
import { resolveProductOrderBy } from '../lib/sort';

/** The saved product, under its own name so it never shadows an outer `products`. */
const stackProduct = alias(products, 'stack_product');

export function listedStackProductIds(db: Db, profileId: string, groupIds?: readonly string[]) {
  return db
    .select({ id: stackItems.productId })
    .from(stackItems)
    .innerJoin(stackProduct, eq(stackProduct.id, stackItems.productId))
    .where(
      and(
        eq(stackItems.profileId, profileId),
        stackListedOn(stackProduct),
        groupIds === undefined ? undefined : inJsonIds(stackItems.groupId, groupIds),
      ),
    );
}

/** `column IN (the JSON array's values)`: one bound parameter, whatever the length. */
function inJsonIds(column: Column, ids: readonly string[]): SQL {
  return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
}

/** One live edge's two endpoint columns, for each arm. */
const EDGE_SIDES = [
  {
    table: integrations,
    live: liveIntegrationWhere,
    a: integrations.sourceProductId,
    b: integrations.targetProductId,
  },
  {
    table: connectorEvidencedPairs,
    live: liveEvidencedPairWhere,
    a: connectorEvidencedPairs.productAId,
    b: connectorEvidencedPairs.productBId,
  },
] as const;

export function stackPartnerWhere(db: Db, profileId: string, groupIds?: readonly string[]): SQL {
  const legs: SQL[] = [];
  for (const { table, live, a, b } of EDGE_SIDES) {
    for (const [near, far] of [
      [a, b],
      [b, a],
    ] as const) {
      legs.push(
        sql`${products.id} IN (${db
          .select({ id: far })
          .from(table)
          .where(
            and(
              live,
              ne(a, b),
              sql`${near} IN (${listedStackProductIds(db, profileId, groupIds)})`,
            ),
          )})`,
      );
    }
  }
  return or(...legs)!;
}

export interface StackScope {
  readonly groupIds?: readonly string[];
  readonly match: StackGroupMatch;
}

export async function readStackScopeGroups(
  db: Db,
  profileId: string,
  groupIds: readonly string[],
): Promise<{ readonly found: number; readonly withListed: readonly string[] }> {
  const [own, listed] = await db.batch([
    db
      .select({ id: stackGroups.id })
      .from(stackGroups)
      .where(and(eq(stackGroups.profileId, profileId), inJsonIds(stackGroups.id, groupIds))),
    db
      .selectDistinct({ id: stackItems.groupId })
      .from(stackItems)
      .innerJoin(stackProduct, eq(stackProduct.id, stackItems.productId))
      .where(
        and(
          eq(stackItems.profileId, profileId),
          stackListedOn(stackProduct),
          inJsonIds(stackItems.groupId, groupIds),
        ),
      ),
  ]);
  const withListed = new Set(listed.flatMap((r) => (r.id === null ? [] : [r.id])));
  // The request's order, so the SQL built from it is the same for the same request.
  return { found: own.length, withListed: groupIds.filter((id) => withListed.has(id)) };
}

export function stackScopeWhere(
  db: Db,
  profileId: string,
  scope: StackScope,
  withListed: readonly string[],
): SQL {
  if (scope.groupIds === undefined) return stackPartnerWhere(db, profileId);
  if (scope.match === 'all' && withListed.length >= 2) {
    return and(...withListed.map((id) => stackPartnerWhere(db, profileId, [id])))!;
  }
  return stackPartnerWhere(db, profileId, scope.groupIds);
}

function stackCountCtes(db: Db, profileId: string, scope: StackScope) {
  const legs = EDGE_SIDES.flatMap(({ table, live, a, b }) =>
    (
      [
        [a, b],
        [b, a],
      ] as const
    ).map(([near, far]) =>
      db
        .select({ far: sql<string>`${far}`.as('far'), near: sql<string>`${near}`.as('near') })
        .from(table)
        .where(
          and(
            live,
            ne(a, b),
            sql`${near} IN (${listedStackProductIds(db, profileId, scope.groupIds)})`,
          ),
        ),
    ),
  );
  const [first, second, ...rest] = legs;
  const edges = db.$with('stack_edge').as(unionAll(first!, second!, ...rest));
  const counts = db.$with('stack_count').as(
    db
      .select({
        far: edges.far,
        matches: sql<number>`count(DISTINCT ${edges.near})`.as('matches'),
      })
      .from(edges)
      .groupBy(sql`${edges.far}`),
  );
  return { edges, counts };
}

export async function readStackProductsByMatches(
  db: Db,
  profileId: string,
  query: ProductsListQuery,
  scope: StackScope,
  narrow: SQL,
): Promise<ProductsListResponse> {
  const filters = buildProductsWhere(db, query);
  const where = and(filters, narrow);
  const { edges, counts } = stackCountCtes(db, profileId, scope);
  const offset = (query.page - 1) * query.perPage;
  // `all` needs a match in each group, which the join alone does not say.
  const allMode = scope.match === 'all' && (scope.groupIds?.length ?? 0) >= 2;

  const [pageRows, countRows] = await db.batch([
    db
      .with(edges, counts)
      .select({ id: products.id })
      .from(counts)
      .innerJoin(products, eq(products.id, counts.far))
      .where(allMode ? where : filters)
      .orderBy(desc(counts.matches), textAsc(products.name), asc(products.id))
      .limit(query.perPage)
      .offset(offset),
    db.select({ value: count() }).from(products).where(where),
  ]);

  const ids = pageRows.map((r) => r.id);
  const rows =
    ids.length === 0
      ? []
      : await db.query.products.findMany({
          ...productListConfig,
          where: inJsonIds(products.id, ids),
        });
  const position = new Map(ids.map((id, i) => [id, i]));
  rows.sort((x, y) => position.get(x.id)! - position.get(y.id)!);

  return {
    data: rows.map(toProductListItem),
    page: query.page,
    perPage: query.perPage,
    total: countRows[0]?.value ?? 0,
  };
}

/** The integration read the match set maps: the product page's endpoint config, with
 *  both endpoints loaded as partners, because either one can be the stack side. */
const matchIntegrationConfig = {
  ...productDetailIntegrationConfig,
  with: {
    ...productDetailIntegrationConfig.with,
    sourceProduct: partnerProductLinkConfig,
    targetProduct: partnerProductLinkConfig,
  },
} as const;

/** The evidenced-pair twin of {@link matchIntegrationConfig}. */
const matchEvidencedPairConfig = {
  ...connectorEvidencedPairDetailConfig,
  with: {
    ...connectorEvidencedPairDetailConfig.with,
    productA: partnerProductLinkConfig,
    productB: partnerProductLinkConfig,
  },
} as const;

interface PartnerLink {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

export async function readStackMatches(
  db: Db,
  profileId: string,
  pageIds: readonly string[],
): Promise<StackMatchesResponse> {
  const stack = () => listedStackProductIds(db, profileId);
  const [stackRows, integrationRows, pairRows] = await db.batch([
    stack(),
    db.query.integrations.findMany({
      ...matchIntegrationConfig,
      where: and(
        liveIntegrationWhere,
        ne(integrations.sourceProductId, integrations.targetProductId),
        or(
          and(
            inJsonIds(integrations.sourceProductId, pageIds),
            sql`${integrations.targetProductId} IN (${stack()})`,
          ),
          and(
            inJsonIds(integrations.targetProductId, pageIds),
            sql`${integrations.sourceProductId} IN (${stack()})`,
          ),
        ),
      ),
    }),
    db.query.connectorEvidencedPairs.findMany({
      ...matchEvidencedPairConfig,
      where: and(
        liveEvidencedPairWhere,
        ne(connectorEvidencedPairs.productAId, connectorEvidencedPairs.productBId),
        or(
          and(
            inJsonIds(connectorEvidencedPairs.productAId, pageIds),
            sql`${connectorEvidencedPairs.productBId} IN (${stack()})`,
          ),
          and(
            inJsonIds(connectorEvidencedPairs.productBId, pageIds),
            sql`${connectorEvidencedPairs.productAId} IN (${stack()})`,
          ),
        ),
      ),
    }),
  ]);

  const inStack = new Set(stackRows.map((r) => r.id));
  const onPage = new Set(pageIds);
  // page product id → stack product id → the partner and its edges' states.
  const found = new Map<
    string,
    Map<string, { partner: PartnerLink; states: Array<AgreementState | null> }>
  >();
  const record = (pageId: string, partner: PartnerLink, agreement: AgreementState | null): void => {
    let byPartner = found.get(pageId);
    if (!byPartner) found.set(pageId, (byPartner = new Map()));
    const entry = byPartner.get(partner.id);
    if (entry) entry.states.push(agreement);
    else
      byPartner.set(partner.id, {
        partner: { id: partner.id, name: partner.name, slug: partner.slug },
        states: [agreement],
      });
  };

  for (const raw of integrationRows) {
    const { sourceProduct: source, targetProduct: target } = raw;
    // Both orientations: when both endpoints are on the page and in the stack, each
    // matches the other.
    if (onPage.has(source.id) && inStack.has(target.id)) {
      record(source.id, target, toProductIntegrationItem(raw, true).agreement);
    }
    if (onPage.has(target.id) && inStack.has(source.id)) {
      record(target.id, source, toProductIntegrationItem(raw, false).agreement);
    }
  }
  for (const raw of pairRows) {
    const { productA: a, productB: b } = raw;
    if (onPage.has(a.id) && inStack.has(b.id)) {
      record(a.id, b, toProductIntegrationItemFromEvidencedPair(raw, a.id).agreement);
    }
    if (onPage.has(b.id) && inStack.has(a.id)) {
      record(b.id, a, toProductIntegrationItemFromEvidencedPair(raw, b.id).agreement);
    }
  }

  return {
    data: pageIds.map((productId) => ({
      product_id: productId,
      matches: [...(found.get(productId)?.values() ?? [])]
        .map(
          ({ partner, states }): StackMatch => ({
            product: partner,
            agreement: integrationAgreement(
              states.flatMap((agreement) => (agreement ? [{ agreement }] : [])),
            ),
          }),
        )
        .sort(
          (x, y) =>
            compareText(x.product.name, y.product.name) ||
            (x.product.id < y.product.id ? -1 : x.product.id > y.product.id ? 1 : 0),
        ),
    })),
  };
}

/** The list, its rows and its total each running the whole match. */
export async function listBefore(
  db: Db,
  query: ProductsListQuery,
  narrow: SQL,
): Promise<ProductsListResponse> {
  const where = and(buildProductsWhere(db, query), narrow);
  const rows = await db.query.products.findMany({
    ...productListConfig,
    where,
    orderBy: resolveProductOrderBy(query.sort, query.search),
    limit: query.perPage,
    offset: (query.page - 1) * query.perPage,
  });
  const [total] = await db.select({ value: count() }).from(products).where(where);
  return {
    data: rows.map(toProductListItem),
    page: query.page,
    perPage: query.perPage,
    total: total?.value ?? 0,
  };
}

const DIMENSIONS = [
  ['category', 'categories', productCategories, productCategories.categoryId],
  ['audience', 'audiences', productAudiences, productAudiences.audienceId],
  ['phase', 'phases', productPhases, productPhases.phaseId],
  ['trade', 'trades', productTrades, productTrades.tradeId],
] as const;

/** Per dimension, term id to count, zeros left out. */
export async function facetCountsBefore(
  db: Db,
  query: ProductFacetsQuery,
  narrow: SQL,
): Promise<Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, number>> = {};
  for (const [dimension, key, link, termId] of DIMENSIONS) {
    const rows = await db
      .select({ termId: sql<string>`${termId}`, value: count() })
      .from(link)
      .innerJoin(products, eq(products.id, link.productId))
      .where(and(buildProductsWhere(db, query, dimension), narrow))
      .groupBy(termId);
    out[key] = Object.fromEntries(rows.map((r) => [r.termId, r.value]));
  }
  return out;
}
