/**
 * The Google per-page pull's health (AECI-936): the re-pull command, the alert reason,
 * the ledger read, the gaps, and the three data-quality checks. Chris ruled on
 * 2026-12-16 that delete-and-replace stands only if a failure is never silent and a
 * hole can be fixed with one action, so each check is tested firing, not just passing.
 */

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { jobRuns, searchConsolePulls, searchConsoleWindowPulls } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { shiftDay } from './admin-analytics';
import {
  checkSearchConsoleGaps,
  checkSearchConsolePullMissed,
  checkSearchConsoleStale,
  dayRanges,
  lastScheduledSearchConsoleRun,
  nextScheduledSearchConsoleRun,
  readSearchConsoleLedger,
  searchConsoleGaps,
  searchConsolePagesAlertReason,
  searchConsolePullEnabled,
  searchConsoleRepullCommand,
  searchConsoleRunCounts,
  repullCommandInReason,
} from './search-console-health';
import type { SearchConsolePagesChunkResult } from './search-console-pages';
import { SEARCH_CONSOLE_CANONICAL_HOST } from './search-console-url-entity';

// Wednesday. Pacific day 2026-12-16, so the weekly range is 2026-11-30 to 2026-12-13.
const NOW = new Date('2026-12-16T12:00:00.000Z');
const FLOOR = '2026-07-05';
const WEEKLY_END = '2026-12-13';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

async function pullDays(from: string, through: string, fetchedAt = '2026-12-14T22:05:00.000Z') {
  const values = [];
  for (let d = from; d <= through; d = shiftDay(d, 1)) {
    values.push({
      engine: 'google' as const,
      host: SEARCH_CONSOLE_CANONICAL_HOST,
      day: d,
      rows: 3,
      truncated: false,
      fetchedAt,
      source: 'weekly' as const,
    });
  }
  for (let i = 0; i < values.length; i += 10) {
    await t.db.insert(searchConsolePulls).values(values.slice(i, i + 10));
  }
}

async function pullWindow(end: string) {
  await t.db.insert(searchConsoleWindowPulls).values({
    engine: 'google',
    host: SEARCH_CONSOLE_CANONICAL_HOST,
    windowEnd: end,
    windowStart: shiftDay(end, -27),
    rows: 4,
    truncated: false,
    fetchedAt: '2026-12-14T22:05:00.000Z',
    source: 'weekly',
  });
}

async function pullAllWindowsThrough(through: string) {
  const state = await readSearchConsoleLedger(t.db, NOW);
  for (const w of state.windows) if (w.windowEnd <= through) await pullWindow(w.windowEnd);
}

const chunk = (over: Partial<SearchConsolePagesChunkResult> = {}): SearchConsolePagesChunkResult =>
  ({
    outcome: 'ok',
    phase: 'weekly',
    weekly: { start: '2026-11-30', end: WEEKLY_END },
    floor: FLOOR,
    calls: 1,
    days: {
      asked: 0,
      ledgered: 0,
      empty: 0,
      notFinal: 0,
      failed: 0,
      truncated: 0,
      deferred: 0,
      emptied: 0,
    },
    windows: { asked: 0, written: 0, empty: 0, failed: 0, truncated: 0, deferred: 0, emptied: 0 },
    rows: { daily: 0, queryWindows: 0, pulls: 0, windowPulls: 0 },
    failures: [],
    next: null,
    ...over,
  }) as SearchConsolePagesChunkResult;

