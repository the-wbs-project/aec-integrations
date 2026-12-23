/**
 * The operator console's queue counters, in one place (AECI-922, extended
 * by AECI-946).
 *
 * `GET /api/admin/summary` (the `/admin` SSR resolver's gate and the in-shell
 * badge feed) and `GET|PATCH /api/account` (the header's one-round-trip role
 * probe, AECI-617) both serve these numbers, and the web side renders them as
 * ONE total on the Operations trigger and on the account-menu badge. Two
 * implementations of "how many things are waiting" would let those two surfaces
 * disagree about the same number, so there is one.
 *
 * ── THE THREE QUEUES ARE DISJOINT, AND THAT IS LOAD-BEARING ─────────────────
 * The Operations trigger renders `reviews + requests + claims`. That sum is only
 * honest because the three sets do not overlap:
 *
 *   pending_reviews   reviews.status = 'pending'
 *   pending_requests  vendor_requests.status = 'open' AND kind = 'correction', PLUS
 *                     product_requests.status = 'open' (AECI-1377: a vendor asking us
 *                     to add a product, also on /admin/requests), PLUS
 *                     license_release_requests.status = 'open' (AECI-1373: an owner
 *                     asking us to free a license early), PLUS
 *                     integration_move_requests.status = 'open' (AECI-2452: a vendor
 *                     asking us to move an integration), so the badge counts what
 *                     /admin/requests lists. Four tables, so the four terms cannot
 *                     overlap. Open listing requests are NOT counted (AECI-1705): they
 *                     have no screen, and the operator works them from the
 *                     `listing-request-alert` email.
 *   pending_claims    vendor_requests.status = 'open' AND kind = 'claim'
 *
 * Requests and claims are the SAME TABLE split by `kind` — `/admin/requests` and
 * `/admin/claims` are two screens over `vendor_requests`. Counting requests
 * without the `kind` predicate would count every open claim twice in the total,
 * which is why `pendingRequests` is corrections-only and why `/admin/requests`
 * no longer offers a claims filter (`request-queue.ts`). If a third `kind` is
 * ever added, it needs its own counter and its own screen, or it silently
 * vanishes from the console's only live signal.
 *
 * `pending_reindex` (AECI-946) is disjoint from all three for the easy reason:
 * it is a different table entirely. It needs no predicate at all, because a row
 * in `gsc_recrawl_queue` IS a pending item — the Done button deletes rather than
 * flagging, precisely so that "is it waiting" never becomes a column whose
 * predicate this file would have to keep in step with a screen. The web side
 * badges it on its own nav entry only and leaves it out of the one total
 * (`ADMIN_TOTAL_QUEUE_KEYS`).

 * `pending_contests` (AECI-1008) is a different table too
 * (`integration_field_challenges`), counted as `routed_to = 'aeci' AND status =
 * 'open'` (plus stranded owner-routed rows, AECI-1005, and open protests,
 * AECI-1009), so it is disjoint from all four. It badges `/admin/contests` and is
 * summed into the Operations trigger and the header badge like the others.
 *
 * `pending_review_responses` (AECI-1177) counts `review_responses.status =
 * 'pending'`, the vendor replies awaiting pre-moderation
 * (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c). Another table, so disjoint from all
 * five. It badges `/admin/review-responses`.
 *
 * `pending_review_updates` (AECI-1613) counts `review_updates.status = 'pending'`,
 * reviewer updates to published reviews awaiting pre-moderation. Another table, so
 * disjoint from all six. It badges `/admin/review-updates`.
 *
 * ── WHY `open` AND NOT `open + in_review` ───────────────────────────────────
 * `vendor_requests.status` allows `open | in_review | resolved | rejected`, and
 * `in_review` is real: the inbound Linear webhook moves an actively-worked issue
 * there. It is deliberately NOT counted. Both queue screens default their status
 * filter to `open`, so a badge that counted `in_review` would nag about rows the
 * screen does not show — and the `status.moderation` depths on
 * `GET /api/admin/overview` are already `status = 'open'`, so counting it here
 * would make the badge and the dashboard disagree about the same backlog.
 *
 * That dashboard calls THIS function for its two request depths, for the other
 * half of the same reason: its "requests open" figure linked to `/admin/requests`,
 * which is corrections-only, so an all-kinds count named a number that page cannot
 * show. Its `pending_reviews` deliberately stays on the digest's own aggregate so
 * the tile and the 05:00 email lead with one number.
 */

