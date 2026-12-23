/**
 * AECI-2264: the hot public read queries never full-scan `integrations`, `products` or
 * `page_views`.
 *
 * On 2026-11-27 the taxonomy counts read twelve times the catalog per request, and no
 * signal said so until the database overloaded (AECI-2253). This spec is the review-time
 * half of the watch: it runs every hot public GET handler against the seeded database,
 * records each statement it sends, and plans each one with Postgres
 * `EXPLAIN (GENERIC_PLAN, FORMAT JSON)`. A `Seq Scan` of the three tables fails it. An
 * index scan passes, including an ordered index walk under a LIMIT: that is how a paged
 * list reads, and it reads a page, not a table.
 *
 * AECI-2635 ported it from SQLite's `EXPLAIN QUERY PLAN`. SQLite with no `ANALYZE` plans
 * as if every table were large. Postgres plans from the table's size on disk, and the
 * seed is small, so it would choose a sequential scan everywhere. So before it plans, the
 * spec tells Postgres each non-empty table holds a million rows per page on disk, with
 * `pg_restore_relation_stats` (Postgres 18). The plans here are then the plans a big
 * catalog gets. An empty table keeps Postgres's own guess for a table never analyzed.
 * `GENERIC_PLAN` plans the statement with its `$n` placeholders unbound, the way a
 * prepared statement is planned before it sees a value.
 *
 * The run-time half is the weekly query-cost watch (`OBSERVABILITY.md`, "Query cost").
 *
 * AECI-2395: the same run checks the live predicate's hidden-endpoint probe. Every plan
 * node for its alias `lh_hp` must read `products_hidden_idx`, not the primary key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  AudienceDetailSchema,
  CategoryDetailSchema,
  HIDDEN_ENDPOINT_ALIAS,
  HIDDEN_PRODUCTS_INDEX,
  PhaseDetailSchema,
  TradeDetailSchema,
} from '@aeci/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPairAlternativesHandler, createProductPairHandler } from '../routes/integrations';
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

const WATCHED = new Set(['integrations', 'products', 'page_views']);

/** Rows per page on disk each non-empty table is planned at. Far past the catalog's size. */
const PLANNED_ROWS_PER_PAGE = 1_000_000;

/**
 * Statements allowed to plan a sequential scan of a watched table, each with its reason.
 * Add one only with a measured reason. The point of the list is that it stays short.
 */
const ALLOWED_SCANS: ReadonlyArray<{ url: RegExp; table: string; reason: string }> = [
  {
    url: /^\/api\/products(\?|$)/,
    table: 'products',
    reason:
      'The products index: an ordered page plus its total over the visible catalog (447 rows on prod, 2026-11-28). One pass over the catalog.',
  },
  {
    url: /^\/api\/taxonomy$/,
    table: 'products',
    reason:
      '`total_products`, the visible-product count (AECI-1773): the whole catalog by definition.',
  },
];

let t: TestDb;
let recorded: string[] = [];
let recording = false;

/** A fresh database with the statement recorder on. */
async function freshDb(): Promise<void> {
  t = await makeTestDb();
  t.onStatement((source) => {
    if (recording) recorded.push(source);
  });
}

/**
 * Each non-empty table in `schema` is planned as a large one. Postgres scales the stored
 * row count by the table's pages on disk, so one stored page holding a million rows makes
 * every real page a million rows. An empty table has no pages, so this cannot reach it.
 */
async function planAsLarge(schema = 'public'): Promise<void> {
  await t.all(
    `SELECT pg_restore_relation_stats(
       'schemaname', n.nspname::text, 'relname', c.relname::text,
       'relpages', 1::integer, 'reltuples', ${PLANNED_ROWS_PER_PAGE}::real)
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname = $1 AND pg_relation_size(c.oid) > 0`,
    schema,
  );
}

/** One node of an `EXPLAIN (FORMAT JSON)` plan, with the fields this spec reads. */
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

/** Every node of the plan, depth first. */
function nodesOf(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodesOf)];
}

/** The generic plan for one recorded statement, as a flat list of nodes. */
async function planOf(statement: string): Promise<PlanNode[]> {
  const row = await t.get<{ 'QUERY PLAN': string | Array<{ Plan: PlanNode }> }>(
    `EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${statement}`,
  );
  // The harness's `json` type parser leaves the value as text.
  const raw = row!['QUERY PLAN'];
  const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
  return nodesOf(plan[0]!.Plan);
}

