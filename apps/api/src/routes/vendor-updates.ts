/**
 * The vendor-portal freshness cursor (`GET /api/vendor/updates`, AECI-627 /
 * `STAGE_2_REALTIME_SPEC.md` §2) — Drizzle/D1.
 *
 * ADR 0023 answered `STAGE_2_SPEC.md` §8.2's deferred transport question with
 * **scoped client revalidation over a cheap per-vendor cursor**, not Durable-Object
 * WebSockets and not SSE. Nothing that changes a vendor's portal state is
 * sub-second — two of the seven producers are once-a-day crons — so a socket would
 * deliver a 24-hour-stale event with 50 ms of transport latency, at the cost of a
 * `durable_objects` binding in four wrangler environments, a WebSocket upgrade
 * threaded through the SSR Worker's `/api/*` passthrough, and fan-out coupling on
 * every write. This endpoint is the whole server side of the alternative.
 *
 * The client (`VendorLiveSync`, AECI-629) polls it on a visibility-aware cadence
 * and refetches **only** the sections whose cursor moved.
 *
 * ── THE INVARIANT THIS MODULE EXISTS TO HOLD ────────────────────────────────
 * **Every cursor query reuses the scoping predicate of the handler it is a cursor
 * for.** Not "an equivalent predicate" — the same one, imported, so the two
 * cannot drift. A cursor that scopes differently from its payload fails in one of
 * two directions, and both are silent:
 *
 *   - **Too narrow** → the cursor never moves for a change the payload would
 *     show. The client stops refetching that section and the portal goes
 *     permanently stale, with no error anywhere to notice.
 *   - **Too wide** → the cursor moves on a row the payload will never return.
 *     The client refetches forever and finds nothing (a self-inflicted poll
 *     amplifier), and worse, the timestamp itself leaks the *existence* of
 *     another vendor's write. There is no RLS behind `/api/vendor/*` (ADR 0016),
 *     so a `WHERE` clause here is not a filter — it IS the authorization.
 *
 * So the predicates live at their handlers, not here:
 *
 *   | scope          | predicate lives in                                          |
 *   |----------------|-------------------------------------------------------------|
 *   | `profile`      | trivially `vendors.id = <session vendor>`                    |
 *   | `entitlement`  | `licenses` on a `billing_accounts` row of the session vendor, |
 *   |                | plus `license_grants.vendor_id` (AECI-1615)                  |
 *   | `products`     | `ownedProductIds` (`vendor-shared.ts`)                       |
 *   | `integrations` | `ownedEndpointJoin` (`lib/attestation-authority.ts`), plus   |
 *   |                | the owned-rows predicates (`lib/owned-integrations.ts`)      |
 *   | `notifications`| `vendorNotificationLedgerWhere` (`vendor-notifications.ts`)  |
 *   | `requests`     | `vendorRequestsWhere` (`vendor-shared.ts`)                   |
 *   | `contests`     | `vendorContestsWhere` (`lib/integration-contests.ts`)        |
 *   | `catalogue`    | `ownedConnectorCatalogIds` (`lib/vendor-connector-catalog.ts`) |
 *   | `reviews`      | `vendorReviewsWhere` (`lib/review-responses.ts`), plus the   |
 *   |                | caller's own replies (`review_responses.vendor_id`), plus    |
 *   |                | approved/removed reviewer updates on those reviews (1613),   |
 *   |                | plus `vendorRemovedReviewsWhere` on `removed_at` (1657)      |
 *   | `threads`      | trivially `claim_threads.vendor_a_id` or `vendor_b_id` =     |
 *   |                | <session vendor> (§15.5: the two companies are stamped on    |
 *   |                | the thread, and access to a claim-less thread reads them)    |
 *
 * `vendorId` comes from `c.get('auth')` and never from the request — the AECI-520
 * invariant; the endpoint takes no parameters at all.
 *
 * ── READ-ONLY: NO `audit_log` ROW ───────────────────────────────────────────
 * §26.1 governs writes ("no state change without an audit row"). This changes no
 * state, so it emits nothing — and it must stay that way: at one poll per 20 s
 * per open tab, auditing it would make the `audit_log` scan that
 * `GET /api/vendor/notifications` depends on grow without bound, i.e. this
 * endpoint would degrade the very list it is a cursor for.
 *
 * ── ONE ROUND TRIP ──────────────────────────────────────────────────────────
 * Twelve SELECTs in one `db.batch([...])` for ten scopes (six until AECI-1008
 * added `contests`, one per scope until AECI-992 split `integrations` in two,
 * eight until AECI-1089 added the owned-rows statement, nine until AECI-1083
 * added `catalogue`, ten until AECI-1176 added `reviews`, and eleven until
 * AECI-1538 added `threads`). The Worker pays per D1 hop, and this is the most frequently called
 * endpoint on the surface, so eight sequential reads would multiply the epic's
 * cost by eight for no benefit. Each statement returns a single aggregate row.
 * `integrations` is the one scope fed by several statements: its own rows and the
 * claims and attestations under them (AECI-992), and the rows the vendor owns in
 * either table (AECI-1089).
 *
 * `db.batch` here carries **no** mutation, which makes it the one batch in the
 * codebase that is not about atomicity. It is about the round trip. (Atomicity is
 * free anyway: aggregate reads have nothing to roll back.)
 */

