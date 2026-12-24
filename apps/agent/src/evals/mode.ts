/**
 * Run configuration, read from environment variables, with the live-run guard.
 *
 * | Variable | Meaning |
 * | --- | --- |
 * | `EVAL_MODE` | `dry` (default) or `live`. |
 * | `EVAL_LIVE_APPROVED` | Must be exactly `yes` for a live run. Chris approves each live run. |
 * | `EVAL_ESTIMATE_ONLY` | `1` prints the expected cost of a live run and runs nothing. |
 * | `FLUE_AGENT_URL` | Live: the agent mount URL, ending `/agents/catalog`. |
 * | `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | Live: the Access service token. |
 * | `TOOL_TOKEN` | Live: the Worker's bearer token. |
 * | `EVAL_CASES` | Comma-separated case ids to run. Default: all. |
 * | `EVAL_INCLUDE_PENDING` | `1` also runs cases whose tools or fields do not exist yet. They are reported apart. |
 * | `EVAL_USAGE` | `driver` (dry default), `posthog` (live default) or `none`. |
 * | `POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID` | Live with `posthog` usage: a personal key with query read, and the project the agent sends to. |
 * | `POSTHOG_API_HOST` | Live: the PostHog app host. Default `https://us.posthog.com`. |
 * | `EVAL_JUDGE` | Unset. `sonnet` is designed but not wired and stops the run. |
 * | `EVAL_CHECKER` | The accuracy checker to measure (AECI-2496): `clef`, `sonnet`, `both` or `none`. Default `both` dry, `clef` live. `both` runs the two on the same answers. |
 * | `EVAL_REPORT_DIR` | Where the JSON and Markdown reports go. Default: a folder under the OS temp dir. |
 * | `EVAL_TURN_TIMEOUT_MS` | Live: per-turn timeout. Default 120000. |
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { currentAvailability, missingNeeds, type Availability } from './capabilities';
import { ALL_CASES } from './cases/index';
import { describeEstimate, estimateRun } from './cost';
import {
  CHECKER_MODES,
  checkersFor,
  dryChecks,
  liveChecks,
  noChecks,
  type CheckerMode,
  type CheckSource,
} from './checks';
import type { Driver } from './drivers/driver';
import { HttpDriver } from './drivers/http';
import {
  catalogRecordList,
  driverUsage,
  noUsage,
  posthogUsage,
  type RecordSource,
  type UsageSource,
} from './sources';
import type { EvalCase } from './types';

export type Env = Record<string, string | undefined>;

export type PlannedCase = { testCase: EvalCase; missing: string[] };

export type RunConfig = {
  mode: 'dry' | 'live';
  estimateOnly: boolean;
  /** Cases that will run. */
  runnable: PlannedCase[];
  /** Cases switched off for missing needs, not run. */
  pending: PlannedCase[];
  records: RecordSource;
  usage: UsageSource;
  /** The accuracy checkers measured on each answer (AECI-2496). */
  checks: CheckSource;
  /** The checker mode, for the cost estimate. */
  checkerMode: CheckerMode;
  reportDir: string;
  live?: {
    mountUrl: string;
    accessClientId: string;
    accessClientSecret: string;
    toolToken: string;
    turnTimeoutMs: number;
  };
};

export class LiveRunRefused extends Error {
  override name = 'LiveRunRefused';
}

function required(env: Env, key: string, missing: string[]): string {
  const value = env[key];
  if (!value) missing.push(key);
  return value ?? '';
}

/**
 * Usage per mode. The dry driver builds the records in process. Over HTTP the
 * records go to PostHog only, so a live run reads them back from there. A live
 * run without a PostHog key must say `EVAL_USAGE=none` and gets no cost figures.
 */
function usageSource(env: Env, mode: 'dry' | 'live'): UsageSource {
  const spec = env.EVAL_USAGE ?? (mode === 'dry' ? 'driver' : 'posthog');
  if (spec === 'none') return noUsage;
  if (spec === 'driver') {
    if (mode === 'live')
      throw new Error('EVAL_USAGE=driver is dry only. Over HTTP the records are in PostHog.');
    return driverUsage;
  }
  if (spec === 'posthog') {
    if (mode === 'dry') throw new Error('EVAL_USAGE=posthog is live only.');
    return posthogUsage({
      apiHost: env.POSTHOG_API_HOST ?? 'https://us.posthog.com',
      projectId: env.POSTHOG_PROJECT_ID ?? '',
      personalApiKey: env.POSTHOG_PERSONAL_API_KEY ?? '',
    });
  }
  throw new Error(`EVAL_USAGE must be "driver", "posthog" or "none". Found "${spec}".`);
}

/** `EVAL_CHECKER`. Default `both` dry, where it is free, and `clef` live, where it is cheapest. */
export function checkerModeOf(env: Env, mode: 'dry' | 'live'): CheckerMode {
  const spec = env.EVAL_CHECKER ?? (mode === 'dry' ? 'both' : 'clef');
  if (!(CHECKER_MODES as readonly string[]).includes(spec)) {
    throw new Error(`EVAL_CHECKER must be one of ${CHECKER_MODES.join(', ')}. Found "${spec}".`);
  }
  return spec as CheckerMode;
}

