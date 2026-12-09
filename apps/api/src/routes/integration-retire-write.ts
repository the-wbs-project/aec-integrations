/**
 * The retire and restore write, shared by the owner routes (AECI-1010,
 * `vendor-integration-retire.ts`) and the admin routes (AECI-1046,
 * `admin-integration-retire.ts`). `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.6.
 *
 * Each route keeps its own gate and its own refusal ladder. What they share is
 * everything after "this caller may do this":
 *
 * - {@link buildRetireBatch}: the one `db.batch`. The guarded UPDATE of `retired_at`,
 *   `retired_by` and `updated_at`, `retireRaceSentinel` right after it, then on a
 *   retire every open contest closed as `withdrawn` (guarded UPDATE, sentinel,
 *   workflow closure, audit row, a `closed_by_retire` notice to the submitter), then
 *   `noOpenContestsSentinel`, then every open private row thread on the row's claims
 *   closed `retired` (guarded UPDATE, sentinel, `thread.closed` audit row, AECI-1536)
 *   and `noOpenThreadsOnAnchorSentinel`, then the `integration.retired` / `integration.restored`
 *   audit row and one `notification.sent` row per recipient, then both endpoints'
 *   `integration_count` recomputed over the row as the batch leaves it.
 * - {@link buildPairRetireBatch} (AECI-1091): the same batch for a
 *   `connector_evidenced_pairs` row. Soft retire only, entity type
 *   `connector_evidenced_pair`, three count recomputes (the connector too), and the
 *   pair's own contests (`evidenced_pair_id`, AECI-1092) closed on retire.
 * - {@link afterRetireCommit}: the post-commit tail. A by-id Algolia sync of the
 *   integration, both products and the owner vendor behind promote's `dispatchHook`
 *   watchdog, the queue purge, the recrawl buffer and the PostHog audit forward.
 *
 * The caller supplies the extra UPDATE guard, because that is where the two routes
 * differ: the owner route requires `built_by_vendor_id = caller` and a claim, the
 * admin route requires the row to be vendor-held, and each restore requires the
 * retire to be its own kind.
 */

