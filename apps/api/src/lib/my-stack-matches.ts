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
 * (`stackListedOn`, §3): a saved product that left the catalog matches nothing. Listed
 * and "not a hidden endpoint" are the same test, so the edge rule covers it.
 *
 * ── HOW IT READS (AECI-2659) ───────────────────────────────────────────────────
 *
 * D1 bills every row a statement reads, and a probe into another table or a subquery's
 * result is a row too. Until AECI-2659 the filter was a WHERE clause of four edge
 * subqueries. The list ran it twice (rows and total), the facets five times and "all"
 * once more per group, and each run probed `products` for every edge. 200 saved products
 * read 35,000 rows a page. Now each request reads the edges ONCE:
 *
 *  1. {@link readStackMatchSet}, one batch: the reader's saved products in scope, the
 *     few hidden product ids, and four edge statements, one per arm and direction. Each
 *     seeks its endpoint index with the saved products and reads about one row per edge.
 *  2. The match set is worked out here in the Worker, "any" and "all" alike.
 *  3. The list, its total and every facet count take the matched ids as one JSON
 *     parameter ({@link stackMatchWhere}).
 *
 * The match set lives for one request. It is never stored or cached: it is the reader's
 * own list (§4). `my-stack-read-cost.spec.ts` holds every statement to the D1 budget, and
 * `my-stack-equivalence.spec.ts` holds the answers to those of the single-statement form.
 *
 * The filter narrows the set and never touches the ORDER BY of `readProductsPage` (§13),
 * which is why the stack tables stay off the ranking firewall's modules
 * (`ranking-firewall.spec.ts`).
 *
 * The one exception is the reader's own "Most matches with my stack" order (AECI-2564,
 * ruled 2026-12-16): {@link readStackProductsByMatches}. Only the signed-in stack endpoint
 * passes it, only when the reader picks it, and it reads the reader's own list. It is
 * a sort the reader chose, like "Name (A–Z)", not a ranking: no public list, search
 * record or cached page ever reads it.
 *
 * Every id list goes in as ONE JSON bound parameter through `json_each(?)`: D1 caps a
 * statement at 100 bound parameters, and a page is up to 100 ids.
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
import { and, asc, count, desc, eq, inArray, ne, sql, type Column, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  claims,
  connectorEvidencedPairs,
  integrations,
  products,
  stackGroups,
  stackItems,
} from '../db/schema';
import { textAsc } from './collation';
import {
  agreementClaimConfig,
  buildProductsWhere,
  edgeAgreement,
  evidencedPairOwnerFlowContext,
  integrationOwnerFlowContext,
  productListConfig,
  toProductListItem,
} from './drizzle-helpers';
import { hiddenProductIds, notEndedOn } from './live-integration';

/** `column IN (the JSON array's values)`: one bound parameter, whatever the length. */
function inJsonIds(column: Column, ids: readonly string[]): SQL {
  return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
}

// ─── The edges ─────────────────────────────────────────────────────────────────

/** An edge seen from one end. Read from both ends, one edge is two of these. */
interface EdgeEnd {
  readonly near: string;
  readonly far: string;
  readonly connector: string | null;
}

/** The two ways round an edge can be read, per arm. */
const INTEGRATION_ENDS = [
  { near: integrations.sourceProductId, far: integrations.targetProductId },
  { near: integrations.targetProductId, far: integrations.sourceProductId },
] as const;
const PAIR_ENDS = [
  { near: connectorEvidencedPairs.productAId, far: connectorEvidencedPairs.productBId },
  { near: connectorEvidencedPairs.productBId, far: connectorEvidencedPairs.productAId },
] as const;

type Ends = (typeof INTEGRATION_ENDS | typeof PAIR_ENDS)[number];

/** {@link EdgeEnd}'s columns. Aliased: a D1 batch rebuilds rows by column name. */
const endColumns = ({ near, far }: Ends, connector: Column) => ({
  near: sql<string>`${near}`.as('near_id'),
  far: sql<string>`${far}`.as('far_id'),
  connector: sql<string | null>`${connector}`.as('connector_id'),
});

/**
 * The edges with `near` among `nearIds`, less the retired, the vetoed and the self-edges.
 * Not live yet: {@link touchesHidden} is the other half. Each arm is read as two
 * statements, one per end. An `OR` over the two columns has scanned the whole table on
 * production (AECI-2257), and as one `UNION ALL` they would share one budget.
 */
