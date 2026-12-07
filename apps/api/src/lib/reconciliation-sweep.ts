/**
 * Request→Linear reconciliation sweep (AECI-214 / Phase 6.7) — the guaranteed
 * backstop behind `STAGE_1_PHASE_6_SPEC.md` §6.2/§6.4.
 *
 * On submit, `createLinearIssueForRequest()` (§6.4 / AECI-211) tries **once** to
 * create the Linear issue in `ctx.waitUntil()`. It never throws: on any failure
 * the `vendor_requests` row simply stays `open` / `linear_issue_id = null`. This
 * sweep is what makes that safe — a scheduled job (every 15 min, via the ADR-0013
 * cron→queue→consumer) that:
 *
 *   1. finds `open` requests with `linear_issue_id = null` older than
 *      `RECONCILE_STUCK_MINUTES`, and
 *   2. **retries §6.4 by re-invoking the same idempotent
 *      `createLinearIssueForRequest()`** (its read-guard + compare-and-set persist
 *      mean a re-fire never double-creates — §6.4's "Idempotent"), then
 *   3. for any request still failing AND older than `RECONCILE_PERSISTENT_MINUTES`,
 *      raises the §6.2 admin alert: a high-severity error log +
 *      `aeci.linear.reconcile.persistent_failure` count (the PostHog alert an
 *      operator pages on) and the `sendAdminAlert()` email seam.
 *
 * The two halves of step 3 have different cadences since AECI-854. The metric and
 * log fire on EVERY sweep, because they are the §6.2 guaranteed backstop. The
 * EMAIL fires only when a row crosses an age band (`crossedAlertBand`) — 60 min,
 * 6 h, then daily. Unthrottled it sent 96 identical messages a day per stuck row,
 * against a Resend account shared with the Supabase magic-link sender.
 * Since AECI-1203 the email also carries a send-ledger key naming each row's band,
 * so a queue retry or a double tick inside one window cannot send it twice.
 *
 * A CLAIM the sweep rescues sends `claim-submitted-alert` again, with the issue link,
 * under the SAME key as the submit-time send, `claim-submitted-alert:{requestId}`
 * (AECI-861, restored in the AECI-1197 review). The send ledger decides whether it
 * goes. A submit alert that was delivered, or whose outcome is `unknown`, still holds
 * the key, so this send is a `duplicate` and mails nobody. A submit alert Resend
 * refused released the key, so this send goes out and is the operator's first word
 * of the claim. At most one claim alert per request either way.
 *
 * Stateless + age-based — no attempt-counter column, no migration (consistent with
 * ADR 0013's "no DLQ; the cadence re-runs"). The two thresholds separate "retry
 * promptly" from "only alert once it's been failing a while," so a request that
 * merely missed its first on-submit attempt isn't alerted on.
 */

