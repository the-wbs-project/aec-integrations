/**
 * Vendor-portal deny matrix (AECI-520) — the acceptance gate for
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.
 *
 * There is NO row-level security behind `/api/vendor/*` (ADR 0016 — D1 has none).
 * The only things stopping vendor A from reading or writing vendor B's rows are
 * (1) the `requireVendor()` guard and (2) the `vendor_id` filter inside each
 * handler. So unlike `vendor.spec.ts` — which stubs the session — this spec
 * composes the REAL guard with the REAL handlers over the in-memory D1 harness,
 * driving them with genuinely signed JWTs. If this file passes, the isolation
 * claim is tested end to end rather than asserted.
 *
 * The matrix (▸ = the cells that only exist here):
 *   every /api/vendor/* route
 *     anon                     → 401
 *     verified token, no row   → 401
 *     reviewer                 → 403
 *   ▸ site admin               → 403  (no impersonation at launch)
 *   ▸ vendor_admin, vendor_id null → 403 (half-granted seat)
 *     banned vendor_admin      → 403  (ban precedes role — the §7 gate)
 *     granted seat             → 200
 *   ▸ CROSS-VENDOR, as a fully valid seat of another vendor:
 *       GET  /me      → only own vendor + own products
 *       GET  /seats   → only own seats
 *       PATCH /products/:id on a foreign product → 404, row unmutated, no audit
 *
 * AECI-607 adds the four `/products/:id/versions` routes to every cell above,
 * plus the one gate that is NOT part of `requireVendor()`: version WRITES also
 * require the `attestation.author` capability, answering 403
 * `ENTITLEMENT_REQUIRED` without it (AECI-623; it was the `vendors.verified`
 * mirror and `FORBIDDEN` before that), and ownership
 * is evaluated first so a non-owner still gets a 404 rather than a 403 that
 * would confirm the product exists.
 *
 * AECI-301 adds the four attestation-authoring routes on the same terms, with the
 * ownership question asked one grain up — at the INTEGRATION, via
 * `lib/attestation-authority.ts` rather than `requireOwnedProduct`. Two properties
 * are specific to it and are pinned below: a claim on an integration the caller
 * touches neither endpoint of is a 404 **indistinguishable from a claim that does
 * not exist**, and `GET /api/vendor/integrations` shows a vendor only its own
 * attestable surface.
 *
 * AECI-627 adds `GET /api/vendor/updates`, the polling freshness cursor. It takes
 * every guard cell too, and its isolation cell is a *timestamp* one rather than a
 * payload one: the endpoint returns no rows at all, so what must not leak is the
 * fact that another vendor's row moved. There is no RLS behind it (ADR 0016), so
 * the six `WHERE` clauses are the whole authorization.
 *
 * AECI-606 adds `GET /api/vendor/data-objects`, the surface's FIRST route with no
 * ownership question at all — the `data_object` vocabulary is AECi-curated and
 * holds no vendor-owned rows, so there is nothing to scope. It still takes every
 * guard cell above. What differs is the isolation cell: for every other route the
 * assertion is that two vendors see DIFFERENT data, and here it is that they see
 * the SAME data, deliberately. That inversion is why the cell is written out
 * rather than left to the generic sweep.
 *
 * AECI-1006 adds `PATCH /api/vendor/integrations/:id`, the owner's edit. It takes
 * every guard cell, and INTEGRATION_AB is seeded as vendor A's, claimed, so the
 * granted-seat cell reaches a real write. Its isolation cells are the owner rule
 * one grain up from the endpoint rule: the other endpoint vendor gets a 403, and a
 * vendor on neither endpoint gets the unknown-id 404.
 *
 * AECI-1176 adds the four review-reply routes (`STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §11c.14). They take every guard cell. Their own cells: a seat on a vendor that does
 * not own the review's product gets the unknown-review 404 on every write; a co-owner
 * (a non-primary `product_vendors` row) may reply whether or not it pays for the
 * product; and a seat with no plan may create, edit and withdraw a reply and read its
 * list, because every claimed tier holds `review.reply` since AECI-1590 (§11c.9). A
 * caller with no seat is still refused by the guard (the reviewer cell above).
 *
 * AECI-1387 adds `GET /api/vendor/billing` and the pre-existing
 * `POST /api/vendor/licenses/:id/release-request` (AECI-1373). Both are owner-seat
 * routes: every guard cell, then a member seat gets `403` and the other vendor sees
 * only its own licenses (or a `404` on ours).
 *
 * AECI-1388 adds the two E5.2 license writes, `POST /api/vendor/licenses/:id/assign`
 * and `PATCH /api/vendor/licenses/:id`. Owner-seat routes like the two above. The
 * assign's granted-seat cell aims at LICENSE_A, which is already on PRODUCT_A, so it
 * proves the guard passed with `409 LICENSE_ALREADY_ASSIGNED`; its own describe seeds a
 * pool license for the `200`.
 *
 * AECI-1389 adds `PUT /api/vendor/billing/email` under the same owner-seat cells.
 *
 * AECI-1615 adds `POST /api/vendor/license-grants/:id/accept`, an owner-seat route. Its
 * granted-seat cell aims at an unknown grant id (the `404`); its own describe accepts a
 * seeded grant for the `200`, refuses a member seat with `403`, and answers the other
 * vendor's owner with the unknown-id `404`.
 *
 * AECI-1677 adds `GET` and `POST /api/vendor/legal-acceptance`, the acceptance screen. The
 * read takes every guard cell. The accept is an owner-seat route registered with
 * `allowTermsPending`. With nothing in force its granted-seat cell meets `422
 * LEGAL_ACCEPTANCE_NOT_PENDING`. Its own describe puts a Vendor Terms version in force:
 * then every other vendor write answers `403 LEGAL_ACCEPTANCE_REQUIRED`, every read still
 * answers, the accept and the Stripe portal pass the guard, and the accept lifts the block.
 *
 * AECI-1501 adds the three Stripe routes (checkout, licenses/add, portal). The harness
 * has no Stripe client, so a granted owner passes every guard and meets `503
 * STRIPE_UNAVAILABLE`, the tier gate (`vendor-billing-stripe.spec.ts` covers the rest).
 *
 * AECI-1417 adds the owner's "Proposed products": `GET /api/vendor/proposals` and the
 * two decisions. Owner-seat routes. The granted-seat cell of each decision aims at an
 * unknown proposal id, so it proves the guard passed with the `404` a proposal of
 * another vendor also gets (`vendor-proposals.spec.ts` covers the rest).
 *
 * AECI-2040 adds `POST /api/vendor/sync-service-pairs`, a seat-only write. VENDOR_A
 * holds no Sync Service, so the granted-seat cell proves the guard passed with the
 * connector's `404` (`vendor-sync-service-pair-create.spec.ts` covers the rest).
 *
 * AECI-1424 adds the owner's product create, `POST /api/vendor/products`. An owner-seat
 * route. VENDOR_A does not own its record, so the granted-seat cell proves the guard
 * passed with `409 VENDOR_NOT_OWNED` (`vendor-product-create.spec.ts` covers the rest).
 */

import { ApiErrorCode, LEGAL_AGREEMENT_CURRENT_VERSIONS } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attestations,
  auditLog,
  billingAccounts,
  claims,
  integrations,
  legalVersions,
  licenseGrants,
  licenses,
  productRequests,
  productVendors,
  productVersions,
  products,
  profiles,
  recrawlSubmissionCauses,
  recrawlSubmissions,
  reviewResponses,
  reviews,
  taxonomyDataObjects,
  vendors,
  vendorSuspensions,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { requireVendor, type AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { makeTestJwks, type TestJwks } from '../test/auth';
import { fakeExecutionContext } from '../test/helpers';
import { seedLicense } from '../test/licenses';
import {
  createUpdateVendorProductHandler,
  createUpdateVendorProfileHandler,
  createVendorMeHandler,
  createVendorSeatsHandler,
} from './vendor';
import { createListVendorProductConnectorsHandler } from './vendor-connectors';
import { createVendorSharedIntegrationsHandler } from './vendor-shared-integrations';
import { createListVendorDeliveredPairsHandler } from './vendor-delivered-pairs';
import { createListVendorNotificationsHandler } from './vendor-notifications';
import {
  createListVendorHistoryHandler,
  createVendorHistoryCsvHandler,
  createVendorHistoryFollowUpHandler,
} from './vendor-history';
import { createListVendorRecrawlSubmissionsHandler } from './vendor-recrawl-submissions';
import {
  createDeleteProductVersionHandler,
  createListProductVersionsHandler,
  createProductVersionHandler,
  createUpdateProductVersionHandler,
} from './vendor-product-versions';
import {
  createListVendorIntegrationsHandler,
  createDeleteVendorClaimHandler,
  createRetractVendorAttestationHandler,
  createUpsertVendorAttestationHandler,
  createVendorClaimHandler,
} from './vendor-attestations';
import { createListDataObjectsHandler } from './vendor-data-objects';
import { createCreateVendorIntegrationHandler } from './vendor-integration-create';
import { createCreateSyncServicePairHandler } from './vendor-sync-service-pair-create';
import {
  createFileVetoHandler,
  createFileVetoObjectionHandler,
  createListVendorVetoesHandler,
  createWithdrawVetoHandler,
} from './vendor-sync-service-vetoes';
import {
  createDecidePairContestHandler,
  createFilePairProtestHandler,
  createListVendorPairContestsHandler,
  createSubmitPairContestHandler,
  createWithdrawPairContestHandler,
} from './vendor-pair-contests';
import { createPossibleDuplicatesHandler } from './vendor-integration-duplicates';
import { createIntegrationMoveCheckHandler } from './vendor-integration-move-check';
import { createUpdateVendorIntegrationHandler } from './vendor-integration-edits';
import {
  createAddOwnerFlowHandler,
  createChangeOwnerFlowHandler,
  createClearOwnerFlowAnswerHandler,
  createOwnerFlowHistoryHandler,
  createSetOwnerFlowAnswerHandler,
} from './vendor-owner-flows';
import {
  createListVendorProductRequestsHandler,
  createVendorProductRequestHandler,
} from './vendor-product-requests';
import { createVendorUpdatesHandler } from './vendor-updates';
import { createVendorNeedsHandler } from './vendor-needs';
import { createVendorBillingHandler } from './vendor-billing';
import {
  createAcceptVendorProposalHandler,
  createDeclineVendorProposalHandler,
  createListVendorProposalsHandler,
} from './vendor-proposals';
import { createCreateVendorProductHandler } from './vendor-product-create';
import { createVendorBillingAcceptancesHandler } from './vendor-billing-acceptances';
import { createUpdateBillingEmailHandler } from './vendor-billing-email';
import { createUpdateVendorLegalNameHandler } from './vendor-billing-legal-name';
import {
  createAddStripeLicensesHandler,
  createStripeCheckoutHandler,
  createStripePortalHandler,
} from './vendor-billing-stripe';
import {
  createAssignVendorLicenseHandler,
  createUpdateVendorLicenseHandler,
} from './vendor-licenses';
import { createVendorLicenseReleaseRequestHandler } from './vendor-license-release';
import { createAcceptLicenseGrantHandler } from './vendor-license-grants';
import {
  createAcceptLegalVersionHandler,
  createVendorLegalAcceptanceHandler,
} from './vendor-legal-acceptance';
import { agreementAcceptanceStatements } from '../lib/agreement-acceptances';
import { runBatch } from '../db/batch';
import type { BatchTuple } from '../lib/audit';
import {
  createEditReviewResponseHandler,
  createListVendorReviewsHandler,
  createSubmitReviewResponseHandler,
  createWithdrawReviewResponseHandler,
} from './vendor-review-responses';

// AECI-2479: written for the pre-launch maps (`test/pre-launch-legal-maps.ts`). Since bump
// day the real maps put Vendor Terms 1.5 in force, so these seats would need an acceptance.
vi.mock('@aeci/shared/api/agreements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aeci/shared/api/agreements')>()),
  ...(await import('../test/pre-launch-legal-maps')).PRE_LAUNCH_LEGAL_MAPS,
}));

