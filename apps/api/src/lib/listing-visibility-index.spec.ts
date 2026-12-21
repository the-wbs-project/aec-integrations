/**
 * AECI-2395: the hidden-endpoint probe reads `products_hidden_idx`, and fails loudly
 * without it.
 *
 * The live predicates end in `NOT EXISTS (SELECT 1 FROM products lh_hp INDEXED BY
 * products_hidden_idx WHERE lh_hp.id IN (…) AND lh_hp.hidden_at IS NOT NULL)`. Without
 * the hint SQLite seeks the `products` primary key once per endpoint, and D1 counts each
 * seek as a row read. `INDEXED BY` makes the index a hard dependency: a statement that
 * names a missing index, or an index whose `WHERE` no longer implies the probe's
 * `hidden_at IS NOT NULL`, does not prepare. So this spec pins four things:
 *
 *   1. The index, by name, column and partial predicate, in `schema.ts` and in the
 *      migrated database.
 *   2. Every copy of the probe text names it: the shared string, the Drizzle form, the
 *      retraction consumer's `.mjs` literal and the taxonomy seed file.
 *   3. Parity: each live and not-live form returns the same rows with and without the
 *      hint, on the seeded catalog with hidden sources, targets and connectors.
 *   4. The plan: every probe searches `products_hidden_idx`, never the primary key.
 *      With the index dropped or its predicate changed, the statement fails to prepare.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { HIDDEN_PRODUCTS_INDEX, endpointsVisibleSql } from '@aeci/shared/listing-visibility';
import {
  liveEvidencedPairSql,
  liveIntegrationSql,
  notLiveEvidencedPairSql,
  notLiveIntegrationSql,
} from '@aeci/shared/live-integration';
import { TAXONOMY_COUNT_RECOMPUTE_SQL } from '@aeci/shared/taxonomy-counts';
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { connectorEvidencedPairs, integrations, products, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { noHiddenEndpointOn } from './listing-visibility';
import {
  liveEvidencedPairWhere,
  liveIntegrationWhere,
  notLiveEvidencedPairWhere,
  notLiveIntegrationWhere,
  vendorReachCountSql,
} from './live-integration';

const HINT = ` INDEXED BY ${HIDDEN_PRODUCTS_INDEX}`;
const API_ROOT = process.cwd();

/** The seed files `public-read-plans.spec.ts` loads: a catalog with both arms. */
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

let t: TestDb;

beforeAll(async () => {
  t = await makeTestDb();
  for (const file of SEED) await t.exec(readFileSync(join(API_ROOT, 'seed', file), 'utf8'));
  // Hide a source, a target, an integration connector, an evidenced endpoint and an
  // evidenced connector, so every endpoint column has a hidden id to find.
  const pick = async (q: string) => ((await t.get(q)) as { id: string }).id;
  const hidden = [
    await pick(`SELECT source_product_id AS id FROM integrations ORDER BY id LIMIT 1`),
    await pick(`SELECT target_product_id AS id FROM integrations ORDER BY id DESC LIMIT 1`),
    await pick(
      `SELECT powered_by_product_id AS id FROM integrations WHERE powered_by_product_id IS NOT NULL ORDER BY id LIMIT 1`,
    ),
    await pick(
      `SELECT connector_product_id AS id FROM connector_evidenced_pairs ORDER BY id LIMIT 1`,
    ),
    await pick(`SELECT product_b_id AS id FROM connector_evidenced_pairs ORDER BY id DESC LIMIT 1`),
  ];
  await t.run(
    `UPDATE products SET hidden_at = '2026-12-01T00:00:00.000Z' WHERE id IN (${hidden.map(() => '?').join(', ')})`,
    ...hidden,
  );
});
afterAll(() => t.dispose());

const dialect = new SQLiteSyncDialect();

/** A Drizzle `SELECT id FROM <table> WHERE <predicate>`, as text and params. */
function drizzleIds(table: typeof integrations | typeof connectorEvidencedPairs, where: never) {
  return t.db.select({ id: table.id }).from(table).where(where).orderBy(table.id).toSQL();
}

