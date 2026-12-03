/**
 * AECI-2224: the retraction consumer's derived repairs, executed against the migrated
 * schema. `scripts/ops/**` has no test harness, and `derived-repair.mjs` is pure, so it
 * is tested here the way `vendor-held.spec.ts` tests its sibling.
 *
 * Two gaps are pinned closed:
 *   1. The count repair and the `products.updated_at` stamp ride in each delete batch,
 *      after the deletes, so a run that stops after a batch commits cannot lose them.
 *   2. The stamp is the database clock at the write, never at or behind the stored
 *      `products` watermark, so the 08:00 Algolia sync cannot step past it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ALGOLIA_WATERMARK_KEY } from '../lib/algolia-sync';
import {
  countRepairFilters,
  productCountRepairSql,
  sqlIdList,
  vendorStampSql,
  // @ts-expect-error — plain-ESM ops module, deliberately untyped.
} from '../../../../scripts/ops/2026-09-retraction-consumer/derived-repair.mjs';
import { makeTestDb, type TestDb } from './d1';

const TS = '2026-09-01T00:00:00.000Z';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';
const D = '00000000-0000-4000-8000-00000000000d';
const EDGE_GONE = '00000000-0000-4000-8000-0000000000e1';
const EDGE_KEPT = '00000000-0000-4000-8000-0000000000e2';
const PAIR_GONE = '00000000-0000-4000-8000-0000000000f1';
const DDL_SQL = `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`;

/** A–B twice (one row to delete, one to keep), and a pair B–C via connector D to delete.
 *  Every stored count is stale on purpose, so only a recompute gets them right. */
