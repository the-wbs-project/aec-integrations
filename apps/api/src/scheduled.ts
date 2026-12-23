/**
 * Scheduled-job entrypoints for the API Worker (AECI-139 / Phase 3.6 + AECI-140 /
 * Phase 3.7). Two handlers, deliberately split:
 *
 *   • `scheduled` — the cron trigger. It does NOT run the work; it only enqueues
 *     a `ScheduledJobMessage` onto the matching Cloudflare Queue (`enqueueOrRun`).
 *   • `queue` — the consumer. It receives the message and runs the actual job.
 *
 * This cron→queue→consumer split (ADR 0013) decouples scheduling from execution:
 * the queue gives native retries, and the same queue can be fed by a future
 * manual/REST producer to force a run on demand. The job queues are bound per-env in
 * `wrangler.jsonc` (deployed tiers only — NOT the base block, so local dev
 * carries no job queues; the AECI-1418 ownership-sync and AECI-1620 legal-notice
 * queues are the local ones, and `queue()` routes each by name before the job path).
 * Not every job has a queue:
 * `queueForJob` marks thirteen as queue-less by design, each with its reason, and
 * those always run inline on every tier. A queue-backed job runs inline only when
 * its binding is absent. That is expected on local `wrangler dev`, where it keeps a
 * `--test-scheduled` tick from being silently dropped, and an error on a deployed
 * tier (AECI-1423).
 *
 * The schedule of every trigger, and why each job sits in its slot, is in
 * `./lib/cron-schedules`. Each job's own contract is on its `run…Job` below.
 *
 * Best-effort + observable: the work is **awaited** in the consumer (so a failure
 * is logged and the run isn't torn down mid-batch), while metric/log emission
 * rides `ctx.waitUntil` via the shared telemetry client. The job has no incoming
 * `Request`, so a synthetic one is passed to the telemetry helpers (used only to
 * derive the `host` tag, which falls back to the worker slug).
 */

import { fetchWafFirewallEvents } from '@aeci/shared/cloudflare-analytics';
import { asc, count, eq } from 'drizzle-orm';

import { getDb } from './db/client';
import type { Db } from './db/client';
import { reviews } from './db/schema';
import {
  logBatchToPosthog,
  logToPosthog,
  submitCount,
  submitDistribution,
  submitGauge,
  submitMetricsBatch,
  type PosthogLogEvent,
  type PosthogMetricPoint,
} from './posthog';
import { forwardAuditLog, type AuditLogForwarder } from '@aeci/shared/audit-log';
import type {
  AdminClassificationSummary,
  AdminTrafficClass,
  OwnershipSyncMessage,
} from '@aeci/shared';
import type { ScheduledJob, ScheduledJobMessage, ScheduledJobMessageInput, Env } from './env';
import {
  createAlgoliaCounter,
  reportAlgoliaDrift,
  type AlgoliaIndexDrift,
} from './lib/algolia-drift';
import {
  algoliaEnvFor,
  createDriftRunner,
  drizzleDriftCounter,
  drizzlePromotedIds,
} from './lib/algolia-drift-deps';
import { runDailySync } from './lib/algolia-sync';
import { guardAlgoliaWrite, isDeployedTier } from './lib/algolia-write-guard';
import {
  createAlgoliaDeleteClient,
  createAlgoliaObjectIdClient,
  DEFAULT_SAFETY_CAP,
  sweepAlgoliaOrphans,
  type EntityOrphanResult,
} from './lib/algolia-orphans';
import { runAttestationNotifySweep } from './lib/attestation-notify';
import {
  NOTIFY_DURATION_METRIC,
  NOTIFY_JOB_METRIC,
  type AttestationNotifyMetricSink,
} from './lib/attestation-notify-metrics';
import {
  buildAnalyticsDigest,
  buildWeeklyDigest,
  collectAnalyticsMetrics,
  dailyWindows,
  digestMethodSeams,
  readDigestUnresolvedClients,
  readDigestUnresolvedIdentities,
  readDigestUnresolvedNetworkGroups,
  unresolvedClientsDetail,
  unresolvedIdentitiesDetail,
  unresolvedNetworkGroupsDetail,
  unresolvedTopShares,
  UNRESOLVED_TOP_SHARE_METRIC,
  type AnalyticsMetrics,
} from './lib/analytics-digest';
import {
  collectDigestSummary,
  isWeeklyDigestDay,
  WEEKLY_WINDOWS,
  type DigestSummary,
} from './lib/digest-summary';
import { refreshAsnRegistry } from './lib/asn-registry';
import {
  ADMIN_CRON_JOB,
  ALGOLIA_DRIFT_CRON,
  ALGOLIA_SYNC_CRON,
  ANALYTICS_CRON,
  ASN_REGISTRY_CRON,
  ATTESTATION_NOTIFY_CRON,
  DATA_QUALITY_CRON,
  ENTITLEMENT_EXPIRY_CRON,
  CLAIM_OWNER_FALLBACK_CRON,
  CLAIM_STALE_CRON,
  GSC_INSPECT_CRON,
  SEARCH_INGEST_CRON,
  INDEXNOW_DRAIN_CRON,
  PROTEST_REMINDER_CRON,
  MODERATION_CRON,
  RECONCILE_CRON,
  REQUEST_CONFIRMATION_EXPIRY_CRON,
  RETENTION_CRON,
  SNAPSHOT_CRON,
  STATS_CRON,
  BRAND_ASSET_REMOVAL_CRON,
  ACCEPTANCE_EVIDENCE_REMOVAL_CRON,
  STRIPE_RECONCILE_CRON,
  TRAFFIC_CLASSIFY_CRON,
  SITEMAP_REBUILD_CRON,
  PLAN_SNAPSHOT_CRON,
  ACCEPTANCE_CHAIN_CRON,
  VENDOR_CLAIM_NUDGE_CRON,
  VENDOR_SNAPSHOT_CRON,
  WAF_CRON,
  D1_INSIGHTS_CRON,
  LINK_CHECK_CRON,
} from './lib/cron-schedules';
import { runVendorClaimNudgeSweep } from './lib/vendor-claim-nudge';
import { isProductionTier } from './lib/notifications/delivery-policy';
import { runClaimOwnerFallback } from './lib/claim-owner-fallback';
import {
  runClaimOwnerReviewReminderSweep,
  type ClaimOwnerReminderResult,
} from './lib/claim-owner-reminder';
import { forwardAuditBatch } from './lib/moderation-forward';
import {
  runThreadRetentionSweep,
  THREAD_RETENTION_SOURCE,
  type ThreadRetentionResult,
} from './lib/claim-thread-lifecycle';
import {
  REQUEST_CONFIRMATION_EXPIRY_SOURCE,
  runRequestConfirmationExpiry,
} from './lib/request-confirmations';
import { CLAIM_OFFER_PRUNE_SOURCE, runClaimOfferPrune } from './lib/claim-offers';
import { runClaimStaleCheck } from './lib/claim-stale-check';
import { runProtestReplyReminderSweep } from './lib/contest-protest-emails';
import {
  GSC_INSPECT_ROWS_METRIC,
  GSC_INSPECT_RUN_BUDGET,
  GSC_INSPECT_RUN_METRIC,
  runGscInspectChunk,
  type GscInspectChunkResult,
} from './lib/gsc-inspect-job';
import { quotaHaltAlert } from './lib/inspection-quota-halt';
import { runEntitlementExpirySweep } from './lib/entitlement-expiry';
import {
  runGoogleSearchIngest,
  SEARCH_INGEST_RUN_METRIC,
  searchIngestFailedKeys,
  searchIngestHadFailures,
} from './lib/search-ingest';
import { bingHeartbeatOutcome, runBingSearchIngest } from './lib/search-ingest-bing';
import {
  runSearchConsolePagesChunk,
  SCP_INLINE_MAX_CHUNKS,
  SCP_MAX_CHAIN,
  SEARCH_CONSOLE_PAGES_ROWS_METRIC,
  SEARCH_CONSOLE_PAGES_RUN_METRIC,
  type SearchConsolePagesChunkResult,
  type SearchConsolePagesRequest,
} from './lib/search-console-pages';
import {
  searchConsolePagesAlertReason,
  searchConsolePullEnabled,
} from './lib/search-console-health';
import {
  runSearchConsoleUrlsChunk,
  SEARCH_CONSOLE_URLS_ROWS_METRIC,
  SEARCH_CONSOLE_URLS_RUN_METRIC,
  type UrlStatusChunkResult,
  type UrlStatusRunState,
} from './lib/search-console-urls';
import { searchConsoleUrlsAlertReason } from './lib/search-console-urls-health';
import {
  runLicenseUnassignedReminderSweep,
  type UnassignedReminderResult,
} from './lib/license-unassigned-reminder';
import { runLicenseLapse, type LapseResult } from './lib/license-lapse';
import { runLicenseGrantSweep, type LicenseGrantSweepResult } from './lib/license-grant-sweep';
import {
  drainMetricOutcome,
  INDEXNOW_DRAIN_METRIC,
  INDEXNOW_PENDING_METRIC,
  runIndexNowHousekeeping,
} from './lib/indexnow-drain';
import {
  EXPIRY_DURATION_METRIC,
  EXPIRY_JOB_METRIC,
  type EntitlementExpiryMetricSink,
} from './lib/entitlement-expiry-metrics';
import {
  browserEvidenceCaptureEnabled,
  hasErrors,
  runDataQualityChecks,
  type DataQualityCheckResult,
} from './lib/data-quality';
import { buildDataQualityDigest, shouldSendDataQualityDigest } from './lib/data-quality-email';
import { createReviewMirrorDriftDeps } from './lib/review-mirror-drift-deps';
import { createUnclaimedLogoReader } from './lib/algolia-unclaimed-logo';
import {
  parseRecipients,
  recordEmailSend,
  sendEmail,
  type EmailOutcome,
  sendEntitlementExpiringAdminEmail,
  sendEntitlementExpiringEmail,
  sendLicensesGrantedEmail,
  sendManagedEndedEmail,
  sendRenewalCancelledEmail,
  sendStripeReconcileAlert,
} from './lib/email';
import { emitAlgoliaSyncMetrics, type SyncMetricSink } from './lib/algolia-sync-metrics';
import {
  queueWillRetry,
  scheduledJobRetryDelaySeconds,
  sendCronFailureAlert,
} from './lib/cron-failure-alert';
import { runHomeStats, type HomeStatsResult } from './lib/home-stats';
import { emitHomeStatsMetrics, jobOutcome } from './lib/home-stats-metrics';
import { runDebouncedHomeStats } from './lib/home-stats-refresh';
import { shiftDay } from './lib/admin-analytics';
import {
  emitMetricsRecheckMetrics,
  emitMetricsSnapshotMetrics,
  recheckFailureCount,
  runMetricsSnapshot,
  runMetricsSnapshotRecheck,
  snapshotFailureReason,
  summarizeRecheck,
  type MetricsRecheckResult,
  type MetricsSnapshotResult,
  type SnapshotMetricSink,
} from './lib/metrics-snapshot';
import {
  toOrphanSweepEntity,
  withJobRun,
  type AnalyticsDigestSummary,
  type DriftReportDetail,
  type JobRunReport,
  type JobRunSink,
  type OrphanSweepDetail,
} from './lib/job-runs';
import {
  emitModerationQueueMetrics,
  oldestPendingAgeHours,
  type ModerationMetricSink,
} from './lib/moderation-metrics';
import { runContestIssueReconciliation, runReconciliationSweep } from './lib/reconciliation-sweep';
import {
  archiveDueDays,
  emitArchiveMetrics,
  resolveArchiveAgeDays,
  type ArchiveRunSummary,
} from './lib/page-views-archive';
import {
  emitRetentionPruneMetrics,
  resolveRetentionWindows,
  runRetentionPrune,
  runRetentionPruneWithReplan,
  RETENTION_RUN_METRIC,
  type RetentionMetricSink,
} from './lib/retention-prune';
import {
  emitLegalRetentionPruneMetrics,
  LEGAL_RETENTION_RUN_METRIC,
  LEGAL_RETENTION_SOURCE,
  runLegalRetentionPruneWithReplan,
} from './lib/legal-retention-prune';
import { runLitigationHoldReminders } from './lib/litigation-hold-reminder';
import { emitWafEventMetrics, previousHourWindow } from './lib/waf-metrics';
import {
  D1_INSIGHTS_REPORT_TOP,
  D1_READ_BUDGET_ROWS,
  D1_WEEKLY_GROWTH_LIMIT,
  evaluateD1Insights,
  fetchD1Insights,
  previousWeekWindow,
  queryForLog,
} from './lib/d1-insights';
import { deliverOwnershipSync, isOwnershipSyncQueue } from './lib/ownership-sync';
import {
  deliverLegalNotice,
  isLegalNoticeQueue,
  type LegalNoticeQueueMessage,
} from './lib/legal-notice';
import {
  deliverLegalFirstEffectiveNotice,
  isLegalFirstEffectiveMessage,
  runLegalFirstEffectiveNotice,
} from './lib/legal-first-effective-notice';
import {
  runVendorSnapshot,
  snapshotDayFor,
  VENDOR_SNAPSHOT_RUN_METRIC,
} from './lib/vendor-snapshot';
import {
  backfillRefusal,
  classifierRunConstants,
  classifyDay,
  classifyDayFor,
  TRAFFIC_CLASSIFY_RUN_METRIC,
} from './lib/traffic-classification-writer';
import { buildProductDailyDay, rebuildRecentProductDaily } from './lib/page-view-product-daily';
import { stripeClientFromEnv } from './lib/stripe';
import {
  BRAND_ASSET_REMOVAL_RUN_METRIC,
  BRAND_ASSET_REMOVAL_SOURCE,
  runBrandAssetRemoval,
} from './lib/brand-asset-removal';
import {
  ACCEPTANCE_EVIDENCE_REMOVAL_RUN_METRIC,
  ACCEPTANCE_EVIDENCE_REMOVAL_SOURCE,
  runAcceptanceEvidenceRemoval,
} from './lib/acceptance-evidence-removal';
import {
  PLAN_SNAPSHOT_RUN_METRIC,
  PLAN_SNAPSHOT_SOURCE,
  runPlanSnapshotSweep,
} from './lib/plan-snapshot-sweep';
import {
  ACCEPTANCE_CHAIN_RUN_METRIC,
  ACCEPTANCE_CHAIN_SOURCE,
  ACCEPTANCE_CHAIN_TSA_FAILED,
  runAcceptanceChainExport,
} from './lib/acceptance-chain-export';
import { auditVendorLogFields } from './lib/moderation-forward';
import { enqueueOwnershipSync } from './lib/ownership-sync';
import {
  runStripeReconcile,
  STRIPE_RECONCILE_RUN_METRIC,
  STRIPE_RECONCILE_SOURCE,
} from './lib/stripe-reconcile';
import { SITEMAP_REBUILD_RUN_METRIC, runSitemapRebuild } from './lib/sitemap-rebuild';
import { markSitemapDirty } from './lib/sitemap-store';
import { apiCacheDriftDepsFrom } from './lib/api-cache-drift';
import {
  consumePageViewBatch,
  isPageViewQueue,
  type IngestMessage,
  type PageViewQueueMessage,
} from './lib/page-view-ingest';
import {
  isLinkCheckMessage,
  isLinkCheckQueue,
  LINK_CHECK_RESULT_METRIC,
  LINK_CHECK_RUN_METRIC,
  linkCheckEnabled,
  processLinkCheckMessage,
  runLinkCheckEnqueue,
  type LinkCheckMessage,
  type LinkOutcomeCounts,
} from './lib/outbound-links';

/**
 * D1 client for cron/queue jobs (AECI-250). Background jobs have no user latency
 * to optimize, so they anchor the D1 session at `'first-primary'` — preserving the
 * pre-Sessions-API strongly-consistent reads (the plain binding always hit the
 * primary) rather than the `'first-unconstrained'` replica default the request
 * read-paths use for the edge-latency win. Several of these jobs are
 * read-modify-write (home-stats, reconcile), where a stale first read would be
 * wrong; the rest lose nothing by reading the primary.
 */
function cronDb(env: Env) {
  return getDb(env, { constraint: 'first-primary' });
}

/**
 * D1 client for the §7.2 `job_runs` bookkeeping row (AECI-583).
 *
 * Unlike every other `cronDb` caller this one must NOT fail loud: `getDb` throws
 * when the `DB` binding is absent, and a bookkeeping row is not worth taking down
 * a job that needs no database at all (the WAF poll; both Algolia halves of the
 * drift job). A `null` here degrades to "no row" and the job runs uninstrumented.
 */
function jobRunDb(env: Env) {
  try {
    return cronDb(env).db;
  } catch {
    return null;
  }
}

/**
 * PostHog sink for the bookkeeping writes themselves. Emitted on success too:
 * without an always-on series, a silently-broken writer is indistinguishable from
 * "no crons ran", which is exactly the confusion §5.6 exists to remove. A failure
 * here means the admin panel's cron liveness under-reports — the JOB is
 * unaffected. See docs/OBSERVABILITY.md.
 */
function jobRunSink(ctx: ExecutionContext, env: Env): JobRunSink {
  const req = cronRequest('/cron/job-runs');
  return (event) => {
    submitCount(ctx, env, req, JOB_RUN_WRITE_METRIC, 1, [
      `phase:${event.phase}`,
      `job:${event.job}`,
      `outcome:${event.outcome}`,
    ]);
    if (event.outcome === 'failed') {
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.job_runs.write_failed',
        source: 'job-runs',
        job: event.job,
        phase: event.phase,
        reason: event.reason,
        ...(event.retried ? { retried: true } : {}),
      });
    } else if (event.retried) {
      // AECI-2582: the finish write failed once and its one retry landed.
      logToPosthog(ctx, env, req, {
        level: 'warn',
        message: 'aeci.job_runs.write_retried',
        source: 'job-runs',
        job: event.job,
        phase: event.phase,
        reason: event.reason,
      });
    }
  };
}

// The cron expressions live in `./lib/cron-schedules`, shared with
// `GET /api/admin/system`. Each MUST stay byte-equal to its `triggers.crons` entry in
// `wrangler.jsonc`, or `controller.cron` won't match the `switch` below.

/** The index-drift gauge (see docs/OBSERVABILITY.md). */
const DRIFT_METRIC = 'aeci.algolia.index_drift';

/** Orphan-sweep gauges (AECI-266): objects removed per entity (0 on a clean run)
 *  and — when the safety cap blocks an unexpectedly large purge — the count it
 *  refused (so a monitor can page an operator). See docs/OBSERVABILITY.md. */
const ORPHANS_REMOVED_METRIC = 'aeci.algolia.orphans_removed';
const ORPHANS_SKIPPED_CAP_METRIC = 'aeci.algolia.orphans_skipped_cap';

/** Metric names for the daily data-quality job (AECI-241; see docs/OBSERVABILITY.md). */
const DQ_JOB_METRIC = 'aeci.data_quality.job';
const DQ_DURATION_METRIC = 'aeci.data_quality.job.duration_ms';
const DQ_CHECK_METRIC = 'aeci.data_quality.check';
const DQ_EMAIL_METRIC = 'aeci.data_quality.email';

/** Metric for the daily analytics digest (AECI-526). One count per run tagged
 *  `outcome:sent|skipped|failed`; the always-emitted count doubles as the cron
 *  liveness signal (see docs/OBSERVABILITY.md). */
const ANALYTICS_EMAIL_METRIC = 'aeci.analytics_digest.email';

/** Per-run heartbeat for the WAF firewall-event poll (AECI-262). One count per
 *  run with `outcome:ok|failed|skipped_no_creds` — the always-emitted `outcome:ok`
 *  series doubles as the cron-liveness signal (see docs/OBSERVABILITY.md). */
const WAF_POLL_METRIC = 'aeci.waf.poll';

/** Per-run heartbeat for the weekly `asn_registry` refresh (AECI-624), tagged
 *  `outcome:ok|partial|failed|skipped`, and the coverage gauge beside it: the
 *  fraction of seen ASNs the registry can classify. Coverage is what silently
 *  decays between runs as new ASNs arrive, so it gets its own series rather than
 *  living only in the `job_runs` payload (see docs/OBSERVABILITY.md). */
const ASN_REGISTRY_METRIC = 'aeci.asn_registry.refresh';
const ASN_REGISTRY_COVERAGE_METRIC = 'aeci.asn_registry.coverage';

/** AECI-862 claim-staleness check. `outcome:ok|failed` is the run, not the
 *  verdict — a run that finds stale tickets is a SUCCESSFUL run. */
const CLAIM_STALE_JOB_METRIC = 'aeci.linear.claim_stale.job';
const CLAIM_STALE_DURATION_METRIC = 'aeci.linear.claim_stale.job.duration_ms';

/** AECI-1205 protest reply reminder. `…job` is the run heartbeat, emitted on every
 *  run (`outcome:ok|failed`). `…due` is the open, unreplied protests inside the
 *  3-day window, emitted on every ok run including zero. */
const PROTEST_REMINDER_JOB_METRIC = 'aeci.contest.protest_reminder.job';
const PROTEST_REMINDER_DURATION_METRIC = 'aeci.contest.protest_reminder.job.duration_ms';
const PROTEST_REMINDER_DUE_METRIC = 'aeci.contest.protest_reminder.due';

/** AECI-1870 day-of legal notice. The run heartbeat, emitted on every run
 *  (`outcome:ok|failed`). A run with nothing to send is `ok`, the normal value. */
const LEGAL_FIRST_EFFECTIVE_RUN_METRIC = 'aeci.legal_first_effective.run';
const LEGAL_FIRST_EFFECTIVE_SOURCE = 'legal-first-effective-notice-cron';

/** AECI-1368 claim owner fallback. `…job` is the run heartbeat, emitted on every run
 *  (`outcome:ok|failed`). `…moved` is the claims handed to AECi this run, emitted on
 *  every ok run including zero, which is its normal value. */
const CLAIM_OWNER_FALLBACK_JOB_METRIC = 'aeci.claim.owner_fallback.job';
const CLAIM_OWNER_FALLBACK_DURATION_METRIC = 'aeci.claim.owner_fallback.job.duration_ms';
const CLAIM_OWNER_FALLBACK_MOVED_METRIC = 'aeci.claim.owner_fallback.moved';

/** AECI-1435 pending-confirmation expiry. `…job` is the run heartbeat, emitted on
 *  every run (`outcome:ok|failed`). `…deleted` is the rows deleted this run, emitted
 *  on every ok run including zero. */
const REQUEST_CONFIRMATION_EXPIRY_JOB_METRIC = 'aeci.request_confirmation.expiry.job';
const REQUEST_CONFIRMATION_EXPIRY_DURATION_METRIC =
  'aeci.request_confirmation.expiry.job.duration_ms';
const REQUEST_CONFIRMATION_EXPIRY_DELETED_METRIC = 'aeci.request_confirmation.expiry.deleted';

/** Outcome of a §7.2 `job_runs` bookkeeping write (AECI-583), tagged
 *  `phase:start|finish`, `job:<AdminCronJob>`, `outcome:ok|failed`. This measures
 *  the RECORDER, not the job. See docs/OBSERVABILITY.md. */
const JOB_RUN_WRITE_METRIC = 'aeci.job_runs.write';

/** Synthetic request so the telemetry helpers can derive a `host` tag (the cron
 *  has no incoming Request; `hostnameFromRequest` uses the URL host or falls
 *  back to the worker slug). */
function cronRequest(path: string): Request {
  return new Request(`https://aeci-api${path}`);
}

/** Adapt the shared PostHog submitters into the pure metrics modules' sink, so
 *  `emitAlgoliaSyncMetrics` / `emitHomeStatsMetrics` / `emitModerationQueueMetrics` /
 *  `emitMetricsSnapshotMetrics` / `emitRetentionPruneMetrics` / `emitDetectorMetrics`
 *  stay free of `ctx`/`env`/`Request` plumbing. The count + distribution + gauge
 *  shape satisfies `SyncMetricSink` / `StatsMetricSink` / `SnapshotMetricSink` /
 *  `RetentionMetricSink` (count + distribution), `ModerationMetricSink` (gauge) and
 *  `AttestationNotifyMetricSink` (count + gauge) alike. */
function metricSink(
  ctx: ExecutionContext,
  env: Env,
  req: Request,
): SyncMetricSink &
  ModerationMetricSink &
  SnapshotMetricSink &
  RetentionMetricSink &
  AttestationNotifyMetricSink &
  EntitlementExpiryMetricSink {
  return {
    count: (metric, value, tags) => submitCount(ctx, env, req, metric, value, tags),
    distribution: (metric, value, tags) => submitDistribution(ctx, env, req, metric, value, tags),
    gauge: (metric, value, tags) => submitGauge(ctx, env, req, metric, value, tags),
  };
}

/**
 * The {@link metricSink} shape, but collecting: every point waits in `points` until
 * `flush()` sends them all in ONE `submitMetricsBatch` request (AECI-1112). A job
 * whose point count scales with its work (one per Algolia entity, stats key, snapshot
 * metric or data-quality check) must not open one connection per point: a Worker
 * invocation holds about six, and a `fetch` cancelled past that never settles, so the
 * points are lost with no error (AECI-666). `flush()` empties the buffer, so a job
 * can flush once per phase.
 */
function batchedMetricSink(ctx: ExecutionContext, env: Env, req: Request) {
  const points: PosthogMetricPoint[] = [];
  const sink: ReturnType<typeof metricSink> & Required<Pick<SyncMetricSink, 'batch'>> = {
    count: (metric, value, tags) => void points.push({ kind: 'count', metric, value, tags }),
    distribution: (metric, value, tags) =>
      void points.push({ kind: 'distribution', metric, value, tags }),
    gauge: (metric, value, tags) => void points.push({ kind: 'gauge', metric, value, tags }),
    batch: (batch) => void points.push(...batch),
  };
  return {
    sink,
    flush: () => submitMetricsBatch(ctx, env, req, points.splice(0)),
  };
}

