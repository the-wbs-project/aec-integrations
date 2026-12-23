/**
 * The tested core of `scripts/search-console-reinspect.ts` (AECI-937): ask Google again
 * about named pages, one vendor's pages, the whole catalog, or run the weekly sweep
 * now. The shape of `./search-console-repull`: a dry run by default, and `--apply`
 * publishes ONE message that the Worker's consumer runs through the cron's own code.
 *
 * Running it twice is safe. A page is one row, replaced by Google's newest answer. The
 * budget counts every run of the last 24 hours, so repeating a command cannot pass it.
 */

import type { ScheduledJobMessage } from '../env';
import { SEARCH_CONSOLE_REPULL_ENVS, type SearchConsoleRepullEnv } from './search-console-repull';
import { USI_MAX_NAMED_URLS, type UrlStatusTarget } from './search-console-urls';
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

const FORMS = ['--urls', '--vendor', '--all', '--sweep'] as const;

/** Parse and gate the CLI. Exactly one of `--urls a,b`, `--vendor slug`, `--all` and
 *  `--sweep`. `--apply` on production also needs `--allow-production`. */
export function parseSearchConsoleReinspectArgs(
  argv: readonly string[],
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
      target = { kind: 'vendor', slug };
      break;
    }
    case '--all':
      target = { kind: 'all' };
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
