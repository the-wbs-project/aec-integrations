/**
 * Unit tests for the ADR 0013 cron→queue→consumer orchestration in
 * `scheduled.ts`. The dispatched job impls (`runDailySync`, `reportAlgoliaDrift`)
 * and Prisma/Datadog are mocked, so these lock in the orchestration contract
 * only: the cron `scheduled` handler enqueues when a queue binding is present,
 * runs inline when it is absent, and falls back to inline (logging the failure)
 * when `queue.send` rejects; the `queue` consumer `ack()`s on success and
 * `retry()`s on an unexpected throw.
 */

import { AdminDataQualityStatusSchema } from '@aeci/shared';
import { asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  auditLog,
  indexnowQueue,
  jobRuns,
  metricsDaily,
  notificationPreferences,
  pageViewClassifications,
  pageViewProductDailyBuilds,
  pageViews,
  pageViewsArchiveDays,
  planChangeSnapshots,
  acceptanceChainExports,
  agreementAcceptances,
  litigationHolds,
  products,
  profileDetails,
  profiles,
  requestConfirmations,
  reviews,
  statsCache,
  vendorActivityDaily,
  vendorRequests,
  vendors,
} from './db/schema';
import type { ScheduledJob, ScheduledJobMessageInput, Env } from './env';
import { makeTestDb, type TestDb } from './test/d1';
import { makeFakeR2Bucket } from './test/fake-r2';
import { memoryKv } from './test/memory-kv';
import { CRON_FAILURE_EMAIL_METRIC } from './lib/cron-failure-alert';
import { PRUNABLE } from './lib/retention-prune';
import { SITEMAP_DIRTY_KEY, SITEMAP_XML_KEY } from './lib/sitemap-store';

vi.mock('./posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
  submitMetricsBatch: vi.fn(),
}));
vi.mock('./lib/algolia-sync', () => ({ runDailySync: vi.fn() }));
vi.mock('./lib/algolia-drift', () => ({
  createAlgoliaCounter: vi.fn(() => ({})),
  reportAlgoliaDrift: vi.fn(),
  // The data-quality job (AECI-241) reuses this for its drift check; default to a
  // clean (empty) drift so the job runs without an Algolia round-trip.
  findAlgoliaIndexDrift: vi.fn(() => Promise.resolve([])),
}));
// The drift cron's remediation half (AECI-266) browses + deletes over Algolia's
// REST API with the real `fetch` clients. Unmocked, every drift dispatch here
// made a live outbound request against the fake `APP` app id — normally a fast
// NXDOMAIN, but on a CI runner a single dropped DNS packet costs a 5s resolver
// retry and the test blew the 5000ms timeout (main deploy 31933190326). The
// sweep's own behaviour is covered by `lib/algolia-orphans.spec.ts`; here it only
// has to complete, so stub it to a clean, network-free run.
vi.mock('./lib/algolia-orphans', () => ({
  DEFAULT_SAFETY_CAP: { maxDeletes: 50, maxFraction: 0.2, override: false },
  createAlgoliaObjectIdClient: vi.fn(() => ({})),
  createAlgoliaDeleteClient: vi.fn(() => ({})),
  sweepAlgoliaOrphans: vi.fn(() =>
    Promise.resolve({ entities: [], totalOrphans: 0, totalDeleted: 0 }),
  ),
  toOrphanSweepEntity: vi.fn(),
}));
// The data-quality job's unclaimed-logo check (AECI-1867) reads Algolia records with the
// real `fetch`. Unmocked, the digest test reached `app-dsn.algolia.net` (AECI-2073 guard).
// The reader's own behaviour is covered by `lib/algolia-unclaimed-logo.spec.ts`; here it
// returns no records, so the check runs and finds nothing.
vi.mock('./lib/algolia-unclaimed-logo', () => ({
  createUnclaimedLogoReader: vi.fn(() => ({
    indexName: (entity: string) => `test_${entity}`,
    logos: vi.fn(() => Promise.resolve([])),
  })),
}));
// Partial: the AECI-1509 watermark key constants stay real.
vi.mock('./lib/home-stats', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/home-stats')>()),
  runHomeStats: vi.fn(),
}));
// The weekly §7.6 refresh (AECI-624) GETs peeringdb.com with the real global
// `fetch`. Mocked for the same reason as the orphan sweep above: these tests
// assert orchestration, and a live outbound request from a unit test is a flake
// waiting for a CI runner with slow DNS. The refresh's own behaviour — fail-open,
// chunking, never re-verdicting — is covered by `lib/asn-registry.spec.ts`.
// Partial: only the network refresh is mocked. The read-only `loadAsnAnnotations`
// stays real, because the AECI-1345 classification writer reads it from D1.
vi.mock('./lib/asn-registry', async (importActual) => ({
  ...(await importActual<typeof import('./lib/asn-registry')>()),
  refreshAsnRegistry: vi.fn(() =>
    Promise.resolve({
      status: 'ok',
      fetched: 35_000,
      seen: 878,
      matched: 640,
      written: 640,
      failedChunks: 0,
    }),
  ),
}));
// Partial: the real reminder runs, so a spec can make one call reject (AECI-1513).
vi.mock('./lib/claim-owner-reminder', async (importActual) => {
  const actual = await importActual<typeof import('./lib/claim-owner-reminder')>();
  return {
    ...actual,
    runClaimOwnerReviewReminderSweep: vi.fn(actual.runClaimOwnerReviewReminderSweep),
  };
});
// Partial: the real rollup rebuild runs, without its one-second pause per day
// (AECI-2582), so a nightly traffic-classify spec does not wait 32 real seconds.
vi.mock('./lib/page-view-product-daily', async (importActual) => {
  const actual = await importActual<typeof import('./lib/page-view-product-daily')>();
  return {
    ...actual,
    rebuildRecentProductDaily: vi.fn(
      (...[db, throughDay, now, days]: Parameters<typeof actual.rebuildRecentProductDaily>) =>
        actual.rebuildRecentProductDaily(db, throughDay, now, days, { sleep: async () => {} }),
    ),
  };
});
vi.mock('./lib/reconciliation-sweep', () => ({ runReconciliationSweep: vi.fn() }));
// The §7 detector sweep (AECI-302) sends email and writes `audit_log`; mock it so
// these tests assert orchestration only (its own suite covers the behaviour).
vi.mock('./lib/attestation-notify', () => ({ runAttestationNotifySweep: vi.fn() }));
// The AECI-1536 thread retention pre-step deletes threads; mocked so these tests
// assert orchestration only. `lib/claim-thread-lifecycle.spec.ts` owns its behaviour.
vi.mock('./lib/claim-thread-lifecycle', async (importActual) => ({
  ...(await importActual<typeof import('./lib/claim-thread-lifecycle')>()),
  runThreadRetentionSweep: vi.fn(),
}));
// The §7 term-expiry sweep (AECI-613) sends email and writes `audit_log`; mock it
// so these tests assert orchestration only. Its behaviour — and in particular the
// §7.3 non-negotiable that it never writes `status` or `vendors.verified` — is
// covered by `lib/entitlement-expiry.spec.ts`.
vi.mock('./lib/entitlement-expiry', () => ({ runEntitlementExpirySweep: vi.fn() }));
// The AECI-1404 term-end lapse runs first inside the same job. It ends licenses and
// sends email, so it is mocked too: `lib/license-lapse.spec.ts` owns its behaviour.
vi.mock('./lib/license-lapse', () => ({ runLicenseLapse: vi.fn() }));
// The WAF poll (AECI-262) reaches Cloudflare's GraphQL Analytics API; mock the
// shared transport so the dispatch tests assert orchestration without a network call.
vi.mock('@aeci/shared/cloudflare-analytics', () => ({ fetchWafFirewallEvents: vi.fn() }));
vi.mock('./lib/d1-insights', async (importActual) => ({
  ...(await importActual<typeof import('./lib/d1-insights')>()),
  fetchD1Insights: vi.fn(),
}));
// The inline jobs (moderation snapshot, drift counter) call `getDb`; mock it to
// hand back the in-memory D1 harness so the real Drizzle reads run on real SQL.
vi.mock('./db/client', () => ({ getDb: vi.fn() }));
vi.mock('./lib/gsc-inspect-job', async (importActual) => ({
  ...(await importActual<typeof import('./lib/gsc-inspect-job')>()),
  runGscInspectChunk: vi.fn(),
}));

// AECI-820. The real ingest by default: with no `GSC_SA_KEY_JSON` it skips before any
// call, so the ALL_CRONS table runs it for real. Tests that need a Google answer
// stub one run with `mockResolvedValueOnce`.
vi.mock('./lib/search-ingest', async (importActual) => {
  const actual = await importActual<typeof import('./lib/search-ingest')>();
  return { ...actual, runGoogleSearchIngest: vi.fn(actual.runGoogleSearchIngest) };
});
// AECI-821. The real Bing lane by default: with no `BWT_API_KEY` it skips before any
// call. Tests that need a Bing answer stub one run, or give it a key and a fetch stub.
vi.mock('./lib/search-ingest-bing', async (importActual) => {
  const actual = await importActual<typeof import('./lib/search-ingest-bing')>();
  return { ...actual, runBingSearchIngest: vi.fn(actual.runBingSearchIngest) };
});

// AECI-936. The real per-page pull by default: with no `GSC_SA_KEY_JSON` it skips
// before any call. Tests that need a chunk's answer stub one with `mockResolvedValueOnce`.
vi.mock('./lib/search-console-pages', async (importActual) => {
  const actual = await importActual<typeof import('./lib/search-console-pages')>();
  return { ...actual, runSearchConsolePagesChunk: vi.fn(actual.runSearchConsolePagesChunk) };
});

// AECI-937. The same posture for the URL Inspection sweep.
vi.mock('./lib/search-console-urls', async (importActual) => {
  const actual = await importActual<typeof import('./lib/search-console-urls')>();
  return { ...actual, runSearchConsoleUrlsChunk: vi.fn(actual.runSearchConsoleUrlsChunk) };
});

import { fetchWafFirewallEvents } from '@aeci/shared/cloudflare-analytics';
import { fetchD1Insights } from './lib/d1-insights';

import { getDb } from './db/client';
import {
  logBatchToPosthog,
  logToPosthog,
  submitCount,
  submitGauge,
  submitMetricsBatch,
} from './posthog';

/** Every point sent through the batched metrics sender (AECI-1112), flattened. */
function batchedPoints(): { kind: string; metric: string; value: number; tags?: string[] }[] {
  return vi
    .mocked(submitMetricsBatch)
    .mock.calls.flatMap(
      (call) => call[3] as { kind: string; metric: string; value: number; tags?: string[] }[],
    );
}
import { reportAlgoliaDrift } from './lib/algolia-drift';
import { runDailySync } from './lib/algolia-sync';
import { sweepAlgoliaOrphans } from './lib/algolia-orphans';
import { resetAlgoliaWriteGuardWarning } from './lib/algolia-write-guard';
import { runAttestationNotifySweep } from './lib/attestation-notify';
import { runThreadRetentionSweep } from './lib/claim-thread-lifecycle';
import { runEntitlementExpirySweep } from './lib/entitlement-expiry';
import { enqueueIndexNowUrls } from './lib/indexnow-queue';
import { runLicenseLapse } from './lib/license-lapse';
import { refreshAsnRegistry } from './lib/asn-registry';
import { runClaimOwnerReviewReminderSweep } from './lib/claim-owner-reminder';
import { CHECKS } from './lib/data-quality';
import { SNAPSHOT_WRITTEN_METRIC_KEYS } from './lib/metrics-snapshot';
import { HOME_STATS_REFRESHED_KEY, runHomeStats } from './lib/home-stats';
import { runGscInspectChunk } from './lib/gsc-inspect-job';
import { runGoogleSearchIngest, type GoogleSearchIngestResult } from './lib/search-ingest';
import { runBingSearchIngest, type BingSearchIngestResult } from './lib/search-ingest-bing';
import {
  runSearchConsolePagesChunk,
  SCP_MAX_CHAIN,
  type SearchConsolePagesChunkResult,
} from './lib/search-console-pages';
import { runSearchConsoleUrlsChunk, type UrlStatusChunkResult } from './lib/search-console-urls';
import { runReconciliationSweep } from './lib/reconciliation-sweep';
import { ENQUEUE_RETRY_BACKOFF_MS, normalizeJobMessage, queue, scheduled } from './scheduled';

// AECI-2479: the build carries the six first in-force versions as upcoming. These cases use
// their own fixture versions, so the shared upcoming maps are emptied here.
vi.mock('@aeci/shared/api/agreements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aeci/shared/api/agreements')>()),
  LEGAL_AGREEMENT_UPCOMING_VERSIONS: {},
  LEGAL_POLICY_UPCOMING_VERSIONS: {},
  LEGAL_READER_UPCOMING_VERSIONS: {},
}));

// Must stay byte-equal to the constants / `wrangler.jsonc` triggers.
const MODERATION_CRON = '0 6 * * *';
const STATS_CRON = '0 7 * * *';
const SYNC_CRON = '0 8 * * *';
const DRIFT_CRON = '0 9 * * *';
const RECONCILE_CRON = '*/15 * * * *';
const DATA_QUALITY_CRON = '0 4 * * *';
const WAF_CRON = '0 * * * *';
const D1_INSIGHTS_CRON = '30 2 * * 2';
const ANALYTICS_CRON = '0 5 * * *';
const RETENTION_CRON = '0 3 * * *';
const ATTESTATION_NOTIFY_CRON = '0 10 * * *';
const ENTITLEMENT_EXPIRY_CRON = '0 11 * * *';
const PROTEST_REMINDER_CRON = '0 12 * * *';
// Cloudflare's day-of-week is 1=Sunday, so Monday is `2` (AECI-661). Kept as a
// literal rather than imported so the dispatcher test still fails if the real
// constant drifts silently.
const ASN_REGISTRY_CRON = '0 2 * * 2';
const INDEXNOW_DRAIN_CRON = '5 0 * * *';
const SNAPSHOT_CRON = '15 0 * * *';
const VENDOR_SNAPSHOT_CRON = '30 0 * * *';
const GSC_INSPECT_CRON = '0 13 * * *';
const CLAIM_OWNER_FALLBACK_CRON = '0 14 * * *';
const REQUEST_CONFIRMATION_EXPIRY_CRON = '30 14 * * *';
const TRAFFIC_CLASSIFY_CRON = '45 0 * * *';
const STRIPE_RECONCILE_CRON = '15 1 * * *';
const BRAND_ASSET_REMOVAL_CRON = '0 16 * * *';
const ACCEPTANCE_EVIDENCE_REMOVAL_CRON = '0 17 * * *';
const SITEMAP_REBUILD_CRON = '7-59/15 * * * *';
const PLAN_SNAPSHOT_CRON = '11-59/15 * * * *';
const ACCEPTANCE_CHAIN_CRON = '0 18 * * *';
const VENDOR_CLAIM_NUDGE_CRON = '0 15 * * *';
// Cloudflare's day-of-week is 1=Sunday, so this is Sundays (AECI-820). A literal,
// like ASN_REGISTRY_CRON above, so the dispatcher test fails if the constant drifts.
const SEARCH_INGEST_CRON = '0 22 * * 1';

const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;

function makeEnv(over: Partial<Env> = {}): Env {
  return {
    ALGOLIA_APP_ID: 'APP',
    ALGOLIA_ADMIN_KEY: 'write-key',
    ENV: 'staging',
    ...over,
  } as unknown as Env;
}

function cronController(cron: string) {
  return { cron, scheduledTime: 0, noRetry: vi.fn() } as unknown as Parameters<typeof scheduled>[0];
}

// A real Cloudflare queue message always carries a `timestamp` (queue receive
// time) — the consumer reads it as the `enqueuedAt` fallback, so the fakes must
// have one too.
const MSG_TIMESTAMP = new Date('2026-06-12T07:00:00.000Z');

function makeBatchFromBody(body: ScheduledJobMessageInput, queueName: string, attempts = 1) {
  const ack = vi.fn();
  const retry = vi.fn();
  const batch = {
    queue: queueName,
    messages: [{ id: '1', timestamp: MSG_TIMESTAMP, attempts, body, ack, retry }],
  } as unknown as Parameters<typeof queue>[0];
  return { batch, ack, retry };
}

function makeBatch(job: ScheduledJob, queueName: string, attempts = 1) {
  return makeBatchFromBody({ job, trigger: 'cron', enqueuedAt: 'x' }, queueName, attempts);
}

/** Every §7.2 bookkeeping row written so far, oldest first (AECI-583). */
const jobRunRows = () => t.db.select().from(jobRuns).orderBy(asc(jobRuns.id));

let t: TestDb;
beforeEach(async () => {
  vi.clearAllMocks();
  // runAlgoliaSync reads `result.entities` after the call; default to a clean run.
  vi.mocked(runDailySync).mockResolvedValue({ entities: [] } as never);
  // runHomeStatsJob reads `result.keys` after the call; default to a clean run.
  vi.mocked(runHomeStats).mockResolvedValue({ keys: [] } as never);
  // runAttestationNotifyJob logs the sweep's counts; default to a clean sweep.
  vi.mocked(runAttestationNotifySweep).mockResolvedValue({
    detectors: [],
    found: 0,
    suppressed: 0,
    capped: 0,
    sent: 0,
    portalOnly: 0,
    failed: 0,
    skipped: 0,
    digestsSent: 0,
  });
  // AECI-1536: the retention pre-step of the attestation job; default to nothing due.
  vi.mocked(runThreadRetentionSweep).mockResolvedValue({
    deleted: 0,
    pages: 0,
    truncated: false,
    raced: false,
    cutoff: '2024-10-29T00:00:00.000Z',
    auditEntries: [],
  });
  t = await makeTestDb();
  vi.mocked(getDb).mockReturnValue(t.dbCtx);
});
afterEach(() => t.dispose());

