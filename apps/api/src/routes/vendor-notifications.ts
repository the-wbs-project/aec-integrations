/**
 * The in-portal notification list (`GET /api/vendor/notifications`, AECI-302 /
 * `STAGE_2_ATTESTATIONS_SPEC.md` §7.2) — Drizzle/D1.
 *
 * §7.3 chose `audit_log` as the detector sweep's dedupe ledger and noted that this
 * "gives the in-portal list its backing query for free". This module is that
 * query. There is no notifications table (decision §1.3(6)) and no new store:
 * every row here is a `notification.sent` audit row. Most are the daily sweep's
 * (`lib/attestation-notify.ts`), written after a successful send. Since AECI-1008
 * the contest handlers also write them (`metadata.kind = 'contest'`), in the same
 * batch as the contest transition, addressed to the other side of the contest.
 * Since AECI-1005 so does the integration claim (`metadata.kind =
 * 'integration_claim'`), addressed to every other endpoint vendor, and since
 * AECI-1010 the retire and restore (`metadata.kind = 'integration_retire'`), and since
 * AECI-1006 the owner's edit (`metadata.kind = 'integration_update'`), and since
 * AECI-1011 a vendor's create (`metadata.kind = 'integration_create'`), to the same
 * recipients, and since AECI-1153 a data row another vendor added
 * (`metadata.kind = 'claim_added'`), to the vendors of the other endpoint, and
 * since AECI-1180 an approved review of an owned product (`metadata.kind =
 * 'review'`), to every owning vendor, and AECi's decision on a vendor's reply
 * (`metadata.kind = 'review_response'`), to the reply's vendor, and since AECI-1159
 * an AECi override of a field, a logo, a seat or (since AECI-1371) a license (`metadata.kind = 'aeci_override'`),
 * to the vendor that held it, with AECi's vendor-visible reason, and since AECI-1377
 * AECi's decision on a product the vendor asked us to add (`metadata.kind =
 * 'product_request'`), to the requesting vendor, with the decline reason, and since
 * AECI-1539 a message the other company wrote on a private row thread
 * (`metadata.kind = 'thread_message'`, written by AECI-1535), never with its text,
 * and since AECI-1548 the close of such a thread (`metadata.kind = 'thread_closed'`),
 * to both companies on it, and since AECI-1613 an approved reviewer update to a review
 * of an owned product (`metadata.kind = 'review_update'`), to every owning vendor.
 * The list is a union on `kind`; the scoping predicate below is unchanged, so the
 * `notifications` cursor needed no change either.
 *
 * ── THIS IS THE FIRST PRODUCTION READ OF `audit_log` ────────────────────────
 * Everything else in the codebase only ever writes to it (plus the GDPR
 * actor-anonymisation UPDATE in `routes/account.ts`). Two consequences shaped the
 * query:
 *
 * 1. **`action` + a time window carry the scan.** `audit_log_action_idx`
 *    is `(action, created_at)` — exactly this shape. The window is what bounds a
 *    table that grows with every write in the system.
 * 2. **The vendor filter is a `json_extract` on unindexed `metadata`.** That is
 *    deliberate, not an oversight: indexing JSON would need a migration and a
 *    generated column, and the window already bounds how many rows the predicate
 *    sees. It runs in SQL rather than in the Worker so a vendor's row budget is
 *    not spent on other vendors' rows.
 *
 * ── SCOPING ─────────────────────────────────────────────────────────────────
 * `vendorId` comes from `c.get('auth')`, never the request — the AECI-520
 * invariant, and with no RLS behind it (ADR 0016) that filter *is* the
 * authorization. Ops-routed ledger rows (the ops halves of `claim-denied` and
 * `open-conflict`) carry `metadata.vendorId = null`, so they can never match a
 * caller: the isolation is structural rather than a clause someone has to
 * remember. Note that since AECI-961 `claim-denied` writes **two** ledger rows
 * for one denial — an ops row and a counterparty row — and only the second is
 * addressed to a vendor id, so it is the only one this endpoint can return.
 *
 * **Not capability-gated.** `attestation.author` gates authoring (§1), not
 * reading (AECI-623) — a vendor without it sees its own (probably empty) list
 * rather than a 403 it cannot act on. Same reasoning as
 * `GET /api/vendor/products/:id/versions`.
 */

import {
  AECI_OVERRIDE_NOTIFICATION_EVENTS,
  vendorVisibleReason,
  type AeciOverrideLogoSubject,
  type AeciOverrideNotificationEvent,
  type VendorAeciOverrideNotification,
  CONTEST_NOTIFICATION_EVENTS,
  INTEGRATION_CONTEST_FIELDS,
  ListingHideKindSchema,
  ListVendorNotificationsResponseSchema,
  REVIEW_RESPONSE_NOTIFICATION_EVENTS,
  type ReviewResponseNotificationEvent,
  type VendorReviewNotification,
  type VendorReviewResponseNotification,
  type VendorReviewUpdateNotification,
  type AttestationDetector,
  type ContestNotificationEvent,
  type ContextDirection,
  type ListVendorNotificationsResponse,
  type VendorClaimAddedNotification,
  type NotificationProductRef,
  type VendorContestNotification,
  type VendorIntegrationClaimNotification,
  type VendorIntegrationCreateNotification,
  type VendorPairRightNotification,
  PAIR_RIGHT_NOTIFICATION_EVENTS,
  isRemovalEndReason,
  removalReasonWireCode,
  type VendorIntegrationMoveNotification,
  type VendorIntegrationMoveRequestNotification,
  type VendorIntegrationRetireNotification,
  type VendorIntegrationUpdateNotification,
  type VendorNotification,
  type VendorProductRequestNotification,
  type VendorThreadMessageNotification,
  type VendorThreadClosedNotification,
  PRODUCT_REQUEST_OUTCOMES,
  THREAD_CLOSED_REASONS,
  type ThreadClosedReason,
} from '@aeci/shared';
import { ATTESTATION_DETECTORS, orderedPairSlugs } from '@aeci/shared';
import { and, desc, eq, gte, or, sql } from 'drizzle-orm';

