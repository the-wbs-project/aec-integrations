/**
 * The public read of the `module` relation for product detail (AECI-2344,
 * `docs/STAGE_1_5_SPEC.md` §14.5, §14.8, §14.9).
 *
 * Eight un-awaited statements that product detail puts in its one `db.batch` (AECI-1507).
 * Each keys on the page product's id, which may be the scalar slug subquery, so none
 * waits on another's result and none adds a round trip:
 *
 *   - `moduleOf`: the platform, as a list row;
 *   - `modules`: the platform's modules, A to Z;
 *   - `siblings`: the other modules' slugs, for cache tags only (§14.12(a));
 *   - `dataObjects`: the product's own list and its platform's, in one read;
 *   - `sharedAsSource` / `sharedAsTarget`: the lane's SUPERSET from `integrations`
 *     (§14.8 "How the read runs"), one statement per side so each uses its endpoint index;
 *   - `sharedPairsAsA` / `sharedPairsAsB`: the same superset from
 *     `connector_evidenced_pairs` (AECI-2407), one statement per canonical slot.
 *
 * **A hidden platform is no family.** Every family subquery names only a visible
 * platform, so a module whose platform AECi hid reads as an ordinary product: no "Part
 * of" card, no lane and no list.
 *
 * **No parameter per row, no compound SELECT.** The family is `= ANY (ARRAY(subquery))`,
 * and no statement binds a parameter per row. `products-through-platform.spec.ts`
 * asserts both on the emitted SQL.
 *
 * None of this reaches `integration_count` or a §13.5 lockstep site (§14.11).
 */
import {
  DATA_OBJECT_LIST_OVERRIDE_FIELD,
  type FieldCorrection,
  type ProductDetail,
  type ProductListItem,
  type SharedIntegrationItem,
} from '@aeci/shared';
import { and, asc, eq, exists, inArray, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  claims,
  connectorEvidencedPairs,
  integrations,
  productDataObjects,
  productExtensions,
  products,
  taxonomyDataObjects,
} from '../db/schema';

import { textAsc } from './collation';
import {
  connectorEvidencedPairDetailConfig,
  partnerProductLinkConfig,
  productDetailIntegrationConfig,
  productListConfig,
  toProductIntegrationItem,
  toProductIntegrationItemFromEvidencedPair,
  toProductLink,
  toProductListItem,
  type RawProductEvidencedPairRow,
  type RawProductIntegrationRow,
  type RawProductListRow,
} from './drizzle-helpers';
import { dataObjectsCaption, toFieldCorrections, type CorrectionRow } from './field-captions';
import { liveEvidencedPairWhere, liveIntegrationWhere } from './live-integration';
import { visibleProductWhere } from './listing-visibility';
import { matchPlatformSharedRows } from './platform-shared-rows';
import { isModuleRow } from './product-relations';
import { compareTermsByDisplayOrder } from './taxonomy-order';

/** An integration endpoint column: `source_product_id` or `target_product_id`. */
type IntegrationEndpointColumn =
  | typeof integrations.sourceProductId
  | typeof integrations.targetProductId;

/** An evidenced pair's canonical endpoint column: `product_a_id` or `product_b_id`. */
type PairEndpointColumn =
  | typeof connectorEvidencedPairs.productAId
  | typeof connectorEvidencedPairs.productBId;

/** An endpoint column of either delivered-tier table. */
type EndpointColumn = IntegrationEndpointColumn | PairEndpointColumn;

/** The ids of the visible platform `productId` is a module of: zero or one row. */
function platformIdsOf(db: Db, productId: string | SQL) {
  return db
    .select({ id: productExtensions.hostProductId })
    .from(productExtensions)
    .innerJoin(products, eq(products.id, productExtensions.hostProductId))
    .where(and(eq(productExtensions.productId, productId), isModuleRow, visibleProductWhere));
}

/** The ids of `productId`'s siblings: the other modules of its visible platform. */
function siblingIdsOf(db: Db, productId: string | SQL) {
  return db
    .select({ id: productExtensions.productId })
    .from(productExtensions)
    .where(
      and(
        isModuleRow,
        ne(productExtensions.productId, productId),
        inArray(productExtensions.hostProductId, platformIdsOf(db, productId)),
      ),
    );
}

