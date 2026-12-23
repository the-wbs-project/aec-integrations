/**
 * The two vocabularies in `cron-schedules.ts` must stay in bijection — and every
 * schedule must stay byte-equal to `wrangler.jsonc`.
 *
 * `Record<ScheduledJob, AdminCronJob>` already makes a MISSING key a compile
 * error. What it cannot catch is a duplicated or mistyped *value* — two
 * dispatcher jobs mapped onto the same `AdminCronJob`, or one mapped onto an id
 * the read side never looks for. Either would silently drop a cron out of the
 * §5.6 liveness table (AECI-583), which is exactly the failure the table exists
 * to make visible.
 *
 * The `wrangler.jsonc` check (AECI-584) covers the older and worse failure the
 * file's header has always warned about in prose: `scheduled.ts` `switch`es on
 * `controller.cron`, so a trigger registered with Cloudflare that does not match
 * a constant here fires forever and dispatches nothing. Nothing throws, no test
 * fails, and the only symptom is a job that silently stopped running.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ADMIN_CRON_JOB, CRON_JOBS, CRON_SCHEDULES } from './cron-schedules';

/** The three env blocks that declare `triggers.crons` (staging, demo,
 *  production). The base block (local dev) deliberately declares none. */
const TRIGGER_BLOCKS = 3;

/** Read as text rather than parsed: `wrangler.jsonc` carries comments and
 *  trailing commas, and the point of this test is the literal string anyway. */
function wranglerConfig(): string {
  // cwd is the `apps/api` package when vitest runs (see `test/d1.ts`).
  return readFileSync(join(process.cwd(), 'wrangler.jsonc'), 'utf8');
}

describe('CRON_SCHEDULES ↔ wrangler.jsonc', () => {
  const config = wranglerConfig();
  /** Every `"<expr>",` line inside a `crons` array. */
  const declared = [...config.matchAll(/^\s{10}"([^"]+)",$/gm)].map((m) => m[1]);

  it.each(Object.entries(CRON_SCHEDULES))(
    '%s (%s) is registered in all three env trigger blocks',
    (_job, expression) => {
      expect(declared.filter((c) => c === expression)).toHaveLength(TRIGGER_BLOCKS);
    },
  );

  it('registers no trigger without a matching constant — an unroutable cron', () => {
    const known = new Set(Object.values(CRON_SCHEDULES));
    expect([...new Set(declared)].filter((c) => !known.has(c))).toEqual([]);
  });

  it('declares exactly the expected number of entries across the three blocks', () => {
    // One trigger per distinct expression. AECI-1638's `legal-retention-prune` shares
    // `RETENTION_CRON`, and AECI-1870's `legal-first-effective-notice` shares
    // `PROTEST_REMINDER_CRON`. AECI-936's `search-console-pages` and AECI-937's
    // `search-console-urls` share `SEARCH_INGEST_CRON`. Each adds a job but no trigger.
    const expressions = new Set(Object.values(CRON_SCHEDULES));
    expect(declared).toHaveLength(expressions.size * TRIGGER_BLOCKS);
  });

  it('shares an expression only where one switch case starts every job (AECI-1638, AECI-1870, AECI-936, AECI-937)', () => {
    const byExpression = new Map<string, string[]>();
    for (const [job, expression] of Object.entries(CRON_SCHEDULES)) {
      byExpression.set(expression, [...(byExpression.get(expression) ?? []), job]);
    }
    const shared = [...byExpression.values()].filter((jobs) => jobs.length > 1);
    expect(shared).toEqual([
      ['retention-prune', 'legal-retention-prune'],
      ['protest-reply-reminder', 'legal-first-effective-notice'],
      ['search-ingest', 'search-console-pages', 'search-console-urls'],
    ]);
  });
});

describe('ADMIN_CRON_JOB', () => {
  it('maps every dispatcher job onto an AdminCronJob id, one to one', () => {
    const mapped = Object.values(ADMIN_CRON_JOB);
    expect(mapped).toHaveLength(CRON_JOBS.length);
    // Set equality both ways: catches a duplicate value AND an id no cron writes.
    expect(new Set(mapped)).toEqual(new Set(CRON_JOBS));
  });

  it('only produces ids the schedule table knows', () => {
    for (const job of Object.values(ADMIN_CRON_JOB)) {
      expect(CRON_SCHEDULES[job]).toBeDefined();
    }
  });
});

describe('CRON_JOBS ↔ the PostHog liveness registry', () => {
  /**
   * Every cron is in `liveness.crons`. A cron that has not run in production yet ships its
   * entry with an `activeFrom` (AECI-1221): before that instant the CI sweep prints a
   * missing heartbeat as PENDING instead of failing. `observability/posthog/README.md`
   * §"New crons: activeFrom" states the rule.
   */
  const config = JSON.parse(
    readFileSync(
      join(process.cwd(), '..', '..', 'observability', 'posthog', 'project-config.json'),
      'utf8',
    ),
  ) as {
    liveness: {
      crons: Array<{ job: string; activeFrom?: string; trigger?: string; scheduler?: string }>;
    } & Record<string, unknown>;
  };
  // AECI-1476: an entry with `scheduler: 'github-actions'` is a GitHub Actions job,
  // not a Cloudflare cron. It is watched by the same sweep but is not in CRON_JOBS.
  // Not `trigger`: since AECI-1444 the sweep filters a heartbeat on that label.
  const watched = config.liveness.crons
    .filter((c) => c.scheduler !== 'github-actions')
    .map((c) => c.job);
  const runners = config.liveness.crons
    .filter((c) => c.scheduler === 'github-actions')
    .map((c) => c.job);

  it('watches every cron exactly once', () => {
    expect(new Set(watched)).toEqual(new Set(CRON_JOBS));
    expect(watched).toHaveLength(CRON_JOBS.length);
  });

  it('watches exactly the known GitHub Actions jobs, and only those', () => {
    // Pinned so the `scheduler` field cannot quietly hide a real cron from the
    // equality above.
    expect(runners).toEqual(['indexnow-send', 'outbound-clicks-export']);
  });

  it('has no side list of unwatched crons', () => {
    expect(config.liveness).not.toHaveProperty('pendingFirstHeartbeat');
  });

  it('writes every activeFrom in the one form jq fromdateiso8601 parses', () => {
    for (const { job, activeFrom } of config.liveness.crons) {
      if (activeFrom === undefined) continue;
      expect(activeFrom, job).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(Number.isNaN(Date.parse(activeFrom)), job).toBe(false);
    }
  });

  it('scopes traffic-classify to trigger:cron, so a backfill cannot stand in for the nightly run', () => {
    // AECI-1444. The sweep quotes `trigger` into its SQL, so it stays a bare word.
    for (const { job, trigger } of config.liveness.crons) {
      if (trigger !== undefined) expect(trigger, job).toMatch(/^[a-z]+$/);
    }
    expect(config.liveness.crons.find((c) => c.job === 'traffic-classify')?.trigger).toBe('cron');
  });
});