async function runAlgoliaSync(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/algolia-sync');
  const creds = { appId: env.ALGOLIA_APP_ID, apiKey: env.ALGOLIA_ADMIN_KEY };

  // Defensive no-op: production deploys are gated on these secrets
  // (verify-worker-secrets.sh), but local may legitimately lack them.
  if (!creds.appId || !creds.apiKey) {
    submitCount(ctx, env, req, 'aeci.algolia.sync', 1, [
      'trigger:cron',
      'entity:all',
      'outcome:skipped_no_creds',
    ]);
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.algolia.sync.skipped_no_creds',
      source: 'algolia-sync-cron',
    });
    return { outcome: 'skipped', detail: { job: 'algolia-sync', reason: 'no_creds' } };
  }

  // AECI-1268: a local run reads staging_* but never writes it unless opted in.
  if (!guardAlgoliaWrite(env, 'algolia-sync cron')) {
    return {
      outcome: 'skipped',
      detail: { job: 'algolia-sync', reason: 'local_writes_disabled' },
    };
  }

  const { db } = cronDb(env);

  const started = Date.now();
  let result: Awaited<ReturnType<typeof runDailySync>>;
  try {
    result = await runDailySync(db, fetch, creds, algoliaEnvFor(env), new Date());
  } catch (error) {
    // runDailySync swallows per-entity push failures, but the watermark
    // read/write (D1) can still throw — log loudly, never rethrow
    // (a thrown cron just shows as a failed invocation with no detail). This is
    // a pre-push crash, not a completed run, so it stays inline rather than going
    // through emitAlgoliaSyncMetrics (which is per-entity, completed-run only).
    submitCount(ctx, env, req, 'aeci.algolia.sync', 1, [
      'trigger:cron',
      'entity:all',
      'outcome:failed',
    ]);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.algolia.sync.crashed',
      source: 'algolia-sync-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'algolia-sync',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }

  const durationMs = Date.now() - started;

  // Per-entity outcome + records counts and the run-level duration distribution
  // (AECI-141). Shared with the promote hook so the two writers can't drift.
  // One metrics request and one logs request for the whole run, never one per
  // entity (AECI-1112).
  const metrics = batchedMetricSink(ctx, env, req);
  emitAlgoliaSyncMetrics(metrics.sink, 'cron', result.entities, durationMs);
  metrics.flush();

  logBatchToPosthog(
    ctx,
    env,
    req,
    result.entities.map((entity) => ({
      level: entity.ok ? ('info' as const) : ('error' as const),
      message: `aeci.algolia.sync ${entity.entity} saved=${entity.saved} deleted=${entity.deleted}`,
      source: 'algolia-sync-cron',
      entity: entity.entity,
      saved: entity.saved,
      deleted: entity.deleted,
      transform_errors: entity.transformErrors,
      ...(entity.ok ? {} : { reason: entity.error }),
    })),
  );

  // `runDailySync` swallows per-entity push failures, so a run where an entity
  // errored still returns normally. Record it as `failed` — `emitAlgoliaSyncMetrics`
  // already tagged that entity `outcome:failed`, and the panel must never claim
  // more success than the metrics do for the same run.
  return {
    outcome: result.entities.every((e) => e.ok) ? 'ok' : 'failed',
    detail: {
      job: 'algolia-sync',
      durationMs,
      cutoff: result.cutoff,
      entities: result.entities,
    },
  };
}

async function runAlgoliaDrift(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/algolia-drift');

  // Defensive no-op: production deploys are gated on these secrets
  // (verify-worker-secrets.sh), but local may legitimately lack them.
  if (!env.ALGOLIA_APP_ID || !env.ALGOLIA_ADMIN_KEY) {
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.algolia.index_drift.skipped_no_creds',
      source: 'algolia-drift-cron',
    });
    return { outcome: 'skipped', detail: { job: 'algolia-drift', reason: 'no_creds' } };
  }

  const driftCounter = drizzleDriftCounter(cronDb(env).db);
  const algolia = createAlgoliaCounter(env.ALGOLIA_APP_ID, env.ALGOLIA_ADMIN_KEY);
  const ddEnv = algoliaEnvFor(env);

  // The two halves are recorded independently so a `failed` headline can still
  // say WHICH half failed (§5.6 renders both).
  // Assigned on every path out of each try/catch below.
  let report: DriftReportDetail;
  let sweep: OrphanSweepDetail;

  try {
    const measured: AlgoliaIndexDrift[] = [];
    await reportAlgoliaDrift(
      {
        db: driftCounter,
        algolia,
        // Gauge per entity, always (0 when clean) so a no-data monitor can tell
        // "ran clean" from "didn't run". The same per-entity rows are collected
        // for the §7.2 `detail` payload — one measurement, two recording surfaces.
        emitGauge: (row: AlgoliaIndexDrift) => {
          measured.push(row);
          submitGauge(ctx, env, req, DRIFT_METRIC, row.drift, [
            `entity:${row.entity}`,
            `index:${row.indexName}`,
          ]);
        },
        onDrift: (drifted: AlgoliaIndexDrift[]) =>
          logToPosthog(ctx, env, req, {
            level: 'error',
            message: `aeci.algolia.index_drift on ${ddEnv}: ${drifted
              .map((d) => `${d.indexName} ${d.drift > 0 ? '+' : ''}${d.drift}`)
              .join(
                ', ',
              )} (negative drift = orphans, auto-healed by the sweep below; positive drift = records missing from the index — the 08:00 sync repairs those only while their updated_at is inside its watermark window, otherwise rebuild)`,
            source: 'algolia-drift-cron',
            drift: drifted,
          }),
      },
      { env: ddEnv },
    );
    report = { ran: true, drifted: measured };
  } catch (error) {
    // The Algolia count (fetch) or the D1 counts can throw; log loudly,
    // never rethrow (a thrown cron just shows as a failed invocation with no
    // detail).
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.algolia.index_drift.crashed',
      source: 'algolia-drift-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    report = { ran: false, reason: error instanceof Error ? error.message : String(error) };
  }

  // Remediation half (AECI-266): the report above MEASURES; this sweep HEALS the
  // negative-drift case (orphan objects with no promoted D1 row — records the
  // incremental sync structurally can't see to delete). It runs AFTER the
  // measurement so the `index_drift` gauge captures the pre-heal state for the
  // monitor; the next day's drift run confirms 0 (we deliberately don't re-measure
  // in-run — that could mask a partial-failure heal or read a mid-propagation
  // replica). `apply:true` is safe because the safety cap (`override:false`)
  // refuses an unexpectedly large purge (e.g. an empty/misconfigured D1 read).
  // Independent try/catch so a drift-report failure doesn't block the heal.
  //
  // AECI-1268: the sweep DELETES objects, so a local run (which reads staging_*)
  // skips it unless opted in. The measurement above is a read and still runs.
  const sweepAllowed = guardAlgoliaWrite(env, 'algolia-drift orphan sweep');
  if (!sweepAllowed) {
    sweep = { ran: false, reason: 'local_writes_disabled' };
  } else {
    try {
      const swept = await sweepAlgoliaOrphans(
        {
          ids: drizzlePromotedIds(cronDb(env).db),
          browse: createAlgoliaObjectIdClient(env.ALGOLIA_APP_ID, env.ALGOLIA_ADMIN_KEY),
          remove: createAlgoliaDeleteClient({
            appId: env.ALGOLIA_APP_ID,
            apiKey: env.ALGOLIA_ADMIN_KEY,
          }),
          emit: (r: EntityOrphanResult) => {
            submitGauge(ctx, env, req, ORPHANS_REMOVED_METRIC, r.deleted, [
              `entity:${r.entity}`,
              `index:${r.indexName}`,
            ]);
            if (r.skippedBySafetyCap) {
              submitGauge(ctx, env, req, ORPHANS_SKIPPED_CAP_METRIC, r.orphanIds.length, [
                `entity:${r.entity}`,
                `index:${r.indexName}`,
              ]);
            }
          },
        },
        { env: ddEnv, apply: true, safetyCap: DEFAULT_SAFETY_CAP },
      );

      const capped = swept.entities.filter((e) => e.skippedBySafetyCap);
      const failed = swept.entities.filter((e) => !e.ok);
      if (swept.totalDeleted > 0 || capped.length > 0 || failed.length > 0) {
        logToPosthog(ctx, env, req, {
          level: capped.length > 0 || failed.length > 0 ? 'warn' : 'info',
          message: `aeci.algolia.orphans_removed on ${ddEnv}: removed ${swept.totalDeleted} orphan object(s)${
            capped.length > 0
              ? `; ${capped.length} index(es) refused by safety cap (re-run the CLI with --force)`
              : ''
          }${failed.length > 0 ? `; ${failed.length} index(es) errored` : ''}`,
          source: 'algolia-drift-cron',
          sweep: swept.entities,
        });
      }

      // `orphanIds` is dropped — an unbounded id list the log above already carries.
      // The counts are what §5.6 renders (AECI-583).
      sweep = {
        ran: true,
        ok: failed.length === 0,
        totalOrphans: swept.totalOrphans,
        totalDeleted: swept.totalDeleted,
        entities: swept.entities.map(toOrphanSweepEntity),
      };
    } catch (error) {
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.algolia.orphans_sweep.crashed',
        source: 'algolia-drift-cron',
        reason: error instanceof Error ? error.message : String(error),
      });
      sweep = { ran: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  // Since AECI-266 the heal is half this job's contract and the report is its
  // primary measurement, so EITHER half failing is a failed run. Reporting `ok`
  // when the drift gauge never emitted would be the "reports fine because it has
  // no data" failure the whole §5.6 nullable design exists to prevent; `detail`
  // keeps the halves apart so the screen can say which one broke.
  //
  // A local run whose sweep the write guard skipped reports `skipped`, not
  // `failed`: nothing broke, the heal was withheld on purpose (AECI-1268).
  if (!sweepAllowed && report.ran) {
    return { outcome: 'skipped', detail: { job: 'algolia-drift', report, sweep } };
  }
  return {
    outcome: report.ran && sweep.ran && sweep.ok ? 'ok' : 'failed',
    detail: { job: 'algolia-drift', report, sweep },
  };
}

async function runHomeStatsJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/stats');
  const { db } = cronDb(env);

  const started = Date.now();
  let result: HomeStatsResult;
  try {
    result = await runHomeStats(db, new Date(), 'all');
  } catch (error) {
    // `runHomeStats` is per-key best-effort and never throws on a compute/write
    // failure, so reaching here is a pre-compute crash (e.g. a missing DB binding).
    // Log loudly + count an outright failure; never rethrow (a thrown cron is an
    // opaque failed invocation with no detail).
    submitCount(ctx, env, req, 'aeci.stats.compute', 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.stats.compute.crashed',
      source: 'stats-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: { job: 'home-stats', reason: error instanceof Error ? error.message : String(error) },
    };
  }

  const written = result.keys.filter((k) => k.status === 'written').length;
  const failed = result.keys.filter((k) => k.status === 'failed').length;
  const skipped = result.keys.filter((k) => k.status === 'skipped').length;

  // Job-level + per-key outcome/duration metrics (AECI-180 / 4.5) — the dashboard
  // and the failure + freshness monitors query these. The shared emitter derives
  // the run `outcome` from the per-key statuses so it can't drift from the log.
  // One metrics request and one logs request for the run, never one per key
  // (AECI-1112).
  const durationMs = Date.now() - started;
  const metrics = batchedMetricSink(ctx, env, req);
  emitHomeStatsMetrics(metrics.sink, 'cron', result, durationMs);
  metrics.flush();
  logBatchToPosthog(ctx, env, req, [
    ...result.keys.map(
      (k): PosthogLogEvent => ({
        level: k.status === 'failed' ? 'error' : 'info',
        message: `aeci.stats.compute ${k.key} status=${k.status}`,
        source: 'stats-cron',
        key: k.key,
        status: k.status,
        ...(k.error ? { reason: k.error } : {}),
      }),
    ),
    {
      level: failed > 0 ? 'warn' : 'info',
      message: `aeci.stats.computed keys_written=${written} keys_failed=${failed} keys_skipped=${skipped}`,
      source: 'stats-cron',
      keys_written: written,
      keys_failed: failed,
      keys_skipped: skipped,
    },
  ]);

  // Derived from the SAME `jobOutcome` the metric tag uses, so `job_runs` and the
  // metric cannot grow separate opinions of what a partial run is. §7.2's vocabulary
  // has no `partial`, so it collapses to `failed`: a run that failed to write a
  // `home.*` key must not show the operator a green tick.
  return {
    outcome: jobOutcome(result) === 'success' ? 'ok' : 'failed',
    detail: { job: 'home-stats', durationMs, written, failed, skipped, keys: result.keys },
  };
}

/**
 * A promote's debounced home-stats request (AECI-1509). Runs the recompute and the
 * `index:home` purge only when the request is not yet covered by an earlier run,
 * so a promote burst collapses to one run (`lib/home-stats-refresh.ts`).
 *
 * Deliberately outside `runScheduledJob`: the promote refresh never wrote a
 * `job_runs` row, and one row per promote message would flood the table and
 * shadow the 07:00 cron's last run on `/admin/system`. A watermark read or write
 * that throws escapes, so the consumer retries the message.
 */
async function runDebouncedHomeStatsJob(
  env: Env,
  ctx: ExecutionContext,
  requestedAt: string,
): Promise<void> {
  const { db } = cronDb(env);
  await runDebouncedHomeStats(
    {
      env,
      waitUntil: (promise) => ctx.waitUntil(promise),
      request: cronRequest('/cron/stats-debounced'),
    },
    db,
    requestedAt,
  );
}

/** Capture the prior COMPLETE UTC day into `metrics_daily` (AECI-581 / §7.1) —
 *  the admin panel's long memory, because §4 shows neither `stats_cache` (which
 *  is overwritten) nor `audit_log` (additions, not net totals) can answer "how
 *  many did we have on this date". `runMetricsSnapshot` is per-metric
 *  best-effort and never throws on a compute/write failure, so reaching the catch
 *  here is a pre-compute crash (e.g. a missing DB binding): log loudly, count an
 *  outright failure, never rethrow. */
async function runMetricsSnapshotJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/metrics-snapshot');
  const { db } = cronDb(env);
  // The prior complete UTC day. Running at 00:15 means "yesterday" is closed and
  // the stock sample is only minutes past its end.
  const today = new Date().toISOString().slice(0, 10);
  const day = shiftDay(today, -1);

  const started = Date.now();
  let result: MetricsSnapshotResult;
  try {
    result = await runMetricsSnapshot(db, day, new Date());
  } catch (error) {
    submitCount(ctx, env, req, 'aeci.metrics_snapshot.run', 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.metrics_snapshot.crashed',
      source: 'metrics-snapshot-cron',
      day,
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'metrics-snapshot',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }

  const written = result.metrics.filter((m) => m.status === 'written').length;
  const failed = result.metrics.filter((m) => m.status === 'failed');

  // One metrics request and one logs request for the primary pass, never one per
  // snapshot metric (AECI-1112). Flushed here, before the re-check, so a cut-short
  // invocation still keeps the primary pass's telemetry.
  const durationMs = Date.now() - started;
  const metrics = batchedMetricSink(ctx, env, req);
  emitMetricsSnapshotMetrics(metrics.sink, result, durationMs);
  metrics.flush();
  logBatchToPosthog(ctx, env, req, [
    ...failed.map(
      (m): PosthogLogEvent => ({
        level: 'error',
        message: `aeci.metrics_snapshot.metric ${m.metric} status=failed`,
        source: 'metrics-snapshot-cron',
        day,
        metric: m.metric,
        reason: m.error,
      }),
    ),
    {
      level: failed.length > 0 ? 'warn' : 'info',
      message: `aeci.metrics_snapshot.captured day=${day} metrics_written=${written} metrics_failed=${failed.length}`,
      source: 'metrics-snapshot-cron',
      day,
      metrics_written: written,
      metrics_failed: failed.length,
    },
  ]);

  // ─── The trailing re-check (AECI-827 / ADR 0027) ──────────────────────────
  //
  // Deliberately LAST. The primary pass's stock metrics are unrecoverable if the
  // day is missed (§7.1); everything the re-check touches is recomputable from
  // `page_views` for 400 days. If the invocation is cut short, this is the half
  // that should be lost.
  //
  // `runMetricsSnapshotRecheck` never throws, but the catch is not decoration:
  // a pre-compute crash here must not cost the primary pass's per-metric record,
  // which is already computed and is the more valuable half of `detail`.
  const recheckStarted = Date.now();
  let recheck: MetricsRecheckResult;
  try {
    recheck = await runMetricsSnapshotRecheck(db, today, new Date(), {
      retentionDays: resolveRetentionWindows(env).page_views,
    });
  } catch (error) {
    recheck = {
      status: 'failed',
      corrections: [],
      refusals: [],
      uncoveredDays: [],
      metrics: [],
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const recheckMs = Date.now() - recheckStarted;
  const recheckMetrics = batchedMetricSink(ctx, env, req);
  emitMetricsRecheckMetrics(recheckMetrics.sink, recheck, recheckMs);
  recheckMetrics.flush();
  const recheckFailed = recheckFailureCount(recheck);
  const recheckKeysFailed = recheck.metrics.filter((m) => m.status === 'failed');
  if (recheckKeysFailed.length > 0) {
    // One line per failed key, as the primary pass logs its own (AECI-2326).
    // Before this, a failed re-check key turned the run red with its error
    // recorded nowhere but the `job_runs` row. Sent only when a key failed, so a
    // clean night still makes one batched log request.
    logBatchToPosthog(
      ctx,
      env,
      req,
      recheckKeysFailed.map(
        (m): PosthogLogEvent => ({
          level: 'error',
          message: `aeci.metrics_snapshot.recheck.metric ${m.metric} status=failed`,
          source: 'metrics-snapshot-cron',
          day,
          metric: m.metric,
          reason: m.error,
        }),
      ),
    );
  }
  logToPosthog(ctx, env, req, {
    // A refusal is loud but not a fault: `skipped` means the pass declined to
    // rewrite a permanent record on evidence it could not vouch for, and the
    // named repair is the audited backfill. Only a real failure is an `error`.
    level: recheckFailed > 0 ? 'error' : recheck.status === 'skipped' ? 'warn' : 'info',
    message:
      `aeci.metrics_snapshot.recheck status=${recheck.status} ` +
      `corrected=${recheck.corrections.length} refused=${recheck.refusals.length} ` +
      `failed_keys=${recheckKeysFailed.length}`,
    source: 'metrics-snapshot-cron',
    day,
    recheck_status: recheck.status,
    recheck_corrected: recheck.corrections.length,
    recheck_refused: recheck.refusals.length,
    recheck_uncovered: recheck.uncoveredDays.length,
    recheck_failed_keys: recheckKeysFailed.length,
    ...(recheck.reason ? { reason: recheck.reason } : {}),
  });

  // §7.2 (AECI-583). Any failed metric collapses `partial → failed`, in step with
  // the per-metric `outcome:failed` tag: the panel must not claim more success
  // than the metrics do for the same run.
  //
  // The re-check counts the same way, and that is a decision rather than an
  // oversight: a silently-broken correction pass is the exact defect class
  // AECI-827 exists to end, so it must not be able to hide behind a green tick.
  // A refusal (`status: 'skipped'`) is NOT a failure — it is the guard working —
  // and reaches the operator through the `warn` log and the emitted
  // `recheck.run{outcome:skipped}` count instead.
  //
  // A failed run names what failed and why in `reason` (AECI-2326), which the
  // failure email shows. Without it the email said "failed without a reason".
  const reason = snapshotFailureReason(result.metrics, recheck);
  return {
    outcome: failed.length === 0 && recheckFailed === 0 ? 'ok' : 'failed',
    detail: {
      job: 'metrics-snapshot',
      day,
      durationMs,
      written,
      failed: failed.length,
      metrics: result.metrics,
      recheck: summarizeRecheck(recheck),
      ...(reason ? { reason } : {}),
    },
  };
}

/**
 * The daily per-vendor snapshot (AECI-1210, `DATABASE_SCHEMA.md` §9.12): one
 * `vendor_activity_daily` row per activated vendor for the prior UTC day.
 *
 * Everything load-bearing lives in `./lib/vendor-snapshot`; this is the shell that
 * supplies the clock and the PostHog sink. `aeci.vendor_snapshot.run` is emitted on
 * every run, `outcome:ok` or `outcome:failed`, so it doubles as the cron-liveness
 * heartbeat.
 *
 * A crash rethrows, like the attestation sweep and unlike the read-only gauges. The
 * job is queue-backed and its write is an idempotent `(day, vendor_id)` upsert, so a
 * queue retry after a transient D1 failure is exactly the recovery we want, and it
 * cannot double-count. `withJobRun` still records the run as `failed` first.
 */
async function runVendorSnapshotJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/vendor-snapshot');
  const now = new Date();
  const day = snapshotDayFor(now);
  const started = Date.now();

  try {
    const { db } = cronDb(env);
    const result = await runVendorSnapshot(db, now);
    const durationMs = Date.now() - started;
    submitCount(ctx, env, req, VENDOR_SNAPSHOT_RUN_METRIC, 1, ['trigger:cron', 'outcome:ok']);
    logToPosthog(ctx, env, req, {
      level: 'info',
      message: `aeci.vendor_snapshot.captured day=${result.day} vendors=${result.vendors}`,
      source: 'vendor-snapshot-cron',
      day: result.day,
      vendors: result.vendors,
    });
    return {
      outcome: 'ok',
      detail: { job: 'vendor-snapshot', day: result.day, vendors: result.vendors, durationMs },
    };
  } catch (error) {
    submitCount(ctx, env, req, VENDOR_SNAPSHOT_RUN_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.vendor_snapshot.crashed',
      source: 'vendor-snapshot-cron',
      day,
      reason: error instanceof Error ? error.message : String(error),
    });
    // Rethrow so the queue consumer retries. The upsert makes a retry safe.
    throw error;
  }
}

/**
 * The 15-minute sitemap rebuild (AECI-1505, `CACHE_STRATEGY.md` §5). The logic is
 * in `./lib/sitemap-rebuild`; this shell adds the heartbeat. `aeci.sitemap.rebuild.run`
 * is emitted on EVERY run, `outcome:ok`, `skipped` or `failed`, so it is the
 * liveness signal: most ticks find nothing dirty, and a `job_runs` row alone would
 * not page anyone. A throw is rethrown so the queue retries. Nothing was stored on
 * that path, so the previous build keeps serving.
 */