import {
  REASON_VISIBILITY_VENDOR,
  vendorVisibleReason,
  type CachePurgeSource,
  type IntegrationContestField,
  type IntegrationRetireEvent,
  type IntegrationRetiredBy,
} from '@aeci/shared';
import type { AlgoliaEnv } from '@aeci/shared/algolia';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { and, eq, isNotNull, isNull, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import { connectorEvidencedPairs, integrationFieldChallenges, integrations } from '../db/schema';
import { syncIndexTargets, type IndexTargetIds } from '../lib/algolia-sync';
import { emitAlgoliaSyncMetrics } from '../lib/algolia-sync-metrics';
import { guardAlgoliaWrite } from '../lib/algolia-write-guard';
import { auditInsert, type BatchStmt } from '../lib/audit';
import {
  noOpenThreadsOnAnchorSentinel,
  threadCloseStatements,
  type OpenThread,
} from '../lib/claim-thread-lifecycle';
import {
  CONTEST_ENTITY_TYPE,
  contestNotificationAudit,
  contestStillOpenSentinel,
  type ContestAnchor,
} from '../lib/integration-contests';
import {
  EVIDENCED_PAIR_ANCHOR,
  EVIDENCED_PAIR_ENTITY_TYPE,
  INTEGRATION_RESTORED_ACTION,
  INTEGRATION_RETIRED_ACTION,
  noOpenContestsSentinel,
  RETIRE_CLOSED_CONTEST_REASON,
  retireNotificationAudit,
  retireRaceSentinel,
  type openContestsOn,
  type RetireNotificationMetadata,
} from '../lib/integration-retire';
import { retireMoveRequestCloses, type MoveRequestRow } from '../lib/integration-move-requests';
import { publicSiteBase } from '../lib/public-urls';
import { integrationCountRecomputeStmt } from '../lib/recompute-counts';
import { taxonomyCountRecomputeStmts } from '../lib/taxonomy-counts';
import { isConnectorPoweredEdge } from '../lib/connector-powered';
import { logToPosthog, submitCount, submitDistribution, submitMetricsBatch } from '../posthog';
import { dispatchHook, type PromoteRunCtx } from './promote';
import { pairCacheTag } from './promote-pair';
import { closeWorkflow } from './vendor-contests';
import { attestationEditRecrawl } from './vendor-recrawl';
import {
  afterVendorWrite,
  recrawlEnabled,
  withRecrawlProduct,
  type VendorContext,
} from './vendor-shared';
import type { VendorPlanSnapshot } from '@aeci/shared/entitlements';

export type RetireMode = 'retire' | 'restore';
type IntegrationRow = typeof integrations.$inferSelect;
type OpenContest = Awaited<ReturnType<typeof openContestsOn>>[number];

export interface RetireBatchInput {
  mode: RetireMode;
  row: IntegrationRow;
  now: string;
  actor: { actorId: string | null; actorType: AuditLogEntry['actorType'] };
  /** Who is acting. Written to `retired_by` on a retire; restore clears it. */
  retiredBy: IntegrationRetiredBy;
  /** `metadata.source` on every audit row the batch writes. */
  source: string;
  /** Extra `metadata` on the integration audit row. Each contest audit row gets the
   *  same keys except `reason`, which stays on the integration's row. */
  metadata: Record<string, unknown>;
  /** The route's own UPDATE guard, beside the retired-state guard this builds. */
  guard: SQL;
  /** The open contests to close (a retire). Empty on a restore. */
  contests: readonly OpenContest[];
  /** The open private row threads on the row's claims, from `openThreadsOnAnchor`
   *  (a retire, AECI-1536). Empty on a restore: a restore reopens none (§15.10). */
  threads: readonly OpenThread[];
  /** The open move requests on the row, from `openMoveRequestsOn` (a retire,
   *  AECI-2449, §4.9.8). Each closes `closed` in the retire batch. Empty on a restore. */
  moveRequests: readonly MoveRequestRow[];
  /** The acting vendor (the owner), or `null` for an admin. A contest it filed
   *  itself gets no closed-by-retire notice. */
  actingVendorId: string | null;
  /** Vendor ids that get a `notification.sent` row, already de-duplicated. */
  recipients: readonly string[];
  owner: { id: string | null; name: string | null };
  /** The owner's plan at write time (AECI-1193): the vendor session's on an owner
   *  retire, `licensePlanSnapshot(loadVendorLicenses(owner))` on an admin one. Ignored
   *  when there is no owner. */
  ownerPlan: VendorPlanSnapshot | null;
  /** The plan of the owner's cause product (AECI-1376), the endpoint whose license
   *  decides resubmission: `sessionProductPlan` on an owner retire. Absent on an
   *  admin retire, and when the owner sells neither endpoint. */
  causeProductPlan?: VendorPlanSnapshot | null;
  pairSlugs: readonly [string, string] | null;
  /** AECI-2170: the accepted existence report this retire carries out. Written on the
   *  OWNER's notice beside the reason, so the portal can say why. Absent otherwise. */
  existenceReportId?: string;
}

/**
 * The `vendor_id` and plan every non-notification row of a retire carries
 * (AECI-1192): the OWNER holding the row, never a contest submitter. NULL when no
 * owner is on file.
 */
function ownerStamp(
  input: Pick<RetireBatchInput, 'owner' | 'ownerPlan' | 'causeProductPlan'>,
): Pick<AuditLogEntry, 'vendorId' | 'vendorPlan' | 'productPlan'> {
  if (!input.owner.id) return { vendorId: null, vendorPlan: null };
  return {
    vendorId: input.owner.id,
    vendorPlan: input.ownerPlan,
    ...(input.causeProductPlan ? { productPlan: input.causeProductPlan } : {}),
  };
}

export interface RetireBatch {
  stmts: BatchStmt[];
  audits: AuditLogEntry[];
  retiredAt: string | null;
  retiredBy: IntegrationRetiredBy | null;
  withdrawnContestIds: string[];
  productIds: string[];
}

/**
 * The reason on one recipient's notice (AECI-1159): AECi's vendor-visible reason, on
 * an AECi retire or restore, to the OWNER only. The endpoint vendors' notices stay
 * generic, and an owner retire carries none. Read through `vendorVisibleReason`, so
 * only metadata carrying the `reasonVisibility: 'vendor'` marker yields one.
 */
function ownerNoticeReason(
  input: Pick<RetireBatchInput, 'retiredBy' | 'owner' | 'metadata' | 'existenceReportId'>,
  recipient: string,
): Pick<RetireNotificationMetadata, 'reason' | 'reasonVisibility' | 'existenceReportId'> {
  if (input.retiredBy !== 'aeci' || recipient !== input.owner.id) return {};
  const reason = vendorVisibleReason(input.metadata);
  return {
    ...(reason ? { reason, reasonVisibility: REASON_VISIBILITY_VENDOR } : {}),
    // AECI-2170: the owner learns the retire carried out an accepted existence report.
    ...(input.existenceReportId ? { existenceReportId: input.existenceReportId } : {}),
  };
}

export function buildRetireBatch(db: Db, input: RetireBatchInput): RetireBatch {
  const { mode, row, now, actor, contests, pairSlugs } = input;
  const integrationId = row.id;
  const retiredAt = mode === 'retire' ? now : null;
  const retiredBy = mode === 'retire' ? input.retiredBy : null;
  const event: IntegrationRetireEvent = mode === 'retire' ? 'retired' : 'restored';
  const withdrawnContestIds = contests.map((contest) => contest.id);

  const integrationAudit: AuditLogEntry = {
    ...actor,
    action: mode === 'retire' ? INTEGRATION_RETIRED_ACTION : INTEGRATION_RESTORED_ACTION,
    entityType: 'integration',
    entityId: integrationId,
    ...ownerStamp(input),
    beforeState: { retired_at: row.retiredAt, retired_by: row.retiredBy },
    afterState: { retired_at: retiredAt, retired_by: retiredBy },
    metadata: {
      source: input.source,
      ...input.metadata,
      retiredBy: input.retiredBy,
      // On a connector-powered row, the carve-out markers the AECI-1089 claim and the
      // AECI-1090 edit write (AECI-1091 review).
      ...(isConnectorPoweredEdge(row) ? { connectorPowered: true, anchor: 'integration' } : {}),
      ...(mode === 'retire' ? { withdrawnContestIds } : {}),
    },
  };
  const notices = input.recipients.map((recipient) =>
    retireNotificationAudit('portal-integration-retire', actor, {
      event,
      retiredBy: input.retiredBy,
      vendorId: recipient,
      integrationId,
      integrationName: row.name,
      ownerVendorId: input.owner.id,
      ownerName: input.owner.name,
      pairSlugs,
      ...ownerNoticeReason(input, recipient),
    }),
  );

  const stmts: BatchStmt[] = [
    db
      .update(integrations)
      .set({ retiredAt, retiredBy, updatedAt: now })
      .where(
        and(
          eq(integrations.id, integrationId),
          mode === 'retire' ? isNull(integrations.retiredAt) : isNotNull(integrations.retiredAt),
          // AECI-2042: a veto that lands mid-restore aborts it. Both restores refuse a
          // vetoed row up front; this holds the rule at commit.
          mode === 'restore' ? isNull(integrations.vetoedAt) : undefined,
          input.guard,
        ),
      ),
    // Immediately after the guarded UPDATE: a lost race aborts the batch here.
    retireRaceSentinel(db),
  ];
  // Retire closes every open contest on the row as withdrawn (ruled 2026-09-22).
  const closes = contestCloseStatements(db, input, contests, {
    anchor: { kind: 'integration', id: integrationId },
    rowName: row.name,
  });
  stmts.push(...closes.stmts);
  // AECI-1536: and every open thread on the row's claims closes `retired` (§15.10).
  const threadCloses = retireThreadCloses(db, input, integrationId);
  stmts.push(...threadCloses.stmts);
  // AECI-2449 (§4.9.8): and every open move request on it closes `closed`.
  const requestCloses = retireRequestCloses(db, input, integrationId);
  stmts.push(...requestCloses.stmts);
  const audits: AuditLogEntry[] = [
    ...closes.audits,
    ...threadCloses.audits,
    ...requestCloses.audits,
  ];

  audits.unshift(integrationAudit, ...notices);
  stmts.push(auditInsert(db, integrationAudit), ...notices.map((n) => auditInsert(db, n)));

  // Last: both endpoints' counts, recomputed over the row as this batch leaves it.
  // Committed with the retire, so the purge after commit can never race a stale count.
  const productIds = [...new Set([row.sourceProductId, row.targetProductId])];
  for (const productId of productIds) stmts.push(integrationCountRecomputeStmt(db, productId));
  // AECI-2257: and the stored taxonomy term counts, which count live integrations too.
  stmts.push(...taxonomyCountRecomputeStmts(db));

  return { stmts, audits, retiredAt, retiredBy, withdrawnContestIds, productIds };
}

/**
 * The contest closes a retire writes, on either anchor (AECI-1010; the pair anchor
 * since AECI-1091 over AECI-1092's `evidenced_pair_id`). For each open contest: its
 * guarded UPDATE to `withdrawn` and `contestStillOpenSentinel`, the workflow closure,
 * an `integration.contest.withdrawn` audit row and a `closed_by_retire` notice to the
 * submitter vendor (unless it is the acting vendor). Then, on a retire,
 * `noOpenContestsSentinel` over the same anchor column, so a contest filed between the
 * read and the batch aborts it. Restore passes no contests and gets no sentinel.
 */
function contestCloseStatements(
  db: Db,
  input: Pick<
    RetireBatchInput,
    | 'mode'
    | 'now'
    | 'actor'
    | 'source'
    | 'metadata'
    | 'actingVendorId'
    | 'retiredBy'
    | 'pairSlugs'
    | 'owner'
    | 'ownerPlan'
    | 'causeProductPlan'
  >,
  contests: readonly OpenContest[],
  target: { anchor: ContestAnchor; rowName: string | null },
): { stmts: BatchStmt[]; audits: AuditLogEntry[] } {
  const { now, actor, pairSlugs } = input;
  const { anchor } = target;
  const stmts: BatchStmt[] = [];
  const audits: AuditLogEntry[] = [];

  // The admin's reason (AECI-1046) belongs on the row's audit row only, with its
  // vendor-visibility marker and internal note (AECI-1159). The contest rows and their
  // workflow transitions carry the fixed retire reason.
  const {
    reason: _adminReason,
    reasonVisibility: _reasonVisibility,
    internalNote: _internalNote,
    ...contestExtra
  } = input.metadata;

  for (const contest of contests) {
    const metadata = {
      source: input.source,
      ...contestExtra,
      contestId: contest.id,
      // `integrationId` names the anchor row in either table, as the contest
      // notification does; a pair adds `anchor` (AECI-1092).
      integrationId: anchor.id,
      ...(anchor.kind === 'evidenced_pair'
        ? { anchor: EVIDENCED_PAIR_ANCHOR, connectorPowered: true }
        : {}),
      field: contest.field,
      reason: RETIRE_CLOSED_CONTEST_REASON,
    };
    const contestAudit: AuditLogEntry = {
      ...actor,
      action: 'integration.contest.withdrawn',
      entityType: CONTEST_ENTITY_TYPE,
      entityId: contest.id,
      ...ownerStamp(input),
      beforeState: { status: 'open' },
      afterState: { status: 'withdrawn' },
      metadata,
    };
    // The submitter learns why its contest closed: a `contest` row with the
    // `closed_by_retire` event, addressed to the submitter vendor, in the same batch.
    const submitterNotice =
      contest.submitterVendorId !== input.actingVendorId
        ? contestNotificationAudit('portal-contest-closed-by-retire', actor, {
            vendorId: contest.submitterVendorId,
            contestId: contest.id,
            integrationId: anchor.id,
            ...(anchor.kind === 'evidenced_pair' ? { anchor: 'evidenced_pair' as const } : {}),
            integrationName: target.rowName,
            field: contest.field as IntegrationContestField,
            event: 'closed_by_retire',
            // AECI-1046: the submitter is told who retired it. No reason travels here.
            retiredBy: input.retiredBy,
            pairSlugs,
          })
        : null;
    audits.push(contestAudit, ...(submitterNotice ? [submitterNotice] : []));
    const workflow = closeWorkflow(
      db,
      contest,
      'withdrawn',
      { actorId: actor.actorId, reason: RETIRE_CLOSED_CONTEST_REASON, metadata },
      now,
    );
    stmts.push(
      db
        .update(integrationFieldChallenges)
        .set({ status: 'withdrawn', updatedAt: now })
        .where(
          and(
            eq(integrationFieldChallenges.id, contest.id),
            eq(integrationFieldChallenges.status, 'open'),
          ),
        ),
      contestStillOpenSentinel(db, contest.id),
      ...workflow.stmts,
      auditInsert(db, contestAudit),
      ...(submitterNotice ? [auditInsert(db, submitterNotice)] : []),
    );
  }
  if (input.mode === 'retire') stmts.push(noOpenContestsSentinel(db, anchor));
  return { stmts, audits };
}

/**
 * The thread closes a retire writes, on either anchor (AECI-1536,
 * `STAGE_2_ATTESTATIONS_SPEC.md` §15.10), beside the contest closes and with the same
 * guards: per thread a guarded UPDATE to `retired` and a `changes() = 0` sentinel, its
 * `thread.closed` audit row, then `noOpenThreadsOnAnchorSentinel` over the row's claims,
 * so a thread opened between the read and the batch aborts it. Both raise the retire's
 * race token, so `isRetireRaceError` answers them like a contest race. Restore writes
 * nothing: a closed thread never reopens.
 */
function retireThreadCloses(
  db: Db,
  input: Pick<
    RetireBatchInput,
    | 'mode'
    | 'now'
    | 'actor'
    | 'source'
    | 'threads'
    | 'retiredBy'
    | 'owner'
    | 'ownerPlan'
    | 'causeProductPlan'
  >,
  anchorId: string,
): { stmts: BatchStmt[]; audits: AuditLogEntry[] } {
  if (input.mode !== 'retire') return { stmts: [], audits: [] };
  const closes = threadCloseStatements(db, {
    threads: input.threads,
    reason: 'retired',
    now: input.now,
    actor: input.actor,
    metadata: { source: input.source, integrationId: anchorId, retiredBy: input.retiredBy },
    stamp: ownerStamp(input),
    onRace: { abort: RETIRE_RACE_TOKEN },
  });
  return {
    stmts: [...closes.stmts, noOpenThreadsOnAnchorSentinel(db, anchorId, RETIRE_RACE_TOKEN)],
    audits: closes.audits,
  };
}

/** The token `retireRaceSentinel` raises, so `isRetireRaceError` matches a thread race. */
const RETIRE_RACE_TOKEN = 'integration-retire-race';

/**
 * The move request closes a retire writes (AECI-2449, `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §4.9.8), beside the contest and thread closes and with the same guards: per request a
 * guarded UPDATE to `closed` with its sentinel, its transition and its
 * `integration.move_request.closed` audit row, then a sentinel that no request on the row
 * is still open. Both raise the retire's race token. Restore writes nothing: a closed
 * request never reopens.
 */
function retireRequestCloses(
  db: Db,
  input: Pick<
    RetireBatchInput,
    | 'mode'
    | 'now'
    | 'actor'
    | 'source'
    | 'moveRequests'
    | 'retiredBy'
    | 'owner'
    | 'ownerPlan'
    | 'causeProductPlan'
  >,
  anchorId: string,
): { stmts: BatchStmt[]; audits: AuditLogEntry[] } {
  if (input.mode !== 'retire') return { stmts: [], audits: [] };
  return retireMoveRequestCloses(db, {
    requests: input.moveRequests,
    integrationId: anchorId,
    now: input.now,
    actor: input.actor,
    source: input.source,
    retiredBy: input.retiredBy,
    stamp: ownerStamp(input),
    token: RETIRE_RACE_TOKEN,
  });
}

type EvidencedPairRow = typeof connectorEvidencedPairs.$inferSelect;

/** {@link RetireBatchInput} for a `connector_evidenced_pairs` row (AECI-1091). The
 *  contests are the ones anchored on the pair (`evidenced_pair_id`, AECI-1092). */
export interface PairRetireBatchInput extends Omit<RetireBatchInput, 'row'> {
  pair: EvidencedPairRow;
}

/**
 * {@link buildRetireBatch} for an evidenced pair (AECI-1091, the AECI-1040 carve-out
 * and ruling D). Soft retire only: `retired_at` and `retired_by` on the pair, never a
 * delete, because the table is a cascade parent of `claims` and `claims` of
 * `attestations`. The same statements in the same order as on `integrations`:
 *
 * 1. the guarded UPDATE of `retired_at`, `retired_by`, `updated_at`, with the
 *    caller's guard beside the retired-state guard;
 * 2. `retireRaceSentinel` right after it;
 * 3. on a retire, every open contest anchored on the pair (`evidenced_pair_id`,
 *    AECI-1092) closed as `withdrawn`, exactly as on `integrations`, then
 *    `noOpenContestsSentinel` over the pair's anchor column, then every open thread
 *    on the pair's claims closed `retired` (AECI-1536);
 * 4. the `integration.retired` / `integration.restored` audit row, entity type
 *    `connector_evidenced_pair` and `metadata { anchor: 'evidenced_pair',
 *    connectorPowered: true }`;
 * 5. one `notification.sent` row per recipient, the same entity type;
 * 6. THREE `integration_count` recomputes: both endpoints and the connector, because
 *    the evidenced arm counts a pair toward its connector too (§12.5 option B).
 */
export function buildPairRetireBatch(db: Db, input: PairRetireBatchInput): RetireBatch {
  const { mode, pair, now, actor, pairSlugs, contests } = input;
  const pairId = pair.id;
  const retiredAt = mode === 'retire' ? now : null;
  const retiredBy = mode === 'retire' ? input.retiredBy : null;
  const event: IntegrationRetireEvent = mode === 'retire' ? 'retired' : 'restored';
  const withdrawnContestIds = contests.map((contest) => contest.id);

  const pairAudit: AuditLogEntry = {
    ...actor,
    action: mode === 'retire' ? INTEGRATION_RETIRED_ACTION : INTEGRATION_RESTORED_ACTION,
    entityType: EVIDENCED_PAIR_ENTITY_TYPE,
    entityId: pairId,
    ...ownerStamp(input),
    beforeState: { retired_at: pair.retiredAt, retired_by: pair.retiredBy },
    afterState: { retired_at: retiredAt, retired_by: retiredBy },
    metadata: {
      source: input.source,
      ...input.metadata,
      retiredBy: input.retiredBy,
      // As the AECI-1089 claim and the AECI-1090 edit record a pair write.
      connectorPowered: true,
      anchor: EVIDENCED_PAIR_ANCHOR,
      connectorProductId: pair.connectorProductId,
      ...(mode === 'retire' ? { withdrawnContestIds } : {}),
    },
  };
  const notices = input.recipients.map((recipient) =>
    retireNotificationAudit(
      'portal-integration-retire',
      actor,
      {
        event,
        retiredBy: input.retiredBy,
        vendorId: recipient,
        integrationId: pairId,
        integrationName: pair.name,
        ownerVendorId: input.owner.id,
        ownerName: input.owner.name,
        pairSlugs,
        ...ownerNoticeReason(input, recipient),
      },
      EVIDENCED_PAIR_ENTITY_TYPE,
    ),
  );
  const closes = contestCloseStatements(db, input, contests, {
    anchor: { kind: 'evidenced_pair', id: pairId },
    rowName: pair.name,
  });
  const threadCloses = retireThreadCloses(db, input, pairId);
  const requestCloses = retireRequestCloses(db, input, pairId);
  const audits = [
    pairAudit,
    ...notices,
    ...closes.audits,
    ...threadCloses.audits,
    ...requestCloses.audits,
  ];

  const productIds = [...new Set([pair.productAId, pair.productBId, pair.connectorProductId])];
  const stmts: BatchStmt[] = [
    db
      .update(connectorEvidencedPairs)
      .set({ retiredAt, retiredBy, updatedAt: now })
      .where(
        and(
          eq(connectorEvidencedPairs.id, pairId),
          mode === 'retire'
            ? isNull(connectorEvidencedPairs.retiredAt)
            : isNotNull(connectorEvidencedPairs.retiredAt),
          mode === 'restore' ? isNull(connectorEvidencedPairs.vetoedAt) : undefined,
          input.guard,
        ),
      ),
    // Immediately after the guarded UPDATE: a lost race aborts the batch here.
    retireRaceSentinel(db),
    ...closes.stmts,
    // AECI-1536: the same thread closes as on `integrations`. A pair is
    // connector-powered, so §15.2 opens no thread on it, and a move in from
    // `integrations` closes its threads `not_attestable`. Usually a no-op.
    ...threadCloses.stmts,
    // AECI-2449: the open move requests on the pair, as on `integrations`.
    ...requestCloses.stmts,
    auditInsert(db, pairAudit),
    ...notices.map((entry) => auditInsert(db, entry)),
    // Last: all three counts, over the pair as this batch leaves it.
    ...productIds.map((productId) => integrationCountRecomputeStmt(db, productId)),
    // AECI-2257: a pair counts toward no term today (the X3 gap), but the recompute is
    // whole-table and cheap, and every liveness writer carrying it keeps the rule simple.
    ...taxonomyCountRecomputeStmts(db),
  ];

  return { stmts, audits, retiredAt, retiredBy, withdrawnContestIds, productIds };
}

export interface RetireCommitInput {
  mode: RetireMode;
  integrationId: string;
  /** More rows the write changed (AECI-2042: a veto hides every row on its pair key).
   *  Synced by id beside `integrationId`. */
  alsoIntegrationIds?: readonly string[];
  productIds: readonly string[];
  owner: { id: string; slug: string } | null;
  /** More owners whose `vendor:` page lists a row the write changed (AECI-2042). */
  alsoOwners?: readonly { id: string; slug: string }[];
  pairSlugs: readonly [string, string] | null;
  /** The connector product's slug (AECI-1091): a pair's connector, whose page lists
   *  the pair and whose count moved, or an `integrations` row's `powered_by`
   *  product, whose page lists the row. `null` when there is none. */
  connectorSlug?: string | null;
  audits: readonly AuditLogEntry[];
  /** Hook name prefix and the Algolia failure log message, per route. */
  hookPrefix: string;
  syncFailureMessage: string;
  origin?: { auditSource: string; purgeSource: CachePurgeSource };
  /**
   * The session vendor's own endpoint, for the recrawl cause (AECI-1184): the cause
   * product, whose plan the batch's rows record (AECI-1376). Read before the batch.
   * Absent on the admin retire, whose cause names no vendor and no product.
   */
  recrawlProductId?: string | null;
}

/** The post-commit tail. All best-effort; see the module header. */
export function afterRetireCommit(c: VendorContext, db: Db, input: RetireCommitInput): void {
  const owners = [...(input.owner ? [input.owner] : []), ...(input.alsoOwners ?? [])];
  const ownerIds = [...new Set(owners.map((o) => o.id))];
  const ownerTags = [...new Set(owners.map((o) => `vendor:${o.slug}`))];
  dispatchOwnerWriteSearch(
    c,
    `${input.hookPrefix}-${input.mode}-algolia`,
    syncOwnerWriteSearch(
      c,
      db,
      {
        integrations: [...new Set([input.integrationId, ...(input.alsoIntegrationIds ?? [])])],
        products: [...input.productIds],
        vendors: ownerIds,
        // AECI-1897: the vendor count is reach, so every vendor of an endpoint (and
        // of a pair's connector) moved, not only the owner.
        vendorsOfProducts: [...input.productIds],
      },
      input.syncFailureMessage,
    ),
  );

  const { pairSlugs } = input;
  const tags = [
    ...(pairSlugs
      ? [
          pairCacheTag(pairSlugs[0], pairSlugs[1]),
          `product:${pairSlugs[0]}`,
          `product:${pairSlugs[1]}`,
        ]
      : []),
    ...(input.connectorSlug ? [`product:${input.connectorSlug}`] : []),
    ...ownerTags,
    'index:products',
    'taxonomy',
    'sitemap',
  ];
  const base = publicSiteBase(c.env);
  // A retire is announced too: a re-crawl is how a crawler learns the pair page
  // went `noindex`.
  const recrawl =
    pairSlugs && recrawlEnabled(c.env) && base
      ? attestationEditRecrawl(base, pairSlugs[0], pairSlugs[1])
      : undefined;
  afterVendorWrite(
    c,
    tags,
    input.audits,
    withRecrawlProduct(recrawl, input.recrawlProductId ?? null),
    db,
    input.origin,
  );
}

/**
 * The post-commit search tail of an owner write: a by-id Algolia sync of the
 * records the write changed. Retire passes the integration, both endpoint products
 * (and a pair's connector), the owner vendor, and the same products again as
 * `vendorsOfProducts`, so every vendor whose reach count moved re-indexes
 * (AECI-1897). The product counts were committed in the batch, and the vendor count
 * is computed at read time, so both records read the new value. The AECI-1006 edit
 * passes the integration alone, because an edit changes no count. The AECI-1011
 * create passes the same records as retire. Never throws. Sequential by
 * construction (`syncIndexTargets`), so it holds at most one outbound connection at
 * a time. Each entity whose sync failed is logged under `failureMessage`, as the
 * promote tail does.
 */
export async function syncOwnerWriteSearch(
  c: VendorContext,
  db: Db,
  targets: IndexTargetIds,
  failureMessage: string,
): Promise<void> {
  const creds = { appId: c.env.ALGOLIA_APP_ID, apiKey: c.env.ALGOLIA_ADMIN_KEY };
  if (!creds.appId || !creds.apiKey) return;
  // AECI-1268: a local run reads staging_* but never writes it unless opted in.
  if (!guardAlgoliaWrite(c.env, 'owner-write search sync')) return;
  const env: AlgoliaEnv = c.env.ENV ?? 'development';
  const started = Date.now();
  try {
    const results = await syncIndexTargets(db, fetch, creds, env, targets);
    emitAlgoliaSyncMetrics(
      {
        count: (metric, value, tags) =>
          submitCount(c.executionCtx, c.env, c.req.raw, metric, value, tags),
        distribution: (metric, value, tags) =>
          submitDistribution(c.executionCtx, c.env, c.req.raw, metric, value, tags),
        // ONE request for the whole run (AECI-1092 review): this runs on a request
        // path beside the purge, the audit forward and, on a contest accept, the
        // Linear filing, so one request per point could pass the connection limit.
        batch: (points) => submitMetricsBatch(c.executionCtx, c.env, c.req.raw, points),
      },
      'vendor',
      results,
      Date.now() - started,
    );
    for (const result of results) {
      if (!result.ok) logSyncFailure(c, failureMessage, result.entity, result.error ?? 'unknown');
    }
  } catch (error) {
    // A crash has no per-entity results, so it stays inline, like the cron's crash path.
    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.algolia.sync', 1, [
      'trigger:vendor',
      'entity:all',
      'outcome:failed',
    ]);
    logSyncFailure(
      c,
      failureMessage,
      'all',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Run {@link syncOwnerWriteSearch} behind promote's `dispatchHook` watchdog, so a
 * wedged Algolia connection becomes a warning rather than a hung invocation.
 */
export function dispatchOwnerWriteSearch(
  c: VendorContext,
  hookName: string,
  work: Promise<void>,
): void {
  const rc: PromoteRunCtx = {
    env: c.env,
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
    request: c.req.raw,
    bookmark: () => null,
  };
  dispatchHook(rc, hookName, work);
}

function logSyncFailure(c: VendorContext, message: string, entity: string, reason: string): void {
  logToPosthog(c.executionCtx, c.env, c.req.raw, {
    level: 'warn',
    message,
    entity,
    reason,
  });
}
