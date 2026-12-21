/**
 * Admin vendor surface (AECI-652 / `docs/STAGE_2_PAID_TIERS_SPEC.md` §5.6) —
 * Drizzle/D1, behind `requireAdmin()`.
 *
 *   GET    /api/admin/vendors                    — paginated list + name/slug search
 *   GET    /api/admin/vendors/:id                — basics, seats, counts
 *   GET    /api/admin/vendors/:id/products       — the vendor's product roster
 *   GET    /api/admin/vendors/:id/audit          — the `audit_log` viewer
 *   DELETE /api/admin/vendors/:id/seats/:userId  — revoke one seat; body `{ reason }` (AECI-1191)
 *
 * Until this shipped, the only vendor-management surface in the panel was a
 * `/admin/claims` card — so a vendor that never
 * filed a claim had no row to hang it on, and concierge onboarding (where AECi
 * approaches the vendor) was simply unreachable. §5.6 reverses the §11 deferral.
 *
 * ── THREE READS AND ONE REVOKE — NO NEW `vendors.verified` WRITER ─────────────
 * The plan is licenses, written on the Billing tab (`admin-licenses.ts`), whose
 * builders reconcile the mirror (AECI-1375 retired the old entitlement write). The
 * seat revoke here composes
 * `revokeSeatStatements` (`lib/vendor-grant.ts`), a module an ESLint rule and a
 * generated-SQL assertion both prove never names `vendors` at all.
 *
 * The three GETs emit **no `audit_log` row** — reads write nothing
 * (`ADMIN_PANEL_SPEC.md` §9.3, `API_CONTRACTS.md` §6.10; ADR 0022 scopes the
 * §26.1 invariant, but it is a write-side document, so those two are the direct
 * authority). `json()` sets `private, no-store` and `/admin/*` is absent from
 * `ROUTE_CACHE_PATTERNS`, so none of this is cacheable.
 *
 * ── THE AUDIT VIEWER IS THE FIRST READER `audit_log` HAS EVER HAD ────────────
 * The table is written in the same atomic `db.batch` as every domain-state write
 * and is hard-excluded from the retention prune, but before this it was read only
 * for aggregate counts, a notification dedupe, and the AECI-516 freshness cursor.
 * `audit_log_entity_idx` had no reader at all. Two consequences shape the query
 * in {@link auditScopeWhere}: the row shapes are historical (so parse
 * defensively), and the obvious `entity_id = :vendorId` filter misses more than
 * it catches.
 */

