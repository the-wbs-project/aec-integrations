/**
 * AECI-2635: the weekly query-cost watch on Postgres (`lib/query-cost.ts`).
 *
 * Two real servers. The app test database has no `pg_stat_statements`, which is the
 * absent-extension path. A throwaway server with the library preloaded proves the read
 * against the real view. The window and budget rules are pure and run on fixtures.
 */
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppPgClient, drizzleOver, type Db } from '../db/pg-client';
import { makeTestDb, type TestDb } from '../test/d1';
import { startScriptPg, type ScriptPgServer } from '../test/script-pg-server';
import {
  allowlistEntryFor,
  evaluateQueryCost,
  parseSnapshot,
  QUERY_BLOCK_BUDGET,
  QUERY_BUDGET_MIN_CALLS,
  queryForLog,
  readQueryStats,
  readSnapshot,
  snapshotFor,
  UNREADABLE_QUERY_TEXT,
  weekFrom,
  writeSnapshot,
  type QueryCostSnapshot,
  type QueryStatsRead,
  type StatementCounters,
} from './query-cost';

const NOW = '2026-12-21T02:30:00.000Z';
const WEEK_AGO = '2026-12-14T02:30:00.000Z';

function stmt(id: string, query: string, calls: number, blocks: number): StatementCounters {
  return { id, query, calls, blocks, rows: calls, totalMs: calls };
}

function read(statements: StatementCounters[], statsReset: string | null = null): QueryStatsRead {
  return {
    statements,
    totalBlocks: statements.reduce((t, s) => t + s.blocks, 0),
    totalCalls: statements.reduce((t, s) => t + s.calls, 0),
    statsReset,
  };
}

describe('readQueryStats without the extension', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
  });

  it('reports pg_stat_statements_unavailable and does not throw', async () => {
    expect(await readQueryStats(t.db)).toEqual({
      ok: false,
      message: 'pg_stat_statements_unavailable',
    });
  });

  it('round-trips the snapshot through stats_cache, and overwrites it', async () => {
    expect(await readSnapshot(t.db)).toBeNull();
    const first: QueryCostSnapshot = {
      at: WEEK_AGO,
      statsReset: null,
      totalBlocks: 10,
      blocksPerDay: null,
      statements: { '1': { calls: 2, blocks: 10 } },
    };
    await writeSnapshot(t.db, first);
    expect(await readSnapshot(t.db)).toEqual(first);
    await writeSnapshot(t.db, { ...first, at: NOW, totalBlocks: 20 });
    expect((await readSnapshot(t.db))?.totalBlocks).toBe(20);
  });
});

describe('readQueryStats on a server that preloads pg_stat_statements', () => {
  let server: ScriptPgServer;
  let client: AppPgClient;
  let db: Db;

  beforeAll(async () => {
    server = await startScriptPg({ settings: ['shared_preload_libraries=pg_stat_statements'] });
    await server.createDatabase('qc');
    await server.query('CREATE EXTENSION pg_stat_statements', 'qc');
    client = new AppPgClient(() => new pg.Client({ connectionString: server.url('qc') }));
    db = drizzleOver(client);
    await client.query('CREATE TABLE big (id int PRIMARY KEY, pad text)');
    await client.query(
      `INSERT INTO big SELECT g, repeat('x', 200) FROM generate_series(1, 20000) AS g`,
    );
    // Six full scans, then one primary-key read.
    for (let i = 0; i < 6; i += 1) {
      await client.query('SELECT count(*) FROM big WHERE pad <> $1', ['y']);
    }
    await client.query('SELECT pad FROM big WHERE id = $1', [7]);
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    await server?.stop();
  });

  it('reads this database’s statements, heaviest first, with blocks and calls', async () => {
    const out = await readQueryStats(db);
    if (!out.ok) throw new Error(out.message);
    const scan = out.statements.find((s) => /count\(\*\) from big/i.test(s.query));
    const seek = out.statements.find((s) => /from big where id/i.test(s.query));
    expect(scan?.calls).toBe(6);
    // 20,000 rows of 200 bytes is well over 100 pages a scan.
    expect(scan!.blocks / scan!.calls).toBeGreaterThan(100);
    expect(seek?.calls).toBe(1);
    expect(seek!.blocks).toBeLessThan(10);
    expect(out.statements.indexOf(scan!)).toBeLessThan(out.statements.indexOf(seek!));
    expect(out.totalBlocks).toBeGreaterThanOrEqual(scan!.blocks + seek!.blocks);
    expect(out.statsReset).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // The view replaced the constant with a placeholder: no bound value is kept.
    expect(seek!.query).toContain('$1');
  });
});

