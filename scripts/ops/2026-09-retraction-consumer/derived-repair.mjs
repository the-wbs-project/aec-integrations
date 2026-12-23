// derived-repair.mjs — the derived writes the retraction consumer puts in each delete
// batch: the vendor freshness stamp (AECI-2193), and the product `integration_count`
// repair with its `updated_at` stamp (AECI-2224).
//
// Pure, dependency-free, no I/O. Imported by `consume.mjs` and executed against the
// Postgres test database by `apps/api/src/test/retraction-consumer-repair.spec.ts`, because
// `scripts/ops/**` has no test harness of its own. Postgres SQL since AECI-2636 (DRAFT for
// the AECI-2594 move).
//
// ─── WHY THESE RIDE IN THE DELETE BATCH ──────────────────────────────────────
//
// A re-run builds its plan from the rows still live. A row a committed batch deleted reads
// as already gone and is never re-planned, so any repair that ran in a later write is lost
// for good if the run stops between the two. Each batch therefore carries its own repairs,
// after its deletes, in the same transaction.
//
// ─── WHY THE DATABASE CLOCK ──────────────────────────────────────────────────
//
// The 08:00 Algolia sync reads `updated_at > watermark`. A timestamp taken in the script
// before the write can fall at or before a sync's cutoff while the row is still invisible
// to that sync, and the sync then steps past it. The stamps are the copies of
// `VENDOR_FRESHNESS_STAMP_SQL` and `PRODUCT_FRESHNESS_STAMP_SQL` in
// `apps/api/src/lib/retract-product.ts`: the database clock at the write, and never at or
// behind the stored watermark for that entity. `retract-product.spec.ts` pins both copies
// equal to the text the dialect module renders.
//
// Both are derived writes (ADR 0022): no `audit_log` row. The batch's per-row
// `integration.deleted` rows already record the change.

import { ddlHasColumn } from './vendor-held.mjs';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ids are interpolated, not bound: each batch is a list of SQL texts. That is safe only
 * because every id here came from the review app or from the database as a uuid; this
 * assertion is what keeps it that way if the source ever changes.
 */
export function sqlIdList(ids) {
  for (const id of ids) {
    if (!UUID_RE.test(id)) throw new Error(`Not a UUID, refusing to interpolate: ${id}`);
  }
  return ids.map((id) => `'${id}'`).join(',');
}

/** The stored timestamp text of `instant`: UTC, milliseconds, a `Z` (`isoText` in the dialect). */
const isoText = (instant) =>
  `to_char((${instant}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/**
 * The watermark-safe stamp for one sync entity, as `freshnessStamp` in
 * `apps/api/src/lib/retract-product.ts` renders it: the later of the database clock and
 * one millisecond past the stored watermark field. A watermark that does not parse reads
 * NULL and falls back to the clock.
 */
function freshnessStamp(entity) {
  const field = `(jsonb_path_query_first((sc."value")::jsonb, 'strict $.${entity}'::jsonpath, '{}'::jsonb, true) #>> '{}')`;
  const parsed = `(CASE WHEN pg_input_is_valid(${field}, 'timestamptz') THEN (${field})::timestamptz END)`;
  const now = isoText('clock_timestamp()');
  const past = `coalesce((SELECT ${isoText(`${parsed} + ('+0.001 seconds'::text)::interval`)} FROM "stats_cache" sc WHERE sc."key" = 'algolia_sync_watermark'), '')`;
  return `(CASE WHEN ${now} IS NULL OR ${past} IS NULL THEN NULL ELSE greatest(${now}, ${past}) END)`;
}

/** AECI-2193: a copy of `VENDOR_FRESHNESS_STAMP_SQL` in `apps/api/src/lib/retract-product.ts`. */
export const VENDOR_FRESHNESS_STAMP_SQL = freshnessStamp('vendors');

/** AECI-2224: a copy of `PRODUCT_FRESHNESS_STAMP_SQL` in `apps/api/src/lib/retract-product.ts`. */
export const PRODUCT_FRESHNESS_STAMP_SQL = freshnessStamp('products');

/**
 * AECI-2193: stamp the vendors of `productIds`. A vendor's search count is its reach over
 * every edge touching its products (AECI-1897), computed at index time, so the stamp is
 * the whole repair. `null` for an empty list.
 */
export function vendorStampSql(productIds) {
  if (productIds.length === 0) return null;
  return `UPDATE "vendors" SET "updated_at" = ${VENDOR_FRESHNESS_STAMP_SQL} WHERE "id" IN (SELECT pv."vendor_id" FROM "product_vendors" pv WHERE pv."product_id" IN (${sqlIdList(productIds)}));`;
}