import {
  VENDOR_PORTAL_SCOPES,
  VendorUpdatesResponseSchema,
  type VendorRevisions,
  type VendorUpdatesResponse,
} from '@aeci/shared';
import { and, eq, inArray, max, sql } from 'drizzle-orm';

import { getDb } from '../db/client';
import {
  attestations,
  auditLog,
  claimThreadMessages,
  claimThreads,
  claims,
  connectorCatalogs,
  connectorEvidencedPairs,
  connectorStubMappings,
  connectorStubs,
  integrationFieldChallenges,
  integrations,
  productVendors,
  products,
  reviewResponses,
  reviewUpdates,
  reviews,
  vendorRequests,
  vendors,
} from '../db/schema';
import { submitCount } from '../posthog';
import { json } from '../http';
import { ownedEndpointJoin } from '../lib/attestation-authority';
import { ONE_ROW } from '../lib/integration-claims';
import { ownedEvidencedPairsWhere, ownedIntegrationsWhere } from '../lib/owned-integrations';
import { vendorContestsWhere } from '../lib/integration-contests';
import { ownedConnectorCatalogIds } from '../lib/vendor-connector-catalog';
import { vendorRemovedReviewsWhere, vendorReviewsWhere } from '../lib/review-responses';
import { threadParticipantWhere } from '../lib/claim-threads';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import { vendorNotificationLedgerWhere } from './vendor-notifications';
import {
  ownedProductIds,
  sessionVendorId,
  vendorRequestsWhere,
  type VendorContext,
} from './vendor-shared';
import { runBatch } from '../db/batch';

/**
 * How recent the newest cursor must be for a response to be tagged
 * `changed:some`.
 *
 * The endpoint is stateless — it has no idea what the caller last saw — so
 * "changed" cannot mean "changed since your last poll". It means **"something in
 * this vendor's portal moved within one poll interval of this response"**, which
 * is the question the metric is actually there to answer: would a poll at the
 * shipped cadence have carried news?
 *
 * The value is the **longest** shipped interval (60 s, the visible-but-unfocused
 * lane), not the shortest. That deliberately over-counts `some` for a 20 s
 * focused client — one write can be tagged `some` on three consecutive polls —
 * because the decision this metric feeds is "is the polling transport still the
 * right call, or is it time for the Durable Object?" and that decision must not
 * be biased toward "nothing ever changes". Read the `some` ratio as an upper
 * bound.
 */
export const VENDOR_UPDATES_CHANGE_WINDOW_MS = 60_000;

/**
 * The later of two cursors, compared **as strings**.
 *
 * That is not laziness: it is the same comparison SQLite's `MAX()` just performed
 * over the same TEXT columns, so the merge below cannot disagree with the
 * aggregates it is merging. Every `*_at` column in the app DB is an ISO-8601 UTC
 * string from `toISOString()`, for which lexicographic and chronological order
 * coincide. `Date.parse` would introduce a second, subtly different ordering, and
 * would turn a value it cannot parse into `NaN` — i.e. into "not newer", which is
 * the stale direction.
 */
