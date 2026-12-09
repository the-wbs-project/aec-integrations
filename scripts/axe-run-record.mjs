#!/usr/bin/env node
/**
 * Durable record of every CI axe run (AECI-1682).
 *
 * Counsel (Q40) asked for dated records of every axe run and every manual pass. The
 * manual audits live in `docs/ACCESSIBILITY_AUDIT.md`. CI runs were GitHub Actions
 * artifacts that GitHub deletes after 7 to 30 days. Each run attempt now appends
 * one line to `axe-run-records.jsonl` on the `axe-records` branch, where git
 * history keeps it.
 *
 * WHO CALLS IT. `.github/workflows/axe-record.yml`, on `workflow_run` completion of
 * `deploy` (the PR and post-merge e2e + axe lane) and `a11y-nightly`. That workflow
 * runs from `main` with a write token even when the measured run was a fork PR. It
 * downloads the measured run's jobs list and summary artifacts, then calls
 * `record`. Artifact content is data from the measured run; it is only parsed and
 * re-serialised here, never executed.
 *
 * WHAT A LINE HOLDS. The run facts (date, commit, branch, event, PRs, run URL with
 * attempt), the outcome of the job that ran axe, every URL checked, and the axe
 * results:
 *   - `deploy-e2e`: every `new AxeBuilder().analyze()` scan the e2e suite ran
 *     (`apps/web/e2e/axe-capture.ts`), from each shard's `e2e-axe-summary.json`.
 *     Counts sum every scan of every attempt, CI retries included, and say what
 *     axe returned, not what the spec asserted.
 *   - `a11y-nightly`: the surface routes from `a11y-nightly-summary.json`. Routes
 *     whose test was skipped or never reached are listed apart, not as checked.
 *     `axe.violationsByImpact` stays `null` until AECI-1876 adds the axe sweep.
 *
 * ONE LINE PER RUN ATTEMPT. Identity is run id plus attempt, so a rerun after a red
 * attempt adds a line and the red one stays. Recording the same attempt twice is a
 * no-op. A run whose axe job never started (docs-only, lite lane, quiet-main skip)
 * writes nothing. No dependencies, so the job needs no `pnpm install`.
 *
 * Usage:
 *   node scripts/axe-run-record.mjs record --source <deploy-e2e|a11y-nightly>
 *     --jobs <jobs.json> --artifacts <dir> [--file <path>]
 *
 * Env (from `github.event.workflow_run`):
 *   RUN_ID, RUN_ATTEMPT   Required. The measured run and its attempt.
 *   REPO_URL              Required. `https://github.com/<owner>/<repo>`.
 *   HEAD_SHA              The run's `head_sha`: the PR head on a pull request.
 *                         The tested commit comes from the summaries instead,
 *                         because a PR run tests GitHub's merge commit.
 *   BRANCH                The branch (`head_branch`). A fork's branch name is
 *                         attacker-chosen text; it is stored as JSON, nothing more.
 *   EVENT                 `pull_request`, `push`, `schedule`, `workflow_dispatch`.
 *   PR_NUMBERS            Comma-separated PR numbers; empty for a fork PR.
 *   HEAD_REPOSITORY       `owner/repo` of the head; differs from the base for a fork.
 *   RECORDED_AT           When the record was written; defaults to now.
 *
 * Exit codes: 0 done (or nothing to record), 1 a file operation failed,
 * 2 a flag or a required env var is wrong.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RECORD_FILE = 'axe-run-records.jsonl';
export const SCHEMA_VERSION = 1;
export const IMPACTS = ['critical', 'serious', 'moderate', 'minor'];

/** Per source: the job that gates the axe result, the jobs that ran it, the summary file. */
export const SOURCES = {
  'deploy-e2e': {
    gateJob: 'E2E + axe + edge-cache (local)',
    runnerJobPrefix: 'E2E (shard ',
    summaryFile: 'e2e-axe-summary.json',
  },
  'a11y-nightly': {
    gateJob: 'Accessibility nightly suite',
    runnerJobPrefix: 'Accessibility nightly suite',
    summaryFile: 'a11y-nightly-summary.json',
  },
};

