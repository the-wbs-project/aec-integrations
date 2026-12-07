import { routeIntegrationLane } from './integration-lane-route';
import { MECHANISM_ORDER, mergeContextDirections } from './powered-hub-grouping';

import type {
  AgreementState,
  ContextDirection,
  IntegrationMechanismKind,
  IntegrationTerm,
  ProductIntegrationItem,
  ProductLink,
} from '@aeci/shared';
import { integrationAgreement } from '@aeci/shared/agreement';
import { compareText } from '@aeci/shared/text-sort';

/**
 * Stage 1.5 Addendum C §13.2 / §13.3 — the lane split behind the ENDPOINT
 * product page's Integrations section (`product-detail.ts`).
 *
 * The mirror image of `powered-hub-grouping.ts`, which groups a CONNECTOR's
 * page. Here the connector is *named by the data* rather than derived, so there
 * is no hub heuristic: the pair collapse and the direction merge carry over, the
 * greedy highest-degree search does not.
 *
 * Angular-free, so the routing rules are unit testable under the plain Vitest
 * runner — the same split `powered-hub-grouping.ts` and
 * `core/taxonomy/taxonomy-rank.ts` make.
 */

/** One rendered row. The direct lane keeps one row per edge; a Via group
 *  collapses to one row per (connector, partner) — §13.3's "row identity is per
 *  lane". */
export interface IntegrationLaneRow {
  /** Stable `@for` track key; unique across the whole section. */
  readonly key: string;
  /**
   * The edge this row renders. On a collapsed Via row it is the FIRST edge in
   * sort order — a representative, not a summary: `mechanismKinds` and
   * `direction` below carry the merged facts, and the component reads those
   * rather than the representative's own.
   */
  readonly integration: ProductIntegrationItem;
  /** The endpoint that is not this page's product. */
  readonly other: ProductLink;
  /**
   * Distinct mechanism kinds across the collapsed edges, in enum-stable order.
   * Empty when every edge carried a null kind — which every connector-evidenced
   * row does by construction (`connector_evidenced_pairs` has no such column),
   * so an empty set is the normal case in the Via lane, never a data smell.
   */
  readonly mechanismKinds: readonly IntegrationMechanismKind[];
  /**
   * Flow relative to THIS page's product, merged across the collapsed edges.
   * Already page-relative on the way in — `context_direction` is precomputed
   * server-side (§3.2) — so unlike the connector page's grouping there is no
   * frame to mirror here.
   */
  readonly direction: ContextDirection | null;
  /**
   * Distinct `data_object` slugs across the collapsed edges (AECI-711): the UNION
   * of each edge's `data_object_slugs`, so an object two edges both move counts
   * once, exactly as the pair page's headline counts it (AECI-1042).
   */
  readonly dataObjectSlugs: readonly string[];
  /**
   * The same objects with their names (AECI-1782), for the card's chips. The
   * representative edge's objects first, in the server's pair-page order, then any
   * object only another collapsed edge moves, in edge order. Same set as
   * `dataObjectSlugs` whenever the server sent names for every slug.
   */
  readonly dataObjects: readonly IntegrationTerm[];
  /**
   * The row's agreement state (AECI-1781). One edge: the server's roll-up. A
   * collapsed Via row: the same rule over its edges, so the weakest flow decides and
   * any conflict wins (`integrationAgreement`). `null` when no edge lists a flow. A
   * label only: no order and no filter reads it (ruling R1).
   */
  readonly agreement: AgreementState | null;
  /** Edges collapsed into this row. `> 1` means duplicates or several mechanisms. */
  readonly edgeCount: number;
  /**
   * A "Through {platform}" row only (AECI-2344, `STAGE_1_5_SPEC.md` §14.10): the record
   * the row is filed on. The row's pair link uses its slug, not the page's (ruling 11),
   * and every relative fact on the row reads from it. Absent on a direct or Via row.
   */
  readonly filedOn?: ProductLink;
  /**
   * The same record when it is a sibling module, not the platform: the row then adds
   * the muted line "On {sibling}", because the lane title names only the platform.
   */
  readonly filedOnSibling?: ProductLink;
}