/**
 * The live filters the count repair interpolates, probed from each table's DDL. Probed,
 * not assumed: a migration reaches each tier at its next deploy, and naming a missing
 * column would fail the whole delete batch. Without the column nothing is filtered, which
 * is also the right answer for that tier.
 *
 * The AECI-721 rule: DELIVERED edges regardless of which table holds them. Omitting the
 * `connector_evidenced_pairs` term would write the pre-AECI-721 answer back over a correct
 * count. `powered_by_product_id` is NOT in the expression, matching `computeExpected` in
 * `apps/api/src/lib/recompute-counts.ts`. Live `integrations` rows only (AECI-1010): the
 * literal `retired_at IS NULL`, because this `.mjs` cannot import
 * `@aeci/shared/live-integration`. `count-lockstep.spec.ts` scans for it (site X5).
 */
export function countRepairFilters({ integrationsDdl, pairsDdl, productsDdl }) {
  const liveFilter = ddlHasColumn(integrationsDdl, 'retired_at') ? 'AND retired_at IS NULL' : '';
  // AECI-1091: the evidenced arm counts live pairs only too, probed on its own DDL
  // (migration 0049 reaches a tier at a different promote than 0044).
  const evidencedLiveFilter = ddlHasColumn(pairsDdl, 'retired_at') ? 'AND retired_at IS NULL' : '';
  // AECI-2042: a row an endpoint vendor vetoed is not live either (`vetoed_at`, migration
  // 0132, on both tables). The literal mirrors `notVetoedSql` in
  // `@aeci/shared/live-integration`.
  const integrationsVetoFilter = ddlHasColumn(integrationsDdl, 'vetoed_at')
    ? 'AND vetoed_at IS NULL'
    : '';
  const pairsVetoFilter = ddlHasColumn(pairsDdl, 'vetoed_at') ? 'AND vetoed_at IS NULL' : '';
  // AECI-1238: a row touching a hidden product is not live either, the same clause as
  // `liveIntegrationSql` / `liveEvidencedPairSql`. Probed on `products` (migration 0113).
  // Postgres has no index hint (SQLite's `INDEXED BY`): the planner picks the partial
  // `products_hidden_idx` itself, as it does for the shared clause.
  const hiddenEndpointFilter = (columns) =>
    ddlHasColumn(productsDdl, 'hidden_at')
      ? `AND NOT EXISTS (SELECT 1 FROM products lh_hp WHERE lh_hp.id IN (${columns}) AND lh_hp.hidden_at IS NOT NULL)`
      : '';
  return {
    liveFilter,
    evidencedLiveFilter,
    integrationsVetoFilter,
    pairsVetoFilter,
    integrationsHiddenFilter: hiddenEndpointFilter(
      'integrations.source_product_id, integrations.target_product_id, integrations.powered_by_product_id',
    ),
    pairsHiddenFilter: hiddenEndpointFilter(
      'connector_evidenced_pairs.product_a_id, connector_evidenced_pairs.product_b_id, connector_evidenced_pairs.connector_product_id',
    ),
  };
}

/**
 * AECI-2224: one statement per product, recomputing `integration_count` from what is live
 * after the batch's deletes and stamping `updated_at` with {@link PRODUCT_FRESHNESS_STAMP_SQL}.
 * The stamp is what lets the 08:00 sync carry the corrected count to the search record;
 * `reconcile-product-counts.ts` without `--fix` does not stamp. It also moves each page's
 * sitemap `<lastmod>`, which is correct: the content changed. Must run AFTER the deletes.
 */
export function productCountRepairSql(productIds, filters) {
  const {
    liveFilter,
    evidencedLiveFilter,
    integrationsVetoFilter,
    pairsVetoFilter,
    integrationsHiddenFilter,
    pairsHiddenFilter,
  } = filters;
  sqlIdList(productIds);
  return productIds.map(
    (pid) =>
      `UPDATE products SET integration_count =
         ((SELECT COUNT(*) FROM integrations
             WHERE (source_product_id = '${pid}' OR target_product_id = '${pid}') ${liveFilter} ${integrationsVetoFilter} ${integrationsHiddenFilter})
          + (SELECT COUNT(*) FROM connector_evidenced_pairs
               WHERE (product_a_id = '${pid}' OR product_b_id = '${pid}' OR connector_product_id = '${pid}') ${evidencedLiveFilter} ${pairsVetoFilter} ${pairsHiddenFilter})),
         updated_at = ${PRODUCT_FRESHNESS_STAMP_SQL}
       WHERE id = '${pid}';`,
  );
}
