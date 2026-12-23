/**
 * The tested core of `scripts/search-console-reinspect.ts` (AECI-937): ask Google again
 * about named pages, one vendor's pages, the whole catalog, or run the weekly sweep
 * now. The shape of `./search-console-repull`: a dry run by default, and `--apply`
 * publishes ONE message that the Worker's consumer runs through the cron's own code.
 *
 * Running it twice is safe. A page is one row, replaced by Google's newest answer. The
 * budget counts every request of the last 20 hours, so repeating a command cannot pass it.
 *
 * `--vendor` and `--all` can have more pages than one budget. Repeat them with
 * `--older-than` set to the first run's start: pages answered since are left out, and the
 * run that answers the last one ends clean.
 */

import type { ScheduledJobMessage } from '../env';
import {
  INSPECTION_PAGES_LIMIT,
  INSPECTION_WINDOW_HOURS,
  inspectionFreesAt,
  inspectionRoom,
  inspectionUsageQuery,
  pagesUsed,
  type InspectionUsageRow,
} from './google-inspection-budget';
import { SEARCH_CONSOLE_REPULL_ENVS, type SearchConsoleRepullEnv } from './search-console-repull';
import { urlStatusLane, USI_MAX_NAMED_URLS, type UrlStatusTarget } from './search-console-urls';
import { SEARCH_INGEST_WWW_ORIGIN } from './search-ingest';

export type SearchConsoleReinspectArgs =
  | {
      ok: true;
      env: SearchConsoleRepullEnv;
      queue: string;
      target: UrlStatusTarget;
      /** Absolute URLs, only with `target.kind: 'urls'`. */
      urls?: string[];
      apply: boolean;
      queueId?: string;
    }
  | { ok: false; error: string };

function readValueFlag(argv: readonly string[], name: string): string | undefined {
  const joined = argv.find((a) => a.startsWith(`${name}=`));
  if (joined) return joined.slice(name.length + 1);
  const i = argv.indexOf(name);
  const value = i === -1 ? undefined : argv[i + 1];
  return value?.startsWith('--') ? undefined : value;
}

/** A path or an absolute `www.` URL as an absolute URL, or null. */
function toPageUrl(value: string): string | null {
  const raw = value.startsWith('/') ? `${SEARCH_INGEST_WWW_ORIGIN}${value}` : value;
  try {
    const url = new URL(raw);
    return url.origin === SEARCH_INGEST_WWW_ORIGIN ? url.href : null;
  } catch {
    return null;
  }
}

/** An ISO time or a `YYYY-MM-DD` day (its start, UTC) as an ISO time, or null. */
function toCutOff(value: string, now: Date): string | null {
  if (!/^\d{4}-\d{2}-\d{2}(T.*(Z|[+-]\d{2}:\d{2}))?$/.test(value)) return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime()) || at > now) return null;
  return at.toISOString();
}

/** The app database of each tier, by the id `apps/api/wrangler.jsonc` binds (the spec
 *  checks it). Not by name: production's real name is not the one in that file
 *  (`docs/environments.md`). */
export const INSPECTION_D1_IDS: Record<SearchConsoleRepullEnv, string> = {
  staging: 'f4f80b55-d8e0-47fd-8277-e1879fe56a44',
  demo: '3600401b-0414-40f6-9c86-5cf4dfd8469d',
  production: '1f4378db-dabb-4724-b5b8-d0a9ab6c6a3b',
};

const FORMS = ['--urls', '--vendor', '--all', '--sweep'] as const;

/** Parse and gate the CLI. Exactly one of `--urls a,b`, `--vendor slug`, `--all` and
 *  `--sweep`. `--older-than` goes with `--vendor` and `--all` only. `--apply` on
 *  production also needs `--allow-production`. */
