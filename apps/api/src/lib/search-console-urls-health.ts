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

import { and, desc, eq, max, ne } from 'drizzle-orm';

import type { Db } from '../db/client';
import { jobRuns, searchConsoleUrlStatus } from '../db/schema';
import type { CheckFinding } from './data-quality';
import { lastScheduledSearchConsoleRun } from './search-console-health';
import { SEARCH_CONSOLE_STALE_DAYS } from './search-console-pages';
import {
  readCatalogPageStatus,
  SEARCH_CONSOLE_URLS_JOB,
  type UrlStatusChunkResult,
  type UrlStatusTarget,
} from './search-console-urls';
import { SEARCH_INGEST_WWW_ORIGIN } from './search-ingest';

/** The runbook entry every alert points to. */
export const SEARCH_CONSOLE_REINSPECT_RUNBOOK =
  'docs/runbooks/alerts.md "Re-inspect pages in Google"';

/** Failing pages named in one alert reason. The `job_runs` detail has up to 20. */
const REASON_URLS_MAX = 8;

const SKIPPED: CheckFinding = {
  lines: [],
  skipped: true,
  note: 'skipped — this tier does not run the Google URL Inspection sweep (no GSC_SA_KEY_JSON, INDEXNOW_KEY or PUBLIC_SITE_URL)',
};

const pathOf = (url: string) =>
  url.startsWith(`${SEARCH_INGEST_WWW_ORIGIN}/`) ? url.slice(SEARCH_INGEST_WWW_ORIGIN.length) : url;

/** The paste-ready production command: named pages, one vendor, everything, or the
 *  scheduled sweep again. */
export function searchConsoleReinspectCommand(
  input: { urls: readonly string[] } | { vendor: string } | { all: true } | { sweep: true },
): string {
  const what =
    'urls' in input
      ? `--urls ${input.urls.map(pathOf).join(',')}`
      : 'vendor' in input
        ? `--vendor ${input.vendor}`
        : 'all' in input
          ? '--all'
          : '--sweep';
  return `pnpm --filter @aeci/api ops:search-console-reinspect -- --env production ${what} --apply --allow-production`;
}

/**
 * Why a message is not clean, for the failure email: the cause, the pages with no new
 * answer, and the command that asks again. Null for a clean message.
 */
export function searchConsoleUrlsAlertReason(
  result: UrlStatusChunkResult,
  target: UrlStatusTarget,
  extra: { chainEnqueueFailed?: boolean } = {},
): string | null {
  const bad = result.outcome === 'partial' || result.outcome === 'failed';
  if (!bad && !extra.chainEnqueueFailed) return null;

  const causes = new Set<string>();
  if (bad) causes.add(result.reason ?? result.outcome);
  if (extra.chainEnqueueFailed) causes.add('chain_enqueue_failed');
  for (const f of result.failures) causes.add(f.outcome);

  const named = result.failures.map((f) => pathOf(f.url));
  const shown = named.slice(0, REASON_URLS_MAX);
  const more = result.failed > shown.length ? ` and ${result.failed - shown.length} more` : '';
  // Every failing page is named and nothing else was left: ask for exactly those.
  // Otherwise repeat the run. Its pages kept their old date, so they come first.
  const command =
    result.failed > 0 && result.failed <= shown.length && result.left === 0
      ? searchConsoleReinspectCommand({ urls: shown })
      : target.kind === 'vendor'
        ? searchConsoleReinspectCommand({ vendor: target.slug })
        : searchConsoleReinspectCommand(target.kind === 'all' ? { all: true } : { sweep: true });

  return [
    `search-console-urls did not finish clean: ${[...causes].sort().join(' ')}.`,
    named.length > 0 ? `Not updated: ${shown.join(', ')}${more}.` : 'No page is named.',
    ...(result.left > 0 ? [`Not asked: ${result.left} page(s).`] : []),
    `Budget: ${result.budget.usedAfter} of ${result.budget.limit} requests used in 24 hours.`,
    `Ask again: ${command}`,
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
      .where(eq(searchConsoleUrlStatus.engine, 'google')),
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