import { claimantTitle, type RequestKind, type RequestTargetType } from '@aeci/shared';
import {
  and,
  asc,
  count as countRows,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from 'drizzle-orm';
import { pairPathFor } from './integration-contests';

import { bandDigestKey, bandIndex, crossedBand } from './alert-bands';
import {
  sendAdminAlert,
  type AdminAlert,
  type AlertContext,
  type StuckRequestSummary,
} from './admin-alert';
import { sendClaimSubmittedNotification } from './email';
import { isProductionTier } from './notifications/delivery-policy';
import {
  createLinearIssueForContest,
  createLinearIssueForRequest,
  type ContestAppliedMode,
  drizzleContestLinearStore,
  drizzleLinearStore,
} from './linear';
import { NOTIFIED_REQUEST_KINDS } from './request-links';
import { claimTargetIsPureConnector } from './vendor-product-roles';
import type { Db } from '../db/client';
import {
  auditLog,
  connectorEvidencedPairs,
  integrationFieldChallenges,
  integrations,
  products,
  vendorRequests,
  vendors,
  workflowInstances,
} from '../db/schema';
import { logToPosthog, submitCount, submitGauge } from '../posthog';

const MINUTE_MS = 60_000;

/** A row open/unlinked older than this is **retried**. Matches the every-15-min
 *  cron cadence: a request whose on-submit creation failed is retried within ~15m. */
export const RECONCILE_STUCK_MINUTES = 15;

/** A row still failing AND older than this is **alerted on** (§6.2 admin alert).
 *  Longer than the retry threshold so a few sweeps elapse before we page. */
export const RECONCILE_PERSISTENT_MINUTES = 60;

/** Most stuck rows reconciled per sweep. A backstop bound — at the 15-min cadence
 *  the next tick continues the backlog; the sweep logs a warn when it caps (no
 *  silent truncation). */
export const RECONCILE_BATCH_CAP = 50;

/** How often the sweep runs, in minutes. MUST match `RECONCILE_CRON`
 *  (`lib/cron-schedules.ts`) — `reconciliation-sweep.spec.ts` asserts the pair,
 *  because the email throttle below is computed from it and a silent drift would
 *  either double-send or skip a band. */
export const RECONCILE_SWEEP_INTERVAL_MINUTES = 15;

/**
 * Age thresholds (minutes) at which a persistently-stuck row EMAILS the operator
 * (AECI-854). Past the last one it repeats daily.
 *
 * Before this, `sendAdminAlert` fired on every sweep that saw a persistent row —
 * 96 emails a day, per row, forever, with no acknowledged state and no backoff.
 * That is not a nuisance, it is a hazard: Supabase Auth sends magic links through
 * the SAME Resend account over custom SMTP (`docs/email.md`), so a long outage
 * could burn the account's allowance and stop sign-in.
 *
 * Stateless on purpose — no `alerted_at` column, no migration, consistent with
 * ADR 0013. A row is emailed when a threshold falls inside the window this sweep
 * covers, which is derivable from `created_at` and the cadence alone.
 */
export const ALERT_BANDS_MINUTES = [60, 360] as const;

/** Repeat interval (minutes) once past the last band — one email a day. */
export const ALERT_REPEAT_MINUTES = 1440;

/**
 * Did this row cross an alert threshold within the last `sinceMinutes`?
 *
 * Exported for the spec. `sinceMinutes` is the sweep cadence, so consecutive
 * sweeps tile the timeline without overlap: each threshold is crossed in exactly
 * one window, hence exactly one email.
 *
 * The trade this makes: a SKIPPED sweep (queue hiccup) can miss a band, deferring
 * that row's email to the next one. Accepted, because only the EMAIL is throttled —
 * `aeci.linear.reconcile.persistent_failure` and the `level:error` log still fire
 * on every sweep, so the PostHog alert and `/admin/requests` (the §6.2 "guaranteed
 * backstop") are completely unaffected.
 */
export function crossedAlertBand(ageMinutes: number, sinceMinutes: number): boolean {
  // The arithmetic moved to `lib/alert-bands.ts` under AECI-862, which needed the
  // same throttle with different bands. This signature and its spec are unchanged.
  return crossedBand(ageMinutes, sinceMinutes, ALERT_BANDS_MINUTES, ALERT_REPEAT_MINUTES);
}

// ─── Row shape the sweep reads ───────────────────────────────────────────────
// The subset of `vendor_requests` the sweep needs to find a stuck row and rebuild
// the §6.4 input. `createdAt` is ISO-8601 TEXT under D1 (not a `Date`), so the age
// math below parses it via `new Date(...)`.

type StuckRow = {
  id: string;
  kind: RequestKind;
  targetType: RequestTargetType;
  targetId: string;
  submitterEmail: string;
  submitterName: string | null;
  submitterRole: string | null;
  submitterTitle: string | null;
  /** AECI-861: needed by the rebuilt §6.4 issue, which silently dropped the
   *  AECI-847 LinkedIn row when the sweep created it rather than the request
   *  handler. */
  submitterLinkedinUrl: string | null;
  /** AECI-1364: the product page a claim came from, so the rebuilt issue and the
   *  recovery alert say "Came from" exactly as the submit-time ones do. */
  contextProductId: string | null;
  body: string;
  sourceUrl: string | null;
  domainMatch: string;
  /** Read for the recovery claim alert only. Passing it to `createIssue` would also
   *  post the §7.2 duplicate note, which is a separate decision. The email merely must
   *  not claim "no duplicate" about a row that has one. */
  duplicateOfRequestId: string | null;
  /** AECI-1366: the recovery alert names the owner routing as the submit-time one does. */
  routedToOwnersAt: string | null;
  createdAt: string;
};

// ─── Dependencies (injected for tests) ───────────────────────────────────────

export interface ReconcileDeps {
  /** The §6.4 retrier. Injected so the sweep's tests can drive cleared/failing
   *  outcomes without a real Linear transport. */
  createIssue?: typeof createLinearIssueForRequest;
  /** The §6.2 admin-alert email seam. Injected so tests can assert it fires on a
   *  persistent failure (the issue's "persistent failure emails" criterion). */
  sendAlert?: typeof sendAdminAlert;
  /** The claim-intake operator alert, re-sent under the submit's key when this sweep
   *  is what created the issue. Injected for the same reason as `sendAlert`. */
  sendClaimAlert?: typeof sendClaimSubmittedNotification;
  /** `now` for deterministic age math (mirrors `runDailySync(…, new Date())`). */
  now?: Date;
}

export interface ReconcileResult {
  /** True backlog size — all stuck rows past the threshold (the
   *  `aeci.linear.reconcile.stuck` gauge), which may exceed the per-sweep
   *  `RECONCILE_BATCH_CAP`. The retried/cleared/stillFailing counts below cover
   *  only the rows actually processed this sweep. */
  stuck: number;
  /** Rows we could rebuild + retried (resolved target + workflow). */
  retried: number;
  /** Rows linked after the retry. */
  cleared: number;
  /** Rows still `linear_issue_id = null` after the retry (includes un-rebuildable). */
  stillFailing: number;
  /** Still-failing rows older than `RECONCILE_PERSISTENT_MINUTES`. */
  persistent: number;
  /** Whether the admin-alert EMAIL seam was invoked this sweep. Since AECI-854
   *  this is band-throttled, so `persistent > 0 && alerted === false` is the normal
   *  steady state for a row that has already been reported. The metric and the
   *  error log are NOT throttled. */
  alerted: boolean;
}

// ─── The sweep ───────────────────────────────────────────────────────────────

/**
 * Run one reconciliation pass. Unexpected throws (a D1 read failure on the initial
 * query or the re-read) propagate to the queue consumer, which `retry()`s — the
 * whole sweep re-runs and `createLinearIssueForRequest`'s idempotency makes that
 * safe. Per-row errors are caught (logged + skipped) so one bad row never aborts
 * the batch.
 *
 * Two AECI-854 changes to know: the retrier's failure REASON is now carried into
 * the alert (it used to be discarded, so the email could only say "still failing"),
 * and the email itself is band-throttled while the metric and error log stay
 * per-sweep.
 */
export async function runReconciliationSweep(
  c: AlertContext,
  db: Db,
  deps: ReconcileDeps = {},
): Promise<ReconcileResult> {
  const createIssue = deps.createIssue ?? createLinearIssueForRequest;
  const sendAlert = deps.sendAlert ?? sendAdminAlert;
  const sendClaimAlert = deps.sendClaimAlert ?? sendClaimSubmittedNotification;
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();
  // `created_at` is ISO-8601 TEXT, which sorts/compares lexically, so the cutoff is
  // compared as a string. One predicate, used by both the batched fetch and the
  // unbounded backlog count, so the two can't drift.
  const cutoffIso = new Date(nowMs - RECONCILE_STUCK_MINUTES * MINUTE_MS).toISOString();
  const stuckWhere = and(
    eq(vendorRequests.status, 'open'),
    isNull(vendorRequests.linearIssueId),
    lt(vendorRequests.createdAt, cutoffIso),
  );

  const stuckRows = (await db.query.vendorRequests.findMany({
    columns: {
      id: true,
      kind: true,
      targetType: true,
      targetId: true,
      submitterEmail: true,
      submitterName: true,
      submitterRole: true,
      submitterTitle: true,
      submitterLinkedinUrl: true,
      contextProductId: true,
      body: true,
      sourceUrl: true,
      domainMatch: true,
      duplicateOfRequestId: true,
      routedToOwnersAt: true,
      createdAt: true,
    },
    where: stuckWhere,
    orderBy: asc(vendorRequests.createdAt),
    limit: RECONCILE_BATCH_CAP,
  })) as unknown as StuckRow[];

  // The gauge is the TRUE backlog, not this sweep's batch. `findMany` caps at
  // RECONCILE_BATCH_CAP, so when the cap is hit the real backlog may be larger —
  // count it (unbounded) rather than reporting a clamped cap that would plateau an
  // operator's "backlog size" view mid-incident. Below the cap the fetched rows ARE
  // the whole backlog, so skip the extra query. Always emit it (0 on a clean run)
  // so a no-data monitor can tell "ran clean" from "didn't run" (mirrors index-drift).
  const backlog =
    stuckRows.length < RECONCILE_BATCH_CAP
      ? stuckRows.length
      : ((await db.select({ value: countRows() }).from(vendorRequests).where(stuckWhere))[0]
          ?.value ?? 0);
  gauge(c, 'aeci.linear.reconcile.stuck', backlog);

  if (stuckRows.length === 0) {
    log(c, { level: 'info', message: 'aeci.linear.reconcile: no stuck requests' });
    return { stuck: 0, retried: 0, cleared: 0, stillFailing: 0, persistent: 0, alerted: false };
  }
  if (stuckRows.length === RECONCILE_BATCH_CAP) {
    log(c, {
      level: 'warn',
      message: `aeci.linear.reconcile: sweep hit the ${RECONCILE_BATCH_CAP}-row cap — ${backlog} stuck total; the next tick continues`,
    });
  }

  // Retry each, remembering the resolved target and the failure CAUSE for the
  // alert digest (AECI-854 — the digest used to carry neither, so its only
  // available wording was "still failing after retries").
  const targetNames = new Map<string, string | null>();
  const targetSlugs = new Map<string, string | null>();
  const reasons = new Map<string, string | null>();
  const wasRetried = new Set<string>();
  let retried = 0;
  for (const row of stuckRows) {
    try {
      const target = await resolveTargetById(db, row.targetType, row.targetId);
      targetNames.set(row.id, target?.name ?? null);
      targetSlugs.set(row.id, target?.slug ?? null);
      const workflow = await db.query.workflowInstances.findFirst({
        columns: { id: true },
        where: eq(workflowInstances.entityId, row.id),
      });
      if (!target || !workflow) {
        // Can't rebuild the §6.4 input (target row gone, or no workflow instance) —
        // skip; it stays counted as still-failing below. NOT retried, and the
        // digest now says so rather than claiming a retry that never ran.
        reasons.set(row.id, !target ? 'target_missing' : 'workflow_missing');
        log(c, {
          level: 'warn',
          message: `aeci.linear.reconcile: cannot rebuild request ${row.id} (${
            !target ? 'target missing' : 'workflow missing'
          }) — skipping`,
        });
        continue;
      }
      // AECI-1364: a product that has since gone just drops the "Came from" line.
      const contextProduct = row.contextProductId
        ? await resolveTargetById(db, 'product', row.contextProductId)
        : null;
      retried++;
      wasRetried.add(row.id);
      // Idempotent retry of §6.4 — the same function the request handler runs.
      // `drizzleLinearStore` adapts the Drizzle `db` to the ORM-neutral
      // `LinearRequestStore` seam `createLinearIssueForRequest` persists through.
      const outcome = await createIssue(c, drizzleLinearStore(db, 'linear-reconcile-sweep'), {
        notification: 'linear-request-issue',
        requestId: row.id,
        workflowId: workflow.id,
        kind: row.kind,
        targetType: row.targetType,
        targetName: target.name,
        slug: target.slug,
        submitterEmail: row.submitterEmail,
        submitterName: row.submitterName,
        submitterTitle: claimantTitle(row.submitterTitle, row.submitterRole),
        submitterLinkedinUrl: row.submitterLinkedinUrl,
        contextProduct,
        body: row.body,
        sourceUrl: row.sourceUrl,
        domainMatch: row.domainMatch,
      });
      // `createLinearIssueForRequest` never throws, so the reason arrives here as a
      // value. `no_api_key` is the one the old `void` signature could never surface
      // anywhere, in the email OR in PostHog (AECI-851).
      if (outcome?.status === 'failed') reasons.set(row.id, outcome.reason);

      // A claim rescued here sends the claim alert under the submit's own key (see
      // the header). The ledger turns it into a `duplicate` when the submit alert was
      // delivered or its outcome is unknown, and lets it through when Resend refused
      // the submit alert. AECI-1203 had removed this send outright, which lost the
      // only claim alert whenever the submit-time one failed. Fail-open and awaited
      // inside the per-row `try`, so a mail error never aborts the batch.
      if (outcome?.status === 'created' && NOTIFIED_REQUEST_KINDS.has(row.kind)) {
        await sendClaimAlert(c, {
          // AECI-1367: the same connector flag the intake send carries. Never throws.
          connectorVendor: await claimTargetIsPureConnector(db, row.targetType, row.targetId),
          dedupeKey: `claim-submitted-alert:${row.id}`,
          entity: { type: 'vendor_request', id: row.id },
          requestId: row.id,
          targetName: target.name,
          targetType: row.targetType,
          slug: target.slug,
          submitterEmail: row.submitterEmail,
          submitterName: row.submitterName,
          submitterTitle: claimantTitle(row.submitterTitle, row.submitterRole),
          submitterLinkedinUrl: row.submitterLinkedinUrl,
          contextProduct,
          domainMatch: row.domainMatch,
          duplicateOfRequestId: row.duplicateOfRequestId,
          linearIssueUrl: outcome.issueUrl,
          routedToOwnersAt: row.routedToOwnersAt,
        });
      }
    } catch (error) {
      // A per-row read error must not abort the rest of the batch.
      if (!targetNames.has(row.id)) targetNames.set(row.id, null);
      if (!targetSlugs.has(row.id)) targetSlugs.set(row.id, null);
      reasons.set(row.id, 'retry_errored');
      log(c, {
        level: 'warn',
        message: `aeci.linear.reconcile: retry for request ${row.id} errored: ${errMsg(error)}`,
      });
    }
  }

  // Re-read which swept rows are STILL unlinked — those are this round's failures
  // (createLinearIssueForRequest links by compare-and-set on success).
  const sweptIds = stuckRows.map((r) => r.id);
  const stillFailingIds = new Set(
    (
      await db.query.vendorRequests.findMany({
        columns: { id: true },
        where: and(inArray(vendorRequests.id, sweptIds), isNull(vendorRequests.linearIssueId)),
      })
    ).map((r) => r.id),
  );

  const cleared = sweptIds.length - stillFailingIds.size;
  const stillFailing = stillFailingIds.size;
  if (cleared > 0) count(c, 'aeci.linear.reconcile.attempt', cleared, ['outcome:cleared']);
  if (stillFailing > 0) {
    count(c, 'aeci.linear.reconcile.attempt', stillFailing, ['outcome:still_failing']);
  }

  // Persistent failures: still unlinked AND older than the persistent threshold.
  const persistentCutoffMs = nowMs - RECONCILE_PERSISTENT_MINUTES * MINUTE_MS;
  const persistentRows: StuckRequestSummary[] = stuckRows
    .filter(
      (r) => stillFailingIds.has(r.id) && new Date(r.createdAt).getTime() < persistentCutoffMs,
    )
    .map((r) => ({
      requestId: r.id,
      kind: r.kind,
      targetType: r.targetType,
      targetName: targetNames.get(r.id) ?? null,
      targetSlug: targetSlugs.get(r.id) ?? null,
      ageMinutes: Math.floor((nowMs - new Date(r.createdAt).getTime()) / MINUTE_MS),
      retried: wasRetried.has(r.id),
      reason: reasons.get(r.id) ?? null,
    }));

  let alerted = false;
  // AECI-1198: `LINEAR_API_KEY` is production-only, so on any other tier without it
  // every request is stuck by design.
  const stuckByDesign = !isProductionTier(c.env) && !c.env.LINEAR_API_KEY;
  if (persistentRows.length > 0) {
    // The metric + log fire on EVERY sweep, unthrottled. They are the §6.2 guaranteed
    // backstop and the PostHog alert's input, so the AECI-854 email throttle below
    // must never gate them. The log is `error`, except where the rows are stuck by
    // design: there it was a false error every 15 minutes, so it is `info`.
    count(c, 'aeci.linear.reconcile.persistent_failure', persistentRows.length, []);
    log(c, {
      level: stuckByDesign ? 'info' : 'error',
      message: `aeci.linear.reconcile.persistent_failure: ${persistentRows.length} request(s) stuck >${RECONCILE_PERSISTENT_MINUTES}m and still failing — Linear issue creation is not recovering`,
      request_ids: persistentRows.map((r) => r.requestId),
      reasons: persistentRows.map((r) => r.reason ?? 'unknown'),
    });

    // The EMAIL is throttled to the age bands (AECI-854). Unthrottled this sent 96
    // identical messages a day per row, sharing a Resend account with the Supabase
    // magic-link sender.
    const emailRows = persistentRows.filter((r) =>
      crossedAlertBand(r.ageMinutes, RECONCILE_SWEEP_INTERVAL_MINUTES),
    );
    // The bands are stateless, so a queue retry or a second cron tick in the same
    // window crosses the same band again. The key names each row's band (AECI-1203),
    // so the send ledger refuses the repeat.
    const dedupeKey = bandDigestKey(
      'stuck-request-alert',
      emailRows.map((r) => ({
        requestId: r.requestId,
        band: bandIndex(r.ageMinutes, ALERT_BANDS_MINUTES, ALERT_REPEAT_MINUTES) ?? 0,
      })),
    );
    if (emailRows.length > 0 && stuckByDesign) {
      // AECI-1198: `LINEAR_API_KEY` is production-only, so on any other tier every
      // request is stuck by design and the email is daily noise to the support
      // inbox. The metric and error log above still fire.
      log(c, {
        level: 'info',
        message: `aeci.linear.reconcile: ${emailRows.length} row(s) crossed an alert band, email skipped — Linear is not configured on this tier`,
      });
    } else if (emailRows.length > 0) {
      const alert: AdminAlert = { kind: 'stuck_requests', rows: emailRows, dedupeKey };
      await sendAlert(c, alert);
      alerted = true;
    } else {
      log(c, {
        level: 'info',
        message: `aeci.linear.reconcile: ${persistentRows.length} persistent row(s), none crossed an alert band this sweep — email suppressed`,
      });
    }
  }

  log(c, {
    level: stillFailing > 0 ? 'warn' : 'info',
    message: `aeci.linear.reconcile: stuck=${backlog} retried=${retried} cleared=${cleared} still_failing=${stillFailing} persistent=${persistentRows.length}`,
  });

  return {
    stuck: backlog,
    retried,
    cleared,
    stillFailing,
    persistent: persistentRows.length,
    alerted,
  };
}

// ─── The contest pass (AECI-1008) ────────────────────────────────────────────

export interface ContestReconcileDeps {
  createIssue?: typeof createLinearIssueForContest;
  now?: Date;
}

export interface ContestReconcileResult {
  /** AECi-accepted contests with no issue id, older than the retry threshold. */
  stuck: number;
  retried: number;
  cleared: number;
  stillFailing: number;
}

/**
 * Retry the `REVIEW - ` issue for AECi-accepted contests that still have none
 * (AECI-1008 / `STAGE_1_PHASE_6_SPEC.md` §6.4, the Phase 6.7 sweep).
 *
 * The admin accept files the issue once, in `ctx.waitUntil`, and
 * `createLinearIssueForContest` never throws, so a failure leaves
 * `upstream_linear_issue_id = null`. This pass is the backstop, on the same
 * 15-minute tick as the request sweep and with the same thresholds and cap.
 *
 * It is deliberately smaller than the request pass. There is no operator email:
 * the accept has already been recorded and the admin who made it is looking at
 * the row, and `aeci.linear.issue{kind:contest,outcome:failed}` plus the `warn` log
 * below carry the signal. It never touches `vendor_requests` or
 * `workflow_instances.linear_issue_id`, so the webhook cannot resolve a contest
 * issue to a request.
 *
 * Idempotent for the same reason the request pass is: the read-guard plus the
 * compare-and-set persist mean a re-run never files a second issue.
 */
export async function runContestIssueReconciliation(
  c: AlertContext,
  db: Db,
  deps: ContestReconcileDeps = {},
): Promise<ContestReconcileResult> {
  const createIssue = deps.createIssue ?? createLinearIssueForContest;
  const now = deps.now ?? new Date();
  const cutoffIso = new Date(now.getTime() - RECONCILE_STUCK_MINUTES * MINUTE_MS).toISOString();

  const rows = await db
    .select({
      id: integrationFieldChallenges.id,
      integrationId: integrationFieldChallenges.integrationId,
      field: integrationFieldChallenges.field,
      currentValue: integrationFieldChallenges.currentValue,
      proposedValue: integrationFieldChallenges.proposedValue,
      reason: integrationFieldChallenges.reason,
      decisionNote: integrationFieldChallenges.decisionNote,
      submitterVendorId: integrationFieldChallenges.submitterVendorId,
      evidencedPairId: integrationFieldChallenges.evidencedPairId,
      // AECI-1092: a contest sits on an `integrations` row or on an evidenced pair,
      // so both anchors are LEFT-joined and exactly one matches (the anchor CHECK).
      integrationName: sql<
        string | null
      >`coalesce(${integrations.name}, ${connectorEvidencedPairs.name})`,
      sourceProductId: sql<
        string | null
      >`coalesce(${integrations.sourceProductId}, ${connectorEvidencedPairs.productAId})`,
      targetProductId: sql<
        string | null
      >`coalesce(${integrations.targetProductId}, ${connectorEvidencedPairs.productBId})`,
      connectorProductId: connectorEvidencedPairs.connectorProductId,
    })
    .from(integrationFieldChallenges)
    .leftJoin(integrations, eq(integrations.id, integrationFieldChallenges.integrationId))
    .leftJoin(
      connectorEvidencedPairs,
      eq(connectorEvidencedPairs.id, integrationFieldChallenges.evidencedPairId),
    )
    .where(
      and(
        // A contest whose anchor row is gone has nothing to file against.
        or(isNotNull(integrations.id), isNotNull(connectorEvidencedPairs.id)),
        // AECi-decided: AECi-routed, or a stranded owner-routed row (AECI-1005).
        or(
          eq(integrationFieldChallenges.routedTo, 'aeci'),
          and(
            eq(integrationFieldChallenges.routedTo, 'owner'),
            isNull(integrationFieldChallenges.ownerVendorId),
          ),
        ),
        eq(integrationFieldChallenges.status, 'accepted'),
        isNull(integrationFieldChallenges.upstreamLinearIssueId),
        lt(integrationFieldChallenges.decidedAt, cutoffIso),
      ),
    )
    .orderBy(asc(integrationFieldChallenges.decidedAt))
    .limit(RECONCILE_BATCH_CAP);

  if (rows.length === 0) return { stuck: 0, retried: 0, cleared: 0, stillFailing: 0 };

  const productIds = [
    ...new Set(
      rows.flatMap((r) =>
        [r.sourceProductId, r.targetProductId, r.connectorProductId].filter(
          (id): id is string => id !== null,
        ),
      ),
    ),
  ];
  const vendorIds = [
    ...new Set(
      rows.flatMap((r) => [
        r.submitterVendorId,
        ...(r.field === 'owner'
          ? [r.currentValue, r.proposedValue].filter((v): v is string => v !== null)
          : []),
      ]),
    ),
  ];
  const [productRows, vendorRows] = await Promise.all([
    db
      .select({ id: products.id, name: products.name, slug: products.slug })
      .from(products)
      .where(inArray(products.id, productIds)),
    db
      .select({ id: vendors.id, name: vendors.companyName })
      .from(vendors)
      .where(inArray(vendors.id, vendorIds)),
  ]);
  const productById = new Map(productRows.map((p) => [p.id, p]));
  const vendorName = new Map(vendorRows.map((v) => [v.id, v.name]));
  // AECI-1005: what the accept wrote here decides the issue's title and closing lines,
  // and only the decision's own audit row records it (`metadata.appliedMode`). A row
  // decided before AECI-1005 has none and files the original wording.
  const appliedModeById = new Map<string, ContestAppliedMode>();
  const decisionAudits = await db
    .select({ entityId: auditLog.entityId, metadata: auditLog.metadata })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, 'integration.contest.accepted'),
        inArray(
          auditLog.entityId,
          rows.map((r) => r.id),
        ),
      ),
    );
  for (const entry of decisionAudits) {
    const mode = (entry.metadata as { appliedMode?: unknown } | null)?.appliedMode;
    if (
      entry.entityId &&
      (mode === 'upstream-only' || mode === 'applied-here' || mode === 'owner-recorded')
    ) {
      appliedModeById.set(entry.entityId, mode);
    }
  }

  let retried = 0;
  let cleared = 0;
  for (const row of rows) {
    const source = row.sourceProductId ? productById.get(row.sourceProductId) : undefined;
    const target = row.targetProductId ? productById.get(row.targetProductId) : undefined;
    const anchorId = row.evidencedPairId ?? row.integrationId;
    if (!source || !target || !anchorId) continue;
    retried++;
    try {
      const outcome = await createIssue(
        c,
        drizzleContestLinearStore(db, 'contest-reconcile-sweep'),
        {
          notification: 'linear-contest-issue',
          contestId: row.id,
          integrationId: anchorId,
          ...(row.evidencedPairId
            ? {
                anchor: 'evidenced_pair' as const,
                connectorProductName: row.connectorProductId
                  ? (productById.get(row.connectorProductId)?.name ?? null)
                  : null,
              }
            : {}),
          integrationName: row.integrationName,
          sourceProductName: source.name,
          targetProductName: target.name,
          pairPath: pairPathFor([source.slug, target.slug]),
          field: row.field,
          currentValue: row.currentValue,
          acceptedValue: row.proposedValue,
          currentLabel:
            row.field === 'owner' && row.currentValue ? vendorName.get(row.currentValue) : null,
          acceptedLabel:
            row.field === 'owner' && row.proposedValue ? vendorName.get(row.proposedValue) : null,
          submitterVendorName: vendorName.get(row.submitterVendorId) ?? row.submitterVendorId,
          reason: row.reason,
          adminNote: row.decisionNote,
          appliedMode: appliedModeById.get(row.id) ?? 'upstream-only',
        },
      );
      if (outcome.status !== 'failed') cleared++;
    } catch (error) {
      log(c, {
        level: 'warn',
        message: `aeci.linear.reconcile: contest ${row.id} retry errored: ${errMsg(error)}`,
      });
    }
  }
  const stillFailing = rows.length - cleared;
  if (cleared > 0) {
    count(c, 'aeci.linear.reconcile.attempt', cleared, ['outcome:cleared', 'kind:contest']);
  }
  if (stillFailing > 0) {
    count(c, 'aeci.linear.reconcile.attempt', stillFailing, [
      'outcome:still_failing',
      'kind:contest',
    ]);
  }
  log(c, {
    level: stillFailing > 0 ? 'warn' : 'info',
    message: `aeci.linear.reconcile: contests stuck=${rows.length} retried=${retried} cleared=${cleared} still_failing=${stillFailing}`,
  });
  return { stuck: rows.length, retried, cleared, stillFailing };
}