import {
  operatorErasedFence,
  operatorErasedSeatError,
  wasOperatorErased,
} from '../lib/profile-provisioning';
import {
  AdminVendorAuditQuerySchema,
  AdminVendorAuditResponseSchema,
  AdminVendorDetailSchema,
  AdminVendorProductsQuerySchema,
  AdminVendorProductsResponseSchema,
  AdminVendorsListQuerySchema,
  AdminVendorsListResponseSchema,
  AdminRevokeSeatSchema,
  AdminReturnRecordsResponseSchema,
  AdminReturnRecordsSchema,
  ApiErrorCode,
  vendorVisibleReasonMetadata,
  ProvisionVendorSeatResponseSchema,
  ProvisionVendorSeatSchema,
  RATING_VISIBILITY_MIN_REVIEWS,
  type AdminAuditRow,
  type AdminVendorAuditResponse,
  type AdminVendorAuditScope,
  type AdminVendorClaimCounts,
  type AdminVendorDetail,
  type AdminListingHideProduct,
  type AdminVendorProductRow,
  type AdminVendorProductsResponse,
  type AdminVendorRow,
  type AdminVendorSeatRow,
  type AdminVendorsListResponse,
  type AdminReturnRecordsResponse,
  type ProvisionVendorSeatResponse,
  type VendorSeatInvite,
  connectorKindFor,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { Context } from 'hono';

import { getDb, type Db } from '../db/client';
import {
  auditLog,
  productProposals,
  productVendors,
  products,
  profiles,
  vendorRequests,
  vendorSeatInvites,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import {
  assertGrantableAccount,
  auditActorType,
  type AuthzVariables,
  type SeatGrantCheckDeps,
} from '../lib/authz';
import {
  loadVendorOwnedAt,
  stampOwnershipStatements,
  VENDOR_ADMIN_ROLE,
} from '../lib/claimed-vendors';
import { dispatchOwnershipSync } from '../lib/ownership-sync';
import { blankLast, textAsc } from '../lib/collation';
import { auditInsert, type BatchStmt, type BatchTuple } from '../lib/audit';
import {
  BILLING_ACCOUNT_ATTEMPTS,
  ensureBillingAccountStatements,
  isBillingAccountRaceError,
  loadBillingAccount,
  type BillingAccountBefore,
} from '../lib/billing-account';
import {
  loadOpenProposalIds,
  openProposalsFor,
  openProposalsUnchangedSentinel,
} from '../lib/product-proposals';
import { aeciOverrideNotificationAudit } from '../lib/aeci-override-notifications';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { loadHideRows, loadVendorProducts, toAdminListingHide } from '../lib/listing-hide';
import { toProductRole, vendorListConfig } from '../lib/drizzle-helpers';
import { resolveAdminVendorOrderBy } from '../lib/sort';
import { likeContains } from '../lib/sql-like';
import { fetchAuthUserEmailsResult, type AuthEmailLookup } from '../lib/supabase-admin';
import {
  CLAIM_AUDIT_SOURCE,
  provisionSeatStatements,
  revokeSeatStatements,
} from '../lib/vendor-grant';
import {
  isSeatsChangedError,
  pendingInviteRaceSentinel,
  CLAIM_END_CAUSES,
  planOwnerSeatLapse,
  planSeatGrantReturn,
  planVendorHandback,
  RECORDS_RETURNED_ACTION,
  seatLossOutcome,
  seatRaceSentinels,
  seatsChangedError,
  vendorBannedFlagsRaceSentinel,
} from '../lib/vendor-handback';
import {
  EMPTY_PRODUCT_ROLES,
  foldProductRoleGroups,
  isPureConnectorVendor,
  productRolesForVendor,
  selectProductRoleGroups,
} from '../lib/vendor-product-roles';
import {
  EMPTY_OWNED_INTEGRATIONS,
  foldOwnedIntegrations,
  selectOwnedIntegrationGroups,
} from '../lib/vendor-owned-integrations';
import { liveInvitesFor, revokeInviteStatements } from '../lib/vendor-seat-invites';
import { resolveClaimantIdentity } from '../lib/claimant-identity';
import { forwardAuditBatch } from '../lib/moderation-forward';
import { submitCount } from '../posthog';
import { NO_TAXONOMY, facetSlugs, loadTaxonomySlugs } from './vendor';
import { loadVendorProductRelations, type VendorProductRelations } from '../lib/product-relations';
import { ownedProductIds, purgeTags, seatsOf, vendorRequestsWhere } from './vendor-shared';
import { liveLicenseCountSql, loadVendorLicenses } from '../lib/license';
import { licensePlanSnapshot } from '@aeci/shared/entitlements';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import { runBatch } from '../db/batch';
import { jsonExtract } from '../db/dialect';

type AdminVendorContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

/** Injected email seam, in the availability-reporting form (AECI-652). The
 *  bare-map `fetchAuthUserEmails` cannot tell "the seam is down" from "this
 *  account has no address", and this surface has to. */
export type FetchAuthEmails = (env: Env, ids: readonly string[]) => Promise<AuthEmailLookup>;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function requiredParam(c: AdminVendorContext, name: string): string {
  const value = c.req.param(name);
  if (!value) {
    throw new ApiError(400, ApiErrorCode.VALIDATION_FAILED, `Missing ${name}`, { field: name });
  }
  return value;
}

function parseQuery<T>(c: AdminVendorContext, schema: { parse: (input: unknown) => T }): T {
  return schema.parse(Object.fromEntries(new URL(c.req.url).searchParams));
}

// ─── GET /api/admin/vendors ──────────────────────────────────────────────────

/**
 * The vendor list.
 *
 * A plain `db.select()` over `vendors`, no join, so it cannot multiply rows.
 *
 * `live_license_count` is `liveLicenseCountSql` (`lib/license.ts`): a correlated
 * count of the vendor's licenses with `ended_at IS NULL`, the same expression the
 * `license_mirror_drift` check reads (AECI-1375 replaced the old entitlement join
 * with it).
 *
 * The per-row product count is `vendorListConfig.extras.productCount` verbatim: a
 * correlated scalar subquery that the public `/api/vendors` already ships on a
 * 100-row page. It qualifies the outer column as `"vendors"."id"` precisely so a
 * subquery's own `id` cannot shadow it, which is why it drops into a plain select
 * unchanged. Its `integrationCount` sibling is deliberately NOT selected here —
 * the list stopped rendering that column, and an unread correlated subquery is a
 * per-row cost for nothing. The count still exists on `/admin/vendors/:id`, and
 * the §13.5 union rule is still pinned on the config itself by
 * `count-lockstep.spec.ts`.
 *
 * **The ORDER BY is `resolveAdminVendorOrderBy`, not the public resolver.** Every
 * column the table renders is sortable, including the two SELECT aliases
 * (`product_count`, `live_license_count`), which SQLite resolves so each count is
 * computed once per row.
 *
 * The `count()` statement shares the `where` because every filter is on `vendors`.
 * The two predicates must stay identical or `total` stops describing `data`.
 * (Sorting by a count is safe under that rule: ORDER BY changes the order of
 * `data`, never its membership.)
 */
/** AECI-2353: the data list and the family, as the admin product row carries them. */
function dataListRow(
  relations: VendorProductRelations | undefined,
): Pick<AdminVendorProductRow, 'data_object_slugs' | 'in_product_family'> {
  return {
    data_object_slugs: [...(relations?.dataObjectSlugs ?? [])].sort(),
    in_product_family: !!relations && (relations.moduleOf !== null || relations.modules.length > 0),
  };
}

export function createAdminVendorsListHandler(
  dbFor: DbFactory = getDb,
): (c: AdminVendorContext) => Promise<Response> {
  return async (c) => {
    const query = parseQuery(c, AdminVendorsListQuerySchema);
    const { db } = dbFor(c.env);

    const search = query.search?.trim();
    const where = and(
      search
        ? or(likeContains(vendors.companyName, search), likeContains(vendors.slug, search))
        : undefined,
      // AECI-1934: "claimed" is record ownership (`owned_at`, ADR 0042), as ruled.
      query.claimed === undefined
        ? undefined
        : query.claimed
          ? isNotNull(vendors.ownedAt)
          : isNull(vendors.ownedAt),
    );

    const [rows, totals] = await runBatch(db, [
      db
        .select({
          id: vendors.id,
          slug: vendors.slug,
          companyName: vendors.companyName,
          verified: vendors.verified,
          updatedAt: vendors.updatedAt,
          ownedAt: vendors.ownedAt,
          productCount: vendorListConfig.extras.productCount,
          // Aliased so `resolveAdminVendorOrderBy` orders by the alias, not a
          // second copy of the subquery.
          liveLicenseCount: liveLicenseCountSql().as('live_license_count'),
        })
        .from(vendors)
        .where(where)
        .orderBy(...resolveAdminVendorOrderBy(query.sort, query.order))
        .limit(query.perPage)
        .offset((query.page - 1) * query.perPage),
      db.select({ value: count() }).from(vendors).where(where),
    ]);

    const body: AdminVendorsListResponse = {
      data: rows.map(
        (row): AdminVendorRow => ({
          id: row.id,
          slug: row.slug,
          company_name: row.companyName,
          verified: row.verified,
          live_license_count: Number(row.liveLicenseCount ?? 0),
          product_count: Number(row.productCount ?? 0),
          updated_at: row.updatedAt,
          owned_at: row.ownedAt,
        }),
      ),
      page: query.page,
      perPage: query.perPage,
      total: totals[0]?.value ?? 0,
    };

    validateResponseInDev(c.env, () => {
      AdminVendorsListResponseSchema.parse(body);
    });
    return json(body);
  };
}

// ─── GET /api/admin/vendors/:id ──────────────────────────────────────────────

const EMPTY_CLAIM_COUNTS: AdminVendorClaimCounts = {
  open: 0,
  in_review: 0,
  resolved: 0,
  rejected: 0,
};

/**
 * The vendor detail.
 *
 * **Two D1 round trips, not seven.** The first is the 404 gate — nothing may be
 * reported about a vendor that does not exist. The second is one `db.batch` of
 * six reads: the batch is the round-trip tool here, not an atomicity one (the
 * same use `GET /api/vendor/updates` documents). It is deliberately NOT a
 * `UNION` — D1 compiles SQLite with `SQLITE_MAX_COMPOUND_SELECT = 5`, which the
 * admin System screen already got bitten by, and a batch has no such ceiling.
 *
 * Claim counts group by status and cover **all four** values the CHECK allows,
 * including `in_review`. Three would give an operator numbers that quietly fail
 * to sum — a bug the `/admin/claims` filter still has.
 */
export function createAdminVendorDetailHandler(
  dbFor: DbFactory = getDb,
  fetchEmails: FetchAuthEmails = fetchAuthUserEmailsResult,
): (c: AdminVendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = requiredParam(c, 'id');
    const { db } = dbFor(c.env);

    const vendor = await db.query.vendors.findFirst({ where: eq(vendors.id, vendorId) });
    if (!vendor) throw notFoundError('vendor', { id: vendorId });

    // LEFT-joined for the invite's sender name: the FK is ON DELETE SET NULL, so
    // an invite outlives the account that sent it and an inner join would drop it.
    const invitedBy = alias(profiles, 'invited_by_profile');
    const now = new Date().toISOString();

    const [
      seatRows,
      inviteRows,
      productRoleGroups,
      integrationCounts,
      evidencedCounts,
      claimRows,
      proposalRows,
    ] = await runBatch(db, [
      db
        .select({
          id: profiles.id,
          displayName: profiles.displayName,
          role: profiles.role,
          workEmailVerified: profiles.workEmailVerified,
          seatOwner: profiles.seatOwner,
          bannedAt: profiles.bannedAt,
          createdAt: profiles.createdAt,
        })
        .from(profiles)
        .where(seatsOf(vendorId))
        // A to Z by the name the roster shows, unnamed seats last, then id
        // (AECI-1243).
        .orderBy(blankLast(profiles.displayName), textAsc(profiles.displayName), asc(profiles.id)),
      // `liveInvitesFor`, not `pendingInvitesFor` plus a hand-rolled expiry term:
      // the latter covers only the two terminal columns, and an invite that merely
      // aged out is still `accepted_at IS NULL AND revoked_at IS NULL`. Showing it
      // as pending would misreport the account's live invitations — and the shared
      // predicate is what stops this read drifting from the vendor portal's, which
      // is the AECI-927 defect.
      db
        .select({
          id: vendorSeatInvites.id,
          email: vendorSeatInvites.email,
          expiresAt: vendorSeatInvites.expiresAt,
          createdAt: vendorSeatInvites.createdAt,
          invitedByName: invitedBy.displayName,
        })
        .from(vendorSeatInvites)
        .leftJoin(invitedBy, eq(invitedBy.id, vendorSeatInvites.invitedById))
        .where(liveInvitesFor(vendorId, now))
        .orderBy(asc(vendorSeatInvites.createdAt), asc(vendorSeatInvites.id)),
      // `product_count` AND the §5.2 role breakdown out of ONE grouped read
      // (AECI-738). Deliberately not a `count()` beside a `GROUP BY`: two
      // statements answering the same question is how `STAGE_1_5_SPEC.md` §13.5
      // items 11/12 got two drifting copies of one operator number. The join
      // cannot undercount the old bare count — `product_vendors.product_id` is
      // `ON DELETE CASCADE` against `products`, so no ownership row is orphaned.
      selectProductRoleGroups(db, productRolesForVendor(vendorId)),
      // The owned-integration counts (AECI-1041 / §5.2 step 1a) — lockstep site
      // 14b. Both delivered-tier tables, live rows only, through the module the
      // claim queue reads too, so the two screens cannot count one vendor
      // differently. An operator opening Agave's vendor page must not read 0 while
      // its product page renders twelve pairs.
      ...selectOwnedIntegrationGroups(db, [vendorId]),
      db
        .select({ status: vendorRequests.status, value: count() })
        .from(vendorRequests)
        .where(
          and(
            eq(vendorRequests.kind, 'claim'),
            vendorRequestsWhere(vendorId, ownedProductIds(db, vendorId)),
          ),
        )
        .groupBy(vendorRequests.status),
      // AECI-1416: the open product proposals the return would discard.
      db.select({ value: count() }).from(productProposals).where(openProposalsFor(vendorId)),
    ]);

    // AECI-1238: the listing hide state. Its own reads, off the batch, because the
    // product list is unbounded and the hide rows key on its result.
    const hideProducts = await loadVendorProducts(db, vendorId);
    const hideRows = await loadHideRows(db, [
      vendor.hiddenHideId,
      ...hideProducts.map((p) => p.hiddenHideId),
    ]);
    const vendorHide = vendor.hiddenHideId ? hideRows.get(vendor.hiddenHideId) : undefined;

    // One bounded GoTrue fan-out, AFTER the batch so it never widens the D1 hop.
    const lookup = await fetchEmails(
      c.env,
      seatRows.map((row) => row.id),
    );

    // One vendor in, so at most one entry out; absent = owns no products, which
    // folds to the zeroed breakdown (unknown, NOT exempt — §8.8(1)).
    const productRoles = foldProductRoleGroups(productRoleGroups).get(vendorId) ?? {
      ...EMPTY_PRODUCT_ROLES,
    };

    const ownedIntegrations = foldOwnedIntegrations(integrationCounts, evidencedCounts).get(
      vendorId,
    ) ?? { ...EMPTY_OWNED_INTEGRATIONS };

    const claimCounts: AdminVendorClaimCounts = { ...EMPTY_CLAIM_COUNTS };
    for (const row of claimRows) {
      if (row.status in claimCounts) {
        claimCounts[row.status as keyof AdminVendorClaimCounts] = row.value;
      }
    }

    const body: AdminVendorDetail = {
      id: vendor.id,
      slug: vendor.slug,
      company_name: vendor.companyName,
      description: vendor.description,
      website: vendor.website,
      headquarters: vendor.headquarters,
      logo_url: vendor.logoUrl,
      verified: vendor.verified,
      promotion_status: vendor.promotionStatus,
      maintained_by: vendor.maintainedBy,
      last_reviewed_at: vendor.lastReviewedAt,
      owned_at: vendor.ownedAt,
      created_at: vendor.createdAt,
      updated_at: vendor.updatedAt,
      seats: seatRows.map(
        (row): AdminVendorSeatRow => ({
          user_id: row.id,
          display_name: row.displayName,
          email: lookup.emails.get(row.id) ?? null,
          role: row.role,
          work_email_verified: row.workEmailVerified,
          banned: row.bannedAt !== null,
          owner: row.seatOwner,
          created_at: row.createdAt,
        }),
      ),
      seat_emails_available: lookup.available,
      pending_invites: inviteRows.map(
        (row): VendorSeatInvite => ({
          id: row.id,
          email: row.email,
          invited_by: row.invitedByName,
          expires_at: row.expiresAt,
          created_at: row.createdAt,
        }),
      ),
      product_count: productRoles.total,
      product_roles: productRoles,
      is_pure_connector_vendor: isPureConnectorVendor(productRoles),
      owned_integrations: ownedIntegrations,
      integration_count: ownedIntegrations.total,
      claim_counts: claimCounts,
      open_proposal_count: proposalRows[0]?.value ?? 0,
      listing_hide: vendor.hiddenAt && vendorHide ? toAdminListingHide(vendorHide) : null,
      listing_hide_products: hideProducts
        .map(
          (product): AdminListingHideProduct => ({
            id: product.id,
            slug: product.slug,
            name: product.name,
            hidden_at: product.hiddenAt,
            hidden_with_vendor: Boolean(
              product.hiddenAt &&
              product.hiddenHideId &&
              hideRows.get(product.hiddenHideId)?.parentId,
            ),
          }),
        )
        .sort((a, b) => compareText(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    };

    validateResponseInDev(c.env, () => {
      AdminVendorDetailSchema.parse(body);
    });
    return json(body);
  };
}

// ─── GET /api/admin/vendors/:id/products ─────────────────────────────────────

/**
 * The vendor's product roster — the Products tab on `/admin/vendors/:id`.
 *
 * One join from `product_vendors` (the ownership edge) onto `products`, ordered
 * by name. It reads EVERY ownership row, not just `is_primary`, for the reason
 * `product_roles` does: §8.8(1) asks what the vendor owns, and a co-owned
 * product is owned. The join cannot multiply rows — `product_vendors` is UNIQUE
 * on (`product_id`, `vendor_id`).
 *
 * Paginated, and a separate endpoint rather than a field on the detail payload,
 * so the entitlement/seat read stays the same size for Autodesk as for a vendor
 * with one product.
 *
 * The 404 gate is the same one the audit viewer carries and for the same reason:
 * an unknown id must not answer with an empty successful page, which reads as
 * "this vendor has no products".
 *
 * No `audit_log` row — reads write nothing (`ADMIN_PANEL_SPEC.md` §9.3).
 */
export function createAdminVendorProductsHandler(
  dbFor: DbFactory = getDb,
): (c: AdminVendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = requiredParam(c, 'id');
    const query = parseQuery(c, AdminVendorProductsQuerySchema);
    const { db } = dbFor(c.env);

    const exists = await db.query.vendors.findFirst({
      columns: { id: true },
      where: eq(vendors.id, vendorId),
    });
    if (!exists) throw notFoundError('vendor', { id: vendorId });

    const where = eq(productVendors.vendorId, vendorId);

    const [rows, totals] = await runBatch(db, [
      db
        .select({
          id: products.id,
          slug: products.slug,
          name: products.name,
          logoUrl: products.logoUrl,
          productRole: products.productRole,
          connectorKind: products.connectorKind,
          syncFrequency: products.syncFrequency,
          syncSupport: products.syncSupport,
          syncSetup: products.syncSetup,
          syncFactsSourceUrl: products.syncFactsSourceUrl,
          syncFactsRecordedAt: products.syncFactsRecordedAt,
          isPrimary: productVendors.isPrimary,
          promotionStatus: products.promotionStatus,
          integrationCount: products.integrationCount,
          reviewCount: products.reviewCount,
          ratingOverallAvg: products.ratingOverallAvg,
          updatedAt: products.updatedAt,
          hiddenAt: products.hiddenAt,
          hiddenHideId: products.hiddenHideId,
        })
        .from(productVendors)
        .innerJoin(products, eq(products.id, productVendors.productId))
        // `name COLLATE NOCASE ASC, id ASC` — names are not unique in this
        // catalogue (two vendors ship a "Connect"), and case-folding (AECI-825)
        // adds case-only collisions to the tie set, so an unstable sort would make
        // a row appear on two pages or neither.
        .orderBy(textAsc(products.name), asc(products.id))
        .where(where)
        .limit(query.perPage)
        .offset((query.page - 1) * query.perPage),
      db.select({ value: count() }).from(productVendors).where(where),
    ]);

    // AECI-1382: the facet correction form pre-ticks the product's current terms. Four
    // reads for the page, from the join tables, never a cached public read.
    const [taxonomy, relations] = await Promise.all([
      loadTaxonomySlugs(
        db,
        rows.map((row) => row.id),
      ),
      // AECI-2353: the data list and the family, for the data list correction form.
      loadVendorProductRelations(
        db,
        rows.map((row) => row.id),
        vendorId,
      ),
    ]);
    // AECI-1238: each hidden product's active hide row.
    const hideRows = await loadHideRows(
      db,
      rows.filter((row) => row.hiddenAt).map((row) => row.hiddenHideId),
    );

    const body: AdminVendorProductsResponse = {
      data: rows.map(
        (row): AdminVendorProductRow => ({
          id: row.id,
          slug: row.slug,
          name: row.name,
          logo_url: row.logoUrl,
          // Fails loud on a value outside the closed enum — the same coercion
          // the public product card uses, so a data defect surfaces identically
          // in the console rather than rendering as if it were understood.
          product_role: toProductRole(row.productRole, row.id),
          // AECI-2036: what the roster's kind control edits.
          connector_kind: connectorKindFor(row.productRole, row.connectorKind),
          // AECI-2046: what the roster's Sync Service facts form edits.
          sync_facts: {
            sync_frequency: row.syncFrequency ?? null,
            sync_support: row.syncSupport ?? null,
            sync_setup: row.syncSetup ?? null,
            source_url: row.syncFactsSourceUrl ?? null,
            recorded_at: row.syncFactsRecordedAt ?? null,
          },
          is_primary: row.isPrimary,
          promotion_status: row.promotionStatus,
          integration_count: row.integrationCount,
          review_count: row.reviewCount,
          // The §5.5 floor, applied here exactly as `toProductListItem` applies
          // it publicly: the console is not an exemption from the rule that a
          // sub-5 average is not shown.
          rating_overall_avg:
            row.reviewCount >= RATING_VISIBILITY_MIN_REVIEWS ? row.ratingOverallAvg : null,
          updated_at: row.updatedAt,
          ...facetSlugs(taxonomy.get(row.id) ?? NO_TAXONOMY),
          ...dataListRow(relations.get(row.id)),
          listing_hide:
            row.hiddenAt && row.hiddenHideId && hideRows.get(row.hiddenHideId)
              ? toAdminListingHide(hideRows.get(row.hiddenHideId)!)
              : null,
        }),
      ),
      page: query.page,
      perPage: query.perPage,
      total: totals[0]?.value ?? 0,
    };

    validateResponseInDev(c.env, () => {
      AdminVendorProductsResponseSchema.parse(body);
    });
    return json(body);
  };
}

// ─── GET /api/admin/vendors/:id/audit ────────────────────────────────────────

/**
 * `entity_type` values whose `entity_id` IS a vendor id.
 *
 * `vendor_entitlement` belongs here and the pairing is not obvious: its
 * `entity_id` is the VENDOR id, never the entitlement row id, precisely so a
 * clear-and-re-grant does not fragment the trail a renewal dispute needs to read
 * (`STAGE_2_PAID_TIERS_SPEC.md` §2.1). That decision is what makes this leg work.
 */
//
// `billing_account` is deliberately NOT here (AECI-1352). Its `entity_id` is the
// ACCOUNT id, so this leg would never match it. Every `billing_account.*` and
// `license.*` row fills the `vendor_id` column instead (`lib/billing-account.ts`,
// `lib/license.ts`), so leg 3 reaches it, with leg 3's seat exclusion: an owner's own
// license assignment belongs to the actor scope, like every other seat write.
const VENDOR_ENTITY_TYPES = ['vendor', 'vendor_entitlement'] as const;

/**
 * Actions whose audit row carries `metadata.vendor_id` but files under some other
 * entity — a request id, an invite id, or a seat's user id.
 *
 * **Legacy since AECI-1192.** New rows name the vendor in the `vendor_id` column and
 * spell the metadata key `vendorId`. This list now serves only rows written before
 * that, which are never rewritten, so it must not shrink.
 *
 * `vendor_claim.seat_revoked` is the one that justifies the whole leg. It files
 * under `entity_type='profile'` with the seat's user id, and by the time anyone
 * reads it that profile no longer has `vendor_id` set — the revoke nulled it. So
 * it is reachable neither by the entity legs nor by the actor scope, and it is
 * exactly the row an operator asking "why did this vendor lose access?" wants.
 *
 * `vendor_seat.provisioned` (AECI-740) is its pair and is listed for the same
 * reason, though for a subtler one: a provisioned seat DOES carry `vendor_id`, so
 * leg 4's roster subquery would reach it — except leg 4 filters on
 * {@link VENDOR_SEAT_PROFILE_ACTIONS}, which is ban/unban only. Without this
 * entry the row that says "this vendor was given access" is the one thing the
 * vendor's own audit tab cannot show, while the revoke beside it renders fine.
 */
const VENDOR_METADATA_ACTIONS = [
  'vendor_claim.granted',
  'vendor_claim.seat_revoked',
  'vendor_seat.provisioned',
  'vendor_seat.invited',
  'vendor_seat.invite_resent',
  'vendor_seat.invite_revoked',
  'vendor_seat.invite_accepted',
  // AECI-724: a connector seat's mapping edit files under its CATALOGUE, so only
  // `metadata.vendor_id` reaches it from the vendor's own tab. An admin edit carries
  // no `vendor_id` and stays on the catalogue's tab alone.
  'connector_mapping.updated',
] as const;

/**
 * Ban/unban actions that file under `entity_type='profile'` with a SEAT's user id.
 *
 * **Legacy since AECI-1192.** `admin-reviewers.ts` now stamps the seat's vendor in
 * the `vendor_id` column on a `vendor_admin` ban or unban, so every new row reaches
 * the tab through leg 3 (the actor is the admin, never a seat, so the seat exclusion
 * does not drop it). This leg serves only rows written before that. Those carry no
 * vendor at all: no column, and metadata of `{ source, reason? }`. They are never
 * rewritten, so this leg must stay.
 *
 * It reaches them via the current seat roster: a ban is a per-seat lock that does
 * NOT null `vendor_id`, so a currently-seated banned profile is still in
 * {@link seatsOf}. Without it the audit tab is silent about an older ban the seat
 * roster is actively showing. A seat banned and LATER revoked drops out of the
 * roster, but its `vendor_claim.seat_revoked` row stays reachable via leg 3. So
 * "lost access" is never lost. Only that older ban's own row is, in that one ordering.
 */
const VENDOR_SEAT_PROFILE_ACTIONS = ['vendor_admin.banned', 'vendor_admin.unbanned'] as const;

/**
 * The `WHERE` for one audit scope.
 *
 * **Entity scope is four OR'd disjuncts, not one**, and each is load-bearing:
 *
 *  1. `entity_type IN (...) AND entity_id = :vendorId` — the obvious one. Serves
 *     `vendor.created/.updated`, `promote.blocked`, and the whole
 *     `vendor_entitlement.*` ledger, off `audit_log_entity_idx`.
 *  2. `entity_type='vendor_request' AND entity_id IN (<the vendor's claims>)` —
 *     because `rejectClaimStatements` builds its metadata with
 *     `claimMetadata(p, {})`, which emits NO `vendor_id` (and `RejectClaimParams`
 *     does not even carry one). Widening that writer would fix only rows written
 *     after the deploy; a subquery over `vendor_requests` is retroactive, and it
 *     reuses `vendorRequestsWhere`, which already handles the vendor-arm /
 *     product-arm split — a product claim's `target_id` is a PRODUCT id, so a
 *     naive `target_type='vendor'` test would miss it.
 *  3. (3a) `vendor_id = :vendorId` (any action but `notification.sent`), and (3b)
 *     the legacy `action IN (...) AND json_extract(metadata,'$.vendor_id') =
 *     :vendorId`. Two top-level OR terms, for
 *     the rows that file under a profile, an invite, a contest or a product. The
 *     column (AECI-1192, `DATABASE_SCHEMA.md` §8.4) is set on every new row about a
 *     vendor; the JSON leg reaches rows written before it. See
 *     {@link VENDOR_METADATA_ACTIONS}. Each half then drops any row whose
 *     `actor_id` is one of the vendor's current seats. The column names the ACTING
 *     vendor on a seat write, so without this the entity scope ("done to this
 *     vendor") would list the vendor's own edits. Those rows are the actor scope's.
 *  4. `action IN ('vendor_admin.banned', ...) AND entity_id IN (<the vendor's
 *     seats>)` — ban/unban rows written BEFORE AECI-1192, which file under
 *     `entity_type='profile'` with the seat's user id and carry no vendor at all.
 *     New ban rows carry the column and arrive via leg 3. See
 *     {@link VENDOR_SEAT_PROFILE_ACTIONS}.
 *
 * **Actor scope is a subquery, not a resolved id list.** `ID_CHUNK` /
 * `SEAT_LOOKUP_CHUNK` exist elsewhere because D1 caps BOUND PARAMETERS per query
 * — not statements — so an id set that SQL can derive belongs in SQL. As a
 * subquery there is no cap to hit, no chunking (which would break a single
 * `ORDER BY … LIMIT/OFFSET` anyway), and no extra round trip. SQLite proves
 * `actor_id IS NOT NULL` from the `IN`, so the partial `audit_log_actor_idx`
 * serves that leg.
 *
 * **Every leg is a flat, top-level OR term (AECI-1484).** SQLite plans an OR of
 * indexable terms as a MULTI-INDEX OR: one index search per leg, then a rowid
 * union. That only works when each OR term is itself an AND of an indexable test
 * plus residual filters. Until AECI-1484 leg 3 was `AND(OR(column leg, JSON
 * leg), OR(seat exclusion))`, a term no single index can serve, so the planner
 * gave up on the whole OR: the page walked `audit_log_created_at_idx` end to end
 * and the `count(*)` did a plain `SCAN audit_log`, twice per load. Leg 3 is now
 * two legs (3a, 3b), each carrying its own copy of the seat exclusion as a
 * residual filter. Do not re-factor the exclusion out of them.
 *
 * Cost note for whoever reads this next: leg 3 walks every row carrying one of
 * those five actions before the JSON test filters it. That scales with
 * claim/seat volume, not with the size of `audit_log` — which matters, because
 * `audit_log` is hard-excluded from the retention prune and only ever grows.
 */
function auditScopeWhere(db: Db, vendorId: string, scope: AdminVendorAuditScope): SQL | undefined {
  // The vendor's current seats. One uncorrelated subquery, shared by legs 3a/3b's seat
  // exclusion, leg 4's roster match and the actor scope, so they cannot drift.
  const seatIds = () => db.select({ id: profiles.id }).from(profiles).where(seatsOf(vendorId));
  const notASeatActor = () => or(isNull(auditLog.actorId), notInArray(auditLog.actorId, seatIds()));

  const entity = or(
    and(inArray(auditLog.entityType, [...VENDOR_ENTITY_TYPES]), eq(auditLog.entityId, vendorId)),
    and(
      eq(auditLog.entityType, 'vendor_request'),
      inArray(
        auditLog.entityId,
        db
          .select({ id: vendorRequests.id })
          .from(vendorRequests)
          .where(vendorRequestsWhere(vendorId, ownedProductIds(db, vendorId))),
      ),
    ),
    // Leg 3 (AECI-1192): the indexed `vendor_id` column, on any action except the
    // `notification.sent` ledger (the vendor's Messages feed, not its history). Rows
    // written before the column carry the vendor only in `metadata.vendor_id`, on the
    // actions listed in VENDOR_METADATA_ACTIONS, and are never rewritten (no backfill,
    // ruling 2026-10-04). The action filter stays on that legacy leg only: it is what
    // keeps the JSON probe from walking the whole table.
    //
    // Seat exclusion (AECI-1192 review): `vendorAuditEntry` stamps the ACTING vendor on
    // every seat write, so without it "done to this vendor" would list the vendor's own
    // edits. A row a current seat wrote belongs to the actor scope. A NULL actor
    // (system, promote, cron) is kept explicitly, because `NULL NOT IN (…)` is NULL.
    //
    // 3a and 3b each carry the exclusion as a residual filter rather than sharing one
    // `AND(OR(3a, 3b), exclusion)`: that nested shape defeats the MULTI-INDEX OR and
    // full-scans `audit_log` (AECI-1484, see the header). `audit_log_vendor_idx` drives
    // 3a and `audit_log_action_idx` drives 3b.
    and(
      eq(auditLog.vendorId, vendorId),
      ne(auditLog.action, NOTIFICATION_SENT_ACTION),
      notASeatActor(),
    ),
    and(
      inArray(auditLog.action, [...VENDOR_METADATA_ACTIONS]),
      sql`${jsonExtract(auditLog.metadata, '$.vendor_id')} = ${vendorId}`,
      notASeatActor(),
    ),
    and(
      inArray(auditLog.action, [...VENDOR_SEAT_PROFILE_ACTIONS]),
      inArray(auditLog.entityId, seatIds()),
    ),
  );

  const actor = inArray(auditLog.actorId, seatIds());

  switch (scope) {
    case 'entity':
      return entity;
    case 'actor':
      return actor;
    default:
      return or(entity, actor);
  }
}

/**
 * The audit viewer.
 *
 * Ordered `created_at DESC, id DESC`. The tiebreaker is not decoration:
 * `created_at` is an ISO-8601 string stamped in JS, and two rows written by one
 * `db.batch` routinely share a millisecond — without a second key the page
 * boundary is unstable and a row can appear twice or not at all. `audit_log.id`
 * is a UUID so it is not chronological, but it is a stable total order, which is
 * all pagination needs.
 *
 * **Renders tolerantly.** These rows outlive the code that wrote them (nothing
 * prunes this table), `before_state`/`after_state` are free-form JSON with no
 * shared contract, and `entity_type` carries no CHECK. So the wire types are
 * `unknown`/`string` and nothing here narrows or validates them — the same
 * discipline `vendor-notifications.ts` applies for the same reason. A shape this
 * code has never seen must render as what it is, not 500 the screen.
 */
export function createAdminVendorAuditHandler(
  dbFor: DbFactory = getDb,
  fetchEmails: FetchAuthEmails = fetchAuthUserEmailsResult,
): (c: AdminVendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = requiredParam(c, 'id');
    const query = parseQuery(c, AdminVendorAuditQuerySchema);
    const { db } = dbFor(c.env);

    // The 404 gate. Without it an unknown id returns an empty, successful page,
    // which reads as "this vendor has no history" rather than "no such vendor".
    const exists = await db.query.vendors.findFirst({
      columns: { id: true },
      where: eq(vendors.id, vendorId),
    });
    if (!exists) throw notFoundError('vendor', { id: vendorId });

    const where = auditScopeWhere(db, vendorId, query.scope);

    const [rows, totals] = await runBatch(db, [
      db
        .select({
          id: auditLog.id,
          action: auditLog.action,
          actorId: auditLog.actorId,
          actorType: auditLog.actorType,
          entityType: auditLog.entityType,
          entityId: auditLog.entityId,
          beforeState: auditLog.beforeState,
          afterState: auditLog.afterState,
          createdAt: auditLog.createdAt,
        })
        .from(auditLog)
        .where(where)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(query.perPage)
        .offset((query.page - 1) * query.perPage),
      db.select({ value: count() }).from(auditLog).where(where),
    ]);

    // Actor hydration is scoped to THIS PAGE's actors, so the id list is bounded
    // by `perPage` (≤ 100) rather than by how much history the vendor has.
    const actorIds = [
      ...new Set(rows.map((row) => row.actorId).filter((id): id is string => !!id)),
    ];
    const [actorRows, lookup] = await Promise.all([
      actorIds.length === 0
        ? Promise.resolve([] as { id: string; displayName: string | null }[])
        : db
            .select({ id: profiles.id, displayName: profiles.displayName })
            .from(profiles)
            .where(inArray(profiles.id, actorIds)),
      fetchEmails(c.env, actorIds),
    ]);
    const namesById = new Map(actorRows.map((row) => [row.id, row.displayName]));

    const body: AdminVendorAuditResponse = {
      data: rows.map(
        (row): AdminAuditRow => ({
          id: row.id,
          action: row.action,
          // A `system`/`workflow` row (cron, the promote Workflow) has no actor
          // id at all — `null` here means "not a person", not "person unknown".
          actor: row.actorId
            ? {
                id: row.actorId,
                display_name: namesById.get(row.actorId) ?? null,
                email: lookup.emails.get(row.actorId) ?? null,
              }
            : null,
          actor_type: row.actorType,
          entity_type: row.entityType,
          entity_id: row.entityId,
          created_at: row.createdAt,
          before_state: row.beforeState ?? null,
          after_state: row.afterState ?? null,
        }),
      ),
      page: query.page,
      perPage: query.perPage,
      total: totals[0]?.value ?? 0,
      actor_emails_available: lookup.available,
    };

    validateResponseInDev(c.env, () => {
      AdminVendorAuditResponseSchema.parse(body);
    });
    return json(body);
  };
}

// ─── DELETE /api/admin/vendors/:id/seats/:userId ─────────────────────────────

/**
 * Revoke one seat, AECi-side.
 *
 * A near-clone of the vendor portal's `DELETE /api/vendor/seats/:userId`
 * (`vendor-seat-invites.ts`) with three deliberate differences:
 *
 *  - **`vendorId` comes from the path**, not a session, and the target profile
 *    read is scoped to it — so a stray seat cannot be un-granted by naming the
 *    wrong vendor.
 *  - **No self-removal guard.** An admin holds no seat; the case cannot arise.
 *  - **No last-owner guard.** The portal refuses to remove the final owner
 *    because a vendor cannot self-rescue from an unadministrable account and
 *    "only an AECi grant can rescue it". The admin IS that rescue, so the guard
 *    would only block the operator who exists to undo it. The UI says so.
 *
 * The revoke composes {@link revokeSeatStatements} unchanged, which means: the
 * `vendor_claim.seat_revoked` row lands in the SAME `db.batch` as the profile
 * write (§26.1), the metadata already carries `vendor_id` (so the audit viewer's
 * leg 3 finds it after the profile's own `vendor_id` is gone), and **no statement
 * names `vendors`** — a revoke deliberately leaves the entitlement, the mirror
 * and the badge alone. Clearing an entitlement and revoking a seat are
 * orthogonal actions (§5.2) and this endpoint is only the second one.
 *
 * **The last seat freezes the record, it does not hand it back (AECI-1415, ADR
 * 0042).** When no unbanned seat remains (none at all, or only banned ones),
 * `planOwnerSeatLapse` joins the batch and moves the vendor's open owner contests
 * to AECi, stamped, so a later seat gets them back. Ownership (`vendors.owned_at`),
 * `maintained_by` and every `claimed_at` stay, so promote keeps refusing the
 * records. Only `POST /api/admin/vendors/:id/return-to-aeci` hands records back.
 * The lapse is `lib/vendor-handback.ts` and rides the revoke's batch (§26.1). Since
 * AECI-1618 it also ends the claim, so the listing reads Unclaimed at once and its pages
 * are purged after commit. A revoke that leaves an unbanned seat changes nothing beyond
 * the profile.
 */
export function createAdminRevokeSeatHandler(
  dbFor: DbFactory = getDb,
): (c: AdminVendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = requiredParam(c, 'id');
    const targetId = requiredParam(c, 'userId');
    const auth = c.get('auth');
    const { db } = writeDb(c, dbFor);

    // AECI-1191: the reason is required and rides the `vendor_claim.seat_revoked`
    // audit row. Parsed before any read, so a missing one writes nothing.
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
    }
    const { reason, internalNote } = AdminRevokeSeatSchema.parse(raw);

    const vendor = await db.query.vendors.findFirst({
      columns: { id: true },
      where: eq(vendors.id, vendorId),
    });
    if (!vendor) throw notFoundError('vendor', { id: vendorId });

    // The plan snapshot (AECI-1193) rides the same wave as the seat read.
    const [target, vendorLicenses] = await Promise.all([
      db.query.profiles.findFirst({
        columns: { id: true, role: true, vendorId: true, displayName: true },
        where: and(eq(profiles.id, targetId), seatsOf(vendorId)),
      }),
      loadVendorLicenses(db, vendorId),
    ]);
    if (!target) throw notFoundError('profile', { id: targetId });

    const now = new Date().toISOString();
    const actor = { actorId: auth.userId, actorType: auditActorType(auth) };
    const vendorPlan = licensePlanSnapshot(vendorLicenses, now);
    const batch = revokeSeatStatements(db, {
      userId: targetId,
      vendorId,
      vendorPlan,
      ...actor,
      now,
      profileBefore: { role: target.role, vendorId: target.vendorId },
      reason,
      internalNote,
    });

    // AECI-989, reworked by AECI-1415: what the vendor is left with decides what
    // else rides this batch. No unbanned seat left (none at all, or only banned
    // ones) moves the owner's open contests to AECi's queue, stamped, until a seat
    // returns. Seat loss never hands records back (ruled 2026-10-19, ADR 0042).
    const outcome = await seatLossOutcome(db, vendorId, targetId);
    // The plan read above rides the lapse rows too: `sealed()` does not re-read it.
    const lapseParams = {
      vendorId,
      ...actor,
      now,
      source: CLAIM_AUDIT_SOURCE,
      vendorPlan,
      claimEndCause: CLAIM_END_CAUSES.seatRevoked,
    };
    const follow = outcome === 'none' ? null : await planOwnerSeatLapse(db, lapseParams);

    // AECI-1159: the vendor's remaining seats are told, with the reason, in the same
    // batch. The feed is per vendor, so one row reaches every seat. With no seat left
    // (`vacant`) nobody could read it, so none is written and the audit row is the
    // record. The seat-race sentinels keep that decision true at commit.
    const notice =
      outcome === 'vacant'
        ? null
        : aeciOverrideNotificationAudit('portal-seat-revoked-by-aeci', actor, {
            event: 'seat_revoked',
            vendorId,
            reason,
            seatUserId: targetId,
            seatName: target.displayName ?? null,
          });

    // The profile UPDATE, then the race guards, then everything else: a batch whose
    // plan no longer matches the seats rolls back whole (`seatRaceSentinels`).
    const [profileWrite, ...revokeRest] = batch.stmts;
    try {
      await runBatch(db, [
        profileWrite!,
        ...seatRaceSentinels(db, vendorId, outcome),
        ...revokeRest,
        ...(notice ? [auditInsert(db, notice)] : []),
        ...(follow?.stmts ?? []),
      ] as BatchTuple);
    } catch (error) {
      if (isSeatsChangedError(error)) throw seatsChangedError();
      throw error;
    }
    // ONE batched forward: the lapse adds a row and a transition per contest, so one
    // `fetch` per row would run past the connection limit.
    forwardAuditBatch(
      c,
      [batch.auditEntry, ...(notice ? [notice] : []), ...(follow?.audits ?? [])],
      follow?.transitions ?? [],
    );
    if (follow?.purgeTags.length) {
      c.executionCtx.waitUntil(purgeTags(c, follow.purgeTags, 'moderation'));
    }

    return new Response(null, { status: 204 });
  };
}

