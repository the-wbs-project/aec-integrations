import { describe, expect, it } from 'vitest';

import { migrationFiles, statementsForMigration } from './d1';

/**
 * AECI-1912: `0144_vendor_provenance.sql` adds the durable vendor provenance stores. This
 * file is the tripwire on the body.
 *
 * `products` and `vendors` are the parents of most of the schema, so a drizzle-kit
 * recreate (`__new_…`, `DROP TABLE`) of either would cascade away their children
 * (`docs/migrations.md` §0). The column must stay a bare `ADD COLUMN`, and the new table
 * carries no FK, so a later `vendors` recreate cannot empty it.
 */
const MIGRATION = '0144_vendor_provenance.sql';

const body = () =>
  statementsForMigration(MIGRATION).map((s) =>
    s
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim(),
  );

describe(`${MIGRATION}: one new table and one bare ADD COLUMN`, () => {
  it('creates vendor_logo_uploads with no FK and adds the products column', () => {
    const [create, add, ...rest] = body();
    expect(rest).toEqual([]);
    expect(create).toMatch(/^CREATE TABLE `vendor_logo_uploads`/);
    expect(create).not.toMatch(/REFERENCES/i);
    expect(add).toBe('ALTER TABLE `products` ADD `vendor_authored_hashes` text;');
    for (const s of body()) expect(s).not.toMatch(/__new_|DROP |INSERT INTO|PRAGMA|CHECK/i);
  });

  it('is in the migration set the harness applies', () => {
    expect(migrationFiles()).toContain(MIGRATION);
  });
});