const endsWhere = (
  table: typeof integrations | typeof connectorEvidencedPairs,
  { near, far }: Ends,
  nearIds: (near: Column) => SQL,
): SQL => and(nearIds(near), ne(near, far), notEndedOn(table))!;

/** The half of the live rule {@link notEndedOn} leaves out: a hidden end or connector. */
const touchesHidden = (hidden: ReadonlySet<string>, edge: EdgeEnd): boolean =>
  hidden.has(edge.near) ||
  hidden.has(edge.far) ||
  (edge.connector !== null && hidden.has(edge.connector));

// ─── The match set ─────────────────────────────────────────────────────────────

/**
 * What the browse reads are scoped to (AECI-2564). `groupIds` absent is the whole
 * stack. `match` says how two or more groups combine.
 */
export interface StackScope {
  readonly groupIds?: readonly string[];
  readonly match: StackGroupMatch;
}

/**
 * The products that match a scope. Each maps to the number of distinct listed stack
 * products in scope that a live edge joins it to: the number its row's match line shows.
 * For one request only (see the header).
 */
export type StackMatchSet = ReadonlyMap<string, number>;

/**
 * The match set for a scope, or `null` when a ticked group is not the caller's. Another
 * account's group and a missing one both answer `null`, so the two are indistinguishable.
 * One D1 round trip. The profile id is the session's and nothing else (§4.1).
 *
 *  - The whole stack, or `any`: every product joined to a stack product in scope.
 *  - `all` with two or more groups that hold a listed product: only those joined to at
 *    least one product of each such group. A ticked group with no listed product is left
 *    out, so it can never empty the list on its own (the page never offers one, but
 *    another tab can empty it). With one such group `all` is that group, and with none
 *    it matches nothing.
 */
export async function readStackMatchSet(
  db: Db,
  profileId: string,
  scope: StackScope,
): Promise<StackMatchSet | null> {
  const { groupIds } = scope;
  const inScope = and(
    eq(stackItems.profileId, profileId),
    groupIds === undefined ? undefined : inJsonIds(stackItems.groupId, groupIds),
  );
  const saved = db.select({ id: stackItems.productId }).from(stackItems).where(inScope);
  const nearIds = (near: Column) => inArray(near, saved);
  const integrationEnds = (ends: (typeof INTEGRATION_ENDS)[number]) =>
    db
      .select(endColumns(ends, integrations.poweredByProductId))
      .from(integrations)
      .where(endsWhere(integrations, ends, nearIds));
  const pairEnds = (ends: (typeof PAIR_ENDS)[number]) =>
    db
      .select(endColumns(ends, connectorEvidencedPairs.connectorProductId))
      .from(connectorEvidencedPairs)
      .where(endsWhere(connectorEvidencedPairs, ends, nearIds));

  const [ownGroups, items, hiddenRows, ...edges] = await db.batch([
    db
      .select({ id: stackGroups.id })
      .from(stackGroups)
      .where(and(eq(stackGroups.profileId, profileId), inJsonIds(stackGroups.id, groupIds ?? []))),
    db
      .select({ productId: stackItems.productId, groupId: stackItems.groupId })
      .from(stackItems)
      .where(inScope),
    hiddenProductIds(db),
    integrationEnds(INTEGRATION_ENDS[0]),
    integrationEnds(INTEGRATION_ENDS[1]),
    pairEnds(PAIR_ENDS[0]),
    pairEnds(PAIR_ENDS[1]),
  ]);
  if (groupIds !== undefined && ownGroups.length !== groupIds.length) return null;

  const hidden = new Set(hiddenRows.map((r) => r.id));
  const groupsOf = new Map<string, Array<string | null>>();
  for (const { productId, groupId } of items) {
    if (hidden.has(productId)) continue; // not listed (`stackListedOn`)
    const groups = groupsOf.get(productId);
    if (groups) groups.push(groupId);
    else groupsOf.set(productId, [groupId]);
  }

  const nearOf = new Map<string, Set<string>>();
  for (const edge of edges.flat()) {
    if (touchesHidden(hidden, edge)) continue;
    const near = nearOf.get(edge.far);
    if (near) near.add(edge.near);
    else nearOf.set(edge.far, new Set([edge.near]));
  }

  const groupsWithListed = new Set([...groupsOf.values()].flat()).size;
  const needsEach = groupIds !== undefined && scope.match === 'all' && groupsWithListed >= 2;
  const matched = new Map<string, number>();
  for (const [productId, near] of nearOf) {
    if (needsEach) {
      const reached = new Set([...near].flatMap((id) => groupsOf.get(id) ?? []));
      if (reached.size !== groupsWithListed) continue;
    }
    matched.set(productId, near.size);
  }
  return matched;
}