/**
 * `column = ANY (ARRAY(platform)) OR column = ANY (ARRAY(siblings))`: the column names a
 * record of `productId`'s family other than itself. Product detail widens the hides and
 * corrections keys of both delivered-tier tables with it, so an AECi value hide or
 * correction applies to a shared row exactly as to a direct one (§14.8 "Hides apply").
 *
 * Why arrays, not `IN (subquery)` (`public-read-plans.spec.ts`). Postgres evaluates an
 * `IN` joined by `OR` as a hashed subplan over every row of the table. `ARRAY(subquery)`
 * is uncorrelated, so it runs once as an init plan, and `column = ANY (array)` is an
 * index condition on the endpoint index, alone or in an OR (a BitmapOr).
 */
export function inModuleFamilyOf(db: Db, productId: string | SQL, column: EndpointColumn): SQL {
  return or(
    sql`${column} = ANY (ARRAY(${platformIdsOf(db, productId)}))`,
    sql`${column} = ANY (ARRAY(${siblingIdsOf(db, productId)}))`,
  ) as SQL;
}

/** The module's effective list as data-object ids (§14.5): its own minus its platform's. */
function heldDataObjectIdsOf(db: Db, productId: string | SQL) {
  return db
    .select({ id: productDataObjects.dataObjectId })
    .from(productDataObjects)
    .where(
      and(
        eq(productDataObjects.productId, productId),
        // The inner `product_data_objects` shadows the outer one, so its columns name
        // the platform's rows.
        notInArray(
          productDataObjects.dataObjectId,
          db
            .select({ id: productDataObjects.dataObjectId })
            .from(productDataObjects)
            .where(inArray(productDataObjects.productId, platformIdsOf(db, productId))),
        ),
      ),
    );
}

/**
 * One side of the lane's superset (§14.8 steps 1 to 5 plus "has any claim on held
 * data"). `filedOn` is the endpoint column on the platform or a sibling, `partner` the
 * other one.
 *
 * - Step 1: live (`liveIntegrationOn`: not retired, not vetoed, no hidden endpoint, which
 *   is step 5 too), with `filedOn` in the family.
 * - Step 2: `partner` is not the module, the platform or a sibling.
 * - Step 3: a connector endpoint row (Convention A, `powered_by` equal to one of the
 *   row's own endpoints) is a candidate like any other row, with the connector as the
 *   partner (ruled by Chris on 2026-12-07, AECI-2406). There is no `powered_by` filter.
 * - Step 4: `connector_evidenced_pairs` is read by {@link sharedPairSideWhere}.
 * - The claim test is any claim at all. Public and refuted are TypeScript's (step 6).
 */
function sharedSideWhere(
  db: Db,
  productId: string | SQL,
  filedOn: IntegrationEndpointColumn,
  partner: IntegrationEndpointColumn,
  heldDataObjectIds?: readonly string[],
): SQL {
  const platforms = () => platformIdsOf(db, productId);
  const siblings = () => siblingIdsOf(db, productId);
  return and(
    liveIntegrationWhere,
    inModuleFamilyOf(db, productId, filedOn),
    ne(partner, productId),
    notInArray(partner, platforms()),
    notInArray(partner, siblings()),
    exists(
      db
        .select({ one: sql`1` })
        .from(claims)
        .where(
          and(
            eq(claims.integrationId, integrations.id),
            // The stored effective list, or (the vendor preview, AECI-2345) the ids the
            // caller names. Either way TypeScript's step 6 decides.
            heldDataObjectIds
              ? inArray(claims.dataObjectId, [...heldDataObjectIds])
              : inArray(claims.dataObjectId, heldDataObjectIdsOf(db, productId)),
          ),
        ),
    ),
  ) as SQL;
}

/**
 * One canonical slot of the lane's superset from `connector_evidenced_pairs` (§14.8
 * step 1, AECI-2407). `filedOn` is the slot on the platform or a sibling, `partner` the
 * other one. The same exclusions as {@link sharedSideWhere}:
 *
 * - Live (`liveEvidencedPairWhere`): not retired, not vetoed (a Sync Service pair an
 *   endpoint vendor removed under §11e), no hidden endpoint and no hidden connector.
 * - `partner` is not the module, the platform or a sibling (ruling 13).
 * - At least one claim on held data. The correlated pair id is a Column inside the raw
 *   template, so the relational builder maps it to the root alias. A column inside a
 *   `db.select()` subquery would keep the table name, which the root alias shadows.
 */