async function fixture(): Promise<TestDb> {
  const t = await makeTestDb();
  for (const id of [A, B, C, D]) {
    t.raw
      .prepare(
        `INSERT INTO products (id, slug, name, integration_count, created_at, updated_at) VALUES (?, ?, ?, 99, ?, ?)`,
      )
      .run(id, id, id, TS, TS);
  }
  for (const id of [EDGE_GONE, EDGE_KEPT]) {
    t.raw
      .prepare(
        `INSERT INTO integrations (id, source_product_id, target_product_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, A, B, TS, TS);
  }
  t.raw
    .prepare(
      `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(PAIR_GONE, D, B, C, TS, TS);
  return t;
}

function filtersOf(t: TestDb) {
  const ddl = (table: string) => (t.raw.prepare(DDL_SQL).get(table) as { sql: string }).sql;
  return countRepairFilters({
    integrationsDdl: ddl('integrations'),
    pairsDdl: ddl('connector_evidenced_pairs'),
    productsDdl: ddl('products'),
  });
}

/** One batch the way `consume.mjs` writes it: deletes first, then the repairs. */
function runBatch(t: TestDb, productIds: string[]): void {
  t.raw.exec(
    [
      `DELETE FROM integrations WHERE id IN (${sqlIdList([EDGE_GONE])});`,
      `DELETE FROM connector_evidenced_pairs WHERE id IN (${sqlIdList([PAIR_GONE])});`,
      ...productCountRepairSql(productIds, filtersOf(t)),
    ].join('\n'),
  );
}

function rows(t: TestDb): Record<string, { integration_count: number; updated_at: string }> {
  return Object.fromEntries(
    (
      t.raw.prepare(`SELECT id, integration_count, updated_at FROM products`).all() as Array<{
        id: string;
        integration_count: number;
        updated_at: string;
      }>
    ).map((r) => [r.id, r]),
  );
}

describe('retraction consumer count repair (AECI-2224)', () => {
  it('recounts what is live after the deletes and stamps updated_at', async () => {
    const t = await fixture();
    runBatch(t, [A, B, C, D]);
    const after = rows(t);
    expect(after[A]!.integration_count).toBe(1);
    expect(after[B]!.integration_count).toBe(1);
    expect(after[C]!.integration_count).toBe(0);
    expect(after[D]!.integration_count).toBe(0);
    for (const id of [A, B, C, D]) {
      expect(after[id]!.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(after[id]!.updated_at > TS).toBe(true);
    }
    t.dispose();
  });

  it('never stamps a product at or behind a products watermark ahead of the clock', async () => {
    const t = await fixture();
    const ahead = '2999-01-01T00:00:00.000Z';
    t.raw
      .prepare(`INSERT INTO stats_cache (key, value, computed_at) VALUES (?, ?, ?)`)
      .run(ALGOLIA_WATERMARK_KEY, JSON.stringify({ products: ahead, vendors: TS }), ahead);
    runBatch(t, [A]);
    const after = rows(t);
    expect(after[A]!.updated_at).toBe('2999-01-01T00:00:00.001Z');
    // A product outside the batch keeps its value and its stale count.
    expect(after[B]!.updated_at).toBe(TS);
    expect(after[B]!.integration_count).toBe(99);
    t.dispose();
  });

  it('does not count a retired, vetoed or hidden-endpoint row', async () => {
    const t = await fixture();
    t.raw.prepare(`UPDATE integrations SET retired_at = ? WHERE id = ?`).run(TS, EDGE_KEPT);
    runBatch(t, [A, B]);
    expect(rows(t)[A]!.integration_count).toBe(0);
    t.raw.prepare(`UPDATE integrations SET retired_at = NULL, vetoed_at = ?`).run(TS);
    t.raw.exec(productCountRepairSql([A], filtersOf(t)).join('\n'));
    expect(rows(t)[A]!.integration_count).toBe(0);
    t.raw.prepare(`UPDATE integrations SET vetoed_at = NULL`).run();
    t.raw.prepare(`UPDATE products SET hidden_at = ? WHERE id = ?`).run(TS, B);
    t.raw.exec(productCountRepairSql([A], filtersOf(t)).join('\n'));
    expect(rows(t)[A]!.integration_count).toBe(0);
    t.dispose();
  });

  it('drops the filters on a DDL without their columns', () => {
    const bare = 'CREATE TABLE "x" ("id" text PRIMARY KEY)';
    const f = countRepairFilters({ integrationsDdl: bare, pairsDdl: bare, productsDdl: bare });
    expect(Object.values(f).every((v) => v === '')).toBe(true);
  });

  it('adds nothing for an empty batch and refuses a non-uuid id', () => {
    expect(productCountRepairSql([], { liveFilter: '' })).toEqual([]);
    expect(vendorStampSql([])).toBeNull();
    expect(() => productCountRepairSql(["x' OR 1=1 --"], {})).toThrow(/Not a UUID/);
  });
});

describe('consume.mjs writes the repair in the delete batch (AECI-2224)', () => {
  const source = readFileSync(
    join(process.cwd(), '..', '..', 'scripts/ops/2026-09-retraction-consumer/consume.mjs'),
    'utf8',
  );

  it('pushes the repair after the deletes and before the batch write', () => {
    const deletes = source.search(/table: 'connector_evidenced_pairs',\s+anchorColumn/);
    const repair = source.indexOf('sql.push(...productCountRepairSql(batchProducts');
    const write = source.indexOf('scratch, `delete-${i}`);');
    expect(deletes).toBeGreaterThan(0);
    expect(repair).toBeGreaterThan(deletes);
    expect(write).toBeGreaterThan(repair);
  });

  it('runs the taxonomy term recount once, in a finally after the batch loop', () => {
    const loopEnd = source.indexOf('} finally {');
    const recount = source.indexOf("d1Write(target, termRecountSql, scratch, 'taxonomy-counts')");
    expect(loopEnd).toBeGreaterThan(source.indexOf('scratch, `delete-${i}`);'));
    expect(recount).toBeGreaterThan(loopEnd);
    // Never pushed into a batch.
    expect(source).not.toContain('sql.push(termRecountSql)');
  });

  it('has no separate count write and no script-side updated_at', () => {
    expect(source).not.toContain('`counts-${i}`');
    expect(source).not.toMatch(/updated_at = '\$\{now\}'/);
  });
});
