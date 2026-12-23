/**
 * Admin-panel deny-matrix (AECI-574, extended by AECI-577/579/580) — the AC's "a
 * non-admin receiving 403", exercised against the **real** `requireAdmin()` guard
 * rather than a handler mounted bare.
 *
 * The per-route specs (`admin-overview.spec.ts` etc.) mount the handler alone, so
 * they prove the queries and never touch authorization. This file is the other
 * half: it mounts every panel route behind the same guard `index.ts` uses, so the
 * gate is verified end-to-end and a future registration that forgets
 * `requireAdmin()` fails here.
 *
 * Extended by AECI-579 with `GET /api/admin/catalog/coverage`, by AECI-586 with
 * the Audience pair, by AECI-652 with the three `/api/admin/vendors` reads, by
 * AECI-722 with the five `/api/admin/connector-catalogs` reads, by AECI-739 with
 * `GET /api/admin/claims/:id`, by AECI-1276 with `GET /api/admin/claims/:id/audit`,
 * by AECI-859 with `GET /api/admin/subscribers`, by
 * AECI-1008 with `GET /api/admin/contests`, by AECI-1177 with
 * `GET /api/admin/review-responses`, by AECI-1223 with the two email GETs, by
 * AECI-1188 with `GET /api/admin/reindex/submissions`, by AECI-1362 with
 * `GET /api/admin/vendors/:id/acceptances`, by AECI-1372 with
 * `GET /api/admin/vendors/:id/billing`, by AECI-1373 with
 * `GET /api/admin/license-release-requests`, by AECI-653 with
 * `GET /api/admin/audit`, by AECI-1638 with `GET /api/admin/litigation-holds`, and by
 * AECI-818 with the two `/api/admin/seo` reads, and by AECI-940 with the five
 * `/api/admin/vendors/:id/performance` reads (the summary, two table pages, the CSV
 * export and the operator-only composition).
 * Every read endpoint the epic adds belongs in {@link ROUTES} — that is the point
 * of the file.
 *
 * The matrix, per `AUTH_AND_RLS.md` / `ADMIN_PANEL_SPEC.md` §9.1:
 *   anon (no token)   → 401
 *   authed non-admin  → 403
 *   banned admin      → 403 (the ban precedes the role grant)
 *   admin             → 200
 *
 * Shape follows `profiles.authz-matrix.spec.ts` (AECI-234).
 */

import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { connectorCatalogs, products, profiles, vendorRequests, vendors } from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { requireAdmin, type AuthzVariables } from '../lib/authz';
import type { AuthAccountRef } from '../lib/supabase-admin';
import { makeTestJwks, type TestJwks } from '../test/auth';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext } from '../test/helpers';
import { createAdminAudienceHandler } from './admin-audience';
import { createAdminAuditLogHandler } from './admin-audit';
import { createAdminListDataObjectsHandler } from './admin-data-objects';
import { createAdminCatalogCoverageHandler } from './admin-catalog';
import { createAdminClaimAuditHandler, createAdminClaimDetailHandler } from './admin-claims';
import { createAdminContestsListHandler } from './admin-contests';
import { createAdminReviewResponsesListHandler } from './admin-review-responses';
import { createAdminEmailSendsHandler, createAdminEmailSummaryHandler } from './admin-email';
import {
  createAdminReindexListHandler,
  createAdminReindexSubmissionsHandler,
} from './admin-reindex';
import { createAdminFeedbackHandler } from './admin-feedback';
import { createAdminTimeseriesHandler } from './admin-metrics';
import { createAdminOverviewHandler } from './admin-overview';
import { createAdminPageViewsHandler } from './admin-page-views';
import { createAdminSubscribersHandler } from './admin-subscribers';
import { createAdminSystemHandler } from './admin-system';
import {
  createAdminConnectorAuditHandler,
  createAdminConnectorCatalogDetailHandler,
  createAdminConnectorCatalogsListHandler,
  createAdminConnectorPairsHandler,
  createAdminConnectorStubsHandler,
} from './admin-connectors';
import { createAdminAiTrafficHandler } from './admin-ai-traffic';
import { createAdminTrafficBreakdownHandler } from './admin-traffic';
import {
  createAdminVendorAuditHandler,
  createAdminVendorDetailHandler,
  createAdminVendorProductsHandler,
  createAdminVendorsListHandler,
} from './admin-vendors';
import {
  createAdminUserAuditHandler,
  createAdminUserDetailHandler,
  createAdminUsersListHandler,
} from './admin-users';
import { createAdminVendorAcceptancesHandler } from './admin-vendor-acceptances';
import { createAdminVendorBillingHandler } from './admin-vendors-billing';
import {
  createAdminVendorPerformanceCompositionHandler,
  createAdminVendorPerformanceExportHandler,
  createAdminVendorPerformanceHandler,
  createAdminVendorPerformancePairsHandler,
  createAdminVendorPerformanceSearchPagesHandler,
  createAdminVendorPerformanceProductsHandler,
} from './admin-vendor-performance';
import { createAdminLicenseReleaseRequestsListHandler } from './admin-license-release-requests';
import { createAdminMoveRequestsListHandler } from './admin-integration-move';
import { createAdminLitigationHoldsHandler } from './admin-litigation-holds';
import {
  createAdminSeoFunnelHandler,
  createAdminSeoQueueHandler,
  createAdminSeoTrendHandler,
} from './admin-seo';

