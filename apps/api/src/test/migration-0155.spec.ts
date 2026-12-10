import { describe, expect, it } from 'vitest';

import { makeTestDb, statementsForMigration } from './d1';

/**
 * AECI-2513, phase one: `0155_stop_declaring_crunchbase_url.sql` is a hand-edited no-op.
 * drizzle-kit generated a `DROP COLUMN` for `vendors.crunchbase_url` when `schema.ts`
 * stopped declaring it. It was replaced, because the Worker deployed before this
 * migration still names the column in every SELECT and INSERT it builds
 * (`docs/migrations.md` §3.2). The physical drop is phase two, a later migration.
 *
 * Regenerating the file brings the drop back. This spec fails if it does.
 */
const MIGRATION = '0155_stop_declaring_crunchbase_url.sql';

const withoutComments = (s: string) =>
  s
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim();

describe(`${MIGRATION} — a no-op until the Worker stops naming crunchbase_url`, () => {
  it('carries no DDL and no data change', () => {
    const statements = statementsForMigration(MIGRATION).map(withoutComments);
    expect(statements).toEqual(['SELECT 1;']);
  });

  it('leaves vendors.crunchbase_url in place', async () => {
    const t = await makeTestDb({ upToExclusive: MIGRATION });
    try {
      for (const s of statementsForMigration(MIGRATION)) t.raw.prepare(s).run();
      const columns = t.raw
        .prepare(`SELECT name FROM pragma_table_info('vendors')`)
        .all() as Array<{ name: string }>;
      expect(columns.map((c) => c.name)).toContain('crunchbase_url');
    } finally {
      t.dispose();
    }
  });
});
