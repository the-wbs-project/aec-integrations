import type {
  SearchConsoleGap,
  SearchConsolePullRun,
  SearchConsolePullsResponse,
} from '@aeci/shared';

import { shiftIsoDay } from '../../admin/seo/seo-pulls-view';

/**
 * AECI-936. Every state of Panel 4 on `/admin/seo` as an API response, for
 * `/preview/admin-seo-pulls`, `/preview/admin-seo` and the panel's component spec.
 * The shapes follow `apps/api/src/routes/admin-seo.ts`. Every figure is invented.
 */
const FLOOR = '2026-07-05';
const FIRST_WINDOW_END = '2026-08-01';
const REPULL = 'pnpm --filter @aeci/api ops:search-console-repull -- --env production';
const APPLY = '--apply --allow-production';

/** The command the API prints for a range of days, of windows, or both. */
export function repull(ranges: {
  days?: [string, string];
  windows?: [string, string];
  all?: boolean;
}): string {
  const parts = [REPULL];
  if (ranges.all) parts.push('--all');
  if (ranges.days) parts.push(`--from ${ranges.days[0]} --through ${ranges.days[1]}`);
  if (ranges.windows)
    parts.push(`--window-from ${ranges.windows[0]} --window-through ${ranges.windows[1]}`);
  parts.push(APPLY);
  return parts.join(' ');
}

interface Options {
  generatedAt: string;
  /** The Pacific date at `generatedAt`. */
  today: string;
  configured?: boolean;
  /** The newest stored day, or null when nothing was ever pulled. */
  newest: string | null;
  fetchedAt: string | null;
  stale?: boolean;
  gaps?: SearchConsoleGap[];
  runs?: SearchConsolePullRun[];
  nextRunAt?: string;
  truncatedDays?: string[];
}

export function pullsResponse(o: Options): SearchConsolePullsResponse {
  const configured = o.configured ?? true;
  const end = shiftIsoDay(o.today, -3);
  const start = shiftIsoDay(end, -13);
  const gaps = o.gaps ?? [];
  const inGap = (kind: SearchConsoleGap['kind'], date: string) =>
    gaps.some((g) => g.kind === kind && date >= g.from && date <= g.through);
  const row = (kind: SearchConsoleGap['kind'], date: string, rows: number) => {
    const pulled = o.newest !== null && date <= o.newest && !inGap(kind, date);
    return {
      pulled,
      rows: pulled ? rows : null,
      truncated: pulled ? (o.truncatedDays ?? []).includes(date) : null,
      fetched_at: pulled ? o.fetchedAt : null,
      source: pulled ? 'weekly' : null,
    };
  };
  const days: SearchConsolePullsResponse['days'] = [];
  for (let day = FLOOR; day <= end; day = shiftIsoDay(day, 1)) {
    days.push({ day, ...row('days', day, 40 + (days.length % 7)) });
  }
  const windows: SearchConsolePullsResponse['windows'] = [];
  for (let w = FIRST_WINDOW_END; w <= end; w = shiftIsoDay(w, 7)) {
    windows.push({ window_end: w, window_start: shiftIsoDay(w, -27), ...row('windows', w, 120) });
  }
  return {
    generated_at: o.generatedAt,
    configured,
    next_run_at: configured ? (o.nextRunAt ?? '2026-12-27T22:00:00.000Z') : null,
    today: o.today,
    floor: FLOOR,
    weekly: { start, end },
    newest_pulled_day: o.newest,
    freshness: {
      fetched_at: o.fetchedAt,
      note:
        o.fetchedAt === null
          ? 'search_console_not_connected'
          : o.stale
            ? 'search_console_stale'
            : null,
    },
    gaps,
    repull_all_command: repull({ all: true }),
    repull_weekly_command: repull({ days: [start, end], windows: [start, end] }),
    days,
    windows,
    runs: o.runs ?? [],
  };
}

export function run(over: Partial<SearchConsolePullRun> = {}): SearchConsolePullRun {
  return {
    started_at: '2026-12-20T22:00:04.000Z',
    finished_at: '2026-12-20T22:01:10.000Z',
    outcome: 'ok',
    run_id: 'run-7',
    chunk: 0,
    trigger: 'cron',
    reason: null,
    repull_command: null,
    counts: {
      days_written: 14,
      days_failed: 0,
      windows_written: 2,
      windows_failed: 0,
      rows_written: 4218,
    },
    ...over,
  };
}

