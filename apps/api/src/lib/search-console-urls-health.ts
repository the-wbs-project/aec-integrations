/**
 * The URL Inspection sweep's health (AECI-937): the re-run command, the reason the
 * `cron-job-failed-alert` email carries, the coverage read behind
 * `GET /api/admin/seo/url-inspections`, and two data-quality checks. The sibling of
 * `./search-console-health`, for the same ruling (Chris, 2026-12-16): a failure is
 * never silent, and one action fixes it.
 *
 * Read-only. The checks are skipped on a tier that cannot run the job, through
 * `searchConsolePullEnabled`: both jobs have the same three conditions.
 */

import { and, desc, eq, isNotNull, max, ne } from 'drizzle-orm';

import type { Db } from '../db/client';
import { jobRuns, searchConsoleUrlStatus } from '../db/schema';
import type { CheckFinding } from './data-quality';
import { INSPECTION_WINDOW_HOURS } from './google-inspection-budget';
import { lastScheduledSearchConsoleRun } from './search-console-health';
import { SEARCH_CONSOLE_STALE_DAYS } from './search-console-pages';
import {
  readCatalogPageStatus,
  SEARCH_CONSOLE_URLS_JOB,
  urlStatusLane,
  type UrlStatusChunkResult,
  type UrlStatusRunState,
  type UrlStatusTarget,
} from './search-console-urls';
import { SEARCH_INGEST_WWW_ORIGIN } from './search-ingest';

/** The runbook entry every alert points to. */
export const SEARCH_CONSOLE_REINSPECT_RUNBOOK =
  'docs/runbooks/alerts.md "Re-inspect pages in Google"';

/** Most characters of page paths in one command, so the email and the 64 KB `job_runs`
 *  detail always hold it whole. About 200 ordinary paths. */
const COMMAND_PATHS_MAX = 12_000;

const SKIPPED: CheckFinding = {
  lines: [],
  skipped: true,
  note: 'skipped — this tier does not run the Google URL Inspection sweep (no GSC_SA_KEY_JSON, INDEXNOW_KEY or PUBLIC_SITE_URL)',
};

const pathOf = (url: string) =>
  url.startsWith(`${SEARCH_INGEST_WWW_ORIGIN}/`) ? url.slice(SEARCH_INGEST_WWW_ORIGIN.length) : url;

export type ReinspectScope =
  | { urls: readonly string[] }
  | { vendor: string; olderThan?: string }
  | { all: true; olderThan?: string }
  | { sweep: true };

/** The paste-ready production command: named pages, one vendor, everything, or the
 *  scheduled sweep again. `olderThan` carries on an earlier run's pass. */
export function searchConsoleReinspectCommand(input: ReinspectScope): string {
  const cutOff = 'olderThan' in input && input.olderThan ? ` --older-than ${input.olderThan}` : '';
  const what =
    'urls' in input
      ? `--urls ${input.urls.map(pathOf).join(',')}`
      : 'vendor' in input
        ? `--vendor ${input.vendor}${cutOff}`
        : 'all' in input
          ? `--all${cutOff}`
          : '--sweep';
  return `pnpm --filter @aeci/api ops:search-console-reinspect -- --env production ${what} --apply --allow-production`;
}

/** The command that carries on `--vendor` or `--all`: the same pages, with the first
 *  run's cut-off, so pages answered since are not asked again. Null for other runs. */
export function carryOnScope(
  target: UrlStatusTarget,
  startedAt: string,
): Extract<ReinspectScope, { olderThan?: string }> | null {
  if (target.kind !== 'vendor' && target.kind !== 'all') return null;
  const olderThan = target.olderThan ?? startedAt;
  return target.kind === 'vendor' ? { vendor: target.slug, olderThan } : { all: true, olderThan };
}

/**
 * Why a run needs a person, for the one email it sends: the cause, the pages with no
 * new answer, the budget, and the command that asks again. Null when nobody does.
 */