const SUPABASE_URL = 'https://test-project.supabase.co';
const ENV = { ENV: 'staging', SUPABASE_URL } as Env;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const VENDOR_A = uuid(1);
const VENDOR_B = uuid(2);
const VENDOR_UNVERIFIED = uuid(3); // claimed but not yet Verified (AECI-607 gate)
const PRODUCT_A = uuid(10);
const PRODUCT_B = uuid(11);
const PRODUCT_UNVERIFIED = uuid(12);
const VERSION_A = uuid(20); // a product_versions row on PRODUCT_A
const VERSION_B = uuid(21); // …and one on PRODUCT_B

// AECI-301 fixtures. INTEGRATION_AB is the one vendor A may attest on (it owns
// endpoint A); INTEGRATION_BU touches neither of A's products.
const INTEGRATION_AB = uuid(30);
const INTEGRATION_BU = uuid(31);
const DATA_OBJECT_RFIS = uuid(40);
const DATA_OBJECT_SUBMITTALS = uuid(41);
const CLAIM_AB = uuid(50); // on INTEGRATION_AB — A may attest
const CLAIM_BU = uuid(51); // on INTEGRATION_BU — A may not
const CLAIM_UNVERIFIED = uuid(52); // on INTEGRATION_BU — the unverified vendor's own
const CLAIM_ADDED_BY_A = uuid(53); // on INTEGRATION_AB — A added it, so A may delete it

// AECI-1176 fixtures: approved reviews. REVIEW_A_EDIT and REVIEW_A_WD carry a pending
// reply of vendor A's, so the PATCH and withdraw granted-seat cells reach a write.
const REVIEW_A = uuid(80);
const REVIEW_A_EDIT = uuid(81);
const REVIEW_A_WD = uuid(82);
const REVIEW_U = uuid(83); // on the unverified vendor's product, with its pending reply

// AECI-1387: vendor A's live license on PRODUCT_A, named so the release-request row in
// ROUTES can address it.
const LICENSE_A = uuid(70);

const SEAT_A = uuid(100); // granted seat on vendor A
const SEAT_B = uuid(101); // granted seat on vendor B
const SEAT_BANNED = uuid(102); // banned seat on vendor A
const SEAT_UNLINKED = uuid(103); // vendor_admin with a null vendor_id
const REVIEWER = uuid(104);
const ADMIN = uuid(105);
const SEAT_UNVERIFIED = uuid(106); // granted seat on an unverified vendor

let t: TestDb;
let jwks: TestJwks;

beforeEach(async () => {
  t = await makeTestDb();
  jwks = await makeTestJwks();

  // A and B are Verified so the granted-seat cells reach the handlers; the
  // Verified gate itself is exercised through VENDOR_UNVERIFIED below.
  await t.db.insert(vendors).values([
    {
      id: VENDOR_A,
      slug: 'autodesk',
      companyName: 'Autodesk',
      description: 'A blurb',
      verified: true,
    },
    {
      id: VENDOR_B,
      slug: 'bentley',
      companyName: 'Bentley',
      description: 'B blurb',
      verified: true,
    },
    { id: VENDOR_UNVERIFIED, slug: 'trimble', companyName: 'Trimble', verified: false },
  ]);
  await t.db.insert(products).values([
    // Promoted, because the AECI-1011 create accepts only promoted endpoints.
    {
      id: PRODUCT_A,
      slug: 'revit',
      name: 'Revit',
      description: 'A product',
      promotionStatus: 'promoted',
    },
    {
      id: PRODUCT_B,
      slug: 'microstation',
      name: 'MicroStation',
      description: 'B product',
      promotionStatus: 'promoted',
    },
    { id: PRODUCT_UNVERIFIED, slug: 'tekla', name: 'Tekla', description: 'U product' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: PRODUCT_A, vendorId: VENDOR_A, isPrimary: true },
    { productId: PRODUCT_B, vendorId: VENDOR_B, isPrimary: true },
    { productId: PRODUCT_UNVERIFIED, vendorId: VENDOR_UNVERIFIED, isPrimary: true },
  ]);
  // `vendors.verified` is a MIRROR of "any live license" (§2.1, AECI-1352), and
  // since AECI-1355 the write gates read the licenses themselves: a product is
  // Managed when a live license is on it. Seed both sides together, exactly as
  // `lib/license.ts` writes them. Trimble gets no license on purpose: it is the
  // unverified persona.
  await seedLicense(t.db, VENDOR_A, { productId: PRODUCT_A, id: LICENSE_A });
  await seedLicense(t.db, VENDOR_B, { productId: PRODUCT_B });
  await t.db.insert(productVersions).values([
    { id: VERSION_A, productId: PRODUCT_A, label: 'v1', sortKey: 100_000_000_000 },
    { id: VERSION_B, productId: PRODUCT_B, label: 'v1', sortKey: 100_000_000_000 },
  ]);
  await t.db.insert(integrations).values([
    // AECI-1006: vendor A owns and has claimed this one, so its owner edit is live.
    {
      id: INTEGRATION_AB,
      sourceProductId: PRODUCT_A,
      targetProductId: PRODUCT_B,
      name: 'Revit for MicroStation',
      mechanismKind: 'native',
      builtByVendorId: VENDOR_A,
      claimedAt: '2026-09-01T00:00:00.000Z',
    },
    { id: INTEGRATION_BU, sourceProductId: PRODUCT_B, targetProductId: PRODUCT_UNVERIFIED },
  ]);
  await t.db.insert(taxonomyDataObjects).values([
    // `displayOrder` inverts the alphabetical order on purpose, so the
    // AECI-606 vocabulary cell below proves the endpoint actually orders by it
    // rather than happening to agree with the slug sort.
    { id: DATA_OBJECT_RFIS, slug: 'rfis', name: 'RFIs', displayOrder: 110 },
    { id: DATA_OBJECT_SUBMITTALS, slug: 'submittals', name: 'Submittals', displayOrder: 20 },
  ]);
  await t.db.insert(claims).values([
    {
      id: CLAIM_AB,
      integrationId: INTEGRATION_AB,
      dataObjectId: DATA_OBJECT_RFIS,
      direction: 'a_to_b',
    },
    {
      id: CLAIM_BU,
      integrationId: INTEGRATION_BU,
      dataObjectId: DATA_OBJECT_RFIS,
      direction: 'a_to_b',
    },
    {
      id: CLAIM_UNVERIFIED,
      integrationId: INTEGRATION_BU,
      dataObjectId: DATA_OBJECT_SUBMITTALS,
      direction: 'b_to_a',
    },
    {
      id: CLAIM_ADDED_BY_A,
      integrationId: INTEGRATION_AB,
      dataObjectId: DATA_OBJECT_RFIS,
      direction: 'b_to_a',
      origin: 'vendor',
      createdByVendorId: VENDOR_A,
    },
  ]);
  // A live attestation of vendor A's, so the granted-seat DELETE cell has
  // something of its own to retract.
  await t.db.insert(attestations).values({
    id: uuid(60),
    claimId: CLAIM_AB,
    source: 'vendor_a',
    asserted: true,
    attestedByVendorId: VENDOR_A,
  });
  await t.db.insert(profiles).values([
    // Owners (AECI-1362), so the granted-seat cell reaches the owner-only Billing read.
    { id: SEAT_A, role: 'vendor_admin', vendorId: VENDOR_A, seatOwner: true },
    { id: SEAT_B, role: 'vendor_admin', vendorId: VENDOR_B, seatOwner: true },
    {
      id: SEAT_BANNED,
      role: 'vendor_admin',
      vendorId: VENDOR_A,
      bannedAt: '2026-07-01T00:00:00.000Z',
      banReason: 'Portal abuse',
    },
    { id: SEAT_UNLINKED, role: 'vendor_admin', vendorId: null },
    { id: REVIEWER, role: 'reviewer' },
    { id: ADMIN, role: 'admin' },
    { id: SEAT_UNVERIFIED, role: 'vendor_admin', vendorId: VENDOR_UNVERIFIED },
  ]);
  const review = (id: string, productId: string) => ({
    id,
    productId,
    ratingOverall: 4,
    ratingOnboarding: 4,
    title: 'A title',
    body: 'A review body.',
    status: 'approved',
  });
  await t.db
    .insert(reviews)
    .values([
      review(REVIEW_A, PRODUCT_A),
      review(REVIEW_A_EDIT, PRODUCT_A),
      review(REVIEW_A_WD, PRODUCT_A),
      review(REVIEW_U, PRODUCT_UNVERIFIED),
    ]);
  const reply = (id: string, reviewId: string, vendorId: string) => ({
    id,
    reviewId,
    vendorId,
    body: 'A pending reply.',
    status: 'pending',
  });
  await t.db
    .insert(reviewResponses)
    .values([
      reply(uuid(90), REVIEW_A_EDIT, VENDOR_A),
      reply(uuid(91), REVIEW_A_WD, VENDOR_A),
      reply(uuid(92), REVIEW_U, VENDOR_UNVERIFIED),
    ]);
});
afterEach(() => t.dispose());

/** The real guard in front of the real handlers — nothing stubbed but the
 *  JWKS (offline keypair) and the Supabase email lookup. */
