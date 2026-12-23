/** AECI-936. The rules behind Panel 4: which state a day is in, and which commands show. */
import { describe, expect, it } from 'vitest';

import {
  FRESH,
  GAPS,
  HEALTHY,
  NOT_CONFIGURED_COPY,
  STALE_FAILED,
  run,
} from '../../preview/admin-seo-pulls/seo-pulls.fixtures';
import {
  dayMonths,
  newestRunFailures,
  offersEverything,
  reasonWithoutCommand,
  repullItems,
  windowMonths,
} from './seo-pulls-view';

describe('dayMonths', () => {
  it('lists newest month first, and never reads a recent day as missing', () => {
    const months = dayMonths(HEALTHY);
    expect(months.map((m) => m.month)).toEqual([
      '2026-12',
      '2026-11',
      '2026-10',
      '2026-09',
      '2026-08',
      '2026-07',
    ]);
    // Stored to Dec 17, Google has finished to Dec 20, and today is Dec 23.
    expect(months[0]!.counts).toEqual({ stored: 17, missing: 0, waiting: 3, unreported: 3 });
    expect(months[0]!.cells.find((c) => c.date === '2026-12-18')!.state).toBe('waiting');
    expect(months[0]!.cells.find((c) => c.date === '2026-12-21')!.state).toBe('unreported');
    // The floor is Jul 5, so the first mark sits under the 5th.
    expect(months.at(-1)!.cells[0]).toEqual({ date: '2026-07-05', state: 'stored', column: 5 });
  });

  it('marks a hole below the newest stored day as missing', () => {
    const october = dayMonths(GAPS).find((m) => m.month === '2026-10')!;
    expect(october.counts.missing).toBe(4);
    expect(october.cells.filter((c) => c.state === 'missing').map((c) => c.date)).toEqual([
      '2026-10-10',
      '2026-10-11',
      '2026-10-12',
      '2026-10-13',
    ]);
  });

  it('has no missing day before the first pull', () => {
    expect(dayMonths(FRESH).every((m) => m.counts.missing === 0)).toBe(true);
  });
});

describe('windowMonths', () => {
  it('files each window under the month its last day falls in', () => {
    const october = windowMonths(GAPS).find((m) => m.month === '2026-10')!;
    expect(october.cells.map((c) => [c.date, c.state, c.column])).toEqual([
      ['2026-10-03', 'stored', 1],
      ['2026-10-10', 'stored', 2],
      ['2026-10-17', 'missing', 3],
      ['2026-10-24', 'missing', 4],
      ['2026-10-31', 'stored', 5],
    ]);
  });
});

describe('repullItems', () => {
  it('is empty when nothing is missing, late or failed', () => {
    expect(repullItems(HEALTHY)).toEqual([]);
  });

  it('gives each gap its own command, unchanged', () => {
    expect(repullItems(GAPS).map((i) => i.command)).toEqual(GAPS.gaps.map((g) => g.repull_command));
  });

  it('adds the weekly range when stale, and what the newest run did not write', () => {
    expect(repullItems(STALE_FAILED).map((i) => i.kind)).toEqual(['stale', 'run']);
  });

  it('falls back to the weekly command for a crashed run, and shows a command once', () => {
    const crashed = run({ outcome: 'failed', reason: 'D1_ERROR', counts: null });
    expect(repullItems({ ...HEALTHY, runs: [crashed] })).toEqual([
      { kind: 'run', run: crashed, command: HEALTHY.repull_weekly_command },
    ]);
    expect(repullItems({ ...STALE_FAILED, runs: [crashed] }).map((i) => i.kind)).toEqual(['stale']);
  });

  it('shows no production command on a tier that cannot pull', () => {
    expect(NOT_CONFIGURED_COPY.gaps).not.toEqual([]);
    expect(repullItems(NOT_CONFIGURED_COPY)).toEqual([]);
  });
});

describe('offersEverything', () => {
  it('is for several holes, or a stale ledger the weekly range cannot reach', () => {
    expect(offersEverything(HEALTHY)).toBe(false);
    expect(offersEverything(GAPS)).toBe(true);
    expect(offersEverything({ ...GAPS, gaps: GAPS.gaps.slice(0, 1) })).toBe(false);
    // Stored to Dec 7 and the weekly range starts Dec 7, so no day falls between.
    expect(offersEverything(STALE_FAILED)).toBe(false);
    expect(offersEverything({ ...STALE_FAILED, newest_pulled_day: '2026-11-20' })).toBe(true);
    expect(offersEverything(NOT_CONFIGURED_COPY)).toBe(false);
  });
});

describe('newestRunFailures', () => {
  it('finds a failed message behind a clean one of the same run, and ignores older runs', () => {
    const failed = run({ run_id: 'a', chunk: 0, outcome: 'failed' });
    const older = run({ run_id: 'b', outcome: 'failed' });
    expect(newestRunFailures([run({ run_id: 'a', chunk: 1 }), failed, older])).toEqual([failed]);
    expect(newestRunFailures([run({ run_id: 'c' }), older])).toEqual([]);
    expect(newestRunFailures([])).toEqual([]);
  });

  it('does not group two runs that have no run id', () => {
    const crashed = run({ run_id: null, outcome: 'failed' });
    expect(newestRunFailures([run({ run_id: null }), crashed])).toEqual([]);
  });
});

describe('reasonWithoutCommand', () => {
  it('drops the command and the runbook line, and keeps any other reason whole', () => {
    expect(reasonWithoutCommand(STALE_FAILED.runs[0]!)).toMatch(/window 2026-12-12\.$/);
    expect(reasonWithoutCommand(run({ reason: 'no_creds' }))).toBe('no_creds');
  });
});