/**
 * The filter: `products.id` is in the match set. It removes products and orders nothing.
 * The clause `readProductsPage` and `readProductFacets` take as `narrow`.
 */
export function stackMatchWhere(matched: StackMatchSet): SQL {
  return inJsonIds(products.id, [...matched.keys()]);
}

// ─── Most matches ──────────────────────────────────────────────────────────────

/**
 * One page of the filtered list in "Most matches with my stack" order (AECI-2564, ruled
 * 2026-12-16): the reader's own order. The most matches first, then `textAsc(name)`,
 * then `id ASC`, so the order is total and pages cleanly (`API_CONTRACTS.md` §3.2). It
 * reads nothing about a plan, a vendor or another reader.
 *
 * Same answer as `readProductsPage` with this order: the same filters
 * (`buildProductsWhere`), the same total, the same row config and mapper. It is built
 * here and not as an ORDER BY handed to that builder, which takes its order from
 * `query.sort` alone.
 *
 * The page is picked first, from the match set joined to `products` (`CROSS JOIN`, so
 * SQLite walks the set and never the catalog). Only its rows load their vendors. The
 * outer ORDER BY repeats the inner one: it puts the page's few rows in that order.
 */
export async function readStackProductsByMatches(
  db: Db,
  query: ProductsListQuery,
  matched: StackMatchSet,
): Promise<ProductsListResponse> {
  const filters = buildProductsWhere(db, query);
  const matchesById = JSON.stringify(Object.fromEntries(matched));
  const pageIds = db
    .select({ id: products.id })
    .from(sql`json_each(${matchesById}) AS stack_match`)
    .crossJoin(products)
    .where(and(sql`${products.id} = stack_match.key`, filters))
    .orderBy(desc(sql`stack_match.value`), textAsc(products.name), asc(products.id))
    .limit(query.perPage)
    .offset((query.page - 1) * query.perPage);

  const [rows, countRows] = await db.batch([
    db.query.products.findMany({
      ...productListConfig,
      where: inArray(products.id, pageIds),
      orderBy: [
        desc(sql`json_extract(${matchesById}, '$."' || ${products.id} || '"')`),
        textAsc(products.name),
        asc(products.id),
      ],
    }),
    db
      .select({ value: count() })
      .from(products)
      .where(and(filters, stackMatchWhere(matched))),
  ]);

  return {
    data: rows.map(toProductListItem),
    page: query.page,
    perPage: query.perPage,
    total: countRows[0]?.value ?? 0,
  };
}

// ─── The match count on a page ─────────────────────────────────────────────────

/**
 * `GET /api/account/stack/matches`: for each page product, the stack products a live
 * edge joins it to, each with the roll-up of the edges' agreement states. Two D1 round
 * trips: the page products' edges with the caller's stack, then the partners and the
 * claims of the edges that matched, and of no others.
 *
 * The agreement per edge is the product page row's own rule (`edgeAgreement`):
 * `computeAgreement` per public, unrefuted claim, then `integrationAgreement`. Two edges
 * to one stack product roll up the same way, so the weakest decides and a conflict wins
 * (AECI-1781).
 */