describe('scheduled (cron producer)', () => {
  it('enqueues the sync job when the queue binding is present (does not run inline)', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ ALGOLIA_SYNC_QUEUE: { send } as never });

    await scheduled(cronController(SYNC_CRON), env, ctx);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ job: 'sync', trigger: 'cron' }));
    expect(runDailySync).not.toHaveBeenCalled();
  });

  it('enqueues the drift job onto its own queue', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ ALGOLIA_DRIFT_QUEUE: { send } as never });

    await scheduled(cronController(DRIFT_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ job: 'drift', trigger: 'cron' }));
    expect(reportAlgoliaDrift).not.toHaveBeenCalled();
  });

  it('enqueues the stats job onto its own queue (AECI-178)', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ STATS_QUEUE: { send } as never });

    await scheduled(cronController(STATS_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ job: 'stats', trigger: 'cron' }));
    expect(runHomeStats).not.toHaveBeenCalled();
  });

  it('enqueues the reconcile job onto its own queue every 15 min (AECI-214)', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ RECONCILE_QUEUE: { send } as never });

    await scheduled(cronController(RECONCILE_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'reconcile', trigger: 'cron' }),
    );
    expect(runReconciliationSweep).not.toHaveBeenCalled();
  });

  it('runs the reconcile sweep inline when no RECONCILE_QUEUE binding is present', async () => {
    await scheduled(cronController(RECONCILE_CRON), makeEnv(), ctx);

    expect(runReconciliationSweep).toHaveBeenCalledTimes(1);
  });

  it('runs the job inline when no queue binding is present (local)', async () => {
    // The local Algolia write guard would refuse the sync itself, so opt in.
    const env = makeEnv({ ENV: 'development', ALGOLIA_ALLOW_LOCAL_WRITES: 'true' });
    await scheduled(cronController(SYNC_CRON), env, ctx);

    expect(runDailySync).toHaveBeenCalledTimes(1);
  });

  describe('inline-path logging (AECI-1423)', () => {
    const BINDING_MISSING = 'aeci.scheduled.queue_binding_missing';
    const bindingMissingCalls = () =>
      vi.mocked(logToPosthog).mock.calls.filter((c) => c[3].message === BINDING_MISSING);

    let info: MockInstance<typeof console.info>;
    let warn: MockInstance<typeof console.warn>;
    beforeEach(() => {
      info = vi.spyOn(console, 'info').mockImplementation(() => {});
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      info.mockRestore();
      warn.mockRestore();
    });

    const dispatchLines = (spy: MockInstance<typeof console.info>) =>
      spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('scheduled: '));

    it('logs a queue-less job at info level on production, with no warning or error', async () => {
      await scheduled(cronController(MODERATION_CRON), makeEnv({ ENV: 'production' }), ctx);

      expect(dispatchLines(info)).toEqual([
        'scheduled: "moderation" is queue-less by design, running inline',
      ]);
      expect(dispatchLines(warn)).toEqual([]);
      expect(bindingMissingCalls()).toEqual([]);
      expect(submitGauge).toHaveBeenCalled();
    });

    it.each(['staging', 'demo', 'production'] as const)(
      'logs an error when a queue-backed job has no binding on %s, and still runs it',
      async (ENV) => {
        await scheduled(cronController(SYNC_CRON), makeEnv({ ENV }), ctx);

        const calls = bindingMissingCalls();
        expect(calls).toHaveLength(1);
        expect(calls[0]![2].url).toBe('https://aeci-api/cron/algolia-sync');
        expect(calls[0]![3]).toEqual({
          level: 'error',
          message: BINDING_MISSING,
          source: 'scheduled-cron',
          job: 'sync',
        });
        expect(dispatchLines(warn)).toEqual([]);
        expect(runDailySync).toHaveBeenCalledTimes(1);
      },
    );

    it.each([['development'], [undefined]] as const)(
      'keeps the plain local warning when ENV is %s, with no error',
      async (ENV) => {
        await scheduled(cronController(STATS_CRON), makeEnv({ ENV }), ctx);

        expect(dispatchLines(warn)).toEqual([
          'scheduled: no queue binding for "stats", running inline (local)',
        ]);
        expect(bindingMissingCalls()).toEqual([]);
        expect(runHomeStats).toHaveBeenCalledTimes(1);
      },
    );

    it('logs none of the three when a queue-backed job enqueues', async () => {
      const send = vi.fn().mockResolvedValue(undefined);
      await scheduled(
        cronController(SYNC_CRON),
        makeEnv({ ENV: 'production', ALGOLIA_SYNC_QUEUE: { send } as never }),
        ctx,
      );

      expect(send).toHaveBeenCalledTimes(1);
      expect(dispatchLines(info)).toEqual([]);
      expect(dispatchLines(warn)).toEqual([]);
      expect(bindingMissingCalls()).toEqual([]);
    });
  });

  it('runs the stats job inline when no STATS_QUEUE binding is present', async () => {
    await scheduled(cronController(STATS_CRON), makeEnv(), ctx);

    expect(runHomeStats).toHaveBeenCalledTimes(1);
  });

  it('snapshots the moderation queue inline on the 06:00 cron (queue-less) and emits its gauges', async () => {
    // Seed 3 pending reviews (one older) on the harness — the real Drizzle reads run.
    await t.db.insert(products).values({ id: 'p1', slug: 'p1', name: 'P1' });
    const review = (id: string, createdAt: string) => ({
      id,
      productId: 'p1',
      ratingOverall: 5,
      ratingOnboarding: 5,
      title: 't',
      body: 'b',
      status: 'pending',
      createdAt,
    });
    await t.db
      .insert(reviews)
      .values([
        review('r1', '2026-06-10T06:00:00.000Z'),
        review('r2', '2026-06-11T06:00:00.000Z'),
        review('r3', '2026-06-12T06:00:00.000Z'),
      ]);

    // Even with every queue bound, moderation has no producer → always inline.
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({
      ALGOLIA_SYNC_QUEUE: { send } as never,
      ALGOLIA_DRIFT_QUEUE: { send } as never,
      STATS_QUEUE: { send } as never,
    });

    await scheduled(cronController(MODERATION_CRON), env, ctx);

    expect(send).not.toHaveBeenCalled();
    const gauges = vi.mocked(submitGauge).mock.calls;
    const names = gauges.map((c) => c[3]);
    expect(names).toEqual([
      'aeci.moderation.queue_depth',
      'aeci.moderation.queue_oldest_age_hours',
    ]);
    // Depth gauge reflects the 3 seeded pending reviews.
    expect(gauges[0]![4]).toBe(3);
  });

  it('enqueues the data-quality job onto its own queue (AECI-241)', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ DATA_QUALITY_QUEUE: { send } as never });

    await scheduled(cronController(DATA_QUALITY_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'data_quality', trigger: 'cron' }),
    );
    // Did not run inline: no per-run heartbeat was emitted.
    expect(submitCount).not.toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.data_quality.job',
      expect.anything(),
      expect.anything(),
    );
  });

  it('runs the data-quality job inline when no DATA_QUALITY_QUEUE binding is present', async () => {
    // Real checks run against the in-memory D1 (empty → all clean), so the digest
    // is not needed and no send is attempted. Assert the run heartbeat fired.
    await scheduled(cronController(DATA_QUALITY_CRON), makeEnv(), ctx);

    expect(batchedPoints()).toContainEqual({
      kind: 'count',
      metric: 'aeci.data_quality.job',
      value: 1,
      tags: ['trigger:cron', 'outcome:success'],
    });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.data_quality.email',
      1,
      ['outcome:not_needed'],
    );
    expect(submitCount).not.toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.email.send',
      1,
      expect.arrayContaining(['template:digest-data-quality']),
    );
    const [row] = await jobRunRows();
    expect((row?.detail as { email: string }).email).toBe('not_needed');
  });

  it('sends the data-quality digest when a run has a warn finding (production rule)', async () => {
    // A vendor with no products is a `warn` finding. makeEnv() has no ENV, so the
    // production rule applies and the digest is attempted. The fail-open transport
    // skips with no RESEND_API_KEY.
    await t.db.insert(vendors).values({ id: 'v-dq', slug: 'dq-vendor', companyName: 'DQ Vendor' });
    await scheduled(cronController(DATA_QUALITY_CRON), makeEnv(), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.data_quality.email',
      1,
      ['outcome:skipped'],
    );
    // The shared email metric carries the digest's registry id as its template tag, so
    // the AECI-1206 email insight and alerts see the digest like any other send.
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.email.send',
      1,
      ['outcome:skipped', 'template:digest-data-quality'],
    );
  });

  it('enqueues the attestation-notify job onto its own queue (AECI-302)', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ ATTESTATION_NOTIFY_QUEUE: { send } as never });

    await scheduled(cronController(ATTESTATION_NOTIFY_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'attestation_notify', trigger: 'cron' }),
    );
    expect(runAttestationNotifySweep).not.toHaveBeenCalled();
  });

  it('always runs the entitlement-expiry sweep inline — it is queue-less by design (AECI-613)', async () => {
    // Even with every other queue bound, §7.1 gives this job no producer: one
    // indexed read plus a handful of fail-open emails does not earn a queue.
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({
      ALGOLIA_SYNC_QUEUE: { send } as never,
      ATTESTATION_NOTIFY_QUEUE: { send } as never,
      DATA_QUALITY_QUEUE: { send } as never,
    });

    await scheduled(cronController(ENTITLEMENT_EXPIRY_CRON), env, ctx);

    expect(send).not.toHaveBeenCalled();
    expect(runEntitlementExpirySweep).toHaveBeenCalledTimes(1);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.entitlement.expiry.job',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
  });

  it('records an entitlement-expiry crash as a failed run rather than rethrowing (AECI-613)', async () => {
    // Unlike the attestation sweep this one does NOT rethrow: a warning delayed by
    // a night costs a day of lead time on an offline renewal, and a retry would
    // re-send every notice whose fence write is what failed.
    vi.mocked(runEntitlementExpirySweep).mockRejectedValueOnce(new Error('D1 down'));

    await expect(
      scheduled(cronController(ENTITLEMENT_EXPIRY_CRON), makeEnv(), ctx),
    ).resolves.toBeUndefined();

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.entitlement.expiry.job',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
  });

  describe('the term-end lapse pre-step (AECI-1404)', () => {
    const cleanSweep = {
      due: 0,
      suppressed: 0,
      capped: 0,
      malformed: 0,
      warned: 0,
      vendor: {
        sent: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        suppressed: 0,
        duplicate: 0,
        paused: 0,
      },
      admin: { sent: 0, failed: 0, unknown: 0, skipped: 0, suppressed: 0, duplicate: 0, paused: 0 },
      batchFailures: 0,
    };
    const emails = {
      sent: 2,
      failed: 0,
      unknown: 0,
      skipped: 0,
      suppressed: 0,
      duplicate: 0,
      paused: 0,
    };

    it('runs the lapse BEFORE the warning sweep, and records its counts on the job row', async () => {
      const order: string[] = [];
      vi.mocked(runLicenseLapse).mockImplementationOnce(async () => {
        order.push('lapse');
        return {
          lapsedTerms: 2,
          lapsedLicenses: 5,
          carried: 1,
          droppedProducts: 3,
          capped: 0,
          batchFailures: 0,
          emails,
        };
      });
      vi.mocked(runEntitlementExpirySweep).mockImplementationOnce(async () => {
        order.push('sweep');
        return cleanSweep;
      });

      await scheduled(cronController(ENTITLEMENT_EXPIRY_CRON), makeEnv(), ctx);

      expect(order).toEqual(['lapse', 'sweep']);
      const [row] = await jobRunRows();
      expect(row?.outcome).toBe('ok');
      expect(row?.detail).toMatchObject({
        job: 'entitlement-expiry',
        lapsed_terms: 2,
        lapsed_licenses: 5,
        carried: 1,
        lapse_capped: 0,
        lapse_batch_failures: 0,
        lapse_email: emails,
      });
      // AECI-1663 retired the last-license contest re-route and its job-run key.
      expect(row?.detail).not.toHaveProperty('rerouted_contests');
    });

    it('still sends the warnings when the lapse crashes, and records a failed run', async () => {
      vi.mocked(runLicenseLapse).mockRejectedValueOnce(new Error('D1 down'));
      vi.mocked(runEntitlementExpirySweep).mockResolvedValueOnce(cleanSweep);

      await scheduled(cronController(ENTITLEMENT_EXPIRY_CRON), makeEnv(), ctx);

      expect(runEntitlementExpirySweep).toHaveBeenCalledTimes(1);
      const [row] = await jobRunRows();
      expect(row?.outcome).toBe('failed');
      expect(row?.detail).toMatchObject({ lapse_error: 'D1 down' });
      expect(submitCount).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        'aeci.entitlement.expiry.job',
        1,
        ['trigger:cron', 'outcome:failed'],
      );
    });
  });

  describe('the private-thread retention pre-step (AECI-1536)', () => {
    const swept = {
      deleted: 3,
      pages: 1,
      truncated: false,
      raced: false,
      cutoff: '2024-10-29T10:00:00.000Z',
      auditEntries: [],
    };

    it('runs before the attestation sweep and records its counts on the job_runs row', async () => {
      const order: string[] = [];
      vi.mocked(runThreadRetentionSweep).mockImplementationOnce(async () => {
        order.push('retention');
        return swept;
      });
      const clean = await runAttestationNotifySweep({} as never, {} as never, {} as never);
      vi.mocked(runAttestationNotifySweep).mockClear();
      vi.mocked(runAttestationNotifySweep).mockImplementationOnce(async () => {
        order.push('notify');
        return clean;
      });

      await scheduled(cronController(ATTESTATION_NOTIFY_CRON), makeEnv(), ctx);

      expect(order).toEqual(['retention', 'notify']);
      const [row] = await jobRunRows();
      expect(row?.outcome).toBe('ok');
      expect(row?.detail).toMatchObject({
        job: 'attestation-notify',
        threadRetention: { deleted: 3, pages: 1, truncated: false, raced: false },
      });
    });

    it('still runs the attestation sweep when the retention step crashes', async () => {
      vi.mocked(runThreadRetentionSweep).mockRejectedValueOnce(new Error('D1 down'));

      await scheduled(cronController(ATTESTATION_NOTIFY_CRON), makeEnv(), ctx);

      expect(runAttestationNotifySweep).toHaveBeenCalledTimes(1);
      const [row] = await jobRunRows();
      expect(row?.outcome).toBe('ok');
      expect(row?.detail).toMatchObject({ threadRetention: { failed: 'D1 down' } });
      expect(logToPosthog).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ level: 'error', message: 'aeci.thread.retention.crashed' }),
      );
    });
  });

  it('runs the attestation sweep inline when no ATTESTATION_NOTIFY_QUEUE binding is present', async () => {
    await scheduled(cronController(ATTESTATION_NOTIFY_CRON), makeEnv(), ctx);

    expect(runAttestationNotifySweep).toHaveBeenCalledTimes(1);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.attestation.notify.job',
      1,
      ['trigger:cron', 'outcome:success'],
    );
  });

  /** Run a cron tick with fake timers, so the enqueue back-off (AECI-2457) does not
   *  hold the test for a real second. */
  async function runTickWithFakeTimers(cron: string, env: Env): Promise<void> {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const run = scheduled(cronController(cron), env, ctx);
      await vi.runAllTimersAsync();
      await run;
    } finally {
      vi.useRealTimers();
    }
  }

  it('falls back to an inline run and logs to PostHog when queue.send rejects twice', async () => {
    const send = vi.fn().mockRejectedValue(new Error('queue down'));
    const env = makeEnv({ ALGOLIA_SYNC_QUEUE: { send } as never });

    await runTickWithFakeTimers(SYNC_CRON, env);

    expect(send).toHaveBeenCalledTimes(2); // the send, then one retry (AECI-2457)
    expect(runDailySync).toHaveBeenCalledTimes(1); // ran inline rather than dropping the tick
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      env,
      expect.anything(),
      expect.objectContaining({ level: 'warn', message: 'aeci.scheduled.enqueue_retry' }),
    );
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      env,
      expect.anything(),
      expect.objectContaining({ level: 'error', message: 'aeci.algolia.sync.enqueue_failed' }),
    );
  });

  it('retries a refused send once after a back-off and skips the inline run when it lands (AECI-2457)', async () => {
    const reason = 'Queue is overloaded. Please back off. (10250)';
    const send = vi.fn().mockRejectedValueOnce(new Error(reason)).mockResolvedValue(undefined);
    const env = makeEnv({ ALGOLIA_SYNC_QUEUE: { send } as never });

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const run = scheduled(cronController(SYNC_CRON), env, ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledTimes(1); // still waiting out the back-off
      await vi.advanceTimersByTimeAsync(ENQUEUE_RETRY_BACKOFF_MS);
      await run;
    } finally {
      vi.useRealTimers();
    }

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toEqual(send.mock.calls[0]?.[0]); // the same message
    expect(runDailySync).not.toHaveBeenCalled(); // the consumer runs it, not the tick
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      env,
      expect.anything(),
      expect.objectContaining({
        level: 'warn',
        message: 'aeci.scheduled.enqueue_retry',
        source: 'algolia-sync-cron',
        job: 'sync',
        backoffMs: ENQUEUE_RETRY_BACKOFF_MS,
        reason,
      }),
    );
    expect(logToPosthog).not.toHaveBeenCalledWith(
      ctx,
      env,
      expect.anything(),
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('does not retry a send that lands the first time', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ ALGOLIA_SYNC_QUEUE: { send } as never });

    await scheduled(cronController(SYNC_CRON), env, ctx);

    expect(send).toHaveBeenCalledTimes(1);
    expect(logToPosthog).not.toHaveBeenCalledWith(
      ctx,
      env,
      expect.anything(),
      expect.objectContaining({ message: 'aeci.scheduled.enqueue_retry' }),
    );
  });

  it('runs the weekly ASN-registry refresh inline (queue-less) and reports coverage (AECI-624)', async () => {
    // Even with every queue bound, asn_registry has no producer, so it always
    // runs inline. Provisioning a twelfth queue for a job whose retry semantics
    // are already "try again next Monday" would be infrastructure for its own sake.
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({
      ALGOLIA_SYNC_QUEUE: { send } as never,
      STATS_QUEUE: { send } as never,
    });

    await scheduled(cronController(ASN_REGISTRY_CRON), env, ctx);

    expect(send).not.toHaveBeenCalled();
    expect(refreshAsnRegistry).toHaveBeenCalledTimes(1);
    // Coverage, not row count, is the gauge: it is what decides whether a given
    // Activity row shows an annotation, and it decays silently between runs as
    // new networks arrive.
    expect(submitGauge).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.asn_registry.coverage',
      640 / 878,
      [],
    );
  });

  it('records the ASN refresh as failed — never ok — when the upstream is unreachable', async () => {
    // The job must not swallow an outage into a green tick: the registry is still
    // serving annotations from last-known-good rows and the operator has to be
    // able to see that the feed stopped.
    vi.mocked(refreshAsnRegistry).mockResolvedValueOnce({
      status: 'failed',
      fetched: 0,
      seen: 0,
      matched: 0,
      written: 0,
      failedChunks: 0,
      reason: 'peeringdb responded 503',
    });

    await scheduled(cronController(ASN_REGISTRY_CRON), makeEnv(), ctx);

    const rows = await t.db.select().from(jobRuns);
    const row = rows.find((r) => r.job === 'asn-registry');
    expect(row?.outcome).toBe('failed');
    expect(row?.detail).toMatchObject({ job: 'asn-registry', reason: 'peeringdb responded 503' });
  });

  it('carries the chunk error into the detail when a partial ASN write fails (AECI-2536)', async () => {
    // A partial write is `failed`, and the failure email reads `detail.reason`.
    // Without it the email said the job "reported failed without a reason".
    vi.mocked(refreshAsnRegistry).mockResolvedValueOnce({
      status: 'ok',
      fetched: 36112,
      seen: 6496,
      matched: 4939,
      written: 4919,
      failedChunks: 1,
      reason: 'D1_ERROR: example',
    });

    await scheduled(cronController(ASN_REGISTRY_CRON), makeEnv(), ctx);

    const rows = await t.db.select().from(jobRuns);
    const row = rows.find((r) => r.job === 'asn-registry');
    expect(row?.outcome).toBe('failed');
    expect(row?.detail).toMatchObject({
      job: 'asn-registry',
      written: 4919,
      failedChunks: 1,
      reason: 'D1_ERROR: example',
    });
  });

  it('runs the WAF poll inline (queue-less) and skips when no analytics token is set', async () => {
    // Even with every queue bound, waf has no producer → always inline; and with
    // no CF_ANALYTICS_API_TOKEN it no-ops with the skip heartbeat (AECI-262).
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({
      ALGOLIA_SYNC_QUEUE: { send } as never,
      STATS_QUEUE: { send } as never,
    });

    await scheduled(cronController(WAF_CRON), env, ctx);

    expect(send).not.toHaveBeenCalled();
    expect(fetchWafFirewallEvents).not.toHaveBeenCalled();
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.waf.poll',
      1,
      ['trigger:cron', 'outcome:skipped_no_creds'],
    );
  });

  describe('weekly D1 query-cost report (AECI-2264)', () => {
    const creds = {
      CF_ANALYTICS_API_TOKEN: 'cf-analytics',
      CF_ACCOUNT_ID: 'acct',
      D1_INSIGHTS_DATABASE_ID: 'db-1',
    };
    const heavyPublicRead = {
      query: 'select "id", "slug" from "vendors" order by "name"',
      runs: 66,
      rowsRead: 652_026,
      rowsWritten: 0,
      durationMs: 900,
      avgRowsRead: 9_879,
    };

    it('the Monday cron enqueues one message on RECONCILE_QUEUE and does not run inline (AECI-2402)', async () => {
      const send = vi.fn().mockResolvedValue(undefined);
      await scheduled(
        cronController(D1_INSIGHTS_CRON),
        makeEnv({ ...creds, RECONCILE_QUEUE: { send } as never }),
        ctx,
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ job: 'd1_insights', trigger: 'cron' }),
      );
      expect(fetchD1Insights).not.toHaveBeenCalled();
      expect(await jobRunRows()).toHaveLength(0);
    });

    it('a hand-pushed {job} on the reconcile queue runs the report, tagged trigger:manual (AECI-2402)', async () => {
      vi.mocked(fetchD1Insights).mockResolvedValue({
        ok: true,
        queries: [],
        rowsReadThisWeek: 100,
        rowsReadLastWeek: 100,
        readQueriesThisWeek: 3,
      });
      const { batch, ack, retry } = makeBatchFromBody(
        { job: 'd1_insights' },
        'aeci-reconcile-staging',
      );

      await queue(batch, makeEnv(creds), ctx);

      expect(fetchD1Insights).toHaveBeenCalledTimes(1);
      const points = vi.mocked(submitMetricsBatch).mock.calls.flatMap((c) => c[3]);
      expect(points).toContainEqual({
        kind: 'count',
        metric: 'aeci.d1_insights.run',
        value: 1,
        tags: ['trigger:manual', 'outcome:ok'],
      });
      const [run] = await jobRunRows();
      expect(run).toMatchObject({ job: 'd1-insights', outcome: 'ok' });
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
    });

    it('a manual run that Cloudflare refuses is recorded as failed and ack()ed, never retried', async () => {
      vi.mocked(fetchD1Insights).mockResolvedValue({ ok: false, message: 'not authorized' });
      const { batch, ack, retry } = makeBatchFromBody(
        { job: 'd1_insights' },
        'aeci-reconcile-production',
      );

      await queue(batch, makeEnv(creds), ctx);

      expect(submitCount).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        'aeci.d1_insights.run',
        1,
        ['trigger:manual', 'outcome:failed'],
      );
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
    });

    it('skips with the heartbeat when the account or database id is missing', async () => {
      const { batch } = makeBatch('d1_insights', 'aeci-reconcile-staging');
      await queue(batch, makeEnv({ CF_ANALYTICS_API_TOKEN: 'cf-analytics' }), ctx);
      expect(fetchD1Insights).not.toHaveBeenCalled();
      expect(submitCount).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        'aeci.d1_insights.run',
        1,
        ['trigger:cron', 'outcome:skipped_no_creds'],
      );
    });

    it('emits both alert gauges and one batched log request', async () => {
      vi.mocked(fetchD1Insights).mockResolvedValue({
        ok: true,
        queries: [heavyPublicRead],
        rowsReadThisWeek: 380,
        rowsReadLastWeek: 200,
        readQueriesThisWeek: 9,
      });

      await queue(makeBatch('d1_insights', 'aeci-reconcile-staging').batch, makeEnv(creds), ctx);

      expect(vi.mocked(fetchD1Insights).mock.calls[0]![1]).toEqual({
        apiToken: 'cf-analytics',
        accountId: 'acct',
        databaseId: 'db-1',
      });
      const points = vi.mocked(submitMetricsBatch).mock.calls.flatMap((c) => c[3]);
      expect(points).toEqual(
        expect.arrayContaining([
          { kind: 'gauge', metric: 'aeci.d1_insights.over_budget', value: 1, tags: [] },
          { kind: 'gauge', metric: 'aeci.d1_insights.rows_read_growth', value: 1.9, tags: [] },
          {
            kind: 'count',
            metric: 'aeci.d1_insights.run',
            value: 1,
            tags: ['trigger:cron', 'outcome:ok'],
          },
        ]),
      );
      expect(logBatchToPosthog).toHaveBeenCalledTimes(1);
      const lines = vi.mocked(logBatchToPosthog).mock.calls[0]![3];
      expect(lines[0]).toMatchObject({
        level: 'warn',
        avg_rows_read: 9_879,
        runs: 66,
        query: heavyPublicRead.query,
      });
      expect(lines.at(-1)).toMatchObject({ level: 'warn', over_budget: 1, growth: 1.9 });
      expect(logToPosthog).not.toHaveBeenCalled();
    });

    it('records a Cloudflare refusal as failed', async () => {
      vi.mocked(fetchD1Insights).mockResolvedValue({ ok: false, message: 'not authorized' });

      await queue(makeBatch('d1_insights', 'aeci-reconcile-staging').batch, makeEnv(creds), ctx);

      expect(submitCount).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        'aeci.d1_insights.run',
        1,
        ['trigger:cron', 'outcome:failed'],
      );
      expect(submitMetricsBatch).not.toHaveBeenCalled();
    });
  });

  it('polls the previous hour and emits the blocked count per mitigation group (AECI-262)', async () => {
    vi.mocked(fetchWafFirewallEvents).mockResolvedValue({
      ok: true,
      truncated: false,
      groups: [
        {
          count: 9,
          action: 'block',
          source: 'ratelimit',
          ruleId: 'rule-a',
          host: 'demo.aecintegrations.com',
        },
      ],
    });
    const env = makeEnv({
      CF_ANALYTICS_API_TOKEN: 'cf-analytics',
      CF_ZONE_ID: 'zone-1',
      PUBLIC_SITE_URL: 'https://demo.aecintegrations.com',
    });

    await scheduled(cronController(WAF_CRON), env, ctx);

    expect(fetchWafFirewallEvents).toHaveBeenCalledTimes(1);
    // host-scoped to this env's PUBLIC_SITE_URL host (shared-zone de-dup).
    expect(vi.mocked(fetchWafFirewallEvents).mock.calls[0]![2]).toMatchObject({
      host: 'demo.aecintegrations.com',
    });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.waf.ratelimit.blocked',
      9,
      ['rule:rule-a', 'action:block', 'host:demo.aecintegrations.com', 'source:ratelimit'],
    );
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.waf.poll',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
  });

  it('emits the failure heartbeat when the Cloudflare query fails (AECI-262)', async () => {
    vi.mocked(fetchWafFirewallEvents).mockResolvedValue({ ok: false, message: 'bad token' });
    const env = makeEnv({
      CF_ANALYTICS_API_TOKEN: 'cf-analytics',
      CF_ZONE_ID: 'zone-1',
      PUBLIC_SITE_URL: 'https://demo.aecintegrations.com',
    });

    await scheduled(cronController(WAF_CRON), env, ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.waf.poll',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect(submitCount).not.toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.waf.ratelimit.blocked',
      expect.anything(),
      expect.anything(),
    );
  });

  it('runs the analytics digest inline on the 05:00 (noon Jakarta) cron (queue-less) and emits its email metric (AECI-526)', async () => {
    // Seed a product + views so the real Drizzle aggregation runs against the harness.
    await t.db.insert(products).values({ id: 'p1', slug: 'p1', name: 'P1' });
    await t.db.insert(pageViews).values([
      { path: '/products/p1', productId: 'p1', createdAt: '2026-07-23T10:00:00.000Z' },
      { path: '/', createdAt: '2026-07-23T11:00:00.000Z' },
    ]);

    // Even with every queue bound, analytics has no producer → always inline; and with
    // no RESEND_API_KEY / SUPPORT_EMAIL the fail-open send resolves 'skipped'.
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({
      ALGOLIA_SYNC_QUEUE: { send } as never,
      DATA_QUALITY_QUEUE: { send } as never,
    });

    await scheduled(cronController(ANALYTICS_CRON), env, ctx);

    expect(send).not.toHaveBeenCalled();
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.analytics_digest.email',
      1,
      ['outcome:skipped'],
    );
    // Same template tag contract as the data-quality digest (AECI-1206).
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.email.send',
      1,
      ['outcome:skipped', 'template:digest-analytics'],
    );
    // AECI-2365: the alert gauges are sent though the email was skipped. The seeded day
    // has no traffic classes, so each list reports that its check did not run.
    for (const list of ['clients', 'identities', 'network_groups']) {
      expect(submitGauge).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        'aeci.analytics_digest.unresolved_top_share',
        -1,
        [`list:${list}`],
      );
    }
  });
});

