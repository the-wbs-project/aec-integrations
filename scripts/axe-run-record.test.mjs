/**
 * `scripts/axe-run-record.mjs`, the durable per-run axe record (AECI-1682).
 * Runs under `node --test` from root `pnpm test:scripts`.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import {
  appendRecordFile,
  buildRecord,
  deployAxe,
  jobsFrom,
  knownAttempts,
  main,
  nightlyAxe,
  measuredSha,
  outcomeFromJobs,
  runnerAttempts,
  summaryPathsForAttempt,
} from './axe-run-record.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const REPO_URL = 'https://github.com/the-wbs-project/aec-integrations';

const ENV = {
  RUN_ID: '42',
  RUN_ATTEMPT: '1',
  REPO_URL,
  HEAD_SHA: 'feedfacefeedfacefeedfacefeedfacefeedface',
  BRANCH: 'aeci-1682-x',
  EVENT: 'pull_request',
  PR_NUMBERS: '1741',
  HEAD_REPOSITORY: 'the-wbs-project/aec-integrations',
  RECORDED_AT: '2026-12-09T10:00:00.000Z',
};

const job = (name, conclusion) => ({ name, conclusion });
const DEPLOY_JOBS = [
  job('Lint & typecheck', 'success'),
  job('E2E (shard 1/4)', 'success'),
  job('E2E (shard 2/4)', 'failure'),
  job('E2E (shard 3/4)', 'success'),
  job('E2E (shard 4/4)', 'success'),
  job('E2E + axe + edge-cache (local)', 'failure'),
];

/** The shape `apps/web/e2e/axe-summary-reporter.ts` writes. */
const scan = (url, serious = 0) => ({
  url,
  violationsByImpact: { critical: 0, serious, moderate: 0, minor: 0 },
  violations: serious ? [{ ruleId: 'color-contrast', impact: 'serious', nodes: 3 }] : [],
});
const MERGE_SHA = '0123456789abcdef0123456789abcdef01234567';
const SHARD_2 = {
  schemaVersion: 1,
  commitSha: MERGE_SHA,
  shard: '2/4',
  status: 'failed',
  tests: [
    {
      title: 'Product > has no violations',
      file: 'products.spec.ts',
      attempts: [
        { retry: 0, status: 'failed', scans: [scan('/products/revit', 1)] },
        { retry: 1, status: 'failed', scans: [scan('/products/revit', 1)] },
      ],
    },
  ],
};
const SHARD_1 = {
  schemaVersion: 1,
  commitSha: MERGE_SHA,
  shard: '1/4',
  status: 'passed',
  tests: [
    {
      title: 'Home > axe',
      file: 'smoke.spec.ts',
      attempts: [{ retry: 0, status: 'passed', scans: [scan('/'), scan('/browse')] }],
    },
  ],
};

/** The shape `apps/web/e2e-a11y/summary-reporter.ts` writes. */
const NIGHTLY = {
  schemaVersion: 1,
  generatedAt: '2026-11-19T05:40:00.000Z',
  commitSha: SHA,
  trigger: 'nightly',
  status: 'interrupted',
  totals: { passed: 2, failed: 1, skipped: 1, notRun: 1, expectedFailures: 0 },
  tests: [
    { title: 'home', route: '/', outcome: 'passed', reached: true },
    { title: 'browse', route: '/browse', outcome: 'failed', reached: true },
    { title: 'vendor portal', route: '/vendor/acme', outcome: 'skipped', reached: false },
    { title: 'admin', route: '/admin', outcome: 'not-run', reached: false },
    { title: 'account', route: '/account', outcome: 'failed', reached: false },
    { title: 'home again', route: '/', outcome: 'passed', reached: true },
    { title: 'about (skip)', route: '/about', outcome: 'skipped', reached: false },
    { title: 'about', route: '/about', outcome: 'passed', reached: true },
  ],
  axe: { violationsByImpact: null },
};

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'axe-run-record-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function sink() {
  let text = '';
  return {
    write: (s) => (text += s),
    get text() {
      return text;
    },
  };
}

test('jobsFrom reads one page or a slurped list of pages', () => {
  assert.deepEqual(jobsFrom({ jobs: [job('a', 'success')] }), [job('a', 'success')]);
  assert.deepEqual(jobsFrom([{ jobs: [job('a', null)] }, { jobs: [job('b', 'skipped')] }]), [
    job('a', null),
    job('b', 'skipped'),
  ]);
});

