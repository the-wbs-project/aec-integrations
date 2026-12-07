/**
 * The "Through {platform}" lane's match and hide rules (AECI-2344, AECI-2407,
 * `docs/STAGE_1_5_SPEC.md` §14.8 steps 6 and 7). Pure: no database, no clock.
 *
 * The SQL in `product-module-read.ts` selects a SUPERSET from both delivered-tier
 * tables: live `integrations` rows and live connector-delivered pairs with one end on the
 * module's platform or a sibling, the other end outside the family, no hidden endpoint or
 * connector, and at least one claim of any kind on a data object the module holds. A
 * connector endpoint row (Convention A, AECI-2406) is one of them: its partner is the
 * connector, the endpoint that is not `filed_on`, as for any row. This function decides
 * the rest, on the rows' hydrated claims, because the public-claim and refuted rules live
 * in TypeScript (`publicClaims`, `isClaimRefuted`). The row's `data_object_slugs` already
 * ran both, so it IS the qualifying set.
 *
 * **Two hide rules (step 7).** A row's connector is the one the public page groups it
 * under ({@link rowConnectorId}, the API twin of the web's `routeIntegrationLane`):
 *
 *   - A plain row has no connector. It is hidden when the module has ANY row of its own to
 *     the same partner, in its Direct lane or in a Via group (ruling 10, unchanged). A
 *     Convention A row is plain: its powering product is one of its own endpoints.
 *   - A connector row is hidden only when the module has a row of its own to the same
 *     partner THROUGH THE SAME CONNECTOR: a row in the module's own "Via {connector}"
 *     group (ruled by Chris on 2026-12-07, AECI-2407). A native row, or another
 *     connector's row, to that partner does not hide it.
 *
 * Two readers share it, so the public page and the vendor's warning can never disagree:
 *
 *   - product detail (`routes/products.ts`) renders `shown`;
 *   - the vendor portal's hidden-row warning (§14.7b, AECI-2345) renders `shown` as the
 *     lane and `hidden` as the warnings, each naming the module's row that hid it.
 */
import type { ProductIntegrationItem, SharedIntegrationItem } from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';

/** What {@link matchPlatformSharedRows} needs about the module page. */
export interface PlatformSharedRowsInput {
  /** The module whose page shows the lane. */
  pageProductId: string;
  /**
   * The module's family: its platform and every sibling module. The module itself is
   * added by the function. A row whose partner is in the family never matches
   * (ruling 13). The SQL already drops these. This is the belt.
   */
  familyProductIds: readonly string[];
  /** The module's EFFECTIVE list (§14.5): its stored slugs minus the platform's. */
  heldDataObjectSlugs: readonly string[];
  /** The candidates, each mapped relative to the record it is filed on (§14.9). */
  candidates: readonly SharedIntegrationItem[];
  /**
   * The module's own rows: everything in its `integrations_as_source` and
   * `integrations_as_target`, from both delivered-tier tables, so its Direct lane and
   * its Via groups alike (§14.8 step 7).
   */
  directRows: readonly DirectRowEnds[];
}

/**
 * What a row's connector is read from: both endpoint ids, an evidenced pair's connector
 * (`via`) and an `integrations` row's powering product. An absent field reads as none.
 */
export interface RowConnectorFields {
  source: { id: string };
  target: { id: string };
  via?: { id: string } | null;
  powered_by_product?: { id: string } | null;
}

/**
 * What step 7 reads of the module's own row: its id, both endpoint ids and its connector
 * fields. Product detail passes whole `ProductIntegrationItem`s. The vendor's
 * shared-integrations read (AECI-2345) passes the ids alone, from both delivered-tier
 * tables.
 */
export type DirectRowEnds = Pick<ProductIntegrationItem, 'id'> & RowConnectorFields;

/** A matched row that step 7 hid, with the module's row that hid it. */
export interface HiddenSharedRow {
  row: SharedIntegrationItem;
  /**
   * The id of the module's own row with the same partner, through the same connector
   * when `row` has one. The lowest id when several.
   */
  hiddenByIntegrationId: string;
}

/** The outcome: the lane as the public page shows it, and the rows step 7 hid. */
export interface PlatformSharedRows {
  shown: SharedIntegrationItem[];
  hidden: HiddenSharedRow[];
}

