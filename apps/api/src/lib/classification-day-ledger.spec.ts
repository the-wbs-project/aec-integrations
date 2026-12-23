/**
 * The classification-day ledger (AECI-940, `DATABASE_SCHEMA.md` §9.7a): the ledger read
 * behind `latestVersionPerDay` must give exactly what the old full scan of
 * `page_view_classifications` gave, after every way the classifications change.
 *
 *  - the nightly run, a same-version re-run, and a run with more rows than one chunk;
 *  - a re-classification at a new version of a day classified before the ledger existed;
 *  - the AECI-1444 history backfill, which classifies one past day per run;
 *  - a day classified before the ledger existed and not touched since (the fallback);
 *  - the one-time ops backfill under `scripts/ops/2026-12-classification-day-ledger-backfill/`.
 *
 * The 400-day prune's half is in `retention-prune.spec.ts`.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { count } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pageViews } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV } from '../test/helpers';
import { wrappedFactory } from '../test/racing-factory';
import {
  automationClassFilterForWindow,
  latestVersionPerDay,
  scanLatestVersionPerDay,
} from './admin-classification';
import { CLASSIFICATION_ROWS_PER_STATEMENT, classifyDay } from './traffic-classification-writer';
import { TRAFFIC_CLASSIFIER_VERSION } from './traffic-classifier';
import { loadPulledRows, PULL_COLUMNS, type PulledPageView } from './traffic-shadow';

const V = TRAFFIC_CLASSIFIER_VERSION;
const D0 = '2026-09-30';
const DAY = '2026-10-01';
const D2 = '2026-10-02';
const NOW = new Date('2026-10-02T00:45:00.000Z');

const OPS_DIR = join(process.cwd(), '../../scripts/ops/2026-12-classification-day-ledger-backfill');
const opsSql = (file: string) => readFileSync(join(OPS_DIR, file), 'utf8');

function pulled(id: number, createdAt: string): PulledPageView {
  const base = Object.fromEntries(PULL_COLUMNS.map((c) => [c, null])) as PulledPageView;
  return {
    ...base,
    id,
    created_at: createdAt,
    path: '/products/:slug',
    concrete_path: `/products/p${id}`,
    navigation: 'arrival',
    writer_provenance: 'ssr-arrival',
    client_verdict: 'browser',
    is_bot: 0,
    is_operator: 0,
    cf_asn: 7713,
    tls_version: 'TLSv1.3',
    referrer_source: 'Direct',
    user_agent_hash: `ua-${id % 7}`,
  };
}

/** `n` views on each day, ids from `firstId`. */
function viewsOn(days: string[], n: number, firstId = 1): PulledPageView[] {
  let id = firstId;
  return days.flatMap((day) =>
    Array.from({ length: n }, (_, i) =>
      pulled(id++, `${day}T${String(8 + (i % 12)).padStart(2, '0')}:00:00.000Z`),
    ),
  );
}

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => {
  vi.restoreAllMocks();
  t.dispose();
});

/** Classification rows written straight into the table, as a run before 0160 left them. */
async function preLedgerRows(
  day: string,
  version: string,
  evaluatedAt: string,
  cls = 'unresolved',
) {
  await t.run(
    `INSERT INTO page_view_classifications
         (page_view_id, class, reason_codes, classifier_version, evaluated_at,
          evidence_from, evidence_to, view_day, created_at)
       SELECT id, ?, '["no_corroboration"]', ?, ?, 'a', 'b', ?, ?
         FROM page_views WHERE substr(created_at, 1, 10) = ?`,
    cls,
    version,
    evaluatedAt,
    day,
    evaluatedAt,
    day,
  );
}

const ledger = async () =>
  (await t.all(`SELECT view_day, classifier_version, last_evaluated_at
         FROM page_view_classification_days ORDER BY view_day, classifier_version`)) as {
    view_day: string;
    classifier_version: string;
    last_evaluated_at: string;
  }[];

/** The ledger read equals the scan, day versions and version order both. */
async function expectParity(from: string, to: string) {
  const viaLedger = await latestVersionPerDay(t.db, from, to);
  const viaScan = await scanLatestVersionPerDay(t.db, from, to);
  expect(Object.fromEntries(viaLedger.perDay)).toEqual(Object.fromEntries(viaScan.perDay));
  expect(viaLedger.ordered).toEqual(viaScan.ordered);
  return viaLedger;
}