async function runSitemapRebuildJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/sitemap-rebuild');
  try {
    const report = await runSitemapRebuild(env, { db: cronDb(env).db });
    submitCount(ctx, env, req, SITEMAP_REBUILD_RUN_METRIC, 1, [
      'trigger:cron',
      `outcome:${report.outcome}`,
    ]);
    if (
      report.outcome === 'ok' &&
      report.detail?.job === 'sitemap-rebuild' &&
      'urlCount' in report.detail
    ) {
      logToPosthog(ctx, env, req, {
        level: 'info',
        message: `aeci.sitemap.rebuilt urls=${report.detail.urlCount}`,
        source: 'sitemap-rebuild-cron',
        url_count: report.detail.urlCount,
        bytes: report.detail.bytes,
        duration_ms: report.detail.durationMs,
      });
    }
    return report;
  } catch (error) {
    submitCount(ctx, env, req, SITEMAP_REBUILD_RUN_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.sitemap.rebuild_failed',
      source: 'sitemap-rebuild-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/** The heartbeat of the daily vendor claim nudge (AECI-1305), `outcome:ok|failed`. */
export const VENDOR_CLAIM_NUDGE_JOB_METRIC = 'aeci.vendor_claim_nudge.job';
const VENDOR_CLAIM_NUDGE_PATH = '/cron/vendor-claim-nudge';
const VENDOR_CLAIM_NUDGE_SOURCE = 'vendor-claim-nudge-cron';

/**
 * The daily vendor claim nudge (AECI-1305, `ACCOUNT_ONBOARDING_SPEC.md` §1.1). The logic
 * is in `./lib/vendor-claim-nudge`. This shell supplies the DB, forwards the preference
 * rows' audit entries post-commit, and emits the heartbeat. `aeci.vendor_claim_nudge.job`
 * fires on EVERY run, `outcome:ok` or `failed`, so it is the liveness signal: most runs
 * send nothing once the backlog has drained.
 *
 * Per-send failures are an `ok` run with the counts in `detail`. A crash (a D1 error) is
 * rethrown so the queue retries, like `sitemap_rebuild`. The ledger key makes that safe:
 * an email that already went out is a `duplicate` on the retry.
 *
 * **Production only (ruled 2026-10-29).** Every other tier returns `skipped` before it
 * reads anything. Staging would otherwise redirect up to 50 of these a day to the support
 * inbox, and would mint preference rows and tokens for accounts that get no email. The
 * heartbeat still fires as `ok`, so the job reads as alive on every tier.
 *
 * **Off until `VENDOR_CLAIM_NUDGE_ENABLED` is `"true"` (ruled 2026-10-31).** Production
 * holds it at `"false"` until Chris turns it on. Every gate in `docs/ACCOUNT_ONBOARDING_SPEC.md`
 * §1.1 has landed (AECI-1595). A
 * disabled run also returns `skipped` before it reads anything, with the same `ok` heartbeat.
 */
async function runVendorClaimNudgeJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest(VENDOR_CLAIM_NUDGE_PATH);
  if (!isProductionTier(env)) {
    submitCount(ctx, env, req, VENDOR_CLAIM_NUDGE_JOB_METRIC, 1, ['trigger:cron', 'outcome:ok']);
    return { outcome: 'skipped', detail: { job: 'vendor-claim-nudge', reason: 'not_production' } };
  }
  if (env.VENDOR_CLAIM_NUDGE_ENABLED !== 'true') {
    submitCount(ctx, env, req, VENDOR_CLAIM_NUDGE_JOB_METRIC, 1, ['trigger:cron', 'outcome:ok']);
    return { outcome: 'skipped', detail: { job: 'vendor-claim-nudge', reason: 'disabled' } };
  }
  const emailCtx = { env, executionCtx: ctx, req: { raw: req } };
  try {
    const result = await runVendorClaimNudgeSweep(emailCtx, cronDb(env).db);
    if (result.auditEntries.length > 0) {
      forwardAuditBatch(emailCtx, result.auditEntries, [], VENDOR_CLAIM_NUDGE_SOURCE);
    }
    submitCount(ctx, env, req, VENDOR_CLAIM_NUDGE_JOB_METRIC, 1, ['trigger:cron', 'outcome:ok']);
    logToPosthog(ctx, env, req, {
      level: result.emails.failed > 0 ? 'warn' : 'info',
      message: `aeci.vendor_claim_nudge candidates=${result.candidates} scanned=${result.scanned} sent=${result.emails.sent} duplicate=${result.emails.duplicate} failed=${result.emails.failed} skipped=${result.emails.skipped} suppressed=${result.emails.suppressed} paused=${result.emails.paused}`,
      source: VENDOR_CLAIM_NUDGE_SOURCE,
    });
    return {
      outcome: 'ok',
      detail: {
        job: 'vendor-claim-nudge',
        candidates: result.candidates,
        scanned: result.scanned,
        skipped: result.skipped,
        emails: result.emails,
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, VENDOR_CLAIM_NUDGE_JOB_METRIC, 1, [
      'trigger:cron',
      'outcome:failed',
    ]);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.vendor_claim_nudge.crashed',
      source: VENDOR_CLAIM_NUDGE_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * The nightly traffic classification writer (AECI-1345, `DATABASE_SCHEMA.md` §9.7,
 * `ADMIN_PANEL_SPEC.md` §13 D19 Phase 2): one `page_view_classifications` row per
 * `page_views` row of the prior UTC day, for the current classifier version.
 *
 * Everything load-bearing lives in `./lib/traffic-classification-writer`; this is
 * the shell that supplies the day, the clock and the PostHog sink. The day is the
 * one before the message's `enqueuedAt`, so a queue retry that lands after the next
 * midnight still writes the day the cron meant. `aeci.traffic_classify.run` is
 * emitted on every run, `outcome:ok` or `outcome:failed`, so it doubles as the
 * cron-liveness heartbeat. Its `trigger` tag is the message's, and the liveness
 * sweep counts only `trigger:cron`, so a manual run cannot hide a missed night.
 *
 * A BACKFILL message (`trafficClassify`, AECI-1444) names its day instead. The run
 * checks the range first (`backfillRefusal`). A refused message is `skipped` and
 * acked: no retry, and no cron-failure email. Otherwise it classifies
 * that ONE day and, while `day < through`, sends one message for the next day.
 * One day per invocation keeps each run the size the nightly run already carries,
 * and one message in flight keeps D1 load at one run at a time. The send comes
 * after the insert, so a failed send rethrows and the retry re-classifies the same
 * day (writing nothing) and sends again. The chain cannot skip a day.
 *
 * A crash rethrows, like `runVendorSnapshotJob`. The insert is
 * `ON CONFLICT DO NOTHING` per `(page_view_id, classifier_version)`, so a queue
 * retry completes a partial run without duplicating a row. `withJobRun` still
 * records the run as `failed` first.
 *
 * After classifying, the run rebuilds the per-product daily rollup
 * (`page_view_product_daily`, AECI-2262, `DATABASE_SCHEMA.md` §9.18): the 32 days
 * ending the classified day on the nightly run, the one day on a backfill. Each day
 * is its own idempotent batch, so a retry rebuilds the same days again. The nightly
 * rebuild waits a second before each day (AECI-2582): back to back, the 32 batches
 * spent D1's 10-second budget on a heavy day and the run died `D1 DB is overloaded`.
 */
async function runTrafficClassifyJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/traffic-classify');
  const now = new Date();
  const backfill = message?.trafficClassify;
  // A backfill is always an operator's run, whatever its body says.
  const tags = backfill
    ? ['trigger:manual', 'mode:backfill']
    : [`trigger:${message?.trigger ?? 'cron'}`];
  const enqueued = message?.enqueuedAt ? new Date(message.enqueuedAt) : now;
  const day = backfill
    ? backfill.day
    : classifyDayFor(Number.isNaN(enqueued.getTime()) ? now : enqueued);
  const queue = env.TRAFFIC_CLASSIFY_QUEUE;

  if (backfill) {
    const refusal =
      backfillRefusal(backfill, now) ??
      (backfill.day < backfill.through && !queue ? 'no_queue' : null);
    if (refusal) {
      submitCount(ctx, env, req, TRAFFIC_CLASSIFY_RUN_METRIC, 1, [...tags, 'outcome:skipped']);
      logToPosthog(ctx, env, req, {
        level: 'warn',
        message: `aeci.traffic_classify.backfill_refused reason=${refusal}`,
        source: 'traffic-classify-cron',
        reason: refusal,
        day: String(backfill.day),
        through: String(backfill.through),
      });
      return {
        outcome: 'skipped',
        detail: { job: 'traffic-classify', reason: `backfill_refused:${refusal}` },
      };
    }
  }
  const started = Date.now();

  try {
    const { db } = cronDb(env);
    const result = await classifyDay(db, day, now);
    // AECI-2262: the per-product rollup, built after the classes it stores. The nightly
    // run rebuilds the last 32 days, a backfill the one day it classified. Before the
    // next backfill send, so a failure retries this day.
    const rollup = backfill
      ? (await buildProductDailyDay(db, day, now), { from: day, through: day, days: 1 })
      : await rebuildRecentProductDaily(db, result.day, now);
    if (backfill && day < backfill.through && queue) {
      await queue.send({
        job: 'traffic_classify',
        trigger: 'manual',
        enqueuedAt: new Date().toISOString(),
        trafficClassify: { day: shiftDay(day, 1), through: backfill.through },
      });
    }
    const durationMs = Date.now() - started;
    submitCount(ctx, env, req, TRAFFIC_CLASSIFY_RUN_METRIC, 1, [...tags, 'outcome:ok']);
    logToPosthog(ctx, env, req, {
      level: 'info',
      message: `aeci.traffic_classify.stored day=${result.day} seen=${result.rowsSeen} written=${result.rowsWritten}`,
      source: 'traffic-classify-cron',
      day: result.day,
      classifierVersion: result.classifierVersion,
      rowsSeen: result.rowsSeen,
      rowsWritten: result.rowsWritten,
      ...(backfill ? { backfill: true, through: backfill.through } : {}),
    });
    return {
      outcome: 'ok',
      detail: {
        job: 'traffic-classify',
        day: result.day,
        durationMs,
        classifierVersion: result.classifierVersion,
        fingerprint: result.fingerprint,
        constants: classifierRunConstants(),
        rowsSeen: result.rowsSeen,
        rowsWritten: result.rowsWritten,
        countsByClass: result.countsByClass,
        evidenceIncomplete: result.evidenceIncomplete,
        swarmTruncated: result.swarmTruncated,
        productDailyRollup: rollup,
        ...(backfill ? { backfill: true as const, through: backfill.through } : {}),
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, TRAFFIC_CLASSIFY_RUN_METRIC, 1, [...tags, 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.traffic_classify.crashed',
      source: 'traffic-classify-cron',
      day,
      reason: error instanceof Error ? error.message : String(error),
      ...(backfill ? { backfill: true, through: backfill.through } : {}),
    });
    // Rethrow so the queue consumer retries. The per-version insert makes a retry safe,
    // and a backfill retry re-sends the next day the failed send did not.
    throw error;
  }
}

/**
 * The daily Stripe reconcile (AECI-1503, `STAGE_2_PAID_TIERS_SPEC.md` §7.6 point 2):
 * the backstop for a Stripe webhook that never arrived.
 *
 * Everything load-bearing lives in `./lib/stripe-reconcile`; this is the shell that
 * supplies the Stripe client, the senders and the PostHog sink.
 * `aeci.stripe.reconcile.run` is emitted on every run, `outcome:ok`, `failed` or
 * `skipped`, so it doubles as the cron-liveness heartbeat. `skipped` means
 * `STRIPE_SECRET_KEY` is unset: nothing is read or changed, and it does not page.
 *
 * A crash or a subscription that failed to sync rethrows, like the traffic
 * classifier, so the queue consumer retries. The sync converges on what Stripe says
 * now, so a retry changes only what still differs and cannot grant or end twice.
 * `withJobRun` still records the run as `failed` first.
 */
async function runStripeReconcileJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/stripe-reconcile');
  const tags = [`trigger:${message?.trigger ?? 'cron'}`];
  const started = Date.now();

  try {
    const { db } = cronDb(env);
    const result = await runStripeReconcile({ env, executionCtx: ctx, req: { raw: req } }, db, {
      stripe: stripeClientFromEnv(env),
      sendGranted: sendLicensesGrantedEmail,
      sendEnded: sendManagedEndedEmail,
      sendRenewalCancelled: sendRenewalCancelledEmail,
      sendAlert: sendStripeReconcileAlert,
    });
    if (result.outcome === 'skipped') {
      submitCount(ctx, env, req, STRIPE_RECONCILE_RUN_METRIC, 1, [...tags, 'outcome:skipped']);
      logToPosthog(ctx, env, req, {
        level: 'info',
        message: 'aeci.stripe.reconcile.skipped reason=stripe_unconfigured',
        source: STRIPE_RECONCILE_SOURCE,
      });
      return {
        outcome: 'skipped',
        detail: { job: 'stripe-reconcile', reason: 'stripe_unconfigured' },
      };
    }
    const { counts } = result;
    const durationMs = Date.now() - started;
    submitCount(ctx, env, req, STRIPE_RECONCILE_RUN_METRIC, 1, [...tags, 'outcome:ok']);
    logToPosthog(ctx, env, req, {
      // A change means a webhook was missed: loud enough to find in the logs.
      level: counts.changed > 0 || counts.truncated ? 'warn' : 'info',
      message: `aeci.stripe.reconcile listed=${counts.listed} synced=${counts.synced} changed=${counts.changed} alert=${result.alert ?? 'none'}`,
      source: STRIPE_RECONCILE_SOURCE,
      ...counts,
    });
    return {
      outcome: 'ok',
      detail: { job: 'stripe-reconcile', durationMs, ...counts, alert: result.alert },
    };
  } catch (error) {
    submitCount(ctx, env, req, STRIPE_RECONCILE_RUN_METRIC, 1, [...tags, 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.stripe.reconcile.crashed',
      source: STRIPE_RECONCILE_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    // Rethrow so the queue consumer retries. The sync converges, so a retry is safe.
    throw error;
  }
}

/**
 * The daily brand asset removal (AECI-1618, `STAGE_2_5_SPEC.md` §11). Everything
 * load-bearing lives in `./lib/brand-asset-removal`. `aeci.brand_assets.removal.run` fires
 * on every run, so it doubles as the liveness heartbeat. A run with a failed company
 * throws so the queue retries: its stamp is unset, and a retry finishes the work.
 */
async function runBrandAssetRemovalJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/brand-asset-removal');
  const tags = [`trigger:${message?.trigger ?? 'cron'}`];
  const started = Date.now();
  try {
    const { db } = cronDb(env);
    const counts = await runBrandAssetRemoval(db, {
      bucket: env.UPLOADS,
      now: new Date(),
      purgeQueue: env.CACHE_PURGE_QUEUE,
      syncOwnership: (vendorIds) =>
        enqueueOwnershipSync({ env, ctx, request: req }, vendorIds, 'admin_edit'),
      forwardAudits: (entries) =>
        logBatchToPosthog(
          ctx,
          env,
          req,
          entries.map((entry) => ({
            level: 'info' as const,
            message: `audit ${entry.action} ${entry.entityId ?? ''}`.trim(),
            source: BRAND_ASSET_REMOVAL_SOURCE,
            action: entry.action,
            entity_type: entry.entityType ?? undefined,
            entity_id: entry.entityId ?? undefined,
            ...auditVendorLogFields(entry),
          })),
        ),
    });
    if (counts.failed > 0) throw new Error(`brand asset removal failed for ${counts.failed}`);
    submitCount(ctx, env, req, BRAND_ASSET_REMOVAL_RUN_METRIC, 1, [...tags, 'outcome:ok']);
    logToPosthog(ctx, env, req, {
      level: 'info',
      message: `aeci.brand_assets.removal due=${counts.due} completed=${counts.completed} rows=${counts.rowsCleared} objects=${counts.objectsDeleted} raced=${counts.raced}`,
      source: BRAND_ASSET_REMOVAL_SOURCE,
      ...counts,
    });
    return {
      outcome: 'ok',
      detail: { job: 'brand-asset-removal', durationMs: Date.now() - started, ...counts },
    };
  } catch (error) {
    submitCount(ctx, env, req, BRAND_ASSET_REMOVAL_RUN_METRIC, 1, [...tags, 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.brand_assets.removal.crashed',
      source: BRAND_ASSET_REMOVAL_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    // Rethrow so the queue consumer retries. No stamp was written for a failed company.
    throw error;
  }
}

/**
 * The daily acceptance evidence removal (AECI-1636, `DATABASE_SCHEMA.md` §8.6d).
 * Everything load-bearing lives in `./lib/acceptance-evidence-removal`; this shell
 * supplies the DB, the audit forward and the PostHog sink.
 * `aeci.agreement.evidence_removal.run` fires on every run, so it doubles as the
 * liveness heartbeat. A crash rethrows so the queue retries: a committed batch is
 * not redone, because its rows no longer match the guard.
 */
async function runAcceptanceEvidenceRemovalJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/acceptance-evidence-removal');
  const tags = [`trigger:${message?.trigger ?? 'cron'}`];
  const started = Date.now();
  try {
    const { db } = cronDb(env);
    const result = await runAcceptanceEvidenceRemoval(db);
    // One audit row per batch, forwarded post-commit like every audit row (§26.5).
    if (result.auditEntries.length > 0) {
      forwardAuditBatch(
        { env, executionCtx: ctx, req: { raw: req } },
        result.auditEntries,
        [],
        ACCEPTANCE_EVIDENCE_REMOVAL_SOURCE,
      );
    }
    submitCount(ctx, env, req, ACCEPTANCE_EVIDENCE_REMOVAL_RUN_METRIC, 1, [...tags, 'outcome:ok']);
    logToPosthog(ctx, env, req, {
      level: result.truncated ? 'warn' : 'info',
      message: `aeci.agreement.evidence_removal removed=${result.removed} batches=${result.batches} truncated=${result.truncated}`,
      source: ACCEPTANCE_EVIDENCE_REMOVAL_SOURCE,
    });
    return {
      outcome: 'ok',
      detail: {
        job: 'acceptance-evidence-removal',
        durationMs: Date.now() - started,
        removed: result.removed,
        batches: result.batches,
        truncated: result.truncated,
        cutoff: result.cutoff,
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, ACCEPTANCE_EVIDENCE_REMOVAL_RUN_METRIC, 1, [
      ...tags,
      'outcome:failed',
    ]);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.agreement.evidence_removal.crashed',
      source: ACCEPTANCE_EVIDENCE_REMOVAL_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    // Rethrow so the queue consumer retries. A failed batch rolled back whole.
    throw error;
  }
}

/**
 * The 15-minute plan-change snapshot sweep (AECI-1621, ADR 0056). The logic lives in
 * `./lib/plan-snapshot-sweep`; this shell supplies the DB, the `UPLOADS` bucket, the
 * commit SHA and the PostHog sink. `aeci.plan_snapshot.run` fires on every run, so it
 * doubles as the liveness heartbeat. A row that fails is recorded on the row and
 * retried next run, so the run stays `ok`. A crash rethrows so the queue retries. No
 * `UPLOADS` binding is `skipped`: every deployed tier binds it.
 */
async function runPlanSnapshotJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/plan-snapshot');
  const tags = [`trigger:${message?.trigger ?? 'cron'}`];
  const started = Date.now();
  if (!env.UPLOADS) {
    submitCount(ctx, env, req, PLAN_SNAPSHOT_RUN_METRIC, 1, [...tags, 'outcome:skipped']);
    return { outcome: 'skipped', detail: { job: 'plan-snapshot', reason: 'no_bucket' } };
  }
  try {
    const { db } = cronDb(env);
    const result = await runPlanSnapshotSweep(db, env.UPLOADS, {
      now: new Date(),
      commitSha: env.COMMIT_SHA ?? 'unknown',
    });
    submitCount(ctx, env, req, PLAN_SNAPSHOT_RUN_METRIC, 1, [...tags, 'outcome:ok']);
    if (result.due > 0) {
      logToPosthog(ctx, env, req, {
        level: result.failed > 0 ? 'warn' : 'info',
        message: `aeci.plan_snapshot due=${result.due} written=${result.written} adopted=${result.adopted} failed=${result.failed}`,
        source: PLAN_SNAPSHOT_SOURCE,
      });
    }
    return {
      outcome: 'ok',
      detail: { job: 'plan-snapshot', durationMs: Date.now() - started, ...result },
    };
  } catch (error) {
    submitCount(ctx, env, req, PLAN_SNAPSHOT_RUN_METRIC, 1, [...tags, 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.plan_snapshot.crashed',
      source: PLAN_SNAPSHOT_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    // Rethrow so the queue consumer retries. Each row's stamp is guarded, so a retry
    // redoes only the rows still due.
    throw error;
  }
}

/**
 * The nightly acceptance chain export (AECI-1680, ADR 0057). The logic lives in
 * `./lib/acceptance-chain-export`; this shell supplies the DB, the `UPLOADS` bucket and
 * the PostHog sink. `aeci.acceptance_chain.run` fires on every run, so it doubles as the
 * liveness heartbeat. A failed DigiCert timestamp never fails the run (ruling 2A): each
 * one is logged as `aeci.acceptance_chain.timestamp_failed` and the run stays `ok`. A
 * crash rethrows so the queue retries; a retry adopts a file already in R2. No `UPLOADS`
 * binding is `skipped`: every deployed tier binds it.
 */
async function runAcceptanceChainJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/acceptance-chain');
  const tags = [`trigger:${message?.trigger ?? 'cron'}`];
  const started = Date.now();
  if (!env.UPLOADS) {
    submitCount(ctx, env, req, ACCEPTANCE_CHAIN_RUN_METRIC, 1, [...tags, 'outcome:skipped']);
    return { outcome: 'skipped', detail: { job: 'acceptance-chain', reason: 'no_bucket' } };
  }
  try {
    const { db } = cronDb(env);
    const result = await runAcceptanceChainExport(db, env.UPLOADS, { now: new Date() });
    // ONE warning per run, however many seqs failed. A DigiCert outage fails the night's
    // file and every backfilled one together; a log per seq would fan out up to ten
    // concurrent PostHog requests against the Worker's connection limit (AGENTS.md
    // "Release every fetch body… and batch fan-out").
    if (result.tsaFailures.length > 0) {
      logToPosthog(ctx, env, req, {
        level: 'warn',
        message: ACCEPTANCE_CHAIN_TSA_FAILED,
        source: ACCEPTANCE_CHAIN_SOURCE,
        reason: result.tsaFailures.map((f) => `seq=${f.seq} ${f.reason}`).join('; '),
      });
    }
    submitCount(ctx, env, req, ACCEPTANCE_CHAIN_RUN_METRIC, 1, [...tags, 'outcome:ok']);
    logToPosthog(ctx, env, req, {
      level: 'info',
      message: `aeci.acceptance_chain seq=${result.seq} entries=${result.entries} rows=${result.rows} adopted=${result.adopted} tsa=${result.tsa} backfilled=${result.backfilled}`,
      source: ACCEPTANCE_CHAIN_SOURCE,
    });
    const { tsaFailures, ...counts } = result;
    return {
      outcome: 'ok',
      detail: {
        job: 'acceptance-chain',
        durationMs: Date.now() - started,
        ...counts,
        tsaFailed: tsaFailures.length,
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, ACCEPTANCE_CHAIN_RUN_METRIC, 1, [...tags, 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.acceptance_chain.crashed',
      source: ACCEPTANCE_CHAIN_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    // Rethrow so the queue consumer retries. A file already in R2 is adopted, and the
    // ledger's seq primary key refuses a second row for one file.
    throw error;
  }
}

/**
 * The §7.4 retention prune (AECI-584 / Phase 8.3 P3.2).
 *
 * Everything load-bearing lives in `./lib/retention-prune`; this is the shell
 * that supplies `env`, the clock, the PostHog sink, and the §26.5 forward. Four
 * things about it are specific to a destructive job:
 *
 *   - **`runRetentionPrune` is allowed to throw.** Unlike the snapshot job (per
 *     metric best-effort) a D1 failure here must NOT be swallowed into a
 *     partial-success story: the batch is atomic, so a throw means nothing was
 *     deleted, and `outcome: 'failed'` is the honest record.
 *   - **The audit forward is post-commit and fire-and-forget** (§26.5). The row
 *     itself already committed inside the batch with the deletes; this is only
 *     the PostHog copy. `routes/*.ts` build their forwarder from a Hono
 *     `Context` — a cron has none, so it binds the synthetic request instead.
 *   - **A skip is loud.** `outcome: 'skipped'` with the missing days, an
 *     `error`-level log, and `aeci.retention.prune{outcome:skipped}` — the
 *     monitor that catches "the long memory stopped being written".
 *   - **The archive runs first** (AECI-1228, §7.4 rule 5). `archiveDueDays` copies
 *     due `page_views` days to the `PAGE_VIEWS_ARCHIVE` bucket, then the prune
 *     refuses any day the archive has not confirmed. An archive failure never
 *     stops the prune from running: the gate is what protects the data. The gate
 *     is on when the bucket is bound, and in production always, so a production
 *     deploy that lost the binding refuses to prune instead of pruning unarchived.
 *   - **A lost race replans, never fails** (AECI-1917). Count sentinels abort the batch
 *     when an overlapping run deleted the planned rows first. The library replans once
 *     (`runRetentionPruneWithReplan`), and a second loss is `skipped` with
 *     `reason: concurrent_run`, logged at warn.
 */
async function runRetentionPruneJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/retention-prune');
  const { db } = cronDb(env);
  const now = new Date();

  const windows = resolveRetentionWindows(env, (table, reason) => {
    // An override we refused. Loud, because the operator who set it believes a
    // different window is in force than the one about to run.
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.retention.invalid_window_override',
      source: 'retention-prune-cron',
      table,
      reason,
    });
  });

  const archive = await runPageViewsArchiveStep(env, ctx, req, db, now, windows.page_views);
  const archiveDetail = {
    status: archive.status,
    daysArchived: archive.daysArchived,
    failedDays: archive.failedDays,
    ...(archive.days.some((d) => d.status === 'failed')
      ? { reasons: archive.days.flatMap((d) => (d.status === 'failed' ? [d.reason] : [])) }
      : {}),
  };
  const archiveRequired = env.PAGE_VIEWS_ARCHIVE !== undefined || env.ENV === 'production';

  const started = Date.now();
  let result: Awaited<ReturnType<typeof runRetentionPrune>>;
  try {
    // AECI-1917: a plan that loses a race is replanned once; a second loss is `concurrent_run`.
    result = await runRetentionPruneWithReplan(db, now, windows, { archiveRequired });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    submitCount(ctx, env, req, RETENTION_RUN_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.retention.crashed',
      source: 'retention-prune-cron',
      reason,
    });
    return { outcome: 'failed', detail: { job: 'retention-prune', reason } };
  }

  const durationMs = Date.now() - started;
  emitRetentionPruneMetrics(metricSink(ctx, env, req), result, durationMs);

  if (result.status === 'skipped' && result.reason === 'concurrent_run') {
    // Another run deleted the planned rows first. Nothing is wrong with the data, so a
    // warning, not the gate skip's error.
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.retention.skipped reason=concurrent_run',
      source: 'retention-prune-cron',
      reason: result.reason,
    });
    return {
      outcome: 'skipped',
      detail: {
        job: 'retention-prune',
        reason: result.reason,
        tables: result.tables,
        archive: archiveDetail,
      },
    };
  }

  if (result.status === 'skipped') {
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: `aeci.retention.skipped reason=${result.reason} missing_days=${result.missingCount}`,
      source: 'retention-prune-cron',
      reason: result.reason,
      window_from: result.window.fromDay,
      window_to: result.window.toDay,
      missing_days: result.missingDays.join(','),
      missing_count: result.missingCount,
    });
    return {
      outcome: 'skipped',
      detail: {
        job: 'retention-prune',
        reason: result.reason,
        window: result.window,
        missingCount: result.missingCount,
        missingDays: result.missingDays,
        archive: archiveDetail,
      },
    };
  }

  const truncated = result.tables.filter((t) => t.truncated);
  logToPosthog(ctx, env, req, {
    level: truncated.length > 0 ? 'warn' : 'info',
    message: `aeci.retention.pruned rows_deleted=${result.rowsDeleted}`,
    source: 'retention-prune-cron',
    rows_deleted: result.rowsDeleted,
    tables: result.tables.map((t) => `${t.table}=${t.rowsDeleted}`).join(','),
    truncated: truncated.map((t) => t.table).join(','),
  });

  if (result.auditEntry) {
    const entry = result.auditEntry;
    const forward: AuditLogForwarder = (e) => {
      logToPosthog(ctx, env, req, {
        level: 'info',
        message: `audit ${e.action}`,
        source: 'audit_log',
        audit: e,
      });
    };
    ctx.waitUntil(forwardAuditLog(entry, forward));
  }

  return {
    outcome: 'ok',
    detail: {
      job: 'retention-prune',
      durationMs,
      rowsDeleted: result.rowsDeleted,
      tables: result.tables,
      archive: archiveDetail,
      ...(result.replanned ? { replanned: true } : {}),
    },
  };
}

/**
 * The legal retention prune (AECI-1638, ADR 0058). The logic lives in
 * `./lib/legal-retention-prune`; this shell supplies the DB, the clock, the PostHog sink
 * and the §26.5 forward, in the shape of {@link runRetentionPruneJob}.
 *
 *   - **Queued, unlike the 400-day prune.** The 03:00 tick enqueues it on
 *     `RECONCILE_QUEUE`. A retry is safe: each run is one atomic batch bounded by its
 *     cutoff, and its sentinels abort the batch when the state moved after planning.
 *   - **A lost race replans, never fails.** A sentinel abort means the state moved after
 *     planning: a concurrent run of this job (the queued run beside an inline fallback after
 *     an accepted but failed `queue.send`), or a hold, a reclaim or a license. The library
 *     replans once at once (`runLegalRetentionPruneWithReplan`), and a second loss is
 *     `skipped` with `reason: concurrent_run`. Neither throws, so a lost race never fails the
 *     `job_runs` row or sends `cron-job-failed-alert`.
 *   - **A crash rethrows** so the queue retries with a fresh plan.
 *   - **A global hold is a skip**, logged at warn. It is the operator's choice, not a fault.
 *   - **The hold reminder runs first** (`./lib/litigation-hold-reminder`): one email per
 *     hold open more than 90 days, at most every 30 days. It never throws, so it cannot
 *     stop the prune, and a queue retry the same day is a ledger `duplicate`.
 */
async function runLegalRetentionPruneJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/legal-retention-prune');
  const trigger = message?.trigger ?? 'cron';
  const started = Date.now();
  const now = new Date();
  let result: Awaited<ReturnType<typeof runLegalRetentionPruneWithReplan>>;
  let reminders: Awaited<ReturnType<typeof runLitigationHoldReminders>>;
  try {
    const { db } = cronDb(env);
    reminders = await runLitigationHoldReminders(
      { env, executionCtx: ctx, req: { raw: req } },
      db,
      now,
    );
    if (reminders.error) {
      logToPosthog(ctx, env, req, {
        level: 'warn',
        message: 'aeci.legal_retention.hold_reminder_failed',
        source: LEGAL_RETENTION_SOURCE,
        reason: reminders.error,
      });
    }
    // A plan that loses a race is replanned once; a second loss is `concurrent_run`.
    result = await runLegalRetentionPruneWithReplan(db, now);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    submitCount(ctx, env, req, LEGAL_RETENTION_RUN_METRIC, 1, [
      `trigger:${trigger}`,
      'outcome:failed',
    ]);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.legal_retention.crashed',
      source: LEGAL_RETENTION_SOURCE,
      reason,
    });
    // Rethrow so the queue consumer retries. The batch is atomic, so nothing was deleted.
    throw error;
  }

  const durationMs = Date.now() - started;
  emitLegalRetentionPruneMetrics(metricSink(ctx, env, req), result, durationMs, trigger);

  if (result.status === 'skipped') {
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: `aeci.legal_retention.skipped reason=${result.reason}`,
      source: LEGAL_RETENTION_SOURCE,
      reason: result.reason,
    });
    return {
      outcome: 'skipped',
      detail: {
        job: 'legal-retention-prune',
        reason: result.reason,
        vendorHolds: result.vendorHolds,
        tables: result.tables,
        reminders,
      },
    };
  }

  const truncated = result.tables.filter((t) => t.truncated);
  logToPosthog(ctx, env, req, {
    level: truncated.length > 0 ? 'warn' : 'info',
    message: `aeci.legal_retention.pruned rows_deleted=${result.rowsDeleted}`,
    source: LEGAL_RETENTION_SOURCE,
    rows_deleted: result.rowsDeleted,
    tables: result.tables.map((t) => `${t.table}=${t.rowsDeleted}`).join(','),
    truncated: truncated.map((t) => t.table).join(','),
    vendor_holds: result.vendorHolds,
  });

  if (result.auditEntry) {
    const forward: AuditLogForwarder = (e) => {
      logToPosthog(ctx, env, req, {
        level: 'info',
        message: `audit ${e.action}`,
        source: 'audit_log',
        audit: e,
      });
    };
    ctx.waitUntil(forwardAuditLog(result.auditEntry, forward));
  }

  return {
    outcome: 'ok',
    detail: {
      job: 'legal-retention-prune',
      durationMs,
      rowsDeleted: result.rowsDeleted,
      vendorHolds: result.vendorHolds,
      tables: result.tables,
      reminders,
      ...(result.replanned ? { replanned: true } : {}),
    },
  };
}

