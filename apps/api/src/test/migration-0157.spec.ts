import { describe, expect, it } from 'vitest';

import { makeTestDb, statementsForMigration } from './d1';

/**
 * AECI-1533, phase two of AECI-1258: `0157_drop_verified_work_email.sql` drops
 * `reviews.verified_work_email`, which `0096` stopped declaring. This file is the
 * tripwire on the body.
 *
 * It must stay one plain `DROP COLUMN`. `reviews` has two cascade children,
 * `review_responses` and `review_updates`. A recreate runs a `DROP TABLE`, whose
 * implicit DELETE fires both cascades, and `PRAGMA defer_foreign_keys` does not stop it
 * (`docs/migrations.md` §3.3a). The seeded test proves a review, a vendor reply and a
 * reviewer update all survive.
 */
const MIGRATION = '0157_drop_verified_work_email.sql';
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
    expect(statements).toEqual(['ALTER TABLE `reviews` DROP COLUMN `verified_work_email`;']);
    expect(statements[0]).not.toMatch(/__new_|DROP TABLE|CREATE|INSERT INTO|PRAGMA/i);
  });

  it('drops the column and keeps every review, reply and update', async () => {
    const t = await makeTestDb({ upToExclusive: MIGRATION });
    try {
      const run = (sql: string, ...args: unknown[]) => t.raw.prepare(sql).run(...args);
      run(
        `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('v1', 'v', 'V', ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ('p1', 'p', 'P', ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO profiles (id, role, created_at, updated_at) VALUES ('u1', 'reviewer', ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO reviews (id, product_id, reviewer_id, rating_overall, rating_onboarding,
           title, body, status, verified_work_email, created_at, updated_at)
         VALUES ('r1', 'p1', 'u1', 4, 3, 'Title', 'Body', 'approved', 1, ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO review_responses (id, review_id, vendor_id, author_profile_id, body, status,
           created_at, updated_at)
         VALUES ('rr1', 'r1', 'v1', 'u1', 'Reply', 'pending', ?, ?)`,
        NOW,
        NOW,
      );
      run(
        `INSERT INTO review_updates (id, review_id, body, status, created_at, updated_at)
         VALUES ('ru1', 'r1', 'Update', 'pending', ?, ?)`,
        NOW,
        NOW,
      );

      const snapshot = () => ({
        reviews: t.raw
          .prepare(`SELECT id, product_id, reviewer_id, rating_overall, status FROM reviews`)
          .all(),
        replies: t.raw.prepare(`SELECT id, review_id FROM review_responses`).all(),
        updates: t.raw.prepare(`SELECT id, review_id FROM review_updates`).all(),
      });
      const before = snapshot();

      for (const s of statementsForMigration(MIGRATION)) t.raw.prepare(s).run();

      expect(before.replies).toEqual([{ id: 'rr1', review_id: 'r1' }]);
      expect(before.updates).toEqual([{ id: 'ru1', review_id: 'r1' }]);
      expect(snapshot()).toEqual(before);
      expect(t.raw.prepare(`PRAGMA foreign_key_check`).all()).toEqual([]);
      const columns = t.raw
        .prepare(`SELECT name FROM pragma_table_info('reviews')`)
        .all() as Array<{ name: string }>;
      expect(columns.map((c) => c.name)).not.toContain('verified_work_email');
    } finally {
      t.dispose();
    }
  });
});