const SUPABASE_URL = 'https://test-project.supabase.co';
const ENV = { ENV: 'staging', SUPABASE_URL } as Env;

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const REVIEWER = u(900);
const ADMIN = u(901);
const ADMIN_BANNED = u(902);
/** A real vendor row, because the two `/api/admin/vendors/:id` routes 404 on an
 *  unknown id — and this file asserts **200** for an admin, so an empty `vendors`
 *  table would fail the matrix for a reason that has nothing to do with the gate. */
const VENDOR = u(950);
/** A real product + catalogue, for the same reason `VENDOR` exists: the four
 *  `/api/admin/connector-catalogs/:id*` routes 404 on an unknown id, and this
 *  file asserts **200** for an admin. `connector_product_id` is NOT NULL with an
 *  FK, and the handlers inner-join `products`, so the product has to be real too. */
const CONNECTOR_PRODUCT = u(960);
const CATALOG = 'authz-matrix-catalog';
// AECI-739. The claim detail 404s on an unknown id and this matrix asserts 200
// for an admin, so it addresses a SEEDED claim.
const CLAIM = u(970);

const NOW = new Date('2026-08-11T05:00:00.000Z');

/** Every admin-panel read route, with a query string that would succeed if the
 *  caller were an admin — so a 401/403 can only come from the gate. */
