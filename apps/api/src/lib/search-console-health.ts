/**
 * The Google per-page pull's health: the operator re-pull command, the failure
 * reason the `cron-job-failed-alert` email carries, the ledger read behind
 * `GET /api/admin/seo/search-console-pulls`, and the three data-quality checks
 * (AECI-936, `DATABASE_SCHEMA.md` §9.23 and §9.24, `docs/runbooks/alerts.md`
 * "Search console pages partial or failed" and the three check entries).
 *
 * Chris ruled on 2026-12-16 that a re-pull may delete and replace a day or window
 * (ADR 0022's AECI-936 amendment) on two conditions: an operator can find and fix a
 * hole with one action, and a failure is never silent. This module is how both hold:
 *
 *   - Every alert names the failing days or windows and prints the exact
 *     `ops:search-console-repull` command that pulls them again.
 *   - The ledger read lists every day since the floor and every window, pulled or
 *     not, and groups the holes into ranges with their commands.
 *   - `search_console_gaps` fires on any hole below the newest pulled day,
 *     `search_console_stale` when the newest pull is older than
 *     `SEARCH_CONSOLE_STALE_DAYS`, and `search_console_pull_missed` when the
 *     scheduled Sunday run left no `job_runs` row. All three are `error`, the
 *     highest data-quality severity.
 *
 * Read-only. The checks are skipped on a tier that cannot pull (no `GSC_SA_KEY_JSON`,
 * `INDEXNOW_KEY` or `PUBLIC_SITE_URL`: local, staging, demo). Demo receives a copy of
 * production's tables and the digest email, and the local seed has ledger rows, so
 * without the gate both would raise errors no run there could clear. On a tier that
 * can pull, each check passes with "nothing to measure" until the first pull, the
 * `ai_crawler_rows_absent` rule.
 */

import { and, desc, eq, gte, lte, max } from 'drizzle-orm';

import type { SearchConsolePullRunCounts } from '@aeci/shared';

import type { Db } from '../db/client';
import type { Env } from '../env';
import { jobRuns, searchConsolePulls, searchConsoleWindowPulls } from '../db/schema';
import { shiftDay } from './admin-analytics';
import type { CheckFinding } from './data-quality';
import { SEARCH_CONSOLE_CANONICAL_HOST } from './search-console-url-entity';
import {
  readSearchConsoleFreshness,
  searchConsolePagesRanges,
  SEARCH_CONSOLE_STALE_DAYS,
  windowEndsThrough,
  type SearchConsolePagesChunkResult,
} from './search-console-pages';

const ENGINE = 'google' as const;
const HOST = SEARCH_CONSOLE_CANONICAL_HOST;
const DAY_MS = 86_400_000;

/** The `job_runs.job` id of the pull. */
export const SEARCH_CONSOLE_PAGES_JOB = 'search-console-pages';

/** The runbook entry every alert points to. */
export const SEARCH_CONSOLE_REPULL_RUNBOOK =
  'docs/runbooks/alerts.md "Re-pull Search Console days or windows"';

/**
 * Whether this tier can run the pull: the job's own skip conditions
 * (`runSearchConsolePagesChunk` skips with `no_creds` or `not_public`). False skips
 * the three checks.
 */
export function searchConsolePullEnabled(
  env: Pick<Env, 'GSC_SA_KEY_JSON' | 'INDEXNOW_KEY' | 'PUBLIC_SITE_URL'>,
): boolean {
  return Boolean(env.GSC_SA_KEY_JSON && env.INDEXNOW_KEY && env.PUBLIC_SITE_URL);
}

const SKIPPED: CheckFinding = {
  lines: [],
  skipped: true,
  note: 'skipped — this tier does not run the Google per-page pull (no GSC_SA_KEY_JSON, INDEXNOW_KEY or PUBLIC_SITE_URL)',
};

/** Hours after the Sunday 22:00 UTC tick before a missing run counts as missed. */
export const SEARCH_CONSOLE_PULL_GRACE_HOURS = 2;

