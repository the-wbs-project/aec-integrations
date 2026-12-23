/**
 * The IndexNow buffer + drain (AECI-826 / §20.2) against the in-memory D1 harness.
 *
 * Since AECI-1476 the drain is three functions: the 00:05 cron's
 * `runIndexNowHousekeeping`, the runner's batch call (`prepareIndexNowBatch`) and
 * its result call (`recordIndexNowResult`), with the one IndexNow request made by a
 * GitHub Actions runner in between. The end-to-end cases below run all of them, in
 * that order, through `runIndexNowPipeline` (`../test/indexnow-pipeline`), so the
 * drain's invariants are still asserted across the split. The routes' own contract
 * (auth, replay, ignored ids) is `routes/internal-indexnow.spec.ts`.
 *
 * Five behaviours here are the ones that cost something if they regress, and each
 * is observed rather than assumed:
 *
 *   - **A burst of promotes produces ONE request.** This is the acceptance
 *     criterion the whole issue is about. Asserted by buffering three times and
 *     counting `fetch` calls after a single drain.
 *   - **A 429 leaves every row in place.** If the drain deleted on failure, the
 *     URLs would be lost silently — the same class of invisible loss the old
 *     design had, just moved.
 *   - **The delete and its `audit_log` row commit together** (§26.1's
 *     scheduled-deletion exception), and a run that deletes nothing writes no row.
 *   - **Dedupe is real.** The same URL buffered twice is submitted once.
 *   - **A row queued past the max age is dropped rather than submitted**, so a
 *     week-long outage cannot grow the table without bound.
 *   - **Tiers (AECI-1136).** A queued URL's tier only improves, the daily send
 *     goes tier 1 first and tier 4 last, a deep buffer is paged up to 10,000 URLs
 *     in one request, and the delete takes exactly the rows that were sent.
 *
 * Row counts are read back with `select`, never from a batch return value: the
 * harness's `db.batch` shim and D1 alike are unreliable about `meta.changes`.
 */

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  indexnowQueue,
  recrawlQueueCauses,
  recrawlSubmissions,
  slugRedirects,
} from '../db/schema';
import type { Env } from '../env';
import { makeTestDb, type TestDb } from '../test/d1';
import { withFailingBatches } from '../test/racing-factory';

import { INDEXNOW_MAX_URLS } from './indexnow';
import { runIndexNowPipeline as drainIndexNowQueue } from '../test/indexnow-pipeline';
import {
  drainMetricOutcome,
  runIndexNowHousekeeping,
  INDEXNOW_DEFERRED_METRIC,
  INDEXNOW_DRAINED_ACTION,
  submissionOutcome,
  INDEXNOW_EXPIRED_METRIC,
  INDEXNOW_SUBMIT_METRIC,
  INDEXNOW_SUBMITTED_URLS_METRIC,
  prepareIndexNowBatch,
  type IndexNowDrainLogSink,
} from './indexnow-drain';
import {
  countDeferredIndexNowUrls,
  deleteDrainedIndexNowUrls,
  enqueueIndexNowUrls,
  INDEXNOW_DELETE_IDS_PER_STATEMENT,
  INDEXNOW_DRAIN_BATCH_SIZE,
  INDEXNOW_INSERT_ROWS_PER_STATEMENT,
  INDEXNOW_EXPIRY_MARGIN_DAYS,
  INDEXNOW_QUEUE_MAX_AGE_DAYS,
  INDEXNOW_RESEND_MIN_DAYS,
  indexNowEntriesByTier,
  indexNowInsertStatements,
  insertSubmissionsFromQueue,
  pendingIndexNowUrlsQuery,
  readPendingIndexNowUrls,
  RECRAWL_SUBMISSION_IDS_PER_STATEMENT,
  staleCutoffIso,
} from './indexnow-queue';
import { enqueueRecrawlCauses } from './recrawl-causes';

const NOW = new Date('2026-09-09T12:00:00.000Z');

const ENV = {
  INDEXNOW_KEY: 'a1b2c3d4e5f6a7b8',
  PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
} as unknown as Env;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  // The two redirects SQLite migration 0039 seeded. The Postgres baseline carries no
  // data and the harness empties every table per test, so the spec seeds them.
  await t.db.insert(slugRedirects).values([
    {
      entity: 'product',
      fromSlug: 'autodesk-construction-cloud',
      toSlug: 'autodesk-forma',
      createdAt: '2026-09-15T00:00:00.000Z',
    },
    {
      entity: 'vendor',
      fromSlug: 'bluebeam',
      toSlug: 'nemetschek-group',
      createdAt: '2026-09-15T00:00:00.000Z',
    },
  ]);
});
afterEach(() => t.dispose());

/**
 * A metric + log sink that records instead of emitting.
 *
 * `logs` is typed off `IndexNowDrainLogSink`'s own parameter rather than
 * re-declared, so every field the drain reports (`attempts`, `status`, `pending`,
 * `urls_count`) is assertable here and a new one cannot go unobservable.
 */
type DrainLogEvent = Parameters<IndexNowDrainLogSink>[0];

function sinks() {
  const metrics: { metric: string; value: number; tags: string[] }[] = [];
  const logs: DrainLogEvent[] = [];
  return {
    metrics,
    logs,
    deps: {
      metrics: {
        count: (metric: string, value: number, tags: string[]) =>
          void metrics.push({ metric, value, tags }),
        gauge: (metric: string, value: number, tags: string[]) =>
          void metrics.push({ metric, value, tags }),
      },
      log: (event: DrainLogEvent) => void logs.push(event),
    },
  };
}

function respond(status: number, body = ''): typeof fetch {
  return vi.fn().mockResolvedValue(new Response(body, { status })) as unknown as typeof fetch;
}

async function queued(): Promise<string[]> {
  const rows = await t.db
    .select({ url: indexnowQueue.url })
    .from(indexnowQueue)
    .orderBy(indexnowQueue.id);
  return rows.map((r) => r.url);
}

async function drainAudits() {
  return t.db.select().from(auditLog).where(eq(auditLog.action, INDEXNOW_DRAINED_ACTION));
}

const url = (slug: string) => `https://www.aecintegrations.com/products/${slug}`;

