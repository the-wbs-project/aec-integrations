import type {
  SearchConsoleGap,
  SearchConsolePullRun,
  SearchConsolePullsResponse,
} from '@aeci/shared';

/**
 * The pure half of Panel 4 (`seo-pulls-panel.ts`, `ADMIN_PANEL_SPEC.md` §5.24.7a):
 * which state each day and query window is in, and which commands the operator needs.
 * No text and no Angular, so every rule here is tested on plain values.
 */

/**
 * - `stored`: a pull finished for it. Zero rows is still stored.
 * - `missing`: a hole at or below the newest stored day. The only fault.
 * - `waiting`: Google has reported it and the next run pulls it.
 * - `unreported`: Google has not finished reporting it. Normal for 2 to 3 days.
 */
export type PullState = 'stored' | 'missing' | 'waiting' | 'unreported';

export const PULL_STATES: readonly PullState[] = ['stored', 'missing', 'waiting', 'unreported'];

export interface PullCell {
  /** The day, or the window's last day, as `YYYY-MM-DD`. */
  date: string;
  state: PullState;
  /** 1-based column in the strip: the day of the month, or the window's place in it. */
  column: number;
}

export interface PullMonth {
  /** `YYYY-MM`. */
  month: string;
  cells: PullCell[];
  counts: Record<PullState, number>;
}

/** Why a command is on the screen. A `run` with no command of its own (it crashed)
 *  carries the weekly one, which pulls the range that run was for. */
export type RepullItem =
  | { kind: 'gap'; gap: SearchConsoleGap; command: string }
  | { kind: 'stale'; command: string }
  | { kind: 'run'; run: SearchConsolePullRun; command: string };

/** `YYYY-MM-DD` moved by whole days, in UTC, so no timezone can shift it. */
export function shiftIsoDay(day: string, by: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + by * 86_400_000).toISOString().slice(0, 10);
}

function stateOf(date: string, pulled: boolean, newest: string | null): PullState {
  if (pulled) return 'stored';
  // The API's own rule for a gap (`searchConsoleGaps`): at or below the newest day.
  return newest !== null && date <= newest ? 'missing' : 'waiting';
}

/** Months newest first, each with its cells in date order. */
function byMonth(
  entries: readonly { date: string; state: PullState }[],
  columnOf: (date: string, index: number) => number,
): PullMonth[] {
  const months = new Map<string, PullMonth>();
  for (const { date, state } of entries) {
    const month = date.slice(0, 7);
    let row = months.get(month);
    if (!row) {
      row = { month, cells: [], counts: { stored: 0, missing: 0, waiting: 0, unreported: 0 } };
      months.set(month, row);
    }
    row.cells.push({ date, state, column: columnOf(date, row.cells.length) });
    row.counts[state] += 1;
  }
  return [...months.values()].reverse();
}

/** Every day from the floor to today. The API lists days Google has finished
 *  reporting, so the days after `weekly.end` are added here as `unreported`. */
export function dayMonths(d: SearchConsolePullsResponse): PullMonth[] {
  const entries = d.days.map((x) => ({
    date: x.day,
    state: stateOf(x.day, x.pulled, d.newest_pulled_day),
  }));
  for (let day = shiftIsoDay(d.weekly.end, 1); day <= d.today; day = shiftIsoDay(day, 1)) {
    entries.push({ date: day, state: 'unreported' });
  }
  return byMonth(entries, (date) => Number(date.slice(8)));
}

/** Every query window, under the month its last day falls in. */
export function windowMonths(d: SearchConsolePullsResponse): PullMonth[] {
  return byMonth(
    d.windows.map((x) => ({
      date: x.window_end,
      state: stateOf(x.window_end, x.pulled, d.newest_pulled_day),
    })),
    (_, index) => index + 1,
  );
}

/** The newest run's failed messages. A run is a chain of messages that share a
 *  `run_id`, so a clean last message does not hide an earlier failed one. */
export function newestRunFailures(runs: readonly SearchConsolePullRun[]): SearchConsolePullRun[] {
  const newest = runs[0];
  if (!newest) return [];
  return runs.filter(
    (r) =>
      r.outcome === 'failed' &&
      (r === newest || (newest.run_id !== null && r.run_id === newest.run_id)),
  );
}

/** Every command the operator needs now, each once: the gaps, then the weekly range
 *  when the data is out of date, then what the newest run did not write. */
export function repullItems(d: SearchConsolePullsResponse): RepullItem[] {
  // The commands name production. On a tier that cannot pull, the rows are a copy or
  // samples, so their holes say nothing about production.
  if (!d.configured) return [];
  const items: RepullItem[] = d.gaps.map((gap) => ({
    kind: 'gap',
    gap,
    command: gap.repull_command,
  }));
  if (d.freshness.note === 'search_console_stale') {
    items.push({ kind: 'stale', command: d.repull_weekly_command });
  }
  for (const run of newestRunFailures(d.runs)) {
    items.push({ kind: 'run', run, command: run.repull_command ?? d.repull_weekly_command });
  }
  const seen = new Set<string>();
  return items.filter((i) => !seen.has(i.command) && seen.add(i.command));
}

/** Whether to offer the `--all` command: with several holes, or when the data went
 *  stale so long ago that the weekly range leaves days between it and the newest
 *  stored day. */
export function offersEverything(d: SearchConsolePullsResponse): boolean {
  if (!d.configured || d.newest_pulled_day === null) return false;
  const weeklyLeavesDays =
    d.freshness.note === 'search_console_stale' &&
    shiftIsoDay(d.newest_pulled_day, 1) < d.weekly.start;
  return d.gaps.length > 1 || weeklyLeavesDays;
}

/** A failed run's reason without the command and the runbook line that follow it.
 *  The panel shows the command in its own block. */
export function reasonWithoutCommand(run: SearchConsolePullRun): string | null {
  if (run.reason === null || run.repull_command === null) return run.reason;
  return run.reason.split(' Re-pull: ')[0]!;
}