/** The endpoint of a shared row that is not the record it is filed on. */
export function sharedRowPartner(row: SharedIntegrationItem): SharedIntegrationItem['source'] {
  return row.source.id === row.filed_on.id ? row.target : row.source;
}

/**
 * The id of the connector the public page groups a row under, or `null` for a row it
 * lists flat. The API twin of clauses (a) and (b) of the web's `routeIntegrationLane`
 * (`apps/web/src/app/products/connector-lane-grouping.ts`, §13.2), so the hide rule reads
 * the grouping the page shows:
 *
 *   (a) a row powered by one of its own endpoints (Convention A) has none;
 *   (b) an evidenced pair's connector (`via`), else a powering product that is neither
 *       endpoint.
 *
 * Clause (c), an `iPaaS` row with no connector, names no product, so it takes the plain
 * rule. The two functions change together.
 */
export function rowConnectorId(row: RowConnectorFields): string | null {
  const poweredBy = row.powered_by_product ?? null;
  if (poweredBy && (poweredBy.id === row.source.id || poweredBy.id === row.target.id)) {
    return null;
  }
  return row.via?.id ?? poweredBy?.id ?? null;
}

/** By partner name through `compareText`, then integration id (§14.8 "Order"). */
function compareShared(a: SharedIntegrationItem, b: SharedIntegrationItem): number {
  return (
    compareText(sharedRowPartner(a).name, sharedRowPartner(b).name) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Keep the lowest id per key. */
function keepLowest(map: Map<string, string>, key: string, id: string): void {
  const known = map.get(key);
  if (known === undefined || id < known) map.set(key, id);
}

/** The key of a (partner, connector) pair. Ids are UUIDs, so a space never collides. */
function partnerConnectorKey(partnerId: string, connectorId: string): string {
  return `${partnerId} ${connectorId}`;
}

/**
 * §14.8 steps 6 and 7, then the order. Each candidate is kept once (by id), matched on
 * its qualifying data objects, and either shown or hidden: a plain row by the module's
 * own row to the same partner, a connector row by the module's own row to the same
 * partner through the same connector. Both outputs are sorted by partner name, then id.
 * Two shared rows to the same partner both show, one per row (§14.17 ruling 2).
 */
export function matchPlatformSharedRows(input: PlatformSharedRowsInput): PlatformSharedRows {
  const held = new Set(input.heldDataObjectSlugs);
  const family = new Set([...input.familyProductIds, input.pageProductId]);
  // Partner id -> the lowest id of an own row to it (the plain rule).
  const ownByPartner = new Map<string, string>();
  // (partner, connector) -> the lowest id of an own row to that partner through that
  // connector (the connector rule, AECI-2407).
  const ownByPartnerConnector = new Map<string, string>();
  for (const row of input.directRows) {
    const partner = row.source.id === input.pageProductId ? row.target.id : row.source.id;
    keepLowest(ownByPartner, partner, row.id);
    const connector = rowConnectorId(row);
    if (connector !== null) {
      keepLowest(ownByPartnerConnector, partnerConnectorKey(partner, connector), row.id);
    }
  }

  const seen = new Set<string>();
  const shown: SharedIntegrationItem[] = [];
  const hidden: HiddenSharedRow[] = [];
  for (const row of input.candidates) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const partner = sharedRowPartner(row);
    // Ruling 13: a row whose other end is in the family is an ordinary integration.
    if (family.has(partner.id)) continue;
    // Step 6, ruling 9: no qualifying claim on held data, no match.
    if (!row.data_object_slugs.some((slug) => held.has(slug))) continue;
    // Step 7: ruling 10 for a plain row, the 2026-12-07 ruling for a connector row.
    const connector = rowConnectorId(row);
    const hiddenBy =
      connector === null
        ? ownByPartner.get(partner.id)
        : ownByPartnerConnector.get(partnerConnectorKey(partner.id, connector));
    if (hiddenBy !== undefined) hidden.push({ row, hiddenByIntegrationId: hiddenBy });
    else shown.push(row);
  }
  shown.sort(compareShared);
  hidden.sort((a, b) => compareShared(a.row, b.row));
  return { shown, hidden };
}