describe('enqueueIndexNowUrls', () => {
  it('buffers each URL once — the same URL twice is one row (dedupe)', async () => {
    expect(await enqueueIndexNowUrls(t.db, [url('revit'), url('procore')])).toBe(2);
    // A second promote of the same product inside the drain window. The
    // pre-AECI-826 design made this a second outbound request.
    expect(await enqueueIndexNowUrls(t.db, [url('revit'), url('bluebeam')])).toBe(1);
    expect(await queued()).toEqual([url('revit'), url('procore'), url('bluebeam')]);
  });

  it('is a no-op on an empty list', async () => {
    expect(await enqueueIndexNowUrls(t.db, [])).toBe(0);
    expect(await queued()).toEqual([]);
  });

  // ── D1's 100-bound-parameter cap ──────────────────────────────────────────
  //
  // The set is unbounded — one URL per integration in the promote payload — and
  // the largest submission production has made carried 107. Four bound values
  // per row means an unchunked INSERT of 26 URLs is already over the limit, and
  // the promote's fail-open catch would swallow the rejection and buffer NOTHING.

  it('keeps every statement under D1s 100-bound-parameter cap', async () => {
    // The load-bearing assertion. better-sqlite3 binds 32,766 parameters happily,
    // so the behavioural test below passes with or without the chunking; only the
    // emitted SQL can tell the two apart.
    const urls = Array.from({ length: 107 }, (_, i) => url(`p-${i}`));
    const stmts = indexNowInsertStatements(t.db, urls, NOW.toISOString(), 'promote');

    expect(stmts).toHaveLength(Math.ceil(107 / INDEXNOW_INSERT_ROWS_PER_STATEMENT));
    for (const stmt of stmts) {
      expect(stmt.toSQL().params.length).toBeLessThanOrEqual(100);
    }
  });

  it('stays under the cap with the priority column bound (AECI-1136)', async () => {
    // Four bound values per row since `priority` landed. A full chunk must be
    // exactly at or under 100; 33 rows (the old size) would bind 132.
    const entries = Array.from({ length: INDEXNOW_INSERT_ROWS_PER_STATEMENT * 2 }, (_, i) => ({
      url: url(`p-${i}`),
      priority: (i % 4) + 1,
    }));
    const stmts = indexNowInsertStatements(t.db, entries, NOW.toISOString(), 'promote');
    expect(stmts).toHaveLength(2);
    for (const stmt of stmts) {
      const n = stmt.toSQL().params.length;
      expect(n).toBeLessThanOrEqual(100);
      expect(n).toBe(INDEXNOW_INSERT_ROWS_PER_STATEMENT * 4);
    }
  });

  it('buffers a URL set larger than one statement can carry', async () => {
    const urls = Array.from({ length: INDEXNOW_INSERT_ROWS_PER_STATEMENT * 3 + 8 }, (_, i) =>
      url(`p-${i}`),
    );

    expect(await enqueueIndexNowUrls(t.db, urls)).toBe(urls.length);
    expect(await queued()).toHaveLength(urls.length);
    // Dedupe still spans chunk boundaries — the unique index does the work, not
    // the statement grouping.
    expect(await enqueueIndexNowUrls(t.db, urls)).toBe(0);
  });
});