export function searchConsoleUrlsAlertReason(
  result: UrlStatusChunkResult,
  state: Pick<UrlStatusRunState, 'target' | 'startedAt'>,
  extra: { chainEnqueueFailed?: boolean } = {},
): string | null {
  if (!result.alert) return null;
  const { target } = state;
  const { failures, failed } = result.run;

  const causes = new Set<string>(failures.map((f) => f.outcome));
  if (extra.chainEnqueueFailed) causes.add('chain_enqueue_failed');
  if (result.reason) causes.add(result.reason);

  // What to ask again. A named list keeps its names. A vendor or a full pass carries on.
  // A sweep asks for its failed pages, or runs again when it was stopped.
  const stopped = extra.chainEnqueueFailed || result.reason !== 'inspections_failed';
  let scope: ReinspectScope;
  let unnamed = 0;
  const carryOn = carryOnScope(target, state.startedAt);
  if (carryOn) scope = carryOn;
  else if (target.kind === 'sweep' && (stopped || failures.length === 0)) scope = { sweep: true };
  else {
    const all = [...failures.map((f) => f.url), ...(result.leftUrls ?? [])];
    const urls: string[] = [];
    for (let size = 0; urls.length < all.length; urls.push(all[urls.length]!)) {
      size += pathOf(all[urls.length]!).length + 1;
      if (size > COMMAND_PATHS_MAX) break;
    }
    unnamed = failed + (result.leftUrls?.length ?? 0) - urls.length;
    scope = { urls };
  }

  const more = failed > failures.length ? ` and ${failed - failures.length} more` : '';
  const lane = 'urls' in scope || 'vendor' in scope ? 'repair' : urlStatusLane(target);
  const b = result.budget;
  return [
    `search-console-urls did not finish clean: ${[...causes].sort().join(' ')}.`,
    failures.length > 0
      ? `Not updated: ${failures.map((f) => pathOf(f.url)).join(', ')}${more}.`
      : 'No page is named.',
    ...(result.left > 0 ? [`Not asked: ${result.left} page(s).`] : []),
    ...(b
      ? [
          `Budget: ${b.used} of ${b.limit} requests used in ${INSPECTION_WINDOW_HOURS} hours.`,
          b.room[lane] > 0
            ? `The command below can send ${b.room[lane]} now.`
            : `The command below can send none before ${b.freesAt[lane]}.`,
        ]
      : []),
    `Ask again: ${searchConsoleReinspectCommand(scope)}`,
    ...(unnamed > 0
      ? [`${unnamed} more page(s) do not fit in the command. The sweep asks about them again.`]
      : []),
    `See ${SEARCH_CONSOLE_REINSPECT_RUNBOOK}.`,
  ].join(' ');
}

// ─── The coverage read ────────────────────────────────────────────────────────

export interface InspectionCoverage {
  pages: number;
  inspected: number;
  neverInspected: number;
  /** The oldest and newest `checked_at` among the inspected pages. */
  oldestCheckedAt: string | null;
  newestCheckedAt: string | null;
}

function coverageOf(checkedAts: readonly (string | null)[]): InspectionCoverage {
  const dates = checkedAts.filter((d): d is string => d !== null).sort();
  return {
    pages: checkedAts.length,
    inspected: dates.length,
    neverInspected: checkedAts.length - dates.length,
    oldestCheckedAt: dates[0] ?? null,
    newestCheckedAt: dates[dates.length - 1] ?? null,
  };
}

/** How much of today's catalog has an answer, and of licensed vendors' pages. A stored
 *  URL that is no longer a catalog page counts in neither. */
export async function readInspectionCoverage(
  db: Db,
): Promise<{ all: InspectionCoverage; licensed: InspectionCoverage }> {
  const pages = await readCatalogPageStatus(db);
  return {
    all: coverageOf(pages.map((p) => p.checkedAt)),
    licensed: coverageOf(pages.filter((p) => p.licensed).map((p) => p.checkedAt)),
  };
}

