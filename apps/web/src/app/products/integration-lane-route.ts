import type { ProductIntegrationItem, ProductLink } from '@aeci/shared';

/**
 * §13.2 lane routing for one endpoint edge, in its own module so the product detail
 * resolver can tag a Via heading's connector (`pushConnector`) without pulling the
 * whole lane grouping into the resolver's chunk (AECI-2407). `connector-lane-grouping.ts`
 * re-exports both names, so every other caller is unchanged.
 */

/** Where one edge belongs. Exported for the spec: the routing rule is the part
 *  of §13.2 that is worth asserting clause by clause. */
export type IntegrationLane =
  | { readonly lane: 'direct' }
  | { readonly lane: 'via'; readonly connector: ProductLink | null };

/**
 * §13.2's three clauses, applied in order, to ONE endpoint edge.
 *
 * **(a) Self-reference carve-out, ahead of every FK test.** An edge whose
 * `powered_by_product` is one of its own endpoints stays DIRECT. Review-side
 * Convention A stores *"product X ships a connector on platform C"* as one edge
 * — source `X`, target `C`, `powered_by = C` — deliberately, and it is the
 * population that SURVIVED the AECI-721 migration (60 production rows;
 * `connector_evidenced_pairs_distinct_connector` makes it unrepresentable in the
 * other table). Without this clause each renders a group whose only partner is
 * the connector itself: **"Via Aquifer → Aquifer"**.
 *
 * **(b) Then the connector, FK first.** `via` is the post-migration answer — the
 * row is a `connector_evidenced_pairs` row and names its connector. Failing
 * that, a `powered_by_product` that is neither endpoint routes here too: in a
 * migrated database that set is empty, but a D1 that has not taken that
 * migration still holds such rows, and misfiling every connector edge as direct there is exactly
 * the failure AECI-706 guarded against.
 *
 * **(c) `iPaaS` with no connector at all → the unnamed group; everything else is
 * direct.** Including an unset-mechanism edge carrying no `powered_by`: unset is
 * not a kind (AECI-698), and filing it under "Via" would invent an attribution
 * the data does not make.
 *
 * **Clause (c) is PERMANENT (AECI-735).** It is not a bridge waiting for the FK to
 * be backfilled. Its 53 production edges are `iPaaS` with a NULL `powered_by`
 * because their connector is unpromoted, they cannot move to
 * `connector_evidenced_pairs` (`connector_product_id` is NOT NULL) while their
 * connector stays unpromoted — so the set does not drain on its own and clause (c) is
 * the only thing keeping those edges off the "direct, first-party" lane. (AECI-700
 * parked Zapier and Workato. AECI-1064 reversed that on 2026-09-23 and their edges
 * moved; Make, n8n and Boomi remain unpromoted.) Its sibling
 * is `isConnectorPoweredEdge` (`apps/api/src/lib/connector-powered.ts`), which reads
 * `iPaaS` for the same population to gate AECI-705's attestation prompts; the two
 * change together or not at all.
 */
export function routeIntegrationLane(item: ProductIntegrationItem): IntegrationLane {
  const poweredBy = item.powered_by_product;
  if (poweredBy && (poweredBy.id === item.source.id || poweredBy.id === item.target.id)) {
    return { lane: 'direct' };
  }
  if (item.via) return { lane: 'via', connector: item.via };
  if (poweredBy) return { lane: 'via', connector: poweredBy };
  if (item.mechanism_kind === 'iPaaS') return { lane: 'via', connector: null };
  return { lane: 'direct' };
}