/** One "Via {connector}" group. */
export interface ConnectorLaneGroup {
  /** Connector slug, or `''` for the unnamed bucket — a stable track key. */
  readonly key: string;
  /**
   * The connector, or `null` when the data names none. §13.2(c): an `iPaaS` edge
   * with no `powered_by` is connector-delivered but its connector has no
   * `products` row — 53 production rows on 2026-08-31, when AECI-700 parked
   * Zapier and Workato. AECI-1064 reversed that on 2026-09-23 and moved their
   * edges; 7 rows remained on 2026-09-24 (Make, n8n, Boomi and others). It
   * groups under an unnamed heading; **never invent a
   * name**. A non-empty unnamed group is a data-integrity signal to watch, not a
   * design state to style.
   */
  readonly connector: ProductLink | null;
  readonly rows: readonly IntegrationLaneRow[];
}

/** What the Integrations section renders, and what its heading counts. */
export interface IntegrationLaneView {
  /** The direct lane, one row per edge, alphabetical by partner name. */
  readonly direct: readonly IntegrationLaneRow[];
  /** Connector groups, by row count desc then connector name; unnamed last. */
  readonly via: readonly ConnectorLaneGroup[];
  /**
   * Rows rendered across BOTH lanes. §13.3: the heading counts this, and the
   * per-group sub-counts sum to it — a reader counting rows must never find
   * fewer than the heading promised.
   */
  readonly rowCount: number;
}

export { routeIntegrationLane, type IntegrationLane } from './integration-lane-route';

