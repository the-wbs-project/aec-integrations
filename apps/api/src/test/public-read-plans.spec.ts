/**
 * AECI-2264: the hot public read queries never full-scan `integrations`, `products` or
 * `page_views`.
 *
 * On 2026-11-27 the taxonomy counts read twelve times the catalog per request, and no
 * signal said so until D1 overloaded (AECI-2253). This spec is the review-time half of
 * the watch: it runs every hot public GET handler against the seeded database, records
 * each statement it sends, and plans each one with `EXPLAIN QUERY PLAN`. A bare
 * `SCAN <table>` of the three tables fails it. `SCAN … USING INDEX` passes: an ordered
 * index walk under a LIMIT is how a paged list reads, and it reads a page, not a table.
 *
 * Without `ANALYZE`, SQLite plans as if every table were large, so the plans here are
 * the plans a big catalog gets. The run-time half is the weekly D1 insights report
 * (`OBSERVABILITY.md`, "D1 query cost").
 *
 * AECI-2395: the same run checks the live predicate's hidden-endpoint probe. Every plan
 * line for its alias `lh_hp` must search `products_hidden_idx`, not the primary key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  AudienceDetailSchema,
  CategoryDetailSchema,
  HIDDEN_PRODUCTS_INDEX,
  PhaseDetailSchema,
  TradeDetailSchema,
} from '@aeci/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createIntegrationsListHandler,
  createPairAlternativesHandler,
  createProductPairHandler,
} from '../routes/integrations';
import { createProductFacetsHandler } from '../routes/product-facets';
import { createProductDetailHandler, createProductsListHandler } from '../routes/products';
import { createTaxonomyHandler } from '../routes/taxonomy';
import { createTaxonomyDetailHandler } from '../routes/taxonomy-detail';
import { createTaxonomyListHandler } from '../routes/taxonomy-list';
import { createVendorDetailHandler, createVendorsListHandler } from '../routes/vendors';
import { makeTestDb, type TestDb } from './d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from './helpers';

/** `db:seed:local`, in the chain's order, as `seed-data-quality.spec.ts` applies it. */
const SEED = [
  'taxonomy.sql',
  'data-objects.sql',
  'trades.sql',
  'catalog.sql',
  'phase2-fixtures.sql',
  'connector-fixtures.sql',
  'extension-fixtures.sql',
  'long-list-fixtures.sql',
  'product-relations-fixtures.sql',
  'connector-lists-fixtures.sql',
];

const WATCHED = ['integrations', 'products', 'page_views'] as const;

/**
 * Statements allowed to plan a bare SCAN of a watched table, each with its reason. Add
 * one only with a measured reason; the point of the list is that it stays short.
 */
const ALLOWED_SCANS: ReadonlyArray<{ url: RegExp; table: string; reason: string }> = [
  {
    url: /^\/api\/products(\?|$)/,
    table: 'products',
    reason:
      'The products index: an ordered page plus its total over the visible catalog (447 rows on prod, 2026-11-28). One pass over the catalog, under the 5,000-row budget.',
  },
  {
    url: /^\/api\/taxonomy$/,
    table: 'products',
    reason:
      '`total_products`, the visible-product count (AECI-1773): the whole catalog by definition.',
  },
  {
    url: /^\/api\/integrations$/,
    table: 'integrations',
    reason:
      'The integrations index and its total (1,583 rows on prod, 2026-11-28). It grows with the catalog: revisit when it nears 5,000 rows, the weekly D1 report will show it first.',
  },
];

let t: TestDb;
let recorded: string[] = [];

beforeAll(async () => {
  t = await makeTestDb();
  for (const file of SEED) t.raw.exec(readFileSync(join(process.cwd(), 'seed', file), 'utf8'));
  const original = t.raw.prepare.bind(t.raw);
  (t.raw as unknown as { prepare: typeof t.raw.prepare }).prepare = ((source: string) => {
    recorded.push(source);
    return original(source);
  }) as typeof t.raw.prepare;
});
afterAll(() => t.dispose());

function one<T>(sql: string): T {
  return t.raw.prepare(sql).get() as T;
}