function sharedPairSideWhere(
  db: Db,
  productId: string | SQL,
  filedOn: PairEndpointColumn,
  partner: PairEndpointColumn,
  heldDataObjectIds?: readonly string[],
): SQL {
  const held: SQL = heldDataObjectIds
    ? heldDataObjectIds.length > 0
      ? sql`(${sql.join(
          heldDataObjectIds.map((id) => sql`${id}`),
          sql`, `,
        )})`
      : sql`(SELECT NULL WHERE 0)`
    : sql`${heldDataObjectIdsOf(db, productId)}`;
  return and(
    liveEvidencedPairWhere,
    inModuleFamilyOf(db, productId, filedOn),
    ne(partner, productId),
    notInArray(partner, platformIdsOf(db, productId)),
    notInArray(partner, siblingIdsOf(db, productId)),
    sql`EXISTS (SELECT 1 FROM "claims" "lane_claims" WHERE "lane_claims"."connector_evidenced_pair_id" = ${connectorEvidencedPairs.id} AND "lane_claims"."data_object_id" IN ${held})`,
  ) as SQL;
}

/**
 * The lane's four superset statements (§14.8): one per side over `integrations`, and one
 * per canonical slot over `connector_evidenced_pairs` (AECI-2407). Product detail takes
 * them through {@link productModuleQueries}. The vendor's shared-integrations read
 * (AECI-2345, §14.7b) takes them directly, with `heldDataObjectIds` naming every term
 * it will match on: the stored effective list, plus a staged list for the save-time
 * preview. At most the vocabulary's size, so the bound parameters stay under D1's 100.
 */
export function platformSharedCandidateQueries(
  db: Db,
  productId: string | SQL,
  heldDataObjectIds?: readonly string[],
) {
  // Filed on the source: the partner is the target, and only it loads categories and
  // its vendor, as on the direct relations (AECI-1781).
  return {
    // Filed on A: the partner is B, and only it loads categories and its vendor.
    sharedPairsAsA: db.query.connectorEvidencedPairs.findMany({
      ...connectorEvidencedPairDetailConfig,
      with: { ...connectorEvidencedPairDetailConfig.with, productB: partnerProductLinkConfig },
      where: sharedPairSideWhere(
        db,
        productId,
        connectorEvidencedPairs.productAId,
        connectorEvidencedPairs.productBId,
        heldDataObjectIds,
      ),
    }),
    sharedPairsAsB: db.query.connectorEvidencedPairs.findMany({
      ...connectorEvidencedPairDetailConfig,
      with: { ...connectorEvidencedPairDetailConfig.with, productA: partnerProductLinkConfig },
      where: sharedPairSideWhere(
        db,
        productId,
        connectorEvidencedPairs.productBId,
        connectorEvidencedPairs.productAId,
        heldDataObjectIds,
      ),
    }),
    sharedAsSource: db.query.integrations.findMany({
      ...productDetailIntegrationConfig,
      with: { ...productDetailIntegrationConfig.with, targetProduct: partnerProductLinkConfig },
      where: sharedSideWhere(
        db,
        productId,
        integrations.sourceProductId,
        integrations.targetProductId,
        heldDataObjectIds,
      ),
    }),
    sharedAsTarget: db.query.integrations.findMany({
      ...productDetailIntegrationConfig,
      with: { ...productDetailIntegrationConfig.with, sourceProduct: partnerProductLinkConfig },
      where: sharedSideWhere(
        db,
        productId,
        integrations.targetProductId,
        integrations.sourceProductId,
        heldDataObjectIds,
      ),
    }),
  };
}

/** The eight statements. Unbounded on purpose, like the direct lists: a cap would render
 *  an incomplete lane with no way to see the rest. */