describe('weekFrom', () => {
  it('subtracts the previous snapshot and reports blocks per day', () => {
    const before = read([stmt('a', 'SELECT 1', 10, 100)]);
    const snap = snapshotFor(before, weekFrom(before, null, WEEK_AGO), WEEK_AGO);
    const now = read([stmt('a', 'SELECT 1', 17, 800), stmt('b', 'SELECT 2', 3, 30)]);
    const week = weekFrom(now, snap, NOW);
    expect(week.sinceReset).toBe(false);
    expect(week.sinceIso).toBe(WEEK_AGO);
    expect(week.blocks).toBe(730);
    expect(week.blocksPerDay).toBeCloseTo(730 / 7);
    expect(week.statements.map((s) => [s.id, s.calls, s.blocks])).toEqual([
      ['a', 7, 700],
      ['b', 3, 30],
    ]);
    expect(week.statements[0]!.avgBlocks).toBe(100);
  });

  it('drops a statement with no calls in the window', () => {
    const before = read([stmt('a', 'SELECT 1', 10, 100)]);
    const snap = snapshotFor(before, weekFrom(before, null, WEEK_AGO), WEEK_AGO);
    expect(weekFrom(before, snap, NOW).statements).toEqual([]);
  });

  it('counts from the reset, with no growth, when the view was reset between runs', () => {
    const before = read([stmt('a', 'SELECT 1', 10, 100)], '2026-12-01T00:00:00.000Z');
    const snap = {
      ...snapshotFor(before, weekFrom(before, null, WEEK_AGO), WEEK_AGO),
      blocksPerDay: 5,
    };
    const after = read([stmt('a', 'SELECT 1', 2, 20)], '2026-12-20T02:30:00.000Z');
    const week = weekFrom(after, snap, NOW);
    expect(week.sinceReset).toBe(true);
    expect(week.sinceIso).toBe('2026-12-20T02:30:00.000Z');
    expect(week.blocks).toBe(20);
    expect(week.blocksPerDay).toBeCloseTo(20);
    expect(week.previousBlocksPerDay).toBeNull();
    expect(evaluateQueryCost(week).growth).toBeNull();
  });

  it('treats a statement whose counters went down as new (evicted, then seen again)', () => {
    const before = read([stmt('a', 'SELECT 1', 10, 100), stmt('b', 'SELECT 2', 50, 500)]);
    const snap = snapshotFor(before, weekFrom(before, null, WEEK_AGO), WEEK_AGO);
    const week = weekFrom(
      read([stmt('a', 'SELECT 1', 4, 40), stmt('b', 'SELECT 2', 60, 1_000)]),
      snap,
      NOW,
    );
    expect(week.statements.find((s) => s.id === 'a')).toMatchObject({ calls: 4, blocks: 40 });
  });

  it('has no rate on a first run with no reset time', () => {
    const week = weekFrom(read([stmt('a', 'SELECT 1', 1, 1)]), null, NOW);
    expect(week.blocksPerDay).toBeNull();
    expect(evaluateQueryCost(week).growth).toBeNull();
  });
});

describe('evaluateQueryCost', () => {
  const heavy = QUERY_BLOCK_BUDGET + 1;
  const weekOf = (statements: StatementCounters[]) =>
    weekFrom(read(statements, WEEK_AGO), null, NOW);

  it('flags a read over the block budget that ran often enough', () => {
    const e = evaluateQueryCost(
      weekOf([
        stmt('x', 'SELECT * FROM "products"', QUERY_BUDGET_MIN_CALLS, heavy * 5),
        stmt('y', 'SELECT * FROM "vendors"', QUERY_BUDGET_MIN_CALLS - 1, heavy * 10),
        stmt('z', 'SELECT * FROM "reviews"', 100, 100 * QUERY_BLOCK_BUDGET),
      ]),
    );
    expect(e.overBudget.map((s) => s.id)).toEqual(['x']);
  });

  it('never flags a write, an allowlisted read, or another role’s unreadable statement', () => {
    const e = evaluateQueryCost(
      weekOf([
        stmt('w', 'UPDATE "products" SET name = $1', 10, heavy * 10),
        stmt('a', 'SELECT count(*) FROM "page_views" WHERE x = $1', 10, heavy * 10),
        stmt('u', UNREADABLE_QUERY_TEXT, 10, heavy * 10),
      ]),
    );
    expect(e.overBudget).toEqual([]);
  });

  it('reports growth as this window’s blocks per day over the last', () => {
    const before = read([stmt('a', 'SELECT 1', 10, 700)]);
    const snap: QueryCostSnapshot = {
      ...snapshotFor(before, weekFrom(before, null, WEEK_AGO), WEEK_AGO),
      blocksPerDay: 100,
    };
    const week = weekFrom(read([stmt('a', 'SELECT 1', 20, 700 + 7 * 160)]), snap, NOW);
    const e = evaluateQueryCost(week);
    expect(e.growth).toBeCloseTo(1.6);
    expect(e.growthOverLimit).toBe(true);
  });

  it('compares per day, so a missed week does not read as growth', () => {
    const before = read([stmt('a', 'SELECT 1', 10, 700)]);
    const snap: QueryCostSnapshot = {
      ...snapshotFor(before, weekFrom(before, null, WEEK_AGO), WEEK_AGO),
      at: '2026-12-07T02:30:00.000Z',
      blocksPerDay: 100,
    };
    const week = weekFrom(read([stmt('a', 'SELECT 1', 20, 700 + 14 * 100)]), snap, NOW);
    expect(evaluateQueryCost(week).growth).toBeCloseTo(1);
  });
});

describe('allowlistEntryFor, parseSnapshot and queryForLog', () => {
  it('matches the whitespace-collapsed, lowercased text', () => {
    expect(allowlistEntryFor('SELECT  *\n FROM "JOB_RUNS"')?.reason).toMatch(/Operator table/);
    expect(allowlistEntryFor('SELECT * FROM "products"')).toBeUndefined();
  });

  it('rejects a snapshot that is not one, and reads one stored as text', () => {
    expect(parseSnapshot(null)).toBeNull();
    expect(parseSnapshot('{not json')).toBeNull();
    expect(parseSnapshot({ at: 'yesterday', totalBlocks: 1, statements: {} })).toBeNull();
    expect(
      parseSnapshot(JSON.stringify({ at: NOW, totalBlocks: 1, statements: {} }))?.totalBlocks,
    ).toBe(1);
  });

  it('strips string literals and cuts long text', () => {
    expect(queryForLog(`SELECT * FROM t WHERE email = 'a@b.co'`)).toBe(
      'SELECT * FROM t WHERE email = ?',
    );
    expect(queryForLog(`SELECT ${'x, '.repeat(300)}1`).endsWith('…')).toBe(true);
  });
});