/** Failure keys named in one alert reason. The `job_runs` detail has them all. */
const REASON_KEYS_MAX = 8;

export interface DateRange {
  from: string;
  through: string;
}

/**
 * The exact command that re-pulls `days` and `windows` on production. Paste-ready:
 * no placeholder, no comment. The script resolves the queue id from its name and
 * needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in the shell.
 */
export function searchConsoleRepullCommand(input: {
  days?: DateRange | null;
  windows?: DateRange | null;
  all?: boolean;
}): string {
  const parts = ['pnpm --filter @aeci/api ops:search-console-repull --', '--env production'];
  if (input.all) {
    parts.push('--all');
  } else {
    if (input.days) parts.push(`--from ${input.days.from} --through ${input.days.through}`);
    if (input.windows) {
      parts.push(`--window-from ${input.windows.from} --window-through ${input.windows.through}`);
    }
  }
  parts.push('--apply --allow-production');
  return parts.join(' ');
}

/** Sorted dates as runs of consecutive days. */
export function dayRanges(days: readonly string[]): DateRange[] {
  const sorted = [...days].sort();
  const out: DateRange[] = [];
  for (const d of sorted) {
    const last = out[out.length - 1];
    if (last && shiftDay(last.through, 1) === d) last.through = d;
    else out.push({ from: d, through: d });
  }
  return out;
}

/** The smallest range holding every date, or null. */
function spanOf(dates: readonly string[]): DateRange | null {
  if (dates.length === 0) return null;
  const sorted = [...dates].sort();
  return { from: sorted[0]!, through: sorted[sorted.length - 1]! };
}

/**
 * The reason the `cron-job-failed-alert` email carries when a run is not clean:
 * what went wrong, the failing days and windows, and the command that pulls them
 * again. Returns null for a clean run.
 */
export function searchConsolePagesAlertReason(
  results: readonly SearchConsolePagesChunkResult[],
  extra: { chainCapped?: boolean; chainEnqueueFailed?: boolean } = {},
): string | null {
  const bad = results.filter((r) => r.outcome === 'partial' || r.outcome === 'failed');
  if (bad.length === 0 && !extra.chainCapped && !extra.chainEnqueueFailed) return null;

  const causes = new Set<string>();
  for (const r of bad) causes.add(r.reason ?? r.outcome);
  if (extra.chainCapped) causes.add('chain_capped');
  if (extra.chainEnqueueFailed) causes.add('chain_enqueue_failed');

  const failures = results.flatMap((r) => r.failures);
  const days = [...new Set(failures.filter((f) => f.kind === 'day' && f.key).map((f) => f.key!))];
  const windows = [
    ...new Set(failures.filter((f) => f.kind === 'window' && f.key).map((f) => f.key!)),
  ];
  for (const f of failures) causes.add(`${f.kind}=${f.outcome}`);

  const named = [
    ...days.sort().map((d) => `day ${d}`),
    ...windows.sort().map((w) => `window ${w}`),
  ];
  const shown = named.slice(0, REASON_KEYS_MAX).join(', ');
  const more = named.length > REASON_KEYS_MAX ? ` and ${named.length - REASON_KEYS_MAX} more` : '';

  // With no keyed failure (a token, final-days or chain failure), the weekly range is
  // what to pull again.
  const weekly = results.find((r) => r.weekly)?.weekly;
  const command =
    days.length > 0 || windows.length > 0
      ? searchConsoleRepullCommand({ days: spanOf(days), windows: spanOf(windows) })
      : weekly
        ? searchConsoleRepullCommand({
            days: { from: weekly.start, through: weekly.end },
            windows: { from: weekly.start, through: weekly.end },
          })
        : searchConsoleRepullCommand({ all: true });

  return [
    `search-console-pages did not finish clean: ${[...causes].sort().join(' ')}.`,
    named.length > 0 ? `Not written: ${shown}${more}.` : 'No day or window is named.',
    `Re-pull: ${command}`,
    `See ${SEARCH_CONSOLE_REPULL_RUNBOOK}.`,
  ].join(' ');
}