/** Every raw and Drizzle form of the live test, as `[label, sql, params]`. */
function forms(): Array<[string, string, unknown[]]> {
  const raw = (label: string, table: string, alias: string, predicate: string) =>
    [
      label,
      `SELECT ${alias}.id FROM ${table} ${alias} WHERE ${predicate} ORDER BY ${alias}.id`,
      [],
    ] as [string, string, unknown[]];
  const drz = (label: string, q: { sql: string; params: unknown[] }) =>
    [label, q.sql, q.params] as [string, string, unknown[]];
  return [
    raw('liveIntegrationSql', 'integrations', 'i', liveIntegrationSql('i')),
    raw('notLiveIntegrationSql', 'integrations', 'i', notLiveIntegrationSql('i')),
    raw('liveEvidencedPairSql', 'connector_evidenced_pairs', 'c', liveEvidencedPairSql('c')),
    raw('notLiveEvidencedPairSql', 'connector_evidenced_pairs', 'c', notLiveEvidencedPairSql('c')),
    drz('liveIntegrationWhere', drizzleIds(integrations, liveIntegrationWhere as never)),
    drz('notLiveIntegrationWhere', drizzleIds(integrations, notLiveIntegrationWhere as never)),
    drz(
      'liveEvidencedPairWhere',
      drizzleIds(connectorEvidencedPairs, liveEvidencedPairWhere as never),
    ),
    drz(
      'notLiveEvidencedPairWhere',
      drizzleIds(connectorEvidencedPairs, notLiveEvidencedPairWhere as never),
    ),
    drz(
      'vendorReachCountSql',
      t.db
        .select({ id: vendors.id, reach: vendorReachCountSql('"vendors"."id"') })
        .from(vendors)
        .orderBy(vendors.id)
        .toSQL(),
    ),
  ];
}

async function plan(statement: string, params: unknown[] = []): Promise<string[]> {
  return (
    (await t.all(`EXPLAIN QUERY PLAN ${statement}`, ...params)) as Array<{ detail: string }>
  ).map((r) => r.detail.trim());
}

describe('AECI-2395: the index the probe names', () => {
  it('schema.ts declares products_hidden_idx on products (id) WHERE hidden_at IS NOT NULL', () => {
    const idx = getTableConfig(products).indexes.find(
      (i) => i.config.name === HIDDEN_PRODUCTS_INDEX,
    );
    expect(idx, `schema.ts lost ${HIDDEN_PRODUCTS_INDEX}`).toBeDefined();
    expect(idx!.config.columns.map((c) => (c as { name: string }).name)).toEqual(['id']);
    expect(dialect.sqlToQuery(idx!.config.where!).sql).toBe('"hidden_at" IS NOT NULL');
  });

  it('the migrated database carries it with the same partial predicate', async () => {
    const row = (await t.get(
      `SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ?`,
      HIDDEN_PRODUCTS_INDEX,
    )) as { tbl_name: string; sql: string } | undefined;
    expect(row, `no migration creates ${HIDDEN_PRODUCTS_INDEX}`).toBeDefined();
    expect(row!.tbl_name).toBe('products');
    expect(row!.sql).toMatch(/ON `products` \(`id`\) WHERE "hidden_at" IS NOT NULL$/);
  });
});

describe('AECI-2395: every copy of the probe names the index', () => {
  it('the shared string and the Drizzle form are the same text', () => {
    expect(endpointsVisibleSql(['x.a'])).toContain(`FROM products lh_hp${HINT} WHERE`);
    const drizzleText = t.db
      .select({ id: integrations.id })
      .from(integrations)
      .where(noHiddenEndpointOn([integrations.sourceProductId]))
      .toSQL().sql;
    expect(drizzleText).toContain(endpointsVisibleSql(['"integrations"."source_product_id"']));
  });

  it('the retraction consumer literal and the taxonomy seed file carry it', () => {
    const mjs = readFileSync(
      join(API_ROOT, '../../scripts/ops/2026-09-retraction-consumer/derived-repair.mjs'),
      'utf8',
    );
    expect(mjs).toContain(`FROM products lh_hp${HINT} WHERE`);
    const seed = readFileSync(join(API_ROOT, 'seed/taxonomy-counts.sql'), 'utf8');
    expect(seed.match(/FROM products lh_hp WHERE/g)).toBeNull();
    expect(seed).toContain(`FROM products lh_hp${HINT} WHERE`);
  });
});

