/**
 * A product's integration rows in the product page's own order (AECI-2488).
 *
 * ── WHY THIS IS A MIRROR AND NOT AN IMPORT ───────────────────────────────────
 * The product page builds its Integrations section with `splitIntegrationLanes`
 * in `apps/web/src/app/products/connector-lane-grouping.ts`. That module is
 * Angular-free, but it is not a package: it lives inside the web app and calls
 * `$localize`, which this Worker does not have. So the rule is mirrored here,
 * the same way `./collation.ts` mirrors `apps/api/src/lib/collation.ts`.
 * `integration-lanes.spec.ts` runs the web function and this one over the same
 * rows and asserts the same order, so the two cannot drift silently.
 *
 * ── THE ORDER ────────────────────────────────────────────────────────────────
 * 1. The direct lane first. One row per edge, A to Z by the partner's name,
 *    then the edge's name, then the edge id. Case never decides the order
 *    (`compareText`, AECI-825).
 * 2. Then one group per connector ("Via {connector}"). Groups run by row count,
 *    most first, then by connector name. The group with no named connector is
 *    last. Inside a group, rows collapse to one per partner and run in the
 *    direct lane's order.
 *
 * Filtering happens after this and only removes rows. It never reorders, as on
 * the page (`integration-filter.ts`: "Filtering removes; it never reorders").
 *
 * The edge's own `name` is used to break a tie and is never returned. A vendor
 * can edit it (`./vendor-text.ts`).
 */
import type {
  ContextDirection,
  IntegrationMechanismKind,
  IntegrationTerm,
  ProductIntegrationItem,
  ProductLink,
} from '@aeci/shared';
import { integrationAgreement, type AgreementState } from '@aeci/shared/agreement';
import { compareText } from '@aeci/shared/text-sort';

/**
 * The mechanism kinds in enum order, so a row's kinds never reshuffle. Same
 * list as `MECHANISM_ORDER` in `apps/web/src/app/products/powered-hub-grouping.ts`.
 */
export const MECHANISM_ORDER: readonly IntegrationMechanismKind[] = [
  'native',
  'iPaaS',
  'marketplace-app',
  'api',
  'webhook',
  'partner',
  'integrator',
];

/** Which lane a row sits in: built directly, or delivered through a connector. */
export type Lane = 'direct' | 'connector';

/** One row of the product page's Integrations section. */
export type LaneRow = {
  lane: Lane;
  /** The connector of a `connector` row. `null` on a direct row, and on a
   *  connector row whose connector the data does not name. */
  connector: ProductLink | null;
  /** The product that is not the asked-about product. */
  partner: ProductLink;
  partnerVendorName: string | null;
  partnerCategories: IntegrationTerm[];
  mechanismKinds: IntegrationMechanismKind[];
  /** Flow relative to the asked-about product, merged across collapsed edges. */
  direction: ContextDirection | null;
  dataObjects: IntegrationTerm[];
  agreement: AgreementState | null;
  /** Edges collapsed into this row. Always 1 in the direct lane. */
  edgeCount: number;
};

type MutableRow = {
  integration: ProductIntegrationItem;
  other: ProductLink;
  mechanismKinds: Set<IntegrationMechanismKind>;
  direction: ContextDirection | null;
  edges: ProductIntegrationItem[];
};

/** Code-unit order for ids. Ids are lowercase UUIDs, so this is total. */
function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Same rule as `routeIntegrationLane` in `apps/web/.../integration-lane-route.ts`. */
function routeLane(item: ProductIntegrationItem): { lane: Lane; connector: ProductLink | null } {
  const poweredBy = item.powered_by_product ?? null;
  if (poweredBy && (poweredBy.id === item.source.id || poweredBy.id === item.target.id)) {
    return { lane: 'direct', connector: null };
  }
  if (item.via) return { lane: 'connector', connector: item.via };
  if (poweredBy) return { lane: 'connector', connector: poweredBy };
  if (item.mechanism_kind === 'iPaaS') return { lane: 'connector', connector: null };
  return { lane: 'direct', connector: null };
}