// ─── POST /api/admin/vendors/:id/return-to-aeci ──────────────────────────────

/**
 * "Return records to AECi" (AECI-1415, ADR 0042, `ADMIN_PANEL_SPEC.md` §5.7). The
 * ONE way ownership moves back to AECi. It exists for a mistaken claim approval and
 * nothing else: seat loss and license lapse never move ownership (ruled 2026-10-19
 * on AECI-1341, Q1).
 *
 * **Refused while the vendor holds any `vendor_admin` seat, banned or not**
 * (`409 VENDOR_HAS_SEATS`). The admin revokes every seat first. A banned seat counts
 * because an unban would otherwise hand an editing seat back on a record AECi owns.
 * A vendor AECi already owns answers `409 VENDOR_NOT_OWNED`.
 *
 * ONE batch, in this order:
 *  1. `vendors.owned_at = NULL`, guarded on `owned_at IS NOT NULL`;
 *  2. `seatRaceSentinels(…, 'vacant')`: the first aborts when (1) matched nothing (a
 *     double-click), the second when a seat appeared after the read. Both answer
 *     `409 VENDOR_SEATS_CHANGED`;
 *  3. a revoke of every live seat invite, one `vendor_seat.invite_revoked` row each,
 *     then `pendingInviteRaceSentinel`. An invite left alive would mint a seat on an
 *     AECi record;
 *  4. `planVendorHandback`: the markers back to `'aeci'`, the live claimed
 *     integrations and pairs un-claimed, the open owner contests to AECi;
 *  5. the vendor's OPEN product proposals deleted (AECI-1416, ruled 2026-10-19), behind
 *     `openProposalsUnchangedSentinel`, so a proposal stored after the read cannot be
 *     deleted unrecorded (`409 VENDOR_PROPOSALS_CHANGED`). Decided proposals stay;
 *  6. the `vendor.records_returned` audit row with the reason, the counts and the
 *     discarded proposal ids.
 *
 * Post-commit: one batched audit forward and the purge of every page whose marker
 * flipped, and the ownership message to the review app (AECI-1418, `owner: 'aeci'`).
 * The response lists what was handed back.
 */