import { getDb } from '../db/client';
import { auditLog } from '../db/schema';
import { json } from '../http';
import {
  NOTIFICATION_SENT_ACTION,
  type NotificationLedgerMetadata,
} from '../lib/attestation-notify';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import {
  AECI_OVERRIDE_NOTIFICATION_KIND,
  type AeciOverrideNotificationMetadata,
} from '../lib/aeci-override-notifications';
import {
  CLAIM_ADDED_NOTIFICATION_KIND,
  type ClaimAddedNotificationMetadata,
} from '../lib/claim-added-notification';
import { CLAIM_NOTIFICATION_KIND, type ClaimNotificationMetadata } from '../lib/integration-claims';
import {
  CREATE_NOTIFICATION_KIND,
  type CreateNotificationMetadata,
} from '../lib/integration-create';
import {
  RETIRE_NOTIFICATION_KIND,
  type RetireNotificationMetadata,
} from '../lib/integration-retire';
import { pairPathFor, type ContestNotificationMetadata } from '../lib/integration-contests';
import {
  MOVE_NOTIFICATION_KIND,
  type MoveNotificationMetadata,
} from '../lib/integration-move-write';
import {
  MOVE_REQUEST_NOTIFICATION_KIND,
  type MoveRequestNotificationMetadata,
} from '../lib/integration-move-requests';
import {
  PAIR_RIGHT_NOTIFICATION_KIND,
  type PairRightNotificationMetadata,
} from '../lib/sync-service-pair-rights';
import {
  REVIEW_NOTIFICATION_KIND,
  REVIEW_RESPONSE_NOTIFICATION_KIND,
  REVIEW_UPDATE_NOTIFICATION_KIND,
  type ReviewNotificationMetadata,
  type ReviewResponseNotificationMetadata,
  type ReviewUpdateNotificationMetadata,
} from '../lib/review-notifications';
import {
  PRODUCT_REQUEST_NOTIFICATION_KIND,
  type ProductRequestNotificationMetadata,
} from '../lib/product-requests';
import {
  UPDATE_NOTIFICATION_KIND,
  type UpdateNotificationMetadata,
} from '../lib/integration-owner-writes';
import {
  THREAD_CLOSED_NOTIFICATION_KIND,
  THREAD_MESSAGE_NOTIFICATION_KIND,
  type ThreadClosedNotificationMetadata,
  type ThreadMessageNotificationMetadata,
} from '../lib/thread-notification';
import { sessionVendorId, type VendorContext } from './vendor-shared';
import { jsonExtract } from '../db/dialect';

const DAY_MS = 86_400_000;

/** How far back the list reaches. Comfortably longer than the 30-day suppression
 *  window, so a vendor can see the nudge that is currently suppressing a repeat,
 *  while still bounding the `audit_log` scan. */
export const NOTIFICATION_HISTORY_DAYS = 90;

/** Most rows returned. The dashboard tab is a recent-activity list, not an
 *  archive; there is no pagination contract at launch. */
export const NOTIFICATION_PAGE_SIZE = 50;

const DETECTORS = new Set<string>(ATTESTATION_DETECTORS);
const CONTEST_EVENTS = new Set<string>(CONTEST_NOTIFICATION_EVENTS);
const CONTEST_FIELDS = new Set<string>(INTEGRATION_CONTEST_FIELDS);

/**
 * The ledger scoping predicate — action, window, and vendor, in that order.
 *
 * Exported rather than inlined because AECI-627's freshness cursor
 * (`routes/vendor-updates.ts`) reports `MAX(created_at)` over **these** rows, and a
 * cursor whose predicate differs from its list's is worse than no cursor at all:
 * narrow it and the client never learns a nudge arrived; widen it and the cursor
 * moves on a row (an ops-routed one, or one outside the window) that the list will
 * never show, so the client refetches forever and finds nothing.
 *
 * `now` is injectable so a test can pin the window boundary without faking the clock.
 */
export function vendorNotificationLedgerWhere(vendorId: string, now: number = Date.now()) {
  const since = new Date(now - NOTIFICATION_HISTORY_DAYS * DAY_MS).toISOString();
  return and(
    eq(auditLog.action, NOTIFICATION_SENT_ACTION),
    gte(auditLog.createdAt, since),
    // The scoping filter. Since AECI-1192 a `notification.sent` row names its
    // RECIPIENT in the indexed `vendor_id` column; rows written before carry it only
    // in `metadata.vendorId`, and are never rewritten (no backfill, ruling
    // 2026-10-04), so the JSON leg stays as the legacy fallback. An ops row stores
    // NULL in both, which never equals a caller's id.
    or(
      eq(auditLog.vendorId, vendorId),
      sql`${jsonExtract(auditLog.metadata, '$.vendorId')} = ${vendorId}`,
    ),
  );
}