const ROUTES = [
  { name: 'GET /api/admin/overview', url: '/api/admin/overview' },
  // AECI-2353: the data vocabulary for the data list correction.
  { name: 'GET /api/admin/data-objects', url: '/api/admin/data-objects' },
  {
    name: 'GET /api/admin/metrics/timeseries',
    url: '/api/admin/metrics/timeseries?metric=traffic.page_views_human&from=2026-08-10&to=2026-08-10',
  },
  {
    name: 'GET /api/admin/traffic/breakdown',
    url: '/api/admin/traffic/breakdown?dimension=source&from=2026-08-10&to=2026-08-10',
  },
  {
    name: 'GET /api/admin/traffic/ai',
    url: '/api/admin/traffic/ai?from=2026-08-10&to=2026-08-10',
  },
  {
    name: 'GET /api/admin/page-views',
    url: '/api/admin/page-views?from=2026-08-10&to=2026-08-10',
  },
  { name: 'GET /api/admin/catalog/coverage', url: '/api/admin/catalog/coverage' },
  { name: 'GET /api/admin/system', url: '/api/admin/system' },
  {
    name: 'GET /api/admin/audience',
    url: '/api/admin/audience?from=2026-08-10&to=2026-08-10',
  },
  { name: 'GET /api/admin/feedback', url: '/api/admin/feedback' },
  // AECI-859 — the §5.4 roster. A read like its two siblings above, and the only
  // endpoint that returns a `mailing_list` ROW, which is why it belongs in the
  // deny matrix rather than only in its own handler spec.
  { name: 'GET /api/admin/subscribers', url: '/api/admin/subscribers' },
  // AECI-652 — the §5.6 vendor surface. The DELETE is covered by
  // `admin-vendors.spec.ts` instead: this file is `get()`-shaped, and a write
  // route belongs with the rest of its write semantics.
  { name: 'GET /api/admin/vendors', url: '/api/admin/vendors' },
  { name: 'GET /api/admin/vendors/:id', url: `/api/admin/vendors/${VENDOR}` },
  {
    name: 'GET /api/admin/vendors/:id/products',
    url: `/api/admin/vendors/${VENDOR}/products`,
  },
  { name: 'GET /api/admin/vendors/:id/audit', url: `/api/admin/vendors/${VENDOR}/audit` },
  // AECI-1362 — the vendor's agreement acceptances, with their evidence columns.
  {
    name: 'GET /api/admin/vendors/:id/acceptances',
    url: `/api/admin/vendors/${VENDOR}/acceptances`,
  },
  // AECI-1372 — the read-only Billing tab.
  {
    name: 'GET /api/admin/vendors/:id/billing',
    url: `/api/admin/vendors/${VENDOR}/billing`,
  },
  // AECI-940 — the Insights tab's Performance report and its two table pages.
  {
    name: 'GET /api/admin/vendors/:id/performance',
    url: `/api/admin/vendors/${VENDOR}/performance`,
  },
  {
    name: 'GET /api/admin/vendors/:id/performance/products',
    url: `/api/admin/vendors/${VENDOR}/performance/products`,
  },
  {
    name: 'GET /api/admin/vendors/:id/performance/pairs',
    url: `/api/admin/vendors/${VENDOR}/performance/pairs`,
  },
  {
    name: 'GET /api/admin/vendors/:id/performance/search-pages',
    url: `/api/admin/vendors/${VENDOR}/performance/search-pages`,
  },
  {
    name: 'GET /api/admin/vendors/:id/performance/export',
    url: `/api/admin/vendors/${VENDOR}/performance/export`,
  },
  {
    name: 'GET /api/admin/vendors/:id/performance/composition',
    url: `/api/admin/vendors/${VENDOR}/performance/composition`,
  },
  // AECI-1373 — the early-unassign queue on /admin/requests.
  {
    name: 'GET /api/admin/license-release-requests',
    url: '/api/admin/license-release-requests',
  },
  // AECI-2452 — the move request queue. The move's status check 404s on an unknown
  // row, which this 200-for-an-admin matrix cannot address. It sits behind the same
  // `requireAdmin` in `index.ts`.
  { name: 'GET /api/admin/move-requests', url: '/api/admin/move-requests' },
  // AECI-692 — the §5.8 user surface. Two reads; ban/reinstate is not here at
  // all, it reuses `PATCH /api/admin/reviewers/:id` unchanged, so this file
  // stays `get()`-shaped. The detail 404s on an unknown id and this matrix
  // asserts 200 for an admin, so it addresses a SEEDED profile — REVIEWER, who
  // exists for the deny cases anyway.
  { name: 'GET /api/admin/users', url: '/api/admin/users' },
  { name: 'GET /api/admin/users/:id', url: `/api/admin/users/${REVIEWER}` },
  { name: 'GET /api/admin/users/:id/audit', url: `/api/admin/users/${REVIEWER}/audit` },
  // AECI-722 — the §5.9 connector surface. FIVE reads and no write: the
  // `managed_by` flip is AECI-720's PATCH, covered by
  // `admin-connector-catalogs.spec.ts` with the rest of its write semantics, so
  // this file stays `get()`-shaped.
  { name: 'GET /api/admin/connector-catalogs', url: '/api/admin/connector-catalogs' },
  {
    name: 'GET /api/admin/connector-catalogs/:id',
    url: `/api/admin/connector-catalogs/${CATALOG}`,
  },
  {
    name: 'GET /api/admin/connector-catalogs/:id/stubs',
    url: `/api/admin/connector-catalogs/${CATALOG}/stubs`,
  },
  {
    name: 'GET /api/admin/connector-catalogs/:id/pairs',
    url: `/api/admin/connector-catalogs/${CATALOG}/pairs`,
  },
  {
    name: 'GET /api/admin/connector-catalogs/:id/audit',
    url: `/api/admin/connector-catalogs/${CATALOG}/audit`,
  },
  // AECI-739 — the §5.2 claim detail. ONE read; `PATCH …/:id/notes` is not here
  // at all, for the same reason the vendor DELETE and the AECI-720 PATCH are
  // not: this file is `get()`-shaped, and a write belongs with the rest of its
  // write semantics (`admin-claims.spec.ts`).
  { name: 'GET /api/admin/claims/:id', url: `/api/admin/claims/${CLAIM}` },
  // AECI-1276 — the claim's audit trail on the same page. A read.
  { name: 'GET /api/admin/claims/:id/audit', url: `/api/admin/claims/${CLAIM}/audit` },
  // AECI-653 — the global audit-log viewer. A read. Unfiltered is a valid query.
  { name: 'GET /api/admin/audit', url: '/api/admin/audit' },
  // AECI-946 — the §5.11 re-index worklist. ONE read; the Done button's DELETE
  // is not here, for the same reason as the vendor DELETE and the AECI-720
  // PATCH above: this file is `get()`-shaped, and a write belongs with the rest
  // of its write semantics (`admin-reindex.spec.ts`, which runs the same deny
  // matrix against both verbs).
  { name: 'GET /api/admin/reindex', url: '/api/admin/reindex' },
  // AECI-1188 — the §5.11 submission history. A read, with all four filters set so
  // a 401/403 can only come from the gate.
  {
    name: 'GET /api/admin/reindex/submissions',
    url: `/api/admin/reindex/submissions?vendorId=${VENDOR}&channel=indexnow&outcome=accepted&from=2026-10-01&to=2026-10-04`,
  },
  // AECI-1008 — the §5.12 contest queue. ONE read; the decision PATCH is not
  // here, for the same reason as the reindex DELETE: this file is `get()`-shaped,
  // and `admin-contests.spec.ts` runs the same deny matrix against both verbs.
  { name: 'GET /api/admin/contests', url: '/api/admin/contests' },
  // AECI-1177 — the §5.13 vendor review-reply queue. ONE read; the decision PATCH
  // is not here, for the same reason as the contest PATCH: this file is
  // `get()`-shaped, and `admin-review-responses.spec.ts` runs the same deny matrix
  // against both verbs.
  { name: 'GET /api/admin/review-responses', url: '/api/admin/review-responses' },
  // AECI-1223 — the §5.14 email screen. Two GETs here; the POST address search is
  // a read too, but this file is `get()`-shaped, so `admin-email.spec.ts` runs the
  // same deny matrix against it.
  { name: 'GET /api/admin/email/summary', url: '/api/admin/email/summary' },
  { name: 'GET /api/admin/email/sends', url: '/api/admin/email/sends' },
  // AECI-1638 — the §5.22b litigation holds. ONE read; place and release are covered by
  // `admin-litigation-holds.registration.spec.ts` with the rest of their write semantics.
  { name: 'GET /api/admin/litigation-holds', url: '/api/admin/litigation-holds' },
  // AECI-818 — the §5.24 search console, Panels 1 and 2. Two reads.
  { name: 'GET /api/admin/seo/queue', url: '/api/admin/seo/queue' },
  { name: 'GET /api/admin/seo/trend', url: '/api/admin/seo/trend' },
  // AECI-823 — Panel 3, the funnel. One read.
  { name: 'GET /api/admin/seo/funnel', url: '/api/admin/seo/funnel' },
] as const;

