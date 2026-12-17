/**
 * `GET /api/vendor/needs` (AECI-1952, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.26) — one count
 * per kind of pending vendor work that no other portal read carries — Drizzle/D1.
 *
 * The Overview's "What needs you" list and the portal's tab counts both read it, so the
 * two cannot disagree. Kinds the portal already holds stay on their own reads.
 *
 * ── EACH COUNT REUSES ITS LIST'S PREDICATE ──────────────────────────────────
 * A count that scopes differently from the list it points at is a tab that says "2" over
 * a page that shows one. So every count imports the predicate of the handler the row
 * links to, the rule `vendor-updates.ts` holds for its cursors:
 *
 *   | count                   | predicate                                            |
 *   |-------------------------|------------------------------------------------------|
 *   | `unread_threads`        | `threadParticipantWhere` + `threadUnreadWhere`        |
 *   | `reports_to_answer`     | the received arm of `GET /api/vendor/pair-contests`, |
 *   |                         | `status = 'open'` (the rows with Accept and Decline) |
 *   | `removals_to_object`    | `vetoesOwnedByWhere`, in force, no open objection    |
 *   |                         | (the rows with "Object to this removal")             |
 *   | `seat_claims`           | `routedClaimsOf` (`pending_claims` on the seats read) |
 *   | `license_grants`        | the Billing read's pending-grant arm                 |
 *   | `proposals`             | `openProposalsFor`                                   |
 *   | `replies_not_published` | `vendorReviewsWhere` + the caller's reply `rejected` |
 *
 * ── OWNER-ONLY KINDS ────────────────────────────────────────────────────────
 * Seat claims carry claimant PII, and grants and proposals are an owner's decision, so
 * those three are counted for an owner seat only and are `0` for a member. The owner bit
 * is re-read from D1 on every call, as `requireSeatOwner` does, so a demotion takes
 * effect on the next read. A member is not refused: the other four counts are theirs.
 *
 * ── THREADS SWITCH ──────────────────────────────────────────────────────────
 * With the tier's threads switch off, the thread routes answer `404`, so the count is
 * `0` and no thread table is read.
 *
 * ── A READ ──────────────────────────────────────────────────────────────────
 * No audit row, no rate limit (reads are never rate-limited, ADR 0026), `no-store`.
 * No freshness scope: the portal refetches it when any scope moves, when the tab is
 * visible again, and after a portal write that changes a kind (`STAGE_2_REALTIME_SPEC.md`
 * §2.3). All statements run in one wave.
 */

import {
  VendorNeedsResponseSchema,
  type VendorNeedsProductCount,
  type VendorNeedsResponse,
} from '@aeci/shared';
import { and, asc, count, eq, gt, isNull, sql } from 'drizzle-orm';

import { getDb } from '../db/client';
import {
  claimThreads,
  licenseGrants,
  productProposals,
  products,
  profiles,
  reviewResponses,
  reviews,
  syncServicePairContests,
  syncServicePairVetoes,
  syncServiceVetoObjections,
  vendorRequests,
} from '../db/schema';
import { json } from '../http';
import { VENDOR_ADMIN_ROLE } from '../lib/claimed-vendors';
import { routedClaimsOf } from '../lib/claim-owner-routing';
import { threadParticipantWhere, threadsEnabled } from '../lib/claim-threads';
import { textAsc } from '../lib/collation';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import { PENDING } from '../lib/license-grants';
import { openProposalsFor } from '../lib/product-proposals';
import { vendorReviewsWhere } from '../lib/review-responses';
import { vetoesOwnedByWhere } from '../lib/sync-service-pair-rights';
import { threadUnreadWhere } from '../lib/thread-unread';
import { sessionVendorId, type VendorContext } from './vendor-shared';

const ZERO = [{ n: 0 }] as const;