/**
 * The archive step of the retention job (AECI-1228). Never throws: a crash is
 * reported as a `failed` step and the prune still runs behind its gate.
 *
 * - No bucket off production: `skipped`, and the caller leaves the gate off.
 * - No bucket in production: `archive_unbound`, logged at error. The gate stays on.
 * - Otherwise `archiveDueDays`, with any failed day logged at error.
 */
async function runPageViewsArchiveStep(
  env: Env,
  ctx: ExecutionContext,
  req: Request,
  db: Db,
  now: Date,
  pageViewsWindowDays: number,
): Promise<ArchiveRunSummary> {
  const bucket = env.PAGE_VIEWS_ARCHIVE;
  let summary: ArchiveRunSummary;
  if (!bucket) {
    summary = {
      status: env.ENV === 'production' ? 'archive_unbound' : 'skipped',
      daysArchived: 0,
      failedDays: [],
      days: [],
    };
    if (summary.status === 'archive_unbound') {
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.pageviews.archive.unbound',
        source: 'retention-prune-cron',
      });
    }
  } else {
    const ageDays = resolveArchiveAgeDays(
      env.PAGE_VIEWS_ARCHIVE_AGE_DAYS,
      pageViewsWindowDays,
      (r) =>
        logToPosthog(ctx, env, req, {
          level: 'warn',
          message: 'aeci.pageviews.archive.invalid_age_override',
          source: 'retention-prune-cron',
          reason: r,
        }),
    );
    try {
      summary = await archiveDueDays(db, bucket, now, ageDays);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      summary = { status: 'failed', daysArchived: 0, failedDays: [], days: [] };
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.pageviews.archive.crashed',
        source: 'retention-prune-cron',
        reason,
      });
    }
    if (summary.failedDays.length > 0) {
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: `aeci.pageviews.archive.failed days=${summary.failedDays.length}`,
        source: 'retention-prune-cron',
        failed_days: summary.failedDays.join(','),
        reasons: summary.days
          .flatMap((d) => (d.status === 'failed' ? [`${d.day}:${d.reason}`] : []))
          .join(' | '),
      });
    }
  }
  emitArchiveMetrics(metricSink(ctx, env, req), summary);
  return summary;
}

/** Snapshot the pending-review moderation queue and emit its health gauges
 *  (AECI-206 / Phase 5.15): depth + oldest-pending age. Report-only — like the
 *  index-drift check it never mutates. Two cheap indexed reads, so it runs inline
 *  (no queue). */
async function runModerationQueueMetrics(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/moderation-queue');
  const { db } = cronDb(env);

  try {
    const [pendingRows, oldest] = await Promise.all([
      db.select({ value: count() }).from(reviews).where(eq(reviews.status, 'pending')),
      db.query.reviews.findFirst({
        columns: { createdAt: true },
        where: eq(reviews.status, 'pending'),
        orderBy: asc(reviews.createdAt),
      }),
    ]);
    const pendingCount = pendingRows[0]?.value ?? 0;
    // `created_at` is ISO-8601 TEXT under D1 — parse for the age math.
    const ageHours = oldestPendingAgeHours(
      pendingCount,
      oldest ? new Date(oldest.createdAt).getTime() : null,
      Date.now(),
    );
    emitModerationQueueMetrics(metricSink(ctx, env, req), {
      pendingCount,
      oldestPendingAgeHours: ageHours,
    });
    logToPosthog(ctx, env, req, {
      level: 'info',
      message: `aeci.moderation.queue depth=${pendingCount} oldest_age_hours=${ageHours.toFixed(2)}`,
      source: 'moderation-cron',
    });
    return {
      outcome: 'ok',
      detail: {
        job: 'moderation-snapshot',
        pendingCount,
        oldestPendingAgeHours: ageHours,
      },
    };
  } catch (error) {
    // Mirror the drift/stats crash path: log loudly, never throw (a failed cron
    // must not tear down the invocation).
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.moderation.queue.crashed',
      source: 'moderation-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'moderation-snapshot',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** Run the request→Linear reconciliation sweep (AECI-214 / Phase 6.7): retry
 *  `vendor_requests` stuck `open`/`linear_issue_id=null` and alert on persistent
 *  failures. The sweep's unexpected read failures propagate so the queue re-runs
 *  it (idempotent via `createLinearIssueForRequest`). */
async function runReconcileJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/reconcile');
  const { db } = cronDb(env);
  // No try/catch, deliberately: an unexpected read failure propagates so the queue
  // consumer `retry()`s. `withJobRun` records that throw as `outcome:'failed'` and
  // rethrows it, so the retry behaviour is unchanged and each attempt is its own
  // row (a successful retry supersedes by `started_at`).
  const alertCtx = { env, executionCtx: ctx, req: { raw: req } };
  const result = await runReconciliationSweep(alertCtx, db);
  // AECI-1008: the contest `REVIEW - ` issue backstop rides the same tick. Caught
  // rather than propagated: the request pass above has already done its work, and
  // a queue retry would re-run it for a failure that is not its own. The next tick
  // retries the contests anyway.
  let contests: Awaited<ReturnType<typeof runContestIssueReconciliation>> | { error: string };
  try {
    contests = await runContestIssueReconciliation(alertCtx, db);
  } catch (error) {
    contests = { error: error instanceof Error ? error.message : String(error) };
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.linear.reconcile: contest pass failed',
      source: 'reconcile',
      reason: contests.error,
    });
  }
  return { outcome: 'ok', detail: { job: 'request-reconcile', ...result, contests } };
}

/** Run the daily §23.1 data-quality suite (AECI-241 / Phase 7.6): the read-only
 *  checks → per-check gauge + job heartbeat/duration → email digest to
 *  `SUPPORT_EMAIL` when the tier's rule says a finding is worth reading
 *  (`shouldSendDataQualityDigest`). Report-only: no auto-remediation. The `algolia_index_drift` check
 *  reuses the AECI-140 count (`findAlgoliaIndexDrift`) when creds are present;
 *  otherwise it skips (local). The email transport is fail-open: a missing
 *  `RESEND_API_KEY`/recipients logs `outcome:skipped`, and the PostHog metrics are
 *  the delivery backstop. Errors per check are captured, not thrown (the suite is
 *  best-effort), so reaching the catch is a pre-run crash. */
/** The API's cached `CachedReads` entrypoint, when the runtime exposes the loopback. */
function cachedReadsLoopback(ctx: ExecutionContext) {
  return (
    ctx as {
      exports?: {
        CachedReads?: Fetcher & { purgeCache(o: { tags?: string[] }): Promise<unknown> };
      };
    }
  ).exports?.CachedReads;
}

