import { describe, expect, it } from 'vitest';

import { orderByTextThenId } from './collation';
import { makePgDb } from '../test/pg';

describe('orderByTextThenId', () => {
  it('emits a case-folded sort followed by an id tiebreaker', () => {
    // Guards: AECI-825 plus AECI-99. Folding without a unique trailing term lets
    // a paginated list drop or duplicate a row, so the two must ship together.
    // NULLS FIRST states SQLite's old order, as the API's `textAsc` does (AECI-2610).
    expect(orderByTextThenId('p.name', 'p.id')).toBe(
      'ORDER BY lower(p.name) ASC NULLS FIRST, p.id ASC',
    );
  });

  it('actually reorders the catalog the way AECI-825 requires', async () => {
    // Guards: the mirror against the real engine, not just the string. In byte
    // order `ADP` beats `Access` on D vs c, and eSUB / iSqFt / openBIM sort after
    // Zoho. Every name is ASCII, so the result is the same under either database
    // locale ADR 0065 keeps open.
    const t = await makePgDb();
    const names = ['ADP Workforce Now', 'Access Coins Evo', 'eSUB', 'iSqFt', 'openBIM', 'Zoho'];
    for (const [i, name] of names.entries()) {
      await t.run(
        `INSERT INTO products (id, slug, name, created_at, updated_at)
         VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        `p-${i}`,
        `slug-${i}`,
        name,
      );
    }

    const bytes = await t.all<{ name: string }>(
      `SELECT name FROM products ORDER BY name ASC, id ASC`,
    );
    expect(bytes.map((r) => r.name)).toEqual([
      'ADP Workforce Now',
      'Access Coins Evo',
      'Zoho',
      'eSUB',
      'iSqFt',
      'openBIM',
    ]);

    const folded = await t.all<{ name: string }>(
      `SELECT name FROM products ${orderByTextThenId('name', 'id')}`,
    );
    expect(folded.map((r) => r.name)).toEqual([
      'Access Coins Evo',
      'ADP Workforce Now',
      'eSUB',
      'iSqFt',
      'openBIM',
      'Zoho',
    ]);
    await t.dispose();
  });
});