function makeApp() {
  const guard = { getKey: jwks.getKey, dbFor: t.factory };
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.get('/api/vendor/me', requireVendor(guard), createVendorMeHandler(t.factory));
  app.get(
    '/api/vendor/seats',
    requireVendor(guard),
    createVendorSeatsHandler(t.factory, async () => new Map()),
  );
  app.get(
    '/api/vendor/notifications',
    requireVendor(guard),
    createListVendorNotificationsHandler(t.factory),
  );
  // AECI-1194 — guard only; no capability gate, no rate limit.
  app.get('/api/vendor/history', requireVendor(guard), createListVendorHistoryHandler(t.factory));
  app.get(
    '/api/vendor/history.csv',
    requireVendor(guard),
    createVendorHistoryCsvHandler(t.factory),
  );
  // AECI-1160 — guard only, like the history read.
  app.get(
    '/api/vendor/history/follow-up',
    requireVendor(guard),
    createVendorHistoryFollowUpHandler(t.factory),
  );
  // AECI-1187 — guard only; scoped on the cause's vendor, never capability-gated.
  app.get(
    '/api/vendor/recrawl-submissions',
    requireVendor(guard),
    createListVendorRecrawlSubmissionsHandler(t.factory),
  );
  app.patch(
    '/api/vendor/profile',
    requireVendor(guard),
    createUpdateVendorProfileHandler(t.factory),
  );
  // AECI-1013, registered where `index.ts` registers it.
  app.get(
    '/api/vendor/products/:id/connectors',
    requireVendor(guard),
    createListVendorProductConnectorsHandler(t.factory),
  );
  // AECI-2345, registered where `index.ts` registers it.
  app.get(
    '/api/vendor/products/:id/shared-integrations',
    requireVendor(guard),
    createVendorSharedIntegrationsHandler(t.factory),
  );
  // AECI-2045, registered where `index.ts` registers it.
  app.get(
    '/api/vendor/products/:id/delivered-pairs',
    requireVendor(guard),
    createListVendorDeliveredPairsHandler(t.factory),
  );
  // Version routes registered BEFORE `/products/:id`, matching `index.ts`.
  app.get(
    '/api/vendor/products/:id/versions',
    requireVendor(guard),
    createListProductVersionsHandler(t.factory),
  );
  app.post(
    '/api/vendor/products/:id/versions',
    requireVendor(guard),
    createProductVersionHandler(t.factory),
  );
  app.patch(
    '/api/vendor/products/:id/versions/:versionId',
    requireVendor(guard),
    createUpdateProductVersionHandler(t.factory),
  );
  app.delete(
    '/api/vendor/products/:id/versions/:versionId',
    requireVendor(guard),
    createDeleteProductVersionHandler(t.factory),
  );
  app.patch(
    '/api/vendor/products/:id',
    requireVendor(guard),
    createUpdateVendorProductHandler(t.factory),
  );
  // AECI-1424 — seat; the owner and ownership rules are inside the handler.
  app.post(
    '/api/vendor/products',
    requireVendor(guard),
    createCreateVendorProductHandler(t.factory),
  );
  // AECI-301 — no path overlap with the product routes, so ordering is free.
  app.get(
    '/api/vendor/integrations',
    requireVendor(guard),
    createListVendorIntegrationsHandler(t.factory),
  );
  // AECI-1953 — seat only; a read, so no limiter.
  app.get(
    '/api/vendor/integrations/possible-duplicates',
    requireVendor(guard),
    createPossibleDuplicatesHandler(t.factory),
  );
  // AECI-2447 — seat only; a read, so no limiter. The status check is in the handler.
  app.get(
    '/api/vendor/integrations/:id/move-check',
    requireVendor(guard),
    createIntegrationMoveCheckHandler(t.factory),
  );
  // AECI-1011 — seat only; the endpoint checks are inside the handler.
  app.post(
    '/api/vendor/integrations',
    requireVendor(guard),
    createCreateVendorIntegrationHandler(t.factory),
  );
  // AECI-2040 — seat only; the Sync Service, endpoint and duplicate checks are inside.
  app.post(
    '/api/vendor/sync-service-pairs',
    requireVendor(guard),
    createCreateSyncServicePairHandler(t.factory),
  );
  // AECI-2042 — seat only; the endpoint, Sync Service and owner checks are inside.
  app.post(
    '/api/vendor/integrations/:id/veto',
    requireVendor(guard),
    createFileVetoHandler(t.factory),
  );
  app.post(
    '/api/vendor/vetoes/:id/withdraw',
    requireVendor(guard),
    createWithdrawVetoHandler(t.factory),
  );
  app.get('/api/vendor/vetoes', requireVendor(guard), createListVendorVetoesHandler(t.factory));
  // AECI-2192 — seat only; the owner-or-Sync-Service check is inside.
  app.post(
    '/api/vendor/vetoes/:id/objections',
    requireVendor(guard),
    createFileVetoObjectionHandler(t.factory),
  );
  app.post(
    '/api/vendor/integrations/:id/pair-contests',
    requireVendor(guard),
    createSubmitPairContestHandler(t.factory),
  );
  app.get(
    '/api/vendor/pair-contests',
    requireVendor(guard),
    createListVendorPairContestsHandler(t.factory),
  );
  app.post(
    '/api/vendor/pair-contests/:id/withdraw',
    requireVendor(guard),
    createWithdrawPairContestHandler(t.factory),
  );
  app.post(
    '/api/vendor/pair-contests/:id/decision',
    requireVendor(guard),
    createDecidePairContestHandler(t.factory),
  );
  app.post(
    '/api/vendor/pair-contests/:id/protest',
    requireVendor(guard),
    createFilePairProtestHandler(t.factory),
  );
  // AECI-1377 — seat only; the context-product check is inside the handler.
  app.get(
    '/api/vendor/product-requests',
    requireVendor(guard),
    createListVendorProductRequestsHandler(t.factory),
  );
  app.post(
    '/api/vendor/product-requests',
    requireVendor(guard),
    createVendorProductRequestHandler(t.factory),
  );
  app.post('/api/vendor/claims', requireVendor(guard), createVendorClaimHandler(t.factory));
  app.put(
    '/api/vendor/claims/:claimId/attestation',
    requireVendor(guard),
    createUpsertVendorAttestationHandler(t.factory),
  );
  app.delete(
    '/api/vendor/claims/:claimId/attestation',
    requireVendor(guard),
    createRetractVendorAttestationHandler(t.factory),
  );
  app.delete(
    '/api/vendor/claims/:claimId',
    requireVendor(guard),
    createDeleteVendorClaimHandler(t.factory),
  );
  // AECI-606 — guard only; no authority resolution, no verified gate.
  app.get(
    '/api/vendor/data-objects',
    requireVendor(guard),
    createListDataObjectsHandler(t.factory),
  );
  // AECI-627 — guard only; no authority resolution, no verified gate.
  app.get('/api/vendor/updates', requireVendor(guard), createVendorUpdatesHandler(t.factory));
  // AECI-1952 — guard only; the owner bit is read inside the handler.
  app.get('/api/vendor/needs', requireVendor(guard), createVendorNeedsHandler(t.factory));
  // AECI-2039 — seat only; the owner flow gate is inside the handlers.
  app.post(
    '/api/vendor/owned-integrations/:id/flows',
    requireVendor(guard),
    createAddOwnerFlowHandler(t.factory),
  );
  app.put(
    '/api/vendor/owned-flows/:claimId/answer',
    requireVendor(guard),
    createSetOwnerFlowAnswerHandler(t.factory),
  );
  app.delete(
    '/api/vendor/owned-flows/:claimId/answer',
    requireVendor(guard),
    createClearOwnerFlowAnswerHandler(t.factory),
  );
  app.patch(
    '/api/vendor/owned-flows/:claimId',
    requireVendor(guard),
    createChangeOwnerFlowHandler(t.factory),
  );
  // AECI-2213 — seat only, a read; owner and Sync Service are inside the handler.
  app.get(
    '/api/vendor/owned-integrations/:id/flows/history',
    requireVendor(guard),
    createOwnerFlowHistoryHandler(t.factory),
  );
  // AECI-1006 — seat only; the owner rule is inside the handler.
  app.patch(
    '/api/vendor/integrations/:id',
    requireVendor(guard),
    createUpdateVendorIntegrationHandler(t.factory),
  );
  // AECI-1176 — seat; ownership and the `review.reply` gate are inside the handlers.
  app.get('/api/vendor/reviews', requireVendor(guard), createListVendorReviewsHandler(t.factory));
  app.post(
    '/api/vendor/reviews/:reviewId/response',
    requireVendor(guard),
    createSubmitReviewResponseHandler(t.factory),
  );
  app.patch(
    '/api/vendor/reviews/:reviewId/response',
    requireVendor(guard),
    createEditReviewResponseHandler(t.factory),
  );
  app.post(
    '/api/vendor/reviews/:reviewId/response/withdraw',
    requireVendor(guard),
    createWithdrawReviewResponseHandler(t.factory),
  );
  // AECI-1387 — seat; the owner rule is inside the handler.
  app.get('/api/vendor/billing', requireVendor(guard), createVendorBillingHandler(t.factory));
  // AECI-1362 — seat; the owner rule is inside the handler.
  app.get(
    '/api/vendor/billing/acceptances',
    requireVendor(guard),
    createVendorBillingAcceptancesHandler(t.factory),
  );
  // AECI-1389 — seat; the owner rule is inside the handler. The limiter is not under
  // test here.
  app.put(
    '/api/vendor/billing/email',
    requireVendor(guard),
    createUpdateBillingEmailHandler(t.factory),
  );
  // AECI-1625 — seat; the owner rule is inside the handler. The limiter is not under test.
  app.put(
    '/api/vendor/billing/legal-name',
    requireVendor(guard),
    createUpdateVendorLegalNameHandler(t.factory),
  );
  // AECI-1501 — seat; the owner rule and the tier gate are inside the handlers. No
  // Stripe client here, so a granted owner meets the 503. The limiter is not under test.
  app.post(
    '/api/vendor/billing/checkout',
    requireVendor(guard),
    createStripeCheckoutHandler(t.factory, () => null),
  );
  app.post(
    '/api/vendor/billing/licenses/add',
    requireVendor(guard),
    createAddStripeLicensesHandler(t.factory, () => null),
  );
  // AECI-1677 — the read is any seat's. The accept passes a blocked company through the
  // guard (`allowTermsPending`), and the owner rule is inside the handler.
  app.get(
    '/api/vendor/legal-acceptance',
    requireVendor(guard),
    createVendorLegalAcceptanceHandler(t.factory),
  );
  app.post(
    '/api/vendor/legal-acceptance',
    requireVendor({ ...guard, allowTermsPending: true }),
    createAcceptLegalVersionHandler(t.factory),
  );
  app.post(
    '/api/vendor/billing/portal',
    requireVendor({ ...guard, allowSuspended: true, allowTermsPending: true }),
    createStripePortalHandler(t.factory, () => null),
  );
  // AECI-1373 — seat; the owner rule is inside the handler. The limiter is not under
  // test here.
  app.post(
    '/api/vendor/licenses/:id/release-request',
    requireVendor(guard),
    createVendorLicenseReleaseRequestHandler(t.factory),
  );
  // AECI-1388 — seat; the owner rule is inside the handler. The limiter is not under
  // test here (`vendor-licenses.registration.spec.ts`).
  app.post(
    '/api/vendor/licenses/:id/assign',
    requireVendor(guard),
    createAssignVendorLicenseHandler(t.factory),
  );
  app.patch(
    '/api/vendor/licenses/:id',
    requireVendor(guard),
    createUpdateVendorLicenseHandler(t.factory),
  );
  // AECI-1615 — seat; the owner rule is inside the handler. The limiter is not under
  // test here (`index.ts` registers it after `requireVendor()`).
  app.post(
    '/api/vendor/license-grants/:id/accept',
    requireVendor(guard),
    createAcceptLicenseGrantHandler(
      t.factory,
      async (_env, ids) => new Map(ids.map((id) => [id, `${id.slice(-3)}@autodesk.example`])),
      async () => 'sent',
    ),
  );
  // AECI-1417 — seat; the owner rule is inside each handler. The limiter is not under
  // test here (`vendor-proposals.registration.spec.ts`).
  app.get(
    '/api/vendor/proposals',
    requireVendor(guard),
    createListVendorProposalsHandler(t.factory),
  );
  app.post(
    '/api/vendor/proposals/:id/accept',
    requireVendor(guard),
    createAcceptVendorProposalHandler(t.factory),
  );
  app.post(
    '/api/vendor/proposals/:id/decline',
    requireVendor(guard),
    createDeclineVendorProposalHandler(t.factory),
  );
  return app;
}

async function tokenFor(sub: string): Promise<string> {
  // An email claim, as a real session carries: an acceptance records it (AECI-1677).
  return jwks.mintToken({ sub, supabaseUrl: SUPABASE_URL, email: `${sub.slice(-3)}@seat.example` });
}

/** Success payloads and the error envelope share this alias so the deny cells
 *  and the isolation cells can index the body without four casts per test. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

type Result = { status: number; body: JsonBody };

async function call(path: string, method: string, sub?: string, body?: unknown): Promise<Result> {
  const headers: Record<string, string> = {};
  if (sub) headers.Authorization = `Bearer ${await tokenFor(sub)}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await makeApp().request(
    path,
    { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
    ENV,
    fakeExecutionContext(),
  );
  return { status: res.status, body: (await res.json().catch(() => ({}))) as JsonBody };
}

/** Every route on the surface, with a minimal valid body for the writes and the
 *  status a granted seat of the OWNING vendor should get. */