async function runDataQualityJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/data-quality');
  const started = Date.now();
  const { db } = cronDb(env);

  // Reuse the AECI-140 drift count when Algolia creds are present (same posture as
  // runAlgoliaDrift); absent → the drift check skips rather than erroring. Shared
  // with `GET /api/admin/overview?recompute=1` (AECI-574) via `algolia-drift-deps`.
  const runDrift = createDriftRunner(env, db);

  let results: DataQualityCheckResult[];
  try {
    results = await runDataQualityChecks({
      db,
      now: new Date(),
      runDrift,
      unclaimedLogoReader: createUnclaimedLogoReader(env),
      // AECI-1651: the cron re-sends vendors whose review copy is stale, as `backfill`.
      reviewMirror: createReviewMirrorDriftDeps(env, (vendorIds) =>
        enqueueOwnershipSync({ env, ctx, request: req }, vendorIds, 'backfill'),
      ),
      browserEvidenceEnabled: browserEvidenceCaptureEnabled(env),
      searchConsolePullEnabled: searchConsolePullEnabled(env),
      outboundClicksEnabled: Boolean(env.OUTBOUND_CLICKS_INGEST_TOKEN),
      // AECI-2259: the API-cache drift sample, through the `CachedReads` loopback.
      ...(cachedReadsLoopback(ctx)
        ? { apiCacheDrift: apiCacheDriftDepsFrom(cachedReadsLoopback(ctx)!) }
        : {}),
    });
  } catch (error) {
    // The suite is itself best-effort, so a throw here is a pre-run crash (e.g. a
    // missing DB binding). Count the failure heartbeat + log; never rethrow.
    submitCount(ctx, env, req, DQ_JOB_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.data_quality.crashed',
      source: 'data-quality-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'data-quality',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }

  // Per-check gauge — always emitted (0 when clean) so a monitor can break down by
  // `check` tag and tell "clean" from "didn't run". An errored check emits -1.
  // Every check's gauge and log go out as ONE metrics request and ONE logs request,
  // never two per check (AECI-1112).
  const outcome = hasErrors(results) ? 'failed' : 'success';
  const durationMs = Date.now() - started;
  submitMetricsBatch(ctx, env, req, [
    ...results.map(
      (r): PosthogMetricPoint => ({
        kind: 'gauge',
        metric: DQ_CHECK_METRIC,
        value: r.error ? -1 : r.count,
        tags: [`check:${r.id}`, `severity:${r.severity}`],
      }),
    ),
    {
      kind: 'count',
      metric: DQ_JOB_METRIC,
      value: 1,
      tags: ['trigger:cron', `outcome:${outcome}`],
    },
    { kind: 'distribution', metric: DQ_DURATION_METRIC, value: durationMs, tags: ['trigger:cron'] },
  ]);
  logBatchToPosthog(
    ctx,
    env,
    req,
    results.map(
      (r): PosthogLogEvent => ({
        level: r.error ? 'error' : r.count > 0 ? 'warn' : 'info',
        message: `aeci.data_quality.check ${r.id} count=${r.count}${r.skipped ? ' (skipped)' : ''}`,
        source: 'data-quality-cron',
        check: r.id,
        count: r.count,
        ...(r.error ? { reason: r.error } : {}),
      }),
    ),
  );

  // Build + send the digest, but only when the tier's rule says a finding is worth
  // an email (production: error or warn; demo: error only; both: a failed check). A run that does not
  // qualify sends nothing and records `email: 'not_needed'`. Liveness is the job
  // heartbeat and `job_runs`, not the mail. Fail-open: a missing transport returns
  // 'skipped'.
  const tier = algoliaEnvFor(env);
  if (!shouldSendDataQualityDigest(results, tier)) {
    submitCount(ctx, env, req, DQ_EMAIL_METRIC, 1, ['outcome:not_needed']);
    return {
      outcome: outcome === 'failed' ? 'failed' : 'ok',
      detail: { job: 'data-quality', durationMs, checks: results, email: 'not_needed' },
    };
  }
  const digest = buildDataQualityDigest(results, {
    env: tier,
    generatedAt: new Date(),
  });
  const recipients = parseRecipients(env.SUPPORT_EMAIL);
  const telemetry = { env, executionCtx: ctx, req: { raw: req } };
  const emailOutcome = await sendEmail(
    env,
    {
      notification: 'digest-data-quality',
      from: env.DATA_QUALITY_EMAIL_FROM ?? '',
      to: recipients,
      subject: digest.subject,
      text: digest.text,
      html: digest.html,
    },
    fetch,
    console,
    telemetry,
  );
  submitCount(ctx, env, req, DQ_EMAIL_METRIC, 1, [`outcome:${emailOutcome}`]);
  // The shared email metric, tagged with the digest's registry id (AECI-1199).
  recordEmailSend(telemetry, emailOutcome, 'digest-data-quality');
  logToPosthog(ctx, env, req, {
    // `unknown` (the call threw) is as worth a look as `failed`.
    level: emailOutcome === 'failed' || emailOutcome === 'unknown' ? 'error' : 'info',
    message: `aeci.data_quality.email outcome=${emailOutcome} recipients=${recipients.length}: ${digest.subject}`,
    source: 'data-quality-cron',
  });

  // The whole result set, stored verbatim (§7.2). `DataQualityCheckResult` is
  // field-for-field `AdminDataQualityCheckSchema`, so §5.6 renders exactly what
  // the digest above reported — the round-trip is a parse, not an adapter. This
  // is what turns the checks from a daily email into a queryable history.
  // `outcome` reuses the same `hasErrors` expression as DQ_JOB_METRIC above.
  return {
    outcome: outcome === 'failed' ? 'failed' : 'ok',
    detail: { job: 'data-quality', durationMs, checks: results, email: emailOutcome },
  };
}

/**
 * The analytics digest's class fields for `job_runs.detail` (AECI-1346). Null
 * classes are recorded as null, never as zeros.
 */
function digestClassificationDetail(
  metrics: AnalyticsMetrics,
  envLabel: string,
  dayLabel: string,
): Pick<
  AnalyticsDigestSummary,
  'classifierVersion' | 'classViews' | 'classificationSeam' | 'classificationReadFailed'
> {
  const c = metrics.classification;
  if (!c) {
    return {
      classifierVersion: null,
      classViews: null,
      classificationSeam: null,
      classificationReadFailed: true,
    };
  }
  const summary = c.day.summary;
  const classified = summary.classifier_version !== null;
  return {
    classifierVersion: summary.classifier_version,
    classViews: classified
      ? {
          identified_automation: viewsOf(summary, 'identified_automation'),
          suspected_automation: viewsOf(summary, 'suspected_automation'),
          browser_with_human_evidence: viewsOf(summary, 'browser_with_human_evidence'),
          unresolved: viewsOf(summary, 'unresolved'),
        }
      : null,
    classificationSeam: {
      version: c.versionSeam,
      method: digestMethodSeams(envLabel, dayLabel).map((r) => ({
        at: r.at,
        arrivalsComparable: r.arrivalsComparable,
      })),
    },
    classificationReadFailed: false,
  };
}

/** The 24h column of the digest table, for `job_runs.detail` (AECI-2364). */
function summary24hDetail(s: DigestSummary): AnalyticsDigestSummary['summary24h'] {
  return {
    newProducts: s.counts?.newProducts[1] ?? null,
    listingRequests: s.counts?.listingRequests[1] ?? null,
    likelyPeople: s.classes?.likelyPeople.counts[1] ?? null,
    unclearVisitors: s.classes?.unclear.counts[1] ?? null,
    googleCrawls: s.counts?.googleCrawls[1] ?? null,
    newSignUps: s.counts?.newSignUps[1] ?? null,
    mailingListSignUps: s.counts?.mailingListSignUps[1] ?? null,
    freePlans: s.counts?.freePlans[1] ?? null,
    managedPlans: s.counts?.managedPlans[1] ?? null,
    vendorsEditing: s.counts?.vendorsEditing[1] ?? null,
  };
}

function viewsOf(summary: AdminClassificationSummary, cls: AdminTrafficClass): number {
  return summary.counts.find((x) => x.class === cls)?.views ?? 0;
}

/** Build + email the daily operator analytics digest (AECI-526): the prior *complete*
 *  UTC day's page views, top products, new + total users, and the live
 *  pending-moderation depth (with day-over-day deltas). Report-only reads: no audit
 *  row, no mutation. The Resend transport is fail-open: an absent `RESEND_API_KEY` /
 *  `EMAIL_FROM` / `SUPPORT_EMAIL` yields `outcome:skipped` (the expected
 *  local state), and the `aeci.analytics_digest.email` metric is the delivery
 *  signal. Queue-less (like `moderation`/`waf`), so it always runs inline. Never throws:
 *  a read/format crash is logged and counted `outcome:failed` (so the metric still
 *  fires as a liveness heartbeat), never rethrown: a failed cron must not tear down
 *  the invocation. */
async function runAnalyticsDigestJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/analytics-digest');
  try {
    const { db } = cronDb(env);
    const window = dailyWindows(new Date());

    // One read, D1 only. AECI-1460 removed the two PostHog reads (the `$pageview`
    // floor and the AECI-870 browser starts) with the residual they sat beside, so
    // this job makes no network call before the email send.
    const metrics = await collectAnalyticsMetrics(db, window);
    const digestOptions = {
      env: env.ENV ?? 'development',
      dayLabel: window.dayLabel,
      generatedAt: new Date(),
      // AECI-1579. Read here, not in the collector `/admin/overview` shares.
      unresolvedClients: await readDigestUnresolvedClients(db, window),
      // AECI-1644. The same population, summed across networks.
      unresolvedIdentities: await readDigestUnresolvedIdentities(db, window),
      // AECI-1647. The same population, grouped by each identity's main network.
      unresolvedNetworkGroups: await readDigestUnresolvedNetworkGroups(db, window),
      // AECI-2364. The table and the "Needs you" counts the email leads with.
      // Never throws: a part that fails is null and the email says so.
      summary: await collectDigestSummary(db, window.dayLabel),
      siteUrl: env.PUBLIC_SITE_URL,
    };

    const digest = buildAnalyticsDigest(metrics, digestOptions);
    // AECI-2365: the Unresolved-client alert's input, sent before the email so a
    // paused or failed send cannot lose it. PostHog alerts on it at the same 5%.
    for (const { list, value } of unresolvedTopShares(metrics, digestOptions)) {
      submitGauge(ctx, env, req, UNRESOLVED_TOP_SHARE_METRIC, value, [`list:${list}`]);
    }
    const recipients = parseRecipients(env.SUPPORT_EMAIL);
    const telemetry = { env, executionCtx: ctx, req: { raw: req } };
    const outcome = await sendEmail(
      env,
      {
        notification: 'digest-analytics',
        // Shares the transactional sender (`EMAIL_FROM`) — one verified Resend sender,
        // no separate `_FROM` var. Absent → `sendEmail` skips (fail-open).
        from: env.EMAIL_FROM ?? '',
        to: recipients,
        subject: digest.subject,
        text: digest.text,
        html: digest.html,
      },
      fetch,
      console,
      telemetry,
    );
    submitCount(ctx, env, req, ANALYTICS_EMAIL_METRIC, 1, [`outcome:${outcome}`]);
    recordEmailSend(telemetry, outcome, 'digest-analytics');
    logToPosthog(ctx, env, req, {
      level: outcome === 'failed' || outcome === 'unknown' ? 'error' : 'info',
      message: `aeci.analytics_digest.email outcome=${outcome} recipients=${recipients.length}: ${digest.subject}`,
      source: 'analytics-digest-cron',
    });
    // AECI-2532: on Mondays, the weekly digest after the daily. Its outcome rides this
    // row and never changes the daily's: a weekly that fails leaves the daily `ok`.
    const weekly = isWeeklyDigestDay(window.dayLabel)
      ? await sendWeeklyDigest(env, ctx, req, db, window.dayLabel, telemetry)
      : 'not_due';
    // 1:1 with `ANALYTICS_EMAIL_METRIC` above — no second opinion. On production
    // all three secrets are set, so a `skipped` row there is a real
    // misconfiguration the operator should see as not-ok; on local it is
    // the expected state.
    return {
      // A tier-policy `suppressed` (AECI-1198) or an operator's `paused` (AECI-1224) is
      // a deliberate no-send, so it records as `skipped`, not `failed`. An `unknown` send (it threw, so it may
      // or may not have gone) records as `failed`, so the operator checks the inbox.
      outcome:
        outcome === 'sent'
          ? 'ok'
          : outcome === 'failed' || outcome === 'unknown'
            ? 'failed'
            : 'skipped',
      detail: {
        job: 'analytics-digest',
        dayLabel: window.dayLabel,
        email: outcome,
        recipients: recipients.length,
        weekly,
        // A projection, not the whole `AnalyticsMetrics`: `botActivity` is every
        // crawler active in the day (unbounded) and the rendered digest is large
        // and re-derivable.
        metrics: {
          pageViewsHuman: metrics.pageViews.day,
          pageViewsBot: metrics.botPageViews.day,
          newUsers: metrics.newUsers.day,
          totalUsers: metrics.totalUsers,
          pendingModeration: metrics.pendingModeration,
          // AECI-683. Recorded so a leak that starts growing (or a pair rule that
          // starts over-reaching) is visible in `job_runs` history rather than
          // only in one morning's email.
          operatorLeakViews: metrics.operatorLeakViews,
          // AECI-1460. Whether the morning's tables were filtered by class.
          tablesUnclassified: metrics.tablesUnclassified,
          // AECI-1346. The classes the email led with, so the morning's figures
          // are reconstructible from `job_runs` without re-reading a day whose
          // classification may since have been re-evaluated.
          ...digestClassificationDetail(metrics, env.ENV ?? 'development', window.dayLabel),
          // AECI-1579. Counts only, so `job_runs` gains no client identifiers.
          unresolvedClients: unresolvedClientsDetail(metrics, digestOptions),
          // AECI-1644. Counts only, never a hash.
          unresolvedIdentities: unresolvedIdentitiesDetail(metrics, digestOptions),
          // AECI-1647. Counts only, never a hash or a network.
          unresolvedNetworkGroups: unresolvedNetworkGroupsDetail(metrics, digestOptions),
          // AECI-2364. The 24h column of the email's table.
          summary24h: summary24hDetail(digestOptions.summary),
        },
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, ANALYTICS_EMAIL_METRIC, 1, ['outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.analytics_digest.crashed',
      source: 'analytics-digest-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'analytics-digest',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Build and send the Monday weekly digest (AECI-2532) to `WEEKLY_DIGEST_TO`. Runs
 * inside the 05:00 analytics job, after the daily, so it needs no cron of its own.
 * Never throws: a read or build failure is logged and returned as `crashed`.
 */
async function sendWeeklyDigest(
  env: Env,
  ctx: ExecutionContext,
  req: Request,
  db: ReturnType<typeof cronDb>['db'],
  dayLabel: string,
  telemetry: Parameters<typeof recordEmailSend>[0],
): Promise<EmailOutcome | 'crashed'> {
  try {
    const digest = buildWeeklyDigest({
      env: env.ENV ?? 'development',
      dayLabel,
      summary: await collectDigestSummary(db, dayLabel, WEEKLY_WINDOWS),
      siteUrl: env.PUBLIC_SITE_URL,
    });
    const recipients = parseRecipients(env.WEEKLY_DIGEST_TO);
    const outcome = await sendEmail(
      env,
      {
        notification: 'digest-weekly',
        from: env.EMAIL_FROM ?? '',
        to: recipients,
        subject: digest.subject,
        text: digest.text,
        html: digest.html,
      },
      fetch,
      console,
      telemetry,
    );
    recordEmailSend(telemetry, outcome, 'digest-weekly');
    logToPosthog(ctx, env, req, {
      level: outcome === 'failed' || outcome === 'unknown' ? 'error' : 'info',
      message: `aeci.weekly_digest.email outcome=${outcome} recipients=${recipients.length}: ${digest.subject}`,
      source: 'analytics-digest-cron',
    });
    return outcome;
  } catch (error) {
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.weekly_digest.crashed',
      source: 'analytics-digest-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return 'crashed';
  }
}

/** Run the daily §7 attestation detector sweep (AECI-302): four detectors over the
 *  claim/attestation spine → vendor nudges + AECi ops alerts via Resend → an
 *  `audit_log` suppression ledger. The sweep owns its own fail-open behaviour (a
 *  Resend outage is an `outcome:failed` count, never a throw) and emits the
 *  per-detector gauge through the injected sink — including the zero case, which
 *  doubles as this job's cron-liveness signal. Only an
 *  unexpected read failure reaches the catch here; the queue then retries, which
 *  is safe because the ledger makes an already-delivered nudge idempotent.
 *
 *  First, the private-thread 2-year retention sweep (AECI-1536,
 *  `STAGE_2_ATTESTATIONS_SPEC.md` §15.10), so the digest never counts a thread the
 *  same run deletes. It rides this cron and queue rather than adding a trigger: the
 *  same domain, a daily cadence, and a retry that re-runs it is harmless (each page
 *  re-reads the cutoff). It needs no job key of its own, like the license lapse inside
 *  `entitlement_expiry`; its counts ride this job's `job_runs` detail. Isolated: its
 *  failure is an error log and `threadRetention.failed`, never a failed sweep. */
async function runAttestationNotifyJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/attestation-notify');
  const started = Date.now();
  const { db } = cronDb(env);
  const threadRetention = await runThreadRetentionStep(env, ctx, req, db);

  try {
    const result = await runAttestationNotifySweep(
      { env, executionCtx: ctx, req: { raw: req } },
      db,
      {
        metrics: metricSink(ctx, env, req),
      },
    );
    submitCount(ctx, env, req, NOTIFY_JOB_METRIC, 1, ['trigger:cron', 'outcome:success']);
    submitDistribution(ctx, env, req, NOTIFY_DURATION_METRIC, Date.now() - started, [
      'trigger:cron',
    ]);
    logToPosthog(ctx, env, req, {
      level: result.failed > 0 ? 'warn' : 'info',
      message: `aeci.attestation.notify found=${result.found} sent=${result.sent} portal_only=${result.portalOnly} suppressed=${result.suppressed} failed=${result.failed} skipped=${result.skipped} capped=${result.capped} digests=${result.digestsSent}`,
      source: 'attestation-notify-cron',
    });
    // §7.2 liveness (AECI-583). A run with per-send failures is `ok` with the counts
    // in `detail`, not `failed`: the sweep is fail-open by design, and a Resend hiccup
    // on one nudge is not a failed sweep. Only the catch below is a failure.
    return {
      outcome: 'ok',
      detail: {
        job: 'attestation-notify',
        found: result.found,
        sent: result.sent,
        suppressed: result.suppressed,
        failed: result.failed,
        skipped: result.skipped,
        capped: result.capped,
        portalOnly: result.portalOnly,
        digestsSent: result.digestsSent,
        threadRetention,
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, NOTIFY_JOB_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.attestation.notify.crashed',
      source: 'attestation-notify-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    // Rethrow so the queue consumer retries: unlike the read-only gauges, a sweep
    // that never ran means nudges nobody will ever be told about.
    throw error;
  }
}

/** The `threadRetention` block of the attestation-notify `job_runs` detail. */
type ThreadRetentionDetail =
  | Pick<ThreadRetentionResult, 'deleted' | 'pages' | 'truncated' | 'raced' | 'cutoff'>
  | { failed: string };

/** The retention pre-step of {@link runAttestationNotifyJob}. Never throws. */
async function runThreadRetentionStep(
  env: Env,
  ctx: ExecutionContext,
  req: Request,
  db: ReturnType<typeof cronDb>['db'],
): Promise<ThreadRetentionDetail> {
  try {
    const result = await runThreadRetentionSweep(db);
    // One summary row per committed page, forwarded post-commit like every audit row.
    if (result.auditEntries.length > 0) {
      forwardAuditBatch(
        { env, executionCtx: ctx, req: { raw: req } },
        result.auditEntries,
        [],
        THREAD_RETENTION_SOURCE,
      );
    }
    logToPosthog(ctx, env, req, {
      level: result.raced ? 'warn' : 'info',
      message: `aeci.thread.retention deleted=${result.deleted} pages=${result.pages} truncated=${result.truncated} raced=${result.raced}`,
      source: THREAD_RETENTION_SOURCE,
    });
    const { deleted, pages, truncated, raced, cutoff } = result;
    return { deleted, pages, truncated, raced, cutoff };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.thread.retention.crashed',
      source: THREAD_RETENTION_SOURCE,
      reason,
    });
    return { failed: reason };
  }
}

/**
 * Run the daily §7 entitlement term-expiry sweep (AECI-613): scan live
 * `licenses` with an end date inside the 45-day horizon (AECI-1356), warn the
 * vendor's seats and the operator once per billing account and end date, and stamp
 * `licenses.expiry_notice_sent_at`.
 *
 * First, the term-end lapse (AECI-1404, `lib/license-lapse.ts`): every term whose
 * end has passed ends in its own batch, before the warnings run. So a lapsed term is
 * never warned, and the lapse needs no cron or job key of its own. Last, the
 * license-grant sweep (AECI-1615, `lib/license-grant-sweep.ts`): pending grants past
 * their end expire, and their owners get the catch-up prompt and the 7-day reminder.
 *
 * The email senders are injected here — the §1.3 route-seam pattern — so the
 * modules never reach the Resend transport and their specs need no email
 * stubbing beyond these parameters.
 *
 * Fail-safe like the read-only gauges rather than rethrowing like the attestation
 * sweep. A warning delayed by one night costs a day of lead time on an offline
 * renewal that a human performs anyway. Retrying would re-send every notice whose
 * fence write is what failed, and replay a lapse against licenses it already ended.
 * So an unexpected error is an `outcome:failed` heartbeat and a `failed` `job_runs`
 * row, never a throw.
 */
async function runEntitlementExpiryJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/entitlement-expiry');
  const started = Date.now();

  try {
    const { db } = cronDb(env);
    const emailCtx = { env, executionCtx: ctx, req: { raw: req } };
    // AECI-1404: end passed terms FIRST, so a lapsed term is never warned. Its own
    // catch: a failed lapse still lets the warnings go out, and fails the run.
    let lapse: LapseResult | null = null;
    let lapseError: string | null = null;
    try {
      lapse = await runLicenseLapse(emailCtx, db, {
        metrics: metricSink(ctx, env, req),
        sendEnded: sendManagedEndedEmail,
      });
    } catch (error) {
      lapseError = error instanceof Error ? error.message : String(error);
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.license.lapse.crashed',
        source: 'entitlement-expiry-cron',
        reason: lapseError,
      });
    }
    const result = await runEntitlementExpirySweep(emailCtx, db, {
      metrics: metricSink(ctx, env, req),
      sendVendorEmail: sendEntitlementExpiringEmail,
      sendAdminEmail: sendEntitlementExpiringAdminEmail,
    });
    // AECI-1512: the unassigned-license reminder, after the notice. Its own catch, as
    // the lapse: a crash fails the run but never costs the notices above.
    let unassigned: UnassignedReminderResult | null = null;
    let unassignedError: string | null = null;
    try {
      unassigned = await runLicenseUnassignedReminderSweep(emailCtx, db);
    } catch (error) {
      unassignedError = error instanceof Error ? error.message : String(error);
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.license.unassigned_reminder.crashed',
        source: 'entitlement-expiry-cron',
        reason: unassignedError,
      });
    }
    // AECI-1615: the license-grant sweep (expire, catch-up, the 7-day reminder), last.
    // Its own catch, as the two steps above.
    let grants: LicenseGrantSweepResult | null = null;
    let grantsError: string | null = null;
    try {
      grants = await runLicenseGrantSweep(emailCtx, db);
    } catch (error) {
      grantsError = error instanceof Error ? error.message : String(error);
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.license_grant.sweep.crashed',
        source: 'entitlement-expiry-cron',
        reason: grantsError,
      });
    }
    const failed = lapseError !== null || unassignedError !== null || grantsError !== null;
    submitCount(ctx, env, req, EXPIRY_JOB_METRIC, 1, [
      'trigger:cron',
      failed ? 'outcome:failed' : 'outcome:ok',
    ]);
    submitDistribution(ctx, env, req, EXPIRY_DURATION_METRIC, Date.now() - started, [
      'trigger:cron',
    ]);
    logToPosthog(ctx, env, req, {
      level: result.batchFailures > 0 || (lapse?.batchFailures ?? 0) > 0 ? 'error' : 'info',
      message: `aeci.entitlement.expiry lapsed_terms=${lapse?.lapsedTerms ?? 0} lapsed_licenses=${lapse?.lapsedLicenses ?? 0} carried=${lapse?.carried ?? 0} lapse_batch_failures=${lapse?.batchFailures ?? 0} due=${result.due} suppressed=${result.suppressed} warned=${result.warned} capped=${result.capped} malformed=${result.malformed} batch_failures=${result.batchFailures} unassigned_due=${unassigned?.due ?? 0} unassigned_sent=${unassigned?.emails.sent ?? 0} grants_expired=${grants?.expired ?? 0} grant_reminders_sent=${grants?.reminder.sent ?? 0}`,
      source: 'entitlement-expiry-cron',
    });
    // A run with per-notice send failures is `ok` with the counts in `detail`, not
    // `failed` — the sweep is fail-open and a Resend hiccup on one address is not a
    // failed sweep. A `batchFailures` run IS still `ok` for the same reason: the
    // fence is retried tomorrow, and a rolled-back lapse term is re-scanned tomorrow.
    // A crashed lapse scan, a crashed unassigned reminder, a crashed grant sweep and the
    // catch below are failures.
    return {
      outcome: failed ? 'failed' : 'ok',
      detail: {
        job: 'entitlement-expiry',
        due: result.due,
        suppressed: result.suppressed,
        malformed: result.malformed,
        capped: result.capped,
        warned: result.warned,
        batchFailures: result.batchFailures,
        vendor: result.vendor,
        admin: result.admin,
        lapsed_terms: lapse?.lapsedTerms ?? 0,
        lapsed_licenses: lapse?.lapsedLicenses ?? 0,
        carried: lapse?.carried ?? 0,
        lapse_capped: lapse?.capped ?? 0,
        lapse_batch_failures: lapse?.batchFailures ?? 0,
        ...(lapse ? { lapse_email: lapse.emails } : {}),
        ...(lapseError ? { lapse_error: lapseError } : {}),
        unassigned_due: unassigned?.due ?? 0,
        unassigned_capped: unassigned?.capped ?? 0,
        unassigned_nothing_to_assign: unassigned?.nothingToAssign ?? 0,
        ...(unassigned ? { unassigned_emails: unassigned.emails } : {}),
        ...(unassignedError ? { unassigned_error: unassignedError } : {}),
        grants_expired: grants?.expired ?? 0,
        grants_raced: grants?.raced ?? 0,
        grants_batch_failures: grants?.batchFailures ?? 0,
        grants_capped: grants?.capped ?? 0,
        ...(grants
          ? { grant_pending_emails: grants.pending, grant_reminder_emails: grants.reminder }
          : {}),
        ...(grantsError ? { grants_error: grantsError } : {}),
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, EXPIRY_JOB_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.entitlement.expiry.crashed',
      source: 'entitlement-expiry-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'entitlement-expiry',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Claim-ticket staleness check (AECI-862 / `STAGE_1_PHASE_6_SPEC.md` §6.2). It
 * escalates a HUMAN-response problem rather than a system one.
 *
 * Everything load-bearing is in `./lib/claim-stale-check`; this is the shell that
 * supplies the clock, the DB and the PostHog sink. Two things specific to it:
 *
 *   - **A run that finds stale tickets is a SUCCESSFUL run.** `outcome:ok` means
 *     the check completed, not that the queue is clean. Only the catch below is a
 *     failure. Reading it the other way round would make the founder escalation
 *     look like an infrastructure alarm, which is exactly the conflation the
 *     separate recipient exists to avoid.
 *   - **A failed Linear read sends nothing and is still `ok`.** `failedReason` is
 *     carried into `job_runs.detail` so the §5.6 System screen can show it. The
 *     sweep must never guess: an unreadable board is not evidence that anyone is
 *     ignoring anything.
 */
async function runClaimStaleCheckJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/claim-stale-check');
  const started = Date.now();

  try {
    const { db } = cronDb(env);
    const result = await runClaimStaleCheck({ env, executionCtx: ctx, req: { raw: req } }, db);
    submitCount(ctx, env, req, CLAIM_STALE_JOB_METRIC, 1, ['trigger:cron', 'outcome:ok']);
    submitDistribution(ctx, env, req, CLAIM_STALE_DURATION_METRIC, Date.now() - started, [
      'trigger:cron',
    ]);
    logToPosthog(ctx, env, req, {
      level: result.stale > 0 ? 'warn' : 'info',
      message: `aeci.linear.claim_stale checked=${result.checked} stale=${result.stale} drifted=${result.drifted} alerted=${result.alerted}${
        result.failedReason ? ` read_failure=${result.failedReason}` : ''
      }`,
      source: 'claim-stale-check-cron',
    });
    return {
      outcome: 'ok',
      detail: {
        job: 'claim-stale-check',
        checked: result.checked,
        stale: result.stale,
        drifted: result.drifted,
        alerted: result.alerted,
        ...(result.failedReason ? { readFailure: result.failedReason } : {}),
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, CLAIM_STALE_JOB_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.linear.claim_stale.crashed',
      source: 'claim-stale-check-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'claim-stale-check',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Daily day-of legal notice (AECI-1870, `STAGE_1_SPEC.md` §27.4). Everything
 * load-bearing is in `./lib/legal-first-effective-notice`; this shell supplies the DB and
 * the PostHog sink. It only queues: the legal notice queue's consumer sends.
 *
 * A fan-out that did not finish is a `failed` run, so the failure alert reaches the
 * operator, and its marker stays unset, so the next 12:00 run queues it again inside the
 * 7-day window. A run with nothing to send is `ok`.
 */
async function runLegalFirstEffectiveNoticeJob(
  env: Env,
  ctx: ExecutionContext,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/legal-first-effective-notice');
  try {
    const { db } = cronDb(env);
    const result = await runLegalFirstEffectiveNotice({ env, ctx, request: req }, db);
    const failed = result.moments.filter((m) => m.outcome === 'failed');
    const outcome = failed.length > 0 ? 'failed' : 'ok';
    submitCount(ctx, env, req, LEGAL_FIRST_EFFECTIVE_RUN_METRIC, 1, [
      'trigger:cron',
      `outcome:${outcome}`,
    ]);
    logToPosthog(ctx, env, req, {
      level: failed.length > 0 ? 'error' : 'info',
      message: `aeci.legal_first_effective moments=${result.moments.length} failed=${failed.length} stale=${result.stale}`,
      source: LEGAL_FIRST_EFFECTIVE_SOURCE,
    });
    return {
      outcome,
      detail: {
        job: 'legal-first-effective-notice',
        moments: result.moments,
        stale: result.stale,
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, LEGAL_FIRST_EFFECTIVE_RUN_METRIC, 1, [
      'trigger:cron',
      'outcome:failed',
    ]);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.legal_first_effective.crashed',
      source: LEGAL_FIRST_EFFECTIVE_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'legal-first-effective-notice',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Daily protest reply reminder (AECI-1205 / `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §11b.12.10). Everything load-bearing is in `./lib/contest-protest-emails`; this
 * shell supplies the DB and the PostHog sink.
 *
 * Fail-safe like the entitlement sweep rather than rethrowing: a reminder delayed a
 * day still lands inside the 3-day window, and the ledger key stops a re-send. Per-seat
 * send failures are an `ok` run with the counts in `detail`. Only a crash is `failed`.
 */
async function runProtestReplyReminderJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/protest-reply-reminder');
  const started = Date.now();

  try {
    const { db } = cronDb(env);
    const result = await runProtestReplyReminderSweep(
      { env, executionCtx: ctx, req: { raw: req } },
      db,
    );
    submitCount(ctx, env, req, PROTEST_REMINDER_JOB_METRIC, 1, ['trigger:cron', 'outcome:ok']);
    submitGauge(ctx, env, req, PROTEST_REMINDER_DUE_METRIC, result.due, []);
    submitDistribution(ctx, env, req, PROTEST_REMINDER_DURATION_METRIC, Date.now() - started, [
      'trigger:cron',
    ]);
    logToPosthog(ctx, env, req, {
      level: result.emails.failed > 0 ? 'warn' : 'info',
      message: `aeci.contest.protest_reminder due=${result.due} capped=${result.capped} sent=${result.emails.sent} duplicate=${result.emails.duplicate} failed=${result.emails.failed} skipped=${result.emails.skipped} suppressed=${result.emails.suppressed}`,
      source: 'protest-reply-reminder-cron',
    });
    return {
      outcome: 'ok',
      detail: {
        job: 'protest-reply-reminder',
        due: result.due,
        capped: result.capped,
        emails: result.emails,
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, PROTEST_REMINDER_JOB_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.contest.protest_reminder.crashed',
      source: 'protest-reply-reminder-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'protest-reply-reminder',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Daily pending-confirmation expiry (AECI-1435 / ADR 0043). Everything load-bearing is
 * in `./lib/request-confirmations`; this shell supplies the DB and the PostHog sink.
 * Same shape as `runClaimOwnerFallbackJob`. A crash is a `failed` run.
 */
async function runRequestConfirmationExpiryJob(
  env: Env,
  ctx: ExecutionContext,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/request-confirmation-expiry');
  const started = Date.now();

  try {
    const { db } = cronDb(env);
    const result = await runRequestConfirmationExpiry(db);
    // AECI-2428: the same daily run prunes claim offers that led to no claim, 400 days
    // after they ended (the privacy policy's period). Its own batch and audit row.
    const offers = await runClaimOfferPrune(db);
    // The summary audit rows, forwarded post-commit like every audit row (§26.5).
    if (result.auditEntry) {
      forwardAuditBatch(
        { env, executionCtx: ctx, req: { raw: req } },
        [result.auditEntry],
        [],
        REQUEST_CONFIRMATION_EXPIRY_SOURCE,
      );
    }
    if (offers.auditEntry) {
      forwardAuditBatch(
        { env, executionCtx: ctx, req: { raw: req } },
        [offers.auditEntry],
        [],
        CLAIM_OFFER_PRUNE_SOURCE,
      );
    }
    submitCount(ctx, env, req, REQUEST_CONFIRMATION_EXPIRY_JOB_METRIC, 1, [
      'trigger:cron',
      'outcome:ok',
    ]);
    submitGauge(ctx, env, req, REQUEST_CONFIRMATION_EXPIRY_DELETED_METRIC, result.deleted, []);
    submitDistribution(
      ctx,
      env,
      req,
      REQUEST_CONFIRMATION_EXPIRY_DURATION_METRIC,
      Date.now() - started,
      ['trigger:cron'],
    );
    logToPosthog(ctx, env, req, {
      level: 'info',
      message: `aeci.request_confirmation.expiry deleted=${result.deleted} unconfirmed=${result.unconfirmed} capped=${result.capped} offers_pruned=${offers.deleted}`,
      source: REQUEST_CONFIRMATION_EXPIRY_SOURCE,
    });
    return {
      outcome: 'ok',
      detail: {
        job: 'request-confirmation-expiry',
        deleted: result.deleted,
        unconfirmed: result.unconfirmed,
        capped: result.capped,
        offersPruned: offers.deleted,
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, REQUEST_CONFIRMATION_EXPIRY_JOB_METRIC, 1, [
      'trigger:cron',
      'outcome:failed',
    ]);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.request_confirmation.expiry.crashed',
      source: REQUEST_CONFIRMATION_EXPIRY_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'request-confirmation-expiry',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Daily claim owner fallback (AECI-1368 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10).
 * Everything load-bearing is in `./lib/claim-owner-fallback`; this shell supplies the
 * DB and the PostHog sink. Same shape as `runProtestReplyReminderJob`: a crash is a
 * `failed` run, a failed digest send is an `ok` run with the outcome in `detail`.
 *
 * AECI-1513: the owner reminder (`./lib/claim-owner-reminder`) runs FIRST, in its own
 * catch, the way the license lapse runs before the expiry sweep. A crashed reminder
 * still lets the fallback run, and fails the run with `reminder_error` in `detail`.
 */
async function runClaimOwnerFallbackJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/claim-owner-fallback');
  const started = Date.now();

  try {
    const { db } = cronDb(env);
    const emailCtx = { env, executionCtx: ctx, req: { raw: req } };
    let reminder: ClaimOwnerReminderResult | null = null;
    let reminderError: string | null = null;
    try {
      reminder = await runClaimOwnerReviewReminderSweep(emailCtx, db);
    } catch (error) {
      reminderError = error instanceof Error ? error.message : String(error);
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.claim.owner_reminder.crashed',
        source: 'claim-owner-fallback-cron',
        reason: reminderError,
      });
    }
    const result = await runClaimOwnerFallback(emailCtx, db);
    submitCount(ctx, env, req, CLAIM_OWNER_FALLBACK_JOB_METRIC, 1, [
      'trigger:cron',
      reminderError ? 'outcome:failed' : 'outcome:ok',
    ]);
    submitGauge(ctx, env, req, CLAIM_OWNER_FALLBACK_MOVED_METRIC, result.moved, []);
    submitDistribution(ctx, env, req, CLAIM_OWNER_FALLBACK_DURATION_METRIC, Date.now() - started, [
      'trigger:cron',
    ]);
    logToPosthog(ctx, env, req, {
      level: result.alert === 'failed' || result.alert === 'unknown' ? 'warn' : 'info',
      message: `aeci.claim.owner_fallback reminder_due=${reminder?.due ?? 0} reminder_sent=${reminder?.emails.sent ?? 0} moved=${result.moved} capped=${result.capped} alert=${result.alert ?? 'none'}`,
      source: 'claim-owner-fallback-cron',
    });
    return {
      outcome: reminderError ? 'failed' : 'ok',
      detail: {
        job: 'claim-owner-fallback',
        moved: result.moved,
        capped: result.capped,
        alert: result.alert,
        reminder_due: reminder?.due ?? 0,
        reminder_capped: reminder?.capped ?? 0,
        ...(reminder ? { reminder_emails: reminder.emails } : {}),
        ...(reminderError ? { reminder_error: reminderError } : {}),
      },
    };
  } catch (error) {
    submitCount(ctx, env, req, CLAIM_OWNER_FALLBACK_JOB_METRIC, 1, [
      'trigger:cron',
      'outcome:failed',
    ]);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.claim.owner_fallback.crashed',
      source: 'claim-owner-fallback-cron',
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      outcome: 'failed',
      detail: {
        job: 'claim-owner-fallback',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Refresh `asn_registry` from PeeringDB (AECI-624 / §7.6) — the weekly job, and
 * the only one here whose output is *annotation* rather than measurement.
 *
 * Everything load-bearing is in `./lib/asn-registry`; this is the shell that
 * supplies the clock, `fetch`, and the PostHog sink. Two things are specific to
 * an annotation feed:
 *
 *   - **It never throws and never deletes.** An upstream outage returns
 *     `status: 'failed'` with the last good rows untouched, so the panel keeps
 *     annotating from a stale registry (visibly stale — §5.6 renders
 *     `fetched_at`) rather than losing the annotation entirely.
 *   - **`written === 0` on a healthy feed is not a failure.** A fresh environment
 *     with an empty `page_views` has nothing to intersect, so the honest outcome
 *     is `skipped`, not `ok` (which would claim a refresh happened) and not
 *     `failed` (nothing broke). The refresh result distinguishes the two by
 *     reporting `seen`.
 */
async function runAsnRegistryJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/asn-registry');
  const started = Date.now();

  let db: Db;
  try {
    db = cronDb(env).db;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    submitCount(ctx, env, req, ASN_REGISTRY_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.asn_registry.crashed',
      source: 'asn-registry-cron',
      reason,
    });
    return { outcome: 'failed', detail: { job: 'asn-registry', reason } };
  }

  const result = await refreshAsnRegistry(db, fetch, new Date(), {
    apiKey: env.PEERINGDB_API_KEY,
  });
  const durationMs = Date.now() - started;

  if (result.status === 'failed') {
    submitCount(ctx, env, req, ASN_REGISTRY_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: `aeci.asn_registry.failed reason=${result.reason ?? 'unknown'}`,
      source: 'asn-registry-cron',
      reason: result.reason,
      fetched: result.fetched,
      seen: result.seen,
    });
    return {
      outcome: 'failed',
      detail: { job: 'asn-registry', reason: result.reason ?? 'refresh failed' },
    };
  }

  // Nothing to classify — the expected state on a fresh env, and honestly a
  // non-run rather than a clean one.
  if (result.seen === 0) {
    submitCount(ctx, env, req, ASN_REGISTRY_METRIC, 1, ['trigger:cron', 'outcome:skipped']);
    return { outcome: 'skipped', detail: { job: 'asn-registry', reason: 'no page_views ASNs' } };
  }

  // Coverage is the number worth a gauge: it is what decides whether an
  // annotation exists for a given row, and it degrades silently as new ASNs
  // arrive between runs.
  submitGauge(ctx, env, req, ASN_REGISTRY_COVERAGE_METRIC, result.matched / result.seen, []);
  submitCount(ctx, env, req, ASN_REGISTRY_METRIC, 1, [
    'trigger:cron',
    `outcome:${result.failedChunks > 0 ? 'partial' : 'ok'}`,
  ]);
  logToPosthog(ctx, env, req, {
    level: result.failedChunks > 0 ? 'warn' : 'info',
    message: `aeci.asn_registry.refreshed fetched=${result.fetched} seen=${result.seen} matched=${result.matched} written=${result.written}`,
    source: 'asn-registry-cron',
    fetched: result.fetched,
    seen: result.seen,
    matched: result.matched,
    written: result.written,
    failed_chunks: result.failedChunks,
    ...(result.reason ? { reason: result.reason } : {}),
  });

  // A partial write collapses to `failed`, in step with every other job here:
  // the panel must not show a green tick for a run that dropped rows. The detail
  // carries `written` so "partial" is still recoverable from the row, and the
  // first chunk error as `reason`, which the failure email shows (AECI-2536).
  return {
    outcome: result.failedChunks > 0 ? 'failed' : 'ok',
    detail: {
      job: 'asn-registry',
      durationMs,
      fetched: result.fetched,
      seen: result.seen,
      matched: result.matched,
      written: result.written,
      failedChunks: result.failedChunks,
      ...(result.failedChunks > 0 && result.reason ? { reason: result.reason } : {}),
    },
  };
}

/**
 * The IndexNow housekeeping run, daily at 00:05 UTC (AECI-826 / §20.2, AECI-1136,
 * AECI-1476). Since AECI-1476 it expires stale `indexnow_queue` rows and reports
 * the buffer depth, and nothing else. **It never calls IndexNow.** The send is the
 * GitHub Actions runner's (`.github/workflows/indexnow-send.yml`, 00:20 UTC),
 * through `POST /api/internal/indexnow/batch` and `…/result`, because IndexNow
 * refuses the shared Cloudflare Worker egress IPs (ADR 0025's 2026-10-27
 * amendment).
 *
 * The decision tree lives in `lib/indexnow-drain.ts` and is unit-tested without a
 * controller; this wrapper is the `ctx`/`env`/metric plumbing plus the `job_runs`
 * outcome mapping. The job id stays `indexnow-drain` so the admin System screen,
 * the liveness registry and the heartbeat series keep their history.
 *
 * **`aeci.indexnow.drain` is emitted on EVERY path**, including the skipped one.
 * It is the cron-liveness heartbeat the external CI sweep reads, and an
 * always-emitted series is the only thing that makes its *absence* meaningful.
 * The runner has its own heartbeat, `aeci.indexnow.batch`, from the batch route.
 *
 * Metric outcome mapping (`drainMetricOutcome`):
 *   - `skipped` — no `INDEXNOW_KEY` / `PUBLIC_SITE_URL`. That is the correct
 *     posture on staging and demo, not a fault. The buffer is gated on the same
 *     pair, so nothing is accumulating unserved.
 *   - `failed` — a local fault: `PUBLIC_SITE_URL` is unparseable.
 *   - `ok` — the expiry and the counts ran.
 * `refused` no longer occurs here: a refusal is the result route's
 * `aeci.indexnow.submit{source:runner,outcome:failed}`.
 *
 * A thrown run (a D1 error) emits no heartbeat at all, because the count below runs
 * only after the housekeeping returns; the liveness sweep is what catches it.
 */
async function runIndexNowDrainJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/indexnow-drain');
  const result = await runIndexNowHousekeeping({
    db: cronDb(env).db,
    env,
    metrics: metricSink(ctx, env, req),
    log: (event) => logToPosthog(ctx, env, req, { ...event, source: 'indexnow-drain-cron' }),
  });

  const metricOutcome = drainMetricOutcome(result);
  submitCount(ctx, env, req, INDEXNOW_DRAIN_METRIC, 1, [
    'trigger:cron',
    `outcome:${metricOutcome}`,
  ]);
  submitGauge(ctx, env, req, INDEXNOW_PENDING_METRIC, result.pending, ['trigger:cron']);

  if (metricOutcome === 'skipped') {
    return { outcome: 'skipped', detail: { job: 'indexnow-drain', reason: 'no_creds' } };
  }
  if (metricOutcome === 'failed') {
    return {
      outcome: 'failed',
      detail: { job: 'indexnow-drain', reason: result.reason ?? 'failed' },
    };
  }
  return {
    outcome: 'ok',
    detail: {
      job: 'indexnow-drain',
      expired: result.expired,
      pending: result.pending,
      // AECI-1130: rows held back by the resend window. Part of `pending`.
      deferred: result.deferred,
    },
  };
}

/** What the cron-failure email says for a quota stop that is not ordinary. */
const QUOTA_ALERT_REASON = {
  quota_no_answer:
    'Google answered "quota reached" and inspected no page in this run. Either the day was already spent, or Google blocked the project. See docs/runbooks/alerts.md, the gsc-inspect section.',
  quota_repeated:
    'Google answered "quota reached" on two runs in a row. Google may have limited or blocked the project. See docs/runbooks/alerts.md, the gsc-inspect section.',
} as const;

/**
 * The daily Google URL Inspection run (AECI-1236 / §20.2). One CHUNK per call.
 *
 * `lib/gsc-inspect-job.ts` does the work; this wrapper owns the chain, the
 * metrics and the audit forward. A message with no `gscInspect` (the cron's, or
 * an operator's force-run) starts a run with the full budget; a chained one
 * continues with what the previous chunk left. With the queue bound, each chunk
 * re-sends the next one and returns, so no invocation outlives the 15-minute
 * consumer cap. Without it (local) the chunks run inline in a loop.
 *
 * Metric outcomes: `ok` (also when our own budget ended the run), `skipped` (no key / not
 * a public env), `quota` (Google said its limit is reached: routine) and `failed` (the
 * key was refused, the next chunk could not be enqueued, or a quota stop that is not
 * ordinary: a run with no answer at all, or a second run in a row). Google words a
 * blocked project the same way as a spent day (`lib/inspection-quota-halt.ts`). Only
 * `failed` sends the cron-failure email.
 */
async function runGscInspectJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/gsc-inspect');
  const trigger = message?.trigger ?? 'cron';
  const runId = message?.gscInspect?.runId ?? crypto.randomUUID();
  const startRemaining = message?.gscInspect?.remaining ?? GSC_INSPECT_RUN_BUDGET;
  const queue = env.GSC_INSPECT_QUEUE;
  const deps = {
    db: cronDb(env).db,
    serviceAccountJson: env.GSC_SA_KEY_JSON,
    indexNowKey: env.INDEXNOW_KEY,
    publicSiteUrl: env.PUBLIC_SITE_URL,
  };
  const { sink, flush } = batchedMetricSink(ctx, env, req);
  const forward: AuditLogForwarder = (e) => {
    logToPosthog(ctx, env, req, {
      level: 'info',
      message: `audit ${e.action}`,
      source: 'audit_log',
      audit: e,
    });
  };

  const totals = { inspected: 0, answered: 0, requests: 0, closed: 0, tagged: 0, errors: 0 };
  const answeredBefore = message?.gscInspect?.answered ?? 0;
  let remaining = startRemaining;
  // Ids that failed earlier in this run; later chunks skip them (`lib/gsc-inspect-job.ts`).
  let skipIds: readonly number[] = message?.gscInspect?.skipIds ?? [];
  let result: GscInspectChunkResult;
  for (;;) {
    result = await runGscInspectChunk(deps, remaining, skipIds);
    skipIds = [...skipIds, ...result.failedIds];
    totals.inspected += result.inspected;
    totals.answered += result.answered;
    totals.requests += result.requests;
    totals.closed += result.closed;
    totals.tagged += result.tagged;
    totals.errors += result.errors;
    if (result.auditEntry) ctx.waitUntil(forwardAuditLog(result.auditEntry, forward));
    if (result.next === null || queue) break;
    remaining = result.next;
  }

  let enqueueFailed = false;
  if (result.next !== null && queue) {
    try {
      await queue.send({
        job: 'gsc_inspect',
        trigger,
        enqueuedAt: new Date().toISOString(),
        gscInspect: {
          runId,
          remaining: result.next,
          skipIds: [...skipIds],
          answered: answeredBefore + totals.answered,
        },
      });
    } catch (error) {
      enqueueFailed = true;
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.gsc_inspect.chain_enqueue_failed',
        source: 'gsc-inspect-cron',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const quotaAlert =
    result.outcome === 'halted_quota'
      ? await quotaHaltAlert(deps.db, {
          job: 'gsc-inspect',
          runId,
          answered: answeredBefore + totals.answered,
        })
      : null;
  const metricOutcome =
    result.outcome === 'halted_auth' || enqueueFailed || quotaAlert !== null
      ? 'failed'
      : result.outcome === 'halted_quota'
        ? 'quota'
        : result.outcome;
  sink.count(GSC_INSPECT_RUN_METRIC, 1, [`trigger:${trigger}`, `outcome:${metricOutcome}`]);
  for (const [key, value] of [
    ['closed', totals.closed],
    ['tagged', totals.tagged],
    ['error', totals.errors],
  ] as const) {
    if (value > 0) sink.count(GSC_INSPECT_ROWS_METRIC, value, [`result:${key}`]);
  }
  flush();

  if (result.outcome === 'skipped') {
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: `aeci.gsc_inspect.skipped reason=${result.reason}`,
      source: 'gsc-inspect-cron',
    });
    return { outcome: 'skipped', detail: { job: 'gsc-inspect', reason: result.reason ?? '' } };
  }
  if (result.outcome !== 'ok') {
    logToPosthog(ctx, env, req, {
      level: metricOutcome === 'failed' ? 'error' : 'warn',
      message: `aeci.gsc_inspect.${result.outcome}`,
      source: 'gsc-inspect-cron',
      reason: quotaAlert ?? result.reason,
    });
  }
  if (result.budgetSpent) {
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.gsc_inspect.budget_reached',
      source: 'gsc-inspect-cron',
      reason: 'the rows left wait for the next run',
    });
  }
  return {
    outcome: metricOutcome === 'failed' ? 'failed' : 'ok',
    detail: {
      job: 'gsc-inspect',
      runId,
      remaining: startRemaining,
      next: enqueueFailed ? null : result.next,
      ...totals,
      ...(result.outcome === 'halted_quota'
        ? { halted: 'quota' as const }
        : result.outcome === 'halted_auth'
          ? { halted: 'auth' as const }
          : {}),
      ...(result.budgetSpent ? { budgetSpent: true } : {}),
      ...(quotaAlert !== null ? { reason: QUOTA_ALERT_REASON[quotaAlert] } : {}),
    },
  };
}

/** The host portion of a URL, or `undefined` if it's missing/unparseable. The
 *  WAF poll scopes its query to the env's own host so a shared zone isn't
 *  triple-counted across `env:` tags. */
function hostFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

/** Poll the zone's WAF firewall events for the previous clock hour and emit the
 *  `aeci.waf.ratelimit.blocked` count (AECI-262 / §15.1). Report-only and
 *  fail-safe like the moderation snapshot: a missing token/host or a Cloudflare
 *  error logs + no-ops, never throws (an observability outage can't tear down the
 *  cron). Queue-less (a single read-only HTTP call needs no retry — the next hour
 *  re-polls the next window). The query is scoped to this env's own host
 *  (`PUBLIC_SITE_URL`) because all envs share one Cloudflare zone, so an
 *  unscoped query would count the same zone-wide events under each `env:` tag. */
async function runWafMetricsJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest('/cron/waf-metrics');
  const host = hostFromUrl(env.PUBLIC_SITE_URL);
  const creds = { apiToken: env.CF_ANALYTICS_API_TOKEN, zoneId: env.CF_ZONE_ID };

  // Defensive no-op: the token is provisioned per env when ready (no CI gate),
  // and local legitimately lacks it. Mirrors the Algolia/email fail-safe.
  if (!creds.apiToken || !creds.zoneId || !host) {
    submitCount(ctx, env, req, WAF_POLL_METRIC, 1, ['trigger:cron', 'outcome:skipped_no_creds']);
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.waf.poll.skipped_no_creds',
      source: 'waf-metrics-cron',
    });
    return { outcome: 'skipped', detail: { job: 'waf-poll', reason: 'no_creds' } };
  }

  const window = { ...previousHourWindow(new Date()), host };
  const outcome = await fetchWafFirewallEvents(fetch, creds, window);
  if (!outcome.ok) {
    submitCount(ctx, env, req, WAF_POLL_METRIC, 1, ['trigger:cron', 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.waf.poll.failed',
      source: 'waf-metrics-cron',
      reason: outcome.message,
      host,
      window_start: window.startIso,
      window_end: window.endIso,
    });
    return { outcome: 'failed', detail: { job: 'waf-poll', reason: outcome.message } };
  }

  // One count per mitigation group (the always-emitted `outcome:ok` heartbeat
  // below carries cron-liveness even when the hour was quiet — no groups).
  emitWafEventMetrics(metricSink(ctx, env, req), outcome.groups);
  submitCount(ctx, env, req, WAF_POLL_METRIC, 1, ['trigger:cron', 'outcome:ok']);

  const events = outcome.groups.reduce((sum, g) => sum + g.count, 0);
  logToPosthog(ctx, env, req, {
    level: outcome.truncated ? 'warn' : 'info',
    message: `aeci.waf.poll host=${host} groups=${outcome.groups.length} events=${events}${
      outcome.truncated ? ' (truncated at the group limit — raise WAF_EVENTS_GROUP_LIMIT)' : ''
    }`,
    source: 'waf-metrics-cron',
    host,
    groups: outcome.groups.length,
    events,
    window_start: window.startIso,
    window_end: window.endIso,
    truncated: outcome.truncated,
  });

  // The group COUNT, not the group array: that is bounded only by
  // `WAF_EVENTS_GROUP_LIMIT`, and PostHog already carries the per-rule breakdown
  // (`aeci.waf.ratelimit.blocked`).
  return {
    outcome: 'ok',
    detail: {
      job: 'waf-poll',
      window: { startIso: window.startIso, endIso: window.endIso, host },
      groups: outcome.groups.length,
      events,
      truncated: outcome.truncated,
    },
  };
}

const LINK_CHECK_PATH = '/cron/link-check';
const LINK_CHECK_SOURCE = 'link-check-cron';

/** One `aeci.link_check.result` count per outcome that occurred in a chunk. */
function emitLinkCheckCounts(
  ctx: ExecutionContext,
  env: Env,
  counts: LinkOutcomeCounts,
  trigger: 'queue' | 'inline',
): void {
  const req = cronRequest(LINK_CHECK_PATH);
  for (const [outcome, n] of Object.entries(counts)) {
    if (n > 0) {
      submitCount(ctx, env, req, LINK_CHECK_RESULT_METRIC, n, [
        `outcome:${outcome}`,
        `trigger:${trigger}`,
      ]);
    }
  }
}

/**
 * The weekly outbound dead-link check (AECI-1060, `STAGE_2_5_SPEC.md` §4). The cron only
 * reads the public URLs and queues them; the `aeci-link-check-{env}` consumer checks them
 * (`lib/outbound-links.ts`). With no queue bound (local dev) each chunk runs inline.
 *
 * Production only (ruled 2026-12-07): any tier where `LINK_CHECK_ENABLED` is not `"true"`
 * returns `skipped` before it reads anything. A crash (a D1 read or a send that fails) is
 * rethrown; the job is queue-less, so next Tuesday is the retry, and the per-URL state
 * stays as the last run left it.
 */
async function runLinkCheckJob(env: Env, ctx: ExecutionContext): Promise<JobRunReport> {
  const req = cronRequest(LINK_CHECK_PATH);
  const heartbeat = (outcome: 'ok' | 'skipped' | 'failed'): void =>
    submitCount(ctx, env, req, LINK_CHECK_RUN_METRIC, 1, ['trigger:cron', `outcome:${outcome}`]);
  if (!linkCheckEnabled(env)) {
    heartbeat('skipped');
    return { outcome: 'skipped', detail: { job: 'link-check', reason: 'disabled' } };
  }
  const db = cronDb(env).db;
  const runId = `link-check-${new Date().toISOString()}`;
  const queue = env.LINK_CHECK_QUEUE;
  try {
    const result = await runLinkCheckEnqueue({
      db,
      runId,
      queue,
      consumeInline: async (message) => {
        const counts = await processLinkCheckMessage({ db, message });
        emitLinkCheckCounts(ctx, env, counts, 'inline');
      },
    });
    heartbeat('ok');
    logToPosthog(ctx, env, req, {
      level: 'info',
      message: `aeci.link_check.enqueued links=${result.links} urls=${result.urls} messages=${result.messages}`,
      source: LINK_CHECK_SOURCE,
    });
    return {
      outcome: 'ok',
      detail: { job: 'link-check', runId, ...result, inline: !queue },
    };
  } catch (error) {
    heartbeat('failed');
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.link_check.crashed',
      source: LINK_CHECK_SOURCE,
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * The `aeci-link-check-{env}` consumer (AECI-1060). One message is one chunk of URLs. A
 * URL that fails is a result. A D1 failure retries the message; after
 * `LINK_CHECK_MAX_RETRIES` it goes to the dead-letter queue. A body that is not a
 * link-check message is acked and logged, because a retry cannot fix it.
 */
async function consumeLinkCheckBatch(
  env: Env,
  ctx: ExecutionContext,
  messages: readonly Message<unknown>[],
): Promise<void> {
  const req = cronRequest(LINK_CHECK_PATH);
  for (const message of messages) {
    if (!isLinkCheckMessage(message.body)) {
      logToPosthog(ctx, env, req, {
        level: 'warn',
        message: 'aeci.link_check.bad_message',
        source: LINK_CHECK_SOURCE,
      });
      message.ack();
      continue;
    }
    try {
      const counts = await processLinkCheckMessage({
        db: cronDb(env).db,
        message: message.body,
      });
      emitLinkCheckCounts(ctx, env, counts, 'queue');
      message.ack();
    } catch (error) {
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.link_check.chunk_failed',
        source: LINK_CHECK_SOURCE,
        reason: error instanceof Error ? error.message : String(error),
        attempts: message.attempts,
      });
      message.retry();
    }
  }
}

/** Heartbeat for the weekly D1 query-cost report (AECI-2264). One count per run,
 *  tagged `outcome:ok|failed|skipped_no_creds`, so its absence on the liveness sweep
 *  means the job stopped. */
const D1_INSIGHTS_RUN_METRIC = 'aeci.d1_insights.run';
/** Read queries over the 5,000-rows-per-run budget this week. 0 on a clean week. */
const D1_INSIGHTS_OVER_BUDGET_METRIC = 'aeci.d1_insights.over_budget';
/** Total rows read on the env's database, tagged `week:current|previous`. */
const D1_INSIGHTS_ROWS_READ_METRIC = 'aeci.d1_insights.rows_read';
/** This week's rows read over last week's. Not emitted when last week read nothing. */
const D1_INSIGHTS_GROWTH_METRIC = 'aeci.d1_insights.rows_read_growth';
const D1_INSIGHTS_SOURCE = 'd1-insights-cron';

/** Read the last seven whole UTC days of D1 query statistics for this env's database
 *  and report query cost to PostHog (AECI-2264, `docs/OBSERVABILITY.md` "D1 query
 *  cost"). Report-only and fail-safe like the WAF poll: missing credentials or a
 *  Cloudflare error log and no-op, never throw. The two alerts read the
 *  `over_budget` and `rows_read_growth` gauges. */
async function runD1InsightsJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/d1-insights');
  // A hand-pushed message carries `trigger: 'manual'` (AECI-2402). The liveness sweep
  // counts every run, so the tag only tells a forced run from the Monday one.
  const trigger = `trigger:${message?.trigger ?? 'cron'}`;
  const creds = {
    apiToken: env.CF_ANALYTICS_API_TOKEN,
    accountId: env.CF_ACCOUNT_ID,
    databaseId: env.D1_INSIGHTS_DATABASE_ID,
  };
  if (!creds.apiToken || !creds.accountId || !creds.databaseId) {
    submitCount(ctx, env, req, D1_INSIGHTS_RUN_METRIC, 1, [trigger, 'outcome:skipped_no_creds']);
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.d1_insights.skipped_no_creds',
      source: D1_INSIGHTS_SOURCE,
    });
    return { outcome: 'skipped', detail: { job: 'd1-insights', reason: 'no_creds' } };
  }

  const window = previousWeekWindow(new Date());
  const outcome = await fetchD1Insights(fetch, creds, window);
  if (!outcome.ok) {
    submitCount(ctx, env, req, D1_INSIGHTS_RUN_METRIC, 1, [trigger, 'outcome:failed']);
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.d1_insights.failed',
      source: D1_INSIGHTS_SOURCE,
      reason: outcome.message,
      window_start: window.startIso,
      window_end: window.endIso,
    });
    return { outcome: 'failed', detail: { job: 'd1-insights', reason: outcome.message } };
  }

  const evaluation = evaluateD1Insights(outcome);
  const { sink, flush } = batchedMetricSink(ctx, env, req);
  sink.gauge(D1_INSIGHTS_OVER_BUDGET_METRIC, evaluation.overBudget.length, []);
  sink.gauge(D1_INSIGHTS_ROWS_READ_METRIC, outcome.rowsReadThisWeek, ['week:current']);
  sink.gauge(D1_INSIGHTS_ROWS_READ_METRIC, outcome.rowsReadLastWeek, ['week:previous']);
  if (evaluation.growth !== null) {
    sink.gauge(D1_INSIGHTS_GROWTH_METRIC, evaluation.growth, []);
  }
  sink.count(D1_INSIGHTS_RUN_METRIC, 1, [trigger, 'outcome:ok']);
  flush();

  // One log line per heavy query: the over-budget reads as warnings, then the top
  // readers by total rows as info, then the week's summary. One `logBatchToPosthog`
  // request for all of them: a Worker holds about six connections (AECI-666).
  const lines: Parameters<typeof logBatchToPosthog>[3] = [];
  for (const g of evaluation.overBudget) {
    lines.push({
      level: 'warn',
      message: `aeci.d1_insights.over_budget avg_rows_read=${Math.round(g.avgRowsRead)} runs=${g.runs}`,
      source: D1_INSIGHTS_SOURCE,
      budget_rows: D1_READ_BUDGET_ROWS,
      avg_rows_read: Math.round(g.avgRowsRead),
      runs: g.runs,
      rows_read: g.rowsRead,
      duration_ms: Math.round(g.durationMs),
      query: queryForLog(g.query),
    });
  }
  for (const g of outcome.queries.slice(0, D1_INSIGHTS_REPORT_TOP)) {
    lines.push({
      level: 'info',
      message: `aeci.d1_insights.top_query rows_read=${g.rowsRead} runs=${g.runs}`,
      source: D1_INSIGHTS_SOURCE,
      avg_rows_read: Math.round(g.avgRowsRead),
      runs: g.runs,
      rows_read: g.rowsRead,
      rows_written: g.rowsWritten,
      duration_ms: Math.round(g.durationMs),
      query: queryForLog(g.query),
    });
  }
  lines.push({
    level: evaluation.overBudget.length > 0 || evaluation.growthOverLimit ? 'warn' : 'info',
    message:
      `aeci.d1_insights.week rows_read=${outcome.rowsReadThisWeek} ` +
      `previous=${outcome.rowsReadLastWeek} over_budget=${evaluation.overBudget.length}`,
    source: D1_INSIGHTS_SOURCE,
    window_start: window.startIso,
    window_end: window.endIso,
    rows_read: outcome.rowsReadThisWeek,
    rows_read_previous: outcome.rowsReadLastWeek,
    read_queries: outcome.readQueriesThisWeek,
    growth: evaluation.growth,
    growth_limit: D1_WEEKLY_GROWTH_LIMIT,
    over_budget: evaluation.overBudget.length,
  });
  logBatchToPosthog(ctx, env, req, lines);

  return {
    outcome: 'ok',
    detail: {
      job: 'd1-insights',
      window: { startIso: window.startIso, endIso: window.endIso },
      rowsRead: outcome.rowsReadThisWeek,
      rowsReadPrevious: outcome.rowsReadLastWeek,
      overBudget: evaluation.overBudget.length,
      growth: evaluation.growth,
    },
  };
}

/** Marks a job that has no queue on purpose: it always runs inline (AECI-1423). */
const QUEUE_LESS = 'queue_less' as const;

/** The producer queue binding for a job. Three answers:
 *  - a `Queue`: the binding is present, so the cron enqueues.
 *  - `QUEUE_LESS`: the job has no queue in any env, by design. The reason is on its case.
 *  - `undefined`: a queue-backed job whose binding is absent. Expected on local dev,
 *    an error on a deployed tier. */
function queueForJob(
  env: Env,
  job: ScheduledJob,
): Queue<ScheduledJobMessage> | typeof QUEUE_LESS | undefined {
  switch (job) {
    case 'sync':
      return env.ALGOLIA_SYNC_QUEUE;
    case 'drift':
      return env.ALGOLIA_DRIFT_QUEUE;
    case 'stats':
      return env.STATS_QUEUE;
    case 'reconcile':
      return env.RECONCILE_QUEUE;
    case 'data_quality':
      return env.DATA_QUALITY_QUEUE;
    case 'attestation_notify':
      return env.ATTESTATION_NOTIFY_QUEUE;
    case 'vendor_snapshot':
      return env.VENDOR_SNAPSHOT_QUEUE;
    case 'traffic_classify':
      return env.TRAFFIC_CLASSIFY_QUEUE;
    case 'stripe_reconcile':
      return env.STRIPE_RECONCILE_QUEUE;
    case 'brand_asset_removal':
      return env.BRAND_ASSETS_QUEUE;
    case 'acceptance_evidence_removal':
      // AECI-1636: rides the brand assets queue, the `sitemap_rebuild` precedent. The
      // consumer dispatches on `message.job`, and nothing new is provisioned. A retry is
      // safe: the guarded UPDATE matches nothing it already changed.
      return env.BRAND_ASSETS_QUEUE;
    case 'sitemap_rebuild':
      // AECI-1505: rides the reconcile queue. The consumer dispatches on
      // `message.job`, so the two never mix, and nothing new is provisioned.
      return env.RECONCILE_QUEUE;
    case 'plan_snapshot':
      // AECI-1621: rides the reconcile queue, the `sitemap_rebuild` precedent. A retry is
      // safe: a written row is no longer due, and an object already in R2 is adopted.
      return env.RECONCILE_QUEUE;
    case 'acceptance_chain':
      // AECI-1680: rides the reconcile queue, the `plan_snapshot` precedent. A retry is
      // safe: a file already in R2 is adopted, never overwritten.
      return env.RECONCILE_QUEUE;
    case 'legal_retention':
      // AECI-1638: rides the reconcile queue, the `acceptance_chain` precedent. Destructive,
      // yet queued, unlike `retention` below: each run is one atomic batch bounded by its
      // cutoff, and its sentinels abort the batch when the state moved after planning. A
      // retry re-plans against the current state, so it cannot over-delete (ADR 0058).
      return env.RECONCILE_QUEUE;
    case 'vendor_claim_nudge':
      // AECI-1305: rides the attestation queue, the `sitemap_rebuild` precedent. The
      // consumer dispatches on `message.job`, and nothing new is provisioned.
      return env.ATTESTATION_NOTIFY_QUEUE;
    case 'moderation':
      // Queue-less by design: a cheap read-only gauge needs no retry/queue, so it
      // always runs inline (AECI-206). No `MODERATION_QUEUE` binding exists.
      return QUEUE_LESS;
    case 'waf':
      // Queue-less like `moderation` (AECI-262): a single read-only Cloudflare
      // GraphQL read needs no retry — the next hour re-polls the next window. No
      // `WAF_QUEUE` binding exists, so it always runs inline.
      return QUEUE_LESS;
    case 'analytics':
      // Queue-less like `moderation`/`waf` (AECI-526): a cheap read-only aggregation
      // + one fail-open email needs no retry — the next day re-runs. No
      // `ANALYTICS_QUEUE` binding exists, so it always runs inline.
      return QUEUE_LESS;
    case 'retention':
      // Queue-less, and for a stronger reason than the others (AECI-584): this
      // is the only DESTRUCTIVE job, and queue-native retries are precisely what
      // it must not have. A run that was skipped, truncated, or died mid-batch is
      // re-attempted tomorrow by the cron, from a re-probed cutoff — never
      // replayed against state it may already have changed. No `RETENTION_QUEUE`
      // binding exists. A run that overlaps another anyway (a duplicate fire, a
      // pushed message) is caught by the prune's count sentinels (AECI-1917).
      return QUEUE_LESS;
    case 'entitlement_expiry':
      // Queue-less like `moderation`/`waf`/`analytics` (AECI-613 / §7.1): one
      // indexed read over `licenses_ends_idx` (AECI-1356) plus a handful of
      // fail-open emails does not justify a new `aeci-entitlement-expiry-{env}`
      // queue, two `wrangler.jsonc` blocks per tier, and a `wrangler queues
      // create` step in `deploy.yml` / `promote-to-prod.yml`. A missed night is
      // re-attempted tomorrow, and the `expiry_notice_sent_at` fence makes that
      // re-run pick up exactly what this one missed. No `ENTITLEMENT_EXPIRY_QUEUE`
      // binding exists, so it always runs inline.
      //
      // Since AECI-1404 the job also WRITES: its lapse pre-step ends passed terms.
      // That is a second reason to stay queue-less, like `retention`: a queue retry
      // would replay the run against licenses it already ended and re-send the
      // `managed-ended` emails. The scan is the fence (an ended term is no longer
      // selected), so tomorrow's cron is the only retry. This diverges on purpose
      // from the usual "cron enqueues, consumer works" pattern.
      return QUEUE_LESS;
    case 'snapshot':
      // Queue-less like `moderation`/`waf`/`analytics` (AECI-581): every metric is
      // already isolated in its own try/catch, and a missed day is recoverable by
      // re-running `ops:backfill-metrics-daily` over that range — the same
      // idempotent `(day, metric)` upsert — so queue-native retries buy nothing.
      // No `SNAPSHOT_QUEUE` binding exists, so it always runs inline.
      return QUEUE_LESS;
    case 'asn_registry':
      // Queue-less like `waf` (AECI-624): one read-only GET plus an upsert that is
      // idempotent by ASN and never deletes, so a failed week costs nothing but
      // freshness and the next Monday converges. Provisioning a twelfth queue for
      // a job whose retry semantics are already "try again next week" would be
      // infrastructure for its own sake. No `ASN_REGISTRY_QUEUE` binding exists.
      return QUEUE_LESS;
    case 'indexnow_drain':
      // Queue-less **on purpose rather than for cost** (AECI-826). Every other
      // job here is queue-less because retries would buy nothing; this one is
      // queue-less because retries would be actively harmful. A queue retry
      // re-submits inside the same IndexNow rate-limit window, which is exactly
      // the burst that produced twenty-three consecutive 429s. The rows stay in
      // `indexnow_queue` on failure and tomorrow's run (daily since AECI-1136)
      // IS the backoff. No `INDEXNOW_DRAIN_QUEUE` binding exists, and adding one would
      // be a regression. Since AECI-1476 the cron only expires and counts; the
      // send is the GitHub Actions runner's, and the same rule holds there.
      return QUEUE_LESS;
    case 'claim_stale_check':
      // Queue-less like `moderation` / `waf` (AECI-862): one indexed read, one
      // batched Linear query and one fail-open email. A failed run costs at most
      // six hours of warning latency and the next tick re-derives everything from
      // `created_at`, so a retry buys nothing a re-run does not. No
      // `CLAIM_STALE_QUEUE` binding exists.
      return QUEUE_LESS;
    case 'protest_reply_reminder':
      // Queue-less like `entitlement_expiry` (AECI-1205): one indexed read and a
      // handful of fail-open emails. A missed day is caught by the next run inside the
      // 3-day window, and the ledger key stops a re-send. No
      // `PROTEST_REMINDER_QUEUE` binding exists.
      return QUEUE_LESS;
    case 'legal_first_effective_notice':
      // Queue-less like `protest_reply_reminder`, whose tick runs it (AECI-1870). The job
      // only reads `legal_versions` and queues the notice on LEGAL_NOTICE_QUEUE, whose
      // consumer sends, so the cron still only enqueues. A failed fan-out leaves the
      // marker unset and the next day's run queues it again inside the 7-day window; the
      // ledger key stops a second email. No queue binding of its own exists.
      return QUEUE_LESS;
    case 'claim_owner_fallback':
      // Queue-less like `protest_reply_reminder` (AECI-1368): one indexed read, one
      // batch and one fail-open digest. The guarded UPDATE is the fence, so a missed
      // day is moved by the next run. No `CLAIM_OWNER_FALLBACK_QUEUE` binding exists.
      return QUEUE_LESS;
    case 'request_confirmation_expiry':
      // Queue-less like `claim_owner_fallback` (AECI-1435): one indexed read and one
      // delete batch. A missed day is deleted by the next run, and automatic retries
      // are the last thing a destructive job should have. No queue binding exists.
      return QUEUE_LESS;
    case 'gsc_inspect':
      // Queue-backed AND self-chaining (AECI-1236): a run is about an hour of
      // Google calls and a consumer invocation is capped at 15 minutes, so each
      // message handles one chunk and re-sends the next one here.
      return env.GSC_INSPECT_QUEUE;
    case 'search_ingest':
      // AECI-820: rides the reconcile queue, the `sitemap_rebuild` precedent. The
      // consumer dispatches on `message.job`, so nothing new is provisioned. A retry
      // re-pulls and re-upserts, which is safe.
      return env.RECONCILE_QUEUE;
    case 'search_console_pages':
      // AECI-936: rides the reconcile queue beside `search_ingest`, and chains its
      // backfill chunks on it the way `gsc_inspect` chains on its own queue. A retry
      // re-pulls and re-upserts, and a day's ledger row commits last, so it is safe.
      return env.RECONCILE_QUEUE;
    case 'search_console_urls':
      // AECI-937: rides the reconcile queue beside `search_console_pages` and chains on
      // it. A retry skips every URL the failed attempt already stored.
      return env.RECONCILE_QUEUE;
    case 'd1_insights':
      // AECI-2402: rides the reconcile queue, the `sitemap_rebuild` precedent, so an
      // operator can run the report by hand. Pushing `{"job":"d1_insights"}` onto
      // `aeci-reconcile-{env}` runs the same code path as the Monday cron, tagged
      // `trigger:manual`. Nothing new is provisioned. A retry is harmless: the job only
      // reads, and a Cloudflare refusal logs and returns, so it never throws to retry.
      return env.RECONCILE_QUEUE;
    case 'link_check':
      // Queue-less (AECI-1060): the cron only reads the public URLs and `sendBatch`es
      // them onto its own `LINK_CHECK_QUEUE`, whose consumer does the checking with that
      // queue's retries. A retry of the read-and-send would queue the run twice. A
      // failed week leaves the stored results as they were, and next Tuesday re-runs.
      return QUEUE_LESS;
  }
}

/**
 * The weekly search ingest (AECI-820, AECI-821, `ADMIN_PANEL_SPEC.md` §5.24.10).
 * Two lanes in one run: Google (`lib/search-ingest.ts`), then Bing
 * (`lib/search-ingest-bing.ts`).
 *
 * The lanes are independent. Neither reads the other's result, each has its own
 * heartbeat point (`engine:google`, `engine:bing`) and its own outcome in `detail`,
 * and each runs whatever the other did. Neither throws on an engine failure. A D1
 * failure is the one throw: the other lane still runs, both heartbeats fire, and
 * then the first error propagates, so the queue retries. The retry is safe because
 * every write is an upsert.
 *
 * Heartbeat outcomes on `aeci.search_ingest.run`: `ok`, `partial` (at least one
 * call failed and the rest wrote), `skipped`, and `failed` (the engine refused the
 * credential, or a D1 write threw). The Bing lane adds `throttled`: every failed
 * call was a `ThrottleUser` or `ThrottleHost`, which is routine. Google skips with
 * no `GSC_SA_KEY_JSON` or off a public env. Bing skips with no `BWT_API_KEY`, no
 * `BWT_SITE_URL`, or a site URL that is not the `www.` site.
 *
 * The run's `job_runs` outcome is `failed` when either lane failed, and
 * `detail.reason` names the lane, so the cron-failure email says which. It is
 * `skipped` only when both lanes skipped, and `ok` otherwise.
 */
async function runSearchIngestJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/search-ingest');
  const trigger = message?.trigger ?? 'cron';
  const db = cronDb(env).db;
  const heartbeat = (engine: 'google' | 'bing', outcome: string) =>
    submitCount(ctx, env, req, SEARCH_INGEST_RUN_METRIC, 1, [
      `trigger:${trigger}`,
      `engine:${engine}`,
      `outcome:${outcome}`,
    ]);
  const crashed = (engine: 'google' | 'bing', error: unknown) => {
    // A D1 failure. The heartbeat still fires, so the liveness sweep sees the run.
    heartbeat(engine, 'failed');
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.search_ingest.crashed',
      source: 'search-ingest-cron',
      reason: `${engine}: ${error instanceof Error ? error.message : String(error)}`,
    });
  };
  let thrown: unknown;

  // Google lane.
  let google: Awaited<ReturnType<typeof runGoogleSearchIngest>> | undefined;
  try {
    google = await runGoogleSearchIngest({
      db,
      serviceAccountJson: env.GSC_SA_KEY_JSON,
      indexNowKey: env.INDEXNOW_KEY,
      publicSiteUrl: env.PUBLIC_SITE_URL,
    });
  } catch (error) {
    crashed('google', error);
    thrown = error;
  }
  if (google) {
    const metricOutcome =
      google.outcome === 'ok' && searchIngestHadFailures(google) ? 'partial' : google.outcome;
    heartbeat('google', metricOutcome);
    if (metricOutcome !== 'ok') {
      const failedCalls = Object.entries(google.calls)
        .filter(([, c]) => c.outcome !== 'ok')
        .map(([name, c]) => `${name}=${c.outcome}`)
        .join(' ');
      // A key can fail under a call that succeeded (the catalog URL read), so the
      // failed keys are named too.
      const failedKeys = searchIngestFailedKeys(google);
      logToPosthog(ctx, env, req, {
        level: metricOutcome === 'failed' ? 'error' : 'warn',
        message: `aeci.search_ingest.${metricOutcome}`,
        source: 'search-ingest-cron',
        reason: [
          google.reason,
          failedCalls,
          failedKeys.length > 0 ? `failed_keys=${failedKeys.join(',')}` : '',
        ]
          .filter(Boolean)
          .join(' '),
      });
    }
  }

  // Bing lane. Runs whatever the Google lane did.
  let bing: Awaited<ReturnType<typeof runBingSearchIngest>> | undefined;
  try {
    bing = await runBingSearchIngest({
      db,
      apiKey: env.BWT_API_KEY,
      siteUrl: env.BWT_SITE_URL,
    });
  } catch (error) {
    crashed('bing', error);
    thrown ??= error;
  }
  if (bing) {
    const metricOutcome = bingHeartbeatOutcome(bing);
    heartbeat('bing', metricOutcome);
    if (metricOutcome !== 'ok') {
      // The messages are the transport's own vocabulary. None holds the key.
      const failedCalls = Object.entries(bing.calls)
        .filter(([, c]) => c.outcome !== 'ok')
        .map(([name, c]) => `${name}=${c.message ?? c.outcome}`)
        .join(' ');
      logToPosthog(ctx, env, req, {
        level: metricOutcome === 'failed' ? 'error' : metricOutcome === 'partial' ? 'warn' : 'info',
        message: `aeci.search_ingest.bing.${metricOutcome}`,
        source: 'search-ingest-cron',
        reason: [bing.reason, failedCalls].filter(Boolean).join(' '),
      });
    }
  }

  if (thrown !== undefined || !google || !bing) throw thrown;
  const failedLanes = [
    google.outcome === 'failed' ? `google: ${google.reason ?? 'failed'}` : null,
    bing.outcome === 'failed' ? `bing: ${bing.reason ?? 'failed'}` : null,
  ].filter((r): r is string => r !== null);
  const outcome =
    failedLanes.length > 0
      ? 'failed'
      : google.outcome === 'skipped' && bing.outcome === 'skipped'
        ? 'skipped'
        : 'ok';
  return {
    outcome,
    detail: {
      job: 'search-ingest',
      ...(failedLanes.length > 0 ? { reason: failedLanes.join('; ') } : {}),
      google,
      bing,
    },
  };
}

const SEARCH_CONSOLE_PAGES_SOURCE = 'search-console-pages-cron';

/**
 * The Sunday 22:00 tick (AECI-820, AECI-936, AECI-937). It starts three jobs on the
 * reconcile queue with ONE `sendBatch`: the site-level `search_ingest`, the per-page
 * `search_console_pages` and the URL Inspection sweep `search_console_urls`. If the
 * send fails, each logs its enqueue failure and runs inline, in order. With no binding,
 * each takes `enqueueOrRun`'s inline path. Each inline run sits in its own `try`, so one
 * job's fault never drops another's run. The first fault is rethrown at the end.
 */
async function enqueueSearchIngestTick(env: Env, ctx: ExecutionContext): Promise<void> {
  const jobs = ['search_ingest', 'search_console_pages', 'search_console_urls'] as const;
  const queue = env.RECONCILE_QUEUE;
  let run = (job: ScheduledJob) => enqueueOrRun(env, ctx, job);
  if (queue) {
    const enqueuedAt = new Date().toISOString();
    try {
      await queue.sendBatch(
        jobs.map((job) => ({ body: { job, trigger: 'cron' as const, enqueuedAt } })),
      );
      return;
    } catch (error) {
      for (const job of jobs) {
        const log = enqueueFailureLog(job);
        logToPosthog(ctx, env, cronRequest(log.path), {
          level: 'error',
          message: log.message,
          source: log.source,
          reason: errorReason(error),
        });
      }
      run = (job) => runScheduledJob(env, ctx, job);
    }
  }
  const errors: unknown[] = [];
  for (const job of jobs) {
    try {
      await run(job);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}

/**
 * The per-page Search Analytics pull and its backfill (AECI-936,
 * `VENDOR_PERFORMANCE_SPEC.md` §6.1). `lib/search-console-pages.ts` does the work;
 * this wrapper owns the chain and the metrics, the `runGscInspectJob` pattern.
 *
 * A message with no `searchConsolePages` (the cron's, or an operator's force-run)
 * runs the weekly phase. If older days or windows are missing, it sends the first
 * backfill message, and each backfill message sends the next until the ledger has
 * nothing left, a chunk halts on a 429 or a refused key, or {@link SCP_MAX_CHAIN}
 * messages have run. With no queue bound (local) the chunks run inline, at most
 * {@link SCP_INLINE_MAX_CHUNKS}, and the rest waits for the next run.
 *
 * A message with `searchConsolePages.repull` is an operator re-pull
 * (`ops:search-console-repull`): phase `repull`, chained like the backfill, every
 * chained message carrying the same ranges.
 *
 * Heartbeat `aeci.search_console_pages.run`, one point per chunk, tagged `trigger`,
 * `engine:google`, `phase` and `outcome`: `ok`, `partial` (a call failed, Google
 * emptied a day that holds rows, or the weekly budget left a day behind),
 * `skipped` (no key, or not a public env) or `failed` (the key was refused, the
 * next chunk could not be enqueued, or D1 threw). A D1 error rethrows, so the queue
 * retries the message. The `job_runs` row is stricter than the heartbeat: anything
 * short of clean records `failed` and sends `cron-job-failed-alert` (AECI-936).
 */
async function runSearchConsolePagesJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/search-console-pages');
  const trigger = message?.trigger ?? 'cron';
  const state = message?.searchConsolePages;
  const runId = state?.runId ?? crypto.randomUUID();
  const firstChunk = state?.chunk ?? 0;
  const queue = env.RECONCILE_QUEUE;
  const deps = {
    db: cronDb(env).db,
    serviceAccountJson: env.GSC_SA_KEY_JSON,
    indexNowKey: env.INDEXNOW_KEY,
    publicSiteUrl: env.PUBLIC_SITE_URL,
  };
  const { sink, flush } = batchedMetricSink(ctx, env, req);
  const heartbeat = (phase: string, outcome: string) =>
    sink.count(SEARCH_CONSOLE_PAGES_RUN_METRIC, 1, [
      `trigger:${trigger}`,
      'engine:google',
      `phase:${phase}`,
      `outcome:${outcome}`,
    ]);

  // A message with `repull` is an operator re-pull (`ops:search-console-repull`):
  // its first message and every chained one carry the ranges.
  const repull = state?.repull;
  let request: SearchConsolePagesRequest = state
    ? {
        phase: repull ? 'repull' : 'backfill',
        cursor: { daysAfter: state.daysAfter, windowsAfter: state.windowsAfter },
        ...(repull ? { repull } : {}),
      }
    : { phase: 'weekly' };
  let chunk = firstChunk;
  const results: SearchConsolePagesChunkResult[] = [];
  for (;;) {
    let result: SearchConsolePagesChunkResult;
    try {
      result = await runSearchConsolePagesChunk(deps, request);
    } catch (error) {
      // A D1 failure. The heartbeat still fires, so the liveness sweep sees the run.
      heartbeat(request.phase, 'failed');
      flush();
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.search_console_pages.crashed',
        source: SEARCH_CONSOLE_PAGES_SOURCE,
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    results.push(result);
    if (result.next === null || queue || chunk >= SCP_MAX_CHAIN) break;
    if (results.length >= SCP_INLINE_MAX_CHUNKS) break;
    chunk++;
    request = repull
      ? { phase: 'repull', cursor: result.next, repull }
      : { phase: 'backfill', cursor: result.next };
  }
  const last = results[results.length - 1]!;

  let enqueueFailed = false;
  let chainCapped = false;
  let next = last.next;
  if (next !== null && chunk >= SCP_MAX_CHAIN) {
    chainCapped = true;
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.search_console_pages.chain_capped',
      source: SEARCH_CONSOLE_PAGES_SOURCE,
      reason: `run ${runId} stopped after ${chunk} chained messages`,
    });
    next = null;
  } else if (next !== null && queue) {
    try {
      await queue.send({
        job: 'search_console_pages',
        trigger,
        enqueuedAt: new Date().toISOString(),
        searchConsolePages: { runId, chunk: chunk + 1, ...next, ...(repull ? { repull } : {}) },
      });
    } catch (error) {
      enqueueFailed = true;
      next = null;
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.search_console_pages.chain_enqueue_failed',
        source: SEARCH_CONSOLE_PAGES_SOURCE,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  } else if (next !== null) {
    // Local: the inline cap was reached. The ledger keeps the place for next time.
    next = null;
  }

  for (const [i, r] of results.entries()) {
    const isLast = i === results.length - 1;
    heartbeat(r.phase, isLast && enqueueFailed ? 'failed' : r.outcome);
    for (const [table, value] of [
      ['search_console_daily', r.rows.daily],
      ['search_console_pulls', r.rows.pulls],
      ['search_console_query_windows', r.rows.queryWindows],
      ['search_console_window_pulls', r.rows.windowPulls],
    ] as const) {
      if (value > 0) sink.count(SEARCH_CONSOLE_PAGES_ROWS_METRIC, value, [`table:${table}`]);
    }
    if (r.outcome !== 'ok') {
      logToPosthog(ctx, env, req, {
        level: r.outcome === 'failed' ? 'error' : 'warn',
        message: `aeci.search_console_pages.${r.outcome}`,
        source: SEARCH_CONSOLE_PAGES_SOURCE,
        reason: [
          r.reason,
          ...r.failures.map((f) => `${f.kind}${f.key ? `:${f.key}` : ''}=${f.outcome}`),
        ]
          .filter(Boolean)
          .join(' '),
      });
    }
  }
  flush();

  // Chris, 2026-12-16: a failure is never silent. A partial chunk (a call failed,
  // or Google emptied a day that holds rows), a capped chain and a refused enqueue
  // all record `failed`, so `withJobRun` sends `cron-job-failed-alert` the same day.
  // The reason names the days and windows and the command that pulls them again.
  const alertReason = searchConsolePagesAlertReason(results, {
    chainCapped,
    chainEnqueueFailed: enqueueFailed,
  });
  const outcome =
    alertReason !== null
      ? 'failed'
      : results.every((r) => r.outcome === 'skipped')
        ? 'skipped'
        : 'ok';
  const reason = alertReason ?? (outcome === 'skipped' ? last.reason : undefined);
  return {
    outcome,
    detail: {
      job: 'search-console-pages',
      runId,
      chunk: firstChunk,
      trigger,
      ...(repull ? { repull } : {}),
      ...(reason !== undefined ? { reason } : {}),
      results,
      next,
      ...(enqueueFailed ? { chainEnqueueFailed: true } : {}),
      ...(chainCapped ? { chainCapped: true } : {}),
    },
  };
}

const SEARCH_CONSOLE_URLS_SOURCE = 'search-console-urls-cron';

/**
 * The URL Inspection sweep (AECI-937, `VENDOR_PERFORMANCE_SPEC.md` §6.2).
 * `lib/search-console-urls.ts` does the work; this wrapper owns the chain and the
 * metrics, the `runSearchConsolePagesJob` pattern.
 *
 * A message with no `searchConsoleUrls` (the cron's, or an operator's bare force-run)
 * plans a sweep. The run began when that message was enqueued, not when it is handled,
 * so a queue retry knows what the first attempt already answered. Each message sends
 * the next with the URLs left. One message is one invocation, with no inline loop: only
 * a tier with no queue lacks the chain, and that tier has no key either.
 *
 * Heartbeat `aeci.search_console_urls.run`, one point per message, tagged `trigger`,
 * `target` and `outcome`: `ok`, `partial`, `skipped` or `failed`. The run sends at most
 * one `cron-job-failed-alert`: totals travel down the chain, and only the last message
 * can record `failed` in `job_runs` (`UrlStatusChunkResult.alert`). A message that
 * crashes ends the chain, so its error names what failed before it.
 */
async function runSearchConsoleUrlsJob(
  env: Env,
  ctx: ExecutionContext,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  const req = cronRequest('/cron/search-console-urls');
  const trigger = message?.trigger ?? 'cron';
  const enqueuedMs = Date.parse(message?.enqueuedAt ?? '');
  const state: UrlStatusRunState = message?.searchConsoleUrls ?? {
    runId: crypto.randomUUID(),
    chunk: 0,
    startedAt: new Date(Number.isNaN(enqueuedMs) ? Date.now() : enqueuedMs).toISOString(),
    target: { kind: 'sweep' },
  };
  const { sink, flush } = batchedMetricSink(ctx, env, req);
  const heartbeat = (outcome: string) =>
    sink.count(SEARCH_CONSOLE_URLS_RUN_METRIC, 1, [
      `trigger:${trigger}`,
      `target:${state.target.kind}`,
      `outcome:${outcome}`,
    ]);

  let result: UrlStatusChunkResult;
  try {
    result = await runSearchConsoleUrlsChunk(
      {
        db: cronDb(env).db,
        serviceAccountJson: env.GSC_SA_KEY_JSON,
        indexNowKey: env.INDEXNOW_KEY,
        publicSiteUrl: env.PUBLIC_SITE_URL,
      },
      state,
    );
  } catch (error) {
    // A D1 failure. The heartbeat still fires, so the liveness sweep sees the run.
    heartbeat('failed');
    flush();
    logToPosthog(ctx, env, req, {
      level: 'error',
      message: 'aeci.search_console_urls.crashed',
      source: SEARCH_CONSOLE_URLS_SOURCE,
      reason: errorReason(error),
    });
    const earlier = state.soFar?.failures ?? [];
    if (earlier.length === 0) throw error;
    throw new Error(
      `${errorReason(error)}. Not updated earlier in this run: ${earlier.map((f) => f.url).join(', ')}`,
      { cause: error },
    );
  }

  let chainEnqueueFailed = false;
  if (result.next !== null) {
    try {
      if (!env.RECONCILE_QUEUE) throw new Error('no RECONCILE_QUEUE binding');
      await env.RECONCILE_QUEUE.send({
        job: 'search_console_urls',
        trigger,
        enqueuedAt: new Date().toISOString(),
        searchConsoleUrls: {
          ...state,
          chunk: state.chunk + 1,
          urls: result.next,
          soFar: result.run,
        },
      });
    } catch (error) {
      chainEnqueueFailed = true;
      result = {
        ...result,
        alert: true,
        left: result.run.owed + result.next.length,
        ...(state.target.kind === 'urls' ? { leftUrls: result.next } : {}),
        next: null,
      };
      logToPosthog(ctx, env, req, {
        level: 'error',
        message: 'aeci.search_console_urls.chain_enqueue_failed',
        source: SEARCH_CONSOLE_URLS_SOURCE,
        reason: errorReason(error),
      });
    }
  }

  heartbeat(chainEnqueueFailed ? 'failed' : result.outcome);
  for (const [key, value] of [
    ['written', result.written],
    ['failed', result.failed],
  ] as const) {
    if (value > 0) sink.count(SEARCH_CONSOLE_URLS_ROWS_METRIC, value, [`result:${key}`]);
  }
  flush();
  if (result.outcome !== 'ok') {
    logToPosthog(ctx, env, req, {
      level: result.outcome === 'failed' ? 'error' : 'warn',
      message: `aeci.search_console_urls.${result.outcome}`,
      source: SEARCH_CONSOLE_URLS_SOURCE,
      reason: [result.reason, ...result.run.failures.map((f) => `${f.url}=${f.outcome}`)]
        .filter(Boolean)
        .join(' '),
    });
  }
  // The issue's stop-and-warn: more pages were due than the budget allows, or retries used
  // it up. That is how a rolling sweep works, so it warns and is not a failure.
  const planShort = result.plan !== undefined && result.plan.due > result.plan.chosen;
  if (planShort || result.reason === 'budget_spent') {
    logToPosthog(ctx, env, req, {
      level: 'warn',
      message: 'aeci.search_console_urls.budget_reached',
      source: SEARCH_CONSOLE_URLS_SOURCE,
      reason: planShort
        ? `${result.plan!.chosen} of ${result.plan!.due} due pages fit the budget`
        : `${result.left} page(s) wait for the next run`,
    });
  }

  const alertReason = searchConsoleUrlsAlertReason(result, state, { chainEnqueueFailed });
  const { outcome, next, reason, alert: _alert, leftUrls: _leftUrls, ...detail } = result;
  const shownReason = alertReason ?? reason;
  return {
    outcome: alertReason !== null ? 'failed' : outcome === 'skipped' ? 'skipped' : 'ok',
    detail: {
      job: 'search-console-urls',
      runId: state.runId,
      chunk: state.chunk,
      trigger,
      target: state.target,
      ...detail,
      ...(shownReason !== undefined ? { reason: shownReason } : {}),
      next: next === null ? null : next.length,
      ...(chainEnqueueFailed ? { chainEnqueueFailed: true } : {}),
    },
  };
}

/** Cron path + log identifiers for a job's enqueue-failure log. `sync`/`drift`
 *  live under the `algolia` domain (unchanged); `stats` under its own. */
function enqueueFailureLog(job: ScheduledJob): { path: string; message: string; source: string } {
  if (job === 'stats') {
    return { path: '/cron/stats', message: 'aeci.stats.enqueue_failed', source: 'stats-cron' };
  }
  if (job === 'moderation') {
    // Unreachable in practice (moderation is queue-less, so `queue.send` is never
    // called) — kept so the mapping is total over `ScheduledJob`.
    return {
      path: '/cron/moderation-queue',
      message: 'aeci.moderation.queue.enqueue_failed',
      source: 'moderation-cron',
    };
  }
  if (job === 'reconcile') {
    return {
      path: '/cron/reconcile',
      message: 'aeci.linear.reconcile.enqueue_failed',
      source: 'reconcile',
    };
  }
  if (job === 'data_quality') {
    return {
      path: '/cron/data-quality',
      message: 'aeci.data_quality.enqueue_failed',
      source: 'data-quality-cron',
    };
  }
  if (job === 'waf') {
    // Unreachable in practice (waf is queue-less, so `queue.send` is never
    // called) — kept so the mapping is total over `ScheduledJob`.
    return {
      path: '/cron/waf-metrics',
      message: 'aeci.waf.poll.enqueue_failed',
      source: 'waf-metrics-cron',
    };
  }
  if (job === 'attestation_notify') {
    return {
      path: '/cron/attestation-notify',
      message: 'aeci.attestation.notify.enqueue_failed',
      source: 'attestation-notify-cron',
    };
  }
  if (job === 'analytics') {
    // Unreachable in practice (analytics is queue-less, so `queue.send` is never
    // called) — kept so the mapping is total over `ScheduledJob`.
    return {
      path: '/cron/analytics-digest',
      message: 'aeci.analytics_digest.enqueue_failed',
      source: 'analytics-digest-cron',
    };
  }
  if (job === 'entitlement_expiry') {
    // Unreachable in practice (entitlement_expiry is queue-less, so `queue.send`
    // is never called) — kept so the mapping is total over `ScheduledJob`.
    return {
      path: '/cron/entitlement-expiry',
      message: 'aeci.entitlement.expiry.enqueue_failed',
      source: 'entitlement-expiry-cron',
    };
  }
  if (job === 'snapshot') {
    // Unreachable in practice (snapshot is queue-less, so `queue.send` is never
    // called) — kept so the mapping is total over `ScheduledJob`.
    return {
      path: '/cron/metrics-snapshot',
      message: 'aeci.metrics_snapshot.enqueue_failed',
      source: 'metrics-snapshot-cron',
    };
  }
  if (job === 'retention') {
    // Unreachable in practice (retention is queue-less, so `queue.send` is never
    // called) — kept so the mapping is total over `ScheduledJob`.
    return {
      path: '/cron/retention-prune',
      message: 'aeci.retention.enqueue_failed',
      source: 'retention-prune-cron',
    };
  }
  if (job === 'asn_registry') {
    // Unreachable in practice (asn_registry is queue-less, so `queue.send` is
    // never called) — kept so the mapping is total over `ScheduledJob`.
    return {
      path: '/cron/asn-registry',
      message: 'aeci.asn_registry.enqueue_failed',
      source: 'asn-registry-cron',
    };
  }
  if (job === 'indexnow_drain') {
    // Unreachable in practice (indexnow_drain is queue-less, so `queue.send` is
    // never called) — kept so the mapping is total over `ScheduledJob`.
    return {
      path: '/cron/indexnow-drain',
      message: 'aeci.indexnow.drain.enqueue_failed',
      source: 'indexnow-drain-cron',
    };
  }
  if (job === 'claim_stale_check') {
    // Unreachable for the same reason as `indexnow_drain` above — queue-less, so
    // `queue.send` is never called. Kept so the mapping stays total.
    return {
      path: '/cron/claim-stale-check',
      message: 'aeci.linear.claim_stale.enqueue_failed',
      source: 'claim-stale-check-cron',
    };
  }
  if (job === 'vendor_snapshot') {
    return {
      path: '/cron/vendor-snapshot',
      message: 'aeci.vendor_snapshot.enqueue_failed',
      source: 'vendor-snapshot-cron',
    };
  }
  if (job === 'traffic_classify') {
    return {
      path: '/cron/traffic-classify',
      message: 'aeci.traffic_classify.enqueue_failed',
      source: 'traffic-classify-cron',
    };
  }
  if (job === 'stripe_reconcile') {
    return {
      path: '/cron/stripe-reconcile',
      message: 'aeci.stripe.reconcile.enqueue_failed',
      source: STRIPE_RECONCILE_SOURCE,
    };
  }
  if (job === 'brand_asset_removal') {
    return {
      path: '/cron/brand-asset-removal',
      message: 'aeci.brand_assets.removal.enqueue_failed',
      source: BRAND_ASSET_REMOVAL_SOURCE,
    };
  }
  if (job === 'acceptance_evidence_removal') {
    return {
      path: '/cron/acceptance-evidence-removal',
      message: 'aeci.agreement.evidence_removal.enqueue_failed',
      source: ACCEPTANCE_EVIDENCE_REMOVAL_SOURCE,
    };
  }
  if (job === 'plan_snapshot') {
    return {
      path: '/cron/plan-snapshot',
      message: 'aeci.plan_snapshot.enqueue_failed',
      source: PLAN_SNAPSHOT_SOURCE,
    };
  }
  if (job === 'acceptance_chain') {
    return {
      path: '/cron/acceptance-chain',
      message: 'aeci.acceptance_chain.enqueue_failed',
      source: ACCEPTANCE_CHAIN_SOURCE,
    };
  }
  if (job === 'legal_retention') {
    return {
      path: '/cron/legal-retention-prune',
      message: 'aeci.legal_retention.enqueue_failed',
      source: LEGAL_RETENTION_SOURCE,
    };
  }
  if (job === 'd1_insights') {
    // Queue-backed since AECI-2402: a failed send logs here, then runs inline.
    return {
      path: '/cron/d1-insights',
      message: 'aeci.d1_insights.enqueue_failed',
      source: D1_INSIGHTS_SOURCE,
    };
  }
  if (job === 'search_ingest') {
    return {
      path: '/cron/search-ingest',
      message: 'aeci.search_ingest.enqueue_failed',
      source: 'search-ingest-cron',
    };
  }
  if (job === 'search_console_pages') {
    return {
      path: '/cron/search-console-pages',
      message: 'aeci.search_console_pages.enqueue_failed',
      source: SEARCH_CONSOLE_PAGES_SOURCE,
    };
  }
  if (job === 'search_console_urls') {
    return {
      path: '/cron/search-console-urls',
      message: 'aeci.search_console_urls.enqueue_failed',
      source: SEARCH_CONSOLE_URLS_SOURCE,
    };
  }
  if (job === 'sitemap_rebuild') {
    return {
      path: '/cron/sitemap-rebuild',
      message: 'aeci.sitemap.rebuild.enqueue_failed',
      source: 'sitemap-rebuild-cron',
    };
  }
  if (job === 'vendor_claim_nudge') {
    return {
      path: VENDOR_CLAIM_NUDGE_PATH,
      message: 'aeci.vendor_claim_nudge.enqueue_failed',
      source: VENDOR_CLAIM_NUDGE_SOURCE,
    };
  }
  if (job === 'protest_reply_reminder') {
    // Unreachable for the same reason as `claim_stale_check` above — queue-less, so
    // `queue.send` is never called. Kept so the mapping stays total.
    return {
      path: '/cron/protest-reply-reminder',
      message: 'aeci.contest.protest_reminder.enqueue_failed',
      source: 'protest-reply-reminder-cron',
    };
  }
  if (job === 'legal_first_effective_notice') {
    // Unreachable for the same reason as `protest_reply_reminder` above: queue-less.
    return {
      path: '/cron/legal-first-effective-notice',
      message: 'aeci.legal_first_effective.enqueue_failed',
      source: LEGAL_FIRST_EFFECTIVE_SOURCE,
    };
  }
  if (job === 'request_confirmation_expiry') {
    // Unreachable for the same reason as `claim_owner_fallback` below: queue-less.
    return {
      path: '/cron/request-confirmation-expiry',
      message: 'aeci.request_confirmation.expiry.enqueue_failed',
      source: REQUEST_CONFIRMATION_EXPIRY_SOURCE,
    };
  }
  if (job === 'claim_owner_fallback') {
    // Unreachable for the same reason as `protest_reply_reminder` above: queue-less,
    // so `queue.send` is never called. Kept so the mapping stays total.
    return {
      path: '/cron/claim-owner-fallback',
      message: 'aeci.claim.owner_fallback.enqueue_failed',
      source: 'claim-owner-fallback-cron',
    };
  }
  return {
    path: `/cron/algolia-${job}`,
    message: `aeci.algolia.${job}.enqueue_failed`,
    source: `algolia-${job}-cron`,
  };
}

/** How long `enqueueOrRun` waits before its one retry of a refused `queue.send`
 *  (AECI-2457). Short, because the cron tick is waiting on it; long enough for a
 *  queue's "overloaded" back-off signal to clear. */
export const ENQUEUE_RETRY_BACKOFF_MS = 1_000;

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run a job, or — preferably — enqueue it. On a deployed tier a queue-backed job's
 *  binding is present, so we `send` a message and return immediately; the `queue`
 *  consumer below does the work (ADR 0013). A refused send is retried once after
 *  {@link ENQUEUE_RETRY_BACKOFF_MS} (AECI-2457). Every other path runs the job inline,
 *  so a tick is never silently dropped, and logs which path it took (AECI-1423):
 *  - queue-less by design: an info line, on every tier.
 *  - binding absent on a deployed tier: an error to PostHog, because a binding is missing.
 *  - binding absent locally: the plain warning, because local dev has no job queues. */
async function enqueueOrRun(env: Env, ctx: ExecutionContext, job: ScheduledJob): Promise<void> {
  const queue = queueForJob(env, job);
  if (queue === QUEUE_LESS) {
    console.info(`scheduled: "${job}" is queue-less by design, running inline`);
  } else if (queue) {
    const message: ScheduledJobMessage = {
      job,
      trigger: 'cron',
      enqueuedAt: new Date().toISOString(),
    };
    const log = enqueueFailureLog(job);
    try {
      await queue.send(message);
      return;
    } catch (firstError) {
      // AECI-2457: a refused send is most often Cloudflare's back-off signal
      // ("Queue is overloaded", 10250). Wait a moment and send once more before
      // giving up on the queue, because the inline run below has no retries.
      logToPosthog(ctx, env, cronRequest(log.path), {
        level: 'warn',
        message: 'aeci.scheduled.enqueue_retry',
        source: log.source,
        job,
        backoffMs: ENQUEUE_RETRY_BACKOFF_MS,
        reason: errorReason(firstError),
      });
      await new Promise((resolve) => setTimeout(resolve, ENQUEUE_RETRY_BACKOFF_MS));
      try {
        await queue.send(message);
        return;
      } catch (error) {
        // `queue.send` can reject (transient queue error / throttling, or a
        // deleted/missing queue). Don't let it escape as an opaque failed-cron
        // with no detail — log loudly (as the job impls do) and fall through to
        // an inline run so the scheduled tick is never silently dropped.
        logToPosthog(ctx, env, cronRequest(log.path), {
          level: 'error',
          message: log.message,
          source: log.source,
          reason: errorReason(error),
        });
      }
    }
  } else if (isDeployedTier(env)) {
    // A queue-backed job with no binding on staging, demo or production: the env's
    // `queues` block in `wrangler.jsonc` lacks it (bindings are not inherited across
    // envs). The job still runs inline, without the queue's retries.
    logToPosthog(ctx, env, cronRequest(enqueueFailureLog(job).path), {
      level: 'error',
      message: 'aeci.scheduled.queue_binding_missing',
      source: 'scheduled-cron',
      job,
    });
  } else {
    console.warn(`scheduled: no queue binding for "${job}", running inline (local)`);
  }
  await runScheduledJob(env, ctx, job);
}

/** Dispatch a job kind to its implementation. Every impl returns a
 *  {@link JobRunReport} rather than `void`, because most impls swallow their own
 *  operational errors — a wrapper that only watched for a throw would record `ok`
 *  for a run that failed. `Promise<JobRunReport>` also makes the type checker
 *  enumerate every exit path in every job, which is what makes "each of them
 *  writes a row, on every path" verifiable rather than a review checklist. */
async function dispatchScheduledJob(
  env: Env,
  ctx: ExecutionContext,
  job: ScheduledJob,
  message?: ScheduledJobMessage,
): Promise<JobRunReport> {
  switch (job) {
    case 'sync':
      return runAlgoliaSync(env, ctx);
    case 'drift':
      return runAlgoliaDrift(env, ctx);
    case 'stats':
      return runHomeStatsJob(env, ctx);
    case 'moderation':
      return runModerationQueueMetrics(env, ctx);
    case 'reconcile':
      return runReconcileJob(env, ctx);
    case 'data_quality':
      return runDataQualityJob(env, ctx);
    case 'waf':
      return runWafMetricsJob(env, ctx);
    case 'd1_insights':
      return runD1InsightsJob(env, ctx, message);
    case 'attestation_notify':
      return runAttestationNotifyJob(env, ctx);
    case 'analytics':
      return runAnalyticsDigestJob(env, ctx);
    case 'snapshot':
      return runMetricsSnapshotJob(env, ctx);
    case 'retention':
      return runRetentionPruneJob(env, ctx);
    case 'entitlement_expiry':
      return runEntitlementExpiryJob(env, ctx);
    case 'asn_registry':
      return runAsnRegistryJob(env, ctx);
    case 'indexnow_drain':
      return runIndexNowDrainJob(env, ctx);
    case 'claim_stale_check':
      return runClaimStaleCheckJob(env, ctx);
    case 'protest_reply_reminder':
      return runProtestReplyReminderJob(env, ctx);
    case 'legal_first_effective_notice':
      return runLegalFirstEffectiveNoticeJob(env, ctx);
    case 'claim_owner_fallback':
      return runClaimOwnerFallbackJob(env, ctx);
    case 'request_confirmation_expiry':
      return runRequestConfirmationExpiryJob(env, ctx);
    case 'vendor_snapshot':
      return runVendorSnapshotJob(env, ctx);
    case 'traffic_classify':
      return runTrafficClassifyJob(env, ctx, message);
    case 'stripe_reconcile':
      return runStripeReconcileJob(env, ctx, message);
    case 'brand_asset_removal':
      return runBrandAssetRemovalJob(env, ctx, message);
    case 'acceptance_evidence_removal':
      return runAcceptanceEvidenceRemovalJob(env, ctx, message);
    case 'gsc_inspect':
      return runGscInspectJob(env, ctx, message);
    case 'search_ingest':
      return runSearchIngestJob(env, ctx, message);
    case 'search_console_pages':
      return runSearchConsolePagesJob(env, ctx, message);
    case 'search_console_urls':
      return runSearchConsoleUrlsJob(env, ctx, message);
    case 'sitemap_rebuild':
      return runSitemapRebuildJob(env, ctx);
    case 'plan_snapshot':
      return runPlanSnapshotJob(env, ctx, message);
    case 'acceptance_chain':
      return runAcceptanceChainJob(env, ctx, message);
    case 'legal_retention':
      return runLegalRetentionPruneJob(env, ctx, message);
    case 'vendor_claim_nudge':
      return runVendorClaimNudgeJob(env, ctx);
    case 'link_check':
      return runLinkCheckJob(env, ctx);
  }
}

/**
 * Run a job under §7.2 `job_runs` bookkeeping (AECI-583). Shared by the inline
 * fallback and the queue consumer so both paths stay identical — and it keeps its
 * name, signature and throw-on-failure semantics, so the consumer's ack/retry is
 * preserved by construction.
 *
 * The row is written on ENTRY and completed on EXIT, so a run the isolate never
 * came back from leaves `finished_at NULL`. `withJobRun` owns the ordering, the
 * failure isolation, and the rethrow; see `lib/job-runs.ts`. **No `audit_log`
 * row** (ADR 0022). A run that has really failed (reported `failed`, or a throw on
 * the last attempt) emails `SUPPORT_EMAIL` via `lib/cron-failure-alert.ts`.
 *
 * Note what is deliberately NOT instrumented: the *enqueue*. On staging/prod
 * `enqueueOrRun` returns as soon as `queue.send` resolves, and the row belongs to
 * the execution, which is the consumer's. So there is a real window where the
 * cron fired and no row exists yet; the read side must not read that as "didn't
 * run", which is why an absent row stays `unknown`/`derived` rather than failing.
 */
async function runScheduledJob(
  env: Env,
  ctx: ExecutionContext,
  job: ScheduledJob,
  message?: ScheduledJobMessage,
  queueAttempts?: number,
): Promise<void> {
  const emailCtx = { env, executionCtx: ctx, req: { raw: cronRequest('/cron/failure-alert') } };
  await withJobRun(
    {
      db: jobRunDb(env),
      job: ADMIN_CRON_JOB[job],
      sink: jobRunSink(ctx, env),
      // An inline run has no queue behind it, so its one attempt is its last.
      willRetry: queueAttempts !== undefined && queueWillRetry(queueAttempts),
      onFailure: (failure) =>
        ctx.waitUntil(sendCronFailureAlert(emailCtx, failure, queueAttempts ?? 1)),
    },
    () => dispatchScheduledJob(env, ctx, job, message),
  );
}

/**
 * Worker `scheduled` handler — the cron trigger. It does not run the work; it
 * enqueues the job (see `enqueueOrRun` / ADR 0013). Dispatches on the cron
 * expression so additional scheduled jobs register their own trigger + case
 * without a second Worker.
 */
export const scheduled: ExportedHandlerScheduledHandler<Env> = async (controller, env, ctx) => {
  switch (controller.cron) {
    case STATS_CRON:
      await enqueueOrRun(env, ctx, 'stats');
      return;
    case SNAPSHOT_CRON:
      await enqueueOrRun(env, ctx, 'snapshot');
      return;
    case ASN_REGISTRY_CRON:
      await enqueueOrRun(env, ctx, 'asn_registry');
      return;
    case RETENTION_CRON:
      try {
        await enqueueOrRun(env, ctx, 'retention');
      } finally {
        // AECI-1638: the same tick queues the legal prune (`lib/cron-schedules.ts`), even
        // when the 400-day prune throws, so one job's fault never drops the other's run.
        await enqueueOrRun(env, ctx, 'legal_retention');
      }
      return;
    case ALGOLIA_SYNC_CRON:
      await enqueueOrRun(env, ctx, 'sync');
      return;
    case ALGOLIA_DRIFT_CRON:
      await enqueueOrRun(env, ctx, 'drift');
      return;
    case MODERATION_CRON:
      await enqueueOrRun(env, ctx, 'moderation');
      return;
    case RECONCILE_CRON:
      await enqueueOrRun(env, ctx, 'reconcile');
      return;
    case DATA_QUALITY_CRON:
      await enqueueOrRun(env, ctx, 'data_quality');
      return;
    case WAF_CRON:
      await enqueueOrRun(env, ctx, 'waf');
      return;
    case D1_INSIGHTS_CRON:
      await enqueueOrRun(env, ctx, 'd1_insights');
      return;
    case LINK_CHECK_CRON:
      await enqueueOrRun(env, ctx, 'link_check');
      return;
    case ATTESTATION_NOTIFY_CRON:
      await enqueueOrRun(env, ctx, 'attestation_notify');
      return;
    case ANALYTICS_CRON:
      // AECI-1505 backstop: mark the sitemap dirty once a day, so `lastmod` drift
      // and a trade crossing the floor without a writer never wait more than a
      // day. The 05:07 `sitemap-rebuild` tick then rebuilds.
      await markSitemapDirty(env);
      await enqueueOrRun(env, ctx, 'analytics');
      return;
    case ENTITLEMENT_EXPIRY_CRON:
      await enqueueOrRun(env, ctx, 'entitlement_expiry');
      return;
    case INDEXNOW_DRAIN_CRON:
      await enqueueOrRun(env, ctx, 'indexnow_drain');
      return;
    case CLAIM_STALE_CRON:
      await enqueueOrRun(env, ctx, 'claim_stale_check');
      return;
    case PROTEST_REMINDER_CRON:
      try {
        await enqueueOrRun(env, ctx, 'protest_reply_reminder');
      } finally {
        // AECI-1870: the same tick runs the day-of legal notice (`lib/cron-schedules.ts`),
        // even when the reminder throws, so one job's fault never drops the other's run.
        await enqueueOrRun(env, ctx, 'legal_first_effective_notice');
      }
      return;
    case VENDOR_SNAPSHOT_CRON:
      await enqueueOrRun(env, ctx, 'vendor_snapshot');
      return;
    case TRAFFIC_CLASSIFY_CRON:
      await enqueueOrRun(env, ctx, 'traffic_classify');
      return;
    case STRIPE_RECONCILE_CRON:
      await enqueueOrRun(env, ctx, 'stripe_reconcile');
      return;
    case BRAND_ASSET_REMOVAL_CRON:
      await enqueueOrRun(env, ctx, 'brand_asset_removal');
      return;
    case ACCEPTANCE_EVIDENCE_REMOVAL_CRON:
      await enqueueOrRun(env, ctx, 'acceptance_evidence_removal');
      return;
    case SITEMAP_REBUILD_CRON:
      await enqueueOrRun(env, ctx, 'sitemap_rebuild');
      return;
    case PLAN_SNAPSHOT_CRON:
      await enqueueOrRun(env, ctx, 'plan_snapshot');
      return;
    case ACCEPTANCE_CHAIN_CRON:
      await enqueueOrRun(env, ctx, 'acceptance_chain');
      return;
    case GSC_INSPECT_CRON:
      await enqueueOrRun(env, ctx, 'gsc_inspect');
      return;
    case SEARCH_INGEST_CRON:
      // AECI-936, AECI-937: the same tick starts the per-page pull and the URL
      // Inspection sweep (`lib/cron-schedules.ts`).
      await enqueueSearchIngestTick(env, ctx);
      return;
    case CLAIM_OWNER_FALLBACK_CRON:
      await enqueueOrRun(env, ctx, 'claim_owner_fallback');
      return;
    case REQUEST_CONFIRMATION_EXPIRY_CRON:
      await enqueueOrRun(env, ctx, 'request_confirmation_expiry');
      return;
    case VENDOR_CLAIM_NUDGE_CRON:
      await enqueueOrRun(env, ctx, 'vendor_claim_nudge');
      return;
    default:
      // A trigger fired with no matching case. A bare warning would look like a job
      // that never ran, since the only evidence is an absent `job_runs` row (AECI-661).
      //
      // `controller.cron` is matched by EXACT STRING above, so any drift between
      // a deployed `triggers.crons` entry and `lib/cron-schedules.ts` lands here.
      // Forward it to the observability pipeline as an error so it can alert.
      console.warn(`scheduled: no handler for cron "${controller.cron}"`);
      logToPosthog(ctx, env, cronRequest('/cron/unmatched'), {
        level: 'error',
        message: 'aeci.cron.no_handler',
        source: 'cron-dispatch',
        reason: `no handler for cron "${controller.cron}"`,
      });
      submitCount(ctx, env, cronRequest('/cron/unmatched'), 'aeci.cron.no_handler', 1, [
        `cron:${controller.cron}`,
      ]);
  }
};

/**
 * Fill in the properties an out-of-band queue message can omit. The cron
 * producer (`enqueueOrRun`) always stamps `trigger` + `enqueuedAt`, but an
 * operator force-run — a Cloudflare Queues REST push of just `{ "job": "stats" }`
 * (ADR 0013) — does not. The consumer implies them after the fact: a body with
 * no `trigger` was not enqueued by the cron, so it's `'manual'`; `enqueuedAt`
 * falls back to when the queue received the message. Pure + exported so the
 * contract is unit-tested directly.
 */
export function normalizeJobMessage(
  body: ScheduledJobMessageInput,
  receivedAt: string,
): ScheduledJobMessage {
  return {
    job: body.job,
    trigger: body.trigger ?? 'manual',
    enqueuedAt: body.enqueuedAt ?? receivedAt,
    // Only a chained gsc_inspect message carries it (AECI-1236); dropping it
    // here would restart the run with a fresh budget on every chunk.
    ...(body.gscInspect ? { gscInspect: body.gscInspect } : {}),
    // Only a traffic_classify backfill message carries it (AECI-1444); dropping it
    // here would turn the backfill into a re-run of yesterday.
    ...(body.trafficClassify ? { trafficClassify: body.trafficClassify } : {}),
    // Only a chained search_console_pages backfill message carries it (AECI-936);
    // dropping it here would turn each backfill chunk into a weekly re-run.
    ...(body.searchConsolePages ? { searchConsolePages: body.searchConsolePages } : {}),
    // A chained or operator search_console_urls message carries it (AECI-937); dropping
    // it here would turn each chunk into a new sweep.
    ...(body.searchConsoleUrls ? { searchConsoleUrls: body.searchConsoleUrls } : {}),
  };
}

/**
 * Worker `queue` consumer — runs the actual scheduled job for each message the
 * cron `scheduled` handler enqueued (ADR 0013). Bound to every job queue in
 * `wrangler.jsonc`; `batch.queue` would distinguish them, but the message body's
 * `job` is authoritative. Messages may also be pushed out-of-band (an operator
 * force-run sending just `{ job }`); `normalizeJobMessage` implies the missing
 * `trigger` / `enqueuedAt`. Batches are size-1 (each job is a singleton), so this
 * loops at most once per invocation. Most job impls swallow their own operational
 * errors (logging to PostHog). A throw is either an unexpected crash (e.g. a missing
 * D1 binding) or a job that rethrows on purpose so the queue retries it; either way
 * it is `retry()`d per the consumer's `max_retries`. Everything else `ack()`s. A
 * `stats` message with `trigger: 'promote'` is a promote's delayed refresh request
 * (AECI-1509) and runs the debounced path, not the cron job.
 */
export const queue: ExportedHandlerQueueHandler<
  Env,
  | ScheduledJobMessageInput
  | OwnershipSyncMessage
  | LegalNoticeQueueMessage
  | PageViewQueueMessage
  | LinkCheckMessage
> = async (batch, env, ctx) => {
  // AECI-1418: the ownership queue is not a scheduled-job queue. Routed by queue NAME
  // before the job path, so its messages never reach `normalizeJobMessage` and a job
  // message never reaches the ownership consumer. `deliverOwnershipSync` acks or
  // retries each message itself and does not throw.
  if (isOwnershipSyncQueue(batch.queue)) {
    for (const message of batch.messages) {
      await deliverOwnershipSync(env, ctx, message);
    }
    return;
  }
  // AECI-2260: the page-view ingest queue, routed by queue NAME the same way. The
  // consumer acks or retries each message itself and does not throw.
  if (isPageViewQueue(batch.queue)) {
    await consumePageViewBatch(
      env,
      ctx,
      batch as unknown as { messages: readonly IngestMessage[] },
      getDb,
    );
    return;
  }
  // AECI-1060: the outbound link check, routed by queue NAME the same way. The
  // consumer acks or retries each message itself and does not throw.
  if (isLinkCheckQueue(batch.queue)) {
    await consumeLinkCheckBatch(env, ctx, batch.messages);
    return;
  }
  // AECI-1620: the legal change notice, routed by queue NAME the same way.
  // `deliverLegalNotice` acks or retries each message itself and does not throw.
  if (isLegalNoticeQueue(batch.queue)) {
    for (const message of batch.messages) {
      // AECI-1870: the day-of notice rides the same queue under its own `kind`.
      if (isLegalFirstEffectiveMessage(message.body)) {
        await deliverLegalFirstEffectiveNotice(env, ctx, message);
      } else {
        await deliverLegalNotice(env, ctx, message);
      }
    }
    return;
  }
  for (const message of batch.messages as readonly Message<ScheduledJobMessageInput>[]) {
    const normalized = normalizeJobMessage(message.body, message.timestamp.toISOString());
    const { job, trigger } = normalized;
    try {
      if (job === 'stats' && trigger === 'promote') {
        await runDebouncedHomeStatsJob(env, ctx, normalized.enqueuedAt);
      } else {
        await runScheduledJob(env, ctx, job, normalized, message.attempts);
      }
      message.ack();
    } catch (error) {
      console.error(
        `queue: scheduled job "${job}" (trigger=${trigger}) threw on ${batch.queue} (retrying):`,
        error instanceof Error ? error.message : String(error),
      );
      // AECI-2391: spaced, not immediate, so the retries outlast a short D1 blip.
      message.retry({ delaySeconds: scheduledJobRetryDelaySeconds(message.attempts) });
    }
  }
};