describe('runIndexNowHousekeeping (the 00:05 cron, AECI-1476)', () => {
  it('never calls IndexNow and never consumes a sendable row', async () => {
    await enqueueIndexNowUrls(t.db, [url('revit'), url('procore')]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const s = sinks();

    const result = await runIndexNowHousekeeping({ db: t.db, env: ENV, ...s.deps, now: () => NOW });

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    expect(result).toEqual({ ok: true, expired: 0, pending: 2, deferred: 0 });
    expect(await queued()).toHaveLength(2);
    expect(await drainAudits()).toHaveLength(0);
    expect(s.metrics.filter((m) => m.metric === INDEXNOW_SUBMIT_METRIC)).toEqual([]);
    expect(s.metrics).toContainEqual({
      metric: INDEXNOW_DEFERRED_METRIC,
      value: 0,
      tags: ['trigger:cron'],
    });
  });

  it('expires stale rows and audits the drop', async () => {
    const old = new Date(NOW.getTime() - (INDEXNOW_QUEUE_MAX_AGE_DAYS + 1) * 24 * 60 * 60 * 1_000);
    await enqueueIndexNowUrls(t.db, [url('ancient')], 'promote', () => old);
    await enqueueIndexNowUrls(t.db, [url('fresh')], 'promote', () => NOW);
    const s = sinks();

    const result = await runIndexNowHousekeeping({ db: t.db, env: ENV, ...s.deps, now: () => NOW });

    expect(result).toEqual({ ok: true, expired: 1, pending: 1, deferred: 0 });
    expect(await queued()).toEqual([url('fresh')]);
    const rows = await drainAudits();
    expect(rows.map((r) => (r.metadata as { reason: string }).reason)).toEqual(['expired']);
  });

  it('skips with no_creds and touches nothing', async () => {
    await enqueueIndexNowUrls(t.db, [url('revit')]);
    const s = sinks();
    const result = await runIndexNowHousekeeping({
      db: t.db,
      env: { PUBLIC_SITE_URL: ENV.PUBLIC_SITE_URL } as unknown as Env,
      ...s.deps,
      now: () => NOW,
    });
    expect(result).toMatchObject({ ok: false, reason: 'no_creds' });
    expect(drainMetricOutcome(result)).toBe('skipped');
    expect(await queued()).toHaveLength(1);
  });

  it('fails on an unparseable PUBLIC_SITE_URL, the one outcome that pages', async () => {
    const s = sinks();
    const result = await runIndexNowHousekeeping({
      db: t.db,
      env: { INDEXNOW_KEY: 'k', PUBLIC_SITE_URL: 'not a url' } as unknown as Env,
      ...s.deps,
      now: () => NOW,
    });
    expect(result).toMatchObject({ ok: false, reason: 'invalid_public_site_url' });
    expect(drainMetricOutcome(result)).toBe('failed');
  });
});

describe('the drain end to end: cron, batch, runner request, result', () => {
  it('collapses a burst of promotes into ONE IndexNow request (the AC)', async () => {
    // Three promotes, as a bulk curation session produces. Before AECI-826 this
    // was three outbound requests; eleven in seven minutes is what got us 429ed.
    await enqueueIndexNowUrls(t.db, [url('revit'), '/products']);
    await enqueueIndexNowUrls(t.db, [url('procore')]);
    await enqueueIndexNowUrls(t.db, [url('bluebeam')]);

    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![1].body);
    expect(body.urlList).toHaveLength(4);
    expect(body.host).toBe('www.aecintegrations.com');
    expect(body.keyLocation).toBe('https://www.aecintegrations.com/a1b2c3d4e5f6a7b8.txt');
    expect(result).toMatchObject({ ok: true, submitted: 4, deleted: 4, pending: 0 });
    expect(await queued()).toEqual([]);
  });

  it('does not submit a URL whose slug has retired (AECI-978)', async () => {
    // The beforeEach seeds (as migration 0039 did) `autodesk-construction-cloud` -> `autodesk-forma`. A
    // promote can buffer the old URL minutes before the retirement row lands, so
    // this drain-time filter is the only gate that catches it. Asking an engine to
    // crawl a 301 spends one of a strictly limited number of submissions.
    await enqueueIndexNowUrls(t.db, [url('autodesk-construction-cloud'), url('revit')]);

    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    const body = JSON.parse((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![1].body);
    expect(body.urlList).toEqual([url('revit')]);
    // Submitted counts what went on the wire; deleted counts what left the buffer.
    // The retired row is CONSUMED — leaving it would re-run this filter forever.
    expect(result).toMatchObject({ ok: true, submitted: 1, retired: 1, deleted: 2 });
    expect(await queued()).toEqual([]);
    expect(s.logs).toContainEqual(
      expect.objectContaining({ message: 'aeci.indexnow.retired_skipped', urls_count: 1 }),
    );
  });

  it('makes no request at all when every buffered URL has retired', async () => {
    await enqueueIndexNowUrls(t.db, [url('autodesk-construction-cloud')]);

    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, submitted: 0, retired: 1, deleted: 1 });
    expect(await queued()).toEqual([]);
  });

  it('matches the retired path exactly, never by prefix', async () => {
    // `/products/procore-x` must survive a retirement of `/products/procore`, and a
    // vendor mapping must not suppress a product URL of the same slug.
    await t.db.insert(slugRedirects).values({
      entity: 'product',
      fromSlug: 'procore',
      toSlug: 'procore-platform',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await enqueueIndexNowUrls(t.db, [
      url('procore'),
      url('procore-x'),
      'https://www.aecintegrations.com/vendors/procore',
    ]);

    const fetchImpl = respond(200);
    const s = sinks();
    await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    const body = JSON.parse((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![1].body);
    expect(body.urlList).toEqual([
      url('procore-x'),
      'https://www.aecintegrations.com/vendors/procore',
    ]);
  });

  it('emits aeci.indexnow.submit{source:runner,outcome:ok} on success', async () => {
    await enqueueIndexNowUrls(t.db, [url('revit')]);
    const s = sinks();
    await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl: respond(200),
      now: () => NOW,
    });
    expect(s.metrics).toContainEqual({
      metric: INDEXNOW_SUBMIT_METRIC,
      value: 1,
      tags: ['source:runner', 'outcome:ok'],
    });
  });

  it('writes ONE audit row in the same commit as the delete (§26.1)', async () => {
    await enqueueIndexNowUrls(t.db, [url('revit'), url('procore')]);
    const s = sinks();
    await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl: respond(200),
      now: () => NOW,
    });

    const rows = await drainAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actorType).toBe('system');
    expect(rows[0]!.entityType).toBe('indexnow_queue');
    expect(rows[0]!.metadata).toMatchObject({ rowsDeleted: 2, reason: 'submitted', status: 200 });
  });

  it('KEEPS every row on a 429 and writes no audit row', async () => {
    // The failure this whole issue is about. Deleting here would lose the URLs
    // silently, which is the old defect wearing a new hat.
    await enqueueIndexNowUrls(t.db, [url('revit'), url('procore')]);
    const s = sinks();

    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl: respond(429, '{"errorCode":"TooManyRequests"}'),
      now: () => NOW,
      // Instant backoff. Unreachable on this path since AECI-833 gated the bare
      // 429, but kept so the test still passes if the gate is ever loosened —
      // the real schedule is 1 s + 4 s, fine in a daily cron and fatal to a 5 s
      // test timeout.
      sleep: async () => {},
    });

    expect(result).toMatchObject({ ok: false, submitted: 2, deleted: 0, pending: 2, status: 429 });
    expect(result.reason).toContain('429');
    expect(await queued()).toHaveLength(2);
    expect(await drainAudits()).toHaveLength(0);
    expect(s.metrics).toContainEqual({
      metric: INDEXNOW_SUBMIT_METRIC,
      value: 1,
      tags: ['source:runner', 'outcome:failed'],
    });
    expect(s.logs.some((l) => l.level === 'warn' && l.reason?.includes('429'))).toBe(true);
  });

  it('spends exactly ONE request on a throttled tick (AECI-833)', async () => {
    // The drain-level statement of the ceiling. The drain runs once a day
    // (AECI-1136), and this is what makes that one REQUEST a day rather than three:
    // production
    // measured `attempts: 3` on its first real tick under a sustained throttle,
    // spending three guaranteed-failing requests against the limiter it was
    // waiting on. A bare 429 is not retried (`lib/indexnow.ts` isRetryableStatus).
    await enqueueIndexNowUrls(t.db, [url('revit'), url('procore')]);
    const fetchImpl = respond(429, '{"errorCode":"TooManyRequests"}');
    const s = sinks();

    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
      // Deliberately NO injected sleep. A retried tick would wait the real 1 s +
      // 4 s and blow the default timeout, so a regression here fails loudly
      // rather than passing slowly.
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, status: 429, attempts: 1 });
    expect(
      s.logs.some((l) => l.message === 'aeci.indexnow.submit_failed' && l.attempts === 1),
    ).toBe(true);
  });

  it('makes no request at all when the buffer is empty', async () => {
    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, submitted: 0, pending: 0 });
    expect(drainMetricOutcome(result)).toBe('ok');
    // No submission means no submit metric. The always-on heartbeats are
    // `aeci.indexnow.drain` (the scheduled.ts wrapper) and `aeci.indexnow.batch`
    // (the batch route), not here.
    expect(s.metrics.filter((m) => m.metric === INDEXNOW_SUBMIT_METRIC)).toEqual([]);
  });

  it('skips with no_creds when INDEXNOW_KEY is absent, and touches nothing', async () => {
    await enqueueIndexNowUrls(t.db, [url('revit')]);
    const fetchImpl = respond(200);
    const s = sinks();

    const result = await drainIndexNowQueue({
      db: t.db,
      env: { PUBLIC_SITE_URL: ENV.PUBLIC_SITE_URL } as unknown as Env,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(result).toMatchObject({ ok: false, reason: 'no_creds' });
    expect(drainMetricOutcome(result)).toBe('skipped');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await queued()).toHaveLength(1);
  });

  it('fails without submitting when PUBLIC_SITE_URL is unparseable', async () => {
    await enqueueIndexNowUrls(t.db, [url('revit')]);
    const fetchImpl = respond(200);
    const s = sinks();

    const result = await drainIndexNowQueue({
      db: t.db,
      env: { INDEXNOW_KEY: 'k', PUBLIC_SITE_URL: 'not a url' } as unknown as Env,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(result).toMatchObject({ ok: false, reason: 'invalid_public_site_url' });
    expect(result.refused).toBeUndefined();
    // The one drain outcome that sends the cron-failure email.
    expect(drainMetricOutcome(result)).toBe('failed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('drops rows past the max age instead of submitting them, and audits the drop', async () => {
    const old = new Date(NOW.getTime() - (INDEXNOW_QUEUE_MAX_AGE_DAYS + 1) * 24 * 60 * 60 * 1_000);
    await enqueueIndexNowUrls(t.db, [url('ancient')], 'promote', () => old);
    await enqueueIndexNowUrls(t.db, [url('fresh')], 'promote', () => NOW);

    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(result).toMatchObject({ expired: 1, submitted: 1, deleted: 1 });
    const body = JSON.parse((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![1].body);
    expect(body.urlList).toEqual([url('fresh')]);
    expect(s.metrics).toContainEqual({
      metric: INDEXNOW_EXPIRED_METRIC,
      value: 1,
      tags: ['trigger:cron'],
    });
    // Two audit rows: one for the expiry sweep, one for the drain. They are
    // separate commits on purpose — sharing a batch would let the two delete
    // predicates overlap and double-count the same row.
    const rows = await drainAudits();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => (r.metadata as { reason: string }).reason).sort()).toEqual([
      'expired',
      'submitted',
    ]);
  });

  it('leaves a URL buffered mid-drain for the next run', async () => {
    await enqueueIndexNowUrls(t.db, [url('first')]);

    // A promote that commits while the request is in flight. Its id was never
    // read, so the id-list delete must not take it.
    const fetchImpl = vi.fn(async () => {
      await enqueueIndexNowUrls(t.db, [url('mid-flight')]);
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(result).toMatchObject({ submitted: 1, deleted: 1, pending: 1 });
    expect(await queued()).toEqual([url('mid-flight')]);
  });
});

// ─── AECI-1136: tiers, ordering, paging, exact deletion ──────────────────────

async function rowsByUrl(): Promise<Map<string, { priority: number; queuedAt: string }>> {
  const rows = await t.db
    .select({
      url: indexnowQueue.url,
      priority: indexnowQueue.priority,
      queuedAt: indexnowQueue.queuedAt,
    })
    .from(indexnowQueue);
  return new Map(rows.map((r) => [r.url, { priority: r.priority, queuedAt: r.queuedAt }]));
}

const at = (iso: string) => () => new Date(iso);

describe('indexNowEntriesByTier', () => {
  it("takes each URL's tier from the GSC entry for the same URL, and 4 for the rest", () => {
    const entries = indexNowEntriesByTier(
      [url('new-one'), url('edited'), 'https://www.aecintegrations.com/products', url('pair-edit')],
      [
        { url: url('new-one'), reason: 'product.created' },
        { url: url('edited'), reason: 'product.updated' },
        { url: url('pair-edit'), reason: 'pair.updated' },
        // A GSC entry the IndexNow set does not contain adds nothing.
        { url: url('not-in-indexnow'), reason: 'product.created' },
      ],
    );
    expect(entries).toEqual([
      { url: url('new-one'), priority: 1 },
      { url: url('edited'), priority: 2 },
      // A hub page: no GSC reason, so the lowest tier.
      { url: 'https://www.aecintegrations.com/products', priority: 4 },
      { url: url('pair-edit'), priority: 4 },
    ]);
  });

  it('keeps the best tier when one URL has two reasons', () => {
    expect(
      indexNowEntriesByTier(
        [url('x')],
        [
          { url: url('x'), reason: 'product.minor' },
          { url: url('x'), reason: 'product.created' },
        ],
      ),
    ).toEqual([{ url: url('x'), priority: 1 }]);
  });
});

describe('enqueueIndexNowUrls — tier only improves (AECI-1136)', () => {
  it('raises a queued URL to a better tier and keeps its original queued_at', async () => {
    expect(
      await enqueueIndexNowUrls(
        t.db,
        [{ url: url('a'), priority: 4 }],
        'promote',
        at('2026-09-01T00:00:00.000Z'),
      ),
    ).toBe(1);
    // A better tier later: the row rises, but it is an UPDATE, not a new row.
    expect(
      await enqueueIndexNowUrls(
        t.db,
        [{ url: url('a'), priority: 1 }],
        'vendor',
        at('2026-09-02T00:00:00.000Z'),
      ),
    ).toBe(0);
    expect((await rowsByUrl()).get(url('a'))).toEqual({
      priority: 1,
      queuedAt: '2026-09-01T00:00:00.000Z',
    });
  });

  it('never lowers a tier', async () => {
    await enqueueIndexNowUrls(
      t.db,
      [{ url: url('a'), priority: 2 }],
      'promote',
      at('2026-09-01T00:00:00.000Z'),
    );
    await enqueueIndexNowUrls(
      t.db,
      [{ url: url('a'), priority: 4 }],
      'promote',
      at('2026-09-02T00:00:00.000Z'),
    );
    await enqueueIndexNowUrls(t.db, [url('a')], 'promote', at('2026-09-03T00:00:00.000Z'));
    expect((await rowsByUrl()).get(url('a'))).toEqual({
      priority: 2,
      queuedAt: '2026-09-01T00:00:00.000Z',
    });
  });

  it('buffers a bare string at tier 4 and collapses in-call duplicates to the best tier', async () => {
    await enqueueIndexNowUrls(t.db, [
      url('hub'),
      { url: url('b'), priority: 3 },
      { url: url('b'), priority: 1 },
    ]);
    const rows = await rowsByUrl();
    expect(rows.get(url('hub'))?.priority).toBe(4);
    expect(rows.get(url('b'))?.priority).toBe(1);
  });
});

describe('drainIndexNowQueue — daily, tiered (AECI-1136)', () => {
  function sentUrls(fetchImpl: typeof fetch): string[] {
    return JSON.parse((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![1].body).urlList;
  }

  it('sends highest tier first, oldest first within a tier, and tier 4 last', async () => {
    // Inserted in the WRONG order on purpose: the oldest row is tier 4.
    await enqueueIndexNowUrls(
      t.db,
      [{ url: url('t4-old'), priority: 4 }],
      'promote',
      at('2026-09-09T01:00:00.000Z'),
    );
    await enqueueIndexNowUrls(
      t.db,
      [{ url: url('t2'), priority: 2 }],
      'promote',
      at('2026-09-09T02:00:00.000Z'),
    );
    await enqueueIndexNowUrls(
      t.db,
      [{ url: url('t1-new'), priority: 1 }],
      'promote',
      at('2026-09-09T04:00:00.000Z'),
    );
    await enqueueIndexNowUrls(
      t.db,
      [{ url: url('t1-old'), priority: 1 }],
      'promote',
      at('2026-09-09T03:00:00.000Z'),
    );
    await enqueueIndexNowUrls(
      t.db,
      [{ url: url('t3'), priority: 3 }],
      'promote',
      at('2026-09-09T05:00:00.000Z'),
    );

    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(sentUrls(fetchImpl)).toEqual([
      url('t1-old'),
      url('t1-new'),
      url('t2'),
      url('t3'),
      url('t4-old'),
    ]);
    expect(result.byTier).toEqual({ 1: 2, 2: 1, 3: 1, 4: 1 });
    expect(s.metrics.filter((m) => m.metric === INDEXNOW_SUBMITTED_URLS_METRIC)).toEqual([
      { metric: INDEXNOW_SUBMITTED_URLS_METRIC, value: 2, tags: ['source:runner', 'tier:1'] },
      { metric: INDEXNOW_SUBMITTED_URLS_METRIC, value: 1, tags: ['source:runner', 'tier:2'] },
      { metric: INDEXNOW_SUBMITTED_URLS_METRIC, value: 1, tags: ['source:runner', 'tier:3'] },
      { metric: INDEXNOW_SUBMITTED_URLS_METRIC, value: 1, tags: ['source:runner', 'tier:4'] },
    ]);
  });

  it('pages the read and sends up to 10,000 URLs in ONE request, leaving the lowest tier behind', async () => {
    // 10,050 rows: 10,000 at tier 2 and 50 at tier 4, the tier-4 rows OLDEST.
    // The day's cap has to cut the tier-4 rows, not the newest tier-2 ones.
    const low = Array.from({ length: 50 }, (_, i) => ({ url: url(`low-${i}`), priority: 4 }));
    const high = Array.from({ length: INDEXNOW_MAX_URLS }, (_, i) => ({
      url: url(`high-${i}`),
      priority: 2,
    }));
    await enqueueIndexNowUrls(t.db, low, 'promote', at('2026-09-09T00:00:00.000Z'));
    await enqueueIndexNowUrls(t.db, high, 'promote', at('2026-09-09T01:00:00.000Z'));

    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const sent = sentUrls(fetchImpl);
    expect(sent).toHaveLength(INDEXNOW_MAX_URLS);
    expect(new Set(sent).size).toBe(INDEXNOW_MAX_URLS);
    expect(sent.some((u) => u.includes('/low-'))).toBe(false);
    expect(result).toMatchObject({
      ok: true,
      submitted: INDEXNOW_MAX_URLS,
      deleted: INDEXNOW_MAX_URLS,
      pending: 50,
    });
    expect((await queued()).every((u) => u.includes('/low-'))).toBe(true);
    // One audit row for the whole day, however many delete statements it took.
    const audits = await drainAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({
      rowsDeleted: INDEXNOW_MAX_URLS,
      byTier: { 2: INDEXNOW_MAX_URLS },
    });
  });

  it('keyset pages never overlap and never skip', async () => {
    const entries = Array.from({ length: 7 }, (_, i) => ({
      url: url(`k-${i}`),
      priority: (i % 3) + 1,
    }));
    await enqueueIndexNowUrls(t.db, entries, 'promote', at('2026-09-09T00:00:00.000Z'));
    const cutoff = staleCutoffIso(NOW, INDEXNOW_RESEND_MIN_DAYS);
    const p1 = await readPendingIndexNowUrls(t.db, cutoff, 3);
    const p2 = await readPendingIndexNowUrls(t.db, cutoff, 3, p1[p1.length - 1]);
    const p3 = await readPendingIndexNowUrls(t.db, cutoff, 3, p2[p2.length - 1]);
    const all = [...p1, ...p2, ...p3];
    expect(all).toHaveLength(7);
    expect(new Set(all.map((r) => r.id)).size).toBe(7);
    expect(all.map((r) => r.priority)).toEqual([1, 1, 1, 2, 2, 3, 3]);
    expect(INDEXNOW_DRAIN_BATCH_SIZE).toBeLessThanOrEqual(2_000);
  });

  it('deletes exactly the sent rows, even when a better-tier row lands mid-request', async () => {
    // The hazard that rules out a tier watermark: a tier-1 URL buffered while
    // the request is in flight sorts BEFORE every sent tier-3 row. A "delete
    // everything up to the last sent row" would drop it unsent.
    await enqueueIndexNowUrls(t.db, [
      { url: url('sent-a'), priority: 3 },
      { url: url('sent-b'), priority: 3 },
    ]);
    const fetchImpl = vi.fn(async () => {
      await enqueueIndexNowUrls(t.db, [{ url: url('late-tier-1'), priority: 1 }]);
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(result).toMatchObject({ submitted: 2, deleted: 2, pending: 1 });
    expect(await queued()).toEqual([url('late-tier-1')]);
  });

  it('chunks the delete under the 100-bound-parameter cap', () => {
    const ids = Array.from({ length: 250 }, (_, i) => i + 1);
    const stmts = deleteDrainedIndexNowUrls(t.db, ids);
    expect(stmts).toHaveLength(Math.ceil(250 / INDEXNOW_DELETE_IDS_PER_STATEMENT));
    for (const stmt of stmts) {
      expect(
        (stmt as unknown as { toSQL(): { params: unknown[] } }).toSQL().params.length,
      ).toBeLessThanOrEqual(100);
    }
  });

  it('on a 429 keeps every tiered row, writes no audit row and emits no per-tier count', async () => {
    await enqueueIndexNowUrls(t.db, [
      { url: url('a'), priority: 1 },
      { url: url('b'), priority: 4 },
    ]);
    const fetchImpl = respond(429, '{"errorCode":"TooManyRequests"}');
    const s = sinks();
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, status: 429, attempts: 1, deleted: 0, pending: 2 });
    expect((await rowsByUrl()).get(url('a'))?.priority).toBe(1);
    expect(await drainAudits()).toHaveLength(0);
    expect(s.metrics.filter((m) => m.metric === INDEXNOW_SUBMITTED_URLS_METRIC)).toEqual([]);
  });
});

// ── AECI-1183: the search-engine submission log ─────────────────────────────
//
// The drain used to keep only counts. It now writes one `recrawl_submissions`
// row per URL it sends, on success AND on a refusal, so a vendor can be shown
// which of its pages we told the engines about.

describe('recrawl_submissions (AECI-1183)', () => {
  const FIELDS = {
    batchId: '00000000-0000-4000-8000-000000000000',
    httpStatus: 200,
    outcome: 'accepted' as const,
    submittedAt: NOW.toISOString(),
  };

  async function submissions() {
    return t.db.select().from(recrawlSubmissions).orderBy(recrawlSubmissions.id);
  }

  function drain(fetchImpl: typeof fetch) {
    const s = sinks();
    return drainIndexNowQueue({ db: t.db, env: ENV, ...s.deps, fetchImpl, now: () => NOW });
  }

  it.each([0, 1, 10_000])(
    'keeps every log statement under D1s 100-bound-parameter cap at %i ids',
    (n) => {
      // The load-bearing guard, as for the queue INSERT and DELETE: the harness
      // binds 32,766 parameters happily, so only the emitted SQL tells.
      const ids = Array.from({ length: n }, (_, i) => i + 1);
      const stmts = insertSubmissionsFromQueue(t.db, ids, FIELDS);
      expect(stmts).toHaveLength(Math.ceil(n / RECRAWL_SUBMISSION_IDS_PER_STATEMENT));
      for (const stmt of stmts) {
        const params = (stmt as unknown as { toSQL(): { params: unknown[] } }).toSQL().params;
        expect(params.length).toBeLessThanOrEqual(100);
      }
    },
  );

  it('binds one parameter per id plus the four run constants', () => {
    const ids = Array.from({ length: RECRAWL_SUBMISSION_IDS_PER_STATEMENT }, (_, i) => i + 1);
    const [stmt] = insertSubmissionsFromQueue(t.db, ids, FIELDS);
    const { sql, params } = (
      stmt as unknown as { toSQL(): { sql: string; params: unknown[] } }
    ).toSQL();
    expect(params).toHaveLength(99);
    expect(sql).toMatch(/^insert into "recrawl_submissions"/i);
    expect(sql).toMatch(/from "indexnow_queue"/i);
  });

  it('maps statuses to outcomes', () => {
    expect(submissionOutcome(200)).toEqual({ outcome: 'accepted', httpStatus: 200 });
    expect(submissionOutcome(202)).toEqual({ outcome: 'accepted', httpStatus: 202 });
    expect(submissionOutcome(429)).toEqual({ outcome: 'refused', httpStatus: 429 });
    expect(submissionOutcome(403)).toEqual({ outcome: 'refused', httpStatus: 403 });
    expect(submissionOutcome(422)).toEqual({ outcome: 'refused', httpStatus: 422 });
    expect(submissionOutcome(503)).toEqual({ outcome: 'failed', httpStatus: 503 });
    expect(submissionOutcome(0)).toEqual({ outcome: 'failed', httpStatus: null });
  });

  it('on success logs every sent URL, empties the queue, and ties the batch to the audit row', async () => {
    await enqueueIndexNowUrls(t.db, [
      { url: url('a'), priority: 1 },
      { url: url('b'), priority: 4 },
    ]);
    const result = await drain(respond(200));

    expect(await queued()).toEqual([]);
    const rows = await submissions();
    expect(rows.map((r) => [r.url, r.channel, r.outcome, r.httpStatus, r.priority])).toEqual([
      [url('a'), 'indexnow', 'accepted', 200, 1],
      [url('b'), 'indexnow', 'accepted', 200, 4],
    ]);
    expect(rows.every((r) => r.submittedAt === NOW.toISOString())).toBe(true);

    const audits = await drainAudits();
    expect(audits).toHaveLength(1);
    const batchId = (audits[0]!.metadata as { batchId: string }).batchId;
    expect(batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows.every((r) => r.batchId === batchId)).toBe(true);
    expect(result.batchId).toBe(batchId);
  });

  it('on a 429 logs refused rows, keeps the queue intact and writes no audit row', async () => {
    await enqueueIndexNowUrls(t.db, [url('a'), url('b')]);
    const result = await drain(respond(429, '{"errorCode":"TooManyRequests"}'));

    expect(await queued()).toEqual([url('a'), url('b')]);
    expect(await drainAudits()).toHaveLength(0);
    const rows = await submissions();
    expect(rows.map((r) => [r.url, r.outcome, r.httpStatus])).toEqual([
      [url('a'), 'refused', 429],
      [url('b'), 'refused', 429],
    ]);
    expect(result.batchId).toBe(rows[0]!.batchId);
  });

  it('still reports a refusal when the refusal log batch fails, and warns instead of throwing', async () => {
    await enqueueIndexNowUrls(t.db, [url('a'), url('b')]);
    // Every read goes through. Every batch fails, and the refusal log is the only one
    // this path runs.
    const db = withFailingBatches(t.db, () => new Error('boom'));
    const s = sinks();
    const result = await drainIndexNowQueue({
      db,
      env: ENV,
      ...s.deps,
      fetchImpl: respond(429, '{"errorCode":"TooManyRequests"}'),
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    expect(result.refused).toBe(true);
    expect(result.status).toBe(429);
    expect(result.reason).toMatch(/^indexnow_429: /);
    expect(result.pending).toBe(2);
    expect(result.batchId).toBeUndefined();

    const logFailed = s.logs.find((l) => l.message === 'aeci.indexnow.submission_log_failed');
    expect(logFailed).toMatchObject({ level: 'warn', status: 429, urls_count: 2 });
    expect(logFailed!.batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(logFailed!.error).toContain('boom');
    // The refusal warn is still emitted, exactly as without the log failure.
    expect(s.logs.find((l) => l.message === 'aeci.indexnow.submit_failed')).toMatchObject({
      level: 'warn',
      status: 429,
      pending: 2,
    });

    expect(await queued()).toEqual([url('a'), url('b')]);
    expect(await submissions()).toEqual([]);
  });

  it('logs a transport failure as failed with a NULL status', async () => {
    await enqueueIndexNowUrls(t.db, [url('a')]);
    const fetchImpl = vi.fn().mockRejectedValue(new Error('boom')) as unknown as typeof fetch;
    const s = sinks();
    await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
      sleep: async () => {},
    });

    expect(await queued()).toEqual([url('a')]);
    const rows = await submissions();
    expect(rows.map((r) => [r.outcome, r.httpStatus])).toEqual([['failed', null]]);
  });

  it('a retry after a refusal adds a second row per URL, in a new batch', async () => {
    await enqueueIndexNowUrls(t.db, [url('a'), url('b')]);
    await drain(respond(429));
    await drain(respond(200));

    expect(await queued()).toEqual([]);
    const rows = await submissions();
    expect(rows).toHaveLength(4);
    for (const u of [url('a'), url('b')]) {
      expect(rows.filter((r) => r.url === u).map((r) => r.outcome)).toEqual([
        'refused',
        'accepted',
      ]);
    }
    expect(new Set(rows.map((r) => r.batchId)).size).toBe(2);
  });

  it('never logs a retired URL, including when the whole batch is retired', async () => {
    await t.db.insert(slugRedirects).values({
      entity: 'product',
      fromSlug: 'old',
      toSlug: 'new',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await enqueueIndexNowUrls(t.db, [url('old'), url('live')]);
    await drain(respond(200));
    expect((await submissions()).map((r) => r.url)).toEqual([url('live')]);

    await enqueueIndexNowUrls(t.db, [url('old')]);
    const fetchImpl = respond(200);
    await drain(fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await queued()).toEqual([]);
    expect((await submissions()).map((r) => r.url)).toEqual([url('live')]);
  });

  it('writes nothing to the log on an empty buffer', async () => {
    const result = await drain(respond(200));
    expect(await submissions()).toEqual([]);
    expect(result.batchId).toBeUndefined();
  });
});

describe('drainIndexNowQueue — resend window (AECI-1130)', () => {
  const DAY = 24 * 60 * 60 * 1_000;
  const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY).toISOString();

  /** A prior drain's log row for `u`, as `insertSubmissionsFromQueue` writes it. */
  async function logged(u: string, outcome: 'accepted' | 'refused' | 'failed', when: string) {
    await t.db.insert(recrawlSubmissions).values({
      url: u,
      channel: 'indexnow',
      outcome,
      httpStatus: outcome === 'accepted' ? 200 : outcome === 'refused' ? 429 : null,
      batchId: `prior-${when}`,
      priority: 1,
      submittedAt: when,
    });
  }

  function drain(fetchImpl: typeof fetch, s = sinks()) {
    return drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl,
      now: () => NOW,
      sleep: async () => {},
    });
  }

  it('keeps the max age two days past the resend window (AECI-2437)', () => {
    expect(INDEXNOW_RESEND_MIN_DAYS).toBe(7);
    expect(INDEXNOW_EXPIRY_MARGIN_DAYS).toBe(2);
    expect(INDEXNOW_QUEUE_MAX_AGE_DAYS).toBe(9);
    expect(INDEXNOW_QUEUE_MAX_AGE_DAYS - INDEXNOW_RESEND_MIN_DAYS).toBeGreaterThanOrEqual(2);
  });

  // The worked example on AECI-2437. The day-7 send starts 15 minutes earlier in the
  // day than the day-0 send that was accepted, so the hold still covers it. With
  // equal 7-day windows the 00:05 sweep on day 8 deleted the row unsent.
  it('sends a held URL at the first daily send after its hold ends, before any sweep', async () => {
    const clockAt = (iso: string) => () => new Date(iso);
    const s = sinks();
    const day = (n: number, hhmm: string) =>
      new Date(Date.parse(`2026-09-0${1 + n}T${hhmm}:00.000Z`)).toISOString();

    // Day 0: the page is queued, the send starts late at 00:40 and is accepted.
    await enqueueIndexNowUrls(t.db, [url('held')], 'vendor', clockAt('2026-08-31T22:00:00.000Z'));
    const first = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...s.deps,
      fetchImpl: respond(200),
      now: clockAt(day(0, '00:40')),
      sleep: async () => {},
    });
    expect(first).toMatchObject({ ok: true, submitted: 1 });

    // Day 0, 09:00: the vendor edits again. The row is held for 7 days.
    await enqueueIndexNowUrls(t.db, [url('held')], 'vendor', clockAt(day(0, '09:00')));

    // Day 7: the sweep keeps it, and a send starting at 00:25 still holds it back.
    const hk7 = await runIndexNowHousekeeping({
      db: t.db,
      env: ENV,
      ...s.deps,
      now: clockAt(day(7, '00:05')),
    });
    expect(hk7).toMatchObject({ ok: true, expired: 0, deferred: 1 });
    const plan7 = await prepareIndexNowBatch({
      db: t.db,
      env: ENV,
      log: s.deps.log,
      now: clockAt(day(7, '00:25')),
    });
    expect(plan7).toEqual({ kind: 'empty', retired: 0 });
    expect(await queued()).toEqual([url('held')]);

    // Day 8: the sweep does not drop it, and the next send carries it.
    const hk8 = await runIndexNowHousekeeping({
      db: t.db,
      env: ENV,
      ...s.deps,
      now: clockAt(day(8, '00:05')),
    });
    expect(hk8).toMatchObject({ ok: true, expired: 0, deferred: 0, pending: 1 });
    const plan8 = await prepareIndexNowBatch({
      db: t.db,
      env: ENV,
      log: s.deps.log,
      now: clockAt(day(8, '00:20')),
    });
    expect(plan8).toMatchObject({ kind: 'ready', urls: [url('held')] });
  });

  it('still drops a held URL no send reaches for the whole max age', async () => {
    const queuedAt = new Date(NOW.getTime() - (INDEXNOW_QUEUE_MAX_AGE_DAYS * DAY + 60_000));
    await logged(url('stuck'), 'accepted', new Date(queuedAt.getTime() - 60_000).toISOString());
    await enqueueIndexNowUrls(t.db, [url('stuck')], 'vendor', () => queuedAt);

    const result = await runIndexNowHousekeeping({
      db: t.db,
      env: ENV,
      ...sinks().deps,
      now: () => NOW,
    });

    expect(result).toMatchObject({ ok: true, expired: 1, pending: 0 });
    expect(await queued()).toEqual([]);
  });

  it('defers a URL accepted 2 days ago: not sent, still queued, causes kept, no audit', async () => {
    await logged(url('recent'), 'accepted', daysAgo(2));
    const queuedAt = () => NOW;
    await enqueueIndexNowUrls(t.db, [url('recent'), url('fresh')], 'vendor', queuedAt);
    await enqueueRecrawlCauses(
      t.db,
      'indexnow',
      [url('recent'), url('fresh')],
      { source: 'promote', auditLogId: null, vendorId: null, productId: null, promoteJobId: 'j' },
      queuedAt,
    );

    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drain(fetchImpl, s);

    const body = JSON.parse((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![1].body);
    expect(body.urlList).toEqual([url('fresh')]);
    expect(result).toMatchObject({ ok: true, submitted: 1, deleted: 1, pending: 1, deferred: 1 });
    expect(await queued()).toEqual([url('recent')]);
    // The deferred URL keeps its cause, so the vendor history still reads "queued".
    const causes = await t.db.select({ url: recrawlQueueCauses.url }).from(recrawlQueueCauses);
    expect(causes.map((c) => c.url)).toEqual([url('recent')]);
    // The one audit row covers only the sent row.
    const audits = await drainAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({ rowsDeleted: 1 });
    expect(s.metrics).toContainEqual({
      metric: INDEXNOW_DEFERRED_METRIC,
      value: 1,
      tags: ['trigger:cron'],
    });
  });

  it('sends a URL accepted 8 days ago', async () => {
    await logged(url('old'), 'accepted', daysAgo(8));
    await enqueueIndexNowUrls(t.db, [url('old')], 'promote', () => NOW);

    const fetchImpl = respond(200);
    const result = await drain(fetchImpl);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: true, submitted: 1, deferred: 0, pending: 0 });
    expect(await queued()).toEqual([]);
  });

  it('does not defer on a refused or failed attempt: the engine never took the URL', async () => {
    await logged(url('refused'), 'refused', daysAgo(1));
    await logged(url('failed'), 'failed', daysAgo(1));
    await enqueueIndexNowUrls(t.db, [url('refused'), url('failed')], 'promote', () => NOW);

    const fetchImpl = respond(200);
    const result = await drain(fetchImpl);

    const body = JSON.parse((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![1].body);
    expect(body.urlList.sort()).toEqual([url('failed'), url('refused')]);
    expect(result).toMatchObject({ submitted: 2, deferred: 0 });
  });

  it('does not defer on a gsc_manual row for the same URL', async () => {
    await t.db.insert(recrawlSubmissions).values({
      url: url('manual'),
      channel: 'gsc_manual',
      outcome: 'requested',
      httpStatus: null,
      batchId: 'gsc-1',
      priority: null,
      submittedAt: daysAgo(1),
    });
    await enqueueIndexNowUrls(t.db, [url('manual')], 'promote', () => NOW);

    const fetchImpl = respond(200);
    expect(await drain(fetchImpl)).toMatchObject({ submitted: 1, deferred: 0 });
  });

  it('makes no request when every queued row is deferred, and deletes nothing', async () => {
    await logged(url('a'), 'accepted', daysAgo(1));
    await logged(url('b'), 'accepted', daysAgo(6));
    await enqueueIndexNowUrls(t.db, [url('a'), url('b')], 'promote', () => NOW);

    const fetchImpl = respond(200);
    const s = sinks();
    const result = await drain(fetchImpl, s);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, submitted: 0, deleted: 0, pending: 2, deferred: 2 });
    expect(await queued()).toEqual([url('a'), url('b')]);
    expect(await drainAudits()).toEqual([]);
    expect(s.metrics).toContainEqual({
      metric: INDEXNOW_DEFERRED_METRIC,
      value: 2,
      tags: ['trigger:cron'],
    });
  });

  it('sends the deferred row on the first drain after the window closes', async () => {
    await logged(url('later'), 'accepted', daysAgo(2));
    await enqueueIndexNowUrls(t.db, [url('later')], 'promote', () => NOW);
    expect(await drain(respond(200))).toMatchObject({ submitted: 0, deferred: 1 });

    // Six days on, the acceptance is eight days old and the row is six days old,
    // so it is past the resend window and inside the max age.
    const sixDaysOn = new Date(NOW.getTime() + 6 * DAY);
    const fetchImpl = respond(200);
    const result = await drainIndexNowQueue({
      db: t.db,
      env: ENV,
      ...sinks().deps,
      fetchImpl,
      now: () => sixDaysOn,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: true, submitted: 1, expired: 0, deferred: 0 });
  });

  it('reports the deferred gauge as 0 on an ordinary run', async () => {
    await enqueueIndexNowUrls(t.db, [url('x')], 'promote', () => NOW);
    const s = sinks();
    await drain(respond(200), s);
    expect(s.metrics).toContainEqual({
      metric: INDEXNOW_DEFERRED_METRIC,
      value: 0,
      tags: ['trigger:cron'],
    });
  });

  it('counts deferred rows with the same predicate the read uses', async () => {
    await logged(url('a'), 'accepted', daysAgo(1));
    await enqueueIndexNowUrls(t.db, [url('a'), url('b')], 'promote', () => NOW);
    const cutoff = staleCutoffIso(NOW, INDEXNOW_RESEND_MIN_DAYS);
    expect(await countDeferredIndexNowUrls(t.db, cutoff)).toBe(1);
    const rows = await readPendingIndexNowUrls(t.db, cutoff);
    expect(rows.map((r) => r.url)).toEqual([url('b')]);
  });

  it('keeps the drain read under D1s 100-bound-parameter cap', () => {
    const cutoff = staleCutoffIso(NOW, INDEXNOW_RESEND_MIN_DAYS);
    const first = pendingIndexNowUrlsQuery(t.db, cutoff, INDEXNOW_DRAIN_BATCH_SIZE).toSQL();
    const paged = pendingIndexNowUrlsQuery(t.db, cutoff, INDEXNOW_DRAIN_BATCH_SIZE, {
      priority: 2,
      queuedAt: NOW.toISOString(),
      id: 42,
    }).toSQL();
    expect(first.params.length).toBeLessThanOrEqual(100);
    expect(paged.params.length).toBeLessThanOrEqual(100);
    expect(paged.params).toContain(cutoff);
  });
});