/** Job conclusions where the job did not run, so there is nothing to record. */
const NOT_RUN = new Set([null, undefined, '', 'skipped']);

const OUTCOME = {
  success: 'passed',
  failure: 'failed',
  timed_out: 'failed',
  cancelled: 'cancelled',
};

/** The `jobs` array from `gh api .../jobs`, one page or a `--slurp` of pages. */
export function jobsFrom(parsed) {
  const pages = Array.isArray(parsed) ? parsed : [parsed];
  return pages.flatMap((page) => (Array.isArray(page?.jobs) ? page.jobs : []));
}

/**
 * Did axe run in this attempt, and with what result? `null` when no runner job
 * started. The gate's conclusion wins; when the gate never ran (the run was
 * cancelled under the shards) the outcome is `cancelled`.
 */
export function outcomeFromJobs(jobs, source) {
  const { gateJob, runnerJobPrefix } = SOURCES[source];
  const runners = jobs.filter((j) => j.name?.startsWith(runnerJobPrefix));
  const ran = runners.filter((j) => !NOT_RUN.has(j.conclusion));
  if (ran.length === 0) return null;
  const gate = jobs.find((j) => j.name === gateJob);
  const outcome =
    gate && !NOT_RUN.has(gate.conclusion)
      ? (OUTCOME[gate.conclusion] ?? gate.conclusion)
      : 'cancelled';
  return { outcome, runnerJobs: ran.length };
}

/** Every file named `name` under `dir`, in path order. */
export function findFiles(dir, name) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...findFiles(path, name));
    else if (entry === name) found.push(path);
  }
  return found;
}

/**
 * Per runner job that ran, its shard key (`'1'`..`'4'`, `''` for the nightly suite)
 * and the attempt it ran in. The jobs API gives each job its own `run_attempt`, so
 * a job a "re-run failed jobs" attempt reused keeps its earlier attempt.
 */
export function runnerAttempts(jobs, source, attempt) {
  const { runnerJobPrefix } = SOURCES[source];
  const found = new Map();
  for (const job of jobs) {
    if (!job.name?.startsWith(runnerJobPrefix) || NOT_RUN.has(job.conclusion)) continue;
    const shard = /shard (\d+)\//.exec(job.name)?.[1] ?? '';
    found.set(shard, Number(job.run_attempt) || attempt);
  }
  return found;
}

/**
 * The summaries that describe one attempt, and the runner jobs with none.
 * Artifacts are named `<prefix>-<attempt>[-<shard>]` and downloaded one directory
 * each. A runner job's summary must come from the attempt that job ran in: a shard
 * re-run that died before uploading is missing, never covered by an older upload.
 * A shard absent from the jobs list falls back to its latest attempt at or before
 * this one. A file outside such a directory is taken as it is.
 */
export function summaryPathsForAttempt(paths, attempt, runners = new Map()) {
  const chosen = new Map();
  const loose = [];
  for (const path of paths) {
    const match = /-(\d+)(?:-(\d+))?$/.exec(basename(dirname(path)));
    if (!match) {
      loose.push(path);
      continue;
    }
    const fileAttempt = Number(match[1]);
    const shard = match[2] ?? '';
    const ranIn = runners.get(shard);
    if (ranIn !== undefined ? fileAttempt !== ranIn : fileAttempt > attempt) continue;
    const held = chosen.get(shard);
    if (!held || held.attempt < fileAttempt) chosen.set(shard, { attempt: fileAttempt, path });
  }
  const missing = [...runners.keys()].filter((shard) => !chosen.has(shard)).sort();
  return { paths: [...loose, ...[...chosen.values()].map((c) => c.path)], missing };
}

function readJson(path, warnings) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    warnings.push(`unreadable summary ${path}: ${err.message}`);
    return null;
  }
}

function zeroByImpact() {
  return Object.fromEntries(IMPACTS.map((i) => [i, 0]));
}

function pushUnique(list, value) {
  if (value && !list.includes(value)) list.push(value);
}

