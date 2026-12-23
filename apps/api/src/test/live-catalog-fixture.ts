/**
 * A small catalog with both arms of the live test (AECI-2624): direct integrations, with
 * and without a connector, and connector-evidenced pairs, over products owned by three
 * vendors. The live-predicate specs loaded the SQLite seed files for this. Those files
 * are not Postgres SQL yet (AECI-2630), and these specs need only the shape, so they
 * build it here.
 *
 * Nothing is hidden, retired or vetoed. Each spec does that itself.
 */

import {
  connectorEvidencedPairs,
  integrations,
  products,
  productVendors,
  vendors,
} from '../db/schema';
import type { TestDb } from './d1';

const p = (n: number) => `p${String(n).padStart(2, '0')}`;

export async function seedLiveCatalog(t: TestDb): Promise<void> {
  await t.db
    .insert(vendors)
    .values([1, 2, 3].map((n) => ({ id: `v${n}`, slug: `v${n}`, companyName: `V${n}` })));
  await t.db.insert(products).values(
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
      id: p(n),
      slug: p(n),
      name: `P${n}`,
      ...(n >= 7 ? { productRole: 'connector' as const } : {}),
    })),
  );
  await t.db.insert(productVendors).values([
    { productId: p(1), vendorId: 'v1' },
    { productId: p(2), vendorId: 'v1' },
    { productId: p(7), vendorId: 'v1' },
    { productId: p(3), vendorId: 'v2' },
    { productId: p(8), vendorId: 'v2' },
    { productId: p(5), vendorId: 'v3' },
    { productId: p(6), vendorId: 'v3' },
  ]);
  const direct: Array<[number, number, number | null]> = [
    [1, 2, null],
    [1, 3, null],
    [2, 4, 7],
    [3, 5, null],
    [4, 6, 8],
    [5, 6, null],
    [6, 1, null],
    [2, 5, 7],
    [3, 4, null],
  ];
  await t.db.insert(integrations).values(
    direct.map(([s, tg, c], i) => ({
      id: `i${String(i + 1).padStart(2, '0')}`,
      sourceProductId: p(s),
      targetProductId: p(tg),
      poweredByProductId: c === null ? null : p(c),
    })),
  );
  // `e03b` sorts between `e03` and `e04`, so the specs that hide the endpoints of the
  // first and last pair by id leave it live.
  const evidenced: Array<[string, number, number, number]> = [
    ['e01', 7, 1, 4],
    ['e02', 7, 2, 3],
    ['e03', 8, 1, 5],
    ['e03b', 8, 2, 5],
    ['e04', 8, 3, 6],
    ['e05', 7, 4, 6],
    ['e06', 8, 2, 6],
  ];
  await t.db.insert(connectorEvidencedPairs).values(
    evidenced.map(([id, c, a, b]) => ({
      id,
      connectorProductId: p(c),
      productAId: p(a),
      productBId: p(b),
    })),
  );
}
