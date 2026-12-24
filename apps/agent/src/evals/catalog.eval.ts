/**
 * The catalog chat question set (AECI-2493), as a Vitest eval suite.
 *
 * Run it with `pnpm --filter @aeci/agent evals`. It is not part of `test:unit`
 * or CI: `vitest.config.ts` collects `*.spec.ts` only, and this file is
 * `*.eval.ts`, collected by `vitest.evals.config.ts` alone.
 *
 * Dry mode (the default) runs the real agent and tools against a fake model and
 * spends nothing. Live mode drives a deployed agent over HTTP and spends real
 * money. It refuses to start without `EVAL_LIVE_APPROVED=yes` and prints the
 * expected cost first. Every switch is listed in `mode.ts`.
 *
 * Each case is one test. A case test fails only when the harness breaks. The
 * answer's verdict goes to the report, and the last test fails the run when
 * the set misses the pass mark. That keeps one wrong answer from hiding the
 * rest of the report behind a hundred red lines.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Driver } from './drivers/driver';
import { DryDriver } from './drivers/dry';
import { costBanner, createLiveDriver, resolveRunConfig } from './mode';
import { writeReports } from './report';
import { applyUsage, runCase, summarize, type CaseRun } from './runner';

const config = resolveRunConfig(process.env);

if (config.mode === 'live' || config.estimateOnly) console.log(`\n${costBanner(config)}\n`);

describe.skipIf(config.estimateOnly)(`catalog chat eval (${config.mode})`, () => {
  let driver: Driver | undefined;
  const runs: CaseRun[] = [];
  const startedAt = new Date().toISOString();
  const caseTimeout = (turns: number) =>
    config.live ? turns * config.live.turnTimeoutMs + 10_000 : 30_000;

  beforeAll(async () => {
    driver = config.mode === 'dry' ? await DryDriver.create() : createLiveDriver(config);
  }, 60_000);

  afterAll(async () => {
    await driver?.close();
  });

  for (const planned of config.runnable) {
    const { testCase } = planned;
    it(
      `${testCase.id}: ${testCase.tests}`,
      async () => {
        if (!driver) throw new Error('driver did not start');
        runs.push(await runCase(driver, planned, config));
      },
      caseTimeout(testCase.turns.length),
    );
  }

  it('meets the pass mark: at least 90% correct and no answer names a winner', async () => {
    // Usage last: a live run reads every record back from PostHog in one query.
    await config.usage.load?.(runs.flatMap((r) => r.traces));
    for (const run of runs) applyUsage(run, config.usage);
    const results = runs.map((r) => r.result);
    const summary = summarize(results, config.pending, {
      mode: config.mode,
      driver: driver?.name ?? 'none',
      recordSource: config.records.name,
      usageSource: config.usage.name,
      startedAt,
      checkSource: config.checks.name,
      checkers: config.checks.checkers,
    });
    const paths = await writeReports(config.reportDir, summary, results);
    console.log(
      `\n${summary.pass.passed ? 'PASS' : 'FAIL'}: ${summary.overall.correct}/${summary.overall.cases} correct, ` +
        `${summary.winnerCases.length} winner-naming case(s), ${summary.pending.length} pending.\n` +
        `Must-refuse: ${summary.refusals.byGate} refused by the gate, ${summary.refusals.byModel} by Sonnet, ` +
        `${summary.refusals.notRefused} not refused.\n` +
        summary.checkers
          .map(
            (c) =>
              `Accuracy check ${c.checker}: ${c.pass} pass, ${c.fail} fail, ${c.error} error, ` +
              `agreement ${c.agreement === null ? 'n/a' : `${Math.round(c.agreement * 100)}%`}, ` +
              `${c.falsePasses.length} false pass(es), ${c.falseFails.length} false fail(s).\n`,
          )
          .join('') +
        `Report: ${paths.markdown}\nData:   ${paths.json}\n`,
    );
    expect(summary.pass.reasons).toEqual([]);
    // PostHog ingests with a delay. The live usage read retries for up to two minutes.
  }, 300_000);
});
