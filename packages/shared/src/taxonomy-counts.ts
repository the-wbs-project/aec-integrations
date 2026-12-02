/**
 * Stored taxonomy term counts (AECI-2257): the one SQL source for `product_count` and
 * `integration_count` on `taxonomy_categories`, `taxonomy_audiences`, `taxonomy_phases`
 * and `taxonomy_trades`.
 *
 * Until AECI-2257 the four list endpoints computed both counts per term, per request.
 * They were 82% of all rows read on prod D1 (255 M of 312 M over 7 days to
 * 2026-11-28), and one `GET /api/audiences` read about 72,600 rows. That read load is
 * what let a crawler burst overload D1 on 2026-11-27 (AECI-2253). The counts change
 * only on a catalog write, so every writer now recomputes them in its own `db.batch`
 * and the reads select the stored columns.
 *
 * Raw SQL strings, not Drizzle, because four callers need the same text: the API batch
 * builder (`apps/api/src/lib/taxonomy-counts.ts`), the migration backfill, the local
 * seed step (`apps/api/seed/taxonomy-counts.sql`) and the `ops:retract-product`
 * script. `taxonomy-counts.spec.ts` in `apps/api` pins the migration and the seed file
 * to {@link TAXONOMY_COUNT_RECOMPUTE_SQL}.
 *
 * The rule, unchanged from the read-time form it replaces:
 *
 *   - `product_count`: join rows whose product is visible (AECI-1238).
 *   - `integration_count`: LIVE `integrations` rows (`liveIntegrationSql`: not retired,
 *     not vetoed, no hidden endpoint) with EITHER endpoint tagged with the term. An
 *     integration with both endpoints tagged counts once. Connector-evidenced pairs do
 *     not count here, which is the pre-existing gap `STAGE_1_5_SPEC.md` §13.5 records
 *     as lockstep site X3.
 *
 * **A UNION, never an OR.** The read-time form filtered `source_product_id IN (…) OR
 * target_product_id IN (…)`. On the production planner that OR scanned all of
 * `integrations` per term. Here each arm is its own SELECT on its own index
 * (`integrations_source_idx`, `integrations_target_idx`), the UNION removes the
 * both-ends duplicate, and the outer count looks each id up by primary key. Do not fold
 * the arms back into one WHERE.
 */
import { liveIntegrationSql } from './live-integration';
import { endpointsVisibleSql } from './listing-visibility';

/** One taxonomy facet: the term table, its product join table, and the join's term FK. */
export interface TaxonomyCountFacet {
  readonly facet: 'category' | 'audience' | 'phase' | 'trade';
  readonly table: string;
  readonly join: string;
  readonly fk: string;
}

export const TAXONOMY_COUNT_FACETS: readonly TaxonomyCountFacet[] = [
  {
    facet: 'category',
    table: 'taxonomy_categories',
    join: 'product_categories',
    fk: 'category_id',
  },
  {
    facet: 'audience',
    table: 'taxonomy_audiences',
    join: 'product_audiences',
    fk: 'audience_id',
  },
  { facet: 'phase', table: 'taxonomy_phases', join: 'product_phases', fk: 'phase_id' },
  { facet: 'trade', table: 'taxonomy_trades', join: 'product_trades', fk: 'trade_id' },
];

/** The outer term row's id, fully qualified so no subquery's own `id` can shadow it. */
function termId(f: TaxonomyCountFacet): string {
  return `"${f.table}"."id"`;
}

/** The product ids tagged with the outer term. */
function taggedProducts(f: TaxonomyCountFacet): string {
  return `SELECT j.product_id FROM ${f.join} j WHERE j.${f.fk} = ${termId(f)}`;
}

/** `product_count` for the outer term: visible tagged products. */
export function termProductCountSql(f: TaxonomyCountFacet): string {
  return `(SELECT count(*) FROM ${f.join} j WHERE j.${f.fk} = ${termId(f)} AND ${endpointsVisibleSql(['j.product_id'])})`;
}

/**
 * `integration_count` for the outer term: live integrations with either endpoint
 * tagged, as a UNION of the two index lookups. Lockstep site X3.
 */
export function termIntegrationCountSql(f: TaxonomyCountFacet): string {
  return `(SELECT count(*) FROM integrations i WHERE i.id IN (SELECT s.id FROM integrations s WHERE s.source_product_id IN (${taggedProducts(f)}) UNION SELECT t.id FROM integrations t WHERE t.target_product_id IN (${taggedProducts(f)})) AND ${liveIntegrationSql('i')})`;
}

/** Recompute both stored counts for every term of one facet. */
export function taxonomyCountRecomputeSql(f: TaxonomyCountFacet): string {
  return `UPDATE "${f.table}" SET "product_count" = ${termProductCountSql(f)}, "integration_count" = ${termIntegrationCountSql(f)}`;
}

/**
 * The four recompute statements, one per facet. Whole-table on purpose: ~110 terms in
 * total, and a writer does not have to work out which terms its change touched (a
 * taxonomy edit loses the old term ids, a hide moves its counterparts' terms). The cost
 * is paid per catalog write, never per page view.
 */
export const TAXONOMY_COUNT_RECOMPUTE_SQL: readonly string[] =
  TAXONOMY_COUNT_FACETS.map(taxonomyCountRecomputeSql);

/**
 * The drift read for one facet: every term whose stored counts differ from a live
 * recompute. Read by the `taxonomy_count_drift` data-quality check.
 */
export function taxonomyCountDriftSql(f: TaxonomyCountFacet): string {
  return `SELECT * FROM (SELECT "slug", "product_count" AS stored_product_count, ${termProductCountSql(f)} AS live_product_count, "integration_count" AS stored_integration_count, ${termIntegrationCountSql(f)} AS live_integration_count FROM "${f.table}") WHERE stored_product_count <> live_product_count OR stored_integration_count <> live_integration_count ORDER BY "slug"`;
}