/** The newest `job_runs` rows of the sweep: one per message. */
export async function readInspectionRuns(db: Db, limit = 10) {
  return db
    .select({
      startedAt: jobRuns.startedAt,
      finishedAt: jobRuns.finishedAt,
      outcome: jobRuns.outcome,
      detail: jobRuns.detail,
    })
    .from(jobRuns)
    .where(eq(jobRuns.job, SEARCH_CONSOLE_URLS_JOB))
    .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
    .limit(limit);
}

// ─── The data-quality checks ──────────────────────────────────────────────────

/** `search_console_urls_missed`: no run since the last scheduled Sunday tick. Any run
 *  counts, an operator's included. Passes where the job has never run. */
export async function checkSearchConsoleUrlsMissed(
  db: Db,
  now: Date,
  enabled: boolean,
): Promise<CheckFinding> {
  if (!enabled) return SKIPPED;
  const [newest] = await db
    .select({ startedAt: max(jobRuns.startedAt) })
    .from(jobRuns)
    .where(eq(jobRuns.job, SEARCH_CONSOLE_URLS_JOB));
  const last = newest?.startedAt ?? null;
  if (last === null) {
    return {
      lines: [],
      note: 'search-console-urls has never run on this tier — nothing to measure',
    };
  }
  const tick = lastScheduledSearchConsoleRun(now);
  if (Date.parse(last) >= tick.getTime()) return { lines: [], note: `last run started ${last}` };
  return {
    lines: [
      `search-console-urls recorded no run since the ${tick.toISOString()} Sunday tick. ` +
        `The newest run started ${last}. Check the reconcile queue and the search-ingest ` +
        `tick, then run the sweep: ${searchConsoleReinspectCommand({ sweep: true })}`,
    ],
    count: 1,
    note: `See ${SEARCH_CONSOLE_REINSPECT_RUNBOOK}.`,
  };
}

/** `search_console_urls_stalled`: the job runs, but no page has had a new answer for
 *  `SEARCH_CONSOLE_STALE_DAYS`, or none ever did. */
export async function checkSearchConsoleUrlsStalled(
  db: Db,
  now: Date,
  enabled: boolean,
): Promise<CheckFinding> {
  if (!enabled) return SKIPPED;
  const [[ran], [newest]] = await Promise.all([
    // A row still in flight has no outcome, so it is not counted as a run here.
    db
      .select({ startedAt: max(jobRuns.startedAt) })
      .from(jobRuns)
      .where(and(eq(jobRuns.job, SEARCH_CONSOLE_URLS_JOB), ne(jobRuns.outcome, 'skipped'))),
    db
      .select({ checkedAt: max(searchConsoleUrlStatus.checkedAt) })
      .from(searchConsoleUrlStatus)
      .where(
        and(
          eq(searchConsoleUrlStatus.engine, 'google'),
          // A row with no verdict is a page Google never answered for.
          isNotNull(searchConsoleUrlStatus.verdict),
        ),
      ),
  ]);
  if (!ran?.startedAt) {
    return {
      lines: [],
      note: 'search-console-urls has never finished a run on this tier — nothing to measure',
    };
  }
  const last = newest?.checkedAt ?? null;
  if (last !== null && now.getTime() - Date.parse(last) <= SEARCH_CONSOLE_STALE_DAYS * 86_400_000) {
    return { lines: [], note: `newest Google inspection ${last}` };
  }
  return {
    lines: [
      `The Google index sweep is not progressing: ` +
        (last === null
          ? 'no page has ever had an answer. '
          : `the newest answer is from ${last}, more than ${SEARCH_CONSOLE_STALE_DAYS} days ago. `) +
        `The newest finished run started ${ran.startedAt}. Read its reason, then run the ` +
        `sweep: ${searchConsoleReinspectCommand({ sweep: true })}`,
    ],
    count: 1,
    note: `See ${SEARCH_CONSOLE_REINSPECT_RUNBOOK}.`,
  };
}