export function productModuleQueries(db: Db, productId: string | SQL) {
  const orderBy = [textAsc(products.name), asc(products.id)];
  return {
    moduleOf: db.query.products.findMany({
      ...productListConfig,
      where: and(visibleProductWhere, inArray(products.id, platformIdsOf(db, productId))),
      limit: 1,
    }),
    modules: db.query.products.findMany({
      ...productListConfig,
      where: and(
        visibleProductWhere,
        inArray(
          products.id,
          db
            .select({ id: productExtensions.productId })
            .from(productExtensions)
            .where(and(eq(productExtensions.hostProductId, productId), isModuleRow)),
        ),
      ),
      orderBy,
    }),
    siblings: db
      .select({ id: products.id, slug: products.slug })
      .from(products)
      .where(and(visibleProductWhere, inArray(products.id, siblingIdsOf(db, productId))))
      .orderBy(asc(products.slug)),
    dataObjects: db
      .select({
        productId: productDataObjects.productId,
        slug: taxonomyDataObjects.slug,
        name: taxonomyDataObjects.name,
        displayOrder: taxonomyDataObjects.displayOrder,
      })
      .from(productDataObjects)
      .innerJoin(taxonomyDataObjects, eq(taxonomyDataObjects.id, productDataObjects.dataObjectId))
      .where(
        or(
          eq(productDataObjects.productId, productId),
          inArray(productDataObjects.productId, platformIdsOf(db, productId)),
        ),
      ),
    ...platformSharedCandidateQueries(db, productId),
  };
}

/** What {@link toProductModuleFields} reads: the eight statements' rows. */
export interface ProductModuleRows {
  moduleOf: readonly RawProductListRow[];
  modules: readonly RawProductListRow[];
  siblings: readonly { id: string; slug: string }[];
  dataObjects: readonly {
    productId: string;
    slug: string;
    name: string;
    displayOrder: number | null;
  }[];
  sharedAsSource: readonly RawProductIntegrationRow[];
  sharedAsTarget: readonly RawProductIntegrationRow[];
  /** AECI-2407: connector-delivered pairs filed on canonical slot A, then slot B. */
  sharedPairsAsA: readonly RawProductEvidencedPairRow[];
  sharedPairsAsB: readonly RawProductEvidencedPairRow[];
}

/** The §14.9 fields `toProductModuleFields` fills. */
export type ProductModuleFields = Pick<
  ProductDetail,
  | 'module_of'
  | 'modules'
  | 'sibling_module_slugs'
  | 'data_objects_held'
  | 'platform_shared_data_objects'
  | 'integrations_through_platform'
>;

type Term = ProductModuleRows['dataObjects'][number];

/** AECi's corrections by entity id, as `groupCorrections` returns them. */
type CorrectionsById = ReadonlyMap<string, readonly CorrectionRow[]>;

function toTerms(rows: readonly Term[]): { slug: string; name: string }[] {
  return [...rows].sort(compareTermsByDisplayOrder).map(({ slug, name }) => ({ slug, name }));
}

/** A lane row, framed relative to the record it is filed on (§14.9). */
export function toShared(
  raw: RawProductIntegrationRow,
  filedOnIsSource: boolean,
  corrections: CorrectionsById,
): SharedIntegrationItem {
  return {
    // §14.10 (AECI-2344): a lane row carries its corrections as a direct row does.
    ...toProductIntegrationItem(raw, filedOnIsSource, corrections),
    filed_on: toProductLink(filedOnIsSource ? raw.sourceProduct : raw.targetProduct),
  };
}

/**
 * A connector-delivered pair as a lane row (AECI-2407), framed relative to the record it
 * is filed on through the evidenced-pair item builder, so the claims are flipped out of
 * the canonical A/B frame exactly as on the record's own page. It carries `via`, so the
 * page groups it under "Via {connector}" and step 7 reads its connector.
 */
export function toSharedPair(
  raw: RawProductEvidencedPairRow,
  filedOnIsA: boolean,
  corrections: CorrectionsById,
): SharedIntegrationItem {
  const filedOn = filedOnIsA ? raw.productA : raw.productB;
  return {
    ...toProductIntegrationItemFromEvidencedPair(raw, filedOn.id, corrections),
    filed_on: toProductLink(filedOn),
  };
}

/**
 * The §14.9 fields from the eight statements' rows. `detail` is the page product's
 * detail as `toProductDetail` built it: its id and its own rows from both tables, so
 * its Direct lane and its Via groups (§14.8 step 7).
 *
 * - A module carries `module_of`, its siblings' slugs, its effective list, the
 *   platform's list and the lane.
 * - A platform carries `modules` and its own list.
 * - A product in no family carries none of it, even with a stored list (§14.7a: an
 *   unlink leaves the list stored, and readers show a list only inside a family).
 */