import { and, count, eq, isNull, or, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  connectorEvidencedPairs,
  gscRecrawlQueue,
  integrationFieldChallenges,
  integrations,
  syncServicePairContests,
  syncServiceVetoObjections,
  reviewResponses,
  reviewUpdates,
  reviews,
  vendorRequests,
  productRequests,
  licenseReleaseRequests,
  integrationMoveRequests,
} from '../db/schema';
import { runBatch } from '../db/batch';
import { scalarMax, scalarMin } from '../db/dialect';

/** The seven counters, in the wire shape both endpoints return. */
export interface AdminQueueCounts {
  pending_reviews: number;
  pending_requests: number;
  pending_claims: number;
  pending_reindex: number;
  pending_contests: number;
  pending_review_responses: number;
  pending_review_updates: number;
}

/**
 * All seven counts in ONE D1 round trip. `db.batch` rather than `Promise.all`
 * because seven trivial `COUNT(*)`s are not worth five binding calls, and this
 * runs on the header probe of every signed-in admin page load.
 */
export async function readAdminQueueCounts(db: Db): Promise<AdminQueueCounts> {
  const [
    reviewRows,
    requestRows,
    claimRows,
    reindexRows,
    contestRows,
    replyRows,
    updateRows,
    productRequestRows,
    releaseRequestRows,
    pairReportRows,
    objectionRows,
    retractionRows,
    moveRequestRows,
  ] = await runBatch(db, [
    db.select({ value: count() }).from(reviews).where(eq(reviews.status, 'pending')),
    db
      .select({ value: count() })
      .from(vendorRequests)
      .where(and(eq(vendorRequests.status, 'open'), eq(vendorRequests.kind, 'correction'))),
    db
      .select({ value: count() })
      .from(vendorRequests)
      .where(and(eq(vendorRequests.status, 'open'), eq(vendorRequests.kind, 'claim'))),
    // No `where`: every row here is pending by construction. See the header.
    db.select({ value: count() }).from(gscRecrawlQueue),
    // AECI-1008: the AECi queue only. Owner-routed contests are decided by a
    // vendor, so counting them would nag an operator about work that is not theirs.
    db
      .select({ value: count() })
      .from(integrationFieldChallenges)
      .where(
        or(
          and(
            // AECi-routed, plus STRANDED owner-routed rows (owner vendor deleted, so
            // `owner_vendor_id` is NULL), which AECi decides since AECI-1005.
            or(
              eq(integrationFieldChallenges.routedTo, 'aeci'),
              and(
                eq(integrationFieldChallenges.routedTo, 'owner'),
                isNull(integrationFieldChallenges.ownerVendorId),
              ),
            ),
            eq(integrationFieldChallenges.status, 'open'),
          ),
          // AECI-1009: plus every OPEN PROTEST, which AECi decides. Disjoint from the
          // term above by construction: a protested row's `status` is `declined`.
          eq(integrationFieldChallenges.protestStatus, 'open'),
        ),
      ),
    // AECI-1177: vendor replies awaiting approval. Served by
    // `review_responses_status_updated_idx`.
    db
      .select({ value: count() })
      .from(reviewResponses)
      .where(eq(reviewResponses.status, 'pending')),
    // AECI-1613: reviewer updates awaiting approval. Served by
    // `review_updates_status_created_idx`.
    db.select({ value: count() }).from(reviewUpdates).where(eq(reviewUpdates.status, 'pending')),
    // AECI-1377: open product requests, also listed on `/admin/requests`, so they join
    // `pending_requests` too. Served by `product_requests_status_created_idx`.
    db.select({ value: count() }).from(productRequests).where(eq(productRequests.status, 'open')),
    // AECI-1373: open early-unassign requests, a section of `/admin/requests`.
    // Served by `license_release_requests_status_created_idx`.
    db
      .select({ value: count() })
      .from(licenseReleaseRequests)
      .where(eq(licenseReleaseRequests.status, 'open')),
    // AECI-2110: the Sync Service section of `/admin/contests` joins the `contests`
    // badge (one badge for one screen, §11b.12.15 ruling 12). Open AECi-routed reports,
    // plus every open protest. Disjoint: a protested report's `status` is `declined`.
    // Owner-routed reports are the owner's, shown read-only, and not counted.
    db
      .select({ value: count() })
      .from(syncServicePairContests)
      .where(
        or(
          and(
            eq(syncServicePairContests.routedTo, 'aeci'),
            eq(syncServicePairContests.status, 'open'),
          ),
          eq(syncServicePairContests.protestStatus, 'open'),
        ),
      ),
    // Open objections to a removal, five business days to answer (AECI-2192).
    db
      .select({ value: count() })
      .from(syncServiceVetoObjections)
      .where(eq(syncServiceVetoObjections.status, 'open')),
    retractionCount(db),
    // AECI-2452: open move requests, a section of `/admin/requests`. Served by
    // `integration_move_requests_status_created_idx`.
    db
      .select({ value: count() })
      .from(integrationMoveRequests)
      .where(eq(integrationMoveRequests.status, 'open')),
  ]);

  return {
    pending_reviews: reviewRows[0]?.value ?? 0,
    pending_requests:
      (requestRows[0]?.value ?? 0) +
      (productRequestRows[0]?.value ?? 0) +
      (releaseRequestRows[0]?.value ?? 0) +
      (moveRequestRows[0]?.value ?? 0),
    pending_claims: claimRows[0]?.value ?? 0,
    pending_reindex: reindexRows[0]?.value ?? 0,
    pending_contests:
      (contestRows[0]?.value ?? 0) +
      (pairReportRows[0]?.value ?? 0) +
      (objectionRows[0]?.value ?? 0) +
      (retractionRows[0]?.value ?? 0),
    pending_review_responses: replyRows[0]?.value ?? 0,
    pending_review_updates: updateRows[0]?.value ?? 0,
  };
}

