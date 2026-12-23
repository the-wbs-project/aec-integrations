import { describe, expect, it } from 'vitest';

import { withCatalogDb } from './catalog-db';
import { makePgDb, type PgHandle } from '../test/pg';

describe('withCatalogDb', () => {
  it('throws when the HYPERDRIVE binding is missing', async () => {
    // Guards: a deploy without the binding must fail loud on the first tool call,
    // not answer "no products" from an empty read.
    await expect(withCatalogDb(undefined, async () => 1)).rejects.toThrow(/HYPERDRIVE/);
  });

  it('opens no connection when the callback reads nothing', async () => {
    // Guards: the lazy connect. A bogus host would fail a connect attempt, so a
    // resolved promise proves none was made.
    const binding = { connectionString: 'postgres://u:p@unreachable.invalid:1/none' };
    await expect(withCatalogDb(binding, async () => 'no read')).resolves.toBe('no read');
  });

  it('reads through one client and closes it when the callback settles', async () => {
    // Guards: one client per invocation, closed at the end. A client left open
    // holds one of the Worker's few connections past the invocation.
    const t = await seedOneProduct();
    const marker = 'aeci-agent-catalog-db-spec';
    const rows = await withCatalogDb(
      { connectionString: `${t.hyperdrive.connectionString}?application_name=${marker}` },
      async (db) => {
        const first = await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM products');
        const second = await db.query<{ backends: number }>(
          'SELECT COUNT(*)::int AS backends FROM pg_stat_activity WHERE application_name = $1',
          [marker],
        );
        return { products: first[0]!.n, backends: second[0]!.backends };
      },
    );
    expect(rows).toEqual({ products: 1, backends: 1 });

    expect(await backendsAfterClose(t, marker)).toBe(0);
    await t.dispose();
  });

  it('closes the client when the callback throws', async () => {
    const t = await makePgDb();
    const marker = 'aeci-agent-catalog-db-throw';
    await expect(
      withCatalogDb(
        { connectionString: `${t.hyperdrive.connectionString}?application_name=${marker}` },
        async (db) => {
          await db.query('SELECT 1');
          throw new Error('tool failed');
        },
      ),
    ).rejects.toThrow('tool failed');
    expect(await backendsAfterClose(t, marker)).toBe(0);
    await t.dispose();
  });
});

/** Backends still connected under `marker`. A backend leaves `pg_stat_activity` a
 *  moment after its client's `end()` resolves, so this polls for up to two seconds. */
async function backendsAfterClose(t: PgHandle, marker: string): Promise<number> {
  let backends = -1;
  for (let i = 0; i < 40; i += 1) {
    const [row] = await t.all<{ backends: number }>(
      'SELECT COUNT(*)::int AS backends FROM pg_stat_activity WHERE application_name = ?',
      marker,
    );
    backends = row!.backends;
    if (backends === 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return backends;
}

async function seedOneProduct() {
  const t = await makePgDb();
  await t.run(
    `INSERT INTO products (id, slug, name, created_at, updated_at)
     VALUES ('p-1', 'one', 'One', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  return t;
}