describe('AECI-2395: same rows with and without the hint', () => {
  it('every live and not-live form, on a catalog with hidden endpoints on every column', async () => {
    let hiddenRows = 0;
    for (const [label, statement, params] of forms()) {
      expect(statement, label).toContain(HINT);
      // Rows as arrays: an unaliased expression column is named by its own text.
      const withHint = await t.values(statement, ...params);
      const without = await t.values(statement.replaceAll(HINT, ''), ...params);
      expect(withHint, label).toEqual(without);
      expect(withHint.length, label).toBeGreaterThan(0);
      if (label.startsWith('notLive')) hiddenRows += withHint.length;
    }
    // Not vacuous: the hidden products knock rows out of both arms.
    expect(hiddenRows).toBeGreaterThan(1);
  });

  it('the taxonomy recompute stores the same counts', async () => {
    const snapshot = () =>
      Promise.all(
        ['taxonomy_categories', 'taxonomy_audiences', 'taxonomy_phases', 'taxonomy_trades'].map(
          (table) => t.all(`SELECT id, product_count, integration_count FROM ${table} ORDER BY id`),
        ),
      );
    for (const stmt of TAXONOMY_COUNT_RECOMPUTE_SQL) await t.run(stmt.replaceAll(HINT, ''));
    const without = await snapshot();
    await t.exec(`UPDATE taxonomy_categories SET product_count = -1, integration_count = -1`);
    for (const stmt of TAXONOMY_COUNT_RECOMPUTE_SQL) await t.run(stmt);
    expect(await snapshot()).toEqual(without);
  });
});

describe('AECI-2395: the probe plans on the partial index', () => {
  it('searches products_hidden_idx, never the products primary key', async () => {
    const statements: Array<[string, string, unknown[]]> = [
      ...forms(),
      ...TAXONOMY_COUNT_RECOMPUTE_SQL.map(
        (s, i) => [`taxonomy ${i}`, s, []] as [string, string, unknown[]],
      ),
    ];
    for (const [label, statement, params] of statements) {
      const probes = (await plan(statement, params)).filter((d) => /\blh_hp\b/.test(d));
      expect(probes.length, label).toBeGreaterThan(0);
      for (const d of probes) {
        expect(d, label).toBe(`SEARCH lh_hp USING INDEX ${HIDDEN_PRODUCTS_INDEX} (id=?)`);
      }
      // The control: the same text without the hint is the primary-key seek this fixed.
      expect(
        (await plan(statement.replaceAll(HINT, ''), params)).some((d) =>
          /^SEARCH lh_hp USING INDEX sqlite_autoindex_products_1/.test(d),
        ),
        label,
      ).toBe(true);
    }
  });

  // Last, because they change the shared database's index.
  it('fails to prepare when the partial predicate no longer implies hidden_at IS NOT NULL', async () => {
    await t.exec(
      `DROP INDEX ${HIDDEN_PRODUCTS_INDEX}; CREATE INDEX ${HIDDEN_PRODUCTS_INDEX} ON products (id) WHERE hidden_at IS NULL;`,
    );
    await expect(
      t.all(`SELECT 1 FROM integrations i WHERE ${liveIntegrationSql('i')}`),
    ).rejects.toThrow(/no query solution/);
  });

  it('fails with the index name when the index is gone', async () => {
    await t.exec(`DROP INDEX ${HIDDEN_PRODUCTS_INDEX}`);
    await expect(
      t.all(`SELECT 1 FROM integrations i WHERE ${liveIntegrationSql('i')}`),
    ).rejects.toThrow(`no such index: ${HIDDEN_PRODUCTS_INDEX}`);
  });
});