function laterOf(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a >= b ? a : b;
}

/** {@link laterOf} folded over any number of cursors; `null` when all are. */
function latestOf(...values: (string | null)[]): string | null {
  return values.reduce<string | null>(laterOf, null);
}

/**
 * `some` when anything moved inside {@link VENDOR_UPDATES_CHANGE_WINDOW_MS} of
 * `asOf`, `none` otherwise. An unparseable cursor counts as `none` — a metric
 * must never be the thing that 500s a request.
 */
function changedTag(revisions: VendorRevisions, asOf: number): 'none' | 'some' {
  const newest = VENDOR_PORTAL_SCOPES.reduce<string | null>(
    (acc, scope) => laterOf(acc, revisions[scope]),
    null,
  );
  if (newest === null) return 'none';
  const at = Date.parse(newest);
  return Number.isFinite(at) && at >= asOf - VENDOR_UPDATES_CHANGE_WINDOW_MS ? 'some' : 'none';
}

export function createVendorUpdatesHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const { db } = dbFor(c.env);

    // Stamped BEFORE the read, so `server_time` is never later than the data it
    // describes. A change landing mid-batch is then reported on the next poll
    // rather than skipped by a client treating it as a high-water mark.
    const asOf = Date.now();

    const [
      profileRows,
      entitlementRows,
      productRows,
      integrationRowRows,
      integrationRows,
      ownedRows,
      ledgerRows,
      requestRows,
      contestRows,
      catalogueRows,
      reviewRows,
      threadRows,
    ] = await runBatch(db, [
      // `profile` — the vendor's own row. Also moves on the `verified` mirror
      // flip, which is the point: that flip is an admin action the vendor must
      // see without reloading.
      db.select({ value: vendors.updatedAt }).from(vendors).where(eq(vendors.id, vendorId)),

      // `entitlement` — since AECI-1355 the plan is the vendor's licenses, so this
      // is the newest `updated_at` over every license on every billing account of
      // the vendor, live or ended: a grant, an assignment, a re-term and an end
      // each stamp it. Every license write lands in `lib/license.ts`, which stamps
      // `updated_at` on the rows it touches. An aggregate with no GROUP BY always
      // returns exactly one row (NULL when the set is empty), so "never held a
      // license" needs no branch here.
      //
      // AECI-1615: a grant waiting for the owner's accept has no license yet, so the
      // newest `license_grants.updated_at` of the vendor is a second term: a grant made,
      // withdrawn or expired then refreshes the open Billing tab. Scalar subqueries, so
      // the scope stays one statement. Quoted by hand with aliases: on a one-table
      // select Drizzle renders a column without its table, which is ambiguous in a join.
      db
        .select({
          licenses: sql<
            string | null
          >`(select max(l."updated_at") from "licenses" l inner join "billing_accounts" b on b."id" = l."billing_account_id" where b."vendor_id" = ${vendorId})`,
          grants: sql<
            string | null
          >`(select max(g."updated_at") from "license_grants" g where g."vendor_id" = ${vendorId})`,
        })
        .from(sql`(SELECT 1)`),

      // `products` — every product the vendor owns, via the shared subquery.
      db
        .select({ value: max(products.updatedAt) })
        .from(products)
        .where(inArray(products.id, ownedProductIds(db, vendorId))),

      // `integrations`, first half (AECI-992) — the integration rows themselves.
      //
      // The list handler ships row fields (`name`, `mechanism_kind`,
      // `mechanism_name`, and `attestable`, derived from
      // `powered_by_product_id`). An edit to those moves no claim, and an owned
      // integration with no claim at all has nothing for the second half to
      // join through. So this reads `integrations.updated_at` from
      // `integrations` directly, under the same `ownedEndpointJoin` the list
      // resolves its authority map with. Same predicate, one more column: the
      // scoping is unchanged, only what counts as a change widened.
      //
      // This half covers the endpoint-scoped list only, which reads no
      // `connector_evidenced_pairs` row. The list's `owned` rows, pairs included,
      // are the third half below (AECI-1089).
      db
        .select({ value: max(integrations.updatedAt) })
        .from(integrations)
        .innerJoin(productVendors, ownedEndpointJoin(vendorId)),

      // `integrations`, second half — claims ∪ attestations on the caller's ATTESTABLE
      // surface, over the exact three-table join `resolveClaimAuthority` uses.
      //
      // Two deliberate choices:
      //   1. `LEFT JOIN attestations`, so a claim with no attestation still
      //      contributes its own `updated_at`. The join multiplies rows
      //      (a vendor owning both endpoints matches `product_vendors` twice);
      //      MAX is insensitive to duplicates, so that costs nothing but scan.
      //   2. **No `retracted_at IS NULL` filter**, unlike the list handler's
      //      `liveAttestationsWhere`. That is a CONTENT filter, not a scoping
      //      one, and applying it here would break the cursor: a bare retract
      //      (DELETE with no replacement) only stamps `retracted_at` on the
      //      existing row, so a live-only cursor would not move even though the
      //      lane the vendor is looking at just emptied.
      db
        .select({
          claims: max(claims.updatedAt),
          attestations: max(attestations.updatedAt),
        })
        .from(claims)
        .innerJoin(integrations, eq(integrations.id, claims.integrationId))
        .innerJoin(productVendors, ownedEndpointJoin(vendorId))
        .leftJoin(attestations, eq(attestations.claimId, claims.id)),

      // `integrations`, third half (AECI-1089) — the rows the vendor OWNS, in both
      // tables, under the SAME two predicates `loadOwnedIntegrations` reads the
      // list's `owned` array with. A third-party owner holds neither endpoint, so
      // `ownedEndpointJoin` above never sees its rows, and it never read
      // `connector_evidenced_pairs` at all. One statement: two scalar subqueries
      // over a one-row source, each an indexed MAX on `built_by_vendor_id`.
      //
      // It counts owned `integrations` rows the attestable list already carries,
      // which is wider than the `owned` array but not wider than the response:
      // every row it counts is the caller's own and is in one list or the other.
      // Unfiltered on `retired_at`, for the reason the row term above is.
      db
        .select({
          rows: sql<string | null>`(${db
            .select({ value: max(integrations.updatedAt) })
            .from(integrations)
            .where(ownedIntegrationsWhere(vendorId))})`,
          pairs: sql<string | null>`(${db
            .select({ value: max(connectorEvidencedPairs.updatedAt) })
            .from(connectorEvidencedPairs)
            .where(ownedEvidencedPairsWhere(vendorId))})`,
        })
        .from(ONE_ROW),

      // `notifications` — the §7.3 `notification.sent` ledger, under the list
      // endpoint's own predicate (action + 90-day window + the vendor filter: the
      // `vendor_id` column, or `metadata.vendorId` on rows written before
      // AECI-1192). Ops-routed rows store NULL in both, which can never equal a
      // caller's id — the same structural isolation the list relies on.
      db
        .select({ value: max(auditLog.createdAt) })
        .from(auditLog)
        .where(vendorNotificationLedgerWhere(vendorId)),

      // `requests` — `vendor_requests` carries NO `updated_at` column (verified
      // against `db/schema.ts`), and its only mutation after insert is the
      // admin resolve, which stamps `resolved_at`. So COALESCE over the two
      // lifecycle columns is the whole change surface: an open request reports
      // when it arrived, a resolved one when it was answered.
      db
        .select({
          value: max(sql`coalesce(${vendorRequests.resolvedAt}, ${vendorRequests.createdAt})`),
        })
        .from(vendorRequests)
        .where(vendorRequestsWhere(vendorId, ownedProductIds(db, vendorId))),

      // `contests` (AECI-1008) — every contest this vendor filed or decides,
      // under the SAME predicate `GET /api/vendor/contests` uses. `updated_at`
      // moves on submit, withdraw and every decision, which is the whole change
      // surface of a contest row.
      db
        .select({ value: max(integrationFieldChallenges.updatedAt) })
        .from(integrationFieldChallenges)
        .where(vendorContestsWhere(vendorId)),

      // `catalogue` (AECI-1083) — the connector catalogues this vendor maintains,
      // under `ownedConnectorCatalogIds`, the SAME predicate
      // `GET /api/vendor/products/:id/connector-catalog` resolves its catalogue with.
      // Three terms in one statement: the catalogue row (moves on the `managed_by`
      // flip, which is what turns the tab's edit controls on or off), its mapping
      // rows (a seat edit, an operator edit, a sync page) and its stubs (a sync page
      // that adds, renames or removes a listing). The stub term is not redundant:
      // promote skips each unchanged row per table, so a new listing (no mapping row,
      // §9a.4's pending) or a removal moves the stub alone.
      // For a vendor holding no catalogue, every subquery is empty and it is NULL.
      db
        .select({
          catalogs: sql<string | null>`(${db
            .select({ value: max(connectorCatalogs.updatedAt) })
            .from(connectorCatalogs)
            .where(inArray(connectorCatalogs.id, ownedConnectorCatalogIds(db, vendorId)))})`,
          mappings: sql<string | null>`(${db
            .select({ value: max(connectorStubMappings.updatedAt) })
            .from(connectorStubMappings)
            .where(
              inArray(connectorStubMappings.catalogId, ownedConnectorCatalogIds(db, vendorId)),
            )})`,
          stubs: sql<string | null>`(${db
            .select({ value: max(connectorStubs.updatedAt) })
            .from(connectorStubs)
            .where(inArray(connectorStubs.catalogId, ownedConnectorCatalogIds(db, vendorId)))})`,
        })
        .from(ONE_ROW),

      // `reviews` (AECI-1176, §11c.13) — four terms in one statement. The approved
      // reviews of the caller's owned products, under `vendorReviewsWhere`, the SAME
      // predicate `GET /api/vendor/reviews` lists with: a newly approved review moves
      // `reviews.updated_at`. And the caller's own replies, any status, on the
      // `(vendor_id, updated_at)` index: every vendor write and every admin decision
      // stamps `updated_at`. Co-owners' replies are deliberately NOT a term: a
      // co-owner's pending write would otherwise move this vendor's cursor and leak
      // that it happened (the "too wide" failure in the header).
      db
        .select({
          reviews: sql<string | null>`(${db
            .select({ value: max(reviews.updatedAt) })
            .from(reviews)
            .where(vendorReviewsWhere(db, vendorId))})`,
          replies: sql<string | null>`(${db
            .select({ value: max(reviewResponses.updatedAt) })
            .from(reviewResponses)
            .where(eq(reviewResponses.vendorId, vendorId))})`,
          // AECI-1613: reviewer updates the vendor list shows. An approve or a remove
          // stamps `updated_at`. Pending and rejected updates are deliberately NOT a
          // term: the portal never shows them, so their writes must not move the
          // cursor. Scoped through the same `vendorReviewsWhere` as the list.
          updates: sql<string | null>`(${db
            .select({ value: max(reviewUpdates.updatedAt) })
            .from(reviewUpdates)
            .innerJoin(reviews, eq(reviews.id, reviewUpdates.reviewId))
            .where(
              and(
                inArray(reviewUpdates.status, ['approved', 'removed']),
                vendorReviewsWhere(db, vendorId),
              ),
            )})`,
          // AECI-1657: an admin removal (AECI-1643) drops a review out of the
          // approved term, which moves only when the removed review was the newest.
          // `removed_at` is stamped once, at the removal, so this term moves exactly
          // then. It reads only the caller's owned products and exposes only a removal
          // time, so it is not "too wide". See `vendorRemovedReviewsWhere`.
          // AECI-2339: a withdrawal stamps `withdrawn_at` instead, once, at the write.
          removed: sql<string | null>`(${db
            .select({ value: max(sql`coalesce(${reviews.removedAt}, ${reviews.withdrawnAt})`) })
            .from(reviews)
            .where(vendorRemovedReviewsWhere(db, vendorId))})`,
        })
        .from(ONE_ROW),

      // `threads` (AECI-1538, `STAGE_2_ATTESTATIONS_SPEC.md` §15.9) — the private row
      // threads where the caller is either company, on the two `claim_threads_vendor_*`
      // indexes. Three terms in one statement, over one LEFT JOIN, so no compound
      // SELECT (D1 caps those at five terms):
      //   - `max(coalesce(deleted_at, created_at))` over the messages. A post stamps
      //     `created_at`. A soft delete stamps `deleted_at`, which is later than every
      //     message that existed when it ran, so it always moves the max.
      //   - `max(closed_at)`: a close (§15.10) writes no message, and the thread view
      //     must drop its composer.
      //   - `max(help_requested_at)`: "Ask AEC Integrations" writes no message either.
      // Unfiltered on `closed_at` and on the claim: a closed or claim-less thread is
      // still the caller's to read (§15.10). The other company's posts and deletes are
      // terms on purpose: both companies read every message slot (§15.3, §15.4).
      // A thread is created with its first message, so `claim_threads.created_at` adds
      // nothing. For a vendor in no thread, every term is NULL.
      db
        .select({
          messages: max(
            sql<string>`coalesce(${claimThreadMessages.deletedAt}, ${claimThreadMessages.createdAt})`,
          ),
          closed: max(claimThreads.closedAt),
          help: max(claimThreads.helpRequestedAt),
        })
        .from(claimThreads)
        .leftJoin(claimThreadMessages, eq(claimThreadMessages.threadId, claimThreads.id))
        .where(threadParticipantWhere(vendorId)),
    ]);

    const integrationRow = integrationRows[0];
    const revisions: VendorRevisions = {
      // A granted seat whose vendor row has since been deleted reports `null`
      // rather than 404-ing. `GET /api/vendor/me` owns that 404; a cursor that
      // threw would only take the poll loop down alongside it.
      profile: profileRows[0]?.value ?? null,
      entitlement: latestOf(
        entitlementRows[0]?.licenses ?? null,
        entitlementRows[0]?.grants ?? null,
      ),
      products: productRows[0]?.value ?? null,
      integrations: latestOf(
        integrationRowRows[0]?.value ?? null,
        integrationRow?.claims ?? null,
        integrationRow?.attestations ?? null,
        ownedRows[0]?.rows ?? null,
        ownedRows[0]?.pairs ?? null,
      ),
      notifications: ledgerRows[0]?.value ?? null,
      requests: requestRows[0]?.value ?? null,
      contests: contestRows[0]?.value ?? null,
      catalogue: latestOf(
        catalogueRows[0]?.catalogs ?? null,
        catalogueRows[0]?.mappings ?? null,
        catalogueRows[0]?.stubs ?? null,
      ),
      reviews: latestOf(
        reviewRows[0]?.reviews ?? null,
        reviewRows[0]?.replies ?? null,
        reviewRows[0]?.updates ?? null,
        reviewRows[0]?.removed ?? null,
      ),
      threads: latestOf(
        threadRows[0]?.messages ?? null,
        threadRows[0]?.closed ?? null,
        threadRows[0]?.help ?? null,
      ),
    };

    const body: VendorUpdatesResponse = {
      revisions,
      server_time: new Date(asOf).toISOString(),
    };

    // A high `none` ratio is the evidence for lengthening the poll interval; a
    // high `some` ratio is the evidence for revisiting ADR 0023's re-open
    // trigger. Cataloged in `docs/OBSERVABILITY.md`.
    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.api.vendor.updates', 1, [
      `changed:${changedTag(revisions, asOf)}`,
    ]);

    validateResponseInDev(c.env, () => VendorUpdatesResponseSchema.parse(body));
    // `json()` defaults to `private, no-store`. Load-bearing rather than
    // incidental: the response is per-vendor and by construction stale the
    // instant it is written, so an intermediary caching it would report
    // "nothing changed" to a portal where something had.
    return json(body);
  };
}
