import { describe, expect, it } from 'vitest';

import { statementsForMigration } from './d1';

/**
 * AECI-2449 — `0151_integration_move_requests.sql`, the `integration_move_requests`
 * table (`docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8, `DATABASE_SCHEMA.md` §8.1f). This
 * file is the tripwire on the generated body.
 *
 * The migration must stay purely additive: one `CREATE TABLE` and its four indexes. A
 * drizzle-kit table recreate on D1 fires `ON DELETE CASCADE` on the dropped table's
 * children (`docs/migrations.md` §0).
 */
const MIGRATION = '0151_integration_move_requests.sql';

describe(`${MIGRATION} — additive, not a recreate`, () => {
  const statements = statementsForMigration(MIGRATION).map((s) =>
    s
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .trim(),
  );

  it('carries exactly the CREATE TABLE and its four CREATE INDEX statements', () => {
    expect(statements).toHaveLength(5);
    expect(statements[0]).toMatch(/^CREATE TABLE `integration_move_requests`/);
    expect(statements[1]).toMatch(
      /^CREATE UNIQUE INDEX `integration_move_requests_open_key` ON `integration_move_requests` \(`vendor_id`,`integration_id`\) WHERE "status" = 'open'/,
    );
    for (const s of statements.slice(2))
      expect(s).toMatch(/^CREATE INDEX `integration_move_requests_/);
    for (const s of statements) {
      expect(s).not.toMatch(/__new_/);
      expect(s).not.toMatch(/DROP TABLE/i);
      expect(s).not.toMatch(/ALTER TABLE/i);
      expect(s).not.toMatch(/INSERT INTO/i);
    }
  });

  it('has no CHECK and no foreign key on integration_id, only SET NULL keys', () => {
    expect(statements[0]).not.toMatch(/CHECK/i);
    expect(statements[0]).not.toMatch(/FOREIGN KEY \(`integration_id`\)/);
    expect(statements[0]).not.toMatch(/ON DELETE cascade/i);
    expect(statements[0].match(/ON DELETE set null/gi)).toHaveLength(3);
  });
});