/** Splits the case set into what runs and what waits for a tool or field. */
export function planCases(
  cases: readonly EvalCase[],
  available: Availability,
  options: { ids?: string[]; includePending?: boolean } = {},
): { runnable: PlannedCase[]; pending: PlannedCase[] } {
  const chosen = options.ids?.length ? cases.filter((c) => options.ids!.includes(c.id)) : cases;
  const unknown = (options.ids ?? []).filter((id) => !cases.some((c) => c.id === id));
  if (unknown.length > 0)
    throw new Error(`EVAL_CASES names unknown case ids: ${unknown.join(', ')}`);
  const runnable: PlannedCase[] = [];
  const pending: PlannedCase[] = [];
  for (const testCase of chosen) {
    const missing = missingNeeds(testCase, available);
    if (missing.length === 0 || options.includePending) runnable.push({ testCase, missing });
    else pending.push({ testCase, missing });
  }
  return { runnable, pending };
}

/**
 * Reads the run configuration. Throws {@link LiveRunRefused} for a live run that
 * is not approved or not configured, before anything is sent.
 */
export function resolveRunConfig(env: Env, cases: readonly EvalCase[] = ALL_CASES): RunConfig {
  const mode = env.EVAL_MODE ?? 'dry';
  if (mode !== 'dry' && mode !== 'live')
    throw new Error(`EVAL_MODE must be "dry" or "live". Found "${mode}".`);
  if (env.EVAL_JUDGE) {
    throw new Error(
      `EVAL_JUDGE=${env.EVAL_JUDGE}: the judge model is designed but not wired (src/evals/judge.ts). ` +
        'Unset EVAL_JUDGE to run the deterministic checks only.',
    );
  }
  const estimateOnly = env.EVAL_ESTIMATE_ONLY === '1';
  const { runnable, pending } = planCases(cases, currentAvailability(), {
    ids: env.EVAL_CASES?.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    includePending: env.EVAL_INCLUDE_PENDING === '1',
  });
  const checkerMode = checkerModeOf(env, mode);
  const checkers = checkersFor(checkerMode);
  const config: RunConfig = {
    mode,
    estimateOnly,
    runnable,
    pending,
    records: catalogRecordList,
    usage: usageSource(env, mode),
    checks: checkers.length === 0 ? noChecks : dryChecks(checkers),
    checkerMode,
    reportDir: env.EVAL_REPORT_DIR ?? join(tmpdir(), 'aeci-agent-evals'),
  };
  if (mode === 'dry' || estimateOnly) return config;

  if (env.EVAL_LIVE_APPROVED !== 'yes') {
    throw new LiveRunRefused(
      'Live eval run refused: set EVAL_LIVE_APPROVED=yes once Chris has approved this run. ' +
        'Set EVAL_ESTIMATE_ONLY=1 to print the expected cost without running.',
    );
  }
  const missing: string[] = [];
  const live = {
    mountUrl: required(env, 'FLUE_AGENT_URL', missing),
    accessClientId: required(env, 'CF_ACCESS_CLIENT_ID', missing),
    accessClientSecret: required(env, 'CF_ACCESS_CLIENT_SECRET', missing),
    toolToken: required(env, 'TOOL_TOKEN', missing),
    turnTimeoutMs: Number(env.EVAL_TURN_TIMEOUT_MS ?? 120_000),
  };
  if ((env.EVAL_USAGE ?? 'posthog') === 'posthog') {
    required(env, 'POSTHOG_PERSONAL_API_KEY', missing);
    required(env, 'POSTHOG_PROJECT_ID', missing);
  }
  if (missing.length > 0)
    throw new LiveRunRefused(`Live eval run refused: missing ${missing.join(', ')}.`);
  if (!/^https:\/\//.test(live.mountUrl))
    throw new LiveRunRefused('Live eval run refused: FLUE_AGENT_URL must be https.');
  if (!Number.isFinite(live.turnTimeoutMs) || live.turnTimeoutMs <= 0) {
    throw new LiveRunRefused(
      'Live eval run refused: EVAL_TURN_TIMEOUT_MS must be a positive number.',
    );
  }
  return {
    ...config,
    live,
    checks:
      checkers.length === 0
        ? noChecks
        : liveChecks(checkers, { ...live, timeoutMs: live.turnTimeoutMs }),
  };
}

/** The text printed before a live run, and for `EVAL_ESTIMATE_ONLY`. */
export function costBanner(config: RunConfig): string {
  const estimate = describeEstimate(
    estimateRun(
      config.runnable.map((p) => p.testCase),
      checkersFor(config.checkerMode),
    ),
  );
  const pending =
    config.pending.length > 0
      ? `\n${config.pending.length} cases are pending and not counted.`
      : '';
  return `${estimate}${pending}`;
}

/** Builds the live driver. The dry driver is built by the suite, because it boots Flue in process. */
export function createLiveDriver(config: RunConfig): Driver {
  if (!config.live) throw new Error('createLiveDriver called without a live configuration.');
  return new HttpDriver(config.live);
}