describe('analytics digest job_runs detail (AECI-1346)', () => {
  afterEach(() => vi.useRealTimers());

  async function classified(day: string, cls: string, version: string) {
    const [row] = await t.db
      .insert(pageViews)
      .values({
        path: '/',
        userAgentHash: `ua-${day}`,
        cfAsn: 7922,
        createdAt: `${day}T10:00:00.000Z`,
      })
      .returning({ id: pageViews.id });
    t.raw
      .prepare(
        `INSERT INTO page_view_classifications
           (page_view_id, class, reason_codes, classifier_version, evaluated_at,
            evidence_from, evidence_to, view_day, created_at)
         VALUES (?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row!.id,
        cls,
        version,
        `${day}T23:59:00.000Z`,
        `${day}T00:00:00.000Z`,
        `${day}T00:00:00.000Z`,
        day,
        `${day}T23:59:00.000Z`,
      );
  }

  it('sends the weekly digest after the daily on a Monday, and records it (AECI-2532)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T05:00:00.000Z'));

    await scheduled(cronController(ANALYTICS_CRON), makeEnv({ ENV: 'production' }), ctx);

    const [run] = await jobRunRows();
    // No RESEND_API_KEY or WEEKLY_DIGEST_TO in the harness, so the send is skipped.
    expect(run?.detail).toMatchObject({ job: 'analytics-digest', weekly: 'skipped' });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.email.send',
      1,
      ['outcome:skipped', 'template:digest-weekly'],
    );
  });

  it('does not send the weekly digest on the other six days (AECI-2532)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T05:00:00.000Z'));

    await scheduled(cronController(ANALYTICS_CRON), makeEnv({ ENV: 'production' }), ctx);

    const [run] = await jobRunRows();
    expect(run?.detail).toMatchObject({ job: 'analytics-digest', weekly: 'not_due' });
    expect(submitCount).not.toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.email.send',
      1,
      expect.arrayContaining(['template:digest-weekly']),
    );
  });

  it('records the classifier version, the class views and the seams the email led with', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-22T05:00:00.000Z'));
    await classified('2026-10-20', 'unresolved', 'v1');
    await classified('2026-10-21', 'identified_automation', 'v2');

    await scheduled(cronController(ANALYTICS_CRON), makeEnv({ ENV: 'staging' }), ctx);

    const [run] = await jobRunRows();
    expect(run?.detail).toMatchObject({
      job: 'analytics-digest',
      dayLabel: '2026-10-21',
      metrics: {
        classifierVersion: 'v2',
        classViews: {
          identified_automation: 1,
          suspected_automation: 0,
          browser_with_human_evidence: 0,
          unresolved: 0,
        },
        classificationSeam: {
          version: { from_version: 'v1', to_version: 'v2', changed_on: '2026-10-21' },
          method: [{ at: '2026-10-21T10:38:00.000Z', arrivalsComparable: false }],
        },
        classificationReadFailed: false,
        // AECI-1460. The day is classified, so the tables were filtered by class.
        tablesUnclassified: false,
        // AECI-1579. Counts only. The one classified row on the day is automation.
        unresolvedClients: { listed: 0, aboveLine: 0, topViews: 0 },
        // AECI-1644. Counts only. Same population, so also empty.
        unresolvedIdentities: { listed: 0, aboveLine: 0, topViews: 0, topNetworks: 0 },
        // AECI-1647. Counts only. Same population, so also empty.
        unresolvedNetworkGroups: { listed: 0, aboveLine: 0, topViews: 0, topIdentities: 0 },
      },
    });
    // AECI-1460 stopped writing the residual's fields.
    const metrics = (run?.detail as { metrics: Record<string, unknown> }).metrics;
    for (const retired of [
      'posthogPageViews',
      'posthogPeople',
      'posthogSkipped',
      'swarmCandidates',
      'asnRotatorCandidates',
      'swarmFlaggedViews',
      'swarmTruncated',
      'swarmRecurringCandidates',
      'verdictFlaggedViews',
      'nonBrowserCandidates',
      'nonBrowserNetworks',
      'pageViewsHumanNetAutomation',
      'corroboratedViews',
      'corroboratedVisitors',
    ]) {
      expect(metrics).not.toHaveProperty(retired);
    }
  });

  it('records null classes, never zeros, for a day the classifier did not run', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-21T05:00:00.000Z'));

    await scheduled(cronController(ANALYTICS_CRON), makeEnv({ ENV: 'production' }), ctx);

    const [run] = await jobRunRows();
    expect(run?.detail).toMatchObject({
      metrics: {
        classifierVersion: null,
        classViews: null,
        classificationSeam: { version: null, method: [] },
        classificationReadFailed: false,
      },
    });
  });
});

describe('vendor snapshot (AECI-1210): cron → queue → consumer', () => {
  /** Two activated vendors (one seat each) and one catalog vendor with nothing. */
  async function seedVendors(): Promise<void> {
    await t.db.insert(vendors).values([
      { id: 'v-acme', slug: 'acme', companyName: 'Acme' },
      { id: 'v-globex', slug: 'globex', companyName: 'Globex' },
      { id: 'v-initech', slug: 'initech', companyName: 'Initech' },
    ]);
    await t.db.insert(profiles).values([
      { id: 'u1', role: 'vendor_admin', vendorId: 'v-acme' },
      { id: 'u2', role: 'vendor_admin', vendorId: 'v-globex' },
    ]);
  }

  it('the 00:30 cron enqueues exactly one message and does not run inline', async () => {
    await seedVendors();
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ VENDOR_SNAPSHOT_QUEUE: { send } as never });

    await scheduled(cronController(VENDOR_SNAPSHOT_CRON), env, ctx);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'vendor_snapshot', trigger: 'cron' }),
    );
    expect(await t.db.select().from(vendorActivityDaily)).toHaveLength(0);
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('the consumer writes one row per activated vendor, emits the heartbeat, and ack()s', async () => {
    await seedVendors();
    const { batch, ack, retry } = makeBatch('vendor_snapshot', 'aeci-vendor-snapshot-staging');

    await queue(batch, makeEnv(), ctx);

    const rows = await t.db.select().from(vendorActivityDaily);
    expect(rows.map((r) => r.vendorId).sort()).toEqual(['v-acme', 'v-globex']);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.vendor_snapshot.run',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'vendor-snapshot', outcome: 'ok' });
    expect(run?.detail).toMatchObject({ job: 'vendor-snapshot', vendors: 2 });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('a same-day rerun replaces the rows and adds none', async () => {
    await seedVendors();

    await queue(makeBatch('vendor_snapshot', 'aeci-vendor-snapshot-staging').batch, makeEnv(), ctx);
    await t.db.insert(profiles).values({ id: 'u3', role: 'vendor_admin', vendorId: 'v-acme' });
    await queue(makeBatch('vendor_snapshot', 'aeci-vendor-snapshot-staging').batch, makeEnv(), ctx);

    const rows = await t.db.select().from(vendorActivityDaily);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.vendorId === 'v-acme')?.seats).toBe(2);
  });

  it('emits the failed heartbeat and retry()s when the run crashes', async () => {
    // The first getDb call is the job_runs recorder; the second is the job's own.
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, ack, retry } = makeBatch('vendor_snapshot', 'aeci-vendor-snapshot-staging');

    await queue(batch, makeEnv(), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.vendor_snapshot.run',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({ job: 'vendor-snapshot', outcome: 'failed' });
    expect(retry).toHaveBeenCalledTimes(1);
    // AECI-2391: a delayed retry, so the attempts outlast a short D1 blip.
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(ack).not.toHaveBeenCalled();
  });

  it('doubles the retry delay on each later attempt (AECI-2391)', async () => {
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, retry } = makeBatch('vendor_snapshot', 'aeci-vendor-snapshot-staging', 3);

    await queue(batch, makeEnv(), ctx);

    expect(retry).toHaveBeenCalledWith({ delaySeconds: 120 });
  });
});

describe('vendor claim nudge (AECI-1305): cron → attestation queue → consumer', () => {
  it('the 0 15 cron enqueues one message on ATTESTATION_NOTIFY_QUEUE and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ ATTESTATION_NOTIFY_QUEUE: { send } as never });

    await scheduled(cronController(VENDOR_CLAIM_NUDGE_CRON), env, ctx);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'vendor_claim_nudge', trigger: 'cron' }),
    );
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('off production the run is skipped before any read, still heartbeats, and ack()s', async () => {
    await t.db.insert(profiles).values({
      id: 'nudge-staging',
      role: 'reviewer',
      createdAt: '2020-01-01T00:00:00.000Z',
    });
    await t.db
      .insert(profileDetails)
      .values({ profileId: 'nudge-staging', companyType: 'software_vendor' });
    for (const tier of ['staging', 'demo', 'development'] as const) {
      const { batch, ack } = makeBatch('vendor_claim_nudge', `aeci-attestation-notify-${tier}`);
      await queue(batch, makeEnv({ ENV: tier }), ctx);
      expect(ack).toHaveBeenCalledTimes(1);
    }
    const runs = await jobRunRows();
    expect(runs).toHaveLength(3);
    for (const run of runs) {
      expect(run).toMatchObject({ job: 'vendor-claim-nudge', outcome: 'skipped' });
      expect(run.detail).toEqual({ job: 'vendor-claim-nudge', reason: 'not_production' });
    }
    expect(await t.db.select().from(notificationPreferences)).toHaveLength(0);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.vendor_claim_nudge.job',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
  });

  it('on production with the switch off or unset the run is skipped before any read, and ack()s', async () => {
    await t.db.insert(profiles).values({
      id: 'nudge-disabled',
      role: 'reviewer',
      createdAt: '2020-01-01T00:00:00.000Z',
    });
    await t.db
      .insert(profileDetails)
      .values({ profileId: 'nudge-disabled', companyType: 'software_vendor' });
    for (const flag of ['false', undefined] as const) {
      const { batch, ack } = makeBatch('vendor_claim_nudge', 'aeci-attestation-notify-production');
      await queue(batch, makeEnv({ ENV: 'production', VENDOR_CLAIM_NUDGE_ENABLED: flag }), ctx);
      expect(ack).toHaveBeenCalledTimes(1);
    }
    const runs = await jobRunRows();
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run).toMatchObject({ job: 'vendor-claim-nudge', outcome: 'skipped' });
      expect(run.detail).toEqual({ job: 'vendor-claim-nudge', reason: 'disabled' });
    }
    expect(await t.db.select().from(notificationPreferences)).toHaveLength(0);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.vendor_claim_nudge.job',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
  });

  it('a run with nothing to send writes an ok row, emits the heartbeat, and ack()s', async () => {
    const { batch, ack } = makeBatch('vendor_claim_nudge', 'aeci-attestation-notify-staging');

    await queue(batch, makeEnv({ ENV: 'production', VENDOR_CLAIM_NUDGE_ENABLED: 'true' }), ctx);

    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'vendor-claim-nudge', outcome: 'ok' });
    expect(run?.detail).toMatchObject({
      job: 'vendor-claim-nudge',
      candidates: 0,
      scanned: 0,
      emails: { sent: 0 },
    });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.vendor_claim_nudge.job',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('without the service-role key a candidate is skipped for no address, and nothing is written', async () => {
    await t.db.insert(profiles).values({
      id: 'nudge-p1',
      role: 'reviewer',
      createdAt: '2020-01-01T00:00:00.000Z',
    });
    await t.db
      .insert(profileDetails)
      .values({ profileId: 'nudge-p1', companyType: 'software_vendor' });
    vi.useFakeTimers({ now: new Date('2020-01-10T15:00:00.000Z'), toFake: ['Date'] });
    try {
      const { batch, ack } = makeBatch('vendor_claim_nudge', 'aeci-attestation-notify-staging');
      await queue(batch, makeEnv({ ENV: 'production', VENDOR_CLAIM_NUDGE_ENABLED: 'true' }), ctx);
      const [run] = await jobRunRows();
      expect(run?.detail).toMatchObject({
        job: 'vendor-claim-nudge',
        candidates: 1,
        skipped: { no_address: 1 },
      });
      expect(await t.db.select().from(notificationPreferences)).toHaveLength(0);
      expect(ack).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a crash writes a failed row, emits the failed heartbeat, and retry()s', async () => {
    // The first getDb call is the job_runs recorder; the second is the job's own.
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, ack, retry } = makeBatch(
      'vendor_claim_nudge',
      'aeci-attestation-notify-staging',
    );

    await queue(batch, makeEnv({ ENV: 'production', VENDOR_CLAIM_NUDGE_ENABLED: 'true' }), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.vendor_claim_nudge.job',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({
      job: 'vendor-claim-nudge',
      outcome: 'failed',
    });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });
});

describe('sitemap rebuild (AECI-1505): cron → queue → consumer', () => {
  it('the 7-59/15 cron enqueues one message on RECONCILE_QUEUE and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ RECONCILE_QUEUE: { send } as never });

    await scheduled(cronController(SITEMAP_REBUILD_CRON), env, ctx);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'sitemap_rebuild', trigger: 'cron' }),
    );
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('a clean tick writes a skipped row, emits the heartbeat, and ack()s', async () => {
    const kv = memoryKv();
    const { batch, ack } = makeBatch('sitemap_rebuild', 'aeci-reconcile-staging');

    await queue(batch, makeEnv({ TAXONOMY_KV: kv.kv }), ctx);

    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'sitemap-rebuild', outcome: 'skipped' });
    expect(run?.detail).toEqual({ job: 'sitemap-rebuild', reason: 'not_dirty' });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.sitemap.rebuild.run',
      1,
      ['trigger:cron', 'outcome:skipped'],
    );
    expect(kv.store.has(SITEMAP_XML_KEY)).toBe(false);
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('a dirty tick builds, stores, purges the sitemap tag, and writes an ok row', async () => {
    await t.db.insert(products).values({ id: 'p-s', slug: 'revit', name: 'Revit' });
    const kv = memoryKv();
    await kv.kv.put(SITEMAP_DIRTY_KEY, '2026-10-28T10:00:00.000Z');
    const purge = vi.fn().mockResolvedValue(undefined);
    const { batch, ack } = makeBatch('sitemap_rebuild', 'aeci-reconcile-staging');

    await queue(
      batch,
      makeEnv({
        TAXONOMY_KV: kv.kv,
        PUBLIC_SITE_URL: 'https://staging.aecintegrations.com',
        CACHE_PURGE_QUEUE: { send: purge } as never,
      }),
      ctx,
    );

    expect(kv.store.get(SITEMAP_XML_KEY)?.value).toContain(
      '<loc>https://staging.aecintegrations.com/products/revit</loc>',
    );
    expect(purge).toHaveBeenCalledWith({ tags: ['sitemap'], source: 'scheduled' });
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'sitemap-rebuild', outcome: 'ok' });
    expect(run?.detail).toMatchObject({ job: 'sitemap-rebuild', urlCount: 1 });
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('a failed build writes a failed row, emits the failed heartbeat, and retry()s', async () => {
    const kv = memoryKv();
    await kv.kv.put(SITEMAP_DIRTY_KEY, '2026-10-28T10:00:00.000Z');
    // The first getDb call is the job_runs recorder; the second is the job's own.
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, ack, retry } = makeBatch('sitemap_rebuild', 'aeci-reconcile-staging');

    await queue(batch, makeEnv({ TAXONOMY_KV: kv.kv }), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.sitemap.rebuild.run',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({ job: 'sitemap-rebuild', outcome: 'failed' });
    expect(kv.store.has(SITEMAP_XML_KEY)).toBe(false);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });

  it('the 05:00 cron marks the sitemap dirty as the daily backstop', async () => {
    const kv = memoryKv();
    await scheduled(cronController(ANALYTICS_CRON), makeEnv({ TAXONOMY_KV: kv.kv }), ctx);
    expect(kv.store.get(SITEMAP_DIRTY_KEY)?.value).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('traffic classify (AECI-1345): cron → queue → consumer', () => {
  /** Two views on 2026-10-01 and one on the next day. */
  async function seedViews(): Promise<void> {
    await t.db.insert(pageViews).values([
      { path: '/a', createdAt: '2026-10-01T09:00:00.000Z', isBot: true, botName: 'Googlebot' },
      { path: '/b', createdAt: '2026-10-01T10:00:00.000Z', navigation: 'arrival' },
      { path: '/c', createdAt: '2026-10-02T00:10:00.000Z' },
    ]);
  }
  const batchFor = (enqueuedAt: string) =>
    makeBatchFromBody(
      { job: 'traffic_classify', trigger: 'cron', enqueuedAt },
      'aeci-traffic-classify-staging',
    );

  it('the 00:45 cron enqueues exactly one message and does not run inline', async () => {
    await seedViews();
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ TRAFFIC_CLASSIFY_QUEUE: { send } as never });

    await scheduled(cronController(TRAFFIC_CLASSIFY_CRON), env, ctx);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'traffic_classify', trigger: 'cron' }),
    );
    expect(await t.db.select().from(pageViewClassifications)).toHaveLength(0);
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('the consumer classifies the day before enqueuedAt, records the version, emits the heartbeat, and ack()s', async () => {
    await seedViews();
    const { batch, ack, retry } = batchFor('2026-10-02T00:45:00.000Z');

    await queue(batch, makeEnv(), ctx);

    const rows = await t.db.select().from(pageViewClassifications);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.viewDay))).toEqual(new Set(['2026-10-01']));
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.traffic_classify.run',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'traffic-classify', outcome: 'ok' });
    expect(run?.detail).toMatchObject({
      job: 'traffic-classify',
      day: '2026-10-01',
      classifierVersion: rows[0]?.classifierVersion,
      rowsSeen: 2,
      rowsWritten: 2,
      constants: { SPA_FOLLOWUP_WINDOW_MINUTES: 30 },
    });
    expect((run?.detail as { fingerprint: string }).fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // AECI-2262: the per-product rollup is rebuilt for the 32 days ending the classified day.
    expect(run?.detail).toMatchObject({
      productDailyRollup: { from: '2026-08-31', through: '2026-10-01', days: 32 },
    });
    const builds = await t.db.select().from(pageViewProductDailyBuilds);
    expect(builds).toHaveLength(32);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('a retried message writes nothing twice', async () => {
    await seedViews();
    await queue(batchFor('2026-10-02T00:45:00.000Z').batch, makeEnv(), ctx);
    await queue(batchFor('2026-10-02T00:45:00.000Z').batch, makeEnv(), ctx);

    expect(await t.db.select().from(pageViewClassifications)).toHaveLength(2);
    const runs = await jobRunRows();
    expect(runs[1]?.detail).toMatchObject({ rowsSeen: 2, rowsWritten: 0 });
  });

  it('emits the failed heartbeat and retry()s when the run crashes', async () => {
    // The first getDb call is the job_runs recorder; the second is the job's own.
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, ack, retry } = batchFor('2026-10-02T00:45:00.000Z');

    await queue(batch, makeEnv(), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.traffic_classify.run',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({ job: 'traffic-classify', outcome: 'failed' });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });
});

describe('acceptance evidence removal (AECI-1636): cron → brand assets queue → consumer', () => {
  it('the 0 17 cron enqueues one message on the brand assets queue and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ BRAND_ASSETS_QUEUE: { send } as never });

    await scheduled(cronController(ACCEPTANCE_EVIDENCE_REMOVAL_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'acceptance_evidence_removal', trigger: 'cron' }),
    );
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('the consumer records the run, emits the heartbeat and ack()s', async () => {
    const { batch, ack, retry } = makeBatch(
      'acceptance_evidence_removal',
      'aeci-brand-assets-staging',
    );

    await queue(batch, makeEnv(), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.agreement.evidence_removal.run',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'acceptance-evidence-removal', outcome: 'ok' });
    expect(run?.detail).toMatchObject({
      job: 'acceptance-evidence-removal',
      removed: 0,
      batches: 0,
      truncated: false,
    });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('a crash emits the failed heartbeat and retry()s', async () => {
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, ack, retry } = makeBatch(
      'acceptance_evidence_removal',
      'aeci-brand-assets-staging',
    );

    await queue(batch, makeEnv(), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.agreement.evidence_removal.run',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({
      job: 'acceptance-evidence-removal',
      outcome: 'failed',
    });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });
});

describe('plan-change snapshot sweep (AECI-1621): cron → reconcile queue → consumer', () => {
  const dueRow = {
    id: 'snap-1',
    productId: 'p-gone',
    kind: 'end' as const,
    licenseId: 'l-1',
    cause: 'license.lapsed',
    eventAt: '2026-01-01T00:00:00.000Z',
    phase: 'event' as const,
    dueAt: '2026-01-01T00:00:00.000Z',
  };

  it('the 11-59/15 cron enqueues one message on the reconcile queue and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ RECONCILE_QUEUE: { send } as never });

    await scheduled(cronController(PLAN_SNAPSHOT_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'plan_snapshot', trigger: 'cron' }),
    );
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('the consumer writes the due snapshot to UPLOADS, records the run and ack()s', async () => {
    await t.db.insert(planChangeSnapshots).values(dueRow);
    const bucket = makeFakeR2Bucket();
    const { batch, ack, retry } = makeBatch('plan_snapshot', 'aeci-reconcile-staging');

    await queue(batch, makeEnv({ UPLOADS: bucket as never, COMMIT_SHA: 'abc123' }), ctx);

    expect(bucket.keys()).toEqual([
      'evidence/plan-snapshots/product=p-gone/2026-01-01T00:00:00.000Z-end-event-snap-1.json',
    ]);
    const [row] = await t.db.select().from(planChangeSnapshots);
    expect(row?.r2Key).toBe(bucket.keys()[0]);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.plan_snapshot.run',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'plan-snapshot', outcome: 'ok' });
    expect(run?.detail).toMatchObject({
      job: 'plan-snapshot',
      due: 1,
      written: 1,
      adopted: 0,
      failed: 0,
    });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('no UPLOADS binding is a skipped run, not a failure', async () => {
    const { batch, ack } = makeBatch('plan_snapshot', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect((await jobRunRows())[0]).toMatchObject({ job: 'plan-snapshot', outcome: 'skipped' });
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('a crash emits the failed heartbeat and retry()s', async () => {
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, ack, retry } = makeBatch('plan_snapshot', 'aeci-reconcile-staging');

    await queue(batch, makeEnv({ UPLOADS: makeFakeR2Bucket() as never }), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.plan_snapshot.run',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({ job: 'plan-snapshot', outcome: 'failed' });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });
});

describe('legal retention prune (AECI-1638): 03:00 tick → reconcile queue → consumer', () => {
  /** An `audit_log` row five years old, past the four-year cutoff. */
  async function seedOldAuditRow(): Promise<string> {
    const id = crypto.randomUUID();
    const createdAt = new Date(Date.now() - 5 * 366 * 24 * 60 * 60 * 1000).toISOString();
    await t.db
      .insert(auditLog)
      .values({ id, actorType: 'system', action: 'vendor.updated', createdAt });
    return id;
  }

  it('the 03:00 tick enqueues legal_retention on the reconcile queue and still runs the 400-day prune inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ RECONCILE_QUEUE: { send } as never });

    await scheduled(cronController(RETENTION_CRON), env, ctx);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'legal_retention', trigger: 'cron' }),
    );
    // The 400-day prune is queue-less and unchanged: one inline row, and no legal row
    // until the consumer runs.
    expect((await jobRunRows()).map((r) => r.job)).toEqual(['retention-prune']);
  });

  it('the consumer prunes a four-year-old audit row, records the run, forwards the audit row and ack()s', async () => {
    const old = await seedOldAuditRow();
    const { batch, ack, retry } = makeBatch('legal_retention', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    const audits = await t.db.select().from(auditLog);
    expect(audits.map((r) => r.id)).not.toContain(old);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'retention.pruned', actorType: 'system' });
    expect(audits[0]?.metadata).toMatchObject({
      source: 'legal-retention-prune',
      rowsDeleted: 1,
      tables: [{ table: 'audit_log', rowsDeleted: 1 }],
    });
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'legal-retention-prune', outcome: 'ok' });
    expect(run?.detail).toMatchObject({
      job: 'legal-retention-prune',
      rowsDeleted: 1,
      // The hold reminder ran first and found no hold.
      reminders: { due: 0, outcomes: {} },
    });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.legal_retention.prune',
      1,
      ['trigger:cron', 'outcome:ok', 'audit:run'],
    );
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ message: 'audit retention.pruned', source: 'audit_log' }),
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('a global hold makes the run skipped and deletes nothing', async () => {
    const old = await seedOldAuditRow();
    await t.db.insert(litigationHolds).values({
      scope: 'global',
      reason: 'Subpoena',
      placedBy: 'admin-1',
      placedAt: new Date().toISOString(),
    });
    const { batch, ack } = makeBatch('legal_retention', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect((await t.db.select().from(auditLog)).map((r) => r.id)).toEqual([old]);
    expect((await jobRunRows())[0]).toMatchObject({
      job: 'legal-retention-prune',
      outcome: 'skipped',
    });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.legal_retention.prune',
      1,
      ['trigger:cron', 'outcome:skipped', 'reason:litigation_hold'],
    );
    expect(ack).toHaveBeenCalledTimes(1);
  });
});

describe('acceptance chain export (AECI-1680): cron → reconcile queue → consumer', () => {
  it('the 0 18 cron enqueues one message on the reconcile queue and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ RECONCILE_QUEUE: { send } as never });

    await scheduled(cronController(ACCEPTANCE_CHAIN_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'acceptance_chain', trigger: 'cron' }),
    );
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('the consumer writes the chain file to UPLOADS, records the run and ack()s', async () => {
    await t.db.insert(agreementAcceptances).values({
      id: 'acc-1',
      document: 'vendor_terms',
      version: '1.0',
      source: 'claim',
      email: 'a@example.com',
      acceptedAt: '2026-11-01T00:00:00.000Z',
    });
    // DigiCert is unreachable here: the run must still be ok.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const bucket = makeFakeR2Bucket();
    const { batch, ack, retry } = makeBatch('acceptance_chain', 'aeci-reconcile-staging');

    try {
      await queue(batch, makeEnv({ UPLOADS: bucket as never }), ctx);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(bucket.keys()).toEqual(['evidence/acceptance-chain/000001.json']);
    const [ledger] = await t.db.select().from(acceptanceChainExports);
    expect(ledger).toMatchObject({ seq: 1, entries: 1, tsaStatus: 'failed' });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.acceptance_chain.run',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        level: 'warn',
        message: 'aeci.acceptance_chain.timestamp_failed',
        source: 'acceptance-chain-export',
      }),
    );
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'acceptance-chain', outcome: 'ok' });
    expect(run?.detail).toMatchObject({
      job: 'acceptance-chain',
      seq: 1,
      entries: 1,
      adopted: false,
      tsa: 'failed',
      tsaFailed: 1,
    });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('logs ONE timestamp warning per run, however many seqs failed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const bucket = makeFakeR2Bucket();
    const env = makeEnv({ UPLOADS: bucket as never });
    try {
      // Night 1 fails its token. Night 2 fails its own token AND the seq 1 backfill.
      await queue(makeBatch('acceptance_chain', 'aeci-reconcile-staging').batch, env, ctx);
      vi.mocked(logToPosthog).mockClear();
      await queue(makeBatch('acceptance_chain', 'aeci-reconcile-staging').batch, env, ctx);
    } finally {
      vi.unstubAllGlobals();
    }

    const warns = vi
      .mocked(logToPosthog)
      .mock.calls.filter(
        ([, , , entry]) => entry.message === 'aeci.acceptance_chain.timestamp_failed',
      );
    expect(warns).toHaveLength(1);
    expect(warns[0]![3].reason).toMatch(/seq=2 .*; seq=1 |seq=1 .*; seq=2 /);
  });

  it('no UPLOADS binding is a skipped run, not a failure', async () => {
    const { batch, ack } = makeBatch('acceptance_chain', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect((await jobRunRows())[0]).toMatchObject({ job: 'acceptance-chain', outcome: 'skipped' });
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('a crash emits the failed heartbeat and retry()s', async () => {
    const bucket = makeFakeR2Bucket();
    bucket.failPut(/acceptance-chain/);
    const { batch, ack, retry } = makeBatch('acceptance_chain', 'aeci-reconcile-staging');

    await queue(batch, makeEnv({ UPLOADS: bucket as never }), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.acceptance_chain.run',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({ job: 'acceptance-chain', outcome: 'failed' });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });
});

describe('brand asset removal (AECI-1618): cron → queue → consumer', () => {
  it('the 0 16 cron enqueues one message and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ BRAND_ASSETS_QUEUE: { send } as never });

    await scheduled(cronController(BRAND_ASSET_REMOVAL_CRON), env, ctx);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'brand_asset_removal', trigger: 'cron' }),
    );
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('the consumer records the run, emits the heartbeat and ack()s', async () => {
    const { batch, ack, retry } = makeBatch('brand_asset_removal', 'aeci-brand-assets-staging');

    await queue(batch, makeEnv(), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.brand_assets.removal.run',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'brand-asset-removal', outcome: 'ok' });
    expect(run?.detail).toMatchObject({ job: 'brand-asset-removal', due: 0 });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('a crash emits the failed heartbeat and retry()s', async () => {
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, ack, retry } = makeBatch('brand_asset_removal', 'aeci-brand-assets-staging');

    await queue(batch, makeEnv(), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.brand_assets.removal.run',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({
      job: 'brand-asset-removal',
      outcome: 'failed',
    });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });
});

describe('stripe reconcile (AECI-1503): cron → queue → consumer', () => {
  it('the 01:15 cron enqueues exactly one message and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = makeEnv({ STRIPE_RECONCILE_QUEUE: { send } as never });

    await scheduled(cronController(STRIPE_RECONCILE_CRON), env, ctx);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'stripe_reconcile', trigger: 'cron' }),
    );
    expect(await jobRunRows()).toHaveLength(0);
  });

  it('with no STRIPE_SECRET_KEY the consumer records a skipped run, changes nothing, and ack()s', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { batch, ack, retry } = makeBatch('stripe_reconcile', 'aeci-stripe-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'stripe-reconcile', outcome: 'skipped' });
    expect(run?.detail).toEqual({ job: 'stripe-reconcile', reason: 'stripe_unconfigured' });
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.stripe.reconcile.run',
      1,
      ['trigger:cron', 'outcome:skipped'],
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('emits the failed heartbeat and retry()s when the run crashes', async () => {
    // The first getDb call is the job_runs recorder; the second is the job's own.
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, ack, retry } = makeBatch('stripe_reconcile', 'aeci-stripe-reconcile-staging');

    await queue(batch, makeEnv({ STRIPE_SECRET_KEY: 'sk_test_x' }), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.stripe.reconcile.run',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect((await jobRunRows())[0]).toMatchObject({ job: 'stripe-reconcile', outcome: 'failed' });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });

  // AECI-1587: an attempt the queue will retry alerts nobody. The last one does.
  it.each([
    [1, 0],
    [3, 0],
    [4, 1],
  ])('on attempt %i of a crash, counts %i failure email', async (attempts, emails) => {
    vi.mocked(getDb)
      .mockReturnValueOnce(t.dbCtx)
      .mockImplementationOnce(() => {
        throw new Error('no DB binding');
      });
    const { batch, retry } = makeBatch(
      'stripe_reconcile',
      'aeci-stripe-reconcile-staging',
      attempts,
    );

    await queue(batch, makeEnv({ STRIPE_SECRET_KEY: 'sk_test_x' }), ctx);
    await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map(([p]) => p));

    const sends = vi
      .mocked(submitCount)
      .mock.calls.filter(([, , , metric]) => metric === CRON_FAILURE_EMAIL_METRIC);
    expect(sends).toHaveLength(emails);
    if (emails) expect(sends[0]![5]).toContain('job:stripe-reconcile');
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe('traffic classify backfill (AECI-1444): one day per invocation, chained', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-10T05:00:00.000Z'));
  });

  async function seedViews(): Promise<void> {
    await t.db.insert(pageViews).values([
      { path: '/a', createdAt: '2026-10-01T09:00:00.000Z' },
      { path: '/b', createdAt: '2026-10-02T10:00:00.000Z' },
      { path: '/c', createdAt: '2026-10-02T11:00:00.000Z' },
    ]);
  }
  const backfillBatch = (day: string, through: string) =>
    makeBatchFromBody(
      { job: 'traffic_classify', trafficClassify: { day, through } },
      'aeci-traffic-classify-staging',
    );
  const queueEnv = (send = vi.fn().mockResolvedValue(undefined)) => ({
    send,
    env: makeEnv({ TRAFFIC_CLASSIFY_QUEUE: { send } as never }),
  });

  it('classifies the named day and enqueues the next one with the same through', async () => {
    await seedViews();
    const { send, env } = queueEnv();
    const { batch, ack, retry } = backfillBatch('2026-10-01', '2026-10-02');

    await queue(batch, env, ctx);

    const rows = await t.db.select().from(pageViewClassifications);
    expect(rows.map((r) => r.viewDay)).toEqual(['2026-10-01']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        job: 'traffic_classify',
        trigger: 'manual',
        trafficClassify: { day: '2026-10-02', through: '2026-10-02' },
      }),
    );
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.traffic_classify.run',
      1,
      ['trigger:manual', 'mode:backfill', 'outcome:ok'],
    );
    const [run] = await jobRunRows();
    expect(run).toMatchObject({ job: 'traffic-classify', outcome: 'ok' });
    expect(run?.detail).toMatchObject({
      day: '2026-10-01',
      rowsWritten: 1,
      backfill: true,
      through: '2026-10-02',
      // AECI-2262: a backfill rebuilds only the day it classified.
      productDailyRollup: { from: '2026-10-01', through: '2026-10-01', days: 1 },
    });
    const builds = await t.db.select().from(pageViewProductDailyBuilds);
    expect(builds.map((b) => b.day)).toEqual(['2026-10-01']);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('the last day of the range enqueues nothing', async () => {
    await seedViews();
    const { send, env } = queueEnv();
    const { batch, ack } = backfillBatch('2026-10-02', '2026-10-02');

    await queue(batch, env, ctx);

    expect(await t.db.select().from(pageViewClassifications)).toHaveLength(2);
    expect(send).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('a failed send retry()s after the insert, and the retry writes nothing twice', async () => {
    await seedViews();
    const send = vi.fn().mockRejectedValueOnce(new Error('queue down'));
    const { env } = queueEnv(send);
    const first = backfillBatch('2026-10-01', '2026-10-02');

    await queue(first.batch, env, ctx);

    expect(first.retry).toHaveBeenCalledTimes(1);
    expect(first.ack).not.toHaveBeenCalled();
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.traffic_classify.run',
      1,
      ['trigger:manual', 'mode:backfill', 'outcome:failed'],
    );

    send.mockResolvedValue(undefined);
    const second = backfillBatch('2026-10-01', '2026-10-02');
    await queue(second.batch, env, ctx);

    expect(await t.db.select().from(pageViewClassifications)).toHaveLength(1);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ trafficClassify: { day: '2026-10-02', through: '2026-10-02' } }),
    );
    expect(second.ack).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['malformed_day', '2026-10-1', '2026-10-02', '2026-10-10T05:00:00.000Z'],
    ['malformed_day', '2026-02-30', '2026-10-02', '2026-10-10T05:00:00.000Z'],
    ['day_after_through', '2026-10-02', '2026-10-01', '2026-10-10T05:00:00.000Z'],
    ['too_old', '2025-10-04', '2026-10-01', '2026-10-10T05:00:00.000Z'],
    ['evidence_open', '2026-10-01', '2026-10-02', '2026-10-03T00:20:00.000Z'],
  ])(
    'refuses %s (%s..%s) as skipped, acks and sends nothing',
    async (reason, day, through, now) => {
      vi.setSystemTime(new Date(now));
      await seedViews();
      const { send, env } = queueEnv();
      const { batch, ack, retry } = backfillBatch(day, through);

      await queue(batch, env, ctx);

      expect(await t.db.select().from(pageViewClassifications)).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      const [run] = await jobRunRows();
      expect(run).toMatchObject({ job: 'traffic-classify', outcome: 'skipped' });
      expect(run?.detail).toEqual({
        job: 'traffic-classify',
        reason: `backfill_refused:${reason}`,
      });
      expect(logToPosthog).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          message: `aeci.traffic_classify.backfill_refused reason=${reason}`,
        }),
      );
      expect(submitCount).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        'aeci.traffic_classify.run',
        1,
        ['trigger:manual', 'mode:backfill', 'outcome:skipped'],
      );
    },
  );

  it('accepts a day once its 30-minute follow-up window has closed', async () => {
    vi.setSystemTime(new Date('2026-10-03T00:30:00.000Z'));
    await seedViews();
    const { env } = queueEnv();

    await queue(backfillBatch('2026-10-02', '2026-10-02').batch, env, ctx);

    expect(await t.db.select().from(pageViewClassifications)).toHaveLength(2);
  });

  it('accepts the oldest allowed day, 370 days back', async () => {
    const { env } = queueEnv();
    await queue(backfillBatch('2025-10-05', '2025-10-05').batch, env, ctx);
    expect((await jobRunRows())[0]).toMatchObject({ outcome: 'ok' });
  });

  it('refuses a range with more than one day when no queue is bound to chain on', async () => {
    await seedViews();
    const { batch, ack } = backfillBatch('2026-10-01', '2026-10-02');

    await queue(batch, makeEnv(), ctx);

    expect(await t.db.select().from(pageViewClassifications)).toHaveLength(0);
    expect((await jobRunRows())[0]?.detail).toEqual({
      job: 'traffic-classify',
      reason: 'backfill_refused:no_queue',
    });
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('a manual force-run without trafficClassify tags trigger:manual, not trigger:cron', async () => {
    await seedViews();
    await queue(
      makeBatchFromBody({ job: 'traffic_classify' }, 'aeci-traffic-classify-staging').batch,
      makeEnv(),
      ctx,
    );
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.traffic_classify.run',
      1,
      ['trigger:manual', 'outcome:ok'],
    );
  });

  it('normalizeJobMessage carries trafficClassify through', () => {
    expect(
      normalizeJobMessage(
        { job: 'traffic_classify', trafficClassify: { day: '2026-10-01', through: '2026-10-05' } },
        '2026-10-10T05:00:00.000Z',
      ),
    ).toEqual({
      job: 'traffic_classify',
      trigger: 'manual',
      enqueuedAt: '2026-10-10T05:00:00.000Z',
      trafficClassify: { day: '2026-10-01', through: '2026-10-05' },
    });
  });
});

describe('normalizeJobMessage', () => {
  it('implies trigger=manual and enqueuedAt=receivedAt when a body omits them', () => {
    expect(normalizeJobMessage({ job: 'stats' }, '2026-06-12T07:00:00.000Z')).toEqual({
      job: 'stats',
      trigger: 'manual',
      enqueuedAt: '2026-06-12T07:00:00.000Z',
    });
  });

  it('preserves the trigger + enqueuedAt the cron producer already stamped', () => {
    expect(
      normalizeJobMessage(
        { job: 'sync', trigger: 'cron', enqueuedAt: '2026-01-01T00:00:00.000Z' },
        'ignored',
      ),
    ).toEqual({ job: 'sync', trigger: 'cron', enqueuedAt: '2026-01-01T00:00:00.000Z' });
  });
});

describe('queue (consumer)', () => {
  it('routes a first-effective message on the legal notice queue to its own consumer (AECI-1870)', async () => {
    const { batch, ack, retry } = makeBatchFromBody(
      {
        kind: 'first-effective',
        effectiveAt: Date.parse('2099-01-15T12:00:00.000Z'),
        legalVersionIds: ['00000000-0000-4000-8000-000000000901'],
        profileIds: ['00000000-0000-4000-8000-000000000001'],
        enqueuedAt: '2026-11-26T12:00:00.000Z',
      } as unknown as ScheduledJobMessageInput,
      'aeci-legal-notice-staging',
    );

    await queue(batch, makeEnv(), ctx);

    // The change notice path would ack it as invalid. The day-of consumer refuses a
    // message before its moment and retries it.
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
    expect(runDailySync).not.toHaveBeenCalled();
  });

  it('routes the ownership-sync queue by name, never into the job path (AECI-1418)', async () => {
    const { batch, ack, retry } = makeBatchFromBody(
      {
        vendorId: '00000000-0000-4000-8000-000000000001',
        reason: 'backfill',
        enqueuedAt: '2026-10-20T00:00:00.000Z',
      } as unknown as ScheduledJobMessageInput,
      'aeci-ownership-sync-staging',
    );

    // No receiver configured: the ownership consumer acks it as `unconfigured`.
    await queue(batch, makeEnv(), ctx);

    expect(runDailySync).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('routes the link-check queue by name and acks a body it cannot use (AECI-1060)', async () => {
    const { batch, ack, retry } = makeBatchFromBody(
      { job: 'sync' } as unknown as ScheduledJobMessageInput,
      'aeci-link-check-staging',
    );

    await queue(batch, makeEnv(), ctx);

    // Not a link-check body: a retry cannot fix it, and it never reaches the job path.
    expect(runDailySync).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('retry()s a link-check chunk when D1 fails (AECI-1060)', async () => {
    vi.mocked(getDb).mockImplementation(() => {
      throw new Error('D1 binding `DB` is not configured');
    });
    const { batch, ack, retry } = makeBatchFromBody(
      {
        kind: 'link_check',
        v: 1,
        runId: 'run-1',
        urls: [],
      } as unknown as ScheduledJobMessageInput,
      'aeci-link-check-staging',
    );

    await queue(batch, makeEnv(), ctx);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });

  it('ack()s a message whose job runs successfully', async () => {
    const { batch, ack, retry } = makeBatch('sync', 'aeci-algolia-sync-staging');

    await queue(batch, makeEnv(), ctx);

    expect(runDailySync).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('retry()s when the job throws unexpectedly (e.g. a missing D1 binding)', async () => {
    vi.mocked(getDb).mockImplementation(() => {
      throw new Error('D1 binding `DB` is not configured');
    });
    const { batch, ack, retry } = makeBatch('sync', 'aeci-algolia-sync-staging');

    await queue(batch, makeEnv(), ctx);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });

  it('ack()s a stats job message and runs the home-stats compute (AECI-178)', async () => {
    const { batch, ack, retry } = makeBatch('stats', 'aeci-stats-staging');

    await queue(batch, makeEnv(), ctx);

    expect(runHomeStats).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  describe('a promote-triggered stats message is debounced (AECI-1509)', () => {
    const promoteBatch = (enqueuedAt = '2026-10-28T10:00:00.000Z') =>
      makeBatchFromBody({ job: 'stats', trigger: 'promote', enqueuedAt }, 'aeci-stats-production');
    const stamp = (key: string, at: string) =>
      t.db.insert(statsCache).values({ key, value: { at }, computedAt: at });
    const stampOf = async (key: string) =>
      (
        (await t.db.query.statsCache.findFirst({ where: eq(statsCache.key, key) }))?.value as
          | { at: string }
          | undefined
      )?.at;

    it('runs once when the request is newer, purges index:home, and writes no job_runs row', async () => {
      await stamp(HOME_STATS_REFRESHED_KEY, '2026-10-28T09:00:00.000Z');
      const send = vi.fn().mockResolvedValue(undefined);
      const { batch, ack, retry } = promoteBatch();

      await queue(
        batch,
        makeEnv({ CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'] }),
        ctx,
      );

      expect(runHomeStats).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ tags: ['index:home'], source: 'promote' });
      expect(await stampOf(HOME_STATS_REFRESHED_KEY)).not.toBe('2026-10-28T09:00:00.000Z');
      expect(await jobRunRows()).toEqual([]);
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
    });

    it('acks without work when an earlier run already covers the request', async () => {
      await stamp(HOME_STATS_REFRESHED_KEY, '2026-10-28T10:00:05.000Z');
      const send = vi.fn().mockResolvedValue(undefined);
      const { batch, ack } = promoteBatch();

      await queue(
        batch,
        makeEnv({ CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'] }),
        ctx,
      );

      expect(runHomeStats).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledTimes(1);
    });

    it('collapses a burst of five messages into one run', async () => {
      // Requested in the past, so the first run's START stamp covers all five.
      for (let i = 0; i < 5; i++) {
        await queue(promoteBatch('2020-01-01T00:00:00.000Z').batch, makeEnv(), ctx);
      }
      expect(runHomeStats).toHaveBeenCalledTimes(1);
    });

    it('a cron stats message neither reads nor moves the debounce watermark', async () => {
      const { batch } = makeBatch('stats', 'aeci-stats-staging');
      await queue(batch, makeEnv(), ctx);

      expect(runHomeStats).toHaveBeenCalledTimes(1);
      expect(await stampOf(HOME_STATS_REFRESHED_KEY)).toBeUndefined();
      expect((await jobRunRows()).map((r) => r.job)).toEqual(['home-stats']);
    });
  });

  it('ack()s a reconcile job message and runs the reconciliation sweep (AECI-214)', async () => {
    const { batch, ack, retry } = makeBatch('reconcile', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect(runReconciliationSweep).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('ack()s a data-quality job message and emits its run heartbeat (AECI-241)', async () => {
    const { batch, ack, retry } = makeBatch('data_quality', 'aeci-data-quality-staging');

    await queue(batch, makeEnv(), ctx);

    expect(batchedPoints()).toContainEqual({
      kind: 'count',
      metric: 'aeci.data_quality.job',
      value: 1,
      tags: ['trigger:cron', 'outcome:success'],
    });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('ack()s an attestation-notify message and emits its run heartbeat (AECI-302)', async () => {
    const { batch, ack, retry } = makeBatch(
      'attestation_notify',
      'aeci-attestation-notify-staging',
    );

    await queue(batch, makeEnv(), ctx);

    expect(runAttestationNotifySweep).toHaveBeenCalledTimes(1);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.attestation.notify.job',
      1,
      ['trigger:cron', 'outcome:success'],
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('retry()s an attestation-notify message when the sweep throws — a lost sweep is a lost nudge', async () => {
    vi.mocked(runAttestationNotifySweep).mockRejectedValueOnce(new Error('D1 down'));
    const { batch, ack, retry } = makeBatch(
      'attestation_notify',
      'aeci-attestation-notify-staging',
    );

    await queue(batch, makeEnv(), ctx);

    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.attestation.notify.job',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
  });

  it('runs + ack()s a minimal { job } operator push (trigger/enqueuedAt implied)', async () => {
    // An out-of-band Cloudflare Queues REST push of just `{ "job": "stats" }`:
    // the consumer implies `trigger`/`enqueuedAt` rather than choking on them.
    const { batch, ack, retry } = makeBatchFromBody({ job: 'stats' }, 'aeci-stats-production');

    await queue(batch, makeEnv(), ctx);

    expect(runHomeStats).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('emits per-key + job-level stats metrics through the real emitter (AECI-180)', async () => {
    // The real `emitHomeStatsMetrics` runs (only `./datadog` is mocked), so this
    // locks in that a completed stats run lands the 4.5 metrics on the wire.
    vi.mocked(runHomeStats).mockResolvedValue({
      keys: [
        { key: 'home.total_integrations', status: 'written', durationMs: 3 },
        { key: 'home.trending_products', status: 'failed', durationMs: 5, error: 'boom' },
      ],
    } as never);
    const { batch } = makeBatch('stats', 'aeci-stats-staging');

    await queue(batch, makeEnv(), ctx);

    // Every point of the run goes out in ONE batched request (AECI-1112).
    expect(submitMetricsBatch).toHaveBeenCalledTimes(1);
    const points = batchedPoints();
    // per-key outcome (names the failing key)
    expect(points).toContainEqual({
      kind: 'count',
      metric: 'aeci.stats.compute.key',
      value: 1,
      tags: ['trigger:cron', 'key:home.trending_products', 'outcome:failed'],
    });
    // job rollup: one written + one failed → partial
    expect(points).toContainEqual({
      kind: 'count',
      metric: 'aeci.stats.compute',
      value: 1,
      tags: ['trigger:cron', 'outcome:partial'],
    });
    // per-key + job-level duration distributions
    expect(points).toContainEqual({
      kind: 'distribution',
      metric: 'aeci.stats.compute.key.duration_ms',
      value: 5,
      tags: ['trigger:cron', 'key:home.trending_products'],
    });
    expect(points).toContainEqual({
      kind: 'distribution',
      metric: 'aeci.stats.compute.duration_ms',
      value: expect.any(Number),
      tags: ['trigger:cron'],
    });
    // Per-key logs + the summary share ONE logs request, and none goes out singly.
    expect(logBatchToPosthog).toHaveBeenCalledTimes(1);
    expect(
      vi
        .mocked(logToPosthog)
        .mock.calls.filter((call) =>
          String((call[3] as { message?: string }).message).startsWith('aeci.stats.compute'),
        ),
    ).toEqual([]);
  });
});

/**
 * §7.2 `job_runs` bookkeeping (AECI-583). The harness already points `getDb` at a
 * real migrated in-memory D1, so these assert against real rows with no extra
 * mocking.
 */
describe('job_runs bookkeeping (§7.2)', () => {
  // Every cron, with the queue binding deliberately absent so `enqueueOrRun`
  // falls through to an inline run and the row is written in this process.
  const ALL_CRONS: ReadonlyArray<[string, string]> = [
    [DATA_QUALITY_CRON, 'data-quality'],
    [ANALYTICS_CRON, 'analytics-digest'],
    [MODERATION_CRON, 'moderation-snapshot'],
    [STATS_CRON, 'home-stats'],
    [SYNC_CRON, 'algolia-sync'],
    [DRIFT_CRON, 'algolia-drift'],
    [RECONCILE_CRON, 'request-reconcile'],
    [WAF_CRON, 'waf-poll'],
    [D1_INSIGHTS_CRON, 'd1-insights'],
    [RETENTION_CRON, 'retention-prune'],
    [ENTITLEMENT_EXPIRY_CRON, 'entitlement-expiry'],
    [ASN_REGISTRY_CRON, 'asn-registry'],
    [INDEXNOW_DRAIN_CRON, 'indexnow-drain'],
    // AECI-827 added these two. The table listed 12 of the 14 crons, so the 00:15
    // snapshot had NO dispatch test at all and no ADR-0022 assertion — which is
    // how a behaviour change to it could have shipped into an untested path.
    [ATTESTATION_NOTIFY_CRON, 'attestation-notify'],
    [SNAPSHOT_CRON, 'metrics-snapshot'],
    // AECI-1210. Log-class and audit-exempt, so it also runs the ADR 0022 assertion.
    [VENDOR_SNAPSHOT_CRON, 'vendor-snapshot'],
    // AECI-1368. NOT audit-exempt: each claim it moves writes an audit row. On an
    // empty database it moves nothing, so it is carved out of the exempt table below.
    [CLAIM_OWNER_FALLBACK_CRON, 'claim-owner-fallback'],
    // AECI-1435. A scheduled DELETE, so NOT audit-exempt: carved out below, and its
    // own test asserts the summary row.
    [REQUEST_CONFIRMATION_EXPIRY_CRON, 'request-confirmation-expiry'],
    // AECI-1345. Derived and log-class (ADR 0022), so it runs the exempt assertion.
    [TRAFFIC_CLASSIFY_CRON, 'traffic-classify'],
    // AECI-1503. NOT audit-exempt: every license it changes writes an audit row. With no
    // Stripe key it is skipped, so it is carved out of the exempt table below.
    [STRIPE_RECONCILE_CRON, 'stripe-reconcile'],
    // AECI-1618. NOT audit-exempt: each company it clears writes audit rows. On an empty
    // database it clears nothing, so it is carved out below. Its own spec owns the rows.
    [BRAND_ASSET_REMOVAL_CRON, 'brand-asset-removal'],
    // AECI-1636. NOT audit-exempt: each batch it commits writes an audit row. On an empty
    // database it changes nothing, so it is carved out below. Its own spec owns the rows.
    [ACCEPTANCE_EVIDENCE_REMOVAL_CRON, 'acceptance-evidence-removal'],
    // AECI-1621. Log-class (ADR 0022): its only writes are its own ledger's bookkeeping,
    // so it runs the exempt assertion. No `UPLOADS` here, so the run is `skipped`.
    [PLAN_SNAPSHOT_CRON, 'plan-snapshot'],
    // AECI-1680. Log-class (ADR 0022): its only writes are its own ledger, so it runs
    // the exempt assertion. No `UPLOADS` here, so the run is `skipped`.
    [ACCEPTANCE_CHAIN_CRON, 'acceptance-chain'],
    // AECI-820. Log-class (ADR 0022): it writes only `metrics_daily`, so it runs the
    // exempt assertion. With no `GSC_SA_KEY_JSON` here the run is `skipped`.
    [SEARCH_INGEST_CRON, 'search-ingest'],
    // AECI-1870: the 12:00 tick runs the protest reminder and then the day-of legal
    // notice. The notice is NOT audit-exempt (its marker writes an audit row), so it is
    // carved out below. On an empty database it marks nothing.
    [PROTEST_REMINDER_CRON, 'protest-reply-reminder'],
  ];

  /**
   * Every cron EXCEPT the §7.4 retention prune. ADR 0022 exempts derived and
   * log-class cron writes from the §26.1 audit invariant — but explicitly NOT
   * scheduled deletion, so `retention-prune` is carved out here and gets its own
   * assertions below. Keeping the exception out of the table is deliberate: on an
   * empty database the prune deletes nothing and would pass the exempt test for
   * the wrong reason.
   */
  const AUDIT_EXEMPT_CRONS = ALL_CRONS.filter(
    ([, job]) =>
      job !== 'retention-prune' &&
      job !== 'entitlement-expiry' &&
      job !== 'indexnow-drain' &&
      job !== 'claim-owner-fallback' &&
      job !== 'request-confirmation-expiry' &&
      job !== 'stripe-reconcile' &&
      job !== 'brand-asset-removal' &&
      job !== 'acceptance-evidence-removal' &&
      job !== 'protest-reply-reminder',
  );

  // `indexnow-drain` is carved out for the same reason as the prune: its delete is
  // a scheduled one, so §26.1's exception applies and it audits. On an empty
  // database it deletes nothing and writes no row, which would pass the exempt
  // assertion for the wrong reason. `lib/indexnow-drain.spec.ts` owns that
  // obligation, including the "no change, no row" half.
  //
  // `entitlement-expiry` is carved out for the same reason as the prune, and then
  // one further: it is NOT audit-exempt (a delivered warning writes a
  // `license.expiry_warned` row in the same batch as the fence stamp),
  // AND its sweep is mocked here — so the exempt assertion would pass twice over
  // for the wrong reason. `lib/entitlement-expiry.spec.ts` owns that obligation.

  beforeEach(() => {
    // Defaults that let every job reach a normal completion.
    vi.mocked(runReconciliationSweep).mockResolvedValue({
      stuck: 0,
      retried: 0,
      cleared: 0,
      stillFailing: 0,
      persistent: 0,
      alerted: false,
    } as never);
    vi.mocked(fetchWafFirewallEvents).mockResolvedValue({
      ok: true,
      groups: [],
      truncated: false,
    } as never);
    vi.mocked(runEntitlementExpirySweep).mockResolvedValue({
      due: 0,
      suppressed: 0,
      capped: 0,
      malformed: 0,
      warned: 0,
      vendor: {
        sent: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        suppressed: 0,
        duplicate: 0,
        paused: 0,
      },
      admin: { sent: 0, failed: 0, unknown: 0, skipped: 0, suppressed: 0, duplicate: 0, paused: 0 },
      batchFailures: 0,
    });
  });

  it.each(ALL_CRONS)('%s writes exactly one completed row for %s', async (cron, job) => {
    await scheduled(cronController(cron), makeEnv({ PUBLIC_SITE_URL: 'https://x.test' }), ctx);

    // AECI-1638: the 03:00 tick also starts the legal prune. With no RECONCILE_QUEUE
    // binding here it runs inline, so it writes its own row after the 400-day prune's.
    // AECI-1870: the 12:00 tick runs the day-of legal notice inline after the reminder.
    // AECI-936, AECI-937: the Sunday tick runs the per-page pull, then the URL
    // Inspection sweep, inline after the search ingest.
    const expected =
      cron === RETENTION_CRON
        ? [job, 'legal-retention-prune']
        : cron === PROTEST_REMINDER_CRON
          ? [job, 'legal-first-effective-notice']
          : cron === SEARCH_INGEST_CRON
            ? [job, 'search-console-pages', 'search-console-urls']
            : [job];
    const rows = await jobRunRows();
    expect(rows.map((r) => r.job)).toEqual(expected);
    for (const row of rows) {
      // Completed on exit: both fields set, whatever the outcome was.
      expect(row.finishedAt).toEqual(expect.any(String));
      expect(row.outcome).toEqual(expect.any(String));
    }
  });

  it('the 00:15 snapshot records BOTH of its passes in one job_runs row', async () => {
    // AECI-827 / ADR 0027. The re-check is the half that fails silently if it
    // stops working, so its result must reach `detail` — and it must not displace
    // the primary pass's twenty per-metric outcomes, which is why the summary is
    // bounded rather than the whole result.
    await scheduled(cronController(SNAPSHOT_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    const detail = row?.detail as {
      job: string;
      metrics: unknown[];
      recheck: { status: string; corrected: number };
    };
    expect(detail.job).toBe('metrics-snapshot');
    // Asserted against the vocabulary rather than a literal: the count is a
    // property of `SNAPSHOT_WRITTEN_METRIC_KEYS` (the snapshot keys less the
    // AECI-1460 frozen ones), and a literal here only ever fails the PR that
    // legitimately adds a key.
    expect(detail.metrics).toHaveLength(SNAPSHOT_WRITTEN_METRIC_KEYS.length);
    // An empty database has nothing to correct, and "nothing to correct" must be
    // distinguishable from "the pass did not run".
    expect(detail.recheck).toMatchObject({ status: 'ok', corrected: 0 });
  });

  it('the 00:05 IndexNow cron only expires and counts; it never sends (AECI-1476)', async () => {
    // The send moved to a GitHub Actions runner. A buffered URL must still be
    // queued after the cron, no outbound request may leave the Worker, and the
    // heartbeat and the job_runs detail must describe housekeeping only.
    await enqueueIndexNowUrls(t.db, ['https://x.test/products/revit']);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await scheduled(
      cronController(INDEXNOW_DRAIN_CRON),
      makeEnv({ INDEXNOW_KEY: 'a1b2c3d4e5f6a7b8', PUBLIC_SITE_URL: 'https://x.test' }),
      ctx,
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    expect(await t.db.select().from(indexnowQueue)).toHaveLength(1);
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'indexnow-drain', outcome: 'ok' });
    expect(row?.detail).toEqual({ job: 'indexnow-drain', expired: 0, pending: 1, deferred: 0 });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.indexnow.drain',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
    expect(submitGauge).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.indexnow.pending',
      1,
      ['trigger:cron'],
    );
  });

  it.each(AUDIT_EXEMPT_CRONS)('%s emits NO audit_log row (ADR 0022) for %s', async (cron) => {
    await scheduled(cronController(cron), makeEnv({ PUBLIC_SITE_URL: 'https://x.test' }), ctx);

    // The §13 D11 carve-out, asserted rather than commented: `job_runs` IS the
    // observability record, so auditing it would be auditing the audit.
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('the claim owner fallback runs inline (queue-less) and audits each claim it moves (AECI-1368)', async () => {
    const vendorId = '33333333-3333-4333-8333-333333333333';
    const requestId = '44444444-4444-4444-8444-444444444444';
    await t.db.insert(vendors).values({ id: vendorId, slug: 'acme', companyName: 'Acme' });
    await t.db.insert(vendorRequests).values({
      id: requestId,
      kind: 'claim',
      status: 'open',
      targetType: 'vendor',
      targetId: vendorId,
      submitterEmail: 'claimant@acme.example',
      domainMatch: 'match',
      body: 'Please let me manage this company.',
      createdAt: '2026-01-01T00:00:00.000Z',
      routedToOwnersAt: '2026-01-01T00:00:00.000Z',
    });

    await scheduled(cronController(CLAIM_OWNER_FALLBACK_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'claim-owner-fallback', outcome: 'ok' });
    expect(row?.detail).toMatchObject({ job: 'claim-owner-fallback', moved: 1 });
    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'system',
      action: 'vendor_claim.owner_fallback',
      entityId: requestId,
    });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.claim.owner_fallback.job',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
  });

  it('a crashed owner reminder fails the run but the fallback still moves the claim (AECI-1513)', async () => {
    const vendorId = '33333333-3333-4333-8333-333333333333';
    const requestId = '44444444-4444-4444-8444-444444444444';
    await t.db.insert(vendors).values({ id: vendorId, slug: 'acme', companyName: 'Acme' });
    await t.db.insert(vendorRequests).values({
      id: requestId,
      kind: 'claim',
      status: 'open',
      targetType: 'vendor',
      targetId: vendorId,
      submitterEmail: 'claimant@acme.example',
      domainMatch: 'match',
      body: 'Please let me manage this company.',
      createdAt: '2026-01-01T00:00:00.000Z',
      routedToOwnersAt: '2026-01-01T00:00:00.000Z',
    });
    vi.mocked(runClaimOwnerReviewReminderSweep).mockRejectedValueOnce(new Error('D1 down'));

    await scheduled(cronController(CLAIM_OWNER_FALLBACK_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'claim-owner-fallback', outcome: 'failed' });
    expect(row?.detail).toMatchObject({ moved: 1, reminder_error: 'D1 down' });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.claim.owner_fallback.job',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
  });

  it('the confirmation expiry runs inline and writes ONE summary audit row for its delete (AECI-1435)', async () => {
    await t.db.insert(requestConfirmations).values({
      id: '44444444-4444-4444-8444-444444444444',
      kind: 'claim',
      tokenHash: 'h-1',
      submitterEmail: 'claimant@acme.example',
      payload: '{}',
      termsVersion: '1.0',
      expiresAt: '2026-01-01T00:00:00.000Z',
    });

    await scheduled(cronController(REQUEST_CONFIRMATION_EXPIRY_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'request-confirmation-expiry', outcome: 'ok' });
    expect(row?.detail).toMatchObject({ job: 'request-confirmation-expiry', deleted: 1 });
    expect(await t.db.select().from(requestConfirmations)).toHaveLength(0);
    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'system',
      action: 'request_confirmation.expired',
    });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.request_confirmation.expiry.job',
      1,
      ['trigger:cron', 'outcome:ok'],
    );
  });

  it('the retention prune is the ONE cron that DOES audit — the ADR 0022 exception', async () => {
    // A `job_runs` row well past the 90-day window. `job_runs` rather than
    // `page_views` because it carries no `metrics_daily` gate, so this test is
    // about the audit obligation and nothing else.
    const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
    await t.db.insert(jobRuns).values({ job: 'home-stats', startedAt: old, outcome: 'ok' });

    await scheduled(cronController(RETENTION_CRON), makeEnv(), ctx);

    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'system',
      action: 'retention.pruned',
      entityType: 'retention',
    });
    expect((audits[0]?.metadata as { rowsDeleted: number }).rowsDeleted).toBe(1);
    // The prune's own entry row was written moments ago, so it survives its own
    // cutoff. The legal prune ran after it inline (no RECONCILE_QUEUE here), found
    // nothing four years old, and wrote no audit row.
    const rows = await jobRunRows();
    expect(rows.map((r) => [r.job, r.outcome])).toEqual([
      ['retention-prune', 'ok'],
      ['legal-retention-prune', 'ok'],
    ]);
  });

  it('a retention run that deletes nothing writes no audit row', async () => {
    await scheduled(cronController(RETENTION_CRON), makeEnv(), ctx);

    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect((await jobRunRows())[0]).toMatchObject({ job: 'retention-prune', outcome: 'ok' });
  });

  // ── AECI-1228: archive, then prune, in one run ──────────────────────────────

  /** A `page_views` row 401 days old, one day past the 400-day cutoff, with the
   *  snapshot row rule 2 needs. The archive is the only thing left to stop it. */
  async function seedPrunablePageView(): Promise<string> {
    const day = new Date(Date.now() - 401 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await t.db.insert(pageViews).values({ path: '/x', createdAt: `${day}T12:00:00.000Z` });
    await t.db.insert(metricsDaily).values({ day, metric: 'traffic.page_views_human', value: 1 });
    return day;
  }
  const retentionDetail = async () =>
    (await jobRunRows()).find((r) => r.job === 'retention-prune')?.detail as {
      reason?: string;
      missingDays?: string[];
      archive?: { status: string; daysArchived: number; failedDays: string[] };
    };

  it('archives a due page_views day and then prunes it, in one run', async () => {
    const day = await seedPrunablePageView();
    const bucket = makeFakeR2Bucket();

    await scheduled(
      cronController(RETENTION_CRON),
      makeEnv({ PAGE_VIEWS_ARCHIVE: bucket as never }),
      ctx,
    );

    expect(bucket.keys()).toContain(`page_views/day=${day}/page_views.ndjson.gz`);
    const [ledger] = await t.db
      .select()
      .from(pageViewsArchiveDays)
      .where(eq(pageViewsArchiveDays.day, day));
    expect(ledger).toMatchObject({ day, pageViewsRows: 1 });
    expect(await t.db.select().from(pageViews)).toHaveLength(0);
    expect((await jobRunRows()).find((r) => r.job === 'retention-prune')).toMatchObject({
      outcome: 'ok',
    });
    expect((await retentionDetail()).archive).toMatchObject({ status: 'archived', failedDays: [] });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.pageviews.archive',
      expect.any(Number),
      ['trigger:cron', 'outcome:archived'],
    );
  });

  it('skips the prune for a day whose archive failed, and records outcome skipped', async () => {
    const day = await seedPrunablePageView();
    const bucket = makeFakeR2Bucket();
    bucket.failPut(/./);

    await scheduled(
      cronController(RETENTION_CRON),
      makeEnv({ PAGE_VIEWS_ARCHIVE: bucket as never }),
      ctx,
    );

    expect(await t.db.select().from(pageViews)).toHaveLength(1);
    expect(await t.db.select().from(pageViewsArchiveDays)).toHaveLength(0);
    expect((await jobRunRows()).find((r) => r.job === 'retention-prune')).toMatchObject({
      outcome: 'skipped',
    });
    const detail = await retentionDetail();
    expect(detail).toMatchObject({ reason: 'archive_gap', missingDays: [day] });
    expect(detail.archive).toMatchObject({ status: 'failed', daysArchived: 0 });
    expect(detail.archive?.failedDays).toContain(day);
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.pageviews.archive',
      expect.any(Number),
      ['trigger:cron', 'outcome:failed'],
    );
  });

  it('fails closed in production with no archive binding: archive_unbound, nothing pruned', async () => {
    const day = await seedPrunablePageView();

    await scheduled(cronController(RETENTION_CRON), makeEnv({ ENV: 'production' }), ctx);

    expect(await t.db.select().from(pageViews)).toHaveLength(1);
    const detail = await retentionDetail();
    expect(detail).toMatchObject({ reason: 'archive_gap', missingDays: [day] });
    expect(detail.archive).toMatchObject({ status: 'archive_unbound' });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.pageviews.archive',
      1,
      ['trigger:cron', 'outcome:archive_unbound'],
    );
  });

  it('leaves the gate off with no binding outside production, as before AECI-1228', async () => {
    await seedPrunablePageView();

    await scheduled(cronController(RETENTION_CRON), makeEnv({ ENV: 'demo' }), ctx);

    expect(await t.db.select().from(pageViews)).toHaveLength(0);
    expect((await retentionDetail()).archive).toMatchObject({ status: 'skipped' });
  });

  // ── AECI-1917: a lost race replans, and a second loss is a warn-level skip ────

  /** A `job_runs` row past the 90-day window: no snapshot or archive gate applies. */
  async function seedPrunableJobRun(): Promise<void> {
    const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
    await t.db.insert(jobRuns).values({ job: 'home-stats', startedAt: old, outcome: 'ok' });
  }
  const raceError = () => new Error('D1_ERROR: malformed JSON');

  it('records two lost races as skipped: concurrent_run at warn, not failed', async () => {
    await seedPrunableJobRun();
    const spy = vi
      .spyOn(t.db, 'batch')
      .mockRejectedValueOnce(raceError() as never)
      .mockRejectedValueOnce(raceError() as never);

    await scheduled(cronController(RETENTION_CRON), makeEnv(), ctx);
    spy.mockRestore();

    const run = (await jobRunRows()).find((r) => r.job === 'retention-prune');
    expect(run).toMatchObject({ outcome: 'skipped' });
    const detail = run?.detail as { reason: string; tables: unknown[]; missingDays?: unknown };
    expect(detail).toMatchObject({ job: 'retention-prune', reason: 'concurrent_run' });
    expect(detail.tables).toHaveLength(PRUNABLE.length);
    expect(detail.missingDays).toBeUndefined();
    // Nothing deleted, no audit row: the old row is still there beside the new entries.
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect((await jobRunRows()).filter((r) => r.job === 'home-stats')).toHaveLength(1);
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        level: 'warn',
        message: 'aeci.retention.skipped reason=concurrent_run',
      }),
    );
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.retention.prune',
      1,
      ['trigger:cron', 'outcome:skipped', 'reason:concurrent_run'],
    );
    expect(submitCount).not.toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.retention.prune',
      1,
      ['trigger:cron', 'outcome:failed'],
    );
  });

  it('commits on the replan after one lost race, and records replanned', async () => {
    await seedPrunableJobRun();
    const spy = vi.spyOn(t.db, 'batch').mockRejectedValueOnce(raceError() as never);

    await scheduled(cronController(RETENTION_CRON), makeEnv(), ctx);
    spy.mockRestore();

    const run = (await jobRunRows()).find((r) => r.job === 'retention-prune');
    expect(run).toMatchObject({ outcome: 'ok' });
    expect(run?.detail).toMatchObject({ rowsDeleted: 1, replanned: true });
    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'retention.pruned' });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.retention.prune',
      1,
      ['trigger:cron', 'outcome:ok', 'replanned:true'],
    );
  });

  it('records a thrown job as failed AND still retry()s it — the reconcile contract', async () => {
    vi.mocked(runReconciliationSweep).mockRejectedValue(new Error('boom'));
    const { batch, ack, retry } = makeBatch('reconcile', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();

    const [row] = await jobRunRows();
    expect(row).toMatchObject({
      job: 'request-reconcile',
      outcome: 'failed',
      detail: { job: 'request-reconcile', reason: 'boom' },
    });
    expect(row?.finishedAt).toEqual(expect.any(String));
  });

  it('leaves finished_at NULL while a run is still in flight', async () => {
    // Hold the sweep open, inspect the row mid-run, then release. This is the
    // deterministic stand-in for "the isolate was reclaimed and never came back".
    let release!: () => void;
    vi.mocked(runReconciliationSweep).mockReturnValue(
      new Promise((resolve) => {
        release = () => resolve({ stuck: 0 } as never);
      }),
    );

    const pending = scheduled(cronController(RECONCILE_CRON), makeEnv(), ctx);
    await vi.waitFor(async () => expect(await jobRunRows()).toHaveLength(1));

    const [inFlight] = await jobRunRows();
    expect(inFlight).toMatchObject({ job: 'request-reconcile', finishedAt: null, outcome: null });

    release();
    await pending;
    expect((await jobRunRows())[0]?.outcome).toBe('ok');
  });

  it('distinguishes skipped from failed', async () => {
    // No Cloudflare analytics token → a legitimate skip, not a problem.
    await scheduled(cronController(WAF_CRON), makeEnv({ PUBLIC_SITE_URL: 'https://x.test' }), ctx);
    expect((await jobRunRows())[0]).toMatchObject({
      outcome: 'skipped',
      detail: { job: 'waf-poll', reason: 'no_creds' },
    });
  });

  it('records a transport failure as failed, not skipped', async () => {
    vi.mocked(fetchWafFirewallEvents).mockResolvedValue({
      ok: false,
      message: 'bad token',
    } as never);

    await scheduled(
      cronController(WAF_CRON),
      makeEnv({
        CF_ANALYTICS_API_TOKEN: 'tok',
        CF_ZONE_ID: 'zone',
        PUBLIC_SITE_URL: 'https://x.test',
      }),
      ctx,
    );

    expect((await jobRunRows())[0]).toMatchObject({
      outcome: 'failed',
      detail: { job: 'waf-poll', reason: 'bad token' },
    });
  });

  it('records an Algolia sync with no credentials as skipped', async () => {
    await scheduled(
      cronController(SYNC_CRON),
      makeEnv({ ALGOLIA_APP_ID: undefined, ALGOLIA_ADMIN_KEY: undefined }),
      ctx,
    );

    expect((await jobRunRows())[0]).toMatchObject({
      job: 'algolia-sync',
      outcome: 'skipped',
      detail: { job: 'algolia-sync', reason: 'no_creds' },
    });
  });

  it('skips the Algolia sync on a local run with credentials (AECI-1268 write guard)', async () => {
    resetAlgoliaWriteGuardWarning();
    await scheduled(cronController(SYNC_CRON), makeEnv({ ENV: 'development' }), ctx);

    expect(runDailySync).not.toHaveBeenCalled();
    expect((await jobRunRows())[0]).toMatchObject({
      job: 'algolia-sync',
      outcome: 'skipped',
      detail: { job: 'algolia-sync', reason: 'local_writes_disabled' },
    });
  });

  it('runs the Algolia sync on a local run that opts in (AECI-1268)', async () => {
    await scheduled(
      cronController(SYNC_CRON),
      makeEnv({ ENV: 'development', ALGOLIA_ALLOW_LOCAL_WRITES: 'true' }),
      ctx,
    );

    expect(runDailySync).toHaveBeenCalledTimes(1);
  });

  it('measures drift but skips the orphan sweep on a local run (AECI-1268 write guard)', async () => {
    resetAlgoliaWriteGuardWarning();
    await scheduled(cronController(DRIFT_CRON), makeEnv({ ENV: undefined }), ctx);

    expect(reportAlgoliaDrift).toHaveBeenCalledTimes(1);
    expect(sweepAlgoliaOrphans).not.toHaveBeenCalled();
    expect((await jobRunRows())[0]).toMatchObject({
      job: 'algolia-drift',
      outcome: 'skipped',
      detail: { sweep: { ran: false, reason: 'local_writes_disabled' } },
    });
  });

  it('never claims more success than Datadog: a partly-failed sync is `failed`', async () => {
    vi.mocked(runDailySync).mockResolvedValue({
      cutoff: '2026-08-13T00:00:00.000Z',
      entities: [
        { entity: 'products', indexName: 'p', saved: 1, deleted: 0, transformErrors: 0, ok: true },
        {
          entity: 'vendors',
          indexName: 'v',
          saved: 0,
          deleted: 0,
          transformErrors: 0,
          ok: false,
          error: 'push failed',
        },
      ],
    } as never);

    await scheduled(cronController(SYNC_CRON), makeEnv(), ctx);

    expect((await jobRunRows())[0]?.outcome).toBe('failed');
  });

  it('stores the whole data-quality result set, in the shape §5.6 renders', async () => {
    await scheduled(cronController(DATA_QUALITY_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    const detail = row?.detail as { job: string; checks: unknown[] };
    expect(detail.job).toBe('data-quality');
    expect(detail.checks).toHaveLength(CHECKS.length);

    // The round-trip AC: the stored payload must satisfy the SAME schema the
    // §5.6 response is validated against. This fails the day one side is
    // reshaped without the other.
    expect(() =>
      AdminDataQualityStatusSchema.parse({
        source: 'job_runs',
        computed_at: row?.finishedAt ?? null,
        failing: 0,
        checks: detail.checks,
      }),
    ).not.toThrow();
  });

  it('never lets a bookkeeping failure abort the job it records', async () => {
    // The strongest form of "failure-isolated": take the table away entirely and
    // assert every cron still completes and still emits its own metrics.
    t.raw.prepare('DROP TABLE job_runs').run();

    for (const [cron] of ALL_CRONS) {
      await expect(
        scheduled(cronController(cron), makeEnv({ PUBLIC_SITE_URL: 'https://x.test' }), ctx),
      ).resolves.toBeUndefined();
    }

    // The jobs ran...
    expect(runDailySync).toHaveBeenCalled();
    expect(runHomeStats).toHaveBeenCalled();
    // ...and the recorder's own failure is observable rather than silent.
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.job_runs.write',
      1,
      expect.arrayContaining(['phase:start', 'outcome:failed']),
    );
  });

  it('writes no row at enqueue time — the row belongs to the execution', async () => {
    const send = vi.fn().mockResolvedValue(undefined);

    await scheduled(
      cronController(SYNC_CRON),
      makeEnv({ ALGOLIA_SYNC_QUEUE: { send } as never }),
      ctx,
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(await jobRunRows()).toHaveLength(0);
  });
});

/**
 * AECI-1112: a cron job whose telemetry scales with its work (entities, stats keys,
 * snapshot metrics, data-quality checks) sends it as one metrics request and one logs
 * request, never one per item. A Worker invocation holds about six open connections,
 * and a `fetch` cancelled past that never settles (AECI-666). Every case here has
 * more than six items.
 */
describe('cron telemetry is batched, one request per kind per phase (AECI-1112)', () => {
  /** Log lines sent one at a time through `logToPosthog` whose message starts with `prefix`. */
  const singleLogs = (prefix: string) =>
    vi
      .mocked(logToPosthog)
      .mock.calls.filter((call) =>
        String((call[3] as { message?: string }).message).startsWith(prefix),
      );

  it('algolia-sync: 8 entities → one metrics request and one logs request', async () => {
    const entities = Array.from({ length: 8 }, (_, i) => ({
      entity: `entity-${i}`,
      indexName: `i${i}`,
      saved: i,
      deleted: 0,
      transformErrors: 0,
      ok: true,
    }));
    vi.mocked(runDailySync).mockResolvedValue({
      cutoff: '2026-08-13T00:00:00.000Z',
      entities,
    } as never);

    await scheduled(cronController(SYNC_CRON), makeEnv(), ctx);

    expect(submitMetricsBatch).toHaveBeenCalledTimes(1);
    // 3 counts per entity + the run duration.
    expect(batchedPoints()).toHaveLength(8 * 3 + 1);
    expect(submitCount).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'aeci.algolia.sync',
      expect.anything(),
      expect.anything(),
    );
    expect(logBatchToPosthog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logBatchToPosthog).mock.calls[0]![3]).toHaveLength(8);
    expect(singleLogs('aeci.algolia.sync ')).toEqual([]);
  });

  it('home-stats: 8 keys → one metrics request and one logs request', async () => {
    vi.mocked(runHomeStats).mockResolvedValue({
      keys: Array.from({ length: 8 }, (_, i) => ({
        key: `home.key_${i}`,
        status: 'written',
        durationMs: i,
      })),
    } as never);

    await scheduled(cronController(STATS_CRON), makeEnv(), ctx);

    expect(submitMetricsBatch).toHaveBeenCalledTimes(1);
    // 2 per key + the job count + the job duration.
    expect(batchedPoints()).toHaveLength(8 * 2 + 2);
    expect(logBatchToPosthog).toHaveBeenCalledTimes(1);
    // 8 per-key lines + the summary.
    expect(vi.mocked(logBatchToPosthog).mock.calls[0]![3]).toHaveLength(9);
    expect(singleLogs('aeci.stats.comput')).toEqual([]);
  });

  it(`data-quality: every check → one metrics request and one logs request`, async () => {
    expect(CHECKS.length).toBeGreaterThan(6);

    await scheduled(cronController(DATA_QUALITY_CRON), makeEnv(), ctx);

    expect(submitMetricsBatch).toHaveBeenCalledTimes(1);
    const gauges = batchedPoints().filter((p) => p.metric === 'aeci.data_quality.check');
    expect(gauges).toHaveLength(CHECKS.length);
    expect(submitGauge).not.toHaveBeenCalled();
    expect(logBatchToPosthog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logBatchToPosthog).mock.calls[0]![3]).toHaveLength(CHECKS.length);
    expect(singleLogs('aeci.data_quality.check ')).toEqual([]);
  });

  it('metrics-snapshot: one metrics request per pass, and no per-metric request', async () => {
    await scheduled(cronController(SNAPSHOT_CRON), makeEnv(), ctx);

    // The primary pass and the trailing re-check flush separately, so a cut-short
    // invocation keeps the primary pass's telemetry.
    expect(submitMetricsBatch).toHaveBeenCalledTimes(2);
    expect((vi.mocked(submitMetricsBatch).mock.calls[0]![3] as unknown[]).length).toBeGreaterThan(
      6,
    );
    expect(submitCount).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.stringMatching(/^aeci\.metrics_snapshot\./),
      expect.anything(),
      expect.anything(),
    );
    expect(logBatchToPosthog).toHaveBeenCalledTimes(1);
    expect(singleLogs('aeci.metrics_snapshot.captured')).toEqual([]);
  });
});

describe('gsc_inspect: cron → queue → chained consumer (AECI-1236)', () => {
  const chunk = (over: Partial<Awaited<ReturnType<typeof runGscInspectChunk>>> = {}) => ({
    outcome: 'ok' as const,
    inspected: 100,
    answered: 100,
    requests: 100,
    closed: 10,
    tagged: 90,
    errors: 0,
    next: null,
    failedIds: [] as number[],
    ...over,
  });

  it('enqueues onto GSC_INSPECT_QUEUE and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    await scheduled(
      cronController(GSC_INSPECT_CRON),
      makeEnv({ GSC_INSPECT_QUEUE: { send } as never }),
      ctx,
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'gsc_inspect', trigger: 'cron' }),
    );
    expect(runGscInspectChunk).not.toHaveBeenCalled();
  });

  it('starts a run with the full budget and re-sends the next chunk with what is left', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(chunk({ next: 1_400 }));
    const send = vi.fn().mockResolvedValue(undefined);
    const { batch, ack } = makeBatch('gsc_inspect', 'aeci-gsc-inspect-staging');

    await queue(batch, makeEnv({ GSC_INSPECT_QUEUE: { send } as never }), ctx);

    expect(vi.mocked(runGscInspectChunk).mock.calls[0]![1]).toBe(1_500);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        job: 'gsc_inspect',
        trigger: 'cron',
        gscInspect: {
          runId: expect.any(String),
          remaining: 1_400,
          skipIds: [],
          answered: 100,
        },
      }),
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.gsc_inspect.run',
        tags: ['trigger:cron', 'outcome:ok'],
      }),
    );
  });

  it('continues a chained run with its budget and runId, and ends it when next is null', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(chunk({ next: null }));
    const send = vi.fn().mockResolvedValue(undefined);
    const { batch } = makeBatchFromBody(
      {
        job: 'gsc_inspect',
        trigger: 'cron',
        enqueuedAt: 'x',
        gscInspect: { runId: 'run-1', remaining: 200 },
      },
      'aeci-gsc-inspect-staging',
    );

    await queue(batch, makeEnv({ GSC_INSPECT_QUEUE: { send } as never }), ctx);

    expect(vi.mocked(runGscInspectChunk).mock.calls[0]![1]).toBe(200);
    expect(send).not.toHaveBeenCalled();
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'gsc-inspect', outcome: 'ok' });
    expect(row!.detail).toMatchObject({ runId: 'run-1', remaining: 200, next: null });
  });

  // A failed row is not stamped, so without the skip list it would sort back to
  // the top of every later chunk and, at 100 failures, starve the whole worklist.
  it('carries every failed id forward so later chunks of the run skip them', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(
      chunk({ next: 1_300, errors: 2, failedIds: [7, 9] }),
    );
    const send = vi.fn().mockResolvedValue(undefined);
    const { batch } = makeBatchFromBody(
      {
        job: 'gsc_inspect',
        trigger: 'cron',
        enqueuedAt: 'x',
        gscInspect: { runId: 'run-1', remaining: 1_400, skipIds: [3] },
      },
      'aeci-gsc-inspect-staging',
    );

    await queue(batch, makeEnv({ GSC_INSPECT_QUEUE: { send } as never }), ctx);

    expect(vi.mocked(runGscInspectChunk).mock.calls[0]![2]).toEqual([3]);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        gscInspect: { runId: 'run-1', remaining: 1_300, skipIds: [3, 7, 9], answered: 100 },
      }),
    );
  });

  it('passes the failed ids between inline chunks too', async () => {
    vi.mocked(runGscInspectChunk)
      .mockResolvedValueOnce(chunk({ next: 1_400, errors: 1, failedIds: [5] }))
      .mockResolvedValueOnce(chunk({ inspected: 3, next: null }));
    await scheduled(cronController(GSC_INSPECT_CRON), makeEnv(), ctx);
    expect(vi.mocked(runGscInspectChunk).mock.calls[1]![2]).toEqual([5]);
  });

  it('runs every chunk inline in a loop when no queue is bound (local)', async () => {
    vi.mocked(runGscInspectChunk)
      .mockResolvedValueOnce(chunk({ next: 1_400 }))
      .mockResolvedValueOnce(chunk({ inspected: 3, next: null }));
    await scheduled(cronController(GSC_INSPECT_CRON), makeEnv(), ctx);
    expect(runGscInspectChunk).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runGscInspectChunk).mock.calls[1]![1]).toBe(1_400);
  });

  it('reports a spent quota as outcome:quota, not failed, and stops the chain', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(
      chunk({ outcome: 'halted_quota', next: null, errors: 40, answered: 60 }),
    );
    const send = vi.fn().mockResolvedValue(undefined);
    const { batch } = makeBatch('gsc_inspect', 'aeci-gsc-inspect-staging');
    await queue(batch, makeEnv({ GSC_INSPECT_QUEUE: { send } as never }), ctx);
    expect(send).not.toHaveBeenCalled();
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.gsc_inspect.run',
        tags: ['trigger:cron', 'outcome:quota'],
      }),
    );
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ outcome: 'ok' });
  });

  const halted = (answered: number) =>
    chunk({ outcome: 'halted_quota', next: null, answered, errors: 100 - answered });
  const runMessage = async (gscInspect: {
    runId: string;
    remaining: number;
    answered?: number;
  }) => {
    const { batch } = makeBatchFromBody(
      { job: 'gsc_inspect', trigger: 'cron', enqueuedAt: 'x', gscInspect },
      'aeci-gsc-inspect-staging',
    );
    await queue(batch, makeEnv({ GSC_INSPECT_QUEUE: { send: vi.fn() } as never }), ctx);
    return (await jobRunRows()).at(-1)!;
  };
  const inspectEmails = async () => {
    await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map(([p]) => p));
    return vi
      .mocked(submitCount)
      .mock.calls.filter(
        ([, , , metric, , tags]) =>
          metric === CRON_FAILURE_EMAIL_METRIC && (tags as string[]).includes('job:gsc-inspect'),
      );
  };

  it('fails and emails on a quota stop with no page inspected: maybe a blocked project', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(halted(0));
    const row = await runMessage({ runId: 'r1', remaining: 1_500 });
    expect(row).toMatchObject({ outcome: 'failed', detail: { halted: 'quota' } });
    expect((row.detail as { reason: string }).reason).toContain('blocked the project');
    expect(await inspectEmails()).toHaveLength(1);
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({ tags: ['trigger:cron', 'outcome:failed'] }),
    );
  });

  it('stays quiet when an earlier chunk of the run had answers', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(halted(0));
    const row = await runMessage({ runId: 'r1', remaining: 100, answered: 1_400 });
    expect(row).toMatchObject({ outcome: 'ok', detail: { halted: 'quota' } });
    expect(await inspectEmails()).toHaveLength(0);
  });

  it('fails when two runs in a row stop on the quota, and not on two chunks of one run', async () => {
    vi.mocked(runGscInspectChunk)
      .mockResolvedValueOnce(halted(60))
      .mockResolvedValueOnce(halted(60))
      .mockResolvedValueOnce(halted(60));
    expect(await runMessage({ runId: 'r1', remaining: 1_500 })).toMatchObject({ outcome: 'ok' });
    expect(await runMessage({ runId: 'r1', remaining: 1_400 })).toMatchObject({ outcome: 'ok' });
    const second = await runMessage({ runId: 'r2', remaining: 1_500 });
    expect(second).toMatchObject({ outcome: 'failed' });
    expect((second.detail as { reason: string }).reason).toContain('two runs in a row');
    expect(await inspectEmails()).toHaveLength(1);
  });

  it('ends quietly when our own budget is spent', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(chunk({ budgetSpent: true }));
    const row = await runMessage({ runId: 'r1', remaining: 1_500 });
    expect(row).toMatchObject({ outcome: 'ok', detail: { budgetSpent: true } });
    expect(await inspectEmails()).toHaveLength(0);
    expect(vi.mocked(logToPosthog).mock.calls.map((c) => c[3].message)).toContain(
      'aeci.gsc_inspect.budget_reached',
    );
  });

  it('reports a refused key as outcome:failed', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(
      chunk({ outcome: 'halted_auth', inspected: 0, next: null }),
    );
    await scheduled(cronController(GSC_INSPECT_CRON), makeEnv(), ctx);
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({ tags: ['trigger:cron', 'outcome:failed'] }),
    );
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'gsc-inspect', outcome: 'failed' });
  });

  it('emits outcome:skipped and a skipped job_runs row when the key is absent', async () => {
    vi.mocked(runGscInspectChunk).mockResolvedValueOnce(
      chunk({ outcome: 'skipped', reason: 'no_creds', inspected: 0, closed: 0, tagged: 0 }),
    );
    await scheduled(cronController(GSC_INSPECT_CRON), makeEnv(), ctx);
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({ tags: ['trigger:cron', 'outcome:skipped'] }),
    );
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ outcome: 'skipped' });
  });

  it('carries gscInspect through normalizeJobMessage', () => {
    expect(
      normalizeJobMessage(
        { job: 'gsc_inspect', gscInspect: { runId: 'r', remaining: 5, skipIds: [1, 2] } },
        '2026-06-12T07:00:00.000Z',
      ),
    ).toMatchObject({ gscInspect: { runId: 'r', remaining: 5, skipIds: [1, 2] } });
  });
});

describe('search_console_pages: weekly message → chained backfill (AECI-936)', () => {
  const chunk = (
    over: Partial<SearchConsolePagesChunkResult> = {},
  ): SearchConsolePagesChunkResult => ({
    outcome: 'ok',
    phase: 'weekly',
    weekly: { start: '2026-12-04', end: '2026-12-17' },
    floor: '2026-07-05',
    calls: 15,
    days: {
      asked: 14,
      ledgered: 14,
      empty: 0,
      notFinal: 0,
      failed: 0,
      truncated: 0,
      deferred: 0,
      emptied: 0,
    },
    windows: { asked: 2, written: 2, empty: 0, failed: 0, truncated: 0, deferred: 0, emptied: 0 },
    rows: { daily: 140, queryWindows: 20, pulls: 14, windowPulls: 2 },
    failures: [],
    next: null,
    ...over,
  });

  /** The failure emails the run raised (AECI-1587 counts every send, sent or skipped). */
  async function scpFailureEmails(): Promise<unknown[]> {
    await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map(([p]) => p));
    return vi
      .mocked(submitCount)
      .mock.calls.filter(
        ([, , , metric, , tags]) =>
          metric === CRON_FAILURE_EMAIL_METRIC &&
          (tags as string[]).includes('job:search-console-pages'),
      );
  }

  it('a clean run raises no failure email', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockResolvedValueOnce(chunk());
    const { batch } = makeBatch('search_console_pages', 'aeci-reconcile-staging');
    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send: vi.fn() } as never }), ctx);
    expect((await jobRunRows())[0]).toMatchObject({ outcome: 'ok' });
    expect(await scpFailureEmails()).toHaveLength(0);
  });

  it('runs a manual re-pull message as phase repull and carries the range down the chain', async () => {
    const repull = { days: { from: '2026-09-01', through: '2026-09-30' }, windows: null };
    vi.mocked(runSearchConsolePagesChunk).mockResolvedValueOnce(
      chunk({ phase: 'repull', next: { daysAfter: '2026-09-14', windowsAfter: null } }),
    );
    const { batch, ack } = makeBatchFromBody(
      {
        job: 'search_console_pages',
        trigger: 'manual',
        enqueuedAt: 'x',
        searchConsolePages: {
          runId: 'repull-1',
          chunk: 1,
          daysAfter: null,
          windowsAfter: null,
          repull,
        },
      },
      'aeci-reconcile-staging',
    );
    const send = vi.fn().mockResolvedValue(undefined);
    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send } as never }), ctx);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(runSearchConsolePagesChunk).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ phase: 'repull', repull }),
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        job: 'search_console_pages',
        trigger: 'manual',
        searchConsolePages: expect.objectContaining({
          runId: 'repull-1',
          chunk: 2,
          daysAfter: '2026-09-14',
          repull,
        }),
      }),
    );
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-console-pages', outcome: 'ok' });
    expect(row?.detail).toMatchObject({ trigger: 'manual', repull });
  });

  it('chains the first backfill message on the reconcile queue with a run id and cursor', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockResolvedValueOnce(
      chunk({ next: { daysAfter: null, windowsAfter: null } }),
    );
    const send = vi.fn().mockResolvedValue(undefined);
    const { batch, ack } = makeBatch('search_console_pages', 'aeci-reconcile-staging');

    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send } as never }), ctx);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(runSearchConsolePagesChunk).toHaveBeenCalledWith(expect.anything(), {
      phase: 'weekly',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        job: 'search_console_pages',
        trigger: 'cron',
        searchConsolePages: {
          runId: expect.any(String),
          chunk: 1,
          daysAfter: null,
          windowsAfter: null,
        },
      }),
    );
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-console-pages', outcome: 'ok' });
    expect(row?.detail).toMatchObject({
      job: 'search-console-pages',
      chunk: 0,
      next: { daysAfter: null, windowsAfter: null },
    });
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.search_console_pages.run',
        tags: ['trigger:cron', 'engine:google', 'phase:weekly', 'outcome:ok'],
      }),
    );
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.search_console_pages.rows',
        value: 140,
        tags: ['table:search_console_daily'],
      }),
    );
  });

  it('runs a chained message as a backfill chunk from its cursor', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockResolvedValueOnce(
      chunk({ phase: 'backfill', next: null }),
    );
    const { batch } = makeBatchFromBody(
      {
        job: 'search_console_pages',
        trigger: 'cron',
        enqueuedAt: 'x',
        searchConsolePages: {
          runId: 'run-1',
          chunk: 3,
          daysAfter: '2026-08-01',
          windowsAfter: '2026-08-22',
        },
      },
      'aeci-reconcile-staging',
    );
    const send = vi.fn();
    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send } as never }), ctx);

    expect(runSearchConsolePagesChunk).toHaveBeenCalledWith(expect.anything(), {
      phase: 'backfill',
      cursor: { daysAfter: '2026-08-01', windowsAfter: '2026-08-22' },
    });
    expect(send).not.toHaveBeenCalled();
    const [row] = await jobRunRows();
    expect(row?.detail).toMatchObject({ runId: 'run-1', chunk: 3, next: null });
  });

  it('stops at SCP_MAX_CHAIN: logs chain_capped and sends no further message', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockResolvedValueOnce(
      chunk({ phase: 'backfill', next: { daysAfter: '2026-09-01', windowsAfter: null } }),
    );
    const { batch, ack } = makeBatchFromBody(
      {
        job: 'search_console_pages',
        trigger: 'cron',
        enqueuedAt: 'x',
        searchConsolePages: {
          runId: 'run-cap',
          chunk: SCP_MAX_CHAIN,
          daysAfter: '2026-08-01',
          windowsAfter: null,
        },
      },
      'aeci-reconcile-staging',
    );
    const send = vi.fn();
    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send } as never }), ctx);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        level: 'warn',
        message: 'aeci.search_console_pages.chain_capped',
        reason: `run run-cap stopped after ${SCP_MAX_CHAIN} chained messages`,
      }),
    );
    // Chris, 2026-12-16: a capped chain left work undone, so it is a failed run and an alert.
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-console-pages', outcome: 'failed' });
    expect(row?.detail).toMatchObject({
      runId: 'run-cap',
      chunk: SCP_MAX_CHAIN,
      next: null,
      chainCapped: true,
    });
    expect((row?.detail as { reason: string }).reason).toContain('chain_capped');
    expect((row?.detail as { reason: string }).reason).toContain('ops:search-console-repull');
    expect(await scpFailureEmails()).toHaveLength(1);
  });

  it('records failed and logs chain_enqueue_failed when the next chunk cannot be enqueued', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockResolvedValueOnce(
      chunk({ next: { daysAfter: null, windowsAfter: null } }),
    );
    const send = vi.fn().mockRejectedValue(new Error('queue down'));
    const { batch, ack } = makeBatch('search_console_pages', 'aeci-reconcile-staging');

    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send } as never }), ctx);

    expect(ack).toHaveBeenCalledTimes(1);
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-console-pages', outcome: 'failed' });
    expect(row?.detail).toMatchObject({ chainEnqueueFailed: true, next: null });
    expect((row?.detail as { reason: string }).reason).toContain('chain_enqueue_failed');
    expect(await scpFailureEmails()).toHaveLength(1);
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        level: 'error',
        message: 'aeci.search_console_pages.chain_enqueue_failed',
      }),
    );
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.search_console_pages.run',
        tags: ['trigger:cron', 'engine:google', 'phase:weekly', 'outcome:failed'],
      }),
    );
  });

  it('runs chunks inline with no queue bound, up to the inline cap', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockResolvedValue(
      chunk({ next: { daysAfter: '2026-08-01', windowsAfter: null } }),
    );
    await scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx);

    expect(runSearchConsolePagesChunk).toHaveBeenCalledTimes(3);
    const rows = await jobRunRows();
    const pages = rows.find((r) => r.job === 'search-console-pages');
    expect(pages).toMatchObject({ outcome: 'ok' });
    expect((pages?.detail as { results: unknown[]; next: unknown }).results).toHaveLength(3);
    expect((pages?.detail as { next: unknown }).next).toBeNull();
    vi.mocked(runSearchConsolePagesChunk).mockReset();
  });

  it('records a partial chunk as failed, names the day and the re-pull, and alerts', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockResolvedValueOnce(
      chunk({
        outcome: 'partial',
        failures: [{ kind: 'day', key: '2026-12-08', outcome: 'transient', message: 'http_503' }],
      }),
    );
    const { batch } = makeBatch('search_console_pages', 'aeci-reconcile-staging');
    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send: vi.fn() } as never }), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ outcome: 'failed' });
    const reason = (row?.detail as { reason: string }).reason;
    expect(reason).toContain('day 2026-12-08');
    expect(reason).toContain('--from 2026-12-08 --through 2026-12-08');
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        level: 'warn',
        message: 'aeci.search_console_pages.partial',
        reason: 'day:2026-12-08=transient',
      }),
    );
    expect(await scpFailureEmails()).toHaveLength(1);
  });

  it('skips with no key and records the reason', async () => {
    const { batch } = makeBatch('search_console_pages', 'aeci-reconcile-staging');
    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send: vi.fn() } as never }), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-console-pages', outcome: 'skipped' });
    expect(row?.detail).toMatchObject({ reason: 'no_creds' });
  });

  it('heartbeats failed and rethrows a D1 error so the queue retries', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockRejectedValueOnce(new Error('D1_ERROR'));
    const { batch, retry } = makeBatch('search_console_pages', 'aeci-reconcile-staging');
    await queue(batch, makeEnv({ RECONCILE_QUEUE: { send: vi.fn() } as never }), ctx);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.search_console_pages.run',
        tags: ['trigger:cron', 'engine:google', 'phase:weekly', 'outcome:failed'],
      }),
    );
  });

  it('keeps the cursor through normalizeJobMessage', () => {
    const cursor = { runId: 'r', chunk: 2, daysAfter: '2026-08-01', windowsAfter: null };
    expect(
      normalizeJobMessage(
        { job: 'search_console_pages', searchConsolePages: cursor },
        '2026-06-12T07:00:00.000Z',
      ),
    ).toMatchObject({ searchConsolePages: cursor });
  });
});

describe('search_console_urls: planned message → chain (AECI-937)', () => {
  const WWW = 'https://www.aecintegrations.com';
  const run = { requests: 100, written: 100, failed: 0, owed: 0, failures: [] };
  const chunk = (over: Partial<UrlStatusChunkResult> = {}): UrlStatusChunkResult => ({
    outcome: 'ok',
    alert: false,
    budget: {
      limit: 300,
      used: 100,
      room: { sweep: 170, repair: 200 },
      freesAt: { sweep: null, repair: null },
    },
    requests: 100,
    written: 100,
    failed: 0,
    run,
    left: 0,
    next: null,
    ...over,
  });
  const failedA = {
    url: `${WWW}/products/a`,
    outcome: 'transient' as const,
    message: 'http_503',
  };
  const reconcile = (send = vi.fn().mockResolvedValue(undefined)) =>
    makeEnv({ RECONCILE_QUEUE: { send } as never });

  async function failureEmails(): Promise<unknown[]> {
    await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map(([p]) => p));
    return vi
      .mocked(submitCount)
      .mock.calls.filter(
        ([, , , metric, , tags]) =>
          metric === CRON_FAILURE_EMAIL_METRIC &&
          (tags as string[]).includes('job:search-console-urls'),
      );
  }

  it('plans a sweep from the bare cron message, dated from its enqueue, and chains the URLs left', async () => {
    vi.mocked(runSearchConsoleUrlsChunk).mockResolvedValueOnce(
      chunk({ next: [`${WWW}/products/a`, `${WWW}/products/b`] }),
    );
    const send = vi.fn().mockResolvedValue(undefined);
    const { batch, ack } = makeBatchFromBody(
      { job: 'search_console_urls', trigger: 'cron', enqueuedAt: '2026-12-20T22:00:00.000Z' },
      'aeci-reconcile-staging',
    );
    await queue(batch, reconcile(send), ctx);

    expect(ack).toHaveBeenCalledTimes(1);
    const planned = vi.mocked(runSearchConsoleUrlsChunk).mock.calls[0]![1];
    expect(planned).toEqual({
      runId: expect.any(String),
      chunk: 0,
      startedAt: '2026-12-20T22:00:00.000Z',
      target: { kind: 'sweep' },
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        job: 'search_console_urls',
        trigger: 'cron',
        searchConsoleUrls: {
          ...planned,
          chunk: 1,
          urls: [`${WWW}/products/a`, `${WWW}/products/b`],
          soFar: run,
        },
      }),
    );
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-console-urls', outcome: 'ok' });
    // The URL list is a count here.
    expect(row?.detail).toMatchObject({ requests: 100, written: 100, chunk: 0, next: 2 });
    expect(await failureEmails()).toHaveLength(0);
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.search_console_urls.run',
        tags: ['trigger:cron', 'target:sweep', 'outcome:ok'],
      }),
    );
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.search_console_urls.rows',
        value: 100,
        tags: ['result:written'],
      }),
    );
  });

  it('runs an operator message as given and keeps its trigger down the chain', async () => {
    vi.mocked(runSearchConsoleUrlsChunk).mockResolvedValueOnce(
      chunk({ next: [`${WWW}/vendors/acme`] }),
    );
    const searchConsoleUrls = {
      runId: 'reinspect-1',
      chunk: 0,
      startedAt: '2026-12-23T10:00:00.000Z',
      target: { kind: 'vendor' as const, slug: 'acme' },
    };
    const send = vi.fn().mockResolvedValue(undefined);
    const { batch } = makeBatchFromBody(
      { job: 'search_console_urls', trigger: 'manual', enqueuedAt: 'x', searchConsoleUrls },
      'aeci-reconcile-staging',
    );
    await queue(batch, reconcile(send), ctx);
    expect(runSearchConsoleUrlsChunk).toHaveBeenCalledWith(expect.anything(), searchConsoleUrls);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'manual',
        searchConsoleUrls: {
          ...searchConsoleUrls,
          chunk: 1,
          urls: [`${WWW}/vendors/acme`],
          soFar: run,
        },
      }),
    );
  });

  it.each(['partial', 'failed'] as const)(
    'records a %s run as failed and emails the pages and the command',
    async (outcome) => {
      vi.mocked(runSearchConsoleUrlsChunk).mockResolvedValueOnce(
        chunk({
          outcome,
          alert: true,
          reason: 'inspections_failed',
          failed: 1,
          run: { ...run, failed: 1, failures: [failedA] },
        }),
      );
      const { batch } = makeBatch('search_console_urls', 'aeci-reconcile-staging');
      await queue(batch, reconcile(), ctx);
      const [row] = await jobRunRows();
      expect(row).toMatchObject({ outcome: 'failed' });
      const { reason } = row?.detail as { reason: string };
      expect(reason).toContain('Not updated: /products/a.');
      expect(reason).toContain('--urls /products/a --apply --allow-production');
      expect(await failureEmails()).toHaveLength(1);
      expect(logToPosthog).toHaveBeenCalledWith(
        ctx,
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          level: outcome === 'failed' ? 'error' : 'warn',
          message: `aeci.search_console_urls.${outcome}`,
        }),
      );
    },
  );

  it.each([
    ['the send is refused', { send: vi.fn().mockRejectedValue(new Error('queue down')) }],
    ['no queue is bound', undefined],
  ])('fails the run and alerts when %s', async (_name, binding) => {
    vi.mocked(runSearchConsoleUrlsChunk).mockResolvedValueOnce(
      chunk({ next: [`${WWW}/products/a`, `${WWW}/products/b`] }),
    );
    const { batch, ack } = makeBatch('search_console_urls', 'aeci-reconcile-staging');
    await queue(batch, makeEnv(binding ? { RECONCILE_QUEUE: binding as never } : {}), ctx);
    expect(ack).toHaveBeenCalledTimes(1);
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ outcome: 'failed' });
    expect(row?.detail).toMatchObject({ chainEnqueueFailed: true, next: null, left: 2 });
    expect((row?.detail as { reason: string }).reason).toContain('chain_enqueue_failed');
    expect(await failureEmails()).toHaveLength(1);
  });

  it('sends one email for a run: a message that passes the run on records its failures and stays ok', async () => {
    const soFar = { ...run, failed: 1, failures: [failedA] };
    vi.mocked(runSearchConsoleUrlsChunk).mockResolvedValueOnce(
      chunk({
        outcome: 'partial',
        reason: 'inspections_failed',
        failed: 1,
        run: soFar,
        next: [`${WWW}/products/b`],
      }),
    );
    const send = vi.fn().mockResolvedValue(undefined);
    const { batch } = makeBatch('search_console_urls', 'aeci-reconcile-staging');
    await queue(batch, reconcile(send), ctx);
    expect((await jobRunRows())[0]).toMatchObject({ outcome: 'ok', detail: { failed: 1 } });
    expect(await failureEmails()).toHaveLength(0);
    expect(send.mock.calls[0]![0].searchConsoleUrls.soFar).toEqual(soFar);
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({ tags: ['trigger:cron', 'target:sweep', 'outcome:partial'] }),
    );
  });

  it('names the pages that failed earlier when a later message crashes', async () => {
    vi.mocked(runSearchConsoleUrlsChunk).mockRejectedValueOnce(new Error('D1_ERROR'));
    const { batch } = makeBatchFromBody(
      {
        job: 'search_console_urls',
        trigger: 'cron',
        enqueuedAt: 'x',
        searchConsoleUrls: {
          runId: 'r',
          chunk: 1,
          startedAt: '2026-12-20T22:00:00.000Z',
          target: { kind: 'sweep' },
          urls: [`${WWW}/products/b`],
          soFar: { ...run, failed: 1, failures: [failedA] },
        },
      },
      'aeci-reconcile-staging',
    );
    await queue(batch, reconcile(), ctx);
    const { reason } = (await jobRunRows())[0]!.detail as { reason: string };
    expect(reason).toContain('D1_ERROR');
    expect(reason).toContain('/products/a');
  });

  it('warns, and does not fail, when more pages are due than the budget allows', async () => {
    vi.mocked(runSearchConsoleUrlsChunk).mockResolvedValueOnce(
      chunk({
        plan: { pages: 900, due: 800, licensedDue: 0, neverInspected: 800, chosen: 300 },
      }),
    );
    const { batch } = makeBatch('search_console_urls', 'aeci-reconcile-staging');
    await queue(batch, reconcile(), ctx);
    expect((await jobRunRows())[0]).toMatchObject({ outcome: 'ok' });
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        level: 'warn',
        message: 'aeci.search_console_urls.budget_reached',
        reason: '300 of 800 due pages fit the budget',
      }),
    );
    expect(await failureEmails()).toHaveLength(0);
  });

  it('skips quietly with no key: no email', async () => {
    const { batch } = makeBatch('search_console_urls', 'aeci-reconcile-staging');
    await queue(batch, reconcile(), ctx);
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-console-urls', outcome: 'skipped' });
    expect(row?.detail).toMatchObject({ reason: 'no_creds' });
    expect(await failureEmails()).toHaveLength(0);
  });

  it('heartbeats failed and rethrows a D1 error so the queue retries', async () => {
    vi.mocked(runSearchConsoleUrlsChunk).mockRejectedValueOnce(new Error('D1_ERROR'));
    const { batch, retry } = makeBatch('search_console_urls', 'aeci-reconcile-staging');
    await queue(batch, reconcile(), ctx);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(batchedPoints()).toContainEqual(
      expect.objectContaining({
        metric: 'aeci.search_console_urls.run',
        tags: ['trigger:cron', 'target:sweep', 'outcome:failed'],
      }),
    );
  });
});

describe('search_ingest: cron → reconcile queue → consumer (AECI-820)', () => {
  const googleResult = (
    over: Partial<GoogleSearchIngestResult> = {},
  ): GoogleSearchIngestResult => ({
    outcome: 'ok',
    window: {
      daily: { start: '2026-11-06', end: '2026-11-19' },
      rolling: { start: '2026-10-23', end: '2026-11-19' },
    },
    calls: {
      www_daily: { outcome: 'ok', rows: 14, written: 42 },
      sitemaps: { outcome: 'ok', rows: 2, written: 4 },
    },
    metrics: { 'search.google.www_page.clicks': 'written' },
    sitemap: null,
    written: 46,
    ...over,
  });

  it('enqueues onto RECONCILE_QUEUE beside the per-page pull and the index sweep, in one sendBatch, and does not run inline', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const sendBatch = vi.fn().mockResolvedValue(undefined);
    await scheduled(
      cronController(SEARCH_INGEST_CRON),
      makeEnv({ RECONCILE_QUEUE: { send, sendBatch } as never }),
      ctx,
    );
    expect(sendBatch).toHaveBeenCalledTimes(1);
    expect(sendBatch.mock.calls[0]![0]).toEqual([
      { body: expect.objectContaining({ job: 'search_ingest', trigger: 'cron' }) },
      { body: expect.objectContaining({ job: 'search_console_pages', trigger: 'cron' }) },
      { body: expect.objectContaining({ job: 'search_console_urls', trigger: 'cron' }) },
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(runGoogleSearchIngest).not.toHaveBeenCalled();
    expect(runSearchConsolePagesChunk).not.toHaveBeenCalled();
  });

  it('logs every enqueue failure and runs all three jobs inline when the sendBatch fails', async () => {
    const sendBatch = vi.fn().mockRejectedValue(new Error('queue down'));
    await scheduled(
      cronController(SEARCH_INGEST_CRON),
      makeEnv({ RECONCILE_QUEUE: { send: vi.fn(), sendBatch } as never }),
      ctx,
    );
    const messages = vi.mocked(logToPosthog).mock.calls.map((c) => c[3].message);
    expect(messages).toContain('aeci.search_ingest.enqueue_failed');
    expect(messages).toContain('aeci.search_console_pages.enqueue_failed');
    expect(messages).toContain('aeci.search_console_urls.enqueue_failed');
    expect((await jobRunRows()).map((r) => r.job)).toEqual([
      'search-ingest',
      'search-console-pages',
      'search-console-urls',
    ]);
  });

  it('runs the index sweep even when the per-page pull throws inline', async () => {
    vi.mocked(runSearchConsolePagesChunk).mockRejectedValueOnce(new Error('D1_ERROR'));
    await expect(
      Promise.resolve(scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx)),
    ).rejects.toThrow('D1_ERROR');
    expect((await jobRunRows()).map((r) => r.job)).toContain('search-console-urls');
  });

  it('records the Google lane in one job_runs row and emits the heartbeat', async () => {
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(googleResult());
    const { batch, ack } = makeBatch('search_ingest', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect(ack).toHaveBeenCalledTimes(1);
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'ok' });
    expect(row?.detail).toEqual({
      job: 'search-ingest',
      google: googleResult(),
      bing: { outcome: 'skipped', reason: 'no_creds', calls: {}, metrics: {}, written: 0 },
    });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.search_ingest.run',
      1,
      ['trigger:cron', 'engine:google', 'outcome:ok'],
    );
  });

  it('reports a failed call as outcome:partial and keeps the run ok', async () => {
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(
      googleResult({
        calls: {
          www_daily: { outcome: 'ok', rows: 14, written: 42 },
          www_pages_28d: { outcome: 'quota', message: 'http_429', rows: 0, written: 0 },
        },
      }),
    );
    await scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'ok' });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.search_ingest.run',
      1,
      ['trigger:cron', 'engine:google', 'outcome:partial'],
    );
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        level: 'warn',
        message: 'aeci.search_ingest.partial',
        reason: 'www_pages_28d=quota',
      }),
    );
  });

  it('records a refused credential as a failed run', async () => {
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(
      googleResult({ outcome: 'failed', reason: 'token_http_401', calls: {}, written: 0 }),
    );
    await scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'failed' });
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.search_ingest.run',
      1,
      ['trigger:cron', 'engine:google', 'outcome:failed'],
    );
  });

  it('still emits the heartbeat when a D1 write throws, and rethrows for the retry', async () => {
    vi.mocked(runGoogleSearchIngest).mockRejectedValueOnce(new Error('D1_ERROR'));
    const { batch, ack, retry } = makeBatch('search_ingest', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
    expect(submitCount).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      'aeci.search_ingest.run',
      1,
      ['trigger:cron', 'engine:google', 'outcome:failed'],
    );
  });

  it('is skipped, not failed, when the key is absent', async () => {
    await scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'skipped' });
    expect(row?.detail).toMatchObject({
      job: 'search-ingest',
      google: { outcome: 'skipped', reason: 'no_creds' },
      bing: { outcome: 'skipped', reason: 'no_creds' },
    });
  });
});

describe('search_ingest: the Bing lane (AECI-821)', () => {
  const KEY = 'test-bwt-key-not-real';
  // No test here may reach Bing. A lane that is not stubbed hits this and fails.
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('no network in tests');
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());
  const googleOk = (): GoogleSearchIngestResult => ({
    outcome: 'ok',
    calls: { www_daily: { outcome: 'ok', rows: 1, written: 3 } },
    metrics: {},
    written: 3,
  });
  const bingResult = (over: Partial<BingSearchIngestResult> = {}): BingSearchIngestResult => ({
    outcome: 'ok',
    siteUrl: 'https://www.aecintegrations.com/',
    window: { start: '2026-11-06', end: '2026-11-19' },
    calls: {
      traffic: { outcome: 'ok', rows: 14, written: 28 },
      crawl: { outcome: 'ok', rows: 14, written: 42 },
      feeds: { outcome: 'ok', rows: 1, written: 2 },
    },
    metrics: { 'search.bing.www.in_index': 'written' },
    sitemap: null,
    written: 72,
    ...over,
  });
  const heartbeats = () =>
    vi
      .mocked(submitCount)
      .mock.calls.filter((c) => c[3] === 'aeci.search_ingest.run')
      .map((c) => c[5]);

  it('records both lanes in one job_runs row, each with its own heartbeat point', async () => {
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(googleOk());
    vi.mocked(runBingSearchIngest).mockResolvedValueOnce(bingResult());
    await scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'ok' });
    expect(row?.detail).toEqual({ job: 'search-ingest', google: googleOk(), bing: bingResult() });
    expect(heartbeats()).toEqual([
      ['trigger:cron', 'engine:google', 'outcome:ok'],
      ['trigger:cron', 'engine:bing', 'outcome:ok'],
    ]);
  });

  it('reads partial when a key failed under calls that all succeeded, and keeps the reason', async () => {
    const google: GoogleSearchIngestResult = {
      outcome: 'ok',
      calls: {
        www_pages_28d: { outcome: 'ok', rows: 3, written: 1, catalogReadError: 'd1 down' },
      },
      metrics: {
        'search.google.www_page.pages_with_impressions_28d': 'written',
        'search.google.www_page.catalog_pages_with_impressions_28d': 'failed',
      },
      written: 1,
    };
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(google);
    vi.mocked(runBingSearchIngest).mockResolvedValueOnce(
      bingResult({ metrics: { 'search.bing.www.clicks': 'failed' } }),
    );
    await scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx);

    expect(heartbeats()).toEqual([
      ['trigger:cron', 'engine:google', 'outcome:partial'],
      ['trigger:cron', 'engine:bing', 'outcome:partial'],
    ]);
    const [row] = await jobRunRows();
    // `partial` is not a job failure, and the read error reaches `/admin/system`.
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'ok' });
    expect(
      (row?.detail as { google: GoogleSearchIngestResult }).google.calls.www_pages_28d,
    ).toMatchObject({ catalogReadError: 'd1 down' });
  });

  it('passes the key and the site URL var to the Bing lane', async () => {
    // Stubbed: a real lane with a key would call Bing.
    vi.mocked(runBingSearchIngest).mockResolvedValueOnce(bingResult());
    await scheduled(
      cronController(SEARCH_INGEST_CRON),
      makeEnv({ BWT_API_KEY: KEY, BWT_SITE_URL: 'https://www.aecintegrations.com/' } as never),
      ctx,
    );
    expect(runBingSearchIngest).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: KEY, siteUrl: 'https://www.aecintegrations.com/' }),
    );
  });

  it('skips the Bing lane, not fails it, when BWT_SITE_URL is unset', async () => {
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(googleOk());
    await scheduled(
      cronController(SEARCH_INGEST_CRON),
      makeEnv({ BWT_API_KEY: KEY } as never),
      ctx,
    );
    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'ok' });
    expect(row?.detail).toMatchObject({ bing: { outcome: 'skipped', reason: 'no_site_url' } });
    expect(heartbeats()).toContainEqual(['trigger:cron', 'engine:bing', 'outcome:skipped']);
  });

  it('records a Bing throttle as routine: run ok, heartbeat throttled, info log', async () => {
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(googleOk());
    vi.mocked(runBingSearchIngest).mockResolvedValueOnce(
      bingResult({
        calls: {
          traffic: { outcome: 'ok', rows: 14, written: 28 },
          crawl: {
            outcome: 'throttled',
            message: 'bwt_ThrottleUser',
            errorCode: 4,
            rows: 0,
            written: 0,
          },
        },
      }),
    );
    await scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'ok' });
    expect(heartbeats()).toContainEqual(['trigger:cron', 'engine:bing', 'outcome:throttled']);
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        level: 'info',
        message: 'aeci.search_ingest.bing.throttled',
        reason: 'crawl=bwt_ThrottleUser',
      }),
    );
  });

  it('fails the run when Bing refuses the key, and leaves the Google lane ok', async () => {
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(googleOk());
    vi.mocked(runBingSearchIngest).mockResolvedValueOnce(
      bingResult({ outcome: 'failed', reason: 'bing_refused_credential', written: 0 }),
    );
    await scheduled(cronController(SEARCH_INGEST_CRON), makeEnv(), ctx);

    const [row] = await jobRunRows();
    expect(row).toMatchObject({ job: 'search-ingest', outcome: 'failed' });
    expect(row?.detail).toMatchObject({
      reason: 'bing: bing_refused_credential',
      google: { outcome: 'ok' },
      bing: { outcome: 'failed' },
    });
    expect(heartbeats()).toEqual([
      ['trigger:cron', 'engine:google', 'outcome:ok'],
      ['trigger:cron', 'engine:bing', 'outcome:failed'],
    ]);
  });

  it('still runs the Bing lane when the Google lane throws, then rethrows for the retry', async () => {
    vi.mocked(runGoogleSearchIngest).mockRejectedValueOnce(new Error('D1_ERROR'));
    vi.mocked(runBingSearchIngest).mockResolvedValueOnce(bingResult());
    const { batch, ack, retry } = makeBatch('search_ingest', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect(runBingSearchIngest).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
    expect(heartbeats()).toEqual([
      ['trigger:cron', 'engine:google', 'outcome:failed'],
      ['trigger:cron', 'engine:bing', 'outcome:ok'],
    ]);
  });

  it('still records the Google lane when the Bing lane throws', async () => {
    vi.mocked(runGoogleSearchIngest).mockResolvedValueOnce(googleOk());
    vi.mocked(runBingSearchIngest).mockRejectedValueOnce(new Error('D1_ERROR'));
    const { batch, retry } = makeBatch('search_ingest', 'aeci-reconcile-staging');

    await queue(batch, makeEnv(), ctx);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(heartbeats()).toEqual([
      ['trigger:cron', 'engine:google', 'outcome:ok'],
      ['trigger:cron', 'engine:bing', 'outcome:failed'],
    ]);
  });

  it('never puts the BWT key in a log line, the job_runs row or a metric tag', async () => {
    // The real lane, with a network that quotes the request URL in its error.
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      throw new Error(`network connection lost: ${String(input)}`);
    });
    vi.stubGlobal('fetch', fetchStub);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const run = scheduled(
        cronController(SEARCH_INGEST_CRON),
        makeEnv({
          BWT_API_KEY: KEY,
          BWT_SITE_URL: 'https://www.aecintegrations.com/',
        } as never),
        ctx,
      );
      await vi.runAllTimersAsync();
      await run;
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }

    // The lane really called Bing, with the key in the URL.
    expect(fetchStub.mock.calls.some(([u]) => String(u).includes(`apikey=${KEY}`))).toBe(true);
    const [row] = await jobRunRows();
    expect(row?.detail).toMatchObject({ bing: { calls: { traffic: { outcome: 'transient' } } } });
    expect(JSON.stringify(row)).not.toContain(KEY);
    // The payloads only: the env argument holds the key by construction.
    const logged = vi.mocked(logToPosthog).mock.calls.map((c) => c[3]);
    expect(logged.some((l) => l.message === 'aeci.search_ingest.bing.partial')).toBe(true);
    expect(JSON.stringify(logged)).not.toContain(KEY);
    expect(JSON.stringify(logged)).toContain('network_error');
    const tags = vi.mocked(submitCount).mock.calls.map((c) => [c[3], c[4], c[5]]);
    expect(JSON.stringify(tags)).not.toContain(KEY);
  });
});
