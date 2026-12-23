/**
 * Stored taxonomy term counts (AECI-2257): the recompute rule, the drift read, the
 * copies of the SQL that must stay verbatim, the query plan, and the writer scan.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { HIDDEN_PRODUCTS_INDEX } from '@aeci/shared/listing-visibility';
import { TAXONOMY_COUNT_FACETS, TAXONOMY_COUNT_RECOMPUTE_SQL } from '@aeci/shared/taxonomy-counts';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  integrations,
  productAudiences,
  productCategories,
  products,
  taxonomyAudiences,
  taxonomyCategories,
} from '../db/schema';
import { runBatch } from '../db/batch';
import { makeTestDb, type TestDb } from '../test/d1';
import { checkTaxonomyCountDrift } from './data-quality';
import {
  findTaxonomyCountDrift,
  recomputeTaxonomyCounts,
  taxonomyCountRecomputeStmts,
} from './taxonomy-counts';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const API_ROOT = process.cwd();

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

async function category(slug: string) {
  const [row] = await t.db
    .select({
      productCount: taxonomyCategories.productCount,
      integrationCount: taxonomyCategories.integrationCount,
    })
    .from(taxonomyCategories)
    .where(eq(taxonomyCategories.slug, slug));
  return row;
}

/** Alpha tags Revit and Procore. Beta tags nothing. Outsider carries no term. */
async function seed() {
  await t.db.insert(taxonomyCategories).values([
    { id: u(1), slug: 'alpha', name: 'Alpha' },
    { id: u(2), slug: 'beta', name: 'Beta' },
  ]);
  await t.db.insert(products).values([
    { id: u(11), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
    { id: u(12), slug: 'procore', name: 'Procore', promotionStatus: 'promoted' },
    { id: u(13), slug: 'outsider', name: 'Outsider', promotionStatus: 'promoted' },
  ]);
  await t.db.insert(productCategories).values([
    { productId: u(11), categoryId: u(1) },
    { productId: u(12), categoryId: u(1) },
  ]);
}

describe('recompute rule', () => {
  it('counts visible tagged products, and live integrations through either endpoint once', async () => {
    await seed();
    await t.db.insert(integrations).values([
      // Both endpoints tagged: one row, counted once (the UNION removes the duplicate).
      { id: u(21), sourceProductId: u(11), targetProductId: u(12) },
      // Tagged as source only, then as target only.
      { id: u(22), sourceProductId: u(11), targetProductId: u(13) },
      { id: u(23), sourceProductId: u(13), targetProductId: u(12) },
      // Not live: retired, vetoed. Neither counts.
      { id: u(24), sourceProductId: u(11), targetProductId: u(13), retiredAt: '2026-11-01' },
      { id: u(25), sourceProductId: u(13), targetProductId: u(11), vetoedAt: '2026-11-01' },
    ]);
    await recomputeTaxonomyCounts(t.db);
    expect(await category('alpha')).toEqual({ productCount: 2, integrationCount: 3 });
    expect(await category('beta')).toEqual({ productCount: 0, integrationCount: 0 });
  });

  it('drops a hidden product and every integration touching it', async () => {
    await seed();
    await t.db.insert(integrations).values([
      { id: u(21), sourceProductId: u(11), targetProductId: u(12) },
      { id: u(22), sourceProductId: u(12), targetProductId: u(13) },
    ]);
    await t.db
      .update(products)
      .set({ hiddenAt: '2026-11-01' })
      .where(eq(products.id, u(13)));
    await recomputeTaxonomyCounts(t.db);
    expect(await category('alpha')).toEqual({ productCount: 2, integrationCount: 1 });

    await t.db
      .update(products)
      .set({ hiddenAt: '2026-11-01' })
      .where(eq(products.id, u(11)));
    await recomputeTaxonomyCounts(t.db);
    expect(await category('alpha')).toEqual({ productCount: 1, integrationCount: 0 });
  });

  it('recomputes every facet, not only categories', async () => {
    await seed();
    await t.db.insert(taxonomyAudiences).values({ id: u(3), slug: 'gc', name: 'GC' });
    await t.db.insert(productAudiences).values({ productId: u(13), audienceId: u(3) });
    await t.db
      .insert(integrations)
      .values({ id: u(21), sourceProductId: u(13), targetProductId: u(11) });
    await recomputeTaxonomyCounts(t.db);
    const [gc] = await t.db
      .select({
        productCount: taxonomyAudiences.productCount,
        integrationCount: taxonomyAudiences.integrationCount,
      })
      .from(taxonomyAudiences);
    expect(gc).toEqual({ productCount: 1, integrationCount: 1 });
  });

  it('leaves updated_at alone: a recount is not an edit', async () => {
    await seed();
    await t.db
      .update(taxonomyCategories)
      .set({ updatedAt: '2020-01-01T00:00:00.000Z' })
      .where(eq(taxonomyCategories.slug, 'alpha'));
    await recomputeTaxonomyCounts(t.db);
    const [row] = await t.db
      .select({ updatedAt: taxonomyCategories.updatedAt })
      .from(taxonomyCategories)
      .where(eq(taxonomyCategories.slug, 'alpha'));
    expect(row?.updatedAt).toBe('2020-01-01T00:00:00.000Z');
  });

  it('runs inside a caller batch, after the mutation before it', async () => {
    await seed();
    await recomputeTaxonomyCounts(t.db);
    await runBatch(t.db, [
      t.db.insert(productCategories).values({ productId: u(13), categoryId: u(2) }),
      ...taxonomyCountRecomputeStmts(t.db),
    ] as never);
    expect(await category('beta')).toEqual({ productCount: 1, integrationCount: 0 });
  });

  it('is one statement per facet, for a caller batch', () => {
    expect(taxonomyCountRecomputeStmts(t.db)).toHaveLength(TAXONOMY_COUNT_FACETS.length);
  });
});

describe('findTaxonomyCountDrift', () => {
  it('reports a term whose stored counts went stale, and nothing once recomputed', async () => {
    await seed();
    await recomputeTaxonomyCounts(t.db);
    expect(await findTaxonomyCountDrift(t.db)).toEqual([]);

    // A write that skipped the recompute, as raw SQL or an ops script would.
    await t.db.insert(productCategories).values({ productId: u(13), categoryId: u(2) });
    await t.db
      .insert(integrations)
      .values({ id: u(21), sourceProductId: u(13), targetProductId: u(11) });
    expect(await findTaxonomyCountDrift(t.db)).toEqual([
      {
        facet: 'category',
        slug: 'alpha',
        storedProductCount: 2,
        liveProductCount: 2,
        storedIntegrationCount: 0,
        liveIntegrationCount: 1,
      },
      {
        facet: 'category',
        slug: 'beta',
        storedProductCount: 0,
        liveProductCount: 1,
        storedIntegrationCount: 0,
        liveIntegrationCount: 1,
      },
    ]);

    await recomputeTaxonomyCounts(t.db);
    expect(await findTaxonomyCountDrift(t.db)).toEqual([]);
  });
});

describe('taxonomy_count_drift (data-quality check)', () => {
  it('reads clean after a recompute and prints one line per stale term', async () => {
    await seed();
    await recomputeTaxonomyCounts(t.db);
    expect((await checkTaxonomyCountDrift(t.db)).lines).toEqual([]);

    await t.db.insert(productCategories).values({ productId: u(13), categoryId: u(2) });
    expect((await checkTaxonomyCountDrift(t.db)).lines).toEqual([
      'category beta — products 0 stored, 1 live; integrations 0 stored, 0 live',
    ]);
  });
});

describe('the verbatim copies of the recompute SQL', () => {
  it('migration 0143 backfilled with exactly the shared statements, which carry no index hint', () => {
    // The SQLite migrations are archived: the Postgres baseline replaced them.
    const migration = readFileSync(
      join(API_ROOT, 'migrations-sqlite-archive/0143_taxonomy_stored_counts.sql'),
      'utf8',
    );
    // AECI-2395 added SQLite's `INDEXED BY products_hidden_idx` after 0143 shipped. The
    // Postgres port dropped it: Postgres has no index hint, and the hint changed the
    // plan, not the answer. So the shared text is again the backfill's text.
    for (const stmt of TAXONOMY_COUNT_RECOMPUTE_SQL) {
      expect(stmt).not.toContain(`INDEXED BY ${HIDDEN_PRODUCTS_INDEX}`);
      expect(migration).toContain(`${stmt};`);
    }
  });

  it('seed/taxonomy-counts.sql is exactly the shared statements, and runs last in the seed chain', async () => {
    const seedSql = readFileSync(join(API_ROOT, 'seed/taxonomy-counts.sql'), 'utf8');
    const statements = seedSql.split('\n').filter((line) => line.trim() && !line.startsWith('--'));
    expect(statements).toEqual(TAXONOMY_COUNT_RECOMPUTE_SQL.map((s) => `${s};`));

    // AECI-2409: `db:seed:local` applies the files in this list's order, in one call.
    // A variable path keeps tsc from resolving the untyped `.mjs` module.
    const modulePath = join(API_ROOT, 'scripts', 'lib', 'local-seeds.mjs');
    const { LOCAL_SEED_FILES } = (await import(modulePath)) as { LOCAL_SEED_FILES: string[] };
    expect(LOCAL_SEED_FILES.at(-1)).toBe('taxonomy-counts.sql');
  });
});

describe('query plan (the OR scan AECI-2257 removed)', () => {
  it('reads integrations through its endpoint indexes, never a full scan', async () => {
    // The test tables hold a few rows, where Postgres prefers a sequential scan to any
    // index. With sequential scans priced out, the plan shows whether each arm CAN
    // seek its endpoint index, which is what the UNION form is for.
    for (const stmt of TAXONOMY_COUNT_RECOMPUTE_SQL) {
      const plan = await t.transaction(async () => {
        await t.exec('SET LOCAL enable_seqscan = off');
        return (await t.values(`EXPLAIN ${stmt}`)).map((r) => String(r[0]));
      });
      expect(plan.filter((d) => /Seq Scan on integrations\b/.test(d))).toEqual([]);
      expect(plan.some((d) => d.includes('integrations_source_idx'))).toBe(true);
      expect(plan.some((d) => d.includes('integrations_target_idx'))).toBe(true);
    }
  });
});

// ─── The writer scan ─────────────────────────────────────────────────────────
//
// A writer that changes a term count without recomputing leaves the stored count stale
// until the next writer runs. The drift check finds that a day later. This scan finds
// it at review time: any source file that rewrites a taxonomy join, or recomputes a
// product's `integration_count` (the marker of an integration liveness write), must also
// carry the taxonomy recompute.

const TAXONOMY_JOIN_WRITE =
  /\.(insert|delete)\(\s*(productCategories|productAudiences|productPhases|productTrades|facet\.join)\s*\)/;
const LIVENESS_RECOMPUTE = /\bintegrationCountRecomputeStmts?\(/;
const CARRIES = /\btaxonomyCountRecomputeStmts\(|\bTAXONOMY_COUNT_RECOMPUTE_SQL\b/;

/** Files whose matching lines are not writers (the definitions themselves). */
const NOT_WRITERS = new Set(['src/lib/recompute-counts.ts', 'src/lib/taxonomy-counts.ts']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('every taxonomy-count writer carries the recompute', () => {
  const files = sourceFiles(join(API_ROOT, 'src')).map((path) => ({
    rel: relative(API_ROOT, path),
    text: readFileSync(path, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, ''),
  }));
  const writers = files.filter(
    (f) =>
      !NOT_WRITERS.has(f.rel) &&
      (TAXONOMY_JOIN_WRITE.test(f.text) || LIVENESS_RECOMPUTE.test(f.text)),
  );

  it('finds the writers this issue wired (a scan that finds nothing proves nothing)', () => {
    expect(writers.map((w) => w.rel).sort()).toEqual(
      expect.arrayContaining([
        'src/lib/listing-hide.ts',
        'src/lib/sync-service-pair-rights.ts',
        'src/routes/admin-field-overrides.ts',
        'src/routes/integration-retire-write.ts',
        'src/routes/promote.ts',
        'src/routes/vendor-integration-create.ts',
        'src/routes/vendor-proposal-accept.ts',
        'src/routes/vendor-sync-service-pair-create.ts',
        'src/routes/vendor.ts',
      ]),
    );
  });

  it('each one names taxonomyCountRecomputeStmts', () => {
    const missing = writers.filter((w) => !CARRIES.test(w.text)).map((w) => w.rel);
    expect(missing).toEqual([]);
  });

  it('the product create and the retract plan carry it too', () => {
    for (const rel of ['src/routes/vendor-product-create.ts', 'src/lib/retract-product.ts']) {
      expect(CARRIES.test(files.find((f) => f.rel === rel)!.text)).toBe(true);
    }
  });
});