/**
 * The list keeps one `thread_message` row per thread: the newest (§15.8). Each
 * message writes its own ledger row, and the list stops at
 * {@link NOTIFICATION_PAGE_SIZE}, so an active conversation would otherwise push
 * every other notice off the list. The ledger keeps every row. Only the list folds
 * them. The freshness cursor needs no change: the row it reads, the newest, is the
 * one this keeps. `IS`, not `=`, so a row with no `kind` stays in. The inner `action`
 * matches the outer row's, which the ledger predicate already pins to `notification.sent`.
 */
function newestThreadMessageOnlyWhere(vendorId: string) {
  return sql`NOT (${jsonExtract(auditLog.metadata, '$.kind')} IS NOT DISTINCT FROM ${THREAD_MESSAGE_NOTIFICATION_KIND} AND EXISTS (
    SELECT 1 FROM "audit_log" n
    WHERE n."action" = ${auditLog.action}
      AND ${jsonExtract(sql`n."metadata"`, '$.kind')} = ${THREAD_MESSAGE_NOTIFICATION_KIND}
      AND (n."vendor_id" = ${vendorId} OR ${jsonExtract(sql`n."metadata"`, '$.vendorId')} = ${vendorId})
      AND ${jsonExtract(sql`n."metadata"`, '$.threadId')} = ${jsonExtract(auditLog.metadata, '$.threadId')}
      AND (n."created_at" > ${auditLog.createdAt}
        OR (n."created_at" = ${auditLog.createdAt} AND n."id" > ${auditLog.id}))
  ))`;
}

function productRef(value: unknown): NotificationProductRef | null {
  if (typeof value !== 'object' || value === null) return null;
  const { slug, name } = value as Record<string, unknown>;
  return typeof slug === 'string' && typeof name === 'string' ? { slug, name } : null;
}

/**
 * Map one ledger row to the wire shape, or `null` when the snapshot is not
 * recognisable.
 *
 * Tolerant by design: these rows are historical records that outlive the code
 * that wrote them, so a future detector id or a shape change must degrade to
 * "skip this row" rather than 500 a dashboard tab. `pair_path` is rebuilt from the
 * stored slugs through the same alphabetical rule as the pair's default orientation
 * (`defaultIntegrationContext`).
 */
function toVendorNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorNotification | null {
  // AECI-1008: contest events share the ledger. They are recognised by
  // `metadata.kind`, never by the absence of `detector`, so a malformed detector
  // row can never be misread as a contest.
  const kind = (row.metadata as { kind?: unknown } | null)?.kind;
  if (kind === 'contest') return toContestNotification(row);
  // AECI-1005: an owner claimed an integration on one of this vendor's products.
  if (kind === CLAIM_NOTIFICATION_KIND) return toClaimNotification(row);
  // AECI-1010: an owner retired or restored an integration on one of its products.
  if (kind === RETIRE_NOTIFICATION_KIND) return toRetireNotification(row);
  // AECI-1006: the owner edited an integration on one of this vendor's products.
  if (kind === UPDATE_NOTIFICATION_KIND) return toUpdateNotification(row);
  // AECI-1011: another vendor created an integration on one of its products.
  if (kind === CREATE_NOTIFICATION_KIND) return toCreateNotification(row);
  // AECI-1153: another vendor added a data row to an integration on its product.
  if (kind === CLAIM_ADDED_NOTIFICATION_KIND) return toClaimAddedNotification(row);
  // AECI-1180: a review of one of its products was approved.
  if (kind === REVIEW_NOTIFICATION_KIND) return toReviewNotification(row);
  // AECI-1180: AECi decided one of its replies to a review.
  if (kind === REVIEW_RESPONSE_NOTIFICATION_KIND) return toReviewResponseNotification(row);
  // AECI-1613: a reviewer published an update to a review of one of its products.
  if (kind === REVIEW_UPDATE_NOTIFICATION_KIND) return toReviewUpdateNotification(row);
  // AECI-1159: AECi overrode a field, a logo or a seat the vendor holds.
  if (kind === AECI_OVERRIDE_NOTIFICATION_KIND) return toAeciOverrideNotification(row);
  // AECI-1377: AECi decided a product this vendor asked us to add.
  if (kind === PRODUCT_REQUEST_NOTIFICATION_KIND) return toProductRequestNotification(row);
  // AECI-1539: the other company wrote on a private row thread (§15.8).
  if (kind === THREAD_MESSAGE_NOTIFICATION_KIND) return toThreadMessageNotification(row);
  // AECI-1548: a private row thread closed (§15.8).
  if (kind === THREAD_CLOSED_NOTIFICATION_KIND) return toThreadClosedNotification(row);
  // AECI-2042: a veto or a report on a Sync Service pair.
  if (kind === PAIR_RIGHT_NOTIFICATION_KIND) return toPairRightNotification(row);
  // AECI-2453: an integration moved to another product (§4.9.7).
  if (kind === MOVE_NOTIFICATION_KIND) return toMoveNotification(row);
  // AECI-2449: a move request sent to AECi, and AECi's answer (§4.9.8).
  if (kind === MOVE_REQUEST_NOTIFICATION_KIND) return toMoveRequestNotification(row);
  const meta = row.metadata as Partial<NotificationLedgerMetadata> | null;
  if (!meta || !row.entityId) return null;
  if (typeof meta.detector !== 'string' || !DETECTORS.has(meta.detector)) return null;
  if (typeof meta.integrationId !== 'string') return null;

  const pair = meta.pairSlugs;
  let pairPath: string | null = null;
  if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
    const [context, other] = orderedPairSlugs(pair[0], pair[1]);
    pairPath = `/products/${context}/integrations/${other}`;
  }

  return {
    kind: 'attestation',
    id: row.id,
    detector: meta.detector as AttestationDetector,
    claim_id: row.entityId,
    integration_id: meta.integrationId,
    data_object: productRef(meta.dataObject),
    counterpart_product: productRef(meta.counterpartProduct),
    pair_path: pairPath,
    created_at: row.createdAt,
  };
}