/**
 * Resolve a `vendor_requests.target_id` back to its display name + slug — the
 * reverse of `routes/requests.ts`'s `resolveTarget` (which goes slug → id/name).
 * Products carry `name`, vendors `company_name`. `null` if the target row is gone.
 */
async function resolveTargetById(
  db: Db,
  targetType: RequestTargetType,
  targetId: string,
): Promise<{ name: string; slug: string } | null> {
  if (targetType === 'product') {
    const row = await db.query.products.findFirst({
      columns: { name: true, slug: true },
      where: eq(products.id, targetId),
    });
    return row ? { name: row.name, slug: row.slug } : null;
  }
  const row = await db.query.vendors.findFirst({
    columns: { companyName: true, slug: true },
    where: eq(vendors.id, targetId),
  });
  return row ? { name: row.companyName, slug: row.slug } : null;
}

// ─── Telemetry (wrapped so it never breaks the sweep) ─────────────────────────

function gauge(c: AlertContext, metric: string, value: number): void {
  try {
    submitGauge(c.executionCtx, c.env, c.req.raw, metric, value, []);
  } catch {
    // Telemetry must never break the sweep.
  }
}

function count(c: AlertContext, metric: string, value: number, tags: string[]): void {
  try {
    submitCount(c.executionCtx, c.env, c.req.raw, metric, value, tags);
  } catch {
    // Telemetry must never break the sweep.
  }
}

function log(
  c: AlertContext,
  entry: { level: 'info' | 'warn' | 'error'; message: string } & Record<string, unknown>,
): void {
  try {
    logToPosthog(c.executionCtx, c.env, c.req.raw, { source: 'reconcile', ...entry });
  } catch {
    console[entry.level === 'error' ? 'error' : 'warn'](`reconcile: ${entry.message}`);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
