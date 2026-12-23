/**
 * AECI-2629: every Postgres migration applies to an empty database through the real
 * runner, on every unit run.
 *
 * The harness template (`pg-global-setup.ts`) applies each `.sql` file in
 * `migrations-pg/` by directory order. Deployed tiers apply them with
 * `scripts/pg-migrate.ts`, which follows `meta/_journal.json` and its ledger instead. This
 * spec runs that runner over the real folder against an empty database on the test
 * server. It fails when a migration does not apply, when a file is missing from the
 * journal (or the journal names a missing file), or when the runner builds a schema that
 * differs from the template every other spec runs on. `docs/migrations.md` §0.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import pg from 'pg';
import { afterAll, describe, expect, it, inject } from 'vitest';

import { pgUrlEnvVar } from '../../scripts/lib/pg-script';
import { main, type Io } from '../../scripts/pg-migrate';
import {
  dbName,
  PG_MIGRATIONS_DIR,
  pgMigrationFiles,
  schemaSignature,
  withAdmin,
  withDatabase,
} from './pg-server';

const DB = dbName(`aeci_mig_${randomUUID().slice(0, 8)}`);
const ARGS = ['--local', '--no-seeds', '--migrations', PG_MIGRATIONS_DIR];

function io(): { io: Io; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    io: {
      log: (l) => lines.push(l),
      error: (l) => lines.push(l),
      sleep: async () => {},
      env: {
        [pgUrlEnvVar('local', 'migrator')]: withDatabase(inject('pgUrl'), DB),
        AECI_PG_LOCALE: process.env.AECI_PG_LOCALE,
      },
      cwd: process.cwd(),
    },
  };
}

afterAll(async () => {
  await withAdmin(inject('pgUrl'), (admin) =>
    admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`),
  );
});

describe('migrations-pg through scripts/pg-migrate.ts on an empty database', () => {
  it('the journal names every migration file, and only those', () => {
    const journal = JSON.parse(
      readFileSync(join(PG_MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string }[] };
    expect(journal.entries.map((e) => `${e.tag}.sql`)).toEqual(pgMigrationFiles());
  });

  it('applies every migration, records each in the ledger, and builds the template schema', async () => {
    const apply = io();
    expect(
      await main([...ARGS, '--create-database', '--apply'], apply.io),
      apply.lines.join('\n'),
    ).toBe(0);

    const client = new pg.Client({ connectionString: withDatabase(inject('pgUrl'), DB) });
    await client.connect();
    try {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations',
      );
      expect(Number(rows[0]!.n)).toBe(pgMigrationFiles().length);
    } finally {
      await client.end();
    }
    expect(await schemaSignature(inject('pgUrl'), DB)).toBe(inject('pgSignature'));

    const check = io();
    expect(await main([...ARGS, '--check'], check.io), check.lines.join('\n')).toBe(0);
    expect(check.lines).toContain('No migrations pending.');
  });
});
