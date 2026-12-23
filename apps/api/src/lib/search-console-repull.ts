/**
 * The tested core of `scripts/search-console-repull.ts` (AECI-936): an operator
 * re-pull of the Google per-page Search Analytics data. Same shape as
 * `backfill-traffic-classifications.ts`, the repo's pattern for re-running a
 * scheduled job by hand: a dry run by default, `--apply` publishes ONE message onto
 * the job's queue, and the Worker's consumer does the work and chains the rest.
 *
 * The message is a `search_console_pages` message with `searchConsolePages.repull`.
 * The consumer runs it through `runSearchConsolePagesChunk` with `phase: 'repull'`:
 * the cron's own code path, so the same replace semantics, ledgers, row and time
 * budgets, and Queue chaining. Each message writes one `job_runs` row with the run's
 * `runId`, so progress is `GET /api/admin/seo/search-console-pulls` or
 * `/admin/system`.
 *
 * Idempotent: a re-pull replaces each day and window whole, so running it twice
 * leaves what running it once does. Safe beside the Sunday run: the reconcile queue
 * runs one message at a time (`max_concurrency: 1`), and each message replaces whole
 * days, so the two never interleave inside a day.
 */

import type { ScheduledJobMessage } from '../env';
import {
  SEARCH_CONSOLE_PAGES_FLOOR_DAY,
  windowEndsThrough,
  type SearchConsoleRepull,
} from './search-console-pages';

export const SEARCH_CONSOLE_REPULL_ENVS = ['staging', 'demo', 'production'] as const;
export type SearchConsoleRepullEnv = (typeof SEARCH_CONSOLE_REPULL_ENVS)[number];

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export type SearchConsoleRepullArgs =
  | {
      ok: true;
      env: SearchConsoleRepullEnv;
      queue: string;
      repull: SearchConsoleRepull;
      apply: boolean;
      queueId?: string;
    }
  | { ok: false; error: string };

function readValueFlag(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

/**
 * Parse and gate the CLI. Three forms, one or both of the first two together:
 *  - `--from D --through D`: every day in the range, ledgered or not;
 *  - `--window-from E --window-through E`, or `--window E` for one: every 28-day
 *    query window whose end is in the range;
 *  - `--all`: every day and window since the floor.
 * Refusals: no `--env`; no range; a malformed or reversed date; a `--window` that
 * is not a window end; a date before the floor; `--apply` on production without
 * `--allow-production`.
 */
export function parseSearchConsoleRepullArgs(argv: readonly string[]): SearchConsoleRepullArgs {
  const apply = argv.includes('--apply');
  const env = readValueFlag(argv, '--env');
  if (!env || !(SEARCH_CONSOLE_REPULL_ENVS as readonly string[]).includes(env)) {
    return {
      ok: false,
      error: `Set --env ${SEARCH_CONSOLE_REPULL_ENVS.join('|')}. Got: ${env ?? '(unset)'}.`,
    };
  }
  const e = env as SearchConsoleRepullEnv;
  const queue = `aeci-reconcile-${e}`;

  const checkRange = (
    label: string,
    from: string | undefined,
    through: string | undefined,
  ):
    | { ok: true; range: { from: string; through: string } | null }
    | { ok: false; error: string } => {
    if (from === undefined && through === undefined) return { ok: true, range: null };
    if (!from || !through) return { ok: false, error: `Set both ends of the ${label} range.` };
    if (!isDay(from) || !isDay(through)) {
      return {
        ok: false,
        error: `The ${label} range needs YYYY-MM-DD dates. Got ${from} and ${through}.`,
      };
    }
    if (from > through)
      return { ok: false, error: `The ${label} range is reversed: ${from} > ${through}.` };
    if (through < SEARCH_CONSOLE_PAGES_FLOOR_DAY) {
      return {
        ok: false,
        error: `The ${label} range ends before the floor, ${SEARCH_CONSOLE_PAGES_FLOOR_DAY}.`,
      };
    }
    return { ok: true, range: { from, through } };
  };

  let repull: SearchConsoleRepull;
  if (argv.includes('--all')) {
    repull = { days: { from: null, through: null }, windows: { from: null, through: null } };
  } else {
    const days = checkRange('day', readValueFlag(argv, '--from'), readValueFlag(argv, '--through'));
    if (!days.ok) return days;
    const one = readValueFlag(argv, '--window');
    if (one !== undefined) {
      if (!isDay(one))
        return { ok: false, error: `--window needs a YYYY-MM-DD window end. Got ${one}.` };
      if (!windowEndsThrough(SEARCH_CONSOLE_PAGES_FLOOR_DAY, one).includes(one)) {
        return {
          ok: false,
          error: `${one} is not a window end. Window ends fall every 7 days from 2026-08-01.`,
        };
      }
    }
    const windows = checkRange(
      'window',
      one ?? readValueFlag(argv, '--window-from'),
      one ?? readValueFlag(argv, '--window-through'),
    );
    if (!windows.ok) return windows;
    if (days.range === null && windows.range === null) {
      return {
        ok: false,
        error:
          'Name what to re-pull: --from and --through for days, --window or --window-from and --window-through for query windows, or --all.',
      };
    }
    repull = { days: days.range, windows: windows.range };
  }

  if (apply && e === 'production' && !argv.includes('--allow-production')) {
    return {
      ok: false,
      error:
        'Refusing to --apply against PRODUCTION without --allow-production. Re-run with both if intended.',
    };
  }
  const queueId = readValueFlag(argv, '--queue-id');
  return { ok: true, env: e, queue, repull, apply, ...(queueId ? { queueId } : {}) };
}

/** The one message the script publishes. The consumer chains the rest. */
export function searchConsoleRepullMessage(
  repull: SearchConsoleRepull,
  now: Date,
  runId: string,
): ScheduledJobMessage {
  return {
    job: 'search_console_pages',
    trigger: 'manual',
    enqueuedAt: now.toISOString(),
    searchConsolePages: { runId, chunk: 1, daysAfter: null, windowsAfter: null, repull },
  };
}

/**
 * The queue id for a queue name, from the Cloudflare Queues list. Lets the alert
 * print a command with no placeholder. Reads every body. Never throws.
 *
 * `given` is the operator's `--queue-id`. It must be that same queue: the name comes from
 * `--env`, which is what the production guard checked, so another tier's id would walk
 * around the guard.
 */
export async function resolveQueueId(args: {
  fetch: typeof fetch;
  accountId: string;
  apiToken: string;
  name: string;
  given?: string;
}): Promise<{ ok: true; queueId: string } | { ok: false; error: string }> {
  try {
    const res = await args.fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(args.accountId)}/queues?per_page=100`,
      { headers: { authorization: `Bearer ${args.apiToken}` } },
    );
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
    const body = JSON.parse(text) as { result?: { queue_id?: string; queue_name?: string }[] };
    const hit = body.result?.find((q) => q.queue_name === args.name);
    if (!hit?.queue_id) return { ok: false, error: `No queue named ${args.name} on the account.` };
    if (args.given !== undefined && args.given !== hit.queue_id) {
      return { ok: false, error: `--queue-id ${args.given} is not ${args.name}. Nothing sent.` };
    }
    return { ok: true, queueId: hit.queue_id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
