/**
 * My stack, step A3: the match set and the "Works with my stack" filter (AECI-2217,
 * `docs/MY_STACK_SPEC.md` §13, `API_CONTRACTS.md` §6.8a).
 *
 * A page product MATCHES a stack product when a live edge joins the two. "Every
 * integration counts toward a match" (§2), so both delivered arms count:
 *
 * - an `integrations` row with one endpoint on each side, either orientation;
 * - a `connector_evidenced_pairs` row with one endpoint on each side.
 *
 * An edge counts only while it is live (`lib/live-integration.ts`): not retired, not
 * vetoed by an endpoint vendor, and no endpoint or connector hidden. A self-edge (the
 * same product at both ends) is never a match. A connector that only powers an edge is
 * not an endpoint of it, so powering does not count. Only LISTED stack products count
 * (`stackListedOn`, §3): a saved product that left the catalog matches nothing.
 *
 * The filter and the match set read the same edges ({@link EDGE_SIDES}). The filter is
 * a WHERE clause handed to `readProductsPage`. It narrows the set and never touches the
 * ORDER BY (§13), which is why the stack tables stay off the ranking firewall's modules
 * (`ranking-firewall.spec.ts`).
 *
 * The one exception is the reader's own "Most matches with my stack" order (AECI-2564,
 * ruled 2026-12-16): {@link readStackProductsByMatches}. Only the signed-in stack endpoint
 * passes it, only when the reader picks it, and it reads the reader's own list. It is
 * a sort the reader chose, like "Name (A–Z)", not a ranking: no public list, search
 * record or cached page ever reads it.
 *
 * Every id list goes in as ONE JSON bound parameter through `json_each(?)`: D1 caps a
 * statement at 100 bound parameters and a page is up to 100 ids.
 *
 * Nothing here logs. The route wraps every handler in `withScrubbedErrors` (§4.6).
 */

import {
  integrationAgreement,
  type AgreementState,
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
  products,
  stackGroups,
  stackItems,
} from '../db/schema';
import { textAsc } from './collation';
import {
  buildProductsWhere,
  connectorEvidencedPairDetailConfig,
  partnerProductLinkConfig,
  productListConfig,
  toProductListItem,
  productDetailIntegrationConfig,
  toProductIntegrationItem,
  toProductIntegrationItemFromEvidencedPair,
} from './drizzle-helpers';
import { liveEvidencedPairWhere, liveIntegrationWhere } from './live-integration';
import { stackListedOn } from './my-stack';
import { runBatch } from '../db/batch';
import { jsonEach } from '../db/dialect';

/** The saved product, under its own name so it never shadows an outer `products`. */
const stackProduct = alias(products, 'stack_product');

/**
 * The caller's LISTED stack product ids, as a subquery. `groupIds` scopes it to the
 * union of some of the caller's groups. A product in two of them appears twice, which
 * an `IN` does not mind. The profile id is the session's and nothing else (§4.1).
 */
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
  return sql`${column} IN (SELECT value FROM ${jsonEach(JSON.stringify(ids))})`;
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

/**
 * The filter: `products.id` is the far end of a live edge whose near end is in the
 * stack (or the union of the given groups). Four `IN` legs, one per arm and side, so
 * each leg reads its endpoint index. It removes products and orders nothing.
 */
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

/**
 * What the browse reads are scoped to (AECI-2564). `groupIds` absent is the whole
 * stack. `match` says how two or more groups combine.
 */
export interface StackScope {
  readonly groupIds?: readonly string[];
  readonly match: StackGroupMatch;
}

/**
 * The ticked groups as the caller holds them now, read in one batch: how many are the
 * caller's, and which of those hold at least one listed product. Another account's
 * group and a missing one both count as not found, so the two answer alike.
 */
export async function readStackScopeGroups(
  db: Db,
  profileId: string,
  groupIds: readonly string[],
): Promise<{ readonly found: number; readonly withListed: readonly string[] }> {
  const [own, listed] = await runBatch(db, [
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

/**
 * The filter for a scope. `withListed` is the ticked groups that hold a listed product
 * ({@link readStackScopeGroups}).
 *
 *  - The whole stack, or `any`: the union of the groups, one {@link stackPartnerWhere}.
 *  - `all` with two or more groups that hold a listed product: one
 *    {@link stackPartnerWhere} per such group, ANDed. A ticked group with no listed
 *    product is left out, so it can never empty the list on its own (the page never
 *    offers one, but another tab can empty it). With one such group `all` is that
 *    group, and with none it is the union, which matches nothing.
 */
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

/**
 * The edges in scope as two CTEs (AECI-2564): `stack_edge` is every live edge with a
 * listed stack product in scope at its near end, one row per edge and direction (four
 * `UNION ALL` legs, one per arm and side, each reading its endpoint index for the
 * reader's stack products only). `stack_count` is, per far-end product, the number of
 * distinct stack products those edges reach: the number its row's match line shows.
 */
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

/**
 * One page of the filtered list in "Most matches with my stack" order (AECI-2564, ruled
 * 2026-12-16): the reader's own order. A product's key is the number of distinct listed
 * stack products in scope (the union of the ticked groups, or the whole stack) a live
 * edge joins it to. The most first, then `textAsc(name)`, then `id ASC`, so the order
 * is total and pages cleanly (`API_CONTRACTS.md` §3.2). It reads nothing about a plan,
 * a vendor or another reader.
 *
 * Same answer as `readProductsPage` with this order: the same filters
 * (`buildProductsWhere`), the same `narrow` clause for the total, the same row config
 * and mapper. Built here rather than as an ORDER BY handed to that builder, because the
 * relational query cannot carry a CTE, and a correlated count there read the stack's
 * edges twice (once for the filter, once for the order): 7,651 rows against 4,020
 * unsorted for a 40-product stack on a production-sized catalog. Here the edges are
 * read once:
 *
 *  1. In one batch: the page's ids in order, from the CTEs joined to `products` (the
 *     join is the filter for the whole stack and `any`; `all` adds `narrow`), and the
 *     total, the same statement `readProductsPage` runs.
 *  2. The rows for those ids, mapped as the public list maps them, put in that order.
 *
 * Two round trips, no query per row.
 */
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

  const [pageRows, countRows] = await runBatch(db, [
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

/**
 * `GET /api/account/stack/matches`: for each page product, the stack products a live
 * edge joins it to, each with the roll-up of the edges' agreement states. One D1 round
 * trip: the caller's listed stack ids and both arms' edges in one batch.
 *
 * The agreement per edge is the product page row's own (`toProductIntegrationItem`,
 * `toProductIntegrationItemFromEvidencedPair`): `computeAgreement` per public, unrefuted
 * claim, then `integrationAgreement`. Two edges to one stack product roll up the same
 * way, so the weakest decides and a conflict wins (AECI-1781).
 */
export async function readStackMatches(
  db: Db,
  profileId: string,
  pageIds: readonly string[],
): Promise<StackMatchesResponse> {
  const stack = () => listedStackProductIds(db, profileId);
  const [stackRows, integrationRows, pairRows] = await runBatch(db, [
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