const ROUTES: ReadonlyArray<{ path: string; method: string; body?: unknown; ok?: number }> = [
  { path: '/api/vendor/me', method: 'GET' },
  { path: '/api/vendor/seats', method: 'GET' },
  { path: '/api/vendor/notifications', method: 'GET' },
  { path: '/api/vendor/history', method: 'GET' },
  { path: '/api/vendor/history.csv', method: 'GET' },
  { path: `/api/vendor/history/follow-up?ids=${uuid(801)}`, method: 'GET' },
  { path: '/api/vendor/recrawl-submissions', method: 'GET' },
  // AECI-1362 — owner seats only; SEAT_A is an owner.
  { path: '/api/vendor/billing/acceptances', method: 'GET' },
  // AECI-1387 — owner seats only.
  { path: '/api/vendor/billing', method: 'GET' },
  // AECI-1677 — any seat reads. The accept is owner-only, and with nothing in force
  // nothing is pending, so the granted owner passes every guard and meets the 422.
  { path: '/api/vendor/legal-acceptance', method: 'GET' },
  {
    path: '/api/vendor/legal-acceptance',
    method: 'POST',
    body: {
      document: 'vendor_terms',
      version: '1.3',
      accepted: true,
      signer_title: 'CEO',
      company_legal_name: 'Autodesk, Inc.',
    },
    ok: 422,
  },
  // AECI-1417 — owner seats only. An unknown proposal id is the decisions' 404.
  { path: '/api/vendor/proposals', method: 'GET' },
  { path: `/api/vendor/proposals/${uuid(990)}/accept`, method: 'POST', ok: 404 },
  { path: `/api/vendor/proposals/${uuid(990)}/decline`, method: 'POST', ok: 404 },
  // AECI-2039 — seat only; owner, Sync Service and claimed are inside the handlers.
  // An unknown row or claim is their 404.
  {
    path: `/api/vendor/owned-integrations/${uuid(991)}/flows`,
    method: 'POST',
    body: { data_object: 'rfis', direction: 'both' },
    ok: 404,
  },
  {
    path: `/api/vendor/owned-flows/${uuid(992)}/answer`,
    method: 'PUT',
    body: { asserted: true },
    ok: 404,
  },
  { path: `/api/vendor/owned-flows/${uuid(992)}/answer`, method: 'DELETE', ok: 404 },
  {
    path: `/api/vendor/owned-flows/${uuid(992)}`,
    method: 'PATCH',
    body: { direction: 'both' },
    ok: 404,
  },
  // AECI-2213 — the history read. An unknown row is its 404.
  {
    path: `/api/vendor/owned-integrations/${uuid(991)}/flows/history?data_object=rfis`,
    method: 'GET',
    ok: 404,
  },
  // AECI-2042 — seat only. An unknown row, veto or report is its 404, which proves the
  // guard passed; the reads answer 200.
  {
    path: `/api/vendor/integrations/${uuid(994)}/veto`,
    method: 'POST',
    body: { reason_code: 'not_supported' },
    ok: 404,
  },
  { path: `/api/vendor/vetoes/${uuid(995)}/withdraw`, method: 'POST', ok: 404 },
  { path: '/api/vendor/vetoes', method: 'GET', ok: 200 },
  // AECI-2192 — an unknown removal is its 404, which proves the guard passed.
  {
    path: `/api/vendor/vetoes/${uuid(995)}/objections`,
    method: 'POST',
    body: { ground: 'wrong_product', explanation: 'Wrong product.' },
    ok: 404,
  },
  {
    path: `/api/vendor/integrations/${uuid(994)}/pair-contests`,
    method: 'POST',
    body: { kind: 'existence', reason: 'Gone.' },
    ok: 404,
  },
  { path: '/api/vendor/pair-contests', method: 'GET', ok: 200 },
  { path: `/api/vendor/pair-contests/${uuid(996)}/withdraw`, method: 'POST', ok: 404 },
  {
    path: `/api/vendor/pair-contests/${uuid(996)}/decision`,
    method: 'POST',
    body: { decision: 'decline' },
    ok: 404,
  },
  {
    path: `/api/vendor/pair-contests/${uuid(996)}/protest`,
    method: 'POST',
    body: { reason: 'Look again.' },
    ok: 404,
  },
  // AECI-1424 — owner seats only. VENDOR_A does not own its record: the 409.
  { path: '/api/vendor/products', method: 'POST', body: { name: 'New product' }, ok: 409 },
  // AECI-1389 — owner seats only; VENDOR_A has a billing account (LICENSE_A's).
  { path: '/api/vendor/billing/email', method: 'PUT', body: { billing_email: 'ap@autodesk.com' } },
  // AECI-1625 — owner seats only.
  {
    path: '/api/vendor/billing/legal-name',
    method: 'PUT',
    body: { legal_name: 'Autodesk, Inc.' },
  },
  // AECI-1501 — owner seats only, then the tier gate: no Stripe on this harness, so 503.
  {
    path: '/api/vendor/billing/checkout',
    method: 'POST',
    body: { quantity: 1, interval: 'year', signer_title: 'CEO' },
    ok: 503,
  },
  { path: '/api/vendor/billing/licenses/add', method: 'POST', body: { quantity: 1 }, ok: 503 },
  { path: '/api/vendor/billing/portal', method: 'POST', ok: 503 },
  // AECI-1373 — owner seats only; LICENSE_A is live on PRODUCT_A.
  {
    path: `/api/vendor/licenses/${LICENSE_A}/release-request`,
    method: 'POST',
    body: { reason: 'We sold the product line.' },
    ok: 201,
  },
  // AECI-1388 — owner seats only. LICENSE_A is already on PRODUCT_A, so the granted
  // seat passes every guard and meets the assign's own 409.
  {
    path: `/api/vendor/licenses/${LICENSE_A}/assign`,
    method: 'POST',
    body: { product_id: PRODUCT_A },
    ok: 409,
  },
  {
    path: `/api/vendor/licenses/${LICENSE_A}`,
    method: 'PATCH',
    body: { release_at_renewal: true },
  },
  // AECI-1615 — owner seats only. An unknown grant id is the accept's 404, so the
  // granted owner passes every guard and meets it.
  {
    path: `/api/vendor/license-grants/${uuid(991)}/accept`,
    method: 'POST',
    body: { accepted: true, version: '1.1', signer_title: 'CEO' },
    ok: 404,
  },
  { path: '/api/vendor/profile', method: 'PATCH', body: { description: 'edited' } },
  {
    path: `/api/vendor/products/${PRODUCT_A}`,
    method: 'PATCH',
    body: { description: 'edited' },
  },
  { path: `/api/vendor/products/${PRODUCT_A}/versions`, method: 'GET' },
  { path: `/api/vendor/products/${PRODUCT_A}/connectors`, method: 'GET' },
  { path: `/api/vendor/products/${PRODUCT_A}/shared-integrations`, method: 'GET' },
  { path: `/api/vendor/products/${PRODUCT_A}/delivered-pairs`, method: 'GET' },
  {
    path: `/api/vendor/products/${PRODUCT_A}/versions`,
    method: 'POST',
    body: { label: '2026.1' },
    ok: 201,
  },
  {
    path: `/api/vendor/products/${PRODUCT_A}/versions/${VERSION_A}`,
    method: 'PATCH',
    body: { label: 'v2' },
  },
  {
    path: `/api/vendor/products/${PRODUCT_A}/versions/${VERSION_A}`,
    method: 'DELETE',
    ok: 204,
  },
  { path: '/api/vendor/integrations', method: 'GET' },
  // AECI-1953: the create's duplicate warning, read before the create.
  {
    path: `/api/vendor/integrations/possible-duplicates?product_id=${PRODUCT_A}&counterpart_product_id=${PRODUCT_B}`,
    method: 'GET',
  },
  // AECI-2447: the move's pre-check read, the row's own facts.
  { path: `/api/vendor/integrations/${INTEGRATION_AB}/move-check`, method: 'GET' },
  { path: '/api/vendor/product-requests', method: 'GET' },
  {
    path: '/api/vendor/product-requests',
    method: 'POST',
    body: { context_product_id: PRODUCT_A, name: 'Field Notes', maker: 'Field Notes Inc' },
    ok: 201,
  },
  {
    path: '/api/vendor/integrations',
    method: 'POST',
    body: {
      product_id: PRODUCT_A,
      counterpart_product_id: PRODUCT_B,
      name: 'Revit to MicroStation',
      mechanism_kind: 'native',
      direction: 'outbound',
    },
    ok: 201,
  },
  // AECI-2040 — seat only. VENDOR_A holds no Sync Service, so an unknown connector id
  // proves the guard passed with the connector's 404.
  {
    path: '/api/vendor/sync-service-pairs',
    method: 'POST',
    body: {
      connector_product_id: uuid(993),
      product_id: PRODUCT_A,
      counterpart_product_id: PRODUCT_B,
      name: 'Revit and MicroStation',
      direction: 'both',
    },
    ok: 404,
  },
  {
    path: '/api/vendor/claims',
    method: 'POST',
    // `submittals` rather than `rfis`: the seeded CLAIM_AB already occupies
    // (INTEGRATION_AB, rfis, a_to_b), and a duplicate identity is a 400.
    body: { integration_id: INTEGRATION_AB, data_object: 'submittals', direction: 'outbound' },
    ok: 201,
  },
  {
    path: `/api/vendor/claims/${CLAIM_AB}/attestation`,
    method: 'PUT',
    body: { asserted: true },
  },
  {
    path: `/api/vendor/claims/${CLAIM_AB}/attestation`,
    method: 'DELETE',
    ok: 204,
  },
  {
    path: `/api/vendor/claims/${CLAIM_ADDED_BY_A}`,
    method: 'DELETE',
    ok: 204,
  },
  { path: '/api/vendor/data-objects', method: 'GET' },
  { path: '/api/vendor/updates', method: 'GET' },
  { path: '/api/vendor/needs', method: 'GET' },
  {
    path: `/api/vendor/integrations/${INTEGRATION_AB}`,
    method: 'PATCH',
    body: { description: 'edited by the owner' },
  },
  { path: '/api/vendor/reviews', method: 'GET' },
  {
    path: `/api/vendor/reviews/${REVIEW_A}/response`,
    method: 'POST',
    body: { body: 'Thanks for the review.' },
    ok: 201,
  },
  {
    path: `/api/vendor/reviews/${REVIEW_A_EDIT}/response`,
    method: 'PATCH',
    body: { body: 'An edited reply.' },
  },
  { path: `/api/vendor/reviews/${REVIEW_A_WD}/response/withdraw`, method: 'POST' },
];

/** The version routes that WRITE, and are therefore Verified-gated. */
const VERSION_WRITE_ROUTES: ReadonlyArray<{
  path: (p: string, v: string) => string;
  method: string;
  body?: unknown;
}> = [
  { path: (p) => `/api/vendor/products/${p}/versions`, method: 'POST', body: { label: 'v9' } },
  {
    path: (p, v) => `/api/vendor/products/${p}/versions/${v}`,
    method: 'PATCH',
    body: { label: 'v9' },
  },
  { path: (p, v) => `/api/vendor/products/${p}/versions/${v}`, method: 'DELETE' },
];