export function parseSearchConsoleReinspectArgs(
  argv: readonly string[],
  now: Date = new Date(),
): SearchConsoleReinspectArgs {
  const env = readValueFlag(argv, '--env');
  if (!env || !(SEARCH_CONSOLE_REPULL_ENVS as readonly string[]).includes(env)) {
    return {
      ok: false,
      error: `Set --env ${SEARCH_CONSOLE_REPULL_ENVS.join('|')}. Got: ${env ?? '(unset)'}.`,
    };
  }
  const forms = FORMS.filter((f) => argv.some((a) => a === f || a.startsWith(`${f}=`)));
  if (forms.length !== 1) {
    return { ok: false, error: `Name what to inspect with exactly one of ${FORMS.join(', ')}.` };
  }

  let cutOff: { olderThan?: string } = {};
  if (argv.some((a) => a === '--older-than' || a.startsWith('--older-than='))) {
    const value = readValueFlag(argv, '--older-than') ?? '';
    if (forms[0] !== '--vendor' && forms[0] !== '--all') {
      return { ok: false, error: '--older-than goes with --vendor or --all.' };
    }
    const olderThan = toCutOff(value, now);
    if (olderThan === null) {
      return {
        ok: false,
        error: `--older-than needs a past day or ISO time with a zone. Got: ${value || '(unset)'}.`,
      };
    }
    cutOff = { olderThan };
  }

  let target: UrlStatusTarget;
  let urls: string[] | undefined;
  switch (forms[0]!) {
    case '--urls': {
      const given = (readValueFlag(argv, '--urls') ?? '')
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean);
      const parsed = given.map(toPageUrl);
      const bad = given.filter((_, i) => parsed[i] === null);
      if (given.length === 0) return { ok: false, error: '--urls needs a comma-separated list.' };
      if (bad.length > 0) {
        return {
          ok: false,
          error: `--urls takes paths or ${SEARCH_INGEST_WWW_ORIGIN} URLs. Got: ${bad.join(', ')}.`,
        };
      }
      urls = [...new Set(parsed as string[])];
      if (urls.length > USI_MAX_NAMED_URLS) {
        return {
          ok: false,
          error: `--urls takes at most ${USI_MAX_NAMED_URLS} pages, one day's budget. Got ${urls.length}.`,
        };
      }
      target = { kind: 'urls' };
      break;
    }
    case '--vendor': {
      const slug = readValueFlag(argv, '--vendor');
      if (!slug) return { ok: false, error: '--vendor needs a vendor slug.' };
      target = { kind: 'vendor', slug, ...cutOff };
      break;
    }
    case '--all':
      target = { kind: 'all', ...cutOff };
      break;
    case '--sweep':
      target = { kind: 'sweep' };
      break;
  }

  const apply = argv.includes('--apply');
  if (apply && env === 'production' && !argv.includes('--allow-production')) {
    return {
      ok: false,
      error:
        'Refusing to --apply against PRODUCTION without --allow-production. Re-run with both if intended.',
    };
  }
  const queueId = readValueFlag(argv, '--queue-id');
  return {
    ok: true,
    env: env as SearchConsoleRepullEnv,
    queue: `aeci-reconcile-${env}`,
    target,
    ...(urls ? { urls } : {}),
    apply,
    ...(queueId ? { queueId } : {}),
  };
}

/** The one message the script publishes. The consumer plans the run and chains it. */
export function searchConsoleReinspectMessage(
  input: { target: UrlStatusTarget; urls?: string[] },
  now: Date,
  runId: string,
): ScheduledJobMessage {
  const startedAt = now.toISOString();
  return {
    job: 'search_console_urls',
    trigger: 'manual',
    enqueuedAt: startedAt,
    searchConsoleUrls: {
      runId,
      chunk: 0,
      startedAt,
      target: input.target,
      ...(input.urls ? { urls: input.urls } : {}),
    },
  };
}

/** What the operator reads before a run: the room its lane has, or when it frees up. */
export function describeInspectionBudget(
  rows: readonly InspectionUsageRow[],
  target: UrlStatusTarget,
): string {
  const lane = urlStatusLane(target);
  const room = inspectionRoom(rows, lane);
  const used = `${pagesUsed(rows)} of ${INSPECTION_PAGES_LIMIT} requests used in ${INSPECTION_WINDOW_HOURS} hours`;
  return room > 0
    ? `${used}. This run can send ${room} now.`
    : `${used}. This run can send none before ${inspectionFreesAt(rows, lane)}.`;
}

/**
 * The tier's `google_inspection_usage` rows of the window, over Cloudflare's D1 HTTP API
 * (needs D1 Read). Reads every body. Never throws.
 */
export async function readRemoteInspectionUsage(args: {
  fetch: typeof fetch;
  accountId: string;
  apiToken: string;
  env: SearchConsoleRepullEnv;
  now: Date;
}): Promise<{ ok: true; rows: InspectionUsageRow[] } | { ok: false; error: string }> {
  const { sql, params } = inspectionUsageQuery(args.now);
  try {
    const res = await args.fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(args.accountId)}/d1/database/${INSPECTION_D1_IDS[args.env]}/query`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${args.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql, params }),
      },
    );
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
    const body = JSON.parse(text) as { result: { results: InspectionUsageRow[] }[] };
    return { ok: true, rows: body.result[0]!.results };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
