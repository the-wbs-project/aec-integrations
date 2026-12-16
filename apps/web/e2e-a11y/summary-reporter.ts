/**
 * AECI-1875: writes `apps/web/a11y-nightly-summary.json` at the end of a nightly run.
 *
 * The file is a run artifact. The alert (`scripts/a11y-nightly-alert.mjs`) reads it
 * to name the failing surfaces. The `axe-record.yml` workflow reads it for the dated
 * axe-run record (AECI-1682, `scripts/axe-run-record.mjs`): the date, the commit,
 * the routes checked, the routes skipped or never reached, and the counts.
 *
 * `axe.violationsByImpact` stays `null` until AECI-1876 adds the axe sweep.
 * `schemaVersion` changes only when a field changes meaning or goes away.
 *
 * Env: `A11Y_COMMIT_SHA` (falls back to `GITHUB_SHA`), `A11Y_TRIGGER` (`nightly`
 * or `manual`, default `manual`), and the Actions run variables for `runUrl`.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from '@playwright/test/reporter';
import { NAVIGATIONS_ATTACHMENT, pathOf } from '../e2e/axe-capture';
import { KNOWN_FAILURE_ANNOTATION } from './known-failure';

/** The env the summary reads. Not `NodeJS.ProcessEnv`, which the app augments with required keys. */
export type SummaryEnv = Readonly<Record<string, string | undefined>>;

export const SUMMARY_FILE = 'a11y-nightly-summary.json';

/**
 * `skipped` means the test started and skipped itself (no credentials, say).
 * `not-run` means the run ended before the test started (interrupted, or a
 * `--max-failures` stop). Neither checked its route.
 */
export type TestOutcome =
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'not-run'
  | 'expected-failure'
  | 'flaky';

export interface A11yNightlySummary {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly commitSha: string | null;
  readonly trigger: 'nightly' | 'manual';
  readonly runUrl: string | null;
  /** Playwright's overall status: passed, failed, timedout or interrupted. */
  readonly status: FullResult['status'];
  readonly totals: {
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
    readonly notRun: number;
    readonly expectedFailures: number;
  };
  readonly tests: ReadonlyArray<{
    readonly title: string;
    readonly surfaceId: string | null;
    readonly route: string | null;
    readonly outcome: TestOutcome;
    /**
     * Whether the test's last attempt committed a document at its route (path and
     * query, or path alone when the route has no query). `false` when it failed
     * before navigating, or a redirect took it elsewhere. `null` without a route.
     */
    readonly reached: boolean | null;
    readonly knownFailure: string | null;
  }>;
  readonly axe: { readonly violationsByImpact: null };
}

function annotation(test: TestCase, result: TestResult | undefined, type: string): string | null {
  const found = [...(result?.annotations ?? []), ...test.annotations].find((a) => a.type === type);
  return found?.description ?? null;
}

/** Paths the result's pages committed, from the shared fixture's attachment. */
export function navigationsOf(result: TestResult | undefined): string[] {
  const found: string[] = [];
  for (const attachment of result?.attachments ?? []) {
    if (attachment.name !== NAVIGATIONS_ATTACHMENT || !attachment.body) continue;
    try {
      const parsed: unknown = JSON.parse(attachment.body.toString('utf8'));
      if (Array.isArray(parsed)) found.push(...parsed.filter((p) => typeof p === 'string'));
    } catch {
      // A malformed attachment proves nothing; the route counts as not reached.
    }
  }
  return found;
}

/** Did any committed document match the route? A route without a query ignores the query. */
export function reachedRoute(route: string, visited: readonly string[]): boolean {
  const wanted = pathOf(`http://x${route}`);
  const wantedPath = wanted.split('?')[0];
  const hasQuery = wanted.includes('?');
  return visited.some((v) => (hasQuery ? v === wanted : v.split('?')[0] === wantedPath));
}

function outcomeOf(test: TestCase): TestOutcome {
  // Playwright reports a test the run never reached as `skipped` too.
  if (test.results.length === 0) return 'not-run';
  switch (test.outcome()) {
    case 'skipped':
      return 'skipped';
    case 'flaky':
      return 'flaky';
    case 'unexpected':
      return 'failed';
    case 'expected':
      return test.expectedStatus === 'failed' ? 'expected-failure' : 'passed';
  }
}

function runUrl(env: SummaryEnv): string | null {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = env;
  if (!GITHUB_SERVER_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID) return null;
  return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
}

export function buildSummary(
  tests: readonly TestCase[],
  status: FullResult['status'],
  env: SummaryEnv,
  now: Date = new Date(),
): A11yNightlySummary {
  const rows = tests.map((test) => {
    const last = test.results.at(-1);
    const route = annotation(test, last, 'route');
    return {
      // Drop the root, project and file. Keep the describe blocks and the test.
      title: test.titlePath().slice(3).join(' > '),
      surfaceId: annotation(test, last, 'surface'),
      route,
      outcome: outcomeOf(test),
      reached: route === null ? null : reachedRoute(route, navigationsOf(last)),
      knownFailure: annotation(test, last, KNOWN_FAILURE_ANNOTATION),
    };
  });
  const count = (...outcomes: TestOutcome[]): number =>
    rows.filter((r) => outcomes.includes(r.outcome)).length;
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    commitSha: env['A11Y_COMMIT_SHA'] || env['GITHUB_SHA'] || null,
    trigger: env['A11Y_TRIGGER'] === 'nightly' ? 'nightly' : 'manual',
    runUrl: runUrl(env),
    status,
    totals: {
      passed: count('passed', 'flaky'),
      failed: count('failed'),
      skipped: count('skipped'),
      notRun: count('not-run'),
      expectedFailures: count('expected-failure'),
    },
    tests: rows,
    axe: { violationsByImpact: null },
  };
}

export default class SummaryReporter implements Reporter {
  private outFile = SUMMARY_FILE;
  private root: Suite | null = null;

  onBegin(config: FullConfig, suite: Suite): void {
    // Every test in the run, including any an interrupted run never reached.
    this.root = suite;
    // Next to the config file, so the path is `apps/web/a11y-nightly-summary.json`
    // whatever directory the run started from.
    const configDir = config.configFile ? dirname(config.configFile) : process.cwd();
    this.outFile = join(configDir, SUMMARY_FILE);
  }

  onEnd(result: FullResult): void {
    const tests = this.root?.allTests() ?? [];
    // `--list` and a run that died before its first test reach here with no
    // results. Write nothing then: the alert treats a missing file as "no test
    // summary, see the run log", which is the truth.
    if (!tests.some((t) => t.results.length > 0)) return;
    const summary = buildSummary(tests, result.status, process.env);
    writeFileSync(this.outFile, `${JSON.stringify(summary, null, 2)}\n`);
    const t = summary.totals;
    console.log(
      `[a11y-nightly] ${this.outFile}: ${t.passed} passed, ${t.failed} failed, ` +
        `${t.skipped} skipped, ${t.expectedFailures} known failures.`,
    );
  }

  printsToStdio(): boolean {
    return false;
  }
}
