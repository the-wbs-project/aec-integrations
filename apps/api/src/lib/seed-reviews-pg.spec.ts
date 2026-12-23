/**
 * AECI-2637: the review seeder's SQL runs on Postgres, and the CLI refuses a production
 * seed. Ported off the retired `apps/datatool` seed spec.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildPlan,
  buildSeedSql,
  buildTeardownSql,
  ID_MARKER,
  mulberry32,
  PRODUCTS_QUERY,
  Rng,
  type ProductInput,
} from '@aeci/shared/seed-reviews';

import { main, parseSeedFlags } from '../../scripts/seed-reviews';
import { makeTestDb, type TestDb } from '../test/d1';

const TS = '2026-01-01T00:00:00.000Z';

describe('seed-reviews on Postgres', () => {
  let t: TestDb;
  const replay = (script: string) => t['exec'](script);

  beforeEach(async () => {
    t = await makeTestDb();
    for (let i = 1; i <= 12; i++) {
      await t.run(
        "INSERT INTO products (id, slug, name, promotion_status, created_at, updated_at) VALUES (?, ?, ?, 'promoted', ?, ?)",
        `prod-${String(i).padStart(2, '0')}`,
        `product-${i}`,
        `Product ${i}`,
        TS,
        TS,
      );
    }
  });
  afterEach(() => t.dispose());

  async function plan() {
    const rows = await t.all<{
      id: string;
      slug: string;
      name: string;
      category_slugs: string | null;
    }>(PRODUCTS_QUERY);
    const products: ProductInput[] = rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      categorySlugs: r.category_slugs ? r.category_slugs.split(',') : [],
    }));
    return buildPlan(products, new Rng(mulberry32(0x5eed)), Date.parse(TS));
  }

  it('seeds approved anonymous reviews, recomputes the aggregates, and is idempotent', async () => {
    const p = await plan();
    expect(p.reviews.length).toBeGreaterThan(0);
    const sqlFile = buildSeedSql(p, { db: 'test', seed: 0x5eed });
    await replay(sqlFile);
    await replay(sqlFile);

    const n = await t.get<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM reviews WHERE id LIKE '${ID_MARKER}%' AND status = 'approved' AND reviewer_id IS NULL AND anonymized_at IS NOT NULL`,
    );
    expect(n!.n).toBe(p.reviews.length);
    const sum = await t.get<{ n: number }>(
      'SELECT COALESCE(SUM(review_count), 0)::int AS n FROM products',
    );
    expect(sum!.n).toBe(p.reviews.length);

    await replay(buildTeardownSql({ db: 'test', seed: 0x5eed }));
    expect(await t.get('SELECT COUNT(*)::int AS n FROM reviews')).toEqual({ n: 0 });
    expect(await t.get('SELECT COALESCE(SUM(review_count), 0)::int AS n FROM products')).toEqual({
      n: 0,
    });
  });
});

describe('seed-reviews CLI guards', () => {
  it('parses its own flags', () => {
    expect(parseSeedFlags(['--teardown', '--seed=42', '--out', 'x.sql'])).toEqual({
      teardown: true,
      seed: 42,
      out: 'x.sql',
    });
    expect(parseSeedFlags(['--remote'])).toBe('Unknown argument "--remote".');
  });

  it('refuses a production seed even with --allow-production, before connecting', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await main(['--env', 'production', '--allow-production', '--apply'], {});
      expect(code).toBe(1);
      expect(String(err.mock.calls[0]?.[0])).toMatch(/Refusing to seed PRODUCTION/);
    } finally {
      err.mockRestore();
      log.mockRestore();
    }
  });
});