/** The axe half of a deploy-e2e line, from the shards' `e2e-axe-summary.json`. */
export function deployAxe(summaries) {
  const urlsChecked = [];
  const byImpact = zeroByImpact();
  const violations = [];
  let scans = 0;
  let tests = 0;
  // Shard order (`1/4` before `2/4`), so the URL list reads the same every run.
  const shardNo = (s) => Number.parseInt(String(s?.shard ?? ''), 10) || 0;
  const ordered = [...summaries].sort((a, b) => shardNo(a) - shardNo(b));
  for (const summary of ordered) {
    for (const test of summary?.tests ?? []) {
      tests += 1;
      for (const attempt of test.attempts ?? []) {
        for (const scan of attempt.scans ?? []) {
          scans += 1;
          pushUnique(urlsChecked, scan.url);
          for (const impact of IMPACTS) byImpact[impact] += scan.violationsByImpact?.[impact] ?? 0;
          for (const v of scan.violations ?? []) {
            violations.push({
              url: scan.url,
              ruleId: v.ruleId,
              impact: v.impact ?? null,
              nodes: v.nodes ?? 0,
              test: test.title,
              retry: attempt.retry ?? 0,
              testStatus: attempt.status ?? null,
            });
          }
        }
      }
    }
  }
  return {
    urlsChecked,
    urlsNotChecked: null,
    tests: { withAxe: tests },
    axe: { scans, violationsByImpact: byImpact, violations },
  };
}

/** The axe half of an a11y-nightly line, from `a11y-nightly-summary.json`. */
export function nightlyAxe(summary) {
  const urlsChecked = [];
  const urlsNotChecked = [];
  for (const test of summary?.tests ?? []) {
    if (!test.route) continue;
    // Only the fixture's navigation evidence counts. A failed test may have died
    // minting a session, and a redirect lands somewhere else.
    if (test.reached === true) {
      pushUnique(urlsChecked, test.route);
    } else if (!urlsNotChecked.some((u) => u.url === test.route)) {
      const reason =
        test.outcome === 'skipped' || test.outcome === 'not-run' ? test.outcome : 'not-reached';
      urlsNotChecked.push({ url: test.route, reason });
    }
  }
  // A route skipped by one test but checked by another was checked.
  const notChecked = urlsNotChecked.filter((u) => !urlsChecked.includes(u.url));
  return {
    urlsChecked,
    urlsNotChecked: notChecked,
    tests: summary?.totals ?? null,
    axe: {
      scans: null,
      // Copied verbatim, never invented: `null` until AECI-1876.
      violationsByImpact: summary?.axe?.violationsByImpact ?? null,
      violations: null,
    },
  };
}

function prNumbers(raw) {
  return String(raw ?? '')
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/** One record, in the documented key order. */
/** The commit the summaries say they tested; `null` when none says, or they disagree. */
export function measuredSha(summaries) {
  const shas = [...new Set(summaries.map((s) => s?.commitSha).filter(Boolean))];
  return shas.length === 1 ? shas[0] : null;
}

export function buildRecord({ source, env, jobs, summaries, missing = [], now = new Date() }) {
  const ran = outcomeFromJobs(jobs, source);
  if (!ran) return null;
  const runId = Number.parseInt(env['RUN_ID'], 10);
  const runAttempt = Number.parseInt(env['RUN_ATTEMPT'], 10);
  const body = source === 'deploy-e2e' ? deployAxe(summaries) : nightlyAxe(summaries[0] ?? null);
  return {
    schemaVersion: SCHEMA_VERSION,
    recordedAt: env['RECORDED_AT'] || now.toISOString(),
    source,
    runId,
    runAttempt,
    runUrl: `${env['REPO_URL']}/actions/runs/${runId}/attempts/${runAttempt}`,
    event: env['EVENT'] || null,
    branch: env['BRANCH'] || null,
    // What was tested: on a PR, GitHub's merge commit. `headSha` is the PR head.
    commitSha: measuredSha(summaries),
    headSha: env['HEAD_SHA'] || null,
    pullRequests: prNumbers(env['PR_NUMBERS']),
    headRepository: env['HEAD_REPOSITORY'] || null,
    outcome: ran.outcome,
    // How many jobs ran axe, how many summaries the line read, and which runner
    // jobs left none (shard numbers; `""` is the nightly suite). A reused job's
    // summary comes from the earlier attempt it ran in.
    coverage: { runnerJobs: ran.runnerJobs, summaries: summaries.length, missing },
    urlsChecked: body.urlsChecked,
    urlsNotChecked: body.urlsNotChecked,
    tests: body.tests,
    axe: body.axe,
  };
}

/** `runId:attempt` keys already recorded. A corrupt line is skipped, never fatal. */
export function knownAttempts(content) {
  const found = new Set();
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed.runId && parsed.runAttempt) found.add(`${parsed.runId}:${parsed.runAttempt}`);
    } catch {
      continue;
    }
  }
  return found;
}

