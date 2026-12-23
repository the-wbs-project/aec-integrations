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
 * as if every table were large, and picks a bare `SCAN` only when no index serves the
 * read. Postgres plans from statistics, and on the small seed it would pick a sequential
 * scan everywhere. So the spec does what `vendor-performance.spec.ts` does:
 *   - It adds background rows to the watched tables (products, integrations, links and
 *     page views that no handler asks for) and runs `ANALYZE`, so an entity seek is
 *     selective and a walk is not.
 *   - It prices sequential scans out (`SET LOCAL enable_seqscan = off`) for each plan.
 *     A `Seq Scan` that survives means no index can serve the read at all.
 *   - With sequential scans priced out, Postgres walks a whole index instead. So a full
 *     index walk (an index scan with no index condition) of a watched table also counts
 *     as a scan, unless a `Limit` sits above it: that is the ordered page walk SQLite's
 *     `SCAN … USING INDEX` was, and it reads a page, not a table.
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

/** Background rows per watched table. Enough that a seek beats a walk by far. */
const BACKGROUND_ROWS = 20_000;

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
    url: /^\/api\/products\/facets$/,
    table: 'products',
    reason:
      'The facet counts: per term, the visible products linked to it, over the whole catalog. Every visible product is read once by definition. SQLite drove it from the link table with a primary-key seek per link, the same rows. Postgres walks products and seeks the link table.',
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
 * Background rows that no handler asks for, then `ANALYZE`, so the planner's statistics
 * look like a real catalog: 2,000 products (1% hidden, as in production), each in one
 * category, 20,000 integrations between them, and 20,000 page views of one path.
 */
async function addBackground(): Promise<void> {
  const ts = `'2026-10-01T00:00:00.000Z'`;
  // Ids are UUIDs, as the response schemas require. 'bbbbbbb0…' products, 'bbbbbbb1…' integrations.
  const pid = (g: string) => `'bbbbbbb0-0000-4000-8000-' || lpad((${g})::text, 12, '0')`;
  await t.exec(`
    INSERT INTO products (id, slug, name, hidden_at, created_at, updated_at)
      SELECT ${pid('g')}, 'bg-p-' || g, 'Background ' || g,
             CASE WHEN g % 100 = 0 THEN ${ts} END, ${ts}, ${ts}
        FROM generate_series(1, 2000) AS g;
    INSERT INTO product_categories (product_id, category_id, created_at)
      SELECT ${pid('g')}, c.id, ${ts}
        FROM generate_series(1, 2000) AS g
        JOIN (SELECT id, row_number() OVER (ORDER BY id) - 1 AS n,
                     count(*) OVER () AS total FROM taxonomy_categories) AS c
          ON c.n = g % c.total;
    INSERT INTO integrations (id, source_product_id, target_product_id, created_at, updated_at)
      SELECT 'bbbbbbb1-0000-4000-8000-' || lpad(g::text, 12, '0'),
             ${pid('g % 2000 + 1')}, ${pid('(g * 7 + 3) % 2000 + 1')},
             ${ts}, ${ts}
        FROM generate_series(1, ${BACKGROUND_ROWS}) AS g
       WHERE g % 2000 <> (g * 7 + 3) % 2000;
    INSERT INTO page_views (path, created_at)
      SELECT '/x', to_char(timestamp '2026-10-01' + g * interval '15 minutes',
                           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        FROM generate_series(1, ${BACKGROUND_ROWS}) AS g;
    ANALYZE;`);
}

/** One node of an `EXPLAIN (FORMAT JSON)` plan, with the fields this spec reads. */
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
}

/** A plan node, with whether a `Limit` sits above it. */
interface PlacedNode {
  node: PlanNode;
  underLimit: boolean;
}

/** Every node of the plan, depth first. */
function nodesOf(node: PlanNode, underLimit = false): PlacedNode[] {
  const below = underLimit || node['Node Type'] === 'Limit';
  return [{ node, underLimit }, ...(node.Plans ?? []).flatMap((c) => nodesOf(c, below))];
}

/**
 * Sequential scans, hash joins and merge joins priced out, for one transaction. What is
 * left is SQLite's planner: nested loops, each inner side an index seek where an index
 * serves it. A merge or hash join would walk a whole table even where a seek serves it,
 * so it would hide the one signal this spec reads.
 */
const PRICE_OUT_SCANS =
  'SET LOCAL enable_seqscan = off; SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off';

/** The generic plan for one statement, sequential scans priced out, as a flat node list. */
async function planOf(statement: string): Promise<PlacedNode[]> {
  const row = await t.transaction(async () => {
    await t.exec(PRICE_OUT_SCANS);
    return t.get<{ 'QUERY PLAN': string | Array<{ Plan: PlanNode }> }>(
      `EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${statement}`,
    );
  });
  // The harness's `json` type parser leaves the value as text.
  const raw = row!['QUERY PLAN'];
  const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
  return nodesOf(plan[0]!.Plan);
}

const INDEX_WALKS = new Set(['Index Scan', 'Index Only Scan']);