/** The sequential scans of a watched table in one statement's plan, as `Seq Scan on t (alias)`. */
async function seqScans(statement: string): Promise<string[]> {
  return (await planOf(statement))
    .filter((n) => n['Node Type'] === 'Seq Scan' && WATCHED.has(n['Relation Name'] ?? ''))
    .map((n) => `Seq Scan on ${n['Relation Name']} (${n.Alias ?? n['Relation Name']})`);
}

/**
 * AECI-2395: the plan nodes of the live predicate's hidden-endpoint probe (alias `lh_hp`)
 * that do not read the partial `products_hidden_idx`. A bitmap heap scan names its alias
 * and its child bitmap index scan names the index, so the two are read together.
 */
async function probesOffTheHiddenIndex(
  statement: string,
): Promise<{ probes: number; off: string[] }> {
  const probes = (await planOf(statement)).filter((n) => n.Alias === HIDDEN_ENDPOINT_ALIAS);
  const indexOf = (n: PlanNode) =>
    n['Index Name'] ?? n.Plans?.find((c) => c['Node Type'] === 'Bitmap Index Scan')?.['Index Name'];
  return {
    probes: probes.length,
    off: probes
      .filter((n) => indexOf(n) !== HIDDEN_PRODUCTS_INDEX)
      .map((n) => `${n['Node Type']} on ${n.Alias} using ${indexOf(n) ?? 'no index'}`),
  };
}

/** The read statements one GET request sends, in order, without repeats. */
async function readsOf(
  path: string,
  url: string,
  handler: (c: never) => Promise<Response>,
): Promise<string[]> {
  recorded = [];
  recording = true;
  try {
    const app = buildAppWithHandler({ method: 'get', path, handler: handler as never });
    const res = await app.request(url, {}, TEST_ENV, fakeExecutionContext());
    expect(res.status, url).toBe(200);
  } finally {
    recording = false;
  }
  return [...new Set(recorded)].filter((q) => /^\s*(select|with)\b/i.test(q));
}

/**
 * The detector itself, on a scratch schema with its own `products` and `integrations`, so
 * it runs with no seed. EXPLAIN names a relation without its schema, so the watched names
 * match.
 */
describe('AECI-2264: the plan check itself, on scratch tables', () => {
  const bySource = 'SELECT id FROM plan_probe.integrations WHERE source_product_id = $1';
  const pairRead =
    'SELECT i.id FROM plan_probe.integrations i JOIN plan_probe.products p ON p.id = i.source_product_id WHERE p.slug = $1';

  beforeAll(async () => {
    await freshDb();
    await t.run('DROP SCHEMA IF EXISTS plan_probe CASCADE');
    await t.run('CREATE SCHEMA plan_probe');
    await t.run(
      'CREATE TABLE plan_probe.products (id text PRIMARY KEY, slug text NOT NULL UNIQUE, name text NOT NULL)',
    );
    await t.run(
      'CREATE TABLE plan_probe.integrations (id text PRIMARY KEY, source_product_id text NOT NULL, docs_url text)',
    );
    await t.run(
      'CREATE INDEX plan_probe_source_idx ON plan_probe.integrations (source_product_id)',
    );
    await t.run(`INSERT INTO plan_probe.products VALUES ('p1', 'a', 'A')`);
    await t.run(`INSERT INTO plan_probe.integrations VALUES ('i1', 'p1', NULL)`);
    await planAsLarge('plan_probe');
  });
  afterAll(async () => {
    await t.run('DROP SCHEMA IF EXISTS plan_probe CASCADE');
  });

  it('passes an indexed lookup and fails a filter no index serves', async () => {
    expect(await seqScans(bySource)).toEqual([]);
    expect(await seqScans('SELECT id FROM plan_probe.integrations WHERE docs_url = $1')).toEqual([
      'Seq Scan on integrations (integrations)',
    ]);
  });

  it('plans a join as a big catalog would: a slug seek, then an indexed lookup', async () => {
    expect(await seqScans(pairRead)).toEqual([]);
  });

  it('names the alias a statement gives a watched table', async () => {
    expect(
      await seqScans('SELECT x.id FROM plan_probe.integrations AS x WHERE x.docs_url = $1'),
    ).toEqual(['Seq Scan on integrations (x)']);
  });

  it('flags a whole-catalog count, which is why the allowlist exists', async () => {
    expect(await seqScans('SELECT count(*) FROM plan_probe.products')).toEqual([
      'Seq Scan on products (products)',
    ]);
  });

  // Last, because it drops the index the other tests use.
  it('is not vacuous: without the endpoint index the same reads fail it', async () => {
    await t.run('DROP INDEX plan_probe.plan_probe_source_idx');
    expect(await seqScans(bySource)).toEqual(['Seq Scan on integrations (integrations)']);
    expect(await seqScans(pairRead)).toEqual(['Seq Scan on integrations (i)']);
  });
});

