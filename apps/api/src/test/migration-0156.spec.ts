import { describe, expect, it } from 'vitest';

import { makeTestDb, statementsForMigration } from './d1';

/**
 * AECI-1660, phase two of AECI-533: `0156_drop_review_app_curation_columns.sql` drops
 * the 16 review-app curation columns `0111` stopped declaring. This file is the
 * tripwire on the body.
 *
 * It must stay sixteen plain `DROP COLUMN`s. A recreate of `products` or `vendors` runs
 * a `DROP TABLE`, whose implicit DELETE fires `ON DELETE CASCADE` into every child.
 * `PRAGMA defer_foreign_keys` does not stop that (`docs/migrations.md` §3.3a). The
 * seeded test proves a product, a vendor and the `product_vendors` row that cascades
 * from both survive.
 */
const MIGRATION = '0156_drop_review_app_curation_columns.sql';
const NOW = '2026-12-15T00:00:00.000Z';

const DROPPED: Record<'products' | 'vendors', readonly string[]> = {
  products: [
    'tool_integration_check_notes',
    'research_notes',
    'priority_score',
    'score_computed_at',
    'search_volume_monthly',
    'search_checked_at',
    'reddit_mentions_24mo',
    'reddit_checked_at',
    'admin_notes',
  ],
  vendors: [
    'source_url',
    'admin_notes',
    'vqs_credibility',
    'vqs_momentum',
    'vqs_fit',
    'vqs_total',
    'vqs_computed_at',
  ],
};

// Each carries a CHECK or an index. Dropping one would force a `products` recreate.
const KEPT = ['research_status', 'priority_tier', 'google_trends_index'];

const withoutComments = (s: string) =>
  s
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim();

describe(`${MIGRATION} — sixteen plain DROP COLUMNs`, () => {
  it('carries exactly the drops and nothing else', () => {
    const statements = statementsForMigration(MIGRATION).map(withoutComments);
    const expected = (['products', 'vendors'] as const).flatMap((table) =>
      DROPPED[table].map((column) => `ALTER TABLE \`${table}\` DROP COLUMN \`${column}\`;`),
    );
    expect(statements).toEqual(expected);
    for (const s of statements)
      expect(s).not.toMatch(/__new_|DROP TABLE|CREATE|INSERT INTO|PRAGMA/i);
  });

  it('drops the columns and keeps every product, vendor and child row', async () => {
    const t = await makeTestDb({ upToExclusive: MIGRATION });
    try {
      const run = (sql: string, ...args: unknown[]) => t.raw.prepare(sql).run(...args);
      run(
        `INSERT INTO products (id, slug, name, research_notes, priority_score, admin_notes,
           research_status, priority_tier, google_trends_index, created_at, updated_at)
         VALUES ('p1', 'p', 'P', 'internal', 7.5, 'note', 'done', 'tier_2', 55, ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO vendors (id, slug, company_name, source_url, admin_notes, vqs_total,
           created_at, updated_at)
         VALUES ('v1', 'v', 'V', 'https://source.example', 'note', 80, ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO product_vendors (product_id, vendor_id, created_at) VALUES ('p1', 'v1', ?)`,
        NOW,
      );

      const snapshot = () => ({
        products: t.raw
          .prepare(
            `SELECT id, slug, research_status, priority_tier, google_trends_index FROM products`,
          )
          .all(),
        vendors: t.raw.prepare(`SELECT id, slug, company_name FROM vendors`).all(),
        children: t.raw.prepare(`SELECT product_id, vendor_id FROM product_vendors`).all(),
      });
      const before = snapshot();

      for (const s of statementsForMigration(MIGRATION)) t.raw.prepare(s).run();

      expect(before.children).toEqual([{ product_id: 'p1', vendor_id: 'v1' }]);
      expect(snapshot()).toEqual(before);
      expect(t.raw.prepare(`PRAGMA foreign_key_check`).all()).toEqual([]);
      for (const table of ['products', 'vendors'] as const) {
        const names = (
          t.raw.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{
            name: string;
          }>
        ).map((c) => c.name);
        for (const column of DROPPED[table])
          expect(names, `${table}.${column}`).not.toContain(column);
        if (table === 'products') for (const column of KEPT) expect(names).toContain(column);
      }
    } finally {
      t.dispose();
    }
  });
});