export function createReturnRecordsHandler(
  dbFor: DbFactory = getDb,
): (c: AdminVendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = requiredParam(c, 'id');
    const auth = c.get('auth');
    const { db } = writeDb(c, dbFor);

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
    }
    const { reason, internalNote } = AdminReturnRecordsSchema.parse(raw);

    const vendor = await db.query.vendors.findFirst({
      columns: { id: true, ownedAt: true },
      where: eq(vendors.id, vendorId),
    });
    if (!vendor) throw notFoundError('vendor', { id: vendorId });
    if (vendor.ownedAt === null) {
      throw new ApiError(
        409,
        ApiErrorCode.VENDOR_NOT_OWNED,
        "This vendor's records are already AECi's. Nothing was changed.",
      );
    }

    const now = new Date().toISOString();
    const [seat, vendorLicenses, liveInviteRows, openProposalIds] = await Promise.all([
      db.query.profiles.findFirst({ columns: { id: true }, where: seatsOf(vendorId) }),
      loadVendorLicenses(db, vendorId),
      db
        .select({ id: vendorSeatInvites.id, email: vendorSeatInvites.email })
        .from(vendorSeatInvites)
        .where(liveInvitesFor(vendorId, now)),
      loadOpenProposalIds(db, vendorId),
    ]);
    if (seat) {
      throw new ApiError(
        409,
        ApiErrorCode.VENDOR_HAS_SEATS,
        'This vendor still has a seat. Revoke every seat, banned ones included, then return the records.',
      );
    }

    const actor = { actorId: auth.userId, actorType: auditActorType(auth) };
    const vendorPlan = licensePlanSnapshot(vendorLicenses, now);
    const handback = await planVendorHandback(db, {
      vendorId,
      ...actor,
      now,
      source: CLAIM_AUDIT_SOURCE,
      vendorPlan,
    });

    const inviteRevokes = liveInviteRows.map((invite) =>
      revokeInviteStatements(db, {
        vendorPlan,
        inviteId: invite.id,
        vendorId,
        email: invite.email,
        ...actor,
        now,
        source: CLAIM_AUDIT_SOURCE,
        extraMetadata: { reason: 'records-returned-to-aeci' },
      }),
    );

    const { returned } = handback;
    const auditEntry: AuditLogEntry = {
      ...actor,
      action: RECORDS_RETURNED_ACTION,
      vendorId,
      vendorPlan,
      entityType: 'vendor',
      entityId: vendorId,
      beforeState: { owned_at: vendor.ownedAt },
      afterState: { owned_at: null },
      metadata: {
        source: CLAIM_AUDIT_SOURCE,
        vendorId,
        ...vendorVisibleReasonMetadata({ reason, internalNote }),
        product_count: returned.productIds.length,
        integration_count: returned.integrationIds.length,
        evidenced_pair_count: returned.evidencedPairIds.length,
        contests_rerouted: returned.contestsRerouted,
        invites_revoked: liveInviteRows.length,
        proposals_discarded: openProposalIds.length,
        discarded_proposal_ids: openProposalIds,
      },
    };

    try {
      await runBatch(db, [
        db
          .update(vendors)
          .set({ ownedAt: null })
          .where(and(eq(vendors.id, vendorId), isNotNull(vendors.ownedAt))),
        ...seatRaceSentinels(db, vendorId, 'vacant'),
        ...inviteRevokes.flatMap((r) => r.stmts),
        pendingInviteRaceSentinel(db, vendorId, now),
        ...handback.stmts,
        // AECI-1416: the open proposals go with the ownership. Decided ones stay.
        openProposalsUnchangedSentinel(db, vendorId, openProposalIds.length),
        db.delete(productProposals).where(openProposalsFor(vendorId)),
        auditInsert(db, auditEntry),
      ] as BatchTuple);
    } catch (error) {
      if (isSeatsChangedError(error)) {
        // Every sentinel here raises the same error, so re-read the one that is not
        // about seats. The batch rolled back, so the open set is what it is now.
        const current = await loadOpenProposalIds(db, vendorId);
        if (current.join() !== openProposalIds.join()) {
          throw new ApiError(
            409,
            ApiErrorCode.VENDOR_PROPOSALS_CHANGED,
            'A new product proposal for this vendor arrived while the request ran, so nothing was saved. Reload and try again.',
          );
        }
        throw seatsChangedError();
      }
      throw error;
    }

    forwardAuditBatch(
      c,
      [auditEntry, ...inviteRevokes.map((r) => r.auditEntry), ...handback.audits],
      handback.transitions,
    );
    // AECI-1418: the review app learns the records are AECi's again.
    dispatchOwnershipSync(c, vendorId, 'records_returned');
    if (handback.purgeTags.length) {
      c.executionCtx.waitUntil(purgeTags(c, handback.purgeTags, 'moderation'));
    }

    const body: AdminReturnRecordsResponse = {
      vendor_id: vendorId,
      owned_at: null,
      product_ids: returned.productIds,
      integration_ids: returned.integrationIds,
      evidenced_pair_ids: returned.evidencedPairIds,
      contests_rerouted: returned.contestsRerouted,
      discarded_proposal_ids: openProposalIds,
    };
    validateResponseInDev(c.env, () => AdminReturnRecordsResponseSchema.parse(body));
    return json(body);
  };
}

