/**
 * outbound-clicks-export.ts — copy daily outbound-click totals from PostHog into D1
 * (AECI-940, `VENDOR_PERFORMANCE_SPEC.md` §3.8). Run by
 * `.github/workflows/outbound-clicks-export.yml`.
 *
 * WHY A RUNNER. Outbound clicks exist only as the consented PostHog event
 * `external_link_clicked`. ADR 0024 keeps every PostHog key out of the Workers, so the
 * Worker cannot ask PostHog. This script holds a read-only PostHog personal key (a
 * GitHub Actions secret, never a Worker secret, never in the repo), asks PostHog for
 * daily totals, and posts each UTC day to the Worker.
 *
 * WHAT IT DOES, per chunk of at most 31 days, oldest first:
 *   1. One HogQL query that groups inside PostHog (`clickTotalsQuery` in
 *      `src/lib/outbound-clicks-export.ts`). Only totals come back. An answer that hits
 *      the row limit is split in half and asked again, never stored cut short.
 *   2. One guard query with the filters removed. If PostHog holds at least 20 clicks in
 *      the chunk and the filtered query kept none, the run fails: a filter broke.
 *   3. `POST {site}/api/internal/outbound-clicks/day` for EVERY day of the chunk, empty
 *      days included, because a ledgered empty day is a real zero. The Worker replaces
 *      the day whole and writes its ledger row last. A post is retried on a network
 *      error or a 5xx, because the route is idempotent by day.
 *
 * USAGE:
 *   POSTHOG_OUTBOUND_CLICKS_API_KEY=… OUTBOUND_CLICKS_INGEST_TOKEN=… \
 *     pnpm --filter @aeci/api ops:outbound-clicks-export
 *   … -- --from 2026-10-10 --to 2026-12-15            the history backfill, or a re-run
 *   … -- --site http://localhost:8790 --fixture scripts/fixtures/outbound-clicks-hogql.json
 *   … -- --dry-run                                     query and print, post nothing
 *
 * With no `--from`/`--to`, the last 7 complete UTC days (late events land for a day or
 * two). `--site` defaults to production. `--fixture` reads a recorded HogQL answer
 * instead of PostHog and needs no PostHog key.
 *
 * Exit codes, read by the workflow:
 *   0  every day posted (or printed, with --dry-run)
 *   1  PostHog or our API failed, or the guard tripped. The days not posted stay as
 *      they were: a ledgered day keeps its old totals, an unledgered day stays a gap.
 *   2  usage or credentials.
 */

import { readFileSync } from 'node:fs';

import {
  OUTBOUND_CLICKS_FIRST_DAY,
  OutboundClickDayResponseSchema,
  type OutboundClickDayRequest,
} from '@aeci/shared';

import {
  EXPORT_CHUNK_DAYS,
  HOGQL_ROW_LIMIT,
  RAW_GUARD_MIN_CLICKS,
  TRAILING_DAYS,
  chunkDays,
  clickTotalsQuery,
  isUtcDay,
  parseClickTotals,
  parseRawCount,
  rawClickCountQuery,
  shiftUtcDay,
  totalOf,
  type HogqlResponse,
  type ParsedClickTotals,
} from '../src/lib/outbound-clicks-export';

const DEFAULT_SITE = 'https://www.aecintegrations.com';
const DEFAULT_POSTHOG_HOST = 'https://us.posthog.com';
const DEFAULT_PROJECT_ID = '354071';
const POSTHOG_TIMEOUT_MS = 120_000;
const API_TIMEOUT_MS = 30_000;
const POST_ATTEMPTS = 3;
const POST_BACKOFF_MS = [2_000, 8_000];

class UsageError extends Error {}