test('outcomeFromJobs: the gate decides, and no runner job means nothing to record', () => {
  assert.deepEqual(outcomeFromJobs(DEPLOY_JOBS, 'deploy-e2e'), {
    outcome: 'failed',
    runnerJobs: 4,
  });
  const docsOnly = [
    job('E2E (shard 1/4)', 'skipped'),
    job('E2E + axe + edge-cache (local)', 'skipped'),
  ];
  assert.equal(outcomeFromJobs(docsOnly, 'deploy-e2e'), null);
  assert.equal(outcomeFromJobs([job('Lint & typecheck', 'success')], 'deploy-e2e'), null);
  // Cancelled under the shards: the gate is skipped by `!cancelled()`.
  const cancelled = [
    job('E2E (shard 1/4)', 'cancelled'),
    job('E2E + axe + edge-cache (local)', 'skipped'),
  ];
  assert.deepEqual(outcomeFromJobs(cancelled, 'deploy-e2e'), {
    outcome: 'cancelled',
    runnerJobs: 1,
  });
  // The nightly's quiet-main skip leaves the suite skipped.
  assert.equal(
    outcomeFromJobs([job('Accessibility nightly suite', 'skipped')], 'a11y-nightly'),
    null,
  );
  assert.deepEqual(
    outcomeFromJobs([job('Accessibility nightly suite', 'success')], 'a11y-nightly'),
    {
      outcome: 'passed',
      runnerJobs: 1,
    },
  );
});

test('deployAxe lists every scanned URL and counts every scan, retries included', () => {
  const body = deployAxe([SHARD_2, SHARD_1]);
  assert.deepEqual(body.urlsChecked, ['/', '/browse', '/products/revit']);
  assert.equal(body.urlsNotChecked, null);
  assert.equal(body.axe.scans, 4);
  assert.deepEqual(body.axe.violationsByImpact, { critical: 0, serious: 2, moderate: 0, minor: 0 });
  assert.deepEqual(
    body.axe.violations.map((v) => [v.url, v.ruleId, v.retry, v.testStatus]),
    [
      ['/products/revit', 'color-contrast', 0, 'failed'],
      ['/products/revit', 'color-contrast', 1, 'failed'],
    ],
  );
  assert.deepEqual(body.tests, { withAxe: 2 });
});

test('nightlyAxe counts a route only when the test reached it', () => {
  const body = nightlyAxe(NIGHTLY);
  assert.deepEqual(body.urlsChecked, ['/', '/browse', '/about']);
  assert.deepEqual(body.urlsNotChecked, [
    { url: '/vendor/acme', reason: 'skipped' },
    { url: '/admin', reason: 'not-run' },
    // Failed before navigating (a session mint, say): not checked.
    { url: '/account', reason: 'not-reached' },
  ]);
  assert.equal(body.axe.violationsByImpact, null);
  assert.equal(body.tests.notRun, 1);
});

test('buildRecord carries the run facts, the attempt and the coverage', () => {
  const record = buildRecord({
    source: 'deploy-e2e',
    env: ENV,
    jobs: DEPLOY_JOBS,
    summaries: [SHARD_1, SHARD_2],
  });
  assert.deepEqual(Object.keys(record), [
    'schemaVersion',
    'recordedAt',
    'source',
    'runId',
    'runAttempt',
    'runUrl',
    'event',
    'branch',
    'commitSha',
    'headSha',
    'pullRequests',
    'headRepository',
    'outcome',
    'coverage',
    'urlsChecked',
    'urlsNotChecked',
    'tests',
    'axe',
  ]);
  assert.equal(record.runUrl, `${REPO_URL}/actions/runs/42/attempts/1`);
  assert.deepEqual(record.pullRequests, [1741]);
  // The tested merge commit, not the PR head.
  assert.equal(record.commitSha, MERGE_SHA);
  assert.equal(record.headSha, ENV.HEAD_SHA);
  assert.equal(record.outcome, 'failed');
  // Four shards ran, two left a summary: the line says detail is missing.
  assert.deepEqual(record.coverage, { runnerJobs: 4, summaries: 2, missing: [] });
  assert.equal(buildRecord({ source: 'deploy-e2e', env: ENV, jobs: [], summaries: [] }), null);
});

test('appendRecordFile keeps one line per attempt; a rerun adds a line', () => {
  const file = join(tempDir(), 'records.jsonl');
  const first = buildRecord({
    source: 'a11y-nightly',
    env: ENV,
    jobs: [job('Accessibility nightly suite', 'failure')],
    summaries: [NIGHTLY],
  });
  assert.equal(appendRecordFile(file, first), true);
  assert.equal(appendRecordFile(file, first), false);
  const rerun = buildRecord({
    source: 'a11y-nightly',
    env: { ...ENV, RUN_ATTEMPT: '2' },
    jobs: [job('Accessibility nightly suite', 'success')],
    summaries: [NIGHTLY],
  });
  assert.equal(appendRecordFile(file, rerun), true);
  const lines = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => [l.runAttempt, l.outcome]),
    [
      [1, 'failed'],
      [2, 'passed'],
    ],
  );
});

test('knownAttempts skips a corrupt line', () => {
  const keys = knownAttempts(
    '{"runId":1,"runAttempt":1}\nnot json\n\n{"runId":1,"runAttempt":2}\n',
  );
  assert.deepEqual([...keys], ['1:1', '1:2']);
});

