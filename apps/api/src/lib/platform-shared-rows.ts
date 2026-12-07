/**
 * The "Through {platform}" lane's match and hide rules (AECI-2344,
 * `docs/STAGE_1_5_SPEC.md` §14.8 steps 6 and 7). Pure: no database, no clock.
 *
 * The SQL in `product-module-read.ts` selects a SUPERSET: live rows with one end on the
 * module's platform or a sibling, the other end outside the family, no hidden endpoint,
 * and at least one claim of any kind on a data object the module holds. A connector
 * endpoint row (Convention A, AECI-2406) is one of them: its partner is the connector,
 * the endpoint that is not `filed_on`, as for any row. This function decides the rest,
 * on the rows' hydrated claims, because the public-claim and refuted rules live in
 * TypeScript (`publicClaims`, `isClaimRefuted`).
 * The row's `data_object_slugs` already ran both, so it IS the qualifying set.
 *
 * Two readers share it, so the public page and the vendor's warning can never disagree:
 *
 *   - product detail (`routes/products.ts`) renders `shown`;
 *   - the vendor portal's hidden-row warning (§14.7b, AECI-2345) renders `shown` as the
 *     lane and `hidden` as the warnings, each naming the direct row that hid it.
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
   * The module's direct rows: everything in its `integrations_as_source` and
   * `integrations_as_target`, both delivered-tier tables (§14.8 step 7).
   */
  directRows: readonly DirectRowEnds[];
}

/**
 * What step 7 reads of a direct row: its id and both endpoint ids. Product detail passes
 * whole `ProductIntegrationItem`s. The vendor's shared-integrations read (AECI-2345)
 * passes the ids alone, from both delivered-tier tables.
 */
export type DirectRowEnds = Pick<ProductIntegrationItem, 'id'> & {
  source: { id: string };
  target: { id: string };
};

/** A matched row that ruling 10 hid, with the direct row that hid it. */
export interface HiddenSharedRow {
  row: SharedIntegrationItem;
  /** The id of the module's own row with the same partner. The lowest id when several. */
  hiddenByIntegrationId: string;
}

/** The outcome: the lane as the public page shows it, and the rows a direct row hid. */
export interface PlatformSharedRows {
  shown: SharedIntegrationItem[];
  hidden: HiddenSharedRow[];
}

/** The endpoint of a shared row that is not the record it is filed on. */
export function sharedRowPartner(row: SharedIntegrationItem): SharedIntegrationItem['source'] {
  return row.source.id === row.filed_on.id ? row.target : row.source;
}

/** By partner name through `compareText`, then integration id (§14.8 "Order"). */
function compareShared(a: SharedIntegrationItem, b: SharedIntegrationItem): number {
  return (
    compareText(sharedRowPartner(a).name, sharedRowPartner(b).name) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/**
 * §14.8 steps 6 and 7, then the order. Each candidate is kept once (by id), matched on
 * its qualifying data objects, and either shown or hidden by a direct row to the same
 * partner. Both outputs are sorted by partner name, then id. Two shared rows to the
 * same partner both show, one per row (§14.17 ruling 2).
 */
export function matchPlatformSharedRows(input: PlatformSharedRowsInput): PlatformSharedRows {
  const held = new Set(input.heldDataObjectSlugs);
  const family = new Set([...input.familyProductIds, input.pageProductId]);
  // Partner id -> the lowest id of a direct row to it.
  const directByPartner = new Map<string, string>();
  for (const row of input.directRows) {
    const partner = row.source.id === input.pageProductId ? row.target.id : row.source.id;
    const known = directByPartner.get(partner);
    if (known === undefined || row.id < known) directByPartner.set(partner, row.id);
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
    // Step 7, ruling 10.
    const hiddenBy = directByPartner.get(partner.id);
    if (hiddenBy !== undefined) hidden.push({ row, hiddenByIntegrationId: hiddenBy });
    else shown.push(row);
  }
  shown.sort(compareShared);
  hidden.sort((a, b) => compareShared(a.row, b.row));
  return { shown, hidden };
}