/**
 * Map one contest ledger row (AECI-1008), or `null` when it is not recognisable.
 * Same tolerance as the detector mapper: a row this code cannot read is skipped,
 * never a 500.
 */
function toContestNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorContestNotification | null {
  const meta = row.metadata as Partial<ContestNotificationMetadata> | null;
  if (!meta || typeof meta.contestId !== 'string' || typeof meta.integrationId !== 'string') {
    return null;
  }
  if (typeof meta.event !== 'string' || !CONTEST_EVENTS.has(meta.event)) return null;
  if (typeof meta.field !== 'string' || !CONTEST_FIELDS.has(meta.field)) return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'contest',
    id: row.id,
    event: meta.event as ContestNotificationEvent,
    contest_id: meta.contestId,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    field: meta.field,
    // AECI-1046: a retire close says who retired it; an older one was the owner's.
    ...(meta.event === 'closed_by_retire'
      ? { retired_by: meta.retiredBy === 'aeci' ? ('aeci' as const) : ('owner' as const) }
      : {}),
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
    // AECI-1009 protest metadata. Absent on every older row, so each reads `null`.
    recipient_role:
      meta.recipientRole === 'submitter' || meta.recipientRole === 'owner'
        ? meta.recipientRole
        : null,
    protest_closes_at: typeof meta.protestClosesAt === 'string' ? meta.protestClosesAt : null,
    reply_due_at: typeof meta.replyDueAt === 'string' ? meta.replyDueAt : null,
    cooldown_until: typeof meta.cooldownUntil === 'string' ? meta.cooldownUntil : null,
    // AECI-2453: the owner's or AECi's move to another product marks its close, so
    // the portal does not say the row went to a connector.
    cause:
      meta.event === 'closed_by_move' && (meta as { cause?: unknown }).cause === 'integration_moved'
        ? 'integration_moved'
        : null,
  };
}

/** A product named on a move notice, or `null` when the snapshot is not one. */
function moveProduct(value: unknown): { id: string; name: string; slug: string } | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v['id'] !== 'string' || typeof v['name'] !== 'string') return null;
  if (typeof v['slug'] !== 'string') return null;
  return { id: v['id'], name: v['name'], slug: v['slug'] };
}

/** A count on a move notice, read as zero when absent. */
function moveCount(value: unknown, key: string): number {
  const n = (value as Record<string, unknown> | null | undefined)?.[key];
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 0;
}

/**
 * Map one move request ledger row (AECI-2449, `lib/integration-move-requests.ts`), or
 * `null` when it is not recognisable. The `submitted` row never carries the note, so
 * none is read. Same tolerance as the other mappers.
 */
function toMoveRequestNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorIntegrationMoveRequestNotification | null {
  const meta = row.metadata as Partial<MoveRequestNotificationMetadata> | null;
  if (!meta || typeof meta.requestId !== 'string' || typeof meta.integrationId !== 'string') {
    return null;
  }
  if (meta.event !== 'submitted' && meta.event !== 'moved' && meta.event !== 'declined') {
    return null;
  }
  const from = moveProduct(meta.fromProduct);
  const to = moveProduct(meta.toProduct);
  if (!from || !to) return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'integration_move_request',
    id: row.id,
    event: meta.event,
    request_id: meta.requestId,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    from_product: from,
    to_product: to,
    requester_name:
      meta.event === 'submitted' && typeof meta.requesterName === 'string'
        ? meta.requesterName
        : null,
    reason: meta.event === 'declined' && typeof meta.reason === 'string' ? meta.reason : null,
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
  };
}

/**
 * Map one move ledger row (AECI-2453, `lib/integration-move-write.ts`), or `null` when
 * it is not recognisable. Same tolerance as the other mappers.
 */
function toMoveNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorIntegrationMoveNotification | null {
  const meta = row.metadata as Partial<MoveNotificationMetadata> | null;
  if (!meta || typeof meta.integrationId !== 'string') return null;
  if (meta.role !== 'left' && meta.role !== 'joined' && meta.role !== 'unchanged') return null;
  const from = moveProduct(meta.fromProduct);
  const to = moveProduct(meta.toProduct);
  const unchanged = moveProduct(meta.unchangedProduct);
  if (!from || !to || !unchanged) return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'integration_move',
    id: row.id,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    owner_name: typeof meta.ownerName === 'string' ? meta.ownerName : null,
    role: meta.role,
    from_product: from,
    to_product: to,
    unchanged_product: unchanged,
    cleared: {
      confirmations: moveCount(meta.cleared, 'confirmations'),
      contests: moveCount(meta.cleared, 'contests'),
      reports: moveCount(meta.cleared, 'reports'),
      links: moveCount(meta.cleared, 'links'),
    },
    by_aeci: meta.source === 'admin',
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
  };
}

/**
 * Map one claim ledger row (AECI-1005), or `null` when it is not recognisable.
 * Same tolerance as the other two mappers.
 */
function toClaimNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorIntegrationClaimNotification | null {
  const meta = row.metadata as Partial<ClaimNotificationMetadata> | null;
  if (!meta || typeof meta.integrationId !== 'string') return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'integration_claim',
    id: row.id,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    owner_name: typeof meta.ownerName === 'string' ? meta.ownerName : null,
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
  };
}

/**
 * Map one retire or restore ledger row (AECI-1010), or `null` when it is not
 * recognisable. Same tolerance as the other mappers.
 */
function toRetireNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorIntegrationRetireNotification | null {
  const meta = row.metadata as Partial<RetireNotificationMetadata> | null;
  if (!meta || typeof meta.integrationId !== 'string') return null;
  if (meta.event !== 'retired' && meta.event !== 'restored') return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'integration_retire',
    id: row.id,
    event: meta.event,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    owner_name: typeof meta.ownerName === 'string' ? meta.ownerName : null,
    // AECI-1046. A row written before it carries no value: the owner retired it.
    retired_by: meta.retiredBy === 'aeci' ? 'aeci' : 'owner',
    // AECI-1159: only an AECi retire's owner row carries a reason, and only with the
    // vendor-visibility marker. Every other row, and every older one, reads `null`.
    reason: meta.retiredBy === 'aeci' ? vendorVisibleReason(meta) : null,
    // AECI-2170: only an AECi retire's owner row carries the report it carried out.
    existence_report_id:
      meta.retiredBy === 'aeci' && typeof meta.existenceReportId === 'string'
        ? meta.existenceReportId
        : null,
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
  };
}

/**
 * Map one owner-edit ledger row (AECI-1006), or `null` when it is not recognisable.
 * Same tolerance as the other mappers: a non-string field name is dropped, never
 * a 500.
 */
function toUpdateNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorIntegrationUpdateNotification | null {
  const meta = row.metadata as Partial<UpdateNotificationMetadata> | null;
  if (!meta || typeof meta.integrationId !== 'string') return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'integration_update',
    id: row.id,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    owner_name: typeof meta.ownerName === 'string' ? meta.ownerName : null,
    fields: Array.isArray(meta.fields)
      ? meta.fields.filter((field): field is string => typeof field === 'string')
      : [],
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
  };
}

/**
 * Map one create ledger row (AECI-1011), or `null` when it is not recognisable.
 * Same tolerance as the other mappers.
 */
function toCreateNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorIntegrationCreateNotification | null {
  const meta = row.metadata as Partial<CreateNotificationMetadata> | null;
  if (!meta || typeof meta.integrationId !== 'string') return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'integration_create',
    id: row.id,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    owner_name: typeof meta.ownerName === 'string' ? meta.ownerName : null,
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
  };
}

const CONTEXT_DIRECTIONS = new Set<string>(['inbound', 'outbound', 'both']);

/**
 * Map one `claim_added` ledger row (AECI-1153), or `null` when it is not
 * recognisable. Same tolerance as the other mappers. The row never carries the
 * note (§7.6), and nothing here reads one.
 */
function toClaimAddedNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorClaimAddedNotification | null {
  const meta = row.metadata as Partial<ClaimAddedNotificationMetadata> | null;
  if (!meta || typeof meta.integrationId !== 'string' || typeof meta.claimId !== 'string') {
    return null;
  }
  const dataObject = productRef(meta.dataObject);
  if (!dataObject) return null;
  if (typeof meta.direction !== 'string' || !CONTEXT_DIRECTIONS.has(meta.direction)) return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'claim_added',
    id: row.id,
    claim_id: meta.claimId,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    data_object: dataObject,
    direction: meta.direction as ContextDirection,
    added_by_name: typeof meta.addedByName === 'string' ? meta.addedByName : null,
    counterpart_product: productRef(meta.counterpartProduct),
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
  };
}

const REVIEW_RESPONSE_EVENTS = new Set<string>(REVIEW_RESPONSE_NOTIFICATION_EVENTS);

/**
 * Map one `review` ledger row (AECI-1180), or `null` when it is not recognisable.
 * Same tolerance as the other mappers.
 */
function toReviewNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorReviewNotification | null {
  const meta = row.metadata as Partial<ReviewNotificationMetadata> | null;
  if (!meta || typeof meta.reviewId !== 'string') return null;
  const product = productRef(meta.product);
  if (!product || typeof meta.reviewTitle !== 'string') return null;
  return {
    kind: 'review',
    id: row.id,
    // AECI-2339: a row with no event predates withdrawals and is a publish.
    event: meta.event === 'withdrawn' ? 'withdrawn' : 'published',
    review_id: meta.reviewId,
    product,
    review_title: meta.reviewTitle,
    created_at: row.createdAt,
  };
}