/**
 * The re-pull command inside a reason {@link searchConsolePagesAlertReason} wrote, or
 * null. Kept beside its writer, because the stored `job_runs` reason is one sentence
 * run and an operator needs the command alone.
 */
export function repullCommandInReason(reason: string | null): string | null {
  return reason?.match(/Re-pull: (pnpm .+? --apply --allow-production)(?= |$)/)?.[1] ?? null;
}

/**
 * One run's counts, summed over the chunk results in its `job_runs` detail. Null when
 * the detail holds no results: in flight, crashed, or replaced by the size cap.
 */
export function searchConsoleRunCounts(detail: unknown): SearchConsolePullRunCounts | null {
  const results = (detail as { results?: unknown } | null)?.results;
  if (!Array.isArray(results) || results.length === 0) return null;
  const chunks = results as Partial<SearchConsolePagesChunkResult>[];
  const sum = (pick: (r: Partial<SearchConsolePagesChunkResult>) => number | undefined) =>
    chunks.reduce((n, r) => n + (pick(r) ?? 0), 0);
  return {
    days_written: sum((r) => r.days?.ledgered),
    days_failed: sum((r) => (r.days?.failed ?? 0) + (r.days?.emptied ?? 0)),
    windows_written: sum((r) => r.windows?.written),
    windows_failed: sum((r) => (r.windows?.failed ?? 0) + (r.windows?.emptied ?? 0)),
    rows_written: sum((r) => (r.rows?.daily ?? 0) + (r.rows?.queryWindows ?? 0)),
  };
}

// ─── The ledger read ──────────────────────────────────────────────────────────

export interface SearchConsoleLedgerDay {
  day: string;
  pulled: boolean;
  rows: number | null;
  truncated: boolean | null;
  fetchedAt: string | null;
  source: string | null;
}

export interface SearchConsoleLedgerWindow {
  windowEnd: string;
  windowStart: string;
  pulled: boolean;
  rows: number | null;
  truncated: boolean | null;
  fetchedAt: string | null;
  source: string | null;
}

export interface SearchConsoleLedgerState {
  floor: string;
  weekly: { start: string; end: string };
  days: SearchConsoleLedgerDay[];
  windows: SearchConsoleLedgerWindow[];
  /** The newest ledgered day, or null when nothing was ever pulled. */
  newestPulledDay: string | null;
}

/** Every day from the floor to the weekly end, and every window, with its ledger row. */
export async function readSearchConsoleLedger(
  db: Db,
  now: Date,
): Promise<SearchConsoleLedgerState> {
  const { floor, weekly } = searchConsolePagesRanges(now);
  const [dayRows, windowRows] = await Promise.all([
    db
      .select()
      .from(searchConsolePulls)
      .where(
        and(
          eq(searchConsolePulls.engine, ENGINE),
          eq(searchConsolePulls.host, HOST),
          gte(searchConsolePulls.day, floor),
          lte(searchConsolePulls.day, weekly.end),
        ),
      ),
    db
      .select()
      .from(searchConsoleWindowPulls)
      .where(
        and(
          eq(searchConsoleWindowPulls.engine, ENGINE),
          eq(searchConsoleWindowPulls.host, HOST),
          lte(searchConsoleWindowPulls.windowEnd, weekly.end),
        ),
      ),
  ]);
  const byDay = new Map(dayRows.map((r) => [r.day, r]));
  const byEnd = new Map(windowRows.map((r) => [r.windowEnd, r]));

  const days: SearchConsoleLedgerDay[] = [];
  for (let d = floor; d <= weekly.end; d = shiftDay(d, 1)) {
    const r = byDay.get(d);
    days.push({
      day: d,
      pulled: r !== undefined,
      rows: r?.rows ?? null,
      truncated: r?.truncated ?? null,
      fetchedAt: r?.fetchedAt ?? null,
      source: r?.source ?? null,
    });
  }
  const windows = windowEndsThrough(floor, weekly.end).map((end): SearchConsoleLedgerWindow => {
    const r = byEnd.get(end);
    return {
      windowEnd: end,
      windowStart: shiftDay(end, -27),
      pulled: r !== undefined,
      rows: r?.rows ?? null,
      truncated: r?.truncated ?? null,
      fetchedAt: r?.fetchedAt ?? null,
      source: r?.source ?? null,
    };
  });
  const pulledDays = days.filter((d) => d.pulled);
  return {
    floor,
    weekly,
    days,
    windows,
    newestPulledDay: pulledDays.length > 0 ? pulledDays[pulledDays.length - 1]!.day : null,
  };
}