/** Real slugs from the seed, so every handler takes its full path. */
function slugs() {
  const product = one<{ slug: string }>(
    `SELECT p.slug FROM products p JOIN integrations i ON i.source_product_id = p.id LIMIT 1`,
  ).slug;
  const pair = one<{ a: string; b: string }>(
    `SELECT s.slug a, d.slug b FROM integrations i JOIN products s ON s.id = i.source_product_id JOIN products d ON d.id = i.target_product_id LIMIT 1`,
  );
  const vendor = one<{ slug: string }>(`SELECT slug FROM vendors LIMIT 1`).slug;
  const term = (table: string) =>
    one<{ slug: string }>(`SELECT slug FROM ${table} ORDER BY slug LIMIT 1`).slug;
  return {
    product,
    pair,
    vendor,
    category: term('taxonomy_categories'),
    audience: term('taxonomy_audiences'),
    phase: term('taxonomy_phases'),
    trade: term('taxonomy_trades'),
  };
}

/** The names a statement gives the watched tables: the table itself and every alias. */
function watchedNames(statement: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const table of WATCHED) {
    names.set(table, table);
    const re = new RegExp(
      `\\b(?:from|join)\\s+"?${table}"?\\s+(?:as\\s+)?"?([A-Za-z_][\\w]*)"?`,
      'gi',
    );
    for (const m of statement.matchAll(re)) {
      const alias = m[1]!;
      if (!/^(where|on|left|inner|join|group|order|limit|union|cross)$/i.test(alias))
        names.set(alias, table);
    }
  }
  return names;
}

/** `EXPLAIN QUERY PLAN` for one recorded statement, binding a string to every placeholder. */
function planOf(statement: string): Array<{ detail: string }> {
  const n = (statement.match(/\?/g) ?? []).length;
  return t.raw
    .prepare(`EXPLAIN QUERY PLAN ${statement}`)
    .all(...Array<string>(n).fill('x')) as Array<{ detail: string }>;
}

/**
 * AECI-2395: the plan lines of the live predicate's hidden-endpoint probe (alias `lh_hp`)
 * that do not search the partial `products_hidden_idx`. The primary-key seek read a row
 * per endpoint per edge on D1.
 */
function probesOffTheHiddenIndex(statement: string): { probes: number; off: string[] } {
  const lines = planOf(statement)
    .map((r) => r.detail.trim())
    .filter((d) => /\blh_hp\b/.test(d));
  return {
    probes: lines.length,
    off: lines.filter((d) => d !== `SEARCH lh_hp USING INDEX ${HIDDEN_PRODUCTS_INDEX} (id=?)`),
  };
}

/** Plan one recorded statement. Returns the bare SCAN lines of a watched table. */
function bareScans(statement: string): string[] {
  const plan = planOf(statement);
  const names = watchedNames(statement);
  // Drizzle's relational reads wrap each relation in a derived table. Its plan reads
  // `CO-ROUTINE x` (a primary-key SEARCH inside), then `SCAN x`: a scan of that one-row
  // co-routine, not of the table. Those are not table scans.
  const subqueries = new Set(
    plan.flatMap((r) => r.detail.match(/^(?:CO-ROUTINE|MATERIALIZE) (\w+)$/)?.slice(1) ?? []),
  );
  return plan
    .map((r) => r.detail)
    .filter((d) => {
      const m = d.match(/^SCAN (\w+)$/);
      return m !== null && names.has(m[1]!) && !subqueries.has(m[1]!);
    })
    .map((d) => `${d} (${names.get(d.slice(5))})`);
}

