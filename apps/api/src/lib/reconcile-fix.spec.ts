/**
 * AECI-2299: `db:reconcile-counts -- --fix` repairs the drifted products' aggregates
 * AND stamps their `updated_at`, so the 08:00 watermark sync rewrites each repaired
 * product's search record. Before this, the fix moved `integration_count` and left
 * `updated_at` alone, and `desc(integration_count)` kept ranking on the old value.
 *
 * Executes `fixStatements` against the migrated test D1, the way `applyFix` sends them
 * (one execute, ordered statements).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  driftQuery,
  evaluateDrift,
  fixStatements,
  recomputeSql,
} from '../../scripts/reconcile-product-counts';
import { integrations, products } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { ALGOLIA_WATERMARK_KEY } from './algolia-sync';
import { PRODUCT_FRESHNESS_STAMP_SQL, recountStatements } from './retract-product';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = u(1);
const B = u(2);
const C = u(3);
const OLD = '2026-01-01T00:00:00.000Z';
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('fixStatements (AECI-2299)', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
  });
  afterEach(() => t.dispose());

  /** A drifted (count 9, one live edge), B correct (one live edge), C drifted (count
   *  7, no live edge). All three carry an old `updated_at`. */
  async function seed(): Promise<void> {
    await t.db.insert(products).values([
      { id: A, slug: 'a', name: 'A', integrationCount: 9, updatedAt: OLD },
      { id: B, slug: 'b', name: 'B', integrationCount: 1, updatedAt: OLD },
      { id: C, slug: 'c', name: 'C', integrationCount: 7, updatedAt: OLD },
    ]);
    await t.db.insert(integrations).values({ id: u(21), sourceProductId: A, targetProductId: B });
  }

  async function apply(statements: string[]): Promise<void> {
    await t.transaction(async () => {
      for (const s of statements) await t.exec(s);
    });
  }

  const row = async (id: string) =>
    (await t.get(`SELECT integration_count, updated_at FROM products WHERE id = ?`, id)) as {
      integration_count: number;
      updated_at: string;
    };

  const driftedIds = async () =>
    [
      ...new Set(evaluateDrift((await t.all(driftQuery())) as never).map((d) => d.productId)),
    ].sort();

  it('is empty for no ids', () => {
    expect(fixStatements([])).toEqual([]);
  });

  it('is the recompute, then the products freshness stamp on the same ids', () => {
    const statements = fixStatements([A, "o'dd"]);
    expect(statements).toEqual(
      recountStatements({ productIds: [A, "o'dd"], recomputeSql: recomputeSql() }),
    );
    expect(statements).toEqual([
      recomputeSql().replace('__IDS__', `'${A}', 'o''dd'`),
      `UPDATE "products" SET "updated_at" = ${PRODUCT_FRESHNESS_STAMP_SQL} WHERE "id" IN ('${A}', 'o''dd');`,
    ]);
  });

  it('honours the DDL-probed columns, like the drift query it repairs', () => {
    const columns = { integrations: false, evidencedPairs: false, reviewUpdates: false };
    expect(fixStatements([A], columns)[0]).toBe(recomputeSql(columns).replace('__IDS__', `'${A}'`));
  });

  it('repairs the named products and stamps their updated_at, and touches no other', async () => {
    await seed();
    expect(await driftedIds()).toEqual([A, C]);
    const before = new Date().toISOString();

    await apply(fixStatements([A]));

    expect((await row(A)).integration_count).toBe(1);
    expect((await row(A)).updated_at).toMatch(ISO_MS);
    expect((await row(A)).updated_at >= before.slice(0, 19)).toBe(true);
    // B was never drifted and C was not named: both keep their stored values.
    expect(await row(B)).toEqual({ integration_count: 1, updated_at: OLD });
    expect(await row(C)).toEqual({ integration_count: 7, updated_at: OLD });
    expect(await driftedIds()).toEqual([C]);
  });

  it('never stamps at or behind a products watermark ahead of the clock', async () => {
    await seed();
    const ahead = '2999-01-01T00:00:00.000Z';
    await t.run(
      `INSERT INTO stats_cache (key, value, computed_at) VALUES (?, ?, ?)`,
      ALGOLIA_WATERMARK_KEY,
      JSON.stringify({ products: ahead }),
      ahead,
    );

    await apply(fixStatements([A, C]));

    expect(await row(A)).toEqual({ integration_count: 1, updated_at: '2999-01-01T00:00:00.001Z' });
    expect(await row(C)).toEqual({ integration_count: 0, updated_at: '2999-01-01T00:00:00.001Z' });
    expect(await driftedIds()).toEqual([]);
  });
});