/**
 * Map one `review_response` ledger row (AECI-1180), or `null` when it is not
 * recognisable. Same tolerance as the other mappers.
 */
function toReviewResponseNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorReviewResponseNotification | null {
  const meta = row.metadata as Partial<ReviewResponseNotificationMetadata> | null;
  if (!meta || typeof meta.responseId !== 'string' || typeof meta.reviewId !== 'string') {
    return null;
  }
  if (typeof meta.event !== 'string' || !REVIEW_RESPONSE_EVENTS.has(meta.event)) return null;
  const product = productRef(meta.product);
  if (!product) return null;
  return {
    kind: 'review_response',
    id: row.id,
    event: meta.event as ReviewResponseNotificationEvent,
    response_id: meta.responseId,
    review_id: meta.reviewId,
    product,
    reason: meta.event !== 'approved' && typeof meta.reason === 'string' ? meta.reason : null,
    created_at: row.createdAt,
  };
}

/**
 * Map one `review_update` ledger row (AECI-1613), or `null` when it is not
 * recognisable. Same tolerance as the other mappers.
 */
function toReviewUpdateNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorReviewUpdateNotification | null {
  const meta = row.metadata as Partial<ReviewUpdateNotificationMetadata> | null;
  if (!meta || typeof meta.updateId !== 'string' || typeof meta.reviewId !== 'string') {
    return null;
  }
  const product = productRef(meta.product);
  if (!product || typeof meta.reviewTitle !== 'string') return null;
  return {
    kind: 'review_update',
    id: row.id,
    update_id: meta.updateId,
    review_id: meta.reviewId,
    product,
    review_title: meta.reviewTitle,
    rerated: meta.rerated === true,
    created_at: row.createdAt,
  };
}

const AECI_OVERRIDE_EVENTS = new Set<string>(AECI_OVERRIDE_NOTIFICATION_EVENTS);

/**
 * Map one `aeci_override` ledger row (AECI-1159), or `null` when it is not
 * recognisable. Same tolerance as the other mappers. **A row without the
 * `reasonVisibility: 'vendor'` marker is dropped**, because its reason was never
 * written for a vendor. The internal note is never read.
 */
function toAeciOverrideNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorAeciOverrideNotification | null {
  const meta = row.metadata as Partial<AeciOverrideNotificationMetadata> | null;
  if (!meta || typeof meta.event !== 'string' || !AECI_OVERRIDE_EVENTS.has(meta.event)) {
    return null;
  }
  const reason = vendorVisibleReason(meta);
  if (!reason) return null;
  const base = {
    kind: 'aeci_override' as const,
    id: row.id,
    reason,
    integration_id: null,
    integration_name: null,
    field: null,
    pair_path: null,
    logo_subject: null,
    logo_cleared: false,
    seat_name: null,
    record_subject: null,
    value: null,
    license_product: null,
    hide_kind: null,
    hide_clear_kind: null,
    data_object_name: null,
    source_url: null,
    flow_redirected: false,
    move_from_product: null,
    move_to_product: null,
    created_at: row.createdAt,
  };
  switch (meta.event as AeciOverrideNotificationEvent) {
    case 'field_overridden': {
      if (typeof meta.integrationId !== 'string' || typeof meta.field !== 'string') return null;
      const pair = meta.pairSlugs;
      const pairSlugs =
        Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
          ? ([pair[0], pair[1]] as const)
          : null;
      return {
        ...base,
        event: 'field_overridden',
        integration_id: meta.integrationId,
        integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
        field: meta.field,
        pair_path: pairPathFor(pairSlugs),
      };
    }
    case 'logo_overridden': {
      const subject = meta.logoSubject as Partial<AeciOverrideLogoSubject> | undefined;
      const ref = productRef(subject);
      if (!ref || (subject?.type !== 'vendor' && subject?.type !== 'product')) return null;
      return {
        ...base,
        event: 'logo_overridden',
        logo_subject: { type: subject.type, ...ref },
        logo_cleared: meta.logoCleared === true,
      };
    }
    case 'seat_revoked':
      return {
        ...base,
        event: 'seat_revoked',
        seat_name: typeof meta.seatName === 'string' ? meta.seatName : null,
      };
    // AECI-1371: an admin license revoke. `license_product` is the product it was on,
    // `null` when it was unassigned.
    case 'license_revoked':
      return {
        ...base,
        event: 'license_revoked',
        license_product: productRef(meta.licenseProduct),
      };
    // AECI-1237 (§11d.5): a field correction with a lock, and its lift. A company or
    // product row names the record in `record_subject`; an integration row uses the
    // integration fields, as `field_overridden` does. AECI-1238 (§11d.7): a value hide
    // and its end by AECi name the record the same way, and a clear says how it ended.
    case 'field_corrected':
    case 'field_lock_lifted':
    case 'field_hidden':
    case 'field_hide_cleared': {
      if (typeof meta.field !== 'string') return null;
      const event = meta.event as
        | 'field_corrected'
        | 'field_lock_lifted'
        | 'field_hidden'
        | 'field_hide_cleared';
      const value =
        event === 'field_corrected' && typeof meta.value === 'string' ? meta.value : null;
      const hideClearKind =
        event === 'field_hide_cleared' &&
        (meta.hideClearKind === 'restored' || meta.hideClearKind === 'corrected')
          ? meta.hideClearKind
          : null;
      const subject = meta.recordSubject as Partial<AeciOverrideLogoSubject> | undefined;
      if (subject !== undefined) {
        const ref = productRef(subject);
        if (!ref || (subject.type !== 'vendor' && subject.type !== 'product')) return null;
        return {
          ...base,
          event,
          field: meta.field,
          value,
          record_subject: { type: subject.type, ...ref },
          hide_clear_kind: hideClearKind,
        };
      }
      if (typeof meta.integrationId !== 'string') return null;
      const pair = meta.pairSlugs;
      const pairSlugs =
        Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
          ? ([pair[0], pair[1]] as const)
          : null;
      return {
        ...base,
        event,
        field: meta.field,
        value,
        integration_id: meta.integrationId,
        integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
        pair_path: pairPathFor(pairSlugs),
        hide_clear_kind: hideClearKind,
      };
    }
    // AECI-2139: AECi's correction of one data flow on a Sync Service pair, and its lift.
    // Named like an integration row, plus the flow's data type and the public source.
    case 'flow_corrected':
    case 'flow_correction_lifted': {
      if (typeof meta.integrationId !== 'string' || typeof meta.dataObjectName !== 'string') {
        return null;
      }
      const pair = meta.pairSlugs;
      const pairSlugs =
        Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
          ? ([pair[0], pair[1]] as const)
          : null;
      return {
        ...base,
        event: meta.event as 'flow_corrected' | 'flow_correction_lifted',
        integration_id: meta.integrationId,
        integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
        pair_path: pairPathFor(pairSlugs),
        data_object_name: meta.dataObjectName,
        source_url: typeof meta.sourceUrl === 'string' ? meta.sourceUrl : null,
        flow_redirected: meta.event === 'flow_corrected' && meta.flowRedirected === true,
      };
    }
    // AECI-2452 (§4.9.9): the AECi move names the row, its new pair page and the two
    // products, as they were named at the move.
    case 'integration_moved': {
      const from = productRef(meta.moveFromProduct);
      const to = productRef(meta.moveToProduct);
      if (typeof meta.integrationId !== 'string' || !from || !to) return null;
      const pair = meta.pairSlugs;
      const pairSlugs =
        Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
          ? ([pair[0], pair[1]] as const)
          : null;
      return {
        ...base,
        event: 'integration_moved',
        integration_id: meta.integrationId,
        integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
        pair_path: pairPathFor(pairSlugs),
        move_from_product: from,
        move_to_product: to,
      };
    }
    // AECI-1373: an early-unassign decision names the product the license was on, or
    // nothing when the product is gone.
    case 'license_release_approved':
    case 'license_release_declined': {
      const subject = meta.recordSubject as Partial<AeciOverrideLogoSubject> | undefined;
      const ref = subject ? productRef(subject) : null;
      return {
        ...base,
        event: meta.event as 'license_release_approved' | 'license_release_declined',
        record_subject: ref && subject?.type === 'product' ? { type: 'product', ...ref } : null,
      };
    }
    // AECI-1238 (§11d.6): a listing hide or restore names the record. A hide also
    // says why, from the fixed kind vocabulary.
    case 'listing_hidden':
    case 'listing_restored': {
      const subject = meta.recordSubject as Partial<AeciOverrideLogoSubject> | undefined;
      const ref = productRef(subject);
      if (!ref || (subject?.type !== 'vendor' && subject?.type !== 'product')) return null;
      const kind = ListingHideKindSchema.safeParse(meta.hideKind);
      return {
        ...base,
        event: meta.event as 'listing_hidden' | 'listing_restored',
        record_subject: { type: subject.type, ...ref },
        hide_kind: meta.event === 'listing_hidden' && kind.success ? kind.data : null,
      };
    }
    default:
      return null;
  }
}

const PRODUCT_REQUEST_EVENTS = new Set<string>(PRODUCT_REQUEST_OUTCOMES);

/**
 * Map one `product_request` ledger row (AECI-1377), or `null` when it is not
 * recognisable. Same tolerance as the other mappers. `reason` is read on a `declined`
 * row only, and is the vendor-visible decline reason.
 */
function toProductRequestNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorProductRequestNotification | null {
  const meta = row.metadata as Partial<ProductRequestNotificationMetadata> | null;
  if (!meta || typeof meta.requestId !== 'string' || typeof meta.requestName !== 'string') {
    return null;
  }
  if (typeof meta.event !== 'string' || !PRODUCT_REQUEST_EVENTS.has(meta.event)) return null;
  const event = meta.event as VendorProductRequestNotification['event'];
  const product = productRef(meta.product);
  // An `added` or `already_listed` row exists to name the product. Without it the
  // call to action has nowhere to go, so the row is skipped.
  if (event !== 'declined' && !product) return null;
  return {
    kind: 'product_request',
    id: row.id,
    event,
    request_id: meta.requestId,
    request_name: meta.requestName,
    product: event === 'declined' ? null : product,
    context_product: productRef(meta.contextProduct),
    reason: event === 'declined' && typeof meta.reason === 'string' ? meta.reason : null,
    created_at: row.createdAt,
  };
}

