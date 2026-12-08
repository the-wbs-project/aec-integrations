import {
  laneRowOf,
  routeIntegrationLane,
  splitIntegrationLanes,
  type IntegrationLaneRow,
  type IntegrationLaneView,
} from './connector-lane-grouping';

import type { SharedIntegrationItem } from '@aeci/shared';

/**
 * The "Through {platform}" lane's layout (AECI-2344, AECI-2407, `STAGE_1_5_SPEC.md`
 * §14.10). Its own module, apart from `connector-lane-grouping.ts`, because the product
 * detail resolver imports that module eagerly and only the lazy product page needs this.
 * The grouping itself is the section's own: nothing here sorts.
 */

/**
 * The "Through {platform}" lane's flat rows: one row per edge, as the direct lane keeps
 * them, in the server's order (partner name, then id, §14.8). Each row is framed relative
 * to the record it is filed on: the partner is the endpoint that is not `filed_on`, and
 * `context_direction` already reads from it. A row filed on a sibling carries
 * `filedOnSibling`, so it can say where it lives.
 *
 * {@link throughPlatformLanes} hands it only the rows `routeIntegrationLane` lists flat.
 * A connector endpoint row (Convention A, AECI-2406: "Procore → DataBlend", powered by
 * DataBlend) is one of them: one flat row whose partner is the connector, as on the
 * platform's own Direct lane. It never becomes a "Via" group, so it never reads
 * "Via DataBlend → DataBlend".
 */
export function throughPlatformRows(
  items: readonly SharedIntegrationItem[],
  platformId: string | null,
): IntegrationLaneRow[] {
  return items.map((integration) => {
    const filedOn = integration.filed_on;
    const other = integration.source.id === filedOn.id ? integration.target : integration.source;
    return withFiledOn(laneRowOf(integration, other, 'through'), platformId);
  });
}

/**
 * Split the "Through {platform}" lane (AECI-2407, ruled by Chris on 2026-12-07, §14.10)
 * into the same `IntegrationLaneView` the section's own lanes use, so the reader's filter
 * (`filterIntegrationLanes`) narrows it with no second filter:
 *
 *   - `direct`: the rows the lane lists flat, first, in the server's order (partner name,
 *     then id), as before AECI-2407;
 *   - `via`: one "Via {connector}" sub-group per connector, built and ordered as the
 *     section's Via groups are: row count, then connector name, the unnamed group last;
 *     rows A to Z by partner name, then edge name, then id;
 *   - `rowCount`: the rows of both, the lane card's count.
 *
 * Each row is routed by `routeIntegrationLane`, the rule the section's own lanes use (the
 * Same-Behavior Rule). A row it lists flat stays in {@link throughPlatformRows}. A row it
 * routes to a connector, a connector-delivered pair or an `iPaaS` row with no connector,
 * goes through `splitIntegrationLanes`, the section's Via grouping. Every row is framed on
 * the record it is filed on, and the collapse key adds the filed-on record: two records'
 * rows to one partner stay two rows, each with its own pair page.
 *
 * Outside the §13.3 lane sum, the "Showing n of m" line and every count (§14.10, §14.11).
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
    rows: group.rows.map((row) =>
      withFiledOn(row, platformId, (row.integration as SharedIntegrationItem).filed_on),
    ),
  }));
  const direct = throughPlatformRows(flat, platformId);
  return {
    direct,
    via,
    rowCount: direct.length + via.reduce((n, g) => n + g.rows.length, 0),
  };
}

/** A Through row with its filed-on record, and the sibling it is filed on, if any. */
function withFiledOn(
  row: IntegrationLaneRow,
  platformId: string | null,
  filedOn = (row.integration as SharedIntegrationItem).filed_on,
): IntegrationLaneRow {
  return {
    ...row,
    filedOn,
    ...(platformId !== null && filedOn.id !== platformId ? { filedOnSibling: filedOn } : {}),
  };
}