describe('the ledger the writer keeps', () => {
  it('writes one row per (day, version) in the nightly run, at the run time', async () => {
    await loadPulledRows(t.db, viewsOn([DAY], 5), []);
    await classifyDay(t.db, DAY, NOW);
    expect(await ledger()).toEqual([
      { view_day: DAY, classifier_version: V, last_evaluated_at: NOW.toISOString() },
    ]);
    const read = await expectParity(D0, D2);
    expect(Object.fromEntries(read.perDay)).toEqual({ [DAY]: V });
  });

  it('a same-version re-run inserts nothing and moves nothing, as the scan saw it', async () => {
    await loadPulledRows(t.db, viewsOn([DAY], 5), []);
    await classifyDay(t.db, DAY, NOW);
    await classifyDay(t.db, DAY, new Date('2026-10-02T06:00:00.000Z'));
    expect(await ledger()).toEqual([
      { view_day: DAY, classifier_version: V, last_evaluated_at: NOW.toISOString() },
    ]);
    await expectParity(DAY, DAY);
  });

  it('describes every chunk of a day larger than one statement', async () => {
    const n = CLASSIFICATION_ROWS_PER_STATEMENT * 2 + 7;
    await loadPulledRows(t.db, viewsOn([DAY], n), []);
    const result = await classifyDay(t.db, DAY, NOW);
    expect(result.rowsWritten).toBe(n);
    expect(await ledger()).toHaveLength(1);
    await expectParity(DAY, DAY);
  });

  it('a run that fails partway leaves its committed chunks with the ledger rows that describe them', async () => {
    const n = CLASSIFICATION_ROWS_PER_STATEMENT * 2 + 7;
    await loadPulledRows(t.db, viewsOn([DAY], n), []);
    // An older version on the same day, from before the ledger, so the first batch's
    // refresh has something to re-derive too.
    await preLedgerRows(DAY, 'tc-old', '2026-10-01T23:00:00.000Z');
    // The third batch fails, as a database error on the third chunk would.
    const failing = wrappedFactory(t.factory, (attempt, run) =>
      attempt === 3
        ? Promise.reject(new Error('D1_ERROR: simulated failure on the third chunk'))
        : run(),
    )(TEST_ENV).db;

    await expect(classifyDay(failing, DAY, NOW)).rejects.toThrow(/third chunk/);

    const stored = (await t.get(
      `SELECT count(*) AS n FROM page_view_classifications WHERE classifier_version = ?`,
      V,
    )) as { n: number };
    expect(stored.n).toBe(CLASSIFICATION_ROWS_PER_STATEMENT * 2);
    const scan =
      await t.all(`SELECT view_day, classifier_version, max(evaluated_at) AS last_evaluated_at
           FROM page_view_classifications
          GROUP BY view_day, classifier_version ORDER BY view_day, classifier_version`);
    expect(await ledger()).toEqual(scan);
    expect(await ledger()).toHaveLength(2);
    await expectParity(DAY, DAY);

    // The queue's retry finishes the day, and the ledger still equals the scan.
    await classifyDay(t.db, DAY, NOW);
    expect(await ledger()).toHaveLength(2);
    await expectParity(DAY, DAY);
  });

  it('a new version over a day classified before the ledger keeps both versions', async () => {
    await loadPulledRows(t.db, viewsOn([DAY], 4), []);
    await preLedgerRows(DAY, 'tc-old', '2026-10-02T00:45:00.000Z');
    const reclassifiedAt = new Date('2026-12-01T09:00:00.000Z');
    await classifyDay(t.db, DAY, reclassifiedAt);
    expect(await ledger()).toEqual([
      { view_day: DAY, classifier_version: V, last_evaluated_at: reclassifiedAt.toISOString() },
      {
        view_day: DAY,
        classifier_version: 'tc-old',
        last_evaluated_at: '2026-10-02T00:45:00.000Z',
      },
    ]);
    const read = await expectParity(DAY, DAY);
    expect(read.perDay.get(DAY)).toBe(V);
  });

  it('the AECI-1444 backfill chain, one day per run, leaves the ledger equal to the scan', async () => {
    const days = ['2026-09-28', '2026-09-29', D0, DAY];
    await loadPulledRows(t.db, viewsOn(days, 3), []);
    // The two older days were first classified on an older version, before the ledger.
    await preLedgerRows('2026-09-28', 'tc-old', '2026-09-29T00:45:00.000Z');
    await preLedgerRows('2026-09-29', 'tc-old', '2026-09-30T00:45:00.000Z');
    let at = Date.parse('2026-12-01T09:00:00.000Z');
    for (const day of days) {
      await classifyDay(t.db, day, new Date(at));
      at += 60_000;
    }
    expect(await ledger()).toHaveLength(days.length + 2);
    const read = await expectParity('2026-09-27', D2);
    expect([...read.perDay.values()]).toEqual(days.map(() => V));
  });
});

