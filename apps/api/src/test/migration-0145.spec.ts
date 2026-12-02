import { describe, expect, it } from 'vitest';

import { makeTestDb, migrationFiles, statementsForMigration } from './d1';

/**
 * AECI-2269: `0145_page_views_dedupe_full_drop.sql` is the contract half of AECI-2261's
 * expand/contract (`docs/migrations.md` §3.2). It drops the full unique
 * `page_views_dedupe_key_idx` and leaves the partial one from 0142.
 *
 * The partial index must still do the full index's job. The ingest insert uses an
 * untargeted `ON CONFLICT DO NOTHING` (`lib/page-view-ingest.ts`), and the dedupe probe
 * reads `dedupe_key IN (...)`. Both must back onto the partial index. A targeted
 * `ON CONFLICT (dedupe_key)`, the shape before AECI-2261, now fails. That is the
 * rollback hazard the migration header names.
 */
const MIGRATION = '0145_page_views_dedupe_full_drop.sql';
const NOW = '2026-12-02T10:00:00.000Z';

const body = () =>
  statementsForMigration(MIGRATION).map((s) =>
    s
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim(),
  );

const insert = (key: string | null, conflict: string) =>
  `INSERT INTO page_views (path, writer_provenance, created_at, dedupe_key)
   VALUES ('/', 'ssr-arrival', '${NOW}', ${key === null ? 'NULL' : `'${key}'`}) ${conflict}`;

describe(`${MIGRATION}: one DROP INDEX`, () => {
  it('drops the full dedupe index and nothing else', () => {
    expect(body()).toEqual(['DROP INDEX `page_views_dedupe_key_idx`;']);
  });

  it('is in the migration set the harness applies', () => {
    expect(migrationFiles()).toContain(MIGRATION);
  });

  it('leaves only the partial dedupe index, and it still dedupes', async () => {
    const t = await makeTestDb();
    try {
      const indexes = t.raw
        .prepare(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'index' AND tbl_name = 'page_views' AND name LIKE '%dedupe%'`,
        )
        .all() as { name: string; sql: string }[];
      expect(indexes.map((i) => i.name)).toEqual(['page_views_dedupe_key_partial_idx']);
      expect(indexes[0]!.sql).toMatch(/UNIQUE INDEX[\s\S]*WHERE "dedupe_key" IS NOT NULL/i);

      // The ingest shape: an untargeted DO NOTHING backs onto the partial index.
      t.raw.prepare(insert('k1', 'ON CONFLICT DO NOTHING')).run();
      t.raw.prepare(insert('k1', 'ON CONFLICT DO NOTHING')).run();
      // Keyless bot and privacy rows never collide.
      t.raw.prepare(insert(null, 'ON CONFLICT DO NOTHING')).run();
      t.raw.prepare(insert(null, 'ON CONFLICT DO NOTHING')).run();
      const counts = t.raw
        .prepare(
          `SELECT count(*) AS total, count(dedupe_key) AS keyed FROM page_views
           WHERE created_at = ?`,
        )
        .get(NOW) as { total: number; keyed: number };
      expect(counts).toEqual({ total: 3, keyed: 1 });

      // The dedupe probe still searches the index instead of scanning the table.
      const plan = t.raw
        .prepare(`EXPLAIN QUERY PLAN SELECT dedupe_key FROM page_views WHERE dedupe_key IN (?, ?)`)
        .all('k1', 'k2') as { detail: string }[];
      expect(plan.map((p) => p.detail).join(' ')).toMatch(
        /SEARCH page_views USING COVERING INDEX page_views_dedupe_key_partial_idx/,
      );

      // The pre-AECI-2261 shape no longer has a conflict target. Never roll back past it.
      expect(() =>
        t.raw.prepare(insert('k2', 'ON CONFLICT (dedupe_key) DO NOTHING')).run(),
      ).toThrow(/ON CONFLICT clause does not match/);
    } finally {
      t.dispose();
    }
  });
});
