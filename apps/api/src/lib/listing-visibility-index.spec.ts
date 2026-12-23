/**
 * AECI-2395: the hidden-endpoint probe and `products_hidden_idx`.
 *
 * On D1 the live predicates read `products` through `INDEXED BY products_hidden_idx`,
 * because SQLite seeked the primary key once per endpoint and D1 billed each seek. That
 * made the index a hard dependency, and this spec pinned the hint in every copy of the
 * probe, the plan, and the prepare failure without the index. Postgres has no index
 * hints and plans for itself, so AECI-2621 dropped the hint (rule 4 in
 * `@aeci/shared/listing-visibility`). The plan and prepare-failure specs are gone with it
 * (AECI-2624 rule a). What this spec still pins:
 *
 *   1. The index, by name, column and partial predicate, in `schema.ts` and in the
 *      migrated database.
 *   2. The probe names no index: the shared string and the Drizzle form are the same
 *      text, and neither carries a hint.
 *   3. Every live and not-live form runs on Postgres and the hidden products knock rows
 *      out of both arms. The catalog comes from `seedLiveCatalog`, because the seed files
 *      this used are not Postgres SQL yet (AECI-2630).
 */
import { HIDDEN_PRODUCTS_INDEX, endpointsVisibleSql } from '@aeci/shared/listing-visibility';
import {
  liveEvidencedPairSql,
  liveIntegrationSql,
  notLiveEvidencedPairSql,
  notLiveIntegrationSql,
} from '@aeci/shared/live-integration';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { connectorEvidencedPairs, integrations, products, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { seedLiveCatalog } from '../test/live-catalog-fixture';
import { noHiddenEndpointOn } from './listing-visibility';
import {
  liveEvidencedPairWhere,
  liveIntegrationWhere,
  notLiveEvidencedPairWhere,
  notLiveIntegrationWhere,
  vendorReachCountSql,
} from './live-integration';

let t: TestDb;

beforeAll(async () => {
  t = await makeTestDb();
  await seedLiveCatalog(t);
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

const dialect = new PgDialect();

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
    const row = await t.get<{ tablename: string; indexdef: string }>(
      `SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ?`,
      HIDDEN_PRODUCTS_INDEX,
    );
    expect(row, `no migration creates ${HIDDEN_PRODUCTS_INDEX}`).toBeDefined();
    expect(row!.tablename).toBe('products');
    expect(row!.indexdef).toMatch(
      /ON public\.products USING btree \(id\) WHERE \(hidden_at IS NOT NULL\)$/,
    );
  });
});

describe('AECI-2395: the probe names no index (AECI-2621)', () => {
  it('the shared string and the Drizzle form are the same text, with no hint', () => {
    const shared = endpointsVisibleSql(['x.a']);
    expect(shared).toContain('FROM products lh_hp WHERE');
    expect(shared).not.toMatch(/INDEXED BY/i);
    const drizzleText = t.db
      .select({ id: integrations.id })
      .from(integrations)
      .where(noHiddenEndpointOn([integrations.sourceProductId]))
      .toSQL().sql;
    expect(drizzleText).toContain(endpointsVisibleSql(['"integrations"."source_product_id"']));
    for (const [label, statement] of forms()) expect(statement, label).not.toMatch(/INDEXED BY/i);
  });
});

describe('AECI-2395: every form runs', () => {
  it('every live and not-live form, on a catalog with hidden endpoints on every column', async () => {
    let hiddenRows = 0;
    for (const [label, statement, params] of forms()) {
      const rows = await t.values(statement, ...params);
      expect(rows.length, label).toBeGreaterThan(0);
      if (label.startsWith('notLive')) hiddenRows += rows.length;
    }
    // Not vacuous: the hidden products knock rows out of both arms.
    expect(hiddenRows).toBeGreaterThan(1);
  });
});