// ─── POST /api/admin/vendors/:id/seats ───────────────────────────────────────

/**
 * `aeci.vendor_seat.provision` — one count per attempt, tagged by outcome.
 * Emitted on EVERY branch including the refusals, so the series answers "how
 * often is a seat blocked by an account that already belongs elsewhere?" and
 * "how often is the identity seam down when an operator needs it?" as well as
 * "when was this vendor given access?".
 */
function emitSeatProvision(
  c: AdminVendorContext,
  outcome: 'ok' | 'noop' | 'conflict' | 'unavailable' | 'not_found' | 'login_unverified',
): void {
  submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.vendor_seat.provision', 1, [
    `outcome:${outcome}`,
  ]);
}

/**
 * Provision one catalogue-maintenance seat — the only route that writes
 * `profiles.role = 'vendor_admin'` STANDALONE, with no claim and no invite behind
 * it (AECI-740 / `STAGE_2_SPEC.md` §8.9(3)). The role itself has two other
 * writers, both reached through a route: `approveClaim`
 * (`PATCH /api/admin/claims/:id`) via `grantSeatStatements`, and the invite
 * redeem (`POST /api/seat-invites/:token/accept`) via `lib/vendor-seat-invites.ts`
 * — which is why `routes/vendor-admin-role-writers.spec.ts` allows exactly two
 * writer modules rather than one.
 *
 * The mirror of {@link createAdminRevokeSeatHandler} directly above, and its
 * shape is deliberately that endpoint's rather than the claim grant's: `vendorId`
 * comes from the path, the write is scoped to it, and the whole thing is two
 * statements in one `db.batch`. Four when the vendor has no billing account yet:
 * the owner seat brings it, with its `billing_account.created` row (AECI-1351).
 *
 * ── THE INVARIANT THIS ENDPOINT EXISTS TO HOLD ───────────────────────────────
 * **It grants no license, so it never turns `vendors.verified` on.**
 * That is not a side effect of the implementation — it is the entire point.
 * §8.9(1) settled that a pure connector vendor is never sold verification and
 * gets a catalogue-maintenance seat instead; §8.9(2) proved every path to a seat
 * then opened an entitlement on the way, which is why
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §5.2 had to tell operators not to press Grant.
 * This handler therefore **must never use a license writer** (`grantLicensesStatements`
 * and its siblings in `lib/license.ts`; the entitlement activator until AECI-1358
 * deleted it), and `routes/vendor-admin-role-writers.spec.ts` asserts that at the
 * source level — behaviour cannot test for the absence of a
 * coupling that does not exist yet.
 *
 * ── IT WARNS, IT DOES NOT GATE ───────────────────────────────────────────────
 * `is_pure_connector_vendor` is computed and recorded but never enforced. Same
 * rule the claim queue's Grant/Reject buttons follow (§5.2 step 1, AECI-738):
 * `product_role` is curated upstream in the review app, so a mis-roled record
 * would hard-block a legitimate operator, and §5.2 is an operator procedure
 * rather than an API rule. Turning it into a gate is a separate decision.
 *
 * ── NO EMAIL ─────────────────────────────────────────────────────────────────
 * Unlike the claim grant, nothing is sent. AECI-528's templates are claim-shaped
 * ("Your claim for {name} was approved"), so firing one here would assert a claim
 * decision that did not happen — and §5.2 step 4 already has the operator in an
 * out-of-band conversation with this person, which is where the handover belongs.
 *
 * **No cache purge**, matching the revoke: nothing this writes is rendered on a
 * cacheable page. **No `workflow_instances` row** — a seat is not a claim
 * transition, and that CHECK is closed.
 */
