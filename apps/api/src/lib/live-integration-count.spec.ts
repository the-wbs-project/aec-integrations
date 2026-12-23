/**
 * AECI-2393: the cheap live counts give the live predicate's number and keep their plan.
 *
 * `count(*) WHERE liveIntegrationWhere` probed `products` three times per row and read
 * about 10,600 rows a run on production. `countLiveIntegrations` and
 * `countLiveEvidencedPairs` count (not retired, not vetoed) minus (the same, with a
 * hidden endpoint). This spec proves the two forms agree on a catalog with hidden
 * products, retired, vetoed and connector-less rows. It also pins each count to one
 * statement whose hidden arm is an uncorrelated list of hidden ids.
 *
 * On D1 the spec also planned each statement with EXPLAIN QUERY PLAN and asserted the
 * endpoint indexes. Postgres plans from table statistics, so a plan on this tiny test
 * database says nothing about production, and those assertions are gone (AECI-2624
 * rule a). The seed files it loaded are not Postgres SQL yet (AECI-2630), so the catalog
 * comes from `seedLiveCatalog`.
 */
import { count } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { connectorEvidencedPairs, integrations } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { seedLiveCatalog } from '../test/live-catalog-fixture';
import {
  countLiveEvidencedPairs,
  countLiveIntegrations,
  liveEvidencedPairWhere,
  liveIntegrationWhere,
} from './live-integration';

let t: TestDb;
let recorded: string[] = [];

beforeAll(async () => {
  t = await makeTestDb();
  await seedLiveCatalog(t);
  t.onStatement((source) => {
    recorded.push(source);
  });
});
afterAll(() => t.dispose());

async function predicateCounts(): Promise<{ direct: number; evidenced: number }> {
  const [[direct], [evidenced]] = await Promise.all([
    t.db.select({ value: count() }).from(integrations).where(liveIntegrationWhere),
    t.db.select({ value: count() }).from(connectorEvidencedPairs).where(liveEvidencedPairWhere),
  ]);
  return { direct: direct!.value, evidenced: evidenced!.value };
}

async function cheapCounts(): Promise<{ direct: number; evidenced: number }> {
  const [direct, evidenced] = await Promise.all([
    countLiveIntegrations(t.db),
    countLiveEvidencedPairs(t.db),
  ]);
  return { direct, evidenced };
}

/** Run `fn` and return the distinct statements it sent. */
async function statementsOf(fn: () => Promise<unknown>): Promise<string[]> {
  recorded = [];
  await fn();
  return [...new Set(recorded)];
}

describe('AECI-2393: the cheap live counts', () => {
  it('equal count(*) under the live predicate, on both arms, as rows go hidden, retired and vetoed', async () => {
    const before = await predicateCounts();
    expect(before.direct).toBeGreaterThan(0);
    expect(before.evidenced).toBeGreaterThan(0);
    expect(await cheapCounts()).toEqual(before);

    // Hide endpoints on every arm: a source, a target, a connector and an evidenced
    // endpoint. One hidden product can sit on several rows, so the subtraction must
    // count each row once.
    const pick = async (sql: string) => ((await t.get(sql)) as { id: string }).id;
    const hidden = [
      await pick(`SELECT source_product_id AS id FROM integrations ORDER BY id LIMIT 1`),
      await pick(`SELECT target_product_id AS id FROM integrations ORDER BY id DESC LIMIT 1`),
      await pick(
        `SELECT connector_product_id AS id FROM connector_evidenced_pairs ORDER BY id LIMIT 1`,
      ),
      await pick(
        `SELECT product_b_id AS id FROM connector_evidenced_pairs ORDER BY id DESC LIMIT 1`,
      ),
    ];
    await t.run(
      `UPDATE products SET hidden_at = '2026-12-01T00:00:00.000Z' WHERE id IN (${hidden.map(() => '?').join(', ')})`,
      ...hidden,
    );
    // A retired row and a vetoed row that also touch a hidden product: subtracted
    // from neither side twice.
    await t.exec(
      `UPDATE integrations SET retired_at = '2026-12-01' WHERE id = (SELECT id FROM integrations WHERE source_product_id = '${hidden[0]}' ORDER BY id LIMIT 1)`,
    );
    await t.exec(
      `UPDATE connector_evidenced_pairs SET vetoed_at = '2026-12-01' WHERE id = (SELECT id FROM connector_evidenced_pairs ORDER BY id DESC LIMIT 1)`,
    );

    const after = await predicateCounts();
    expect(after.direct).toBeLessThan(before.direct);
    expect(after.evidenced).toBeLessThan(before.evidenced);
    expect(
      (
        (await t.get(
          `SELECT count(*) AS n FROM integrations WHERE powered_by_product_id IS NULL`,
        )) as { n: number }
      ).n,
    ).toBeGreaterThan(0);
    expect(await cheapCounts()).toEqual(after);
  });

  it('send one statement per count, whose hidden arm is an uncorrelated list of hidden ids', async () => {
    const cases: Array<[string, () => Promise<unknown>, string, string[]]> = [
      [
        'integrations',
        () => countLiveIntegrations(t.db),
        'integrations',
        ['source_product_id', 'target_product_id', 'powered_by_product_id'],
      ],
      [
        'connector_evidenced_pairs',
        () => countLiveEvidencedPairs(t.db),
        'connector_evidenced_pairs',
        ['product_a_id', 'product_b_id', 'connector_product_id'],
      ],
    ];
    for (const [name, fn, table, columns] of cases) {
      const statements = await statementsOf(fn);
      expect(statements, name).toHaveLength(1);
      const statement = statements[0]!;
      // The hidden arm: each endpoint column tested against the hidden ids, a subquery
      // that names no outer column, so nothing probes `products` per row.
      for (const column of columns) {
        expect(statement, `${name} ${column}`).toContain(
          `"${table}"."${column}" in (select "id" from "products" where "products"."hidden_at" is not null)`,
        );
      }
    }
  });
});