export function toProductModuleFields(
  detail: Pick<ProductDetail, 'id' | 'integrations_as_source' | 'integrations_as_target'>,
  rows: ProductModuleRows,
  /** AECi's corrections by entity id (`groupCorrections`), the lane rows' included. */
  corrections: CorrectionsById = new Map(),
): ProductModuleFields {
  const platform = rows.moduleOf[0] ?? null;
  const modules: ProductListItem[] = rows.modules.map(toProductListItem);
  const own = rows.dataObjects.filter((row) => row.productId === detail.id);
  if (!platform) {
    return {
      module_of: null,
      modules,
      sibling_module_slugs: [],
      data_objects_held: modules.length > 0 ? toTerms(own) : [],
      platform_shared_data_objects: [],
      integrations_through_platform: [],
    };
  }
  const platformList = rows.dataObjects.filter((row) => row.productId === platform.id);
  const platformSlugs = new Set(platformList.map((row) => row.slug));
  // §14.5: readers subtract too, so a platform list that grew later never double-counts.
  const held = toTerms(own.filter((row) => !platformSlugs.has(row.slug)));
  const lane = matchPlatformSharedRows({
    pageProductId: detail.id,
    familyProductIds: [platform.id, ...rows.siblings.map((row) => row.id)],
    heldDataObjectSlugs: held.map((term) => term.slug),
    candidates: [
      ...rows.sharedAsSource.map((raw) => toShared(raw, true, corrections)),
      ...rows.sharedAsTarget.map((raw) => toShared(raw, false, corrections)),
      ...rows.sharedPairsAsA.map((raw) => toSharedPair(raw, true, corrections)),
      ...rows.sharedPairsAsB.map((raw) => toSharedPair(raw, false, corrections)),
    ],
    directRows: [...detail.integrations_as_source, ...detail.integrations_as_target],
  });
  return {
    module_of: toProductListItem(platform),
    // A module has no modules: nesting is refused (§14.3). Read through anyway.
    modules,
    sibling_module_slugs: rows.siblings.map((row) => row.slug),
    data_objects_held: held,
    platform_shared_data_objects: toTerms(platformList),
    integrations_through_platform: lane.shown,
  };
}

/**
 * `detail` with the section 14.9 fields and the "Data it holds" caption (section 14.14)
 * applied. The caption reads `data_objects_edited_at` here, outside the
 * ranking-firewalled route module, as every other caption stamp is read in
 * `drizzle-helpers.ts`. It shows only while the page shows the list (`dataObjectsCaption`).
 */
export function withProductModuleFields(
  detail: ProductDetail,
  raw: { dataObjectsEditedAt?: string | null },
  corrections: CorrectionsById,
  rows: ProductModuleRows,
): ProductDetail {
  const fields = toProductModuleFields(detail, rows, corrections);
  return {
    ...detail,
    ...fields,
    captions: detail.captions && {
      ...detail.captions,
      data_objects: dataObjectsCaption({
        vendorName: detail.vendor?.name ?? null,
        shown: fields.data_objects_held.length > 0,
        editedAt: raw.dataObjectsEditedAt ?? null,
      }),
      corrections: withDataListCorrection(detail, rows, corrections, fields),
    },
  };
}

/**
 * AECI-2353: the page's corrections with AECi's data list correction added, when the
 * product is in a family and its stored list still holds the corrected set. Built here
 * because only this read has the stored list. `toProductDetail` leaves the field out: it
 * passes no live list for it, so `toFieldCorrections` fails closed there.
 */
function withDataListCorrection(
  detail: Pick<ProductDetail, 'id' | 'captions'>,
  rows: ProductModuleRows,
  corrections: CorrectionsById,
  fields: ProductModuleFields,
): FieldCorrection[] {
  const others = (detail.captions?.corrections ?? []).filter(
    (c) => c.field !== DATA_OBJECT_LIST_OVERRIDE_FIELD,
  );
  if (!fields.module_of && fields.modules.length === 0) return others;
  const own = rows.dataObjects.filter((row) => row.productId === detail.id).map((r) => r.slug);
  const listRows = (corrections.get(detail.id) ?? []).filter(
    (row) => row.field === DATA_OBJECT_LIST_OVERRIDE_FIELD,
  );
  const added = toFieldCorrections(listRows, { [DATA_OBJECT_LIST_OVERRIDE_FIELD]: own });
  return [...others, ...added].sort((a, b) => (a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
}
