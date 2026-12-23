import { describe, expect, it } from 'vitest';

import { makeTestDb, statementsForMigration } from './d1';

/**
 * AECI-2516, phase two of AECI-2513: `0158_drop_crunchbase_url.sql` drops
 * `vendors.crunchbase_url`, which `0155` stopped declaring. This file is the tripwire on
 * the body.
 *
 * It must stay one plain `DROP COLUMN`. A recreate of `vendors` runs a `DROP TABLE`,
 * whose implicit DELETE fires `ON DELETE CASCADE` into every child of `vendors`
 * (`docs/migrations.md` §3.3a). The seeded test proves a vendor and its
 * `product_vendors` row survive.
 */
const MIGRATION = '0158_drop_crunchbase_url.sql';
const NOW = '2026-12-15T00:00:00.000Z';

const withoutComments = (s: string) =>
  s
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim();

describe(`${MIGRATION} — one plain DROP COLUMN`, () => {
  it('carries exactly the drop and nothing else', () => {
    const statements = statementsForMigration(MIGRATION).map(withoutComments);
    expect(statements).toEqual(['ALTER TABLE `vendors` DROP COLUMN `crunchbase_url`;']);
    expect(statements[0]).not.toMatch(/__new_|DROP TABLE|CREATE|INSERT INTO|PRAGMA/i);
  });

  it('drops the column and keeps every vendor and child row', async () => {
    const t = await makeTestDb({ upToExclusive: MIGRATION });
    try {
      const run = (sql: string, ...args: unknown[]) => t.raw.prepare(sql).run(...args);
      run(
        `INSERT INTO vendors (id, slug, company_name, crunchbase_url, created_at, updated_at)
         VALUES ('v1', 'v', 'V', 'https://www.crunchbase.com/organization/v', ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ('p1', 'p', 'P', ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO product_vendors (product_id, vendor_id, created_at) VALUES ('p1', 'v1', ?)`,
        NOW,
      );

      const snapshot = () => ({
        vendors: t.raw.prepare(`SELECT id, slug, company_name FROM vendors`).all(),
        children: t.raw.prepare(`SELECT product_id, vendor_id FROM product_vendors`).all(),
      });
      const before = snapshot();

      for (const s of statementsForMigration(MIGRATION)) t.raw.prepare(s).run();

      expect(before.children).toEqual([{ product_id: 'p1', vendor_id: 'v1' }]);
      expect(snapshot()).toEqual(before);
      expect(t.raw.prepare(`PRAGMA foreign_key_check`).all()).toEqual([]);
      const columns = t.raw
        .prepare(`SELECT name FROM pragma_table_info('vendors')`)
        .all() as Array<{ name: string }>;
      expect(columns.map((c) => c.name)).not.toContain('crunchbase_url');
    } finally {
      t.dispose();
    }
  });
});