interface MutableRow {
  key: string;
  integration: ProductIntegrationItem;
  other: ProductLink;
  mechanismKinds: Set<IntegrationMechanismKind>;
  direction: ContextDirection | null;
  dataObjectSlugs: Set<string>;
  edgeCount: number;
  /** Every collapsed edge, in arrival order. */
  edges: ProductIntegrationItem[];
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

function freeze(row: MutableRow): IntegrationLaneRow {
  return {
    key: row.key,
    integration: row.integration,
    other: row.other,
    mechanismKinds: MECHANISM_ORDER.filter((k) => row.mechanismKinds.has(k)),
    direction: row.direction,
    dataObjectSlugs: [...row.dataObjectSlugs],
    dataObjects: unionDataObjects(row),
    agreement: integrationAgreement(
      row.edges.flatMap((edge) => (edge.agreement ? [{ agreement: edge.agreement }] : [])),
    ),
    edgeCount: row.edgeCount,
  };
}

/** Today's ordering, unchanged: partner name, then edge name, then id (total, so
 *  the render order is stable across reloads). */
function compareRows(x: MutableRow, y: MutableRow): number {
  return (
    compareText(x.other.name, y.other.name) ||
    compareText(x.integration.name, y.integration.name) ||
    x.integration.id.localeCompare(y.integration.id)
  );
}

function seed(
  integration: ProductIntegrationItem,
  other: ProductLink,
  keyPrefix: string,
): MutableRow {
  return {
    key: `${keyPrefix}::${integration.id}`,
    integration,
    other,
    mechanismKinds: new Set(integration.mechanism_kind ? [integration.mechanism_kind] : []),
    direction: integration.context_direction,
    dataObjectSlugs: new Set(integration.data_object_slugs),
    edgeCount: 1,
    edges: [integration],
  };
}

/**
 * How {@link splitIntegrationLanes} keys what it builds. The defaults are the page's own
 * Integrations section. The "Through {platform}" lane (AECI-2407) passes a prefix, so its
 * track keys never collide with the section's, and collapses per filed-on record and
 * partner, so a collapsed row never mixes two pair pages.
 */
export interface SplitOptions {
  /** Prepended to every row key. Default `''`. */
  readonly keyPrefix?: string;
  /** The identity a Via group collapses on. Default: the partner's slug (§13.3). */
  readonly collapseKey?: (integration: ProductIntegrationItem, other: ProductLink) => string;
}

/**
 * Split a product's endpoint edges into the direct lane and the "Via {connector}"
 * groups (§13.3).
 *
 * Takes the two payload buckets rather than a pre-flattened list because `other`
 * is bucket-derived: in `integrations_as_source` this product IS the source, so
 * the partner is the target, and vice versa. Both buckets already span BOTH
 * delivered-tier tables (AECI-713) — which table an edge lives in reaches this
 * function only as `via`.
 */
export function splitIntegrationLanes(
  asSource: readonly ProductIntegrationItem[],
  asTarget: readonly ProductIntegrationItem[],
  options: SplitOptions = {},
): IntegrationLaneView {
  const keyPrefix = options.keyPrefix ?? '';
  const collapseKey =
    options.collapseKey ?? ((_: ProductIntegrationItem, other: ProductLink) => other.slug);
  const direct: MutableRow[] = [];
  // Keyed by connector slug; `''` is §13.2(c)'s unnamed bucket.
  const groups = new Map<
    string,
    { connector: ProductLink | null; rows: Map<string, MutableRow> }
  >();

  const consider = (integration: ProductIntegrationItem, other: ProductLink): void => {
    const route = routeIntegrationLane(integration);
    if (route.lane === 'direct') {
      // One row per edge — the direct lane does NOT collapse (§13.3).
      direct.push(seed(integration, other, `${keyPrefix}direct`));
      return;
    }
    const groupKey = route.connector?.slug ?? '';
    let group = groups.get(groupKey);
    if (!group) {
      group = { connector: route.connector, rows: new Map() };
      groups.set(groupKey, group);
    }
    const rowKey = collapseKey(integration, other);
    const existing = group.rows.get(rowKey);
    if (!existing) {
      group.rows.set(rowKey, seed(integration, other, `${keyPrefix}via:${groupKey}`));
      return;
    }
    // Collapse: one row per (connector, partner).
    existing.edgeCount += 1;
    existing.edges.push(integration);
    existing.direction = mergeContextDirections(existing.direction, integration.context_direction);
    if (integration.mechanism_kind) existing.mechanismKinds.add(integration.mechanism_kind);
    for (const slug of integration.data_object_slugs) existing.dataObjectSlugs.add(slug);
    // Keep the representative deterministic rather than arrival-ordered: the
    // partner is identical by construction here, so name-then-id decides it.
    const isEarlier =
      (compareText(integration.name, existing.integration.name) ||
        integration.id.localeCompare(existing.integration.id)) < 0;
    if (isEarlier) existing.integration = integration;
  };

  for (const integration of asSource) consider(integration, integration.target);
  for (const integration of asTarget) consider(integration, integration.source);

  const via: ConnectorLaneGroup[] = [...groups.entries()]
    .map(([key, group]) => ({
      key,
      connector: group.connector,
      rows: [...group.rows.values()].sort(compareRows).map(freeze),
    }))
    .sort(
      (x, y) =>
        // Unnamed last: it is the weakest claim in the section, and sorting it by
        // a name it does not have would be arbitrary.
        Number(x.connector === null) - Number(y.connector === null) ||
        y.rows.length - x.rows.length ||
        compareText(x.connector?.name ?? '', y.connector?.name ?? ''),
    );

  const directRows = direct.sort(compareRows).map(freeze);
  return {
    direct: directRows,
    via,
    rowCount: directRows.length + via.reduce((n, g) => n + g.rows.length, 0),
  };
}

/**
 * One edge as one uncollapsed lane row, keyed `{keyPrefix}::{id}`. The "Through
 * {platform}" lane's flat rows use it (`through-lane-grouping.ts`), which lives in its
 * own module so the lazy product page carries it and the eager bundle does not.
 */
export function laneRowOf(
  integration: ProductIntegrationItem,
  other: ProductLink,
  keyPrefix: string,
): IntegrationLaneRow {
  return freeze(seed(integration, other, keyPrefix));
}

/**
 * The muted line a "Through {platform}" row filed on a sibling adds: "On {sibling}"
 * (AECI-2344, §14.10). `null` for every other row. One builder, so the card and the
 * table row word it alike.
 */
export function filedOnLabel(sibling: ProductLink | undefined): string | null {
  if (!sibling) return null;
  const name = sibling.name;
  return $localize`:@@products.detail.body.integrations.lane.through.filedOn:On ${name}:NAME:`;
}

/**
 * The agreement label a product-page card or table row shows, or `null` for none
 * (AECI-2021, ruled 2026-11-23). `unverified`, "Listed by AEC Integrations", is the
 * state of most rows, so the product page leaves it off and shows every other state.
 * The pair page renders `aec-agreement-badge` directly and keeps all of them.
 */
export function visibleAgreement(
  agreement: AgreementState | null | undefined,
): Exclude<AgreementState, 'unverified'> | null {
  return !agreement || agreement === 'unverified' ? null : agreement;
}

/**
 * The fields a row marks "Under review" (AECI-1238, §11d.7). `ProductIntegrationRow`
 * and `ProductIntegrationCard` each mount one `aec-under-review` per entry, so {@link countLaneUnderReview} reads the same
 * list. A collapsed Via row renders its representative edge only.
 */
export function rowUnderReviewFields(integration: ProductIntegrationItem): readonly string[] {
  return integration.under_review ?? [];
}

/**
 * How many under-review markers the Integrations section renders (AECI-1666). Counts the
 * rows of the unfiltered view, as SSR renders them. The reader's filter and a closed
 * lane card do not change it: a closed card keeps its rows in the DOM, and the filter is
 * visitor state the cached page must not carry.
 */
export function countLaneUnderReview(view: IntegrationLaneView): number {
  const rows = [...view.direct, ...view.via.flatMap((group) => group.rows)];
  return rows.reduce((n, row) => n + rowUnderReviewFields(row.integration).length, 0);
}

/**
 * Rows rendered eagerly before the `@defer (on viewport)` boundary. Unchanged
 * from the single-table section; what changed is that it is now spent across the
 * whole section rather than per lane (see `applyDeferCut`).
 */
export const INTEGRATIONS_ABOVE_FOLD = 20;

/** One lane's rows, cut for `@defer`. */
export interface DeferredLane<T> {
  readonly lane: T;
  readonly above: readonly IntegrationLaneRow[];
  readonly deferred: readonly IntegrationLaneRow[];
}

/** The whole section, cut for `@defer`. */
export interface DeferredLaneView {
  readonly direct: DeferredLane<null>;
  readonly via: readonly DeferredLane<ConnectorLaneGroup>[];
}

/**
 * Apply §13.3's `@defer (on viewport)` cut to the **flattened** render order —
 * direct lane, then each group in order — so the boundary still lands after
 * `limit` visible rows rather than `limit` rows into every lane. A lane wholly
 * past the boundary defers in one piece.
 *
 * Pure and separately tested because the arithmetic is the kind that looks right
 * and is off by a lane: with a 20-row cut, a 15-row direct lane leaves 5 for the
 * first group, not 20.
 */
export function applyDeferCut(view: IntegrationLaneView, limit: number): DeferredLaneView {
  let remaining = Math.max(0, limit);
  const cut = <T>(lane: T, rows: readonly IntegrationLaneRow[]): DeferredLane<T> => {
    const take = Math.min(remaining, rows.length);
    remaining -= take;
    return { lane, above: rows.slice(0, take), deferred: rows.slice(take) };
  };
  return {
    direct: cut(null, view.direct),
    via: view.via.map((group) => cut(group, group.rows)),
  };
}