/** Append one line, unless the attempt is already recorded. Returns whether it appended. */
export function appendRecordFile(filePath, record) {
  if (existsSync(filePath)) {
    const known = knownAttempts(readFileSync(filePath, 'utf8'));
    if (known.has(`${record.runId}:${record.runAttempt}`)) return false;
  }
  appendFileSync(filePath, `${JSON.stringify(record)}\n`);
  return true;
}

const USAGE =
  'node scripts/axe-run-record.mjs record --source <deploy-e2e|a11y-nightly> ' +
  '--jobs <jobs.json> --artifacts <dir> [--file <path>]';
const FLAGS = new Set(['--source', '--jobs', '--artifacts', '--file']);

function parseArgs(argv) {
  if (argv[0] !== 'record') return { error: USAGE };
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) return { error: `unexpected argument: ${arg}. ${USAGE}` };
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (!FLAGS.has(key)) return { error: `unknown flag: ${key}. ${USAGE}` };
    if (!value) return { error: `missing value for ${key}. ${USAGE}` };
    flags[key.slice(2)] = value;
  }
  for (const required of ['source', 'jobs', 'artifacts']) {
    if (!flags[required]) return { error: `missing --${required}. ${USAGE}` };
  }
  if (!SOURCES[flags.source]) {
    return { error: `--source is one of ${Object.keys(SOURCES).join(', ')}. ${USAGE}` };
  }
  return { flags };
}

/** The CLI. Returns the exit code. */
export function main(argv, env, stdout = process.stdout, stderr = process.stderr) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const { source, artifacts } = parsed.flags;
  const file = parsed.flags.file ?? RECORD_FILE;
  const missing = ['RUN_ID', 'RUN_ATTEMPT', 'REPO_URL'].filter(
    (k) => !env[k] || (k !== 'REPO_URL' && !/^\d+$/.test(env[k])),
  );
  if (missing.length > 0) {
    stderr.write(`missing or invalid: ${missing.join(', ')}.\n`);
    return 2;
  }
  const warnings = [];
  const jobsJson = existsSync(parsed.flags.jobs) ? readJson(parsed.flags.jobs, warnings) : null;
  if (!jobsJson) {
    stderr.write(`no readable jobs list at ${parsed.flags.jobs}. ${warnings.join(' ')}\n`);
    return 1;
  }
  const attempt = Number(env.RUN_ATTEMPT);
  const jobs = jobsFrom(jobsJson);
  const selected = summaryPathsForAttempt(
    findFiles(artifacts, SOURCES[source].summaryFile),
    attempt,
    runnerAttempts(jobs, source, attempt),
  );
  const summaries = selected.paths.map((path) => readJson(path, warnings)).filter(Boolean);
  for (const w of warnings) stdout.write(`warning: ${w}\n`);
  const record = buildRecord({ source, env, jobs, summaries, missing: selected.missing });
  if (!record) {
    stdout.write(
      `axe did not run in ${source} run ${env.RUN_ID} attempt ${env.RUN_ATTEMPT}; nothing to record.\n`,
    );
    return 0;
  }
  let appended;
  try {
    appended = appendRecordFile(file, record);
  } catch (err) {
    stderr.write(`could not write ${file}: ${err.message}\n`);
    return 1;
  }
  stdout.write(
    appended
      ? `recorded ${source} ${record.commitSha} (${record.outcome}, ${record.urlsChecked.length} URLs) in ${file}\n`
      : `already recorded: ${record.runUrl}\n`,
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