export interface SearchConsoleGaps {
  /** Missing days at or below the newest pulled day, as runs. */
  days: DateRange[];
  /** Missing window ends at or below the newest pulled day, as runs of consecutive
   *  window ends (7 days apart). */
  windows: DateRange[];
  missingDays: number;
  missingWindows: number;
}

/**
 * The holes a run should have filled: days with no ledger row at or below the newest
 * pulled day, and windows that end there with none. Days after the newest pulled
 * day are the not-yet-final edge, which `search_console_stale` watches instead.
 */
export function searchConsoleGaps(state: SearchConsoleLedgerState): SearchConsoleGaps {
  const top = state.newestPulledDay;
  if (top === null) return { days: [], windows: [], missingDays: 0, missingWindows: 0 };
  const missing = state.days.filter((d) => !d.pulled && d.day <= top).map((d) => d.day);
  const missingEnds = state.windows
    .filter((w) => !w.pulled && w.windowEnd <= top)
    .map((w) => w.windowEnd);
  const windows: DateRange[] = [];
  for (const end of missingEnds) {
    const last = windows[windows.length - 1];
    if (last && shiftDay(last.through, 7) === end) last.through = end;
    else windows.push({ from: end, through: end });
  }
  return {
    days: dayRanges(missing),
    windows,
    missingDays: missing.length,
    missingWindows: missingEnds.length,
  };
}

// ─── The data-quality checks ──────────────────────────────────────────────────

/**
 * `search_console_gaps`: a day or window inside the retained range with no completed
 * pull. A crash between a re-pull's delete and its write leaves exactly this.
 */
export async function checkSearchConsoleGaps(
  db: Db,
  now: Date,
  enabled: boolean,
): Promise<CheckFinding> {
  if (!enabled) return SKIPPED;
  const state = await readSearchConsoleLedger(db, now);
  if (state.newestPulledDay === null) {
    return {
      lines: [],
      note: 'no Google day has ever been pulled on this tier — nothing to measure',
    };
  }
  const gaps = searchConsoleGaps(state);
  const lines = [
    ...gaps.days.map(
      (r) =>
        `${r.from === r.through ? `Day ${r.from} has` : `Days ${r.from} to ${r.through} have`} ` +
        `no completed Google pull. Re-pull: ${searchConsoleRepullCommand({ days: r })}`,
    ),
    ...gaps.windows.map(
      (r) =>
        `${r.from === r.through ? `Query window ending ${r.from} has` : `Query windows ending ${r.from} to ${r.through} have`} ` +
        `no completed Google pull. Re-pull: ${searchConsoleRepullCommand({ windows: r })}`,
    ),
  ];
  return {
    lines,
    count: gaps.missingDays + gaps.missingWindows,
    note:
      lines.length > 0
        ? `${gaps.missingDays} day(s) and ${gaps.missingWindows} window(s) missing from ${state.floor} to ${state.newestPulledDay}. See ${SEARCH_CONSOLE_REPULL_RUNBOOK}.`
        : `every day and window from ${state.floor} to ${state.newestPulledDay} is pulled`,
  };
}

/**
 * `search_console_stale`: the newest Google pull is older than
 * `SEARCH_CONSOLE_STALE_DAYS`. The job stopped, or every run since failed.
 */
