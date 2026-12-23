/**
 * AECI-2224: the retraction consumer's derived repairs, executed against the migrated
 * Postgres schema (AECI-2636). `scripts/ops/**` has no test harness, and `derived-repair.mjs` is pure, so it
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
import {
  pairTag,
  purgeCommand,
  purgeRequests,
  purgeSlugsSql,
  purgeTier,
  retractionPurgeTags,
  // @ts-expect-error — plain-ESM ops module, deliberately untyped.
} from '../../../../scripts/ops/2026-09-retraction-consumer/purge-tags.mjs';
import { pairCacheTag } from '../routes/promote-pair';
import { makeTestDb, type TestDb } from './d1';
import { catalogDdl } from './pg-catalog';

const TS = '2026-09-01T00:00:00.000Z';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';
const D = '00000000-0000-4000-8000-00000000000d';
const EDGE_GONE = '00000000-0000-4000-8000-0000000000e1';
const EDGE_KEPT = '00000000-0000-4000-8000-0000000000e2';
const PAIR_GONE = '00000000-0000-4000-8000-0000000000f1';

/** A–B twice (one row to delete, one to keep), and a pair B–C via connector D to delete.
 *  Every stored count is stale on purpose, so only a recompute gets them right. */
async function fixture(): Promise<TestDb> {
  const t = await makeTestDb();
  for (const id of [A, B, C, D]) {
    await t.run(
      `INSERT INTO products (id, slug, name, integration_count, created_at, updated_at) VALUES (?, ?, ?, 99, ?, ?)`,
      id,
      id,
      id,
      TS,
      TS,
    );
  }
  for (const id of [EDGE_GONE, EDGE_KEPT]) {
    await t.run(
      `INSERT INTO integrations (id, source_product_id, target_product_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      id,
      A,
      B,
      TS,
      TS,
    );
  }
  await t.run(
    `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    PAIR_GONE,
    D,
    B,
    C,
    TS,
    TS,
  );
  return t;
}

async function filtersOf(t: TestDb) {
  const ddl = async (table: string) => (await catalogDdl(t, table))!;
  return countRepairFilters({
    integrationsDdl: await ddl('integrations'),
    pairsDdl: await ddl('connector_evidenced_pairs'),
    productsDdl: await ddl('products'),
  });
}

/** One batch the way `consume.mjs` writes it: deletes first, then the repairs. */
async function runBatch(t: TestDb, productIds: string[]): Promise<void> {
  await t.exec(
    [
      `DELETE FROM integrations WHERE id IN (${sqlIdList([EDGE_GONE])});`,
      `DELETE FROM connector_evidenced_pairs WHERE id IN (${sqlIdList([PAIR_GONE])});`,
      ...productCountRepairSql(productIds, await filtersOf(t)),
    ].join('\n'),
  );
}

async function rows(
  t: TestDb,
): Promise<Record<string, { integration_count: number; updated_at: string }>> {
  return Object.fromEntries(
    (
      (await t.all(`SELECT id, integration_count, updated_at FROM products`)) as Array<{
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
    await runBatch(t, [A, B, C, D]);
    const after = await rows(t);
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
    await t.run(
      `INSERT INTO stats_cache (key, value, computed_at) VALUES (?, ?, ?)`,
      ALGOLIA_WATERMARK_KEY,
      JSON.stringify({ products: ahead, vendors: TS }),
      ahead,
    );
    await runBatch(t, [A]);
    const after = await rows(t);
    expect(after[A]!.updated_at).toBe('2999-01-01T00:00:00.001Z');
    // A product outside the batch keeps its value and its stale count.
    expect(after[B]!.updated_at).toBe(TS);
    expect(after[B]!.integration_count).toBe(99);
    t.dispose();
  });

  it('does not count a retired, vetoed or hidden-endpoint row', async () => {
    const t = await fixture();
    await t.run(`UPDATE integrations SET retired_at = ? WHERE id = ?`, TS, EDGE_KEPT);
    await runBatch(t, [A, B]);
    expect((await rows(t))[A]!.integration_count).toBe(0);
    await t.run(`UPDATE integrations SET retired_at = NULL, vetoed_at = ?`, TS);
    await t.exec(productCountRepairSql([A], await filtersOf(t)).join('\n'));
    expect((await rows(t))[A]!.integration_count).toBe(0);
    await t.run(`UPDATE integrations SET vetoed_at = NULL`);
    await t.run(`UPDATE products SET hidden_at = ? WHERE id = ?`, TS, B);
    await t.exec(productCountRepairSql([A], await filtersOf(t)).join('\n'));
    expect((await rows(t))[A]!.integration_count).toBe(0);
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
    const write = source.indexOf('await db.transaction(sql); // delete-${i}');
    expect(deletes).toBeGreaterThan(0);
    expect(repair).toBeGreaterThan(deletes);
    expect(write).toBeGreaterThan(repair);
  });

  it('runs the taxonomy term recount once, in a finally after the batch loop', () => {
    // The batch loop's own `finally`, not the one in `main` that closes the connection.
    const loopEnd = source.indexOf('} finally {\n    // Once, after the last batch');
    const recount = source.indexOf('await db.transaction([termRecountSql]); // taxonomy-counts');
    expect(loopEnd).toBeGreaterThan(source.indexOf('await db.transaction(sql); // delete-${i}'));
    expect(recount).toBeGreaterThan(loopEnd);
    // Never pushed into a batch.
    expect(source).not.toContain('sql.push(termRecountSql)');
  });

  it('has no separate count write and no script-side updated_at', () => {
    expect(source).not.toContain('`counts-${i}`');
    expect(source).not.toMatch(/updated_at = '\$\{now\}'/);
  });
});

describe('retraction consumer edge-cache purge (AECI-2352)', () => {
  const V1 = '00000000-0000-4000-8000-0000000000b1';
  const V2 = '00000000-0000-4000-8000-0000000000b2';

  it('names both endpoints, the connector, their vendors and each pair page', async () => {
    const t = await fixture();
    await t.run(
      `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`,
      V1,
      'acme',
      'Acme',
      TS,
      TS,
      V2,
      'bolt',
      'Bolt',
      TS,
      TS,
    );
    await t.run(
      `INSERT INTO product_vendors (product_id, vendor_id, created_at) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)`,
      B,
      V1,
      TS,
      C,
      V1,
      TS,
      D,
      V2,
      TS,
    );
    // The pair B–C via connector D. The slugs equal the ids in this fixture.
    await runBatch(t, [B, C, D]);
    const slugRows = await t.all(purgeSlugsSql([B, C, D]));

    expect(retractionPurgeTags([{ aSlug: C, bSlug: B }], slugRows)).toEqual(
      [
        `pair:${B}__${C}`,
        `product:${B}`,
        `product:${C}`,
        `product:${D}`,
        'vendor:acme',
        'vendor:bolt',
      ].sort(),
    );
    t.dispose();
  });

  it('builds the pair tag the way the pair page does', () => {
    for (const [a, b] of [
      ['procore', 'autodesk-build'],
      ['Zeta', 'alpha'],
      ['same', 'same'],
    ] as const) {
      expect(pairTag(a, b)).toBe(pairCacheTag(a, b));
    }
  });

  it('skips a row with a missing endpoint slug, and an empty product list', () => {
    expect(retractionPurgeTags([{ aSlug: 'a', bSlug: null }], [])).toEqual([]);
    expect(purgeSlugsSql([])).toBeNull();
    expect(() => purgeSlugsSql(['not-a-uuid'])).toThrow(/Not a UUID/);
  });

  it('sends at most 100 tags a request', () => {
    const tags = Array.from({ length: 250 }, (_, i) => `product:p${i}`);
    expect(purgeRequests(tags).map((g: string[]) => g.length)).toEqual([100, 100, 50]);
  });

  it('purges on the tier and returns only the groups that failed', async () => {
    const tags = Array.from({ length: 150 }, (_, i) => `product:p${i}`);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{}', { status: calls.length === 1 ? 200 : 502 });
    };

    const failed = await purgeTier('production', tags, {
      fetchImpl,
      env: { ADMIN_PURGE_TOKEN: 'tok' },
    });

    expect(calls.map((c) => c.url)).toEqual([
      'https://www.aecintegrations.com/admin/purge?source=ops-retraction-consumer',
      'https://www.aecintegrations.com/admin/purge?source=ops-retraction-consumer',
    ]);
    expect(calls[0]!.init.headers).toMatchObject({ authorization: 'Bearer tok' });
    expect(JSON.parse(String(calls[0]!.init.body)).tags).toHaveLength(100);
    expect(failed).toEqual([tags.slice(100)]);
  });

  it('calls nothing without ADMIN_PURGE_TOKEN, and prints a runnable call', async () => {
    const fetchImpl = async () => {
      throw new Error('must not be called');
    };
    const failed = await purgeTier('staging', ['vendor:acme'], { fetchImpl, env: {} });
    expect(failed).toEqual([['vendor:acme']]);
    expect(purgeCommand('staging', ['vendor:acme'])).toBe(
      `curl -sS -X POST 'https://staging.aecintegrations.com/admin/purge?source=ops-retraction-consumer' ` +
        `-H "authorization: Bearer $ADMIN_PURGE_TOKEN" -H 'content-type: application/json' ` +
        `--data '{"tags":["vendor:acme"]}'`,
    );
  });

  it('consume.mjs purges after the verify and before the confirm', () => {
    const source = readFileSync(
      join(process.cwd(), '..', '..', 'scripts/ops/2026-09-retraction-consumer/consume.mjs'),
      'utf8',
    );
    const verify = source.indexOf('const verification = await verifyDeleted(db, deleted);');
    const purge = source.indexOf('await io.purgeTier(envName, purgeTags');
    const confirm = source.indexOf('await confirmRetractions(confirmToken, io.openMcpSession);');
    expect(verify).toBeGreaterThan(0);
    expect(purge).toBeGreaterThan(verify);
    expect(confirm).toBeGreaterThan(purge);
  });
});