describe('/api/vendor/* — guard deny cells (every route)', () => {
  it.each(ROUTES)('$method $path rejects anon with 401', async ({ path, method, body }) => {
    const { status, body: res } = await call(path, method, undefined, body);
    expect(status).toBe(401);
    expect(res.error.code).toBe(ApiErrorCode.UNAUTHENTICATED);
  });

  it.each(ROUTES)(
    '$method $path rejects a verified token with no profile (401)',
    async ({ path, method, body }) => {
      expect((await call(path, method, uuid(900), body)).status).toBe(401);
    },
  );

  it.each(ROUTES)('$method $path rejects a reviewer with 403', async ({ path, method, body }) => {
    const { status, body: res } = await call(path, method, REVIEWER, body);
    expect(status).toBe(403);
    expect(res.error.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it.each(ROUTES)(
    '$method $path rejects a SITE ADMIN with 403 — no impersonation',
    async ({ path, method, body }) => {
      const { status, body: res } = await call(path, method, ADMIN, body);
      expect(status).toBe(403);
      expect(res.error.message).toBe('Vendor admin role required');
    },
  );

  it.each(ROUTES)(
    '$method $path rejects a vendor_admin with a null vendor_id (403)',
    async ({ path, method, body }) => {
      const { status, body: res } = await call(path, method, SEAT_UNLINKED, body);
      expect(status).toBe(403);
      expect(res.error.message).toBe('Vendor account is not linked to a vendor');
    },
  );

  it.each(ROUTES)(
    '$method $path rejects a BANNED vendor_admin with 403 (§7 gate)',
    async ({ path, method, body }) => {
      const { status, body: res } = await call(path, method, SEAT_BANNED, body);
      expect(status).toBe(403);
      expect(res.error.message).toBe('Account suspended');
    },
  );

  it.each(ROUTES)('$method $path accepts a granted seat', async ({ path, method, body, ok }) => {
    expect((await call(path, method, SEAT_A, body)).status).toBe(ok ?? 200);
  });
});

// AECI-1623: a suspended vendor's seats lose the whole portal, reads included.
describe('/api/vendor/* — a suspended vendor (AECI-1623)', () => {
  const suspend = () =>
    t.db.insert(vendorSuspensions).values({
      vendorId: VENDOR_A,
      kind: 'breach',
      rule: 'Truthfulness',
      evidence: 'The price edit.',
      reason: 'Reported.',
      suspendedAt: '2026-10-01T00:00:00.000Z',
      suspendedBy: ADMIN,
    });

  const GUARDED = ROUTES.filter((r) => r.path !== '/api/vendor/billing/portal');

  it.each(GUARDED)('$method $path answers 403 VENDOR_SUSPENDED', async ({ path, method, body }) => {
    await suspend();
    const { status, body: res } = await call(path, method, SEAT_A, body);
    expect(status).toBe(403);
    expect(res.error.code).toBe(ApiErrorCode.VENDOR_SUSPENDED);
  });

  // Ruling 6: a suspended vendor can still reach the Stripe portal to cancel. The 503 is
  // this harness having no Stripe client, as the granted-seat cell shows: the guard passed.
  it('POST /api/vendor/billing/portal still passes the guard', async () => {
    await suspend();
    expect((await call('/api/vendor/billing/portal', 'POST', SEAT_A)).status).toBe(503);
  });

  it('a lift restores the seat, and another vendor never noticed', async () => {
    await suspend();
    expect((await call('/api/vendor/me', 'GET', SEAT_A)).status).toBe(403);
    expect((await call('/api/vendor/me', 'GET', SEAT_B)).status).toBe(200);
    await t.db.update(vendorSuspensions).set({ resolvedAt: '2026-10-02T00:00:00.000Z' });
    expect((await call('/api/vendor/me', 'GET', SEAT_A)).status).toBe(200);
  });

  // The exception is a source fact: exactly one route may let a suspended seat through.
  it('only POST /api/vendor/billing/portal sets allowSuspended', () => {
    const source = readFileSync(join(process.cwd(), 'src/index.ts'), 'utf8');
    expect(source.match(/allowSuspended/g)).toHaveLength(1);
    expect(source).toMatch(
      /'\/api\/vendor\/billing\/portal',[^;]*requireVendor\(\{ allowSuspended: true, allowTermsPending: true \}\)/,
    );
  });
});

// AECI-1677 (ruling 24): the Vendor Terms are in force and a company holds no acceptance of
// a version in force. The portal opens only the acceptance screen, and the guard refuses
// every other vendor write. Version 1.5 is put in force by a `legal_versions` row: every
// version in code is a draft today.
describe('/api/vendor/* — a company that must accept the Vendor Terms (AECI-1677)', () => {
  const PASSES = new Set(['/api/vendor/legal-acceptance', '/api/vendor/billing/portal']);
  const inForce = () =>
    t.db.insert(legalVersions).values({
      document: 'vendor_terms',
      version: '1.5',
      effectiveAt: Date.parse('2026-01-15T12:00:00.000Z'),
      summaryJson: '["A change."]',
      material: true,
      requiresAcceptance: false,
      pdfKey: 'legal/vendor-terms/v1.5.pdf',
      pdfSha256: 'a'.repeat(64),
      pdfBytes: 10,
      publishedBy: ADMIN,
      publishedAt: '2025-12-01T00:00:00.000Z',
    });
  const WRITES = ROUTES.filter((r) => r.method !== 'GET' && !PASSES.has(r.path));
  const READS = ROUTES.filter((r) => r.method === 'GET');

  it.each(WRITES)(
    '$method $path answers 403 LEGAL_ACCEPTANCE_REQUIRED',
    async ({ path, method, body }) => {
      await inForce();
      const { status, body: res } = await call(path, method, SEAT_A, body);
      expect(status).toBe(403);
      expect(res.error.code).toBe(ApiErrorCode.LEGAL_ACCEPTANCE_REQUIRED);
      expect(res.error.details).toEqual({ document: 'vendor_terms', version: '1.5' });
    },
  );

  it.each(READS)('$method $path still answers', async ({ path, method, ok }) => {
    await inForce();
    expect((await call(path, method, SEAT_A)).status).toBe(ok ?? 200);
  });

  it('the accept and the Stripe portal pass the guard, and the accept lifts the block', async () => {
    await inForce();
    expect((await call('/api/vendor/billing/portal', 'POST', SEAT_A)).status).toBe(503);
    const patch = () => call('/api/vendor/profile', 'PATCH', SEAT_A, { description: 'edited' });
    expect((await patch()).status).toBe(403);
    const accepted = await call('/api/vendor/legal-acceptance', 'POST', SEAT_A, {
      document: 'vendor_terms',
      version: '1.5',
      accepted: true,
      signer_title: 'CEO',
      company_legal_name: 'Autodesk, Inc.',
      // SEAT_A has no display name and no claim on file, so it types its name.
      signer_name: 'Ada Seat',
    });
    expect(accepted.status).toBe(201);
    expect((await patch()).status).toBe(200);
    // Vendor B never accepted, so it is still blocked: the block is per company.
    expect(
      (await call('/api/vendor/profile', 'PATCH', SEAT_B, { description: 'edited' })).status,
    ).toBe(403);
  });

  it('a member seat cannot accept, and a banned seat is refused first', async () => {
    await inForce();
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const body = {
      document: 'vendor_terms',
      version: '1.5',
      accepted: true,
      signer_title: 'CEO',
      company_legal_name: 'Autodesk, Inc.',
    };
    expect((await call('/api/vendor/legal-acceptance', 'POST', SEAT_A, body)).status).toBe(403);
    const banned = await call('/api/vendor/legal-acceptance', 'POST', SEAT_BANNED, body);
    expect(banned.status).toBe(403);
    expect(banned.body.error.message).toBe('Account suspended');
  });

  it('with nothing in force, no write is blocked (the invariant)', async () => {
    for (const { path, method, body, ok } of WRITES.slice(0, 3)) {
      expect((await call(path, method, SEAT_A, body)).status).toBe(ok ?? 200);
    }
  });

  // The exception is a source fact: exactly two routes pass a blocked company through.
  it('only the accept and POST /api/vendor/billing/portal set allowTermsPending', () => {
    const source = readFileSync(join(process.cwd(), 'src/index.ts'), 'utf8');
    expect(source.match(/allowTermsPending: true/g)).toHaveLength(2);
    expect(source).toMatch(
      /'\/api\/vendor\/legal-acceptance',\s*requireVendor\(\{ allowTermsPending: true \}\),\s*rateLimit\('write'\),\s*createAcceptLegalVersionHandler/,
    );
  });
});

/** AECI-623: the seven writes gated on `requireCapability(c, 'attestation.author')`,
 *  as a granted seat WITH the capability (seat A, active entitlement row) calls them. */
const ATTESTATION_AUTHOR_WRITES = ROUTES.filter(
  (r) =>
    r.method !== 'GET' && (r.path.includes('/versions') || r.path.startsWith('/api/vendor/claims')),
);

describe('attestation.author writes — the capability gate (AECI-623)', () => {
  it('covers exactly the seven converted routes', () => {
    expect(ATTESTATION_AUTHOR_WRITES).toHaveLength(7);
  });

  it.each(ATTESTATION_AUTHOR_WRITES)(
    '$method $path accepts a seat holding attestation.author',
    async ({ path, method, body, ok }) => {
      expect((await call(path, method, SEAT_A, body)).status).toBe(ok ?? 200);
    },
  );
});

describe('/api/vendor/products/:id/versions — the product.versions.edit gate (AECI-607, AECI-623, AECI-2038)', () => {
  it.each(VERSION_WRITE_ROUTES)(
    '$method rejects a seat with no entitlement on its own product with 403 ENTITLEMENT_REQUIRED',
    async ({ path, method, body }) => {
      const versionId = uuid(30);
      await t.db
        .insert(productVersions)
        .values({ id: versionId, productId: PRODUCT_UNVERIFIED, label: 'v1', sortKey: 1 });

      const { status, body: res } = await call(
        path(PRODUCT_UNVERIFIED, versionId),
        method,
        SEAT_UNVERIFIED,
        body,
      );
      expect(status).toBe(403);
      expect(res.error.code).toBe(ApiErrorCode.ENTITLEMENT_REQUIRED);
      expect(res.error.details).toEqual({ capability: 'product.versions.edit', tier: 'unclaimed' });
      // Nothing written, and the row is still there.
      expect(await t.db.select().from(auditLog)).toHaveLength(0);
      const [row] = await t.db
        .select()
        .from(productVersions)
        .where(eq(productVersions.id, versionId));
      expect(row?.label).toBe('v1');
    },
  );

  it.each(VERSION_WRITE_ROUTES)(
    '$method answers 404 — NOT 403 — when an unverified vendor targets a product it does not own',
    async ({ path, method, body }) => {
      // Ownership is checked BEFORE the capability gate, so an unverified
      // non-owner learns nothing about the product's existence.
      const { status, body: res } = await call(
        path(PRODUCT_A, VERSION_A),
        method,
        SEAT_UNVERIFIED,
        body,
      );
      expect(status).toBe(404);
      expect(res.error.code).toBe(ApiErrorCode.NOT_FOUND);
    },
  );

  it('lets an UNVERIFIED vendor READ its own connectors — the read is ownership-gated only (AECI-1013)', async () => {
    const { status, body } = await call(
      `/api/vendor/products/${PRODUCT_UNVERIFIED}/connectors`,
      'GET',
      SEAT_UNVERIFIED,
    );
    expect(status).toBe(200);
    expect(body.connectors).toEqual([]);
  });

  it('lets an UNVERIFIED vendor READ its own versions — authoring is the gated capability', async () => {
    const { status, body } = await call(
      `/api/vendor/products/${PRODUCT_UNVERIFIED}/versions`,
      'GET',
      SEAT_UNVERIFIED,
    );
    expect(status).toBe(200);
    expect(body.versions).toEqual([]);
  });
});

/** The attestation routes that WRITE, and are therefore Verified-gated (AECI-301).
 *  `own` targets the unverified vendor's OWN surface; `foreign` targets vendor A's. */
const ATTESTATION_WRITE_ROUTES: ReadonlyArray<{
  label: string;
  method: string;
  own: { path: string; body?: unknown };
  foreign: { path: string; body?: unknown };
}> = [
  {
    label: 'POST /claims',
    method: 'POST',
    own: {
      path: '/api/vendor/claims',
      body: { integration_id: INTEGRATION_BU, data_object: 'rfis', direction: 'inbound' },
    },
    foreign: {
      path: '/api/vendor/claims',
      body: { integration_id: INTEGRATION_AB, data_object: 'rfis', direction: 'inbound' },
    },
  },
  {
    label: 'PUT /claims/:id/attestation',
    method: 'PUT',
    own: { path: `/api/vendor/claims/${CLAIM_UNVERIFIED}/attestation`, body: { asserted: true } },
    foreign: { path: `/api/vendor/claims/${CLAIM_AB}/attestation`, body: { asserted: true } },
  },
  {
    label: 'DELETE /claims/:id/attestation',
    method: 'DELETE',
    own: { path: `/api/vendor/claims/${CLAIM_UNVERIFIED}/attestation` },
    foreign: { path: `/api/vendor/claims/${CLAIM_AB}/attestation` },
  },
  {
    label: 'DELETE /claims/:id',
    method: 'DELETE',
    own: { path: `/api/vendor/claims/${CLAIM_UNVERIFIED}` },
    foreign: { path: `/api/vendor/claims/${CLAIM_AB}` },
  },
];

describe('/api/vendor/claims* — the attestation.author gate (AECI-301, AECI-623, AECI-2038)', () => {
  // AECI-2038 (ruling 5 on epic AECI-2035): Free holds attestation.author, so a
  // seat with no subscription passes the gate on its OWN integration. Each route
  // then answers as it does for a Managed seat.
  // Past the gate, the route's own rules answer (a duplicate claim is 400, an
  // absent attestation 404, an AECi claim's retract 403 FORBIDDEN). None of them
  // is the entitlement refusal.
  it.each(ATTESTATION_WRITE_ROUTES)(
    '$label passes a Free seat on its OWN integration',
    async ({ method, own }) => {
      const { status, body } = await call(own.path, method, SEAT_UNVERIFIED, own.body);
      expect(status).toBeLessThan(500);
      expect(body?.error?.code).not.toBe(ApiErrorCode.ENTITLEMENT_REQUIRED);
    },
  );

  it('lets a Free seat confirm a data flow on its OWN integration, and audits it', async () => {
    const { status } = await call(
      `/api/vendor/claims/${CLAIM_UNVERIFIED}/attestation`,
      'PUT',
      SEAT_UNVERIFIED,
      { asserted: true },
    );
    expect(status).toBe(200);
    expect(await t.db.select().from(auditLog)).not.toHaveLength(0);
  });

  it.each(ATTESTATION_WRITE_ROUTES)(
    '$label answers 404 — NOT 403 — when an unverified vendor targets another vendor’s integration',
    async ({ method, foreign }) => {
      // Authority is evaluated before the capability gate, so an unverified
      // non-owner learns nothing about the integration's existence.
      const { status, body } = await call(foreign.path, method, SEAT_UNVERIFIED, foreign.body);
      expect(status).toBe(404);
      expect(body.error.code).toBe(ApiErrorCode.NOT_FOUND);
    },
  );

  it('lets an UNVERIFIED vendor READ its own attestable surface', async () => {
    // Same split as the version list: authoring is gated, reading your own data
    // is not, so the §6 tab renders read-only and explains what verification adds.
    const { status, body } = await call('/api/vendor/integrations', 'GET', SEAT_UNVERIFIED);
    expect(status).toBe(200);
    expect(body.integrations.map((i: { id: string }) => i.id)).toEqual([INTEGRATION_BU]);
  });

  it('lets an UNVERIFIED vendor READ its freshness cursors (AECI-627)', async () => {
    // Polling is not the gated capability either. Gating it would leave the
    // read-only tab unable to notice that its own verification just landed.
    const { status, body } = await call('/api/vendor/updates', 'GET', SEAT_UNVERIFIED);
    expect(status).toBe(200);
    expect(typeof body.revisions.profile).toBe('string');
  });

  it('lets an UNVERIFIED vendor READ the data_object vocabulary (AECI-606)', async () => {
    // 403-ing the vocabulary would leave the read-only tab unable to label its
    // own claims. Reading is not the gated capability on any of these three.
    const { status, body } = await call('/api/vendor/data-objects', 'GET', SEAT_UNVERIFIED);
    expect(status).toBe(200);
    expect(Array.isArray(body.data_objects)).toBe(true);
  });
});

describe('/api/vendor/* — a rejected caller never mutates state', () => {
  it.each([REVIEWER, ADMIN, SEAT_BANNED, SEAT_UNLINKED])(
    'sub %s cannot edit the vendor profile',
    async (sub) => {
      await call('/api/vendor/profile', 'PATCH', sub, { description: 'hijacked' });
      const [row] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR_A));
      expect(row?.description).toBe('A blurb');
      expect(await t.db.select().from(auditLog)).toHaveLength(0);
    },
  );
});

describe('GET /api/vendor/billing/acceptances — owner seats only (AECI-1362)', () => {
  const accept = (vendorId: string, email: string) =>
    agreementAcceptanceStatements(t.db, {
      document: 'vendor_terms',
      version: LEGAL_AGREEMENT_CURRENT_VERSIONS.vendor_terms,
      source: 'claim',
      email,
      vendorId,
      acceptedAt: '2026-10-15T00:00:00.000Z',
      requestHeaders: new Headers({ 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'UA' }),
      actorType: 'user',
    });

  it('rejects a granted seat that is not an owner with 403', async () => {
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const { status, body } = await call('/api/vendor/billing/acceptances', 'GET', SEAT_A);
    expect(status).toBe(403);
    expect(body.error.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('returns only the caller’s own vendor rows, without IP or user agent', async () => {
    const a = accept(VENDOR_A, 'a@autodesk.com');
    const b = accept(VENDOR_B, 'b@bentley.com');
    await runBatch(t.db, [...a.stmts, ...b.stmts] as BatchTuple);

    const resA = await call('/api/vendor/billing/acceptances', 'GET', SEAT_A);
    expect(resA.body.acceptances.map((r: { id: string }) => r.id)).toEqual([a.acceptanceId]);
    expect(resA.body.acceptances[0]).not.toHaveProperty('ip');
    expect(resA.body.acceptances[0]).not.toHaveProperty('user_agent');

    const resB = await call('/api/vendor/billing/acceptances', 'GET', SEAT_B);
    expect(resB.body.acceptances.map((r: { id: string }) => r.id)).toEqual([b.acceptanceId]);
  });
});

describe('GET /api/vendor/billing — owner seats only (AECI-1387)', () => {
  it('rejects a granted seat that is not an owner with 403', async () => {
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const { status, body } = await call('/api/vendor/billing', 'GET', SEAT_A);
    expect(status).toBe(403);
    expect(body.error.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('returns only the caller’s own licenses', async () => {
    const a = await call('/api/vendor/billing', 'GET', SEAT_A);
    expect(a.body.licenses.map((l: JsonBody) => l.id)).toEqual([LICENSE_A]);
    const b = await call('/api/vendor/billing', 'GET', SEAT_B);
    expect(b.body.licenses).toHaveLength(1);
    expect(b.body.licenses[0].id).not.toBe(LICENSE_A);
    expect(b.body.licenses[0].assigned_product.id).toBe(PRODUCT_B);
  });
});

describe('PUT /api/vendor/billing/email — owner seats only (AECI-1389)', () => {
  const body = { billing_email: 'ap@autodesk.com' };

  it('rejects a granted seat that is not an owner with 403', async () => {
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const { status, body: res } = await call('/api/vendor/billing/email', 'PUT', SEAT_A, body);
    expect(status).toBe(403);
    expect(res.error.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('writes only the caller’s own account', async () => {
    const res = await call('/api/vendor/billing/email', 'PUT', SEAT_A, body);
    expect(res.status).toBe(200);
    const rows = await t.db.select().from(billingAccounts);
    expect(rows.find((r) => r.vendorId === VENDOR_A)?.billingEmail).toBe('ap@autodesk.com');
    expect(rows.find((r) => r.vendorId === VENDOR_B)?.billingEmail ?? null).toBeNull();
  });
});

describe('PUT /api/vendor/billing/legal-name — owner seats only (AECI-1625)', () => {
  const body = { legal_name: 'Autodesk, Inc.' };

  it('rejects a granted seat that is not an owner with 403', async () => {
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const { status, body: res } = await call('/api/vendor/billing/legal-name', 'PUT', SEAT_A, body);
    expect(status).toBe(403);
    expect(res.error.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('writes only the caller’s own vendor', async () => {
    const res = await call('/api/vendor/billing/legal-name', 'PUT', SEAT_A, body);
    expect(res.status).toBe(200);
    const rows = await t.db.select().from(vendors);
    expect(rows.find((r) => r.id === VENDOR_A)?.legalName).toBe('Autodesk, Inc.');
    expect(rows.find((r) => r.id === VENDOR_B)?.legalName ?? null).toBeNull();
  });
});

describe('POST /api/vendor/licenses/:id/release-request — owner seats only (AECI-1373)', () => {
  const path = `/api/vendor/licenses/${LICENSE_A}/release-request`;
  const body = { reason: 'We sold the product line.' };

  it('rejects a granted seat that is not an owner with 403', async () => {
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const res = await call(path, 'POST', SEAT_A, body);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('answers 404 to another vendor’s owner, and writes nothing', async () => {
    const res = await call(path, 'POST', SEAT_B, body);
    expect(res.status).toBe(404);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe('POST /api/vendor/licenses/:id/assign — owner seats only (AECI-1388)', () => {
  const POOL_A = uuid(71);
  const PRODUCT_A2 = uuid(72);
  const path = `/api/vendor/licenses/${POOL_A}/assign`;
  const body = { product_id: PRODUCT_A2 };

  beforeEach(async () => {
    await t.db.insert(products).values({ id: PRODUCT_A2, slug: 'navisworks', name: 'Navisworks' });
    await t.db.insert(productVendors).values({ productId: PRODUCT_A2, vendorId: VENDOR_A });
    await seedLicense(t.db, VENDOR_A, { id: POOL_A });
  });

  it('assigns a pool license for an owner seat', async () => {
    const res = await call(path, 'POST', SEAT_A, body);
    expect(res.status).toBe(200);
    expect(res.body.license.assigned_product.id).toBe(PRODUCT_A2);
  });

  it('rejects a granted seat that is not an owner with 403', async () => {
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const res = await call(path, 'POST', SEAT_A, body);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('answers 404 to another vendor’s owner, and writes nothing', async () => {
    const res = await call(path, 'POST', SEAT_B, { product_id: PRODUCT_B });
    expect(res.status).toBe(404);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe('POST /api/vendor/license-grants/:id/accept — owner seats only (AECI-1615)', () => {
  const GRANT_A = uuid(992);
  const path = `/api/vendor/license-grants/${GRANT_A}/accept`;
  const body = { accepted: true, version: '1.1', signer_title: 'CEO' };

  beforeEach(async () => {
    const [account] = await t.db
      .select({ id: billingAccounts.id })
      .from(billingAccounts)
      .where(eq(billingAccounts.vendorId, VENDOR_A));
    await t.db.insert(licenseGrants).values({
      id: GRANT_A,
      billingAccountId: account!.id,
      vendorId: VENDOR_A,
      kind: 'grant',
      source: 'complimentary',
      quantity: 1,
      endsAt: '2099-01-01T00:00:00.000Z',
      termsVersion: '1.1',
      status: 'pending_acceptance',
    });
  });

  it('accepts the grant for an owner seat', async () => {
    const res = await call(path, 'POST', SEAT_A, body);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('accepted');
    expect(res.body.license_ids).toHaveLength(1);
  });

  it('rejects a granted seat that is not an owner with 403, writing nothing', async () => {
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const res = await call(path, 'POST', SEAT_A, body);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe(ApiErrorCode.FORBIDDEN);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('answers 404 to another vendor’s owner, and writes nothing', async () => {
    const res = await call(path, 'POST', SEAT_B, body);
    expect(res.status).toBe(404);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe('PATCH /api/vendor/licenses/:id — owner seats only (AECI-1388)', () => {
  const path = `/api/vendor/licenses/${LICENSE_A}`;
  const body = { release_at_renewal: true };

  it('rejects a granted seat that is not an owner with 403', async () => {
    await t.db.update(profiles).set({ seatOwner: false }).where(eq(profiles.id, SEAT_A));
    const res = await call(path, 'PATCH', SEAT_A, body);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe(ApiErrorCode.FORBIDDEN);
  });

  it('answers 404 to another vendor’s owner, and writes nothing', async () => {
    const res = await call(path, 'PATCH', SEAT_B, body);
    expect(res.status).toBe(404);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe('/api/vendor/* — cross-vendor isolation', () => {
  it('GET /me returns only the caller’s own vendor and products', async () => {
    const a = await call('/api/vendor/me', 'GET', SEAT_A);
    expect(a.body.vendor.slug).toBe('autodesk');
    expect(a.body.products.map((p: { slug: string }) => p.slug)).toEqual(['revit']);

    const b = await call('/api/vendor/me', 'GET', SEAT_B);
    expect(b.body.vendor.slug).toBe('bentley');
    expect(b.body.products.map((p: { slug: string }) => p.slug)).toEqual(['microstation']);
  });

  it('GET /seats returns only the caller’s own seats', async () => {
    const a = await call('/api/vendor/seats', 'GET', SEAT_A);
    expect(a.body.seats.map((s: { user_id: string }) => s.user_id).sort()).toEqual(
      [SEAT_A, SEAT_BANNED].sort(),
    );

    const b = await call('/api/vendor/seats', 'GET', SEAT_B);
    expect(b.body.seats.map((s: { user_id: string }) => s.user_id)).toEqual([SEAT_B]);
  });

  it('GET /notifications returns only the caller’s own ledger rows, never an ops row', async () => {
    const ledger = (vendorId: string | null, claimId: string) => ({
      id: crypto.randomUUID(),
      actorType: 'system' as const,
      action: 'notification.sent',
      entityType: 'claim',
      entityId: claimId,
      metadata: {
        detector: 'silent-counterparty',
        vendorId,
        integrationId: uuid(700),
        dataObject: { slug: 'rfis', name: 'RFIs' },
        counterpartProduct: { slug: 'p-b', name: 'Product B' },
        pairSlugs: ['p-a', 'p-b'],
      },
    });
    await t.db
      .insert(auditLog)
      .values([ledger(VENDOR_A, uuid(701)), ledger(VENDOR_B, uuid(702)), ledger(null, uuid(703))]);

    const a = await call('/api/vendor/notifications', 'GET', SEAT_A);
    expect(a.body.notifications.map((n: { claim_id: string }) => n.claim_id)).toEqual([uuid(701)]);

    const b = await call('/api/vendor/notifications', 'GET', SEAT_B);
    expect(b.body.notifications.map((n: { claim_id: string }) => n.claim_id)).toEqual([uuid(702)]);
  });

  it('GET /history returns only rows stamped with the caller’s vendor, and leaks nothing', async () => {
    const row = (n: number, vendorId: string | null, actorId: string) => ({
      id: uuid(800 + n),
      actorId,
      actorType: 'admin' as const,
      action: 'product.updated',
      entityType: 'product',
      entityId: PRODUCT_A,
      afterState: { description: 'a raw value' },
      metadata: { internalNote: 'internal only', reason: 'shown', reasonVisibility: 'vendor' },
      vendorId,
    });
    await t.db
      .insert(auditLog)
      .values([row(1, VENDOR_A, SEAT_A), row(2, VENDOR_B, SEAT_B), row(3, null, SEAT_A)]);

    const a = await call('/api/vendor/history', 'GET', SEAT_A);
    expect(a.body.data.map((r: { id: string }) => r.id)).toEqual([uuid(801)]);
    const b = await call('/api/vendor/history', 'GET', SEAT_B);
    expect(b.body.data.map((r: { id: string }) => r.id)).toEqual([uuid(802)]);

    // The Free seat is not gated: it reads its own (empty) history.
    const free = await call('/api/vendor/history', 'GET', SEAT_UNVERIFIED);
    expect(free.status).toBe(200);
    expect(free.body.data).toEqual([]);

    const wire = JSON.stringify([a.body, b.body]);
    expect(wire).not.toContain('internal only');
    expect(wire).not.toContain('a raw value');
    expect(wire).not.toContain(SEAT_A);
    expect(wire).not.toContain(SEAT_B);
  });

  it('GET /history/follow-up answers only the caller’s own causes, whatever ids it is sent', async () => {
    const at = '2026-10-04T00:05:00.000Z';
    const [sub] = await t.db
      .insert(recrawlSubmissions)
      .values({
        url: 'https://example.test/products/a',
        channel: 'indexnow',
        outcome: 'accepted',
        httpStatus: 200,
        batchId: 'batch-1',
        submittedAt: at,
      })
      .returning({ id: recrawlSubmissions.id });
    await t.db.insert(recrawlSubmissionCauses).values([
      {
        submissionId: sub!.id,
        source: 'vendor',
        auditLogId: uuid(811),
        vendorId: VENDOR_A,
        queuedAt: at,
      },
      {
        submissionId: sub!.id,
        source: 'vendor',
        auditLogId: uuid(812),
        vendorId: VENDOR_B,
        queuedAt: at,
      },
    ]);
    const ids = `${uuid(811)},${uuid(812)}`;

    const a = await call(`/api/vendor/history/follow-up?ids=${ids}`, 'GET', SEAT_A);
    expect(a.body.data.map((r: { audit_log_id: string }) => r.audit_log_id)).toEqual([uuid(811)]);
    const b = await call(`/api/vendor/history/follow-up?ids=${ids}`, 'GET', SEAT_B);
    expect(b.body.data.map((r: { audit_log_id: string }) => r.audit_log_id)).toEqual([uuid(812)]);
    const free = await call(`/api/vendor/history/follow-up?ids=${ids}`, 'GET', SEAT_UNVERIFIED);
    expect(free.status).toBe(200);
    expect(free.body.data).toEqual([]);
  });

  it('PATCH /profile edits only the caller’s own vendor', async () => {
    expect(
      (await call('/api/vendor/profile', 'PATCH', SEAT_B, { description: 'B edited' })).status,
    ).toBe(200);
    const [a] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR_A));
    const [b] = await t.db.select().from(vendors).where(eq(vendors.id, VENDOR_B));
    expect(a?.description).toBe('A blurb'); // untouched
    expect(b?.description).toBe('B edited');
  });

  it('PATCH /products/:id on another vendor’s product → 404, unmutated, unaudited', async () => {
    const { status, body } = await call(`/api/vendor/products/${PRODUCT_B}`, 'PATCH', SEAT_A, {
      description: 'hijacked',
    });
    // 404 rather than 403: a non-owner must not learn that the product exists.
    expect(status).toBe(404);
    expect(body.error.code).toBe(ApiErrorCode.NOT_FOUND);

    const [row] = await t.db.select().from(products).where(eq(products.id, PRODUCT_B));
    expect(row?.description).toBe('B product');
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('PATCH /integrations/:id by the other endpoint vendor → 403, unmutated, unaudited (AECI-1006)', async () => {
    const { status, body } = await call(
      `/api/vendor/integrations/${INTEGRATION_AB}`,
      'PATCH',
      SEAT_B,
      {
        name: 'hijacked',
      },
    );
    // 403, not 404: B owns an endpoint and already sees the row in its portal.
    expect(status).toBe(403);
    expect(body.error.code).toBe(ApiErrorCode.INTEGRATION_NOT_OWNER);
    const [row] = await t.db.select().from(integrations).where(eq(integrations.id, INTEGRATION_AB));
    expect(row?.name).toBe('Revit for MicroStation');
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('PATCH /integrations/:id by a vendor on neither endpoint → the unknown-id 404 (AECI-1006)', async () => {
    const hidden = await call(
      `/api/vendor/integrations/${INTEGRATION_AB}`,
      'PATCH',
      SEAT_UNVERIFIED,
      {
        name: 'hijacked',
      },
    );
    const unknown = await call(`/api/vendor/integrations/${uuid(999)}`, 'PATCH', SEAT_UNVERIFIED, {
      name: 'hijacked',
    });
    expect(hidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(hidden.body.error.code).toBe(unknown.body.error.code);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('GET /delivered-pairs on another vendor’s product → 404 (AECI-2045)', async () => {
    const { status, body } = await call(
      `/api/vendor/products/${PRODUCT_B}/delivered-pairs`,
      'GET',
      SEAT_A,
    );
    expect(status).toBe(404);
    expect(body.error.code).toBe(ApiErrorCode.NOT_FOUND);
  });

  it('lets an UNVERIFIED vendor READ its own delivered pairs (AECI-2045)', async () => {
    const { status, body } = await call(
      `/api/vendor/products/${PRODUCT_UNVERIFIED}/delivered-pairs`,
      'GET',
      SEAT_UNVERIFIED,
    );
    expect(status).toBe(200);
    expect(body.pairs).toEqual([]);
  });

  it('GET /shared-integrations on another vendor’s product → 404, even with a bad slug (AECI-2345)', async () => {
    const { status, body } = await call(
      `/api/vendor/products/${PRODUCT_B}/shared-integrations?data_object_slugs=NOT%20A%20SLUG`,
      'GET',
      SEAT_A,
    );
    expect(status).toBe(404);
    expect(body.error.code).toBe(ApiErrorCode.NOT_FOUND);
  });

  it('GET /connectors on another vendor’s product → 404 (AECI-1013)', async () => {
    const { status, body } = await call(
      `/api/vendor/products/${PRODUCT_B}/connectors`,
      'GET',
      SEAT_A,
    );
    expect(status).toBe(404);
    expect(body.error.code).toBe(ApiErrorCode.NOT_FOUND);
  });

  it.each([
    {
      label: 'GET /versions',
      method: 'GET',
      path: () => `/api/vendor/products/${PRODUCT_B}/versions`,
    },
    {
      label: 'POST /versions',
      method: 'POST',
      path: () => `/api/vendor/products/${PRODUCT_B}/versions`,
      body: { label: 'hijacked' },
    },
    {
      label: 'PATCH /versions/:versionId',
      method: 'PATCH',
      path: () => `/api/vendor/products/${PRODUCT_B}/versions/${VERSION_B}`,
      body: { label: 'hijacked' },
    },
    {
      label: 'DELETE /versions/:versionId',
      method: 'DELETE',
      path: () => `/api/vendor/products/${PRODUCT_B}/versions/${VERSION_B}`,
    },
  ])(
    '$label on another vendor’s product → 404, unmutated, unaudited',
    async ({ method, path, body }) => {
      const { status, body: res } = await call(path(), method, SEAT_A, body);
      // 404 rather than 403: a non-owner must not learn that the product exists.
      expect(status).toBe(404);
      expect(res.error.code).toBe(ApiErrorCode.NOT_FOUND);

      const rows = await t.db
        .select()
        .from(productVersions)
        .where(eq(productVersions.productId, PRODUCT_B));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.label).toBe('v1');
      expect(await t.db.select().from(auditLog)).toHaveLength(0);
    },
  );

  it('a version id from another product is a 404 even for its own vendor', async () => {
    // Vendor A owns PRODUCT_A, so ownership passes — but VERSION_B is not on it.
    const { status } = await call(
      `/api/vendor/products/${PRODUCT_A}/versions/${VERSION_B}`,
      'DELETE',
      SEAT_A,
    );
    expect(status).toBe(404);
    expect(
      await t.db.select().from(productVersions).where(eq(productVersions.id, VERSION_B)),
    ).toHaveLength(1);
  });

  it('GET /integrations returns only the surface the caller can actually attest on', async () => {
    const a = await call('/api/vendor/integrations', 'GET', SEAT_A);
    expect(a.body.integrations.map((i: { id: string }) => i.id)).toEqual([INTEGRATION_AB]);
    expect(a.body.integrations[0].slots).toEqual(['vendor_a']);

    // B owns both PRODUCT_B endpoints across the two rows, and sees both.
    const b = await call('/api/vendor/integrations', 'GET', SEAT_B);
    expect(b.body.integrations.map((i: { id: string }) => i.id).sort()).toEqual(
      [INTEGRATION_AB, INTEGRATION_BU].sort(),
    );
  });

  it.each([
    { label: 'PUT /claims/:id/attestation', method: 'PUT', body: { asserted: true } },
    { label: 'DELETE /claims/:id/attestation', method: 'DELETE', body: undefined },
  ])('$label on another vendor’s claim → 404, unmutated, unaudited', async ({ method, body }) => {
    const { status, body: res } = await call(
      `/api/vendor/claims/${CLAIM_BU}/attestation`,
      method,
      SEAT_A,
      body,
    );
    expect(status).toBe(404);
    expect(res.error.code).toBe(ApiErrorCode.NOT_FOUND);
    expect(
      await t.db.select().from(attestations).where(eq(attestations.claimId, CLAIM_BU)),
    ).toHaveLength(0);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('a claim id the caller cannot touch is indistinguishable from one that does not exist', async () => {
    // Divergent 404s here would let a vendor walk claim ids and learn which are
    // real. `resolveClaimAuthority` collapses both into one empty join result.
    const foreign = await call(`/api/vendor/claims/${CLAIM_BU}/attestation`, 'DELETE', SEAT_A);
    const ghost = await call(`/api/vendor/claims/${uuid(999)}/attestation`, 'DELETE', SEAT_A);
    expect(ghost.status).toBe(foreign.status);
    expect(ghost.body.error.code).toBe(foreign.body.error.code);
    expect(ghost.body.error.details.resource).toBe(foreign.body.error.details.resource);
    expect(Object.keys(ghost.body.error).sort()).toEqual(Object.keys(foreign.body.error).sort());
  });

  it('POST /claims on another vendor’s integration → 404, nothing created', async () => {
    const { status } = await call('/api/vendor/claims', 'POST', SEAT_A, {
      integration_id: INTEGRATION_BU,
      data_object: 'rfis',
      direction: 'outbound',
    });
    expect(status).toBe(404);
    expect(await t.db.select().from(claims)).toHaveLength(4);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('a second seat on the same vendor has the same access (multi-seat, flat)', async () => {
    const SEAT_A2 = uuid(110);
    await t.db.insert(profiles).values({ id: SEAT_A2, role: 'vendor_admin', vendorId: VENDOR_A });
    const { status, body } = await call('/api/vendor/me', 'GET', SEAT_A2);
    expect(status).toBe(200);
    expect(body.vendor.slug).toBe('autodesk');
    expect(body.seat_count).toBe(3);
  });

  it('GET /updates never moves a cursor for another vendor’s write', async () => {
    // The isolation question this endpoint poses is different from every other
    // cell's: it returns no rows, so what must not leak is the TIMESTAMP. A
    // cursor that moved here would tell vendor A that vendor B edited something.
    const MOVED = '2027-01-01T00:00:00.000Z';
    const before = (await call('/api/vendor/updates', 'GET', SEAT_A)).body.revisions;

    await t.db
      .update(products)
      .set({ description: 'B edited', updatedAt: MOVED })
      .where(eq(products.id, PRODUCT_B));

    const after = (await call('/api/vendor/updates', 'GET', SEAT_A)).body.revisions;
    expect(after).toEqual(before);
    // …and vendor B, whose product it actually is, DOES see it move.
    expect((await call('/api/vendor/updates', 'GET', SEAT_B)).body.revisions.products).toBe(MOVED);
  });

  it('GET /data-objects returns the SAME vocabulary to every vendor — the one route with no scope', async () => {
    // The inversion of every other cell in this block, and deliberate: the
    // vocabulary is AECi-curated and has no `vendor_id` column, so a scoping
    // filter would be vacuous rather than missing. Pinning the sameness means a
    // later "restore the scope filter" edit fails here instead of reading as a
    // fix (`docs/AUTH_AND_RLS.md` §4.4 carries the matching carve-out).
    const a = await call('/api/vendor/data-objects', 'GET', SEAT_A);
    const b = await call('/api/vendor/data-objects', 'GET', SEAT_B);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    // Ordered by display_order, not by slug — see the seed above.
    expect(a.body.data_objects.map((d: { slug: string }) => d.slug)).toEqual([
      'submittals',
      'rfis',
    ]);
  });
});

describe('/api/vendor/product-requests — cross-vendor isolation (AECI-1377)', () => {
  it("answers another vendor's context product with the unknown-id 404, and writes nothing", async () => {
    const { status } = await call('/api/vendor/product-requests', 'POST', SEAT_B, {
      context_product_id: PRODUCT_A,
      name: 'Field Notes',
      maker: 'Field Notes Inc',
    });
    expect(status).toBe(404);
    expect(await t.db.select().from(productRequests)).toHaveLength(0);
  });

  it("never lists another vendor's requests", async () => {
    expect(
      (
        await call('/api/vendor/product-requests', 'POST', SEAT_A, {
          context_product_id: PRODUCT_A,
          name: 'Field Notes',
          maker: 'Field Notes Inc',
        })
      ).status,
    ).toBe(201);
    expect((await call('/api/vendor/product-requests', 'GET', SEAT_B)).body.requests).toEqual([]);
    expect((await call('/api/vendor/product-requests', 'GET', SEAT_A)).body.requests).toHaveLength(
      1,
    );
  });
});

describe('/api/vendor/reviews* — ownership and the review.reply gate (AECI-1176)', () => {
  const writes = (reviewId: string) => [
    { path: `/api/vendor/reviews/${reviewId}/response`, method: 'POST', body: { body: 'Hi.' } },
    { path: `/api/vendor/reviews/${reviewId}/response`, method: 'PATCH', body: { body: 'Hi.' } },
    { path: `/api/vendor/reviews/${reviewId}/response/withdraw`, method: 'POST' },
  ];

  it.each(writes(REVIEW_A_EDIT))(
    '$method $path by a seat of a vendor that does not own the product → 404, unmutated, unaudited',
    async ({ path, method, body }) => {
      const { status, body: res } = await call(path, method, SEAT_B, body);
      expect(status).toBe(404);
      expect(res.error.details).toEqual({ resource: 'review', id: REVIEW_A_EDIT });
      const rows = await t.db.select().from(reviewResponses);
      expect(rows.find((r) => r.reviewId === REVIEW_A_EDIT)).toMatchObject({
        vendorId: VENDOR_A,
        status: 'pending',
        body: 'A pending reply.',
      });
      expect(rows).toHaveLength(3);
      expect(await t.db.select().from(auditLog)).toHaveLength(0);
    },
  );

  it('a non-owner with no plan still gets the 404, never the 403', async () => {
    const { status } = await call(
      `/api/vendor/reviews/${REVIEW_A}/response`,
      'POST',
      SEAT_UNVERIFIED,
      {
        body: 'Hi.',
      },
    );
    expect(status).toBe(404);
  });

  it('a co-owner that does not pay for the product is Free on it, and Free may reply (AECI-1590)', async () => {
    // PRODUCT_A's one live license sits on VENDOR_A's billing account, so VENDOR_B
    // is Free on it (ruled 2026-10-14). Free holds `review.reply` since AECI-1590.
    await t.db
      .insert(productVendors)
      .values({ productId: PRODUCT_A, vendorId: VENDOR_B, isPrimary: false });
    const { status } = await call(`/api/vendor/reviews/${REVIEW_A_EDIT}/response`, 'POST', SEAT_B, {
      body: 'From the co-owner.',
    });
    expect(status).toBe(201);
    const audit = await t.db.select().from(auditLog);
    expect(audit.map((r) => r.action)).toEqual(['review_response.submitted']);
  });

  it('a co-owner (non-primary product_vendors row) that PAYS for the product may reply', async () => {
    await t.db
      .insert(productVendors)
      .values({ productId: PRODUCT_A, vendorId: VENDOR_B, isPrimary: false });
    // The license moves: VENDOR_A's ends, VENDOR_B's account takes the product.
    await t.db
      .update(licenses)
      .set({ endedAt: '2026-09-01T00:00:00.000Z', endReason: 'released' })
      .where(eq(licenses.assignedProductId, PRODUCT_A));
    await seedLicense(t.db, VENDOR_B, { productId: PRODUCT_A });
    const { status } = await call(`/api/vendor/reviews/${REVIEW_A_EDIT}/response`, 'POST', SEAT_B, {
      body: 'From the co-owner.',
    });
    expect(status).toBe(201);
  });

  it('lets a seat with no plan CREATE a reply on its own review (AECI-1590)', async () => {
    // REVIEW_U already carries this vendor's pending reply, so create needs a
    // fresh approved review on the same product.
    const REVIEW_U_NEW = uuid(84);
    await t.db.insert(reviews).values({
      id: REVIEW_U_NEW,
      productId: PRODUCT_UNVERIFIED,
      ratingOverall: 4,
      ratingOnboarding: 4,
      title: 'A title',
      body: 'A review body.',
      status: 'approved',
    });
    const { status, body } = await call(
      `/api/vendor/reviews/${REVIEW_U_NEW}/response`,
      'POST',
      SEAT_UNVERIFIED,
      { body: 'New words.' },
    );
    expect(status).toBe(201);
    expect(body.response.status).toBe('pending');
    const audit = await t.db.select().from(auditLog);
    expect(audit.map((r) => r.action)).toEqual(['review_response.submitted']);
  });

  it('lets a seat with no plan EDIT its own pending reply (AECI-1590)', async () => {
    const { status, body } = await call(
      `/api/vendor/reviews/${REVIEW_U}/response`,
      'PATCH',
      SEAT_UNVERIFIED,
      { body: 'New words.' },
    );
    expect(status).toBe(200);
    expect(body.response.body).toBe('New words.');
    const audit = await t.db.select().from(auditLog);
    expect(audit.map((r) => r.action)).toEqual(['review_response.edited']);
  });

  it('lets a seat with no plan WITHDRAW its own reply and READ its reviews', async () => {
    const withdrawn = await call(
      `/api/vendor/reviews/${REVIEW_U}/response/withdraw`,
      'POST',
      SEAT_UNVERIFIED,
    );
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.response.status).toBe('withdrawn');

    const listed = await call('/api/vendor/reviews', 'GET', SEAT_UNVERIFIED);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((i: JsonBody) => i.review.id)).toEqual([REVIEW_U]);
    expect(listed.body.data[0].can_reply).toBe(true);
  });

  it('GET /reviews returns only the caller’s own products’ reviews', async () => {
    const a = await call('/api/vendor/reviews', 'GET', SEAT_A);
    expect(a.body.total).toBe(3);
    expect(a.body.data.every((i: JsonBody) => i.product.id === PRODUCT_A)).toBe(true);
    const b = await call('/api/vendor/reviews', 'GET', SEAT_B);
    expect(b.body).toMatchObject({ data: [], total: 0 });
  });
});