function readValueFlag(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The range to export. Empty strings (an unfilled dispatch input) mean "not given". */
function resolveRange(argv: string[], today: string): { from: string; to: string } {
  const fromArg = readValueFlag(argv, '--from') || process.env['EXPORT_FROM'] || '';
  const toArg = readValueFlag(argv, '--to') || process.env['EXPORT_TO'] || '';
  const yesterday = shiftUtcDay(today, -1);
  const to = toArg || yesterday;
  const from = fromArg || shiftUtcDay(to, -(TRAILING_DAYS - 1));
  if (!isUtcDay(from) || !isUtcDay(to))
    throw new UsageError(`Not a YYYY-MM-DD day: ${from} / ${to}`);
  if (from > to) throw new UsageError(`--from ${from} is after --to ${to}`);
  if (to > yesterday)
    throw new UsageError(`--to ${to} is not a complete UTC day (latest ${yesterday})`);
  if (from < OUTBOUND_CLICKS_FIRST_DAY) {
    throw new UsageError(
      `--from ${from} is before ${OUTBOUND_CLICKS_FIRST_DAY}, when clicks first carried their owner (AECI-933)`,
    );
  }
  return { from, to };
}

interface PosthogTarget {
  host: string;
  projectId: string;
  key: string;
}

async function askPosthog(target: PosthogTarget, body: object): Promise<HogqlResponse> {
  const res = await fetch(`${target.host}/api/projects/${target.projectId}/query/`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${target.key}`,
      'content-type': 'application/json',
      'user-agent':
        'aeci-outbound-clicks-export (+https://github.com/the-wbs-project/aec-integrations)',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(POSTHOG_TIMEOUT_MS),
  });
  const text = await res.text();
  if (res.status !== 200) {
    throw new Error(`PostHog query returned HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  return JSON.parse(text) as HogqlResponse;
}

/** Query one range, splitting it while an answer hits the row limit. */
async function queryRange(
  ask: (body: object) => Promise<HogqlResponse>,
  from: string,
  to: string,
): Promise<ParsedClickTotals[]> {
  const parsed = parseClickTotals(await ask(clickTotalsQuery(from, to)), from, to);
  if (parsed.resultRows < HOGQL_ROW_LIMIT) return [parsed];
  if (from === to) {
    throw new Error(
      `${from} alone returned ${HOGQL_ROW_LIMIT} groups; the day cannot be stored whole`,
    );
  }
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  const mid = shiftUtcDay(from, Math.floor(days / 2) - 1);
  console.log(`  ${from}..${to} hit the row limit; asking in two halves`);
  return [
    ...(await queryRange(ask, from, mid)),
    ...(await queryRange(ask, shiftUtcDay(mid, 1), to)),
  ];
}

async function postDay(
  site: string,
  token: string,
  payload: OutboundClickDayRequest,
): Promise<{ status: number; text: string }> {
  let last: { status: number; text: string } = { status: 0, text: 'not sent' };
  for (let attempt = 1; attempt <= POST_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${site}/api/internal/outbound-clicks/day`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent':
            'aeci-outbound-clicks-export (+https://github.com/the-wbs-project/aec-integrations)',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      last = { status: res.status, text: await res.text() };
      if (res.status < 500) return last;
    } catch (error) {
      last = { status: 0, text: error instanceof Error ? error.message : String(error) };
    }
    console.error(
      `  ${payload.day}: attempt ${attempt} failed (${last.status}): ${last.text.slice(0, 200)}`,
    );
    if (attempt < POST_ATTEMPTS) await sleep(POST_BACKOFF_MS[attempt - 1] ?? 0);
  }
  return last;
}

/** True when a 200 body is the route's success shape. */
function storedBody(text: string): boolean {
  try {
    return OutboundClickDayResponseSchema.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const today = new Date().toISOString().slice(0, 10);
  const dryRun = argv.includes('--dry-run');
  const fixture = readValueFlag(argv, '--fixture');
  const site = (readValueFlag(argv, '--site') ?? DEFAULT_SITE).replace(/\/+$/, '');
  const source = process.env['GITHUB_EVENT_NAME'] === 'schedule' ? 'daily' : 'manual';

  let range: { from: string; to: string };
  try {
    range = resolveRange(argv, today);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`::error::${error.message}`);
      return 2;
    }
    throw error;
  }

  const token = process.env['OUTBOUND_CLICKS_INGEST_TOKEN'] ?? '';
  if (!dryRun && !token) {
    console.error(
      '::error::OUTBOUND_CLICKS_INGEST_TOKEN is empty. Set the GitHub secret ' +
        'OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION, and push it to the API Worker with promote-to-prod.',
    );
    return 2;
  }

  let ask: (body: object) => Promise<HogqlResponse>;
  if (fixture) {
    // A recorded answer stands in for PostHog: every query gets it. The guard query
    // reads it as no count, so the guard is skipped.
    const recorded = JSON.parse(readFileSync(fixture, 'utf8')) as HogqlResponse;
    ask = async () => recorded;
    console.log(`PostHog:   fixture ${fixture} (no PostHog call)`);
  } else {
    const key = process.env['POSTHOG_OUTBOUND_CLICKS_API_KEY'] ?? '';
    if (!key) {
      console.error(
        '::error::POSTHOG_OUTBOUND_CLICKS_API_KEY is empty. Create a PostHog personal API key ' +
          'with only the "query read" scope on the production project, and store it as that GitHub secret.',
      );
      return 2;
    }
    const target: PosthogTarget = {
      host: (process.env['PH_APP_HOST'] || DEFAULT_POSTHOG_HOST).replace(/\/+$/, ''),
      projectId: process.env['PH_PROJECT_ID'] || DEFAULT_PROJECT_ID,
      key,
    };
    ask = (body) => askPosthog(target, body);
    console.log(`PostHog:   ${target.host} project ${target.projectId}`);
  }
  console.log(`Target:    ${dryRun ? '(dry run, nothing posted)' : site}`);
  console.log(`Range:     ${range.from} to ${range.to} (UTC, inclusive), source ${source}`);

  let posted = 0;
  let failed = 0;
  for (const [from, to] of chunkDays(range.from, range.to, EXPORT_CHUNK_DAYS)) {
    const parts = await queryRange(ask, from, to);
    const days = parts.flatMap((p) => p.days);
    const kept = parts.reduce((a, p) => a + totalOf(p), 0);
    const outOfRange = parts.reduce((a, p) => a + p.outOfRange, 0);
    if (outOfRange > 0)
      console.log(`::warning::${outOfRange} result row(s) fell outside ${from}..${to}`);

    if (!fixture) {
      const raw = parseRawCount(await ask(rawClickCountQuery(from, to)));
      console.log(
        `Chunk ${from}..${to}: ${kept} clicks kept by the filters, ${raw} in PostHog before them`,
      );
      if (raw >= RAW_GUARD_MIN_CLICKS && kept === 0) {
        console.error(
          `::error::PostHog holds ${raw} external_link_clicked events for ${from}..${to}, and the ` +
            'filtered query kept none. A filter (the $virt_traffic_type bot verdict, the internal-user ' +
            'filter or the host) has stopped matching. Nothing was posted for this chunk.',
        );
        return 1;
      }
    }

    for (const d of days) {
      const clicks = d.rows.reduce((a, r) => a + r.clicks, 0);
      const line = `  ${d.day}: ${d.rows.length} rows, ${clicks} clicks, ${d.unattributed} unattributed`;
      if (dryRun) {
        console.log(line);
        continue;
      }
      const res = await postDay(site, token, {
        day: d.day,
        rows: d.rows,
        unattributed: d.unattributed,
        source,
      });
      const ok = res.status === 200 && storedBody(res.text);
      if (ok) {
        posted += 1;
        console.log(`${line} -> stored`);
      } else {
        failed += 1;
        console.error(
          `::error::${d.day} was not stored (${res.status}): ${res.text.slice(0, 300)}`,
        );
        // A refused token will refuse every day: stop instead of hammering the route.
        if (res.status === 401) return 1;
      }
    }
  }

  if (dryRun) return 0;
  console.log(`Done: ${posted} day(s) stored, ${failed} failed.`);
  if (failed > 0) {
    console.error(
      `::error::${failed} day(s) were not stored. Each keeps its old totals or stays a gap. ` +
        "Re-run the workflow for the range. docs/runbooks/alerts.md 'Outbound click export failed or stale'.",
    );
    return 1;
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