let jwks: TestJwks;
beforeAll(async () => {
  jwks = await makeTestJwks();
});
const tokenFor = (sub: string) => jwks.mintToken({ sub, supabaseUrl: SUPABASE_URL });

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db
    .insert(vendors)
    .values({ id: VENDOR, slug: 'authz-matrix-vendor', companyName: 'Authz Matrix Vendor' });
  await t.db.insert(products).values({
    id: CONNECTOR_PRODUCT,
    slug: 'authz-matrix-connector',
    name: 'Authz Matrix Connector',
  });
  await t.db
    .insert(connectorCatalogs)
    .values({ id: CATALOG, connectorProductId: CONNECTOR_PRODUCT });
  await t.db.insert(vendorRequests).values({
    id: CLAIM,
    kind: 'claim',
    targetType: 'vendor',
    targetId: VENDOR,
    submitterEmail: 'authz-matrix@vendor.test',
    body: 'Authz matrix claim.',
  });
  await t.db.insert(profiles).values([
    { id: REVIEWER, role: 'reviewer' },
    { id: ADMIN, role: 'admin' },
    { id: ADMIN_BANNED, role: 'admin', bannedAt: '2026-06-02T00:00:00.000Z', banReason: 'x' },
  ]);
});
afterEach(() => t.dispose());