export async function checkSearchConsoleStale(
  db: Db,
  now: Date,
  enabled: boolean,
): Promise<CheckFinding> {
  if (!enabled) return SKIPPED;
  const freshness = await readSearchConsoleFreshness(db, ENGINE, now);
  if (freshness.note === 'search_console_not_connected') {
    return {
      lines: [],
      note: 'no Google pull has ever been recorded on this tier — nothing to measure',
    };
  }
  if (freshness.note !== 'search_console_stale') {
    return { lines: [], note: `newest Google pull ${freshness.fetchedAt}` };
  }
  const { weekly } = searchConsolePagesRanges(now);
  return {
    lines: [
      `The newest Google per-page pull ran at ${freshness.fetchedAt}, more than ` +
        `${SEARCH_CONSOLE_STALE_DAYS} days ago. Re-pull the weekly range: ` +
        searchConsoleRepullCommand({
          days: { from: weekly.start, through: weekly.end },
          windows: { from: weekly.start, through: weekly.end },
        }),
    ],
    count: 1,
    note: `See ${SEARCH_CONSOLE_REPULL_RUNBOOK}.`,
  };
}

/** The newest Sunday 22:00 UTC tick at least the grace before `now`. */
export function lastScheduledSearchConsoleRun(now: Date): Date {
  const cutoff = now.getTime() - SEARCH_CONSOLE_PULL_GRACE_HOURS * 3_600_000;
  const d = new Date(cutoff);
  const tick = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 22));
  // Back to a Sunday (getUTCDay 0), and before the cutoff.
  while (tick.getUTCDay() !== 0 || tick.getTime() > cutoff) {
    tick.setTime(tick.getTime() - DAY_MS);
  }
  return tick;
}

/** The first Sunday 22:00 UTC tick after `now`. */
export function nextScheduledSearchConsoleRun(now: Date): Date {
  const tick = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 22));
  while (tick.getUTCDay() !== 0 || tick.getTime() <= now.getTime()) {
    tick.setTime(tick.getTime() + DAY_MS);
  }
  return tick;
}

/**
 * `search_console_pull_missed`: no `search-console-pages` `job_runs` row since the
 * last scheduled Sunday tick. Any run counts, an operator re-pull included, because
 * the operator is then already on it. Passes on a tier where the job has never run.
 * The CI liveness sweep watches the same job from outside the Worker, but at 14.25
 * days; this check sees one missed Sunday on the Monday 04:00 run.
 */
export async function checkSearchConsolePullMissed(
  db: Db,
  now: Date,
  enabled: boolean,
): Promise<CheckFinding> {
  if (!enabled) return SKIPPED;
  const [newest] = await db
    .select({ startedAt: max(jobRuns.startedAt) })
    .from(jobRuns)
    .where(eq(jobRuns.job, SEARCH_CONSOLE_PAGES_JOB));
  const last = newest?.startedAt ?? null;
  if (last === null) {
    return {
      lines: [],
      note: 'search-console-pages has never run on this tier — nothing to measure',
    };
  }
  const tick = lastScheduledSearchConsoleRun(now);
  if (Date.parse(last) >= tick.getTime()) {
    return { lines: [], note: `last run started ${last}` };
  }
  const { weekly } = searchConsolePagesRanges(now);
  return {
    lines: [
      `search-console-pages recorded no run since the ${tick.toISOString()} Sunday tick. ` +
        `The newest run started ${last}. Check the reconcile queue and the search-ingest ` +
        `tick, then pull the weekly range: ` +
        searchConsoleRepullCommand({
          days: { from: weekly.start, through: weekly.end },
          windows: { from: weekly.start, through: weekly.end },
        }),
    ],
    count: 1,
    note: `See ${SEARCH_CONSOLE_REPULL_RUNBOOK}.`,
  };
}

/** The newest `job_runs` rows of the pull, for the ledger read. */
export async function readSearchConsoleRuns(db: Db, limit = 10) {
  return db
    .select({
      startedAt: jobRuns.startedAt,
      finishedAt: jobRuns.finishedAt,
      outcome: jobRuns.outcome,
      detail: jobRuns.detail,
    })
    .from(jobRuns)
    .where(eq(jobRuns.job, SEARCH_CONSOLE_PAGES_JOB))
    .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
    .limit(limit);
}