describe('AECI-2264: hot public reads plan no full scan of integrations, products or page_views', () => {
  it('every hot public GET handler, against the seeded catalog', async () => {
    const s = slugs();
    const cases: Array<[string, string, (c: never) => Promise<Response>]> = [
      ['/api/products', '/api/products', createProductsListHandler(t.factory) as never],
      [
        '/api/products',
        '/api/products?sort=name&page=2',
        createProductsListHandler(t.factory) as never,
      ],
      [
        '/api/products/facets',
        '/api/products/facets',
        createProductFacetsHandler(t.factory) as never,
      ],
      [
        '/api/products/:slug',
        `/api/products/${s.product}`,
        createProductDetailHandler(t.factory) as never,
      ],
      [
        '/api/products/:slug/integrations/:otherSlug',
        `/api/products/${s.pair.a}/integrations/${s.pair.b}`,
        createProductPairHandler(t.factory) as never,
      ],
      [
        '/api/products/:slug/integrations/:otherSlug/alternatives',
        `/api/products/${s.pair.a}/integrations/${s.pair.b}/alternatives`,
        createPairAlternativesHandler(t.factory) as never,
      ],
      ['/api/vendors', '/api/vendors', createVendorsListHandler(t.factory) as never],
      [
        '/api/vendors/:slug',
        `/api/vendors/${s.vendor}`,
        createVendorDetailHandler(t.factory) as never,
      ],
      ['/api/integrations', '/api/integrations', createIntegrationsListHandler(t.factory) as never],
      ['/api/taxonomy', '/api/taxonomy', createTaxonomyHandler(t.factory) as never],
      [
        '/api/categories',
        '/api/categories',
        createTaxonomyListHandler('categories', t.factory) as never,
      ],
      [
        '/api/audiences',
        '/api/audiences',
        createTaxonomyListHandler('audiences', t.factory) as never,
      ],
      [
        '/api/categories/:slug',
        `/api/categories/${s.category}`,
        createTaxonomyDetailHandler(
          { resource: 'category', schema: CategoryDetailSchema },
          t.factory,
        ) as never,
      ],
      [
        '/api/audiences/:slug',
        `/api/audiences/${s.audience}`,
        createTaxonomyDetailHandler(
          { resource: 'audience', schema: AudienceDetailSchema },
          t.factory,
        ) as never,
      ],
      [
        '/api/phases/:slug',
        `/api/phases/${s.phase}`,
        createTaxonomyDetailHandler(
          { resource: 'phase', schema: PhaseDetailSchema },
          t.factory,
        ) as never,
      ],
      [
        '/api/trades/:slug',
        `/api/trades/${s.trade}`,
        createTaxonomyDetailHandler(
          { resource: 'trade', schema: TradeDetailSchema },
          t.factory,
        ) as never,
      ],
    ];

    const offenders: string[] = [];
    const probeOffenders: string[] = [];
    let planned = 0;
    let probes = 0;
    for (const [path, url, handler] of cases) {
      recorded = [];
      const app = buildAppWithHandler({ method: 'get', path, handler: handler as never });
      const res = await app.request(url, {}, TEST_ENV, fakeExecutionContext());
      expect(res.status, url).toBe(200);
      for (const statement of new Set(recorded)) {
        if (!/^\s*(select|with)\b/i.test(statement)) continue;
        planned += 1;
        const probe = probesOffTheHiddenIndex(statement);
        probes += probe.probes;
        if (probe.off.length > 0) probeOffenders.push(`${url}: ${probe.off.join(', ')}`);
        const scans = bareScans(statement);
        if (scans.length === 0) continue;
        const unexplained = scans.filter(
          (scan) => !ALLOWED_SCANS.some((a) => a.url.test(url) && scan.endsWith(`(${a.table})`)),
        );
        if (unexplained.length === 0) continue;
        offenders.push(`${url}: ${unexplained.join(', ')} — ${statement.slice(0, 200)}`);
      }
    }
    // A run that planned nothing proves nothing.
    expect(planned).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
    // AECI-2395: every hidden-endpoint probe searches the partial index.
    expect(probes).toBeGreaterThan(20);
    expect(probeOffenders).toEqual([]);
  });

  // Last, because it drops indexes from the shared database.
  it('is not vacuous: without the endpoint indexes the pair page fails it', async () => {
    const s = slugs();
    t.raw.exec('DROP INDEX integrations_source_idx; DROP INDEX integrations_target_idx;');
    recorded = [];
    const app = buildAppWithHandler({
      method: 'get',
      path: '/api/products/:slug/integrations/:otherSlug',
      handler: createProductPairHandler(t.factory) as never,
    });
    await app.request(
      `/api/products/${s.pair.a}/integrations/${s.pair.b}`,
      {},
      TEST_ENV,
      fakeExecutionContext(),
    );
    const scans = [...new Set(recorded)]
      .filter((q) => /^\s*(select|with)\b/i.test(q))
      .flatMap((q) => bareScans(q));
    expect(scans.some((d) => d.endsWith('(integrations)'))).toBe(true);
  });
});
