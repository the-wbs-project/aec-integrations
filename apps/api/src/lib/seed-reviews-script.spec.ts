/**
 * `db:seed-reviews` on Postgres (AECI-2636): the CLI reads the catalog, writes the
 * seeded block and the recomputed aggregates in one transaction, and tears them down.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ID_MARKER, PRODUCTS_QUERY_POSTGRES } from '@aeci/shared/seed-reviews';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { scriptDbOver } from '../../scripts/lib/pg-script-db';
import { main } from '../../scripts/seed-reviews';
import { productCategories, products, taxonomyCategories } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let t: TestDb;
let dir: string;
let restore: () => void;
beforeEach(async () => {
  t = await makeTestDb();
  dir = mkdtempSync(join(tmpdir(), 'aeci-seed-reviews-'));
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  ];
  restore = () => spies.forEach((s) => s.mockRestore());
});
afterEach(() => {
  restore();
  rmSync(dir, { recursive: true, force: true });
  t.dispose();
});

async function seedCatalog(): Promise<void> {
  await t.db.insert(taxonomyCategories).values([
    { id: u(21), slug: 'project-management', name: 'Project Management' },
    { id: u(22), slug: 'document-control', name: 'Document Control' },
  ]);
  await t.db
    .insert(products)
    .values(
      Array.from({ length: 12 }, (_, i) => ({ id: u(100 + i), slug: `p${i}`, name: `P${i}` })),
    );
  await t.db.insert(productCategories).values([
    { productId: u(100), categoryId: u(22) },
    { productId: u(100), categoryId: u(21) },
  ]);
}

describe('seed-reviews on Postgres', () => {
  it('reads category slugs joined in id order', async () => {
    await seedCatalog();
    const rows = await t.all<{ id: string; category_slugs: string | null }>(
      PRODUCTS_QUERY_POSTGRES,
    );
    expect(rows[0]).toMatchObject({
      id: u(100),
      category_slugs: 'project-management,document-control',
    });
    expect(rows[1]!.category_slugs).toBeNull();
  });

  it('a dry run writes nothing; --apply seeds and recomputes; --teardown removes', async () => {
    await seedCatalog();
    const sdb = scriptDbOver(t.db.$client);
    const out = join(dir, 'reviews.sql');
    const seeded = () =>
      t.get<{ n: number }>(`SELECT count(*)::int AS n FROM reviews WHERE id LIKE '${ID_MARKER}%'`);

    expect(await main(['--seed=7', `--out=${out}`], { sdb })).toBe(0);
    expect(await seeded()).toEqual({ n: 0 });

    expect(await main(['--seed=7', `--out=${out}`, '--apply'], { sdb })).toBe(0);
    const n = (await seeded())!.n;
    expect(n).toBeGreaterThan(0);
    const sum = await t.get<{ total: number }>(
      'SELECT sum(review_count)::int AS total FROM products',
    );
    expect(sum!.total).toBe(n);

    // Re-running replaces the block instead of adding to it.
    expect(await main(['--seed=7', `--out=${out}`, '--apply'], { sdb })).toBe(0);
    expect(await seeded()).toEqual({ n });

    expect(await main(['--teardown', `--out=${out}`, '--apply'], { sdb })).toBe(0);
    expect(await seeded()).toEqual({ n: 0 });
    expect(
      await t.get<{ total: number }>('SELECT sum(review_count)::int AS total FROM products'),
    ).toEqual({ total: 0 });
  });

  it('refuses production without --allow-production, and the retired --db flag', async () => {
    expect(await main(['--env', 'production'], { env: {} })).toBe(1);
    expect(await main(['--db', 'aeci-app-preview'], { env: {} })).toBe(1);
  });
});