// Needs the seed files to load on Postgres (AECI-2630). Until they do, this describe
// fails in its `beforeAll`, not in a plan.
describe('AECI-2264: hot public reads plan no full scan of integrations, products or page_views', () => {
  beforeAll(async () => {
    await freshDb();
    for (const file of SEED) await t.all(readFileSync(join(process.cwd(), 'seed', file), 'utf8'));
  });

  async function one<T>(sql: string): Promise<T> {
    return (await t.get(sql)) as T;
  }

  /** Real slugs from the seed, so every handler takes its full path. */
  async function slugs() {
    const product = (
      await one<{ slug: string }>(
        `SELECT p.slug FROM products p JOIN integrations i ON i.source_product_id = p.id LIMIT 1`,
      )
    ).slug;
    const pair = await one<{ a: string; b: string }>(
      `SELECT s.slug a, d.slug b FROM integrations i JOIN products s ON s.id = i.source_product_id JOIN products d ON d.id = i.target_product_id LIMIT 1`,
    );
    const vendor = (await one<{ slug: string }>(`SELECT slug FROM vendors LIMIT 1`)).slug;
    const term = async (table: string) =>
      (await one<{ slug: string }>(`SELECT slug FROM ${table} ORDER BY slug LIMIT 1`)).slug;
    return {
      product,
      pair,
      vendor,
      category: await term('taxonomy_categories'),
      audience: await term('taxonomy_audiences'),
      phase: await term('taxonomy_phases'),
      trade: await term('taxonomy_trades'),
    };
  }

  it('every hot public GET handler, against the seeded catalog', async () => {
    const s = await slugs();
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
      const reads = await readsOf(path, url, handler);
      // After the request, so the handler's own reads ran on the seeded rows.
      await planAsLarge();
      for (const statement of reads) {
        planned += 1;
        const probe = await probesOffTheHiddenIndex(statement);
        probes += probe.probes;
        if (probe.off.length > 0) probeOffenders.push(`${url}: ${probe.off.join(', ')}`);
        const scans = await seqScans(statement);
        const unexplained = scans.filter(
          (scan) => !ALLOWED_SCANS.some((a) => a.url.test(url) && scan.includes(` ${a.table} (`)),
        );
        if (unexplained.length === 0) continue;
        offenders.push(`${url}: ${unexplained.join(', ')}: ${statement.slice(0, 200)}`);
      }
    }
    // A run that planned nothing proves nothing.
    expect(planned).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
    // AECI-2395: every hidden-endpoint probe reads the partial index.
    expect(probes).toBeGreaterThan(20);
    expect(probeOffenders).toEqual([]);
  });

  // Last, because it drops indexes from the shared database.
  it('is not vacuous: without the endpoint indexes the pair page fails it', async () => {
    const s = await slugs();
    await t.run('DROP INDEX integrations_source_idx');
    await t.run('DROP INDEX integrations_target_idx');
    const reads = await readsOf(
      '/api/products/:slug/integrations/:otherSlug',
      `/api/products/${s.pair.a}/integrations/${s.pair.b}`,
      createProductPairHandler(t.factory) as never,
    );
    await planAsLarge();
    const scans = (await Promise.all(reads.map((q) => seqScans(q)))).flat();
    expect(scans.some((d) => d.includes(' integrations ('))).toBe(true);
  });
});
