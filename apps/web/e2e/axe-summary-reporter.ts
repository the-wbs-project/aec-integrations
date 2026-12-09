/**
 * AECI-1682: writes `apps/web/e2e-axe-summary.json` at the end of an e2e run (one
 * per CI shard). `deploy.yml` uploads it as `e2e-axe-<attempt>-<shard>`, and the
 * `axe-record.yml` workflow folds the shards into one line of the dated axe-run
 * record (`scripts/axe-run-record.mjs`).
 *
 * Each test lists every attempt (a CI retry is a second attempt) with its status
 * and the axe scans that attempt ran (`axe-capture.ts`). Tests with no scan are
 * left out; they checked no page with axe.
 *
 * `schemaVersion` changes only when a field changes meaning or goes away.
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

import { AXE_ATTACHMENT, type AxeScan } from './axe-capture';

/** The env the summary reads. Not `NodeJS.ProcessEnv`, which the app augments with required keys. */
export type SummaryEnv = Readonly<Record<string, string | undefined>>;

export const AXE_SUMMARY_FILE = 'e2e-axe-summary.json';

export interface E2eAxeSummary {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  /**
   * The commit the shard tested: `GITHUB_SHA`. On a pull request that is GitHub's
   * merge commit, which the shard checked out, not the PR head. `null` off CI.
   */
  readonly commitSha: string | null;
  /** `1/4` style, from `--shard`; `null` for an unsharded run. */
  readonly shard: string | null;
  /** Playwright's overall status: passed, failed, timedout or interrupted. */
  readonly status: FullResult['status'];
  readonly tests: ReadonlyArray<{
    readonly title: string;
    readonly file: string;
    readonly attempts: ReadonlyArray<{
      readonly retry: number;
      readonly status: TestResult['status'];
      readonly scans: readonly AxeScan[];
    }>;
  }>;
}

export function scansOf(result: TestResult): AxeScan[] {
  const scans: AxeScan[] = [];
  for (const attachment of result.attachments) {
    if (attachment.name !== AXE_ATTACHMENT || !attachment.body) continue;
    try {
      const parsed: unknown = JSON.parse(attachment.body.toString('utf8'));
      if (Array.isArray(parsed)) scans.push(...(parsed as AxeScan[]));
    } catch {
      // A malformed attachment is skipped; the record keeps what parsed.
    }
  }
  return scans;
}

export function buildAxeSummary(
  tests: readonly TestCase[],
  status: FullResult['status'],
  shard: string | null,
  env: SummaryEnv = {},
  now: Date = new Date(),
): E2eAxeSummary {
  const rows = [];
  for (const test of tests) {
    const attempts = test.results.map((result) => ({
      retry: result.retry,
      status: result.status,
      scans: scansOf(result),
    }));
    if (!attempts.some((a) => a.scans.length > 0)) continue;
    rows.push({
      // Drop the root, project and file. Keep the describe blocks and the test.
      title: test.titlePath().slice(3).join(' > '),
      file: test.location.file.split(/[\\/]e2e[\\/]/).at(-1) ?? test.location.file,
      attempts,
    });
  }
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    commitSha: env['GITHUB_SHA'] || null,
    shard,
    status,
    tests: rows,
  };
}

export default class AxeSummaryReporter implements Reporter {
  private outFile = AXE_SUMMARY_FILE;
  private root: Suite | null = null;
  private shard: string | null = null;

  onBegin(config: FullConfig, suite: Suite): void {
    this.root = suite;
    this.shard = config.shard ? `${config.shard.current}/${config.shard.total}` : null;
    // Next to the config file: `apps/web/e2e-axe-summary.json`.
    const configDir = config.configFile ? dirname(config.configFile) : process.cwd();
    this.outFile = join(configDir, AXE_SUMMARY_FILE);
  }

  onEnd(result: FullResult): void {
    const tests = this.root?.allTests() ?? [];
    // `--list`, or a run that died before its first test: write nothing. The
    // record then says no summary arrived for this shard, which is the truth.
    if (!tests.some((t) => t.results.length > 0)) return;
    const summary = buildAxeSummary(tests, result.status, this.shard, process.env);
    writeFileSync(this.outFile, `${JSON.stringify(summary)}\n`);
    const scans = summary.tests.reduce(
      (n, t) => n + t.attempts.reduce((m, a) => m + a.scans.length, 0),
      0,
    );
    console.log(`[e2e-axe] ${this.outFile}: ${scans} axe scans in ${summary.tests.length} tests.`);
  }

  printsToStdio(): boolean {
    return false;
  }
}