export function createVendorNeedsHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const profileId = c.get('auth').userId;
    const { db } = dbFor(c.env);
    const now = new Date().toISOString();
    const threads = threadsEnabled(c.env);

    // The owner bit, read fresh (see the header). `requireVendor()` already checked
    // the role, the vendor and the ban.
    const owner = db
      .select({ seatOwner: profiles.seatOwner })
      .from(profiles)
      .where(
        and(
          eq(profiles.id, profileId),
          eq(profiles.vendorId, vendorId),
          eq(profiles.role, VENDOR_ADMIN_ROLE),
        ),
      )
      .limit(1);

    const [ownerRows, unread, reports, removals, claims, grants, proposals, replies] =
      await Promise.all([
        owner,
        threads
          ? db
              .select({ n: count() })
              .from(claimThreads)
              .where(and(threadParticipantWhere(vendorId), threadUnreadWhere(vendorId, profileId)))
          : Promise.resolve(ZERO),
        db
          .select({ n: count() })
          .from(syncServicePairContests)
          .where(
            and(
              eq(syncServicePairContests.routedTo, 'owner'),
              eq(syncServicePairContests.ownerVendorId, vendorId),
              eq(syncServicePairContests.status, 'open'),
            ),
          ),
        db
          .select({ n: count() })
          .from(syncServicePairVetoes)
          .where(
            and(
              vetoesOwnedByWhere(vendorId),
              isNull(syncServicePairVetoes.endedAt),
              sql`NOT EXISTS (SELECT 1 FROM ${syncServiceVetoObjections} WHERE ${syncServiceVetoObjections.vetoId} = ${syncServicePairVetoes.id} AND ${syncServiceVetoObjections.status} = 'open')`,
            ),
          ),
        // The three owner-only counts run for every seat and are dropped for a member
        // below, so the whole read stays one wave.
        db.select({ n: count() }).from(vendorRequests).where(routedClaimsOf(vendorId)),
        db
          .select({ n: count() })
          .from(licenseGrants)
          .where(
            and(
              eq(licenseGrants.vendorId, vendorId),
              eq(licenseGrants.status, PENDING),
              // Past its end it can no longer be accepted, the Billing read's rule.
              gt(licenseGrants.endsAt, now),
            ),
          ),
        db.select({ n: count() }).from(productProposals).where(openProposalsFor(vendorId)),
        db
          .select({
            id: products.id,
            slug: products.slug,
            name: products.name,
            n: count(reviews.id),
          })
          .from(reviews)
          .innerJoin(products, eq(products.id, reviews.productId))
          .where(
            and(
              vendorReviewsWhere(db, vendorId),
              sql`EXISTS (SELECT 1 FROM ${reviewResponses} WHERE ${reviewResponses.reviewId} = ${reviews.id} AND ${reviewResponses.vendorId} = ${vendorId} AND ${reviewResponses.status} = 'rejected')`,
            ),
          )
          .groupBy(products.id)
          // Case never decides the order (`API_CONTRACTS.md` §3.2); `id` settles a tie.
          .orderBy(textAsc(products.name), asc(products.id)),
      ]);

    const isOwner = ownerRows[0]?.seatOwner === true;
    const n = (rows: readonly { n: number }[]) => Number(rows[0]?.n ?? 0);
    const body: VendorNeedsResponse = {
      unread_threads: n(unread),
      reports_to_answer: n(reports),
      removals_to_object: n(removals),
      seat_claims: isOwner ? n(claims) : 0,
      license_grants: isOwner ? n(grants) : 0,
      proposals: isOwner ? n(proposals) : 0,
      replies_not_published: replies
        .filter((r) => Number(r.n) > 0)
        .map(
          (r): VendorNeedsProductCount => ({
            product: { id: r.id, slug: r.slug, name: r.name },
            count: Number(r.n),
          }),
        ),
    };
    validateResponseInDev(c.env, () => VendorNeedsResponseSchema.parse(body));
    // `json()` defaults to `private, no-store`: a per-seat answer is never cached.
    return json(body);
  };
}