/** Same rule as `mergeContextDirections` in `powered-hub-grouping.ts`. */
function mergeDirections(
  left: ContextDirection | null,
  right: ContextDirection | null,
): ContextDirection | null {
  if (left === null) return right;
  if (right === null) return left;
  return left === right ? left : 'both';
}

function compareRows(x: MutableRow, y: MutableRow): number {
  return (
    compareText(x.other.name, y.other.name) ||
    compareText(x.integration.name, y.integration.name) ||
    compareId(x.integration.id, y.integration.id)
  );
}

function seed(integration: ProductIntegrationItem, other: ProductLink): MutableRow {
  return {
    integration,
    other,
    mechanismKinds: new Set(integration.mechanism_kind ? [integration.mechanism_kind] : []),
    direction: integration.context_direction ?? null,
    edges: [integration],
  };
}

/** The representative's objects first, then the rest in edge order, one per slug. */
function unionDataObjects(row: MutableRow): IntegrationTerm[] {
  const bySlug = new Map<string, IntegrationTerm>();
  for (const edge of [row.integration, ...row.edges]) {
    for (const term of edge.data_objects ?? []) {
      if (!bySlug.has(term.slug)) bySlug.set(term.slug, term);
    }
  }
  return [...bySlug.values()];
}

function freeze(row: MutableRow, lane: Lane, connector: ProductLink | null): LaneRow {
  return {
    lane,
    connector,
    partner: row.other,
    partnerVendorName: row.integration.partner_vendor_name ?? null,
    partnerCategories: row.integration.partner_categories ?? [],
    mechanismKinds: MECHANISM_ORDER.filter((k) => row.mechanismKinds.has(k)),
    direction: row.direction,
    dataObjects: unionDataObjects(row),
    agreement: integrationAgreement(
      row.edges.flatMap((edge) => (edge.agreement ? [{ agreement: edge.agreement }] : [])),
    ),
    edgeCount: row.edges.length,
  };
}

/**
 * Every row of a product's Integrations section, flattened in render order:
 * the direct lane, then each connector group in order.
 *
 * Takes the two payload buckets of `GET /api/products/:slug` because the
 * partner is bucket-derived: in `integrations_as_source` the asked-about
 * product is the source, so the partner is the target, and the reverse.
 */
export function orderedIntegrationRows(
  asSource: readonly ProductIntegrationItem[],
  asTarget: readonly ProductIntegrationItem[],
): LaneRow[] {
  const direct: MutableRow[] = [];
  const groups = new Map<
    string,
    { connector: ProductLink | null; rows: Map<string, MutableRow> }
  >();

  const consider = (integration: ProductIntegrationItem, other: ProductLink): void => {
    const route = routeLane(integration);
    if (route.lane === 'direct') {
      direct.push(seed(integration, other));
      return;
    }
    const groupKey = route.connector?.slug ?? '';
    let group = groups.get(groupKey);
    if (!group) {
      group = { connector: route.connector, rows: new Map() };
      groups.set(groupKey, group);
    }
    const existing = group.rows.get(other.slug);
    if (!existing) {
      group.rows.set(other.slug, seed(integration, other));
      return;
    }
    existing.edges.push(integration);
    existing.direction = mergeDirections(existing.direction, integration.context_direction ?? null);
    if (integration.mechanism_kind) existing.mechanismKinds.add(integration.mechanism_kind);
    const isEarlier =
      (compareText(integration.name, existing.integration.name) ||
        compareId(integration.id, existing.integration.id)) < 0;
    if (isEarlier) existing.integration = integration;
  };

  for (const integration of asSource) consider(integration, integration.target);
  for (const integration of asTarget) consider(integration, integration.source);

  const via = [...groups.values()]
    .map((group) => ({
      connector: group.connector,
      rows: [...group.rows.values()].sort(compareRows),
    }))
    .sort(
      (x, y) =>
        Number(x.connector === null) - Number(y.connector === null) ||
        y.rows.length - x.rows.length ||
        compareText(x.connector?.name ?? '', y.connector?.name ?? ''),
    );

  return [
    ...direct.sort(compareRows).map((row) => freeze(row, 'direct', null)),
    ...via.flatMap((group) => group.rows.map((row) => freeze(row, 'connector', group.connector))),
  ];
}