/** Does a bitmap heap scan read every entry of its indexes (no child has a condition)? */
function bitmapWalksWholeIndex(node: PlanNode): boolean {
  const leaves = nodesOf(node)
    .map((p) => p.node)
    .filter((n) => n['Node Type'] === 'Bitmap Index Scan');
  return leaves.length > 0 && leaves.every((n) => !n['Index Cond']);
}

/**
 * The scans of a watched table in one statement's plan: a `Seq Scan`, a full index walk
 * (no index condition) with no `Limit` above it, or a bitmap scan built from such walks.
 * Each as `Seq Scan on t (alias)` or `Index Scan on t (alias) using i, no index condition`.
 */
async function seqScans(statement: string): Promise<string[]> {
  const out: string[] = [];
  for (const { node, underLimit } of await planOf(statement)) {
    const table = node['Relation Name'] ?? '';
    if (!WATCHED.has(table)) continue;
    // AECI-2395: the partial index holds the hidden products only, so walking it is not a
    // scan of the catalog. `probesOffTheHiddenIndex` pins that the probe reads it.
    if (node['Index Name'] === HIDDEN_PRODUCTS_INDEX) continue;
    const type = node['Node Type'];
    const at = `${type} on ${table} (${node.Alias ?? table})`;
    if (type === 'Seq Scan') out.push(at);
    else if (INDEX_WALKS.has(type) && !node['Index Cond'] && !underLimit)
      out.push(`${at} using ${node['Index Name']}, no index condition`);
    else if (type === 'Bitmap Heap Scan' && bitmapWalksWholeIndex(node))
      out.push(`${at}, no index condition`);
  }
  return out;
}

/**
 * AECI-2395: the plan nodes of the live predicate's hidden-endpoint probe (alias `lh_hp`)
 * that do not read the partial `products_hidden_idx`. A bitmap heap scan names its alias
 * and its child bitmap index scan names the index, so the two are read together.
 */
/** The probe's alias as EXPLAIN prints it. A statement with several probes gets
 *  `lh_hp`, `lh_hp_1`, `lh_hp_2` and so on, one per probe. */
const PROBE_ALIAS = new RegExp(`^${HIDDEN_ENDPOINT_ALIAS}(_\\d+)?$`);

/** A probe in a statement's text: `products lh_hp`, quoted or not. */
const PROBE_IN_TEXT = new RegExp(`\\bproducts"?\\s+(?:as\\s+)?"?${HIDDEN_ENDPOINT_ALIAS}\\b`, 'gi');

async function probesOffTheHiddenIndex(
  statement: string,
): Promise<{ probes: number; off: string[] }> {
  const probes = (await planOf(statement))
    .map((p) => p.node)
    .filter((n) => PROBE_ALIAS.test(n.Alias ?? ''));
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
    expect(res.status, `${url}: ${res.status === 200 ? '' : await res.clone().text()}`).toBe(200);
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
    // Background rows and statistics, as the seeded suite below adds them.
    await t.exec(`
      INSERT INTO plan_probe.products
        SELECT 'p' || g, 's' || g, 'P' || g FROM generate_series(1, 2000) AS g;
      INSERT INTO plan_probe.integrations
        SELECT 'i' || g, 'p' || (g % 2000 + 1), NULL FROM generate_series(1, ${BACKGROUND_ROWS}) AS g;
      ANALYZE plan_probe.products; ANALYZE plan_probe.integrations;`);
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
    // With sequential scans priced out, Postgres counts through a whole-index bitmap.
    expect(await seqScans('SELECT count(*) FROM plan_probe.products')).toEqual([
      'Bitmap Heap Scan on products (products), no index condition',
    ]);
  });

  it('passes an ordered index walk under a LIMIT: a page, not the table', async () => {
    expect(
      await seqScans('SELECT id, name FROM plan_probe.products ORDER BY slug LIMIT 24'),
    ).toEqual([]);
  });

  // Last, because it drops the index the other tests use.
  it('is not vacuous: without the endpoint index the same reads fail it', async () => {
    await t.run('DROP INDEX plan_probe.plan_probe_source_idx');
    expect(await seqScans(bySource)).toEqual(['Seq Scan on integrations (integrations)']);
    expect(await seqScans(pairRead)).toEqual(['Seq Scan on integrations (i)']);
  });
});

describe('AECI-2264: hot public reads plan no full scan of integrations, products or page_views', () => {
  beforeAll(async () => {
    await freshDb();
    for (const file of SEED) await t.exec(readFileSync(join(process.cwd(), 'seed', file), 'utf8'));
    await addBackground();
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
    let probesInText = 0;
    for (const [path, url, handler] of cases) {
      const reads = await readsOf(path, url, handler);
      for (const statement of reads) {
        planned += 1;
        const probe = await probesOffTheHiddenIndex(statement);
        probesInText += (statement.match(PROBE_IN_TEXT) ?? []).length;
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
    // Every probe the statements carry is a node of their plans, none folded away unread.
    expect(probes).toBe(probesInText);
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
    const scans: string[] = [];
    for (const q of reads) scans.push(...(await seqScans(q)));
    expect(scans.some((d) => d.includes(' integrations ('))).toBe(true);
  });
});