const NOTHING_WRITTEN: SearchConsolePullRun['counts'] = {
  days_written: 0,
  days_failed: 0,
  windows_written: 0,
  windows_failed: 0,
  rows_written: 0,
};

/** Nine clean Sundays before the newest run, newest first. */
const OLDER_RUNS = Array.from({ length: 9 }, (_, i) =>
  run({
    started_at: `${shiftIsoDay('2026-12-13', -7 * i)}T22:00:04.000Z`,
    run_id: `run-${6 - i}`,
    counts: {
      days_written: 14,
      days_failed: 0,
      windows_written: 2,
      windows_failed: 0,
      rows_written: 4102 - i * 137,
    },
  }),
);

const BASE = {
  generatedAt: '2026-12-23T16:30:00.000Z',
  today: '2026-12-23',
  newest: '2026-12-17',
  fetchedAt: '2026-12-20T22:01:02.000Z',
};

export const HEALTHY = pullsResponse({ ...BASE, runs: [run(), ...OLDER_RUNS] });

const DAY_GAP: [string, string] = ['2026-10-10', '2026-10-13'];
const WINDOW_GAP: [string, string] = ['2026-10-17', '2026-10-24'];

/** Holes from an old crash, one of them a single day. The newest run was clean. */
export const GAPS = pullsResponse({
  ...BASE,
  gaps: [
    {
      kind: 'days',
      from: DAY_GAP[0],
      through: DAY_GAP[1],
      repull_command: repull({ days: DAY_GAP }),
    },
    {
      kind: 'days',
      from: '2026-11-26',
      through: '2026-11-26',
      repull_command: repull({ days: ['2026-11-26', '2026-11-26'] }),
    },
    {
      kind: 'windows',
      from: WINDOW_GAP[0],
      through: WINDOW_GAP[1],
      repull_command: repull({ windows: WINDOW_GAP }),
    },
  ],
  truncatedDays: ['2026-12-01'],
  runs: [
    run({ chunk: 1, started_at: '2026-12-20T22:01:20.000Z', trigger: 'manual' }),
    run({ trigger: 'manual' }),
    ...OLDER_RUNS.slice(0, 8),
  ],
});

const FAILED_COMMAND = repull({
  days: ['2026-12-08', '2026-12-10'],
  windows: ['2026-12-12', '2026-12-12'],
});

/** The Sunday run failed, and the last clean pull is more than 8 days old. */
export const STALE_FAILED = pullsResponse({
  ...BASE,
  newest: '2026-12-07',
  fetchedAt: '2026-12-13T22:01:02.000Z',
  stale: true,
  runs: [
    run({
      outcome: 'failed',
      reason: `search-console-pages did not finish clean: day=transient search_console_transient window=quota. Not written: day 2026-12-08, day 2026-12-09, day 2026-12-10, window 2026-12-12. Re-pull: ${FAILED_COMMAND} See docs/runbooks/alerts.md "Re-pull Search Console days or windows".`,
      repull_command: FAILED_COMMAND,
      counts: {
        days_written: 0,
        days_failed: 3,
        windows_written: 1,
        windows_failed: 1,
        rows_written: 96,
      },
    }),
    run({
      started_at: '2026-12-16T08:12:00.000Z',
      finished_at: null,
      outcome: null,
      run_id: null,
      chunk: null,
      trigger: null,
      counts: null,
    }),
    ...OLDER_RUNS.slice(0, 8),
  ],
});

export const FRESH = pullsResponse({ ...BASE, newest: null, fetchedAt: null });

/** No Google key and no rows: local, staging. */
export const NOT_CONFIGURED = pullsResponse({
  ...BASE,
  configured: false,
  newest: null,
  fetchedAt: null,
  runs: [run({ outcome: 'skipped', reason: 'no_creds', counts: NOTHING_WRITTEN })],
});

/** No Google key, with rows: demo holds a copy of production, local has the seed. */
export const NOT_CONFIGURED_COPY = pullsResponse({
  ...BASE,
  configured: false,
  newest: '2026-12-03',
  fetchedAt: '2026-12-06T22:01:02.000Z',
  stale: true,
  gaps: GAPS.gaps.slice(0, 1),
  runs: OLDER_RUNS.slice(1, 4),
});
