import { describe, expect, it } from 'vitest';

import { statementsForMigration } from './d1';

/**
 * AECI-940 — `0157_classification_day_ledger.sql` creates the classification-day ledger
 * `page_view_classification_days` (`DATABASE_SCHEMA.md` §9.7a). This file is the tripwire
 * on the body: one plain `CREATE TABLE`, and no recreate of any existing table
 * (`docs/migrations.md` §0).
 */
const MIGRATION = '0157_classification_day_ledger.sql';

describe(`${MIGRATION} — page_view_classification_days`, () => {
  const statements = statementsForMigration(MIGRATION).map((s) => s.trim());

  it('is one CREATE TABLE of the new table, with no foreign key and no recreate', () => {
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^CREATE TABLE `page_view_classification_days` \(/);
    expect(statements[0]).toContain('PRIMARY KEY(`view_day`, `classifier_version`)');
    expect(statements[0]).not.toMatch(
      /__new_|DROP TABLE|ALTER TABLE|INSERT INTO|PRAGMA|REFERENCES|CHECK/i,
    );
  });
});