describe('searchConsoleRepullCommand', () => {
  it('prints a paste-ready production command for days, windows, or all', () => {
    expect(
      searchConsoleRepullCommand({ days: { from: '2026-09-01', through: '2026-09-03' } }),
    ).toBe(
      'pnpm --filter @aeci/api ops:search-console-repull -- --env production --from 2026-09-01 --through 2026-09-03 --apply --allow-production',
    );
    expect(
      searchConsoleRepullCommand({ windows: { from: '2026-08-01', through: '2026-08-08' } }),
    ).toContain('--window-from 2026-08-01 --window-through 2026-08-08');
    expect(searchConsoleRepullCommand({ all: true })).toBe(
      'pnpm --filter @aeci/api ops:search-console-repull -- --env production --all --apply --allow-production',
    );
  });

  it('never holds a placeholder or a comment', () => {
    const cmd = searchConsoleRepullCommand({ days: { from: '2026-09-01', through: '2026-09-01' } });
    expect(cmd).not.toMatch(/[<>#$]/);
  });
});

describe('dayRanges', () => {
  it('groups consecutive days into runs', () => {
    expect(dayRanges(['2026-09-03', '2026-09-01', '2026-09-02', '2026-09-05'])).toEqual([
      { from: '2026-09-01', through: '2026-09-03' },
      { from: '2026-09-05', through: '2026-09-05' },
    ]);
  });
});

describe('searchConsolePagesAlertReason', () => {
  it('is null for a clean run', () => {
    expect(searchConsolePagesAlertReason([chunk()])).toBeNull();
  });

  it('names the failing days and windows and the command that pulls them again', () => {
    const reason = searchConsolePagesAlertReason([
      chunk({
        outcome: 'partial',
        reason: 'search_console_transient',
        failures: [
          { kind: 'day', key: '2026-12-08', outcome: 'transient', message: 'http_503' },
          { kind: 'day', key: '2026-12-02', outcome: 'emptied', message: 'zero rows' },
          { kind: 'window', key: '2026-12-12', outcome: 'quota', message: 'http_429' },
        ],
      } as Partial<SearchConsolePagesChunkResult>),
    ]);
    expect(reason).toContain('day 2026-12-02, day 2026-12-08, window 2026-12-12');
    expect(reason).toContain('day=emptied');
    expect(reason).toContain(
      '--from 2026-12-02 --through 2026-12-08 --window-from 2026-12-12 --window-through 2026-12-12',
    );
    expect(reason).toContain('Re-pull Search Console days or windows');
  });

  it('falls back to the weekly range when no day or window is named', () => {
    const reason = searchConsolePagesAlertReason([
      chunk({
        outcome: 'partial',
        reason: 'final_days_failed',
      } as Partial<SearchConsolePagesChunkResult>),
    ]);
    expect(reason).toContain('final_days_failed');
    expect(reason).toContain('No day or window is named.');
    expect(reason).toContain('--from 2026-11-30 --through 2026-12-13');
  });

  it('fires on a capped chain or a failed enqueue even when every chunk was clean', () => {
    expect(searchConsolePagesAlertReason([chunk()], { chainCapped: true })).toContain(
      'chain_capped',
    );
    expect(searchConsolePagesAlertReason([chunk()], { chainEnqueueFailed: true })).toContain(
      'chain_enqueue_failed',
    );
  });

  it('caps the named keys and says how many more', () => {
    const failures = Array.from({ length: 12 }, (_, i) => ({
      kind: 'day' as const,
      key: shiftDay('2026-09-01', i),
      outcome: 'transient' as const,
      message: 'x',
    }));
    const reason = searchConsolePagesAlertReason([
      chunk({ outcome: 'partial', failures } as Partial<SearchConsolePagesChunkResult>),
    ]);
    expect(reason).toContain('and 4 more');
    expect(reason).toContain('--from 2026-09-01 --through 2026-09-12');
  });
});

describe('readSearchConsoleLedger and searchConsoleGaps', () => {
  it('lists every day from the floor to the weekly end and every window', async () => {
    await pullDays(FLOOR, '2026-07-10');
    const state = await readSearchConsoleLedger(t.db, NOW);
    expect(state.floor).toBe(FLOOR);
    expect(state.weekly).toEqual({ start: '2026-11-30', end: WEEKLY_END });
    expect(state.days[0]).toMatchObject({ day: FLOOR, pulled: true, rows: 3, source: 'weekly' });
    expect(state.days.at(-1)).toMatchObject({ day: WEEKLY_END, pulled: false, rows: null });
    expect(state.days).toHaveLength(162);
    expect(state.windows[0]?.windowEnd).toBe('2026-08-01');
    expect(state.newestPulledDay).toBe('2026-07-10');
  });

  it('reports holes below the newest pulled day as runs, not the edge after it', async () => {
    await pullDays(FLOOR, '2026-09-01');
    await pullDays('2026-09-05', '2026-12-10');
    await t.db.delete(searchConsolePulls).where(
      // A crash between a re-pull's delete and its write.
      eq(searchConsolePulls.day, '2026-10-10'),
    );
    await pullAllWindowsThrough('2026-12-10');
    await t.db
      .delete(searchConsoleWindowPulls)
      .where(eq(searchConsoleWindowPulls.windowEnd, '2026-10-03'));
    const gaps = searchConsoleGaps(await readSearchConsoleLedger(t.db, NOW));
    expect(gaps.days).toEqual([
      { from: '2026-09-02', through: '2026-09-04' },
      { from: '2026-10-10', through: '2026-10-10' },
    ]);
    expect(gaps.missingDays).toBe(4);
    expect(gaps.windows).toEqual([{ from: '2026-10-03', through: '2026-10-03' }]);
    expect(gaps.missingWindows).toBe(1);
  });
});

describe('searchConsolePullEnabled and the skip', () => {
  it('is on only with the key, the IndexNow key and the public URL, as the job itself', () => {
    const full = { GSC_SA_KEY_JSON: '{}', INDEXNOW_KEY: 'k', PUBLIC_SITE_URL: 'https://x' };
    expect(searchConsolePullEnabled(full)).toBe(true);
    expect(searchConsolePullEnabled({ ...full, GSC_SA_KEY_JSON: undefined })).toBe(false);
    expect(searchConsolePullEnabled({ ...full, INDEXNOW_KEY: '' })).toBe(false);
    expect(searchConsolePullEnabled({ ...full, PUBLIC_SITE_URL: undefined })).toBe(false);
  });

  it('skips all three checks on a tier that cannot pull, even with a stale, gapped ledger', async () => {
    await pullDays(FLOOR, '2026-07-06', '2026-08-01T00:00:00.000Z');
    await pullDays('2026-07-09', '2026-07-09', '2026-08-01T00:00:00.000Z');
    await t.db.insert(jobRuns).values({
      job: 'search-console-pages',
      startedAt: '2026-08-01T00:00:00.000Z',
      outcome: 'ok',
    });
    for (const check of [
      checkSearchConsoleGaps,
      checkSearchConsoleStale,
      checkSearchConsolePullMissed,
    ]) {
      const f = await check(t.db, NOW, false);
      expect(f).toMatchObject({ lines: [], skipped: true });
    }
    // The same ledger raises all three where the pull runs.
    for (const check of [
      checkSearchConsoleGaps,
      checkSearchConsoleStale,
      checkSearchConsolePullMissed,
    ]) {
      expect((await check(t.db, NOW, true)).lines.length).toBeGreaterThan(0);
    }
  });
});

describe('checkSearchConsoleGaps', () => {
  it('passes with nothing to measure on a tier that never pulled', async () => {
    const f = await checkSearchConsoleGaps(t.db, NOW, true);
    expect(f.lines).toEqual([]);
    expect(f.note).toContain('nothing to measure');
  });

  it('passes when every day and window up to the newest pull is there', async () => {
    await pullDays(FLOOR, WEEKLY_END);
    await pullAllWindowsThrough(WEEKLY_END);
    const f = await checkSearchConsoleGaps(t.db, NOW, true);
    expect(f.lines).toEqual([]);
  });

  it('fires on a missing day and a missing window, each with its re-pull command', async () => {
    await pullDays(FLOOR, '2026-10-09');
    await pullDays('2026-10-11', WEEKLY_END);
    await pullAllWindowsThrough('2026-10-01');
    const f = await checkSearchConsoleGaps(t.db, NOW, true);
    expect(f.lines[0]).toBe(
      'Day 2026-10-10 has no completed Google pull. Re-pull: pnpm --filter @aeci/api ops:search-console-repull -- --env production --from 2026-10-10 --through 2026-10-10 --apply --allow-production',
    );
    // The eleven missing windows are consecutive, so they are one line and one command.
    expect(f.lines).toHaveLength(2);
    expect(f.lines[1]).toBe(
      'Query windows ending 2026-10-03 to 2026-12-12 have no completed Google pull. Re-pull: pnpm --filter @aeci/api ops:search-console-repull -- --env production --window-from 2026-10-03 --window-through 2026-12-12 --apply --allow-production',
    );
    // One day, and the eleven windows ending 2026-10-03 to 2026-12-12.
    expect(f.count).toBe(1 + 11);
  });
});

describe('checkSearchConsoleStale', () => {
  it('passes with nothing to measure when no pull was ever recorded', async () => {
    const f = await checkSearchConsoleStale(t.db, NOW, true);
    expect(f.lines).toEqual([]);
    expect(f.note).toContain('nothing to measure');
  });

  it('passes on a recent pull', async () => {
    await pullDays('2026-12-01', '2026-12-01', '2026-12-14T22:05:00.000Z');
    expect((await checkSearchConsoleStale(t.db, NOW, true)).lines).toEqual([]);
  });

  it('fires when the newest pull is older than the stale threshold', async () => {
    await pullDays('2026-11-01', '2026-11-01', '2026-11-20T22:05:00.000Z');
    const f = await checkSearchConsoleStale(t.db, NOW, true);
    expect(f.lines).toHaveLength(1);
    expect(f.lines[0]).toContain('2026-11-20T22:05:00.000Z');
    expect(f.lines[0]).toContain('--from 2026-11-30 --through 2026-12-13');
  });
});

describe('lastScheduledSearchConsoleRun', () => {
  it('is the newest Sunday 22:00 UTC at least two hours back', () => {
    expect(lastScheduledSearchConsoleRun(NOW).toISOString()).toBe('2026-12-13T22:00:00.000Z');
    // Sunday 23:00: the tick an hour ago is still inside the grace, so last week's.
    expect(lastScheduledSearchConsoleRun(new Date('2026-12-13T23:00:00.000Z')).toISOString()).toBe(
      '2026-12-06T22:00:00.000Z',
    );
    expect(lastScheduledSearchConsoleRun(new Date('2026-12-14T00:00:00.000Z')).toISOString()).toBe(
      '2026-12-13T22:00:00.000Z',
    );
  });
});

describe('nextScheduledSearchConsoleRun', () => {
  it('is the first Sunday 22:00 UTC after now, never now itself', () => {
    const next = (iso: string) => nextScheduledSearchConsoleRun(new Date(iso)).toISOString();
    expect(next('2026-12-16T12:00:00.000Z')).toBe('2026-12-20T22:00:00.000Z');
    expect(next('2026-12-20T21:59:59.000Z')).toBe('2026-12-20T22:00:00.000Z');
    expect(next('2026-12-20T22:00:00.000Z')).toBe('2026-12-27T22:00:00.000Z');
    expect(next('2026-12-20T23:00:00.000Z')).toBe('2026-12-27T22:00:00.000Z');
  });
});

describe('repullCommandInReason', () => {
  it('reads back the command the alert reason carries, and nothing else', () => {
    const command = searchConsoleRepullCommand({
      days: { from: '2026-12-08', through: '2026-12-09' },
    });
    expect(
      repullCommandInReason(`did not finish clean: day=http. Re-pull: ${command} See docs/x.md.`),
    ).toBe(command);
    expect(repullCommandInReason('no_creds')).toBeNull();
    expect(repullCommandInReason(null)).toBeNull();
  });
});

describe('searchConsoleRunCounts', () => {
  it('sums the chunks, counts an emptied day as failed, and is null with no results', () => {
    const chunk = {
      days: { ledgered: 10, failed: 1, emptied: 2 },
      windows: { written: 3, failed: 1, emptied: 0 },
      rows: { daily: 100, queryWindows: 20, pulls: 10, windowPulls: 3 },
    };
    expect(searchConsoleRunCounts({ results: [chunk, chunk] })).toEqual({
      days_written: 20,
      days_failed: 6,
      windows_written: 6,
      windows_failed: 2,
      rows_written: 240,
    });
    expect(searchConsoleRunCounts({ reason: 'detail truncated' })).toBeNull();
    expect(searchConsoleRunCounts(null)).toBeNull();
  });
});

describe('checkSearchConsolePullMissed', () => {
  const run = (startedAt: string) =>
    t.db.insert(jobRuns).values({
      job: 'search-console-pages',
      startedAt,
      finishedAt: startedAt,
      outcome: 'ok',
      detail: null,
    });

  it('passes with nothing to measure when the job never ran', async () => {
    const f = await checkSearchConsolePullMissed(t.db, NOW, true);
    expect(f.lines).toEqual([]);
    expect(f.note).toContain('nothing to measure');
  });

  it('passes when a run started after the last Sunday tick', async () => {
    await run('2026-12-13T22:00:04.000Z');
    expect((await checkSearchConsolePullMissed(t.db, NOW, true)).lines).toEqual([]);
  });

  it('fires when the scheduled Sunday left no run, and names the weekly re-pull', async () => {
    await run('2026-12-06T22:00:04.000Z');
    const f = await checkSearchConsolePullMissed(t.db, NOW, true);
    expect(f.lines).toHaveLength(1);
    expect(f.lines[0]).toContain('no run since the 2026-12-13T22:00:00.000Z Sunday tick');
    expect(f.lines[0]).toContain('--from 2026-11-30 --through 2026-12-13');
  });
});