export function createProvisionSeatHandler(
  dbFor: DbFactory = getDb,
  resolveIdentity: typeof resolveClaimantIdentity = resolveClaimantIdentity,
  grantCheck: SeatGrantCheckDeps = {},
): (c: AdminVendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = requiredParam(c, 'id');
    const auth = c.get('auth');
    const { db } = writeDb(c, dbFor);

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
    }
    const payload = ProvisionVendorSeatSchema.parse(raw);

    const vendor = await db.query.vendors.findFirst({
      columns: { id: true, verified: true, companyName: true, ownedAt: true },
      where: eq(vendors.id, vendorId),
    });
    if (!vendor) {
      emitSeatProvision(c, 'not_found');
      throw notFoundError('vendor', { id: vendorId });
    }

    // The §8.8(1) payer test, through the SHARED derivation (AECI-738) so this
    // screen and `/admin/claims` can never describe one vendor differently.
    // Non-nullable here for the same reason the detail payload's copy is: it runs
    // inline, so it either resolves or the whole request fails.
    const productRoleGroups = await selectProductRoleGroups(db, productRolesForVendor(vendorId));
    const productRoles = foldProductRoleGroups(productRoleGroups).get(vendorId) ?? {
      ...EMPTY_PRODUCT_ROLES,
    };
    const pureConnector = isPureConnectorVendor(productRoles);

    // Resolve the address to an auth-user id, provisioning one if none exists —
    // the same seam the claim grant uses, mapped to the same status codes so two
    // admin paths cannot tell different stories about one account.
    const resolution = await resolveIdentity(db, c.env, {
      email: payload.email,
      vendorId,
      provision: true,
    });

    switch (resolution.outcome) {
      case 'conflict':
        emitSeatProvision(c, 'conflict');
        throw new ApiError(
          409,
          ApiErrorCode.GRANT_CONFLICT,
          resolution.reason === 'already_admin'
            ? 'That account is a site admin and cannot be granted a vendor seat.'
            : 'That account is already linked to a different vendor.',
          { details: { reason: resolution.reason } },
        );
      case 'unavailable':
      case 'error':
        emitSeatProvision(c, 'unavailable');
        throw new ApiError(
          503,
          ApiErrorCode.DEPENDENCY_FAILURE,
          'Account lookup is unavailable; the seat cannot be provisioned.',
        );
      case 'not_found':
        // Unreachable: `provision: true` creates rather than reporting absence.
        // Mapped anyway so a future change to the seam cannot fall through the
        // switch into the write path with no user id resolved.
        emitSeatProvision(c, 'unavailable');
        throw new ApiError(
          503,
          ApiErrorCode.DEPENDENCY_FAILURE,
          'Account lookup is unavailable; the seat cannot be provisioned.',
        );
    }

    const { userId, email } = resolution;
    // AECI-2356: the same refusal as the claim grant, for the same reason.
    if (await wasOperatorErased(db, userId)) {
      emitSeatProvision(c, 'conflict');
      throw operatorErasedSeatError();
    }

    // `ClaimantProfileSnapshot` carries `{ id, role, vendorId, bannedAt }` and NOT
    // `seat_owner`, which both the idempotency check and the audit before-state
    // need. Read it here rather than widening the shared snapshot: that type is
    // consumed by `approveClaim`'s conflict path, which has no use for the column.
    const [before, vendorLicenses, billingAccount] = await Promise.all([
      db.query.profiles.findFirst({
        columns: { role: true, vendorId: true, seatOwner: true, bannedAt: true },
        where: eq(profiles.id, userId),
      }),
      // The plan snapshot for the audit row (AECI-1193), from the licenses (AECI-1355).
      loadVendorLicenses(db, vendorId),
      // Whether the owner seat brings the billing account with it (AECI-1351).
      loadBillingAccount(db, vendorId),
    ]);

    const readout = (noop: boolean): ProvisionVendorSeatResponse => ({
      user_id: userId,
      vendor_id: vendorId,
      email,
      identity_outcome: resolution.outcome,
      seat_created: !before,
      seat_owner: true,
      banned: Boolean(before?.bannedAt),
      noop,
      // Not a value this handler computes — a literal the type system pins, so a
      // future edit that opens an entitlement here cannot report the truth and
      // still compile (§8.9(2)).
      entitlement_granted: false,
      // Read back, never written. No statement on this path names `vendors`.
      verified: vendor.verified,
      is_pure_connector_vendor: pureConnector,
      product_roles: productRoles,
    });

    // Idempotency. A seat that ALREADY reads exactly this way is a 200 no-op that
    // writes nothing — the `PATCH /api/admin/claims/:id/notes` rule that a trail
    // of identical states is not a history. `seatOwner` is part of the test on
    // purpose: a colleague who joined by redeeming an invite holds a non-owner
    // seat, and promoting them IS a real change, so that case falls through and
    // writes.
    if (
      before?.role === VENDOR_ADMIN_ROLE &&
      before.vendorId === vendorId &&
      before.seatOwner === true
    ) {
      emitSeatProvision(c, 'noop');
      const body = readout(true);
      validateResponseInDev(c.env, () => ProvisionVendorSeatResponseSchema.parse(body));
      return json(body);
    }

    // AECI-2405: the account must have no sign-in we could not confirm. After the no-op,
    // which writes nothing, and before the batch. A refusal writes only its audit row.
    const grantable = await assertGrantableAccount(
      c,
      userId,
      { db, path: 'admin_provision', vendorId, vendorName: vendor.companyName },
      grantCheck,
    ).catch((error: unknown) => {
      // One provision count per attempt, the refusals included.
      if (error instanceof ApiError) {
        emitSeatProvision(c, error.status === 503 ? 'unavailable' : 'login_unverified');
      }
      throw error;
    });

    const now = new Date().toISOString();
    const vendorPlan = licensePlanSnapshot(vendorLicenses, now);
    // Every statement of the provision, planned against one read of the vendor's
    // billing account and `owned_at`. Called again, with both re-read, when the batch
    // loses the first-account race (AECI-1380).
    const planProvision = async (
      billingAccountBefore: BillingAccountBefore | null,
      ownedAtBefore: string | null,
    ) => {
      const batch = provisionSeatStatements(db, {
        account: grantable,
        vendorId,
        vendorPlan,
        actorId: auth.userId,
        actorType: auditActorType(auth),
        now,
        identityOutcome: resolution.outcome,
        profileBefore: before
          ? {
              role: before.role,
              vendorId: before.vendorId,
              seatOwner: before.seatOwner,
              bannedAt: before.bannedAt,
            }
          : null,
        isPureConnectorVendor: pureConnector,
        ownershipStamped: ownedAtBefore === null,
        reason: payload.reason ?? null,
      });
      // An owner seat brings the vendor's billing account (AECI-1351,
      // `VENDOR_SIGNUP_PROCESS.md` §3 step 2) when it has none. A vendor that already
      // has one gets no statement and no audit row. Nothing here names `vendors`.
      const account = ensureBillingAccountStatements(db, {
        vendorId,
        name: vendor.companyName,
        createdBy: auth.userId,
        actorType: auditActorType(auth),
        existing: billingAccountBefore,
        now,
        vendorPlan,
        source: CLAIM_AUDIT_SOURCE,
      });

      // AECI-989: a new active seat returns the contests a seat lapse moved to AECi.
      const returned = await planSeatGrantReturn(
        db,
        {
          vendorId,
          actorId: auth.userId,
          actorType: auditActorType(auth),
          now,
          source: CLAIM_AUDIT_SOURCE,
          vendorPlan,
        },
        userId,
      );

      const stmts: BatchStmt[] = [
        // AECI-2356: the commit-time half of the operator-erased refusal above. It fires
        // only when an erasure lands between that read and this batch. Like every
        // sentinel it surfaces as the route's race error, and a retry gets the 422.
        operatorErasedFence(db, userId),
        ...batch.stmts,
        // AECI-1415 (ADR 0042): an owner seat makes the vendor owned, as the claim
        // approval does. Guarded on `owned_at IS NULL`: an owned vendor is untouched.
        ...stampOwnershipStatements(db, vendorId, now),
        ...account.stmts,
        ...(returned?.stmts ?? []),
        vendorBannedFlagsRaceSentinel(db, vendorId, userId),
      ];
      return { batch, account, returned, stmts };
    };

    // Every abort here answers `409 VENDOR_SEATS_CHANGED` with nothing written, and
    // the admin's retry re-plans against the new state:
    // - AECI-1374 (E4.5): a last-seat ban that committed after the flag read above
    //   left `vendor-banned` flags the return did not plan to clear.
    //   `vendorBannedFlagsRaceSentinel` goes LAST, after the seat upsert and the
    //   planned clears, and aborts when any such flag is left beside this unbanned seat.
    // One race is re-planned here instead (AECI-1380): another first seat that created
    // the vendor's billing account after the read above. This batch trips
    // `billing_accounts_vendor_key`, rolls back whole, and runs once more against the
    // committed account and the `owned_at` the rival stamped.
    let planned: Awaited<ReturnType<typeof planProvision>>;
    let accountBefore = billingAccount;
    let ownedAtBefore = vendor.ownedAt;
    for (let attempt = 1; ; attempt += 1) {
      planned = await planProvision(accountBefore, ownedAtBefore);
      try {
        await runBatch(db, planned.stmts as BatchTuple);
        break;
      } catch (error) {
        if (attempt < BILLING_ACCOUNT_ATTEMPTS && isBillingAccountRaceError(error)) {
          [accountBefore, ownedAtBefore] = await Promise.all([
            loadBillingAccount(db, vendorId),
            loadVendorOwnedAt(db, vendorId),
          ]);
          continue;
        }
        if (isSeatsChangedError(error)) throw seatsChangedError();
        throw error;
      }
    }
    const { batch, account, returned } = planned;
    emitSeatProvision(c, 'ok');
    // AECI-1418: only a provision that stamped ownership moves it, so only that one
    // tells the review app. A seat on an already-owned vendor changes no record.
    if (ownedAtBefore === null) dispatchOwnershipSync(c, vendorId, 'seat_provisioned');
    // ONE batched forward: the return adds a row and a transition per contest.
    forwardAuditBatch(
      c,
      [batch.auditEntry, account.auditEntry, ...(returned?.audits ?? [])],
      returned?.transitions ?? [],
    );
    // AECI-1618: a first claim or a claim's return repaints the public pages.
    if (returned?.purgeTags.length) {
      c.executionCtx.waitUntil(purgeTags(c, returned.purgeTags, 'moderation'));
    }

    const body = readout(false);
    validateResponseInDev(c.env, () => ProvisionVendorSeatResponseSchema.parse(body));
    return json(body, { status: 201 });
  };
}