describe('the fallback before the ops backfill runs', () => {
  it('reads a classified day with no ledger row as classified, never as unclassified', async () => {
    await loadPulledRows(t.db, viewsOn([DAY], 3), []);
    await preLedgerRows(DAY, 'tc-old', '2026-10-02T00:45:00.000Z', 'identified_automation');
    expect(await ledger()).toEqual([]);

    const read = await expectParity(D0, D2);
    expect(Object.fromEntries(read.perDay)).toEqual({ [DAY]: 'tc-old' });

    // And the class filter therefore drops the day's automation.
    const f = await automationClassFilterForWindow(t.db, D0, D2);
    expect(f.unclassifiedDays).toEqual([D0, D2]);
    const [kept] = await t.db.select({ n: count() }).from(pageViews).where(f.predicate);
    expect(kept?.n).toBe(0);
  });

  it('mixes ledger days, pre-ledger days and unclassified days in one window', async () => {
    await loadPulledRows(t.db, viewsOn([D0, DAY], 3), []);
    await preLedgerRows(D0, 'tc-old', '2026-10-01T00:45:00.000Z');
    await classifyDay(t.db, DAY, NOW);
    const read = await expectParity('2026-09-29', D2);
    expect(Object.fromEntries(read.perDay)).toEqual({ [D0]: 'tc-old', [DAY]: V });
    const f = await automationClassFilterForWindow(t.db, '2026-09-29', D2);
    expect(f.unclassifiedDays).toEqual(['2026-09-29', D2]);
    expect(f.versionSeam).toEqual({ from_version: 'tc-old', to_version: V, changed_on: DAY });
  });
});

// AECI-2624: skipped on the Postgres flip draft. The backfill's SQL is D1 SQL (`date(…)`
// and other SQLite functions) and its run.sh calls `wrangler d1`. AECI-2636 decides
// whether the D1 ops scripts are ported or marked historical; un-skip if ported.
describe.skip('the one-time ops backfill (scripts/ops/2026-12-classification-day-ledger-backfill)', () => {
  /** Run backfill.sql until remaining.sql reads 0, as run.sh does. */
  async function runBackfill(): Promise<number> {
    let chunks = 0;
    for (;;) {
      const { more } = (await t.get(opsSql('remaining.sql'))) as { more: number };
      if (more === 0) return chunks;
      await t.exec(opsSql('backfill.sql'));
      chunks += 1;
      if (chunks > 20) throw new Error('backfill did not converge');
    }
  }

  /** `count` consecutive UTC days ending yesterday, real clock, so check.sql's window holds them. */
  function recentDays(count: number): string[] {
    const today = Date.parse(new Date().toISOString().slice(0, 10));
    return Array.from({ length: count }, (_, i) =>
      new Date(today - (count - i) * 86_400_000).toISOString().slice(0, 10),
    );
  }

  it('fills every pre-ledger day, 7 days a chunk, to exactly the scan', async () => {
    const days = recentDays(16);
    await loadPulledRows(t.db, viewsOn(days, 2), []);
    for (const [i, day] of days.entries()) {
      await preLedgerRows(day, 'tc-old', `${day}T23:00:00.000Z`);
      // Every other day was re-classified on a newer version, later.
      if (i % 2 === 0) await preLedgerRows(day, 'tc-new', `${days.at(-1)}T23:30:00.000Z`);
    }
    // A gap day with no classification at all.
    await t.run(`DELETE FROM page_view_classifications WHERE view_day = ?`, days[5]);

    expect(await t.get(opsSql('projection.sql'))).toEqual({
      days_to_backfill: 15,
      classified_days: 15,
      ledger_rows: 0,
    });
    expect(await runBackfill()).toBe(3);
    expect(await t.get(opsSql('projection.sql'))).toEqual({
      days_to_backfill: 0,
      classified_days: 15,
      ledger_rows: 15 + 8,
    });
    await expectParity(days[0]!, days.at(-1)!);
    expect(await t.all(opsSql('check.sql'))).toEqual([]);

    // A re-run writes nothing.
    const before = await ledger();
    expect(await runBackfill()).toBe(0);
    await t.exec(opsSql('backfill.sql'));
    expect(await ledger()).toEqual(before);
  });

  it('skips a day the writer already holds, and check.sql reports a ledger that drifts', async () => {
    const days = recentDays(3);
    await loadPulledRows(t.db, viewsOn(days, 2), []);
    for (const day of days) await preLedgerRows(day, 'tc-old', `${day}T23:00:00.000Z`);
    await t.run(
      `INSERT INTO page_view_classification_days VALUES (?, 'tc-old', ?)`,
      days[1],
      `${days[1]}T23:00:00.000Z`,
    );

    expect(await runBackfill()).toBe(1);
    expect(await ledger()).toHaveLength(3);
    expect(await t.all(opsSql('check.sql'))).toEqual([]);

    await t.run(
      `UPDATE page_view_classification_days SET last_evaluated_at = 'x' WHERE view_day = ?`,
      days[2],
    );
    expect(
      ((await t.all(opsSql('check.sql'))) as { problem: string }[]).map((r) => r.problem),
    ).toEqual(['ledger_missing_or_differs']);
  });
});