/**
 * The "To retract in the review app" entries (AECI-2170), counted for the badge
 * (AECI-2110): one per pair key that has an accepted existence report and still a live
 * row AEC Integrations holds (not retired, not claimed, not added by a vendor). The
 * same rule as `GET /api/admin/pair-contests?retractions=true` (`isUpstreamLive` over
 * `rowsOnPairKeys`), in SQL so the header probe stays one round trip. The key is the
 * report's anchor's connector and its two endpoints, id-sorted.
 */
function retractionCount(db: Db) {
  const r = syncServicePairContests;
  const i = integrations;
  const p = connectorEvidencedPairs;
  const keys = sql`(SELECT DISTINCT
      coalesce(ai.powered_by_product_id, ap.connector_product_id) AS c,
      ${scalarMin(sql.raw('coalesce(ai.source_product_id, ap.product_a_id)'), sql.raw('coalesce(ai.target_product_id, ap.product_b_id)'))} AS a,
      ${scalarMax(sql.raw('coalesce(ai.source_product_id, ap.product_a_id)'), sql.raw('coalesce(ai.target_product_id, ap.product_b_id)'))} AS b
    FROM ${r}
    LEFT JOIN ${i} AS ai ON ai.id = ${r.integrationId}
    LEFT JOIN ${p} AS ap ON ap.id = ${r.evidencedPairId}
    WHERE ${r.status} = 'accepted' AND ${r.kind} = 'existence')`;
  const upstreamLive = (claimed: string, origin: string, retired: string) =>
    sql.raw(`${retired} IS NULL AND ${claimed} IS NULL AND ${origin} <> 'vendor'`);
  return db
    .select({ value: count() })
    .from(sql`${keys} AS k`)
    .where(
      sql`k.c IS NOT NULL AND (
        EXISTS (SELECT 1 FROM ${p} AS q WHERE q.connector_product_id = k.c AND q.product_a_id = k.a AND q.product_b_id = k.b AND ${upstreamLive('q.claimed_at', 'q.origin', 'q.retired_at')})
        OR EXISTS (SELECT 1 FROM ${i} AS j WHERE j.powered_by_product_id = k.c AND ((j.source_product_id = k.a AND j.target_product_id = k.b) OR (j.source_product_id = k.b AND j.target_product_id = k.a)) AND ${upstreamLive('j.claimed_at', 'j.origin', 'j.retired_at')})
      )`,
    );
}