function makeApp() {
  const guard = { getKey: jwks.getKey, dbFor: t.factory };
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  const clock = { now: () => NOW };
  app.get('/api/admin/overview', requireAdmin(guard), createAdminOverviewHandler(t.factory, clock));
  app.get(
    '/api/admin/metrics/timeseries',
    requireAdmin(guard),
    createAdminTimeseriesHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/traffic/breakdown',
    requireAdmin(guard),
    createAdminTrafficBreakdownHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/traffic/ai',
    requireAdmin(guard),
    createAdminAiTrafficHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/page-views',
    requireAdmin(guard),
    createAdminPageViewsHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/catalog/coverage',
    requireAdmin(guard),
    createAdminCatalogCoverageHandler(t.factory, clock),
  );
  app.get('/api/admin/system', requireAdmin(guard), createAdminSystemHandler(t.factory, clock));
  app.get('/api/admin/audience', requireAdmin(guard), createAdminAudienceHandler(t.factory, clock));
  app.get('/api/admin/feedback', requireAdmin(guard), createAdminFeedbackHandler(t.factory, clock));
  app.get(
    '/api/admin/subscribers',
    requireAdmin(guard),
    createAdminSubscribersHandler(t.factory, clock),
  );
  // The vendor reads take no clock; the detail/audit handlers take the email seam
  // second, and its default would reach GoTrue. Stub it — this file is about the
  // gate, not the seam.
  const noEmails = async () => ({
    available: true,
    emails: new Map<string, string>(),
    reason: 'ok' as const,
  });
  app.get('/api/admin/vendors', requireAdmin(guard), createAdminVendorsListHandler(t.factory));
  app.get(
    '/api/admin/vendors/:id',
    requireAdmin(guard),
    createAdminVendorDetailHandler(t.factory, noEmails),
  );
  app.get(
    '/api/admin/vendors/:id/products',
    requireAdmin(guard),
    createAdminVendorProductsHandler(t.factory),
  );
  app.get(
    '/api/admin/vendors/:id/audit',
    requireAdmin(guard),
    createAdminVendorAuditHandler(t.factory, noEmails),
  );
  app.get(
    '/api/admin/vendors/:id/acceptances',
    requireAdmin(guard),
    createAdminVendorAcceptancesHandler(t.factory),
  );
  app.get(
    '/api/admin/vendors/:id/billing',
    requireAdmin(guard),
    createAdminVendorBillingHandler(t.factory, noEmails),
  );
  app.get(
    '/api/admin/vendors/:id/performance',
    requireAdmin(guard),
    createAdminVendorPerformanceHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/vendors/:id/performance/products',
    requireAdmin(guard),
    createAdminVendorPerformanceProductsHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/vendors/:id/performance/pairs',
    requireAdmin(guard),
    createAdminVendorPerformancePairsHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/vendors/:id/performance/search-pages',
    requireAdmin(guard),
    createAdminVendorPerformanceSearchPagesHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/vendors/:id/performance/export',
    requireAdmin(guard),
    createAdminVendorPerformanceExportHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/vendors/:id/performance/composition',
    requireAdmin(guard),
    createAdminVendorPerformanceCompositionHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/license-release-requests',
    requireAdmin(guard),
    createAdminLicenseReleaseRequestsListHandler(t.factory),
  );
  app.get(
    '/api/admin/move-requests',
    requireAdmin(guard),
    createAdminMoveRequestsListHandler(t.factory),
  );
  // AECI-692. Same reasoning as `noEmails`: the record seam's default would
  // reach GoTrue, and `available: true` with an empty map is the "seam up, no
  // account" branch — the cheapest one that still 200s.
  const noRecords = async () => ({
    available: true,
    records: new Map<string, never>(),
    reason: 'ok' as const,
  });
  app.get(
    '/api/admin/users',
    requireAdmin(guard),
    createAdminUsersListHandler(t.factory, noRecords),
  );
  app.get(
    '/api/admin/users/:id',
    requireAdmin(guard),
    createAdminUserDetailHandler(t.factory, noRecords),
  );
  // AECI-693. The trail takes the email seam, so it gets `noEmails` too.
  app.get(
    '/api/admin/users/:id/audit',
    requireAdmin(guard),
    createAdminUserAuditHandler(t.factory, noEmails),
  );
  // AECI-722. The list, stubs and pairs handlers take only the db factory; the
  // detail and audit handlers take the email seam second, so they get `noEmails`
  // for the same reason the vendor reads do.
  app.get(
    '/api/admin/connector-catalogs',
    requireAdmin(guard),
    createAdminConnectorCatalogsListHandler(t.factory),
  );
  app.get(
    '/api/admin/connector-catalogs/:id',
    requireAdmin(guard),
    createAdminConnectorCatalogDetailHandler(t.factory, noEmails),
  );
  app.get(
    '/api/admin/connector-catalogs/:id/stubs',
    requireAdmin(guard),
    createAdminConnectorStubsHandler(t.factory),
  );
  app.get(
    '/api/admin/connector-catalogs/:id/pairs',
    requireAdmin(guard),
    createAdminConnectorPairsHandler(t.factory),
  );
  app.get(
    '/api/admin/connector-catalogs/:id/audit',
    requireAdmin(guard),
    createAdminConnectorAuditHandler(t.factory, noEmails),
  );
  // AECI-739. The claim detail's second argument is the GoTrue `has_auth_account`
  // seam, whose default would reach out; an empty map is the "seam up, no
  // account" branch, which is the cheapest one that still 200s.
  const noAuthAccounts = async () => new Map<string, AuthAccountRef | null>();
  app.get(
    '/api/admin/claims/:id',
    requireAdmin(guard),
    createAdminClaimDetailHandler(t.factory, noAuthAccounts),
  );
  // AECI-1276. The audit read takes the email seam second, like the connector
  // audit, so it gets `noEmails` for the same reason.
  app.get(
    '/api/admin/claims/:id/audit',
    requireAdmin(guard),
    createAdminClaimAuditHandler(t.factory, noEmails),
  );
  // AECI-653. The global audit read takes the email seam second, like the claim
  // audit above, so it gets `noEmails` for the same reason.
  app.get('/api/admin/audit', requireAdmin(guard), createAdminAuditLogHandler(t.factory, noEmails));
  app.get(
    '/api/admin/data-objects',
    requireAdmin(guard),
    createAdminListDataObjectsHandler(t.factory),
  );
  app.get('/api/admin/reindex', requireAdmin(guard), createAdminReindexListHandler(t.factory));
  app.get(
    '/api/admin/reindex/submissions',
    requireAdmin(guard),
    createAdminReindexSubmissionsHandler(t.factory),
  );
  app.get('/api/admin/contests', requireAdmin(guard), createAdminContestsListHandler(t.factory));
  // AECI-1177. The second argument is the author-email seam, whose default would
  // reach GoTrue; an empty map is the cheapest branch that still 200s.
  app.get(
    '/api/admin/review-responses',
    requireAdmin(guard),
    createAdminReviewResponsesListHandler(t.factory, async () => new Map<string, string>()),
  );
  app.get(
    '/api/admin/email/summary',
    requireAdmin(guard),
    createAdminEmailSummaryHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/email/sends',
    requireAdmin(guard),
    createAdminEmailSendsHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/litigation-holds',
    requireAdmin(guard),
    createAdminLitigationHoldsHandler(t.factory, clock),
  );
  app.get(
    '/api/admin/seo/queue',
    requireAdmin(guard),
    createAdminSeoQueueHandler(t.factory, () => clock.now()),
  );
  app.get(
    '/api/admin/seo/trend',
    requireAdmin(guard),
    createAdminSeoTrendHandler(t.factory, () => clock.now()),
  );
  app.get(
    '/api/admin/seo/funnel',
    requireAdmin(guard),
    createAdminSeoFunnelHandler(t.factory, () => clock.now()),
  );
  return app;
}

function get(url: string, token?: string) {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  return makeApp().request(url, { headers }, ENV, fakeExecutionContext());
}

describe.each(ROUTES)('admin-panel deny-matrix — $name', ({ url }) => {
  it('anon (no token) → 401', async () => {
    expect((await get(url)).status).toBe(401);
  });

  it('an authenticated non-admin → 403', async () => {
    expect((await get(url, await tokenFor(REVIEWER))).status).toBe(403);
  });

  it('a banned admin → 403 (the ban precedes the role grant)', async () => {
    expect((await get(url, await tokenFor(ADMIN_BANNED))).status).toBe(403);
  });

  it('an admin → 200', async () => {
    expect((await get(url, await tokenFor(ADMIN))).status).toBe(200);
  });
});