test('main records a deploy run from shard artifacts and a jobs list', () => {
  const dir = tempDir();
  const artifacts = join(dir, 'artifacts');
  for (const [name, body] of [
    ['e2e-axe-1-1', SHARD_1],
    ['e2e-axe-1-2', SHARD_2],
  ]) {
    mkdirSync(join(artifacts, name), { recursive: true });
    writeFileSync(join(artifacts, name, 'e2e-axe-summary.json'), JSON.stringify(body));
  }
  const jobsPath = join(dir, 'jobs.json');
  writeFileSync(jobsPath, JSON.stringify([{ jobs: DEPLOY_JOBS }]));
  const file = join(dir, 'records.jsonl');
  const out = sink();
  const argv = [
    'record',
    '--source',
    'deploy-e2e',
    '--jobs',
    jobsPath,
    '--artifacts',
    artifacts,
    '--file',
    file,
  ];
  assert.equal(main(argv, ENV, out, sink()), 0);
  assert.match(out.text, /recorded deploy-e2e .* \(failed, 3 URLs\)/);
  const line = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(line.urlsChecked, ['/', '/browse', '/products/revit']);
  const again = sink();
  assert.equal(main(argv, ENV, again, sink()), 0);
  assert.match(again.text, /already recorded/);
});

test('main writes nothing when axe did not run', () => {
  const dir = tempDir();
  const jobsPath = join(dir, 'jobs.json');
  writeFileSync(jobsPath, JSON.stringify({ jobs: [job('E2E (shard 1/4)', 'skipped')] }));
  const file = join(dir, 'records.jsonl');
  const out = sink();
  const argv = [
    'record',
    '--source',
    'deploy-e2e',
    '--jobs',
    jobsPath,
    '--artifacts',
    join(dir, 'none'),
    '--file',
    file,
  ];
  assert.equal(main(argv, ENV, out, sink()), 0);
  assert.match(out.text, /nothing to record/);
  assert.throws(() => readFileSync(file));
});

test('main rejects bad flags and missing run facts', () => {
  const err = sink();
  assert.equal(main(['append'], ENV, sink(), err), 2);
  assert.equal(
    main(['record', '--source', 'x', '--jobs', 'j', '--artifacts', 'a'], ENV, sink(), sink()),
    2,
  );
  assert.equal(main(['record', '--jobs', 'j', '--artifacts', 'a'], ENV, sink(), sink()), 2);
  const missing = sink();
  assert.equal(
    main(
      ['record', '--source', 'a11y-nightly', '--jobs', 'j', '--artifacts', 'a'],
      { RUN_ID: '42' },
      sink(),
      missing,
    ),
    2,
  );
  assert.match(missing.text, /RUN_ATTEMPT, REPO_URL/);
});

test('main fails loudly on a missing jobs list', () => {
  const dir = tempDir();
  const argv = [
    'record',
    '--source',
    'a11y-nightly',
    '--jobs',
    join(dir, 'nope.json'),
    '--artifacts',
    dir,
  ];
  assert.equal(main(argv, ENV, sink(), sink()), 1);
});

test('measuredSha is the one commit the summaries name, else null', () => {
  assert.equal(measuredSha([SHARD_1, SHARD_2]), MERGE_SHA);
  assert.equal(measuredSha([{ commitSha: 'a' }, { commitSha: 'b' }]), null);
  assert.equal(measuredSha([]), null);
});

test('runnerAttempts reads each shard job and the attempt it ran in', () => {
  const jobs = [
    { name: 'E2E (shard 1/4)', conclusion: 'success', run_attempt: 1 },
    { name: 'E2E (shard 2/4)', conclusion: 'failure', run_attempt: 2 },
    { name: 'E2E (shard 3/4)', conclusion: 'skipped', run_attempt: 2 },
  ];
  assert.deepEqual(
    [...runnerAttempts(jobs, 'deploy-e2e', 2)],
    [
      ['1', 1],
      ['2', 2],
    ],
  );
  assert.deepEqual(
    [...runnerAttempts([job('Accessibility nightly suite', 'success')], 'a11y-nightly', 3)],
    [['', 3]],
  );
});

test('summaryPathsForAttempt never covers a re-run shard with an older upload', () => {
  const paths = [
    'a/e2e-axe-1-1/e2e-axe-summary.json',
    'a/e2e-axe-1-2/e2e-axe-summary.json',
    'a/e2e-axe-1-3/e2e-axe-summary.json',
    'a/e2e-axe-3-3/e2e-axe-summary.json',
  ];
  // Attempt 2 re-ran shard 2, which died before uploading. Shard 1 was reused
  // from attempt 1. Shard 3 is not in the jobs list.
  const runners = new Map([
    ['1', 1],
    ['2', 2],
  ]);
  const { paths: chosen, missing } = summaryPathsForAttempt(paths, 2, runners);
  assert.deepEqual(chosen.sort(), [
    'a/e2e-axe-1-1/e2e-axe-summary.json',
    'a/e2e-axe-1-3/e2e-axe-summary.json',
  ]);
  assert.deepEqual(missing, ['2']);
  assert.deepEqual(summaryPathsForAttempt(['local/e2e-axe-summary.json'], 1).paths, [
    'local/e2e-axe-summary.json',
  ]);
});
