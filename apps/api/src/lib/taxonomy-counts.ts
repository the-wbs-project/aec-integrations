/**
 * Stored taxonomy term counts, the API side (AECI-2257). The SQL lives once in
 * `@aeci/shared/taxonomy-counts`. This module turns it into batch statements and the
 * drift read.
 *
 * **Every catalog writer pushes {@link taxonomyCountRecomputeStmts} into its own
 * `db.batch`**, after its mutation. Committing the counts with the change matters for
 * the cache: a purge enqueued after the batch re-renders a page that already reads the
 * new count. A post-commit recompute would race the purge, the way AECI-1010 found for
 * `products.integration_count`. A writer is anything that changes:
 *
 *   - a product's taxonomy (the four `product_*` join tables),
 *   - an integration's liveness (insert, retire, restore, veto, delete, endpoint move),
 *   - a product's visibility (`hidden_at`), or a product's existence.
 *
 * `taxonomy-counts.spec.ts` scans the writer files and fails when one stops carrying
 * the statements. `taxonomy_count_drift` (`data-quality.ts`) is the run-time backstop
 * for raw SQL, the datatool and ops scripts.
 *
 * Derived columns, so no audit row (ADR 0022's `recompute-counts` exemption).
 */
import {
  TAXONOMY_COUNT_FACETS,
  taxonomyCountDriftSql,
  termIntegrationCountSql,
  termProductCountSql,
  type TaxonomyCountFacet,
} from '@aeci/shared/taxonomy-counts';
import { sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
} from '../db/schema';
import type { BatchStmt } from './audit';
import { runBatch } from '../db/batch';
import { dbAll, dbRun } from '../db/raw';

const TERM_TABLES = {
  category: taxonomyCategories,
  audience: taxonomyAudiences,
  phase: taxonomyPhases,
  trade: taxonomyTrades,
} as const;

/**
 * One facet's whole-table recompute, as a Drizzle UPDATE builder so it is lazy on every
 * driver and joins a caller's `db.batch` (a `dbRun(db, sql)` executes at once on the test
 * driver). The SET expressions are the shared ones, so the text matches
 * `TAXONOMY_COUNT_RECOMPUTE_SQL` up to Drizzle's quoting. `updated_at` is pinned to
 * itself: a count is not an edit, and the column's `$onUpdate` would otherwise restamp
 * every term on every catalog write.
 */
function recomputeStmt(db: Db, f: TaxonomyCountFacet): BatchStmt {
  const table = TERM_TABLES[f.facet];
  return db.update(table).set({
    productCount: sql.raw(termProductCountSql(f)),
    integrationCount: sql.raw(termIntegrationCountSql(f)),
    updatedAt: sql`"updated_at"`,
  });
}

/** The four whole-table recompute statements, for a caller's `db.batch`. */
export function taxonomyCountRecomputeStmts(db: Db): BatchStmt[] {
  return TAXONOMY_COUNT_FACETS.map((f) => recomputeStmt(db, f));
}

/** The same recompute as its own batch, for a path with no batch of its own (specs, a
 *  hand repair after `taxonomy_count_drift`). Idempotent. */
export async function recomputeTaxonomyCounts(db: Db): Promise<void> {
  const [first, ...rest] = taxonomyCountRecomputeStmts(db);
  await runBatch(db, [first!, ...rest]);
}

export interface TaxonomyCountDrift {
  facet: (typeof TAXONOMY_COUNT_FACETS)[number]['facet'];
  slug: string;
  storedProductCount: number;
  liveProductCount: number;
  storedIntegrationCount: number;
  liveIntegrationCount: number;
}

interface DriftRow {
  slug: string;
  stored_product_count: number;
  live_product_count: number;
  stored_integration_count: number;
  live_integration_count: number;
}

/** Every term whose stored counts differ from a live recompute, in facet then slug order. */
export async function findTaxonomyCountDrift(db: Db): Promise<TaxonomyCountDrift[]> {
  const out: TaxonomyCountDrift[] = [];
  for (const f of TAXONOMY_COUNT_FACETS) {
    const rows = await dbAll<DriftRow>(db, sql.raw(taxonomyCountDriftSql(f)));
    for (const r of rows) {
      out.push({
        facet: f.facet,
        slug: r.slug,
        storedProductCount: Number(r.stored_product_count),
        liveProductCount: Number(r.live_product_count),
        storedIntegrationCount: Number(r.stored_integration_count),
        liveIntegrationCount: Number(r.live_integration_count),
      });
    }
  }
  return out;
}