export async function readStackMatches(
  db: Db,
  profileId: string,
  pageIds: readonly string[],
): Promise<StackMatchesResponse> {
  const nearIds = (near: Column) => inJsonIds(near, pageIds);
  const integrationEnds = (ends: (typeof INTEGRATION_ENDS)[number]) =>
    db
      .select({
        ...endColumns(ends, integrations.poweredByProductId),
        id: integrations.id,
        mechanismKind: integrations.mechanismKind,
        claimedAt: integrations.claimedAt,
        builtByVendorId: integrations.builtByVendorId,
      })
      .from(integrations)
      .where(endsWhere(integrations, ends, nearIds));
  const pairEnds = (ends: (typeof PAIR_ENDS)[number]) =>
    db
      .select({
        ...endColumns(ends, connectorEvidencedPairs.connectorProductId),
        id: connectorEvidencedPairs.id,
        claimedAt: connectorEvidencedPairs.claimedAt,
        builtByVendorId: connectorEvidencedPairs.builtByVendorId,
      })
      .from(connectorEvidencedPairs)
      .where(endsWhere(connectorEvidencedPairs, ends, nearIds));

  const [items, hiddenRows, asSource, asTarget, asA, asB] = await db.batch([
    db
      .select({ productId: stackItems.productId })
      .from(stackItems)
      .where(eq(stackItems.profileId, profileId)),
    hiddenProductIds(db),
    integrationEnds(INTEGRATION_ENDS[0]),
    integrationEnds(INTEGRATION_ENDS[1]),
    pairEnds(PAIR_ENDS[0]),
    pairEnds(PAIR_ENDS[1]),
  ]);
  const hidden = new Set(hiddenRows.map((r) => r.id));
  const inStack = new Set(items.map((r) => r.productId));
  const isMatch = (edge: EdgeEnd) => inStack.has(edge.far) && !touchesHidden(hidden, edge);
  const integrationMatches = [...asSource, ...asTarget].filter(isMatch);
  const pairMatches = [...asA, ...asB].filter(isMatch);

  // page product id → stack product id → its edges' states.
  const found = new Map<string, Map<string, Array<AgreementState | null>>>();
  const partners = new Map<string, { id: string; name: string; slug: string }>();
  if (integrationMatches.length + pairMatches.length > 0) {
    const linked = new Set<string>();
    for (const edge of [...integrationMatches, ...pairMatches]) {
      linked.add(edge.far);
      if (edge.connector !== null) linked.add(edge.connector);
    }
    const idsOf = (edges: ReadonlyArray<{ id: string }>) => [...new Set(edges.map((e) => e.id))];
    const [productRows, integrationClaims, pairClaims] = await db.batch([
      db
        .select({
          id: products.id,
          name: products.name,
          slug: products.slug,
          productRole: products.productRole,
          connectorKind: products.connectorKind,
        })
        .from(products)
        .where(inJsonIds(products.id, [...linked])),
      db.query.claims.findMany({
        ...agreementClaimConfig,
        where: inJsonIds(claims.integrationId, idsOf(integrationMatches)),
      }),
      db.query.claims.findMany({
        ...agreementClaimConfig,
        where: inJsonIds(claims.connectorEvidencedPairId, idsOf(pairMatches)),
      }),
    ]);
    const productById = new Map(productRows.map((r) => [r.id, r]));
    const claimsByEdge = new Map<string | null, Array<(typeof integrationClaims)[number]>>();
    for (const claim of [...integrationClaims, ...pairClaims]) {
      const edgeId = claim.integrationId ?? claim.connectorEvidencedPairId;
      const ofEdge = claimsByEdge.get(edgeId);
      if (ofEdge) ofEdge.push(claim);
      else claimsByEdge.set(edgeId, [claim]);
    }
    const record = (edge: EdgeEnd, agreement: AgreementState | null): void => {
      const partner = productById.get(edge.far);
      if (!partner) return; // deleted between the two reads
      partners.set(partner.id, { id: partner.id, name: partner.name, slug: partner.slug });
      let byPartner = found.get(edge.near);
      if (!byPartner) found.set(edge.near, (byPartner = new Map()));
      const states = byPartner.get(partner.id);
      if (states) states.push(agreement);
      else byPartner.set(partner.id, [agreement]);
    };
    const connectorOf = (edge: EdgeEnd) =>
      edge.connector === null ? null : (productById.get(edge.connector) ?? null);
    for (const edge of integrationMatches) {
      const ctx = integrationOwnerFlowContext({
        ...edge,
        poweredByProductId: edge.connector,
        poweredByProduct: connectorOf(edge),
      });
      record(edge, edgeAgreement(claimsByEdge.get(edge.id) ?? [], ctx));
    }
    for (const edge of pairMatches) {
      const ctx = evidencedPairOwnerFlowContext({ ...edge, connectorProduct: connectorOf(edge) });
      record(edge, edgeAgreement(claimsByEdge.get(edge.id) ?? [], ctx));
    }
  }

  return {
    data: pageIds.map((productId) => ({
      product_id: productId,
      matches: [...(found.get(productId) ?? [])]
        .map(
          ([partnerId, states]): StackMatch => ({
            product: partners.get(partnerId)!,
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
