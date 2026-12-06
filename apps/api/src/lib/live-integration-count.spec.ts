/**
 * AECI-2393: the cheap live counts give the live predicate's number and keep their plan.
 *
 * `count(*) WHERE liveIntegrationWhere` probed `products` three times per row and read
 * about 10,600 rows a run on production. `countLiveIntegrations` and
 * `countLiveEvidencedPairs` count (not retired, not vetoed) minus (the same, with a
 * hidden endpoint). This spec proves the two forms agree on the seeded catalog with
 * hidden products, retired, vetoed and connector-less rows. It also plans each
 * statement: the hidden arm must drive off the endpoint indexes, and nothing may probe
 * `products` per row.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { count } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { connectorEvidencedPairs, integrations } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  countLiveEvidencedPairs,
  countLiveIntegrations,
  liveEvidencedPairWhere,
  liveIntegrationWhere,
} from './live-integration';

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

/** Run `fn` and return the statements it sent, planned. */
async function plansOf(fn: () => Promise<unknown>): Promise<string[][]> {
  recorded = [];
  await fn();
  return [...new Set(recorded)].map((statement) =>
    (t.raw.prepare(`EXPLAIN QUERY PLAN ${statement}`).all() as Array<{ detail: string }>).map((r) =>
      r.detail.trim(),
    ),
  );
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
    const pick = (sql: string) => (t.raw.prepare(sql).get() as { id: string }).id;
    const hidden = [
      pick(`SELECT source_product_id AS id FROM integrations ORDER BY id LIMIT 1`),
      pick(`SELECT target_product_id AS id FROM integrations ORDER BY id DESC LIMIT 1`),
      pick(`SELECT connector_product_id AS id FROM connector_evidenced_pairs ORDER BY id LIMIT 1`),
      pick(`SELECT product_b_id AS id FROM connector_evidenced_pairs ORDER BY id DESC LIMIT 1`),
    ];
    t.raw
      .prepare(
        `UPDATE products SET hidden_at = '2026-12-01T00:00:00.000Z' WHERE id IN (${hidden.map(() => '?').join(', ')})`,
      )
      .run(...hidden);
    // A retired row and a vetoed row that also touch a hidden product: subtracted
    // from neither side twice.
    t.raw.exec(
      `UPDATE integrations SET retired_at = '2026-12-01' WHERE id = (SELECT id FROM integrations WHERE source_product_id = '${hidden[0]}' ORDER BY id LIMIT 1)`,
    );
    t.raw.exec(
      `UPDATE connector_evidenced_pairs SET vetoed_at = '2026-12-01' WHERE id = (SELECT id FROM connector_evidenced_pairs ORDER BY id DESC LIMIT 1)`,
    );

    const after = await predicateCounts();
    expect(after.direct).toBeLessThan(before.direct);
    expect(after.evidenced).toBeLessThan(before.evidenced);
    expect(
      (
        t.raw
          .prepare(`SELECT count(*) AS n FROM integrations WHERE powered_by_product_id IS NULL`)
          .get() as { n: number }
      ).n,
    ).toBeGreaterThan(0);
    expect(await cheapCounts()).toEqual(after);
  });

  it('read each table once and reach the hidden rows through the endpoint indexes', async () => {
    const cases: Array<[string, () => Promise<unknown>, string, string[]]> = [
      [
        'integrations',
        () => countLiveIntegrations(t.db),
        'integrations',
        ['integrations_source_idx', 'integrations_target_idx', 'integrations_powered_by_idx'],
      ],
      [
        'connector_evidenced_pairs',
        () => countLiveEvidencedPairs(t.db),
        'connector_evidenced_pairs',
        [
          'connector_evidenced_pairs_product_a_idx',
          'connector_evidenced_pairs_product_b_idx',
          'connector_evidenced_pairs_connector_idx',
        ],
      ],
    ];
    for (const [name, fn, table, indexes] of cases) {
      const plans = await plansOf(fn);
      expect(plans, name).toHaveLength(1);
      const plan = plans[0]!;
      // The one pass over the table: the "not retired, not vetoed" count.
      expect(
        plan.filter((d) => d === `SCAN ${table}`),
        name,
      ).toHaveLength(1);
      // No per-row probe of `products`, the cost this replaced.
      expect(
        plan.some((d) => /^CORRELATED/.test(d)),
        `${name}: ${plan.join(' | ')}`,
      ).toBe(false);
      // The hidden arm: one index search per endpoint column, fed by the hidden ids.
      for (const index of indexes) {
        expect(
          plan.some((d) => d.startsWith(`SEARCH ${table} USING INDEX ${index} `)),
          `${name} uses ${index}: ${plan.join(' | ')}`,
        ).toBe(true);
      }
      expect(
        plan.every((d) => !/^SCAN products$/.test(d)),
        name,
      ).toBe(true);
    }
  });
});
