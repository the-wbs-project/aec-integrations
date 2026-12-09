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
 * The filter and the match set read the same edges, through {@link stackEdgeSides}.
 * The filter is a WHERE clause handed to `readProductsPage`. It narrows the set and
 * never touches the ORDER BY (§13), which is why the stack tables stay off the ranking
 * firewall's modules (`ranking-firewall.spec.ts`).
 *
 * Every id list goes in as ONE JSON bound parameter through `json_each(?)`: D1 caps a
 * statement at 100 bound parameters and a page is up to 100 ids.
 *
 * Nothing here logs. The route wraps every handler in `withScrubbedErrors` (§4.6).
 */

import {
  integrationAgreement,
  type AgreementState,
  type StackMatch,
  type StackMatchesResponse,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import { and, eq, ne, or, sql, type Column, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import type { Db } from '../db/client';
import { connectorEvidencedPairs, integrations, products, stackItems } from '../db/schema';
import {
  connectorEvidencedPairDetailConfig,
  partnerProductLinkConfig,
  productDetailIntegrationConfig,
  toProductIntegrationItem,
  toProductIntegrationItemFromEvidencedPair,
} from './drizzle-helpers';
import { liveEvidencedPairWhere, liveIntegrationWhere } from './live-integration';
import { stackListedOn } from './my-stack';

/** The saved product, under its own name so it never shadows an outer `products`. */
const stackProduct = alias(products, 'stack_product');

/**
 * The caller's LISTED stack product ids, as a subquery. `groupId` scopes it to one of
 * the caller's groups. The profile id is the session's and nothing else (§4.1).
 */
export function listedStackProductIds(db: Db, profileId: string, groupId?: string) {
  return db
    .select({ id: stackItems.productId })
    .from(stackItems)
    .innerJoin(stackProduct, eq(stackProduct.id, stackItems.productId))
    .where(
      and(
        eq(stackItems.profileId, profileId),
        stackListedOn(stackProduct),
        groupId === undefined ? undefined : eq(stackItems.groupId, groupId),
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

/**
 * The filter: `products.id` is the far end of a live edge whose near end is in the
 * stack (or the chosen group). Four `IN` legs, one per arm and side, so each leg reads
 * its endpoint index. It removes products and orders nothing.
 */
export function stackPartnerWhere(db: Db, profileId: string, groupId?: string): SQL {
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
            and(live, ne(a, b), sql`${near} IN (${listedStackProductIds(db, profileId, groupId)})`),
          )})`,
      );
    }
  }
  return or(...legs)!;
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