/**
 * Map one `thread_message` ledger row (AECI-1539, `STAGE_2_ATTESTATIONS_SPEC.md`
 * §15.8), or `null` when it is not recognisable. Same tolerance as the other
 * mappers. The row never carries the message text (§15.7), and nothing here reads
 * one.
 */
function toThreadMessageNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorThreadMessageNotification | null {
  const meta = row.metadata as Partial<ThreadMessageNotificationMetadata> | null;
  if (
    !meta ||
    typeof meta.threadId !== 'string' ||
    typeof meta.messageId !== 'string' ||
    typeof meta.claimId !== 'string' ||
    typeof meta.integrationId !== 'string'
  ) {
    return null;
  }
  const dataObject = productRef(meta.dataObject);
  if (!dataObject) return null;
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'thread_message',
    id: row.id,
    thread_id: meta.threadId,
    message_id: meta.messageId,
    claim_id: meta.claimId,
    integration_id: meta.integrationId,
    data_object: dataObject,
    from_vendor_name: typeof meta.fromVendorName === 'string' ? meta.fromVendorName : null,
    pair_path: pairPathFor(pairSlugs),
    created_at: row.createdAt,
  };
}

const THREAD_CLOSED_REASON_SET = new Set<string>(THREAD_CLOSED_REASONS);

/**
 * Map one `thread_closed` ledger row (AECI-1548, `STAGE_2_ATTESTATIONS_SPEC.md`
 * §15.8), or `null` when it is not recognisable. Same tolerance as the other
 * mappers. The row never carries message text (§15.7). The portal links it to the
 * thread's page by `thread_id`.
 */
function toThreadClosedNotification(row: {
  id: string;
  createdAt: string;
  metadata: unknown;
}): VendorThreadClosedNotification | null {
  const meta = row.metadata as Partial<ThreadClosedNotificationMetadata> | null;
  if (
    !meta ||
    typeof meta.threadId !== 'string' ||
    typeof meta.closedReason !== 'string' ||
    !THREAD_CLOSED_REASON_SET.has(meta.closedReason)
  ) {
    return null;
  }
  return {
    kind: 'thread_closed',
    id: row.id,
    thread_id: meta.threadId,
    closed_reason: meta.closedReason as ThreadClosedReason,
    data_object: productRef(meta.dataObject),
    other_vendor_name: typeof meta.otherVendorName === 'string' ? meta.otherVendorName : null,
    // AECI-2452: a close the AECi move made, not a delete.
    cause: meta.cause === 'integration_moved' ? 'integration_moved' : null,
    created_at: row.createdAt,
  };
}

export function createListVendorNotificationsHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const { db } = dbFor(c.env);

    const rows = await db
      .select({
        id: auditLog.id,
        entityId: auditLog.entityId,
        createdAt: auditLog.createdAt,
        metadata: auditLog.metadata,
      })
      .from(auditLog)
      .where(and(vendorNotificationLedgerWhere(vendorId), newestThreadMessageOnlyWhere(vendorId)))
      // `id` breaks a same-millisecond tie, as on the history trail: rows from
      // one `db.batch` routinely share a timestamp (AECI-1243).
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(NOTIFICATION_PAGE_SIZE);

    const body: ListVendorNotificationsResponse = {
      notifications: rows
        .map(toVendorNotification)
        .filter((n): n is VendorNotification => n !== null),
    };
    validateResponseInDev(c.env, () => ListVendorNotificationsResponseSchema.parse(body));
    return json(body);
  };
}

/**
 * Map one veto or report ledger row (AECI-2042), or `null` when it is not recognisable.
 * Same tolerance as the other mappers: an unknown event drops the row.
 */
function toPairRightNotification(row: {
  id: string;
  entityId: string | null;
  createdAt: string;
  metadata: unknown;
}): VendorPairRightNotification | null {
  const meta = row.metadata as Partial<PairRightNotificationMetadata> | null;
  if (!meta || typeof meta.integrationId !== 'string') return null;
  const event = meta.event;
  if (!event || !(PAIR_RIGHT_NOTIFICATION_EVENTS as readonly string[]).includes(event)) {
    return null;
  }
  const pair = meta.pairSlugs;
  const pairSlugs =
    Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
      ? ([pair[0], pair[1]] as const)
      : null;
  return {
    kind: 'pair_right',
    id: row.id,
    event,
    integration_id: meta.integrationId,
    integration_name: typeof meta.integrationName === 'string' ? meta.integrationName : null,
    report_kind:
      meta.reportKind === 'existence' || meta.reportKind === 'data_flow' ? meta.reportKind : null,
    by_vendor_name: typeof meta.byVendorName === 'string' ? meta.byVendorName : null,
    reason: typeof meta.reason === 'string' ? meta.reason : null,
    reason_code: removalReasonWireCode(meta.reasonCode),
    end_reason: isRemovalEndReason(meta.endReason) ? meta.endReason : null,
    pair_public: typeof meta.pairPublic === 'boolean' ? meta.pairPublic : null,
    pair_path: pairPathFor(pairSlugs),
    reply_due_at: typeof meta.replyDueAt === 'string' ? meta.replyDueAt : null,
    created_at: row.createdAt,
  };
}
