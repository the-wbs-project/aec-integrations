import { MECHANISM_ORDER, mergeContextDirections } from './powered-hub-grouping';

import type {
  AgreementState,
  ContextDirection,
  IntegrationMechanismKind,
  IntegrationTerm,
  ProductIntegrationItem,
  ProductLink,
  SharedIntegrationItem,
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
 * The "Through {platform}" lane's rows (AECI-2344, `STAGE_1_5_SPEC.md` §14.10): one row
 * per edge, as the direct lane keeps them, in the server's order (partner name, then id,
 * §14.8). Each row is framed relative to the record it is filed on: the partner is the
 * endpoint that is not `filed_on`, and `context_direction` already reads from it. A row
 * filed on a sibling carries `filedOnSibling`, so it can say where it lives.
 *
 * {@link throughPlatformLanes} hands it only the rows {@link routeIntegrationLane} lists
 * flat. A connector endpoint row (Convention A, AECI-2406: "Procore → DataBlend", powered
 * by DataBlend) is one of them: one flat row whose partner is the connector, as on the
 * platform's own Direct lane. It never becomes a "Via" group, so it never reads
 * "Via DataBlend → DataBlend".
 *
 * Not part of {@link IntegrationLaneView}: the lane is outside the §13.3 lane sum, the
 * "Showing n of m" line and every count (§14.10, §14.11).
 */
export function throughPlatformRows(
  items: readonly SharedIntegrationItem[],
  platformId: string | null,
): IntegrationLaneRow[] {
  return items.map((integration) => {
    const filedOn = integration.filed_on;
    const other = integration.source.id === filedOn.id ? integration.target : integration.source;
    const row = freeze(seed(integration, other, 'through'));
    return {
      ...row,
      filedOn,
      ...(platformId !== null && filedOn.id !== platformId ? { filedOnSibling: filedOn } : {}),
    };
  });
}

/**
 * Split the "Through {platform}" lane (AECI-2407, ruled by Chris on 2026-12-07, §14.10)
 * into the same {@link IntegrationLaneView} the section's own lanes use, so the reader's
 * filter (`filterIntegrationLanes`) narrows it with no second filter:
 *
 *   - `direct`: the rows the lane lists flat, first, in the server's order (partner name,
 *     then id), as before AECI-2407;
 *   - `via`: one "Via {connector}" sub-group per connector, built and ordered as the
 *     section's Via groups are: row count, then connector name, the unnamed group last;
 *     rows A to Z by partner name, then edge name, then id;
 *   - `rowCount`: the rows of both, the lane card's count.
 *
 * Each row is routed by {@link routeIntegrationLane}, the rule the section's own lanes
 * use (the Same-Behavior Rule). A row it lists flat, a connector endpoint row
 * (Convention A) among them, stays in {@link throughPlatformRows}, in the server's order,
 * as before. A row it routes to a connector, a connector-delivered pair or an `iPaaS` row
 * with no connector, goes through {@link splitIntegrationLanes}, the same grouping the
 * section's Via lanes use. Every row is framed on the record it is filed on, so the
 * partner is the endpoint that is not `filed_on`, and the collapse key adds the filed-on
 * record: two records' rows to one partner stay two rows, each with its own pair page.
 */
export function throughPlatformLanes(
  items: readonly SharedIntegrationItem[],
  platformId: string | null,
): IntegrationLaneView {
  const flat: SharedIntegrationItem[] = [];
  const asSource: SharedIntegrationItem[] = [];
  const asTarget: SharedIntegrationItem[] = [];
  for (const item of items) {
    if (routeIntegrationLane(item).lane === 'direct') flat.push(item);
    else if (item.source.id === item.filed_on.id) asSource.push(item);
    else asTarget.push(item);
  }
  const split = splitIntegrationLanes(asSource, asTarget, {
    keyPrefix: 'through-',
    collapseKey: (integration, other) =>
      `${(integration as SharedIntegrationItem).filed_on.slug}::${other.slug}`,
  });
  const via = split.via.map((group) => ({
    ...group,
    rows: group.rows.map((row) => withFiledOn(row, platformId)),
  }));
  const direct = throughPlatformRows(flat, platformId);
  return {
    direct,
    via,
    rowCount: direct.length + via.reduce((n, g) => n + g.rows.length, 0),
  };
}

/** A grouped Through row with its filed-on record, as {@link throughPlatformRows} sets it. */
function withFiledOn(row: IntegrationLaneRow, platformId: string | null): IntegrationLaneRow {
  const filedOn = (row.integration as SharedIntegrationItem).filed_on;
  return {
    ...row,
    filedOn,
    ...(platformId !== null && filedOn.id !== platformId ? { filedOnSibling: filedOn } : {}),
  };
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
