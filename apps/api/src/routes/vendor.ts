import { retainSourcedLogo } from '../lib/brand-asset-removal';
import { assertStoredLogo } from './logos';
/**
 * Vendor portal API (`/api/vendor/*`, AECI-520 / Stage 2) — Drizzle/D1.
 *
 *   GET   /api/vendor/me           — the dashboard payload (vendor + owned
 *                                    products + request status + seat count).
 *   PATCH /api/vendor/profile      — edit the caller's own vendor row.
 *   PATCH /api/vendor/products/:id — edit one product the caller's vendor owns.
 *   GET   /api/vendor/seats        — the seat roster (read-only at launch).
 *
 * Source of truth: `STAGE_2_VENDOR_PORTAL_SPEC.md` §4, `API_CONTRACTS.md` §6.14.
 *
 * ── The scoping invariant ────────────────────────────────────────────────────
 * There is no RLS on app tables (ADR 0016) — the `requireVendor()` guard plus
 * the `vendor_id` filter in every query here IS the authorization. So:
 *
 *   - `vendorId` comes from `c.get('auth')`, never from the request. Nothing in
 *     the `/api/vendor/*` contract even carries a vendor id.
 *   - The one client-supplied id on this surface (`PATCH /products/:id`) is
 *     checked for ownership against the session's vendor BEFORE anything is
 *     read or written, and a miss is a **404, not a 403** — a non-owner must not
 *     learn that the product exists.
 *
 * ── The entitlement gate (AECI-611) ─────────────────────────────────────────
 * `STAGE_2_PAID_TIERS_SPEC.md` §4. Two axes, both enforced here:
 *
 *   - **Route-level**: `requireCapability(c, 'profile.edit')` on the profile
 *     PATCH — a DB-free assertion over the vendor tier `requireVendor()` already
 *     loaded onto the session. 403 `ENTITLEMENT_REQUIRED` (never 402: the wire
 *     contract stays payer-model-agnostic). Since AECI-1214 every seat holds it
 *     (§13.3). The product PATCH has no route-level gate: its fields split across
 *     the Free and Managed capabilities, so it is gated per field only.
 *   - **Field-level**: `assertFieldsEntitled` / `splitPatch` take a tier and
 *     THROW on any provided field whose capability the tier lacks, naming every
 *     denied field. They never silently drop one. On the profile PATCH the tier
 *     is the vendor's; on the product PATCH it is the PRODUCT's own, from its
 *     live license (`productTier`, AECI-1355), so one license on one product
 *     unlocks that product only.
 *
 * **The two GETs are never gated** — see the comment on `createVendorMeHandler`.
 *
 * ── Write mechanics ─────────────────────────────────────────────────────────
 * Every write is one `db.batch([...])` carrying the UPDATE, any taxonomy join
 * rewrite, and its `audit_log` row (the §26.1 invariant — D1 has no interactive
 * transactions). The §26.5 forward and the Cache-Tag purge run post-commit in
 * `waitUntil`.
 *
 * Vendor edits deliberately do NOT trigger an Algolia reindex: they reach search
 * on the nightly watermark sync (≤24h) while SSR refreshes immediately via the
 * purge (`STAGE_2_VENDOR_PORTAL_SPEC.md` §8.2 / `STAGE_2_SPEC.md` §8.3(5)). The
 * dashboard copy must not promise "live in search". The integration owner writes
 * are the exception (AECI-1006 edit, AECI-1010 retire, AECI-1011 create): they sync
 * the records they change by id after commit (`syncOwnerWriteSearch`), because an
 * integration that stays in, or missing from, search for a day misstates a pair.
 *
 * The mechanics above (`sessionVendorId`, `purgeTags`, the audit source, and the
 * `requireOwnedProduct` ownership proof) live in `./vendor-shared.ts` so the
 * version CRUD (AECI-607) and the attestation authoring API (AECI-301) share ONE
 * implementation of each rule rather than three that must be kept in agreement.
 */

import {
  type ConnectorManagedBy,
  type DataObjectListRefusalReason,
  type OwnershipType,
  type VendorEntitlementBlock,
  ListVendorSeatsResponseSchema,
  UpdateVendorProductResponseSchema,
  UpdateVendorProductSchema,
  UpdateVendorProfileResponseSchema,
  UpdateVendorProfileSchema,
  VendorMeResponseSchema,
  type ListVendorSeatsResponse,
  type UpdateVendorProductInput,
  type UpdateVendorProductResponse,
  type UpdateVendorProfileResponse,
  type VendorAccount,
  type VendorListingHidden,
  type VendorMeResponse,
  type VendorProduct,
  type VendorRequestSummary,
  type VendorSeat,
  type ManageableSeatInvite,
  type ProductUsefulness,
  type UsefulnessGroup,
  type HiddenField,
  type LockedField,
  PRODUCT_HIDE_FIELDS,
  VENDOR_HIDE_FIELDS,
  VENDOR_OVERRIDE_FIELDS,
  DATA_OBJECT_LIST_OVERRIDE_FIELD,
  isTaxonomyFacetOverrideField,
  isFieldOverrideField,
  connectorKindFor,
} from '@aeci/shared';
import { type AuditLogEntry } from '@aeci/shared/audit-log';
import {
  PRODUCT_FIELD_CAPABILITIES,
  VENDOR_FIELD_CAPABILITIES,
  capabilitiesFor,
  hasCapability,
  type Capability,
  type EntitlementTier,
  type ProductEditableField,
  type VendorEditableField,
} from '@aeci/shared/entitlements';
import { and, asc, count, desc, eq, inArray } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import { getDb, type Db } from '../db/client';
import {
  productAudiences,
  productCategories,
  productPhases,
  productTrades,
  productVendors,
  products,
  profiles,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
  vendorRequests,
  vendorSeatInvites,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { auditInsert, landedAuditEntries, type BatchStmt, type BatchTuple } from '../lib/audit';
import {
  auditActorType,
  entitlementRequired,
  productPlan,
  productTier,
  requireCapability,
  type AuthenticatedSession,
} from '../lib/authz';
import { loadPendingSeatClaims } from '../lib/claim-owner-routing';
import {
  companyFactProvenanceWrites,
  effectiveOwnershipType,
  publicPrivateFor,
} from '../lib/company-facts';
import { threadsEnabled } from '../lib/claim-threads';
import { blankLast, textAsc } from '../lib/collation';
import {
  PRODUCT_OVERRIDE_COLUMNS,
  VENDOR_OVERRIDE_COLUMNS,
  activeLocksOn,
  fieldLockedError,
  fieldsUnlockedSentinel,
  isSentinelJsonAbort,
  lockRaceRefusal,
  lockedFieldsByEntity,
  screenLockedPatch,
} from '../lib/field-overrides';
import { toUsefulness } from '../lib/drizzle-helpers';
import { productEditStamps } from '../lib/field-captions';
import {
  activeHidesOn,
  changedHideableFields,
  hiddenFieldsByEntity,
  vendorEditHideClears,
} from '../lib/field-hides';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { vendorListingHiddenMap } from '../lib/listing-hide';
import { publicSiteBase } from '../lib/public-urls';
import { resolvePublishedTradeSlugs } from './promote-trade-publication';
import { productEditRecrawl, symmetricDifference, vendorProfileRecrawl } from './vendor-recrawl';
import { fetchAuthUserEmails } from '../lib/supabase-admin';
import { inviteResendState, liveInvitesFor } from '../lib/vendor-seat-invites';
import { connectorCatalogManagedBy } from '../lib/vendor-connector-catalog';
import { taxonomyCountRecomputeStmts } from '../lib/taxonomy-counts';
import {
  dataObjectsReplaceStmts,
  loadVendorProductRelations,
  noProductRelations,
  planDataObjectList,
  sameIdSet,
  vendorRelationsView,
  type VendorProductRelations,
} from '../lib/product-relations';
import { loadDataObjectResolver } from '../lib/data-object-vocabulary';
import { authoredHashesOnSave, logoUploadInsert } from '../lib/vendor-provenance';
import {
  afterVendorWrite,
  AUDIT_SOURCE,
  isMaintenanceTransfer,
  maintenanceTransferColumns,
  parseJsonBody,
  vendorProductRecrawlEnabled,
  vendorRecrawlEnabled,
  requireOwnedProduct,
  seatsOf,
  sessionVendorId,
  vendorRequestsWhere,
  withRecrawlProduct,
  type ProductRow,
  type VendorContext,
  type VendorRow,
  vendorAuditEntry,
} from './vendor-shared';

/** Injected seat-email seam. Default hits the GoTrue Admin API; returns an empty
 *  map (→ `email: null`) when the service-role key is absent. */
export type FetchSeatEmails = (
  env: Env,
  userIds: readonly string[],
) => Promise<Map<string, string>>;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Tags a product edit invalidates.
 *
 * Three groups, and the last two are the ones that are easy to miss — this
 * mirrors `cacheTagsForPromote` (`promote-cache-tags.ts`), which purges the same
 * set for a byte-identical write:
 *
 * 1. `product:{slug}` — the detail page.
 * 2. `index:products` — the `/products` catalog. NOT covered by (1): only the
 *    detail, vendor-detail and pair resolvers push embedded `product:` tags, so
 *    the index's only handle is its own `index:{slug}` tag. Without this the
 *    vendor's edit shows on the detail page instantly and on the catalog they
 *    clicked through from up to 300s later.
 * 3. `category:{slug}` / `audience:{slug}` / `phase:{slug}` for the UNION of the
 *    product's facet membership before and after. The union matters: a browse
 *    page tags each product it lists, so the page the product has just been
 *    ADDED to never carried `product:{slug}` and would otherwise stay stale.
 *    Purging both sides repaints the page it left and the page it joined.
 * 4. `trade:{slug}` for the same before/after union — but ALSO `index:trades`,
 *    `taxonomy`, and `sitemap` whenever the trade set changed at all. Trades are
 *    NOT symmetric with the three facets above and must not be folded into that
 *    loop: the trade facet is **publication-gated** (`TRADE_PUBLISH_MIN_PRODUCTS`
 *    is 1, `STAGE_1_SPEC.md` §5.5a), so a vendor tagging a trade that had no
 *    products flips `/trades/{slug}` from `noindex` to indexable and adds it to
 *    the `/trades` index grid, the taxonomy nav flyout, and `sitemap.xml` —
 *    none of which carry this product's tag. A removal crosses the same floor
 *    downward. Same RULE as `cacheTagsForPromote` (`promote-cache-tags.ts`);
 *    keep them in lockstep. The TRIGGER here is deliberately tighter: promote
 *    cannot cheaply diff (its response echoes only what was set, so it purges
 *    every trade on the product), whereas this handler holds both sides and so
 *    fires only on a real difference. Both purge a superset of what is stale;
 *    this one wastes fewer global purges.
 *
 * `taxonomy` is otherwise NOT emitted: for the three unpublished-gated facets
 * that tag means a change to the term SET, and a vendor can only assign existing
 * terms, never mint one. A trade edit emits it for the different reason above —
 * the nav's trade list is filtered by the publication floor, so it changes
 * without any term being minted.
 *
 * **The crawler notification is no longer excluded (AECI-944).** This comment
 * used to say a vendor edit "repaints the edge but does not ask a crawler to
 * re-fetch; the next promote touching that trade does". That held while the
 * portal was dark. It stops holding once a vendor can change a public page that
 * no promote will touch again for weeks, so the re-crawl buffering now happens
 * for every vendor write — see `vendor-recrawl.ts` for the URL sets and
 * `afterVendorWrite`'s `recrawl` parameter for where they are handed over. The
 * URL derivation and this tag derivation read the same before/after pair on
 * purpose, but since AECI-1130 they deliberately diverge for the three ungated
 * facets. This purge keeps the full union, because a page the product stays on
 * still renders its changed card. The IndexNow list takes only the symmetric
 * difference, because a page whose list of entries did not change is the hub
 * noise Bing refused, and it drops `/products` for the same reason. Purged but
 * not announced is fine. Announced but not purged is the drift to keep out.
 */
export function productEditTags(
  slug: string,
  before: TaxonomySlugs,
  after: TaxonomySlugs,
): string[] {
  const tags = new Set<string>([`product:${slug}`, 'index:products']);
  const facets: ReadonlyArray<[string, keyof TaxonomySlugs]> = [
    ['category', 'categories'],
    ['audience', 'audiences'],
    ['phase', 'phases'],
  ];
  for (const [prefix, bucket] of facets) {
    for (const termSlug of [...before[bucket], ...after[bucket]]) {
      tags.add(`${prefix}:${termSlug}`);
    }
  }

  // Trades: the CHANGED terms purge their own browse pages, and any change at
  // all pulls in the three publication-gated surfaces. Guarded on a real
  // difference rather than on "the caller sent the key", so re-saving an
  // unchanged trade set doesn't purge the sitemap for nothing.
  //
  // Why the symmetric difference is safe where the siblings above take the full
  // union: a trade the product ALREADY carried and still carries has an
  // unchanged membership, and `/trades/{slug}` embeds a `product:{slug}` tag for
  // every product card it draws (`taxonomy-browse.resolver.ts` pushes `ctx.embedded`;
  // the grid page shown since AECI-2056), so `product:{slug}` — always emitted above —
  // already repaints the page that draws it. Only a JOIN or a LEAVE needs the
  // explicit trade tag.
  const touchedTrades = symmetricDifference(before.trades, after.trades);
  for (const termSlug of touchedTrades) tags.add(`trade:${termSlug}`);
  if (touchedTrades.length > 0) {
    tags.add('index:trades');
    tags.add('taxonomy');
    tags.add('sitemap');
  }

  return [...tags];
}

// ─── Row → wire mappers ──────────────────────────────────────────────────────

function toVendorAccount(
  row: VendorRow,
  lockedFields: LockedField[] = [],
  hidden: VendorListingHidden | null = null,
  hiddenFields: HiddenField[] = [],
): VendorAccount {
  return {
    // AECI-1237: the fields AECi locked, so the profile form renders them read-only.
    locked_fields: lockedFields,
    // AECI-1238 (§11d.7): the fields AECi hid from the public page. Still editable.
    hidden_fields: hiddenFields,
    // AECI-1238: the hide banner's state. Never the internal note.
    hidden,
    id: row.id,
    slug: row.slug,
    company_name: row.companyName,
    verified: row.verified,
    description: row.description,
    website: row.website,
    headquarters: row.headquarters,
    founded_year: row.foundedYear,
    ownership_type: effectiveOwnershipType(row),
    parent_company: row.parentCompany,
    company_size: row.companySize as VendorAccount['company_size'],
    funding_stage: row.fundingStage as VendorAccount['funding_stage'],
    contact_email: row.contactEmail,
    phone_number: row.phoneNumber,
    logo_url: row.logoUrl,
    linkedin_url: row.linkedinUrl,
    x_url: row.xUrl,
    facebook_url: row.facebookUrl,
    instagram_url: row.instagramUrl,
    youtube_url: row.youtubeUrl,
    crunchbase_url: row.crunchbaseUrl,
    wiki_url: row.wikiUrl,
    github_org: row.githubOrg,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export type TaxonomySlugs = {
  categories: string[];
  audiences: string[];
  phases: string[];
  trades: string[];
};

/**
 * A plan block, built from the session the guard already loaded (no query).
 *
 *  - `productId: null` → the VENDOR's block: `GET /api/vendor/me` serves it as
 *    `entitlement`. Its tier is `entitlementTier` ("any live license"), the input
 *    of the vendor-level gates, and its term drives the §13.11 pilot-ended banner.
 *  - `productId` set → that PRODUCT's block (AECI-1355, §13.7): every
 *    `VendorProduct.plan`. It reads the product's own license through
 *    `productPlan`, whose tier is the one `requireProductCapability` and the
 *    product PATCH's field gate assert.
 *
 * Either way the block and the 403 a write would get read the same session field,
 * so a screen's enabled state cannot disagree with the gate.
 *
 * `productId` is required, `null` included, so no caller can build a vendor block
 * for a product by forgetting the argument.
 *
 * Every field comes from the session, so the block costs no query. The per-vendor
 * price override it once carried is retired (AECI-1357, `VENDOR_SIGNUP_PROCESS.md`
 * §2 decision 8).
 */
export function entitlementBlock(
  session: AuthenticatedSession,
  productId: string | null,
): VendorEntitlementBlock {
  const plan =
    productId === null
      ? { entitlementTier: session.entitlementTier, entitlement: session.entitlement }
      : productPlan(session, productId);
  return {
    tier: plan.entitlementTier,
    status: plan.entitlement?.status ?? null,
    period_end: plan.entitlement?.periodEnd ?? null,
    ended_at: plan.entitlement?.endedAt ?? null,
    capabilities: [...capabilitiesFor(plan.entitlementTier)],
  };
}

/**
 * `plan` is this product's plan (§13.7): its own license since AECI-1355, built by
 * the caller with `entitlementBlock(session, product.id)`.
 */
/** The four `VendorProduct` relation fields, from the vendor view (AECI-2345). */
function relationFields(view: ReturnType<typeof vendorRelationsView>) {
  return {
    data_object_slugs: view.dataObjectSlugs,
    module_of: view.moduleOf,
    modules: view.modules,
    platform_shared_data_objects: view.platformSharedDataObjects,
  };
}

function toVendorProduct(
  row: ProductRow,
  isPrimary: boolean,
  tax: TaxonomySlugs,
  plan: VendorEntitlementBlock,
  lockedFields: LockedField[] = [],
  hidden: VendorListingHidden | null = null,
  hiddenFields: HiddenField[] = [],
  catalogManagedBy: ReadonlyMap<string, ConnectorManagedBy> = new Map(),
  relations: VendorProductRelations = noProductRelations(),
): VendorProduct {
  return {
    // AECI-1237: as on the vendor, the product fields AECi locked.
    locked_fields: lockedFields,
    // AECI-1238 (§11d.7): as on the vendor, the product fields AECi hid.
    hidden_fields: hiddenFields,
    // AECI-1238: set while the product is hidden from the public site.
    hidden,
    id: row.id,
    slug: row.slug,
    name: row.name,
    is_primary: isPrimary,
    description: row.description,
    summary: row.summary,
    website: row.website,
    tool_integrations_url: row.toolIntegrationsUrl,
    api_docs_url: row.apiDocsUrl,
    logo_url: row.logoUrl,
    // AECI-963. `toUsefulness` degrades a malformed blob to `null` rather than
    // throwing, which is what keeps a pre-existing bad promote payload from
    // 500-ing the vendor's own dashboard.
    usefulness: toUsefulness(row.usefulness),
    category_slugs: tax.categories,
    audience_slugs: tax.audiences,
    phase_slugs: tax.phases,
    trade_slugs: tax.trades,
    // AECI-2345 (`STAGE_1_5_SPEC.md` §14.7, names from §14.9). Through the vendor view,
    // so a hidden related product another vendor owns is never named.
    ...relationFields(vendorRelationsView(relations)),
    product_role: row.productRole,
    // AECI-2036: AECi's classification, read-only here.
    connector_kind: connectorKindFor(row.productRole, row.connectorKind),
    // AECI-2044: the Catalog tab has a catalogue to show. Only then is a connector the
    // §8.9 catalogue seat's product in the portal.
    has_connector_catalog: row.productRole === 'connector' && catalogManagedBy.has(row.id),
    // AECI-2206: who maintains that catalogue. The Catalog tab shows only on `vendor`.
    connector_catalog_managed_by:
      row.productRole === 'connector' ? (catalogManagedBy.get(row.id) ?? null) : null,
    integration_count: row.integrationCount,
    review_count: row.reviewCount,
    updated_at: row.updatedAt,
    plan,
  };
}

/**
 * Read the taxonomy slugs for a set of products in four queries (one per facet)
 * rather than 4×N. Returns a per-product bucket so both the dashboard list and a
 * single-product PATCH response can use it.
 */
export async function loadTaxonomySlugs(
  db: Db,
  productIds: readonly string[],
): Promise<Map<string, TaxonomySlugs>> {
  const buckets = new Map<string, TaxonomySlugs>(
    productIds.map((id) => [id, { categories: [], audiences: [], phases: [], trades: [] }]),
  );
  if (productIds.length === 0) return buckets;

  const [cats, auds, phs, trds] = await Promise.all([
    db
      .select({ productId: productCategories.productId, slug: taxonomyCategories.slug })
      .from(productCategories)
      .innerJoin(taxonomyCategories, eq(productCategories.categoryId, taxonomyCategories.id))
      .where(inArray(productCategories.productId, [...productIds]))
      .orderBy(asc(taxonomyCategories.slug)),
    db
      .select({ productId: productAudiences.productId, slug: taxonomyAudiences.slug })
      .from(productAudiences)
      .innerJoin(taxonomyAudiences, eq(productAudiences.audienceId, taxonomyAudiences.id))
      .where(inArray(productAudiences.productId, [...productIds]))
      .orderBy(asc(taxonomyAudiences.slug)),
    db
      .select({ productId: productPhases.productId, slug: taxonomyPhases.slug })
      .from(productPhases)
      .innerJoin(taxonomyPhases, eq(productPhases.phaseId, taxonomyPhases.id))
      .where(inArray(productPhases.productId, [...productIds]))
      .orderBy(asc(taxonomyPhases.slug)),
    db
      .select({ productId: productTrades.productId, slug: taxonomyTrades.slug })
      .from(productTrades)
      .innerJoin(taxonomyTrades, eq(productTrades.tradeId, taxonomyTrades.id))
      .where(inArray(productTrades.productId, [...productIds]))
      .orderBy(asc(taxonomyTrades.slug)),
  ]);

  for (const row of cats) buckets.get(row.productId)?.categories.push(row.slug);
  for (const row of auds) buckets.get(row.productId)?.audiences.push(row.slug);
  for (const row of phs) buckets.get(row.productId)?.phases.push(row.slug);
  for (const row of trds) buckets.get(row.productId)?.trades.push(row.slug);
  return buckets;
}

/** Empty-set fallback so a product with no taxonomy still maps cleanly. */
export const NO_TAXONOMY: TaxonomySlugs = { categories: [], audiences: [], phases: [], trades: [] };

/**
 * The four taxonomy facets, as data. Exported as {@link PRODUCT_FACETS} for the
 * AECi facet lock (AECI-1382, `admin-field-overrides.ts`), which rewrites the same
 * joins.
 *
 * Each facet has to be handled in four places on a product edit — term
 * resolution, the before/after audit state, and the batch's delete+reinsert.
 * Written out longhand that is sixteen near-identical fragments that must agree
 * about "did the caller send this facet?". Driving them off one table makes the
 * agreement structural instead of remembered — which is what let `trade`
 * (AECI-538, the fourth facet) join as a single entry here.
 *
 * `trade` is uniform in this table on purpose: resolution, audit, and write are
 * identical to its siblings. Where it is NOT uniform is cache invalidation —
 * see `productEditTags`, which handles it separately because the trade facet is
 * publication-gated.
 */
const FACETS = [
  {
    field: 'category_slugs',
    bucket: 'categories',
    terms: taxonomyCategories,
    join: productCategories,
    row: (productId: string, categoryId: string) => ({ productId, categoryId }),
  },
  {
    field: 'audience_slugs',
    bucket: 'audiences',
    terms: taxonomyAudiences,
    join: productAudiences,
    row: (productId: string, audienceId: string) => ({ productId, audienceId }),
  },
  {
    field: 'phase_slugs',
    bucket: 'phases',
    terms: taxonomyPhases,
    join: productPhases,
    row: (productId: string, phaseId: string) => ({ productId, phaseId }),
  },
  {
    field: 'trade_slugs',
    bucket: 'trades',
    terms: taxonomyTrades,
    join: productTrades,
    row: (productId: string, tradeId: string) => ({ productId, tradeId }),
  },
] as const satisfies ReadonlyArray<{
  field: keyof UpdateVendorProductInput & `${string}_slugs`;
  bucket: keyof TaxonomySlugs;
  terms:
    | typeof taxonomyCategories
    | typeof taxonomyAudiences
    | typeof taxonomyPhases
    | typeof taxonomyTrades;
  join:
    | typeof productCategories
    | typeof productAudiences
    | typeof productPhases
    | typeof productTrades;
  row: (productId: string, termId: string) => Record<string, string>;
}>;
export const PRODUCT_FACETS = FACETS;

/** A product's stored facet sets keyed by wire field (AECI-1382): what
 *  `screenLockedPatch` compares a locked facet against, and the admin product row. */
export function facetSlugs(tax: TaxonomySlugs): Record<FacetField, string[]> {
  return {
    category_slugs: [...tax.categories],
    audience_slugs: [...tax.audiences],
    phase_slugs: [...tax.phases],
    trade_slugs: [...tax.trades],
  };
}
type FacetField = (typeof FACETS)[number]['field'];

/** Narrow a Drizzle row to the given property names — the `beforeState` shape. */
function pickColumns(row: object, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, (row as Record<string, unknown>)[key]]));
}

/**
 * Resolve requested term slugs to ids, rejecting any that don't exist.
 *
 * Vendors ASSIGN taxonomy; they don't MINT it (`STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §6 guard-rails). Silently dropping an unknown slug would leave the vendor
 * believing an edit landed, so it is a `VALIDATION_FAILED` keyed to the field.
 */
export async function resolveTermIds(
  db: Db,
  table:
    | typeof taxonomyCategories
    | typeof taxonomyAudiences
    | typeof taxonomyPhases
    | typeof taxonomyTrades,
  slugs: readonly string[],
  field: string,
): Promise<string[]> {
  return (await resolveTerms(db, table, slugs, field)).map((term) => term.id);
}

/** {@link resolveTermIds} with each term's slug and name, for a caller that derives cache
 *  tags from them (the product create, AECI-1424). Same rule: an unknown slug is a 400. */
export async function resolveTerms(
  db: Db,
  table:
    | typeof taxonomyCategories
    | typeof taxonomyAudiences
    | typeof taxonomyPhases
    | typeof taxonomyTrades,
  slugs: readonly string[],
  field: string,
): Promise<Array<{ id: string; slug: string; name: string }>> {
  if (slugs.length === 0) return [];
  const rows = await db
    .select({ id: table.id, slug: table.slug, name: table.name })
    .from(table)
    .where(inArray(table.slug, [...slugs]));

  const bySlug = new Map(rows.map((row) => [row.slug, row]));
  const unknown = slugs.filter((slug) => !bySlug.has(slug));
  if (unknown.length > 0) {
    throw new ApiError(
      400,
      'VALIDATION_FAILED',
      `Unknown taxonomy term(s): ${[...new Set(unknown)].sort().join(', ')}`,
      { field },
    );
  }
  // Dedupe while preserving the caller's order.
  return [...new Set(slugs)].map((slug) => bySlug.get(slug)!);
}

/**
 * Resolve one "how teams use it" facet's groups against an EXISTING taxonomy
 * vocabulary (AECI-963), returning the stored shape.
 *
 * Two properties are copied verbatim from promote's `resolveUsefulnessFacet`
 * (`routes/promote.ts`), because the two writers must agree on what a stored
 * value looks like or a re-promote would silently reshape a vendor's edit:
 *
 * 1. **The taxonomy's canonical `{ slug, name }` is stored**, never the caller's
 *    text. The client sends a slug; the display name comes from the term row.
 * 2. **Two groups resolving to the same term MERGE**, points concatenated in
 *    source order, rather than the later one winning.
 *
 * One property deliberately differs. Promote DROPS an unresolvable group into
 * `skipped[]`, because a bulk push of a whole catalogue must not fail entirely
 * over one stale term. Here the vendor chose the term from a list this API
 * rendered, so an unresolvable slug is a bug or a tampered request, not routine
 * drift — it is a 400 naming the slug, matching `resolveTermIds` above. Silently
 * dropping it would be the worst option available: the form re-seeds its
 * baseline from the response echo, so the vendor would see a group vanish with
 * no error.
 */
async function resolveUsefulnessFacet(
  db: Db,
  table: typeof taxonomyAudiences | typeof taxonomyPhases,
  groups: readonly { slug: string; points: string[] }[],
  field: string,
): Promise<UsefulnessGroup[]> {
  if (groups.length === 0) return [];
  const slugs = groups.map((group) => group.slug);
  const rows = await db
    .select({ slug: table.slug, name: table.name })
    .from(table)
    .where(inArray(table.slug, [...new Set(slugs)]));

  const bySlug = new Map(rows.map((row) => [row.slug, row]));
  const unknown = slugs.filter((slug) => !bySlug.has(slug));
  if (unknown.length > 0) {
    throw new ApiError(
      400,
      'VALIDATION_FAILED',
      `Unknown taxonomy term(s): ${[...new Set(unknown)].sort().join(', ')}`,
      { field },
    );
  }

  const merged = new Map<string, UsefulnessGroup>();
  for (const group of groups) {
    const term = bySlug.get(group.slug) as { slug: string; name: string };
    const existing = merged.get(term.slug);
    if (existing) existing.points.push(...group.points);
    else merged.set(term.slug, { slug: term.slug, name: term.name, points: [...group.points] });
  }
  return [...merged.values()];
}

/**
 * Resolve a whole `usefulness` payload, preserving the tri-state the column
 * carries everywhere else (`routes/promote.ts`, `REVIEW_APP_PROMOTE_API.md`
 * §3.3):
 *
 *   `undefined` → the field was not sent; leave the column alone.
 *   `null`      → clear the section.
 *   object      → the resolved value.
 *
 * The distinction matters here in a way it does not for the scalar columns: an
 * absent `usefulness` must NOT stamp `usefulness_source`, or merely editing a
 * product's website would silently take the field away from the review app.
 */
async function resolveUsefulness(
  db: Db,
  input: UpdateVendorProductInput['usefulness'],
): Promise<ProductUsefulness | null | undefined> {
  if (input === undefined) return undefined;
  if (input === null) return null;
  const [audiences, phases] = await Promise.all([
    resolveUsefulnessFacet(db, taxonomyAudiences, input.audiences, 'usefulness.audiences'),
    resolveUsefulnessFacet(db, taxonomyPhases, input.phases, 'usefulness.phases'),
  ]);
  // `{ audiences: [], phases: [] }` is a non-NULL object that renders as nothing:
  // `toUsefulness` returns it truthy, `product-detail.ts`'s `@if (p.usefulness)`
  // mounts the section, and only the component's own `[hidden]` collapses it. It
  // LOOKS identical and it makes `usefulness !== null` mean the wrong thing for
  // every future reader. Normalise it, so "cleared" has exactly one encoding.
  return audiences.length === 0 && phases.length === 0 ? null : { audiences, phases };
}

/**
 * Wire field → the `vendors`/`products` column it writes AND the capability that
 * unlocks it (AECI-611 / `STAGE_2_PAID_TIERS_SPEC.md` §3.3b).
 *
 * This is the SECOND axis of the allow-list. Restated, because both halves are
 * load-bearing and they are enforced in different places:
 *
 *   - **Zod is the PARSE allow-list.** A field absent from `Update*Schema` is
 *     stripped and can never be written — that is what keeps `verified` and
 *     `promotion_status` AECi-owned.
 *   - **The column map is the ENTITLEMENT allow-list.** A field present in both
 *     is written only if the caller's tier holds its capability.
 *
 * Both must agree. Every field maps to a capability the `verified` tier holds.
 * The capability half is NOT written here: it comes from
 * `VENDOR_FIELD_CAPABILITIES` / `PRODUCT_FIELD_CAPABILITIES` in
 * `@aeci/shared/entitlements` (AECI-1214), so the §13.4 firewall test there
 * checks the same table these routes enforce. Moving a field between plans is
 * a data edit in that table and `TIER_CAPABILITIES`, with no handler change.
 */
type VendorColumnMap = Record<string, { column: string; capability: Capability }>;

/** Join a field → column table to its shared field → capability table. Typed so
 *  a column entry the capability table lacks is a typecheck failure. */
function columnMap<F extends string>(
  columns: Readonly<Record<F, string>>,
  capabilities: Readonly<Record<F, Capability>>,
): VendorColumnMap {
  return Object.fromEntries(
    (Object.keys(columns) as F[]).map((field) => [
      field,
      { column: columns[field], capability: capabilities[field] },
    ]),
  );
}

/**
 * Throw `ENTITLEMENT_REQUIRED` if the body names ANY field the tier cannot edit.
 *
 * A mixed request (some allowed fields, some denied) is refused WHOLE, never
 * half-applied, and the 403 names every denied field so the client can mark all
 * of them at once. `details.capability` is the first denied field's, after a
 * sort, so the body is deterministic. Keys the table does not know are skipped:
 * Zod has already stripped anything that is not a vendor-editable field.
 */
export function assertFieldsEntitled(
  body: Readonly<Record<string, unknown>>,
  capabilityOf: (field: string) => Capability | undefined,
  tier: EntitlementTier,
): void {
  const denied = Object.keys(body)
    .filter((field) => {
      const capability = capabilityOf(field);
      return capability !== undefined && !hasCapability(tier, capability);
    })
    .sort();
  if (denied.length === 0) return;
  throw entitlementRequired(capabilityOf(denied[0] as string) as Capability, tier, denied);
}

/**
 * Split a validated PATCH body into the column patch and the taxonomy patch,
 * enforcing the entitlement axis as it goes.
 *
 * Zod omits absent optional keys from its output, so `Object.entries` yields
 * exactly the fields the caller sent — which is what makes "absent leaves the
 * column alone, explicit `null` clears it" work.
 *
 * **It THROWS on an unentitled field; it must never silently drop one** (§4.2).
 * Dropping is the "silently un-verify a paying vendor" class of bug this
 * codebase has already learned once: `vendor-profile-form.ts` runs a dirty-diff
 * and re-seeds its baseline from the response echo, so a dropped field would
 * make the form settle **clean** on a value that never reached the database —
 * the vendor sees their edit accepted and it simply is not there.
 *
 * Exported for `vendor.entitlement.spec.ts`: this is a security-relevant
 * allow-list, and the field-granular denial is not reachable through the HTTP
 * surface at launch (the binary ladder means `requireCapability` in the handler
 * already 403'd anything an `unclaimed` caller could send). Testing it directly
 * is what proves the second axis is wired rather than merely declared.
 */
export function splitPatch<T extends Record<string, unknown>>(
  body: T,
  map: VendorColumnMap,
  tier: EntitlementTier,
): { columns: Record<string, unknown>; provided: string[] } {
  assertFieldsEntitled(body, (field) => map[field]?.capability, tier);
  const columns: Record<string, unknown> = {};
  const provided: string[] = [];
  for (const [key, value] of Object.entries(body)) {
    const entry = map[key];
    if (entry === undefined) continue; // taxonomy keys, handled separately
    columns[entry.column] = value;
    provided.push(key);
  }
  return { columns, provided };
}

/** AECI-1238: the hides a save left standing, for the response. */
function withoutCleared(
  hides: readonly HiddenField[],
  cleared: readonly { field: string }[],
): HiddenField[] {
  const gone = new Set(cleared.map((hide) => hide.field));
  return hides.filter((hide) => !gone.has(hide.field));
}

// ─── GET /api/vendor/me ──────────────────────────────────────────────────────

export function createVendorMeHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    // NO `requireCapability` here, and there must never be one (§4.3 / R13).
    // `/vendor` is gated by `vendorMeResolver`, which maps 401/403/404 onto a
    // 404 render — so gating this read would 404 the entire dashboard for a
    // vendor whose entitlement lapsed, hiding the renewal notice from exactly
    // the cohort being billed. The block below is the DOWNGRADED readout those
    // vendors need to see. Pinned by `vendor.entitlement.spec.ts`.
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const { db } = dbFor(c.env);

    const vendor = await db.query.vendors.findFirst({ where: eq(vendors.id, vendorId) });
    // A granted seat whose vendor row has since been deleted. 404 rather than
    // 500: there is nothing to show, and the dashboard renders its empty state.
    if (!vendor) throw notFoundError('vendor', { id: vendorId });

    const owned = await db
      .select({ productId: productVendors.productId, isPrimary: productVendors.isPrimary })
      .from(productVendors)
      .where(eq(productVendors.vendorId, vendorId));

    const productIds = owned.map((row) => row.productId);
    const primaryById = new Map(owned.map((row) => [row.productId, row.isPrimary]));

    const [
      productRows,
      taxonomy,
      seatRows,
      callerRows,
      requestRows,
      vendorLocks,
      productLocks,
      vendorHides,
      productHides,
      catalogManagedBy,
      relations,
    ] = await Promise.all([
      productIds.length
        ? db.query.products.findMany({
            where: inArray(products.id, productIds),
            // Case-insensitive (AECI-825); `id` keeps the order total, since
            // NOCASE ties two spellings that differ only in case.
            orderBy: [textAsc(products.name), asc(products.id)],
          })
        : Promise.resolve([]),
      loadTaxonomySlugs(db, productIds),
      // Must use the SAME predicate as `GET /api/vendor/seats`, or the dashboard
      // reports a seat count the roster can't account for — a `reviewer` profile
      // pointing at this vendor is not a seat. Only the count is consumed, so
      // count it in SQL rather than shipping every row back.
      db.select({ value: count() }).from(profiles).where(seatsOf(vendorId)),
      // AECI-1387: the caller's owner bit, for the Billing nav item. The same row
      // `requireSeatOwner()` reads, pinned to this vendor and the seat role.
      db
        .select({ seatOwner: profiles.seatOwner })
        .from(profiles)
        .where(and(eq(profiles.id, session.userId), seatsOf(vendorId)))
        .limit(1),
      // The vendor's own claim/correction requests: those targeting the vendor
      // itself, plus those targeting any product it owns. The predicate is shared
      // with `GET /api/vendor/updates`'s `requests` cursor (AECI-627) — see
      // `vendorRequestsWhere` for why that sharing is load-bearing.
      db.query.vendorRequests.findMany({
        where: vendorRequestsWhere(vendorId, productIds),
        // Newest first, `id` breaking a same-millisecond tie (AECI-1243).
        orderBy: [desc(vendorRequests.createdAt), desc(vendorRequests.id)],
      }),
      // AECI-1237: AECi's field locks, so the forms render those fields read-only.
      // Two reads on the partial unique index; nothing when nothing is locked.
      // A shared product's lock shows its reason only to the holder (AECI-1668).
      lockedFieldsByEntity(db, 'vendor', [vendorId], vendorId),
      lockedFieldsByEntity(db, 'product', productIds, vendorId),
      // AECI-1238 (§11d.7): AECi's value hides, so the forms carry the note. The same
      // two reads on `field_hides_active_key`'s table; nothing when nothing is hidden.
      // A shared product's hide shows its reason only to the holder (§11d.7).
      hiddenFieldsByEntity(db, 'vendor', [vendorId], vendorId),
      hiddenFieldsByEntity(db, 'product', productIds, vendorId),
      // AECI-2044 / AECI-2206: which connector products have a catalogue, and who
      // maintains each, for the Catalog tab and the plan panel.
      connectorCatalogManagedBy(db, vendorId),
      // AECI-2345 (`STAGE_1_5_SPEC.md` §14.7): the data list and the module link, for
      // the Data tab. One batch of three reads.
      loadVendorProductRelations(db, productIds, vendorId),
    ]);

    // AECI-1238: the hide banner. Reads nothing unless something is hidden.
    const hidden = await vendorListingHiddenMap(db, [vendor, ...productRows]);

    // The vendor's block, and each product's own block from its own license
    // (AECI-1355, §13.7). All from the session: no query.
    const body: VendorMeResponse = {
      vendor: toVendorAccount(
        vendor,
        vendorLocks.get(vendorId),
        hidden.get(vendorId) ?? null,
        vendorHides.get(vendorId),
      ),
      products: productRows.map((row) =>
        toVendorProduct(
          row,
          primaryById.get(row.id) ?? false,
          taxonomy.get(row.id) ?? NO_TAXONOMY,
          entitlementBlock(session, row.id),
          productLocks.get(row.id),
          hidden.get(row.id) ?? null,
          productHides.get(row.id),
          catalogManagedBy,
          relations.get(row.id),
        ),
      ),
      requests: requestRows.map(
        (row): VendorRequestSummary => ({
          id: row.id,
          kind: row.kind as VendorRequestSummary['kind'],
          target_type: row.targetType as VendorRequestSummary['target_type'],
          target_id: row.targetId,
          status: row.status as VendorRequestSummary['status'],
          created_at: row.createdAt,
          resolved_at: row.resolvedAt,
        }),
      ),
      // The caller is a seat, so this is ≥ 1 by construction.
      seat_count: Math.max(seatRows[0]?.value ?? 0, 1),
      seat_owner: callerRows[0]?.seatOwner ?? false,
      // Built from the session the guard already loaded — zero extra queries,
      // and the dashboard's readout therefore cannot disagree with the 403 a
      // vendor-level write would get, because both read the same `entitlementTier`.
      entitlement: entitlementBlock(session, null),
      // AECI-1553: the portal learns the switch here, on entry, never from a 404.
      threads_enabled: threadsEnabled(c.env),
    };

    validateResponseInDev(c.env, () => VendorMeResponseSchema.parse(body));
    return json(body);
  };
}

// ─── GET /api/vendor/seats ───────────────────────────────────────────────────

export function createVendorSeatsHandler(
  dbFor: DbFactory = getDb,
  fetchEmails: FetchSeatEmails = fetchAuthUserEmails,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const { db } = dbFor(c.env);

    const rows = await db.query.profiles.findMany({
      columns: {
        id: true,
        displayName: true,
        bannedAt: true,
        createdAt: true,
        seatOwner: true,
      },
      where: seatsOf(vendorId),
      // A to Z by the name the roster shows, unnamed seats last, then id
      // (AECI-1243).
      orderBy: [blankLast(profiles.displayName), textAsc(profiles.displayName), asc(profiles.id)],
    });

    // The pending invites (AECI-664 / §11a), joined to their sender for a display
    // name. `invitedBy` is a LEFT join: the FK is `ON DELETE SET NULL`, so an
    // invite outlives the account that sent it and an inner join would silently
    // drop it from the roster.
    //
    // NOTE the expiry filter is in SQL, not TS: `pendingInvitesFor` covers only
    // the two terminal columns, and an invite that merely aged out is still
    // `accepted_at IS NULL AND revoked_at IS NULL`. Showing it as pending would
    // offer a revoke button for something already dead.
    //
    // AECI-927 moved that filter into the SHARED `liveInvitesFor` predicate. The
    // create route's duplicate probe used the expiry-blind one, so an invite this
    // read hid still tripped that route's 409 — an address the owner could then
    // never invite again and could not see the row blocking them. One predicate
    // for both is what makes the two unable to drift apart again.
    const invitedBy = alias(profiles, 'invited_by_profile');
    const invitesReadAt = new Date().toISOString();
    const inviteRows = await db
      .select({
        id: vendorSeatInvites.id,
        email: vendorSeatInvites.email,
        expiresAt: vendorSeatInvites.expiresAt,
        createdAt: vendorSeatInvites.createdAt,
        lastSentAt: vendorSeatInvites.lastSentAt,
        sendCount: vendorSeatInvites.sendCount,
        invitedByName: invitedBy.displayName,
      })
      .from(vendorSeatInvites)
      .leftJoin(invitedBy, eq(invitedBy.id, vendorSeatInvites.invitedById))
      .where(liveInvitesFor(vendorId, invitesReadAt))
      .orderBy(asc(vendorSeatInvites.createdAt), asc(vendorSeatInvites.id));

    // Degrades to `email: null` when SUPABASE_SERVICE_ROLE_KEY is absent — the
    // roster must stay usable in local dev, never 500.
    const emails = await fetchEmails(
      c.env,
      rows.map((row) => row.id),
    );

    const callerIsOwner = rows.some((row) => row.id === c.get('auth').userId && row.seatOwner);
    const body: ListVendorSeatsResponse = {
      seats: rows.map(
        (row): VendorSeat => ({
          user_id: row.id,
          display_name: row.displayName,
          email: emails.get(row.id) ?? null,
          banned: row.bannedAt !== null,
          created_at: row.createdAt,
          is_self: row.id === c.get('auth').userId,
          owner: row.seatOwner,
        }),
      ),
      pending_invites: inviteRows.map(
        (row): ManageableSeatInvite => ({
          id: row.id,
          email: row.email,
          invited_by: row.invitedByName,
          expires_at: row.expiresAt,
          created_at: row.createdAt,
          last_sent_at: row.lastSentAt,
          // The SAME verdict function the re-send handler re-runs before writing
          // (AECI-927), against the same instant as the query above. Shipped
          // rather than re-derived in the browser for the reason `can_manage_seats`
          // is: a client that re-computed the cooldown and the send cap would hold
          // a second copy of two numbers that are server policy.
          resend_state: inviteResendState(row, invitesReadAt),
        }),
      ),
      // Server-computed from the CALLER's own row, which the roster read already
      // has in hand. Shipped rather than re-derived in the browser so the UI's
      // enabled state and the 403 its write would get cannot disagree — the same
      // reason `GET /api/vendor/me` ships resolved `capabilities` instead of a
      // tier the client re-ladders (`vendor-capabilities.ts`).
      can_manage_seats: callerIsOwner,
      // AECI-1368: the claims routed to this company's owners. Claimant PII, so owner
      // seats only. Every other seat gets `[]`, never the rows.
      pending_claims: callerIsOwner ? await loadPendingSeatClaims(db, vendorId) : [],
    };

    validateResponseInDev(c.env, () => ListVendorSeatsResponseSchema.parse(body));
    return json(body);
  };
}

// ─── PATCH /api/vendor/profile ───────────────────────────────────────────────

/**
 * Wire field → `vendors` column + the capability that unlocks it (see
 * `VendorColumnMap`).
 *
 * Every field is `profile.edit`, which every seat holds since AECI-1214: company
 * details are editable on every plan (§13.1 decision 3). `profile.rich_fields`
 * is declared in the registry and deliberately unused HERE: which fields become
 * "rich" is the open pricing question (§8.2 / §3.1). Moving a field there is a
 * one-word edit in `VENDOR_FIELD_CAPABILITIES`, and must keep the four
 * `listing_tier` inputs Free (§13.4).
 */
export const VENDOR_COLUMN_MAP: VendorColumnMap = columnMap<VendorEditableField>(
  {
    description: 'description',
    website: 'website',
    headquarters: 'headquarters',
    founded_year: 'foundedYear',
    ownership_type: 'ownershipType',
    parent_company: 'parentCompany',
    company_size: 'companySize',
    funding_stage: 'fundingStage',
    contact_email: 'contactEmail',
    phone_number: 'phoneNumber',
    logo_url: 'logoUrl',
    linkedin_url: 'linkedinUrl',
    x_url: 'xUrl',
    facebook_url: 'facebookUrl',
    instagram_url: 'instagramUrl',
    youtube_url: 'youtubeUrl',
    crunchbase_url: 'crunchbaseUrl',
    wiki_url: 'wikiUrl',
    github_org: 'githubOrg',
  },
  VENDOR_FIELD_CAPABILITIES,
);

export function createUpdateVendorProfileHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    // The route-level gate (§3.3a) — DB-free, over the tier the guard already
    // loaded. It runs BEFORE the body is parsed so an unentitled vendor gets a
    // consistent 403 rather than a 400 about a field it could not have written
    // anyway. There is no ownership question on this route (the session names
    // the vendor), so nothing has to settle first. Since AECI-1214 every seat
    // holds `profile.edit` (§13.3), so a seat with no plan passes. The gate stays
    // so a future rung that withholds company details needs no handler edit.
    requireCapability(c, 'profile.edit');
    const sent = await parseJsonBody(c, UpdateVendorProfileSchema);

    const { db } = writeDb(c, dbFor);
    const [before, locks, hides] = await Promise.all([
      db.query.vendors.findFirst({ where: eq(vendors.id, vendorId) }),
      activeLocksOn(db, 'vendor', vendorId, vendorId),
      activeHidesOn(db, 'vendor', vendorId, vendorId),
    ]);
    if (!before) throw notFoundError('vendor', { id: vendorId });

    // AECI-1237 (§11d.5): a field AECi corrected and locked refuses a new value with
    // `409 FIELD_LOCKED_BY_AECI`. Sending the stored value back changes nothing, so it
    // is dropped rather than refused. After the capability gate, before any write.
    const screened = screenLockedPatch(sent, locks, before, VENDOR_OVERRIDE_COLUMNS);
    if (screened.refused.length > 0) throw fieldLockedError(screened.refused);
    const payload = screened.payload;
    if (Object.keys(payload).length === 0) {
      const body: UpdateVendorProfileResponse = {
        vendor: toVendorAccount(
          before,
          locks,
          (await vendorListingHiddenMap(db, [before])).get(vendorId) ?? null,
          hides,
        ),
      };
      validateResponseInDev(c.env, () => UpdateVendorProfileResponseSchema.parse(body));
      return json(body);
    }
    const guarded = Object.keys(payload).filter((field) =>
      (VENDOR_OVERRIDE_FIELDS as readonly string[]).includes(field),
    );
    const lockSentinel = fieldsUnlockedSentinel(db, 'vendor', vendorId, guarded);

    const { columns } = splitPatch(payload, VENDOR_COLUMN_MAP, session.entitlementTier);
    // AECI-1310: `public_private` is derived, so a vendor cannot make the two disagree.
    // It stays in `columns` so the audit row records it.
    if (columns.ownershipType !== undefined) {
      columns.publicPrivate = publicPrivateFor(columns.ownershipType as OwnershipType | null);
    }
    if (payload.logo_url !== undefined) {
      await assertStoredLogo(c.env, payload.logo_url);
      columns.logoSource = 'vendor';
    }
    // `updatedAt` is stamped rather than left to `$onUpdate` so the response can
    // be built from data already in hand (see the product handler). It is kept
    // OUT of `columns` so the audit row records the vendor's edit and not a
    // system column they never touched.
    //
    // The AECI-981 maintenance transfer rides the same slot for the same reason:
    // a vendor save puts the record on the vendor's name and stamps the review
    // date, but the vendor did not "send" those fields and they do not belong in
    // the before/after diff. See `maintenanceTransferColumns` for the rule.
    const now = new Date().toISOString();
    const writeColumns = {
      ...columns,
      updatedAt: now,
      ...maintenanceTransferColumns(now),
      // AECI-1310: a saved fact is the vendor's now, so AECi's source no longer backs it.
      ...companyFactProvenanceWrites(before, columns, now),
    };
    // AECI-1618: a save over a promote-owned logo keeps it, so the removal job can
    // restore it. Decided in the UPDATE, and out of `columns` so the audit row and the
    // response do not carry it.
    const retained =
      payload.logo_url !== undefined
        ? { sourcedLogoUrl: retainSourcedLogo(vendors) }
        : ({} as Record<string, never>);

    // AECI-1238 (§11d.7): a save that CHANGES a hidden field ends its hide, in this
    // batch. A resend of the stored value changes nothing and ends nothing.
    const hideClear = await vendorEditHideClears(db, {
      entityType: 'vendor',
      entityId: vendorId,
      // Only fields the pre-read found hidden, so a save with no hide reads nothing more.
      changedFields: changedHideableFields(
        VENDOR_HIDE_FIELDS.filter((field) => hides.some((h) => h.field === field)),
        VENDOR_HIDE_COLUMNS,
        before,
        columns,
      ),
      actor: { actorId: session.userId, actorType: auditActorType(session) },
      stampEntry: (entry) => vendorAuditEntry(c, entry),
      at: now,
      source: AUDIT_SOURCE,
    });

    const auditEntry: AuditLogEntry = {
      actorId: session.userId,
      actorType: auditActorType(session),
      action: 'vendor.updated',
      entityType: 'vendor',
      entityId: vendorId,
      beforeState: pickColumns(before, Object.keys(columns)),
      afterState: columns,
      // Zod strips unknown keys and omits absent optionals, so the payload's own
      // keys ARE the list of fields the vendor sent.
      //
      // `maintenanceTransfer` marks the save that CHANGED HANDS, not every save
      // by a vendor that already holds the record — a flag on all of them would
      // be useless for finding the ones that mattered (AECI-981).
      metadata: {
        source: AUDIT_SOURCE,
        vendorId,
        fields: Object.keys(payload),
        ...(isMaintenanceTransfer(before) ? { maintenanceTransfer: true } : {}),
      },
    };

    const logoUpload =
      payload.logo_url !== undefined ? logoUploadInsert(db, vendorId, payload.logo_url) : null;
    try {
      const stmts: BatchStmt[] = [
        // AECI-1237: a lock that landed after the read above aborts the save here.
        ...(lockSentinel ? [lockSentinel] : []),
        db
          .update(vendors)
          .set({ ...writeColumns, ...retained })
          .where(eq(vendors.id, vendorId)),
        // AECI-1912: the stored logo goes on the vendor's upload list in the same batch.
        ...(logoUpload ? [logoUpload] : []),
        auditInsert(db, vendorAuditEntry(c, auditEntry)),
        ...hideClear.stmts,
      ];
      await db.batch(stmts as BatchTuple);
    } catch (error) {
      if (!isSentinelJsonAbort(error)) throw error;
      throw (await lockRaceRefusal(db, 'vendor', vendorId, guarded)) ?? error;
    }

    // The batch committed exactly `writeColumns`, so re-reading the row would
    // only cost a round-trip — and could 404 a write that actually succeeded.
    const after = { ...before, ...writeColumns } as VendorRow;

    // `vendor:{slug}` is enough here: a product detail page embeds its vendor and
    // therefore carries this tag (`CACHE_STRATEGY.md` §3 rule 2), so every page
    // showing the vendor repaints.
    const profileBase = vendorRecrawlEnabled(c) ? publicSiteBase(c.env) : null;
    // A hide cleared a moment earlier by an admin wrote no row here: forward what landed.
    const landedClears = hideClear.audits.length
      ? await landedAuditEntries(db, hideClear.audits)
      : [];
    afterVendorWrite(
      c,
      [`vendor:${after.slug}`],
      [auditEntry, ...landedClears],
      // AECI-1184: a company profile edit touches no product, so the cause names none.
      withRecrawlProduct(
        profileBase
          ? vendorProfileRecrawl(profileBase, after.slug, Object.keys(payload))
          : undefined,
        null,
      ),
      db,
    );

    const body: UpdateVendorProfileResponse = {
      vendor: toVendorAccount(
        after,
        locks,
        (await vendorListingHiddenMap(db, [after])).get(vendorId) ?? null,
        withoutCleared(hides, hideClear.hides),
      ),
    };
    validateResponseInDev(c.env, () => UpdateVendorProfileResponseSchema.parse(body));
    return json(body);
  };
}

// ─── PATCH /api/vendor/products/:id ──────────────────────────────────────────

/** Wire field → `products` column + capability (the two-axis write allow-list).
 *  The capabilities come from `PRODUCT_FIELD_CAPABILITIES` (AECI-1214):
 *  description, summary, website and logo are `product.listing.edit` (Free), the two
 *  doc URLs `product.edit` and `usefulness` `product.usefulness.edit` (Managed).
 *  The taxonomy arrays are NOT here — they are join rewrites handled by
 *  `FACETS`, and gated per field in the handler from the same shared table. */
export const PRODUCT_COLUMN_MAP: VendorColumnMap = columnMap<
  Exclude<ProductEditableField, (typeof FACETS)[number]['field'] | 'data_object_slugs'>
>(
  {
    description: 'description',
    summary: 'summary',
    website: 'website',
    tool_integrations_url: 'toolIntegrationsUrl',
    api_docs_url: 'apiDocsUrl',
    logo_url: 'logoUrl',
    usefulness: 'usefulness',
  },
  PRODUCT_FIELD_CAPABILITIES,
);

/** AECI-1238 (§11d.7): wire field → row column key, for the hideable fields a vendor
 *  PATCH writes. Every hideable company and product field is a vendor PATCH column. */
function columnKeys(map: VendorColumnMap): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(map).map(([field, entry]) => [field, entry.column]));
}
const VENDOR_HIDE_COLUMNS = columnKeys(VENDOR_COLUMN_MAP);
const PRODUCT_HIDE_COLUMNS = columnKeys(PRODUCT_COLUMN_MAP);

/** The vendor's data list, checked and resolved before the batch opens (AECI-2345). */
export interface PlannedDataObjectList {
  /** The term ids to store. */
  ids: string[];
  /** Their canonical slugs, sorted, for the audit row. */
  slugs: string[];
  /** Their names, in input order. The AECi correction notice names them (AECI-2353). */
  names: string[];
  /** The stored list before the write: its slugs (display order) and ids. */
  beforeSlugs: string[];
  beforeIds: string[];
}

/** A `400 VALIDATION_FAILED` on `data_object_slugs` (§14.7). */
function dataObjectListRefusal(
  reason: DataObjectListRefusalReason,
  message: string,
  slugs?: readonly string[],
): ApiError {
  return new ApiError(400, 'VALIDATION_FAILED', message, {
    field: 'data_object_slugs',
    details: { reason, ...(slugs ? { slugs: [...new Set(slugs)].sort() } : {}) },
  });
}

/**
 * Check and resolve a vendor's data list (`STAGE_1_5_SPEC.md` §14.7). Three refusals,
 * each a `400 VALIDATION_FAILED` with `field: 'data_object_slugs'` and a `reason`:
 *
 * 1. `no_family`: the product is neither a module nor a platform, so it carries no list
 *    (§14.4). Checked first, because it refuses the whole field. One exception: `[]`
 *    on a product that still stores a list, left over from an unlink, clears it.
 * 2. `unknown`: a slug the closed vocabulary does not hold. Resolution is promote's,
 *    by slug then alias (`planDataObjectList`), so both writers store the same term.
 * 3. `platform_wide`: on a module, a slug its platform's list holds (§14.5). A
 *    platform's own list has no such check.
 *
 * Unlike promote, nothing is skipped: the vendor picked from a list we rendered, so a
 * miss is a stale picker or a tampered request and the vendor must be told.
 */
export async function planVendorDataObjectList(
  db: Db,
  relations: VendorProductRelations,
  values: readonly string[],
): Promise<PlannedDataObjectList> {
  const resolve = await loadDataObjectResolver(db);
  const idsOf = (slugs: readonly string[]) =>
    slugs.flatMap((slug) => {
      const term = resolve(slug);
      return term ? [term.id] : [];
    });
  const before = {
    beforeSlugs: relations.dataObjectSlugs,
    beforeIds: idsOf(relations.dataObjectSlugs),
  };
  if (!relations.moduleOf && relations.modules.length === 0) {
    // Orchestrator ruling on AECI-2345: an unlink leaves the list stored (§14.7a), so a
    // product in no family may clear a leftover list with `[]`. Anything else is refused.
    if (values.length === 0 && relations.dataObjectSlugs.length > 0) {
      return { ids: [], slugs: [], names: [], ...before };
    }
    throw dataObjectListRefusal(
      'no_family',
      'This product is not part of a platform and has none, so it carries no data list',
    );
  }
  const platformIds = idsOf(relations.platformSharedDataObjects.map((term) => term.slug));
  const plan = planDataObjectList(values, resolve, platformIds);
  const unknown = plan.misses.filter((miss) => miss.reason === 'unknown').map((m) => m.value);
  if (unknown.length > 0) {
    throw dataObjectListRefusal(
      'unknown',
      `Unknown data object(s): ${[...new Set(unknown)].sort().join(', ')}`,
      unknown,
    );
  }
  const shared = plan.misses.map((miss) => miss.value);
  if (shared.length > 0) {
    throw dataObjectListRefusal(
      'platform_wide',
      // A hidden platform another vendor owns is not named (`vendorRelationsView`).
      `Already shared by every product on ${relations.moduleOf?.listed ? relations.moduleOf.name : 'the platform'}: ${[...new Set(shared)].sort().join(', ')}`,
      shared,
    );
  }
  return {
    ids: plan.terms.map((term) => term.id),
    slugs: plan.terms.map((term) => term.slug).sort(),
    names: plan.terms.map((term) => term.name),
    ...before,
  };
}

export function createUpdateVendorProductHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const productId = c.req.param('id');
    if (!productId) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing product id', { field: 'id' });
    }

    const sent = await parseJsonBody(c, UpdateVendorProductSchema);
    const { db } = writeDb(c, dbFor);

    // Ownership is proven FIRST, in its own wave, and a miss is a 404 — a vendor
    // must not be able to probe for the existence of another vendor's product.
    // This check is what stands in for the RLS row filter, so it has to settle
    // before any other query runs: folding it into the wave below would let a
    // rejected term lookup (400 VALIDATION_FAILED, naming the bad slug) win the
    // `Promise.all` race and answer a request that should have been a flat 404.
    const { product: before, isPrimary } = await requireOwnedProduct(db, vendorId, productId);

    // The capability gate runs AFTER ownership, not "immediately after
    // `sessionVendorId`" as on `/profile`: a 403 here would confirm to a
    // non-owner that the product exists, and 404-never-403 is the harder
    // invariant of this surface. Same ordering as the AECI-607 version routes.
    //
    // AECI-1214 (§13.3): there is no route-level capability. The fields split
    // across the Free and Managed plans, so every sent field — columns AND the
    // four facet arrays — is gated by its own entry in
    // `PRODUCT_FIELD_CAPABILITIES`. A request naming any field the caller cannot
    // edit is refused whole. It runs BEFORE the resolution wave below, so an
    // unentitled caller sending a bad slug gets the 403 it is owed rather than
    // the 400 from a read it was never allowed to make.
    //
    // AECI-1355: the tier is THIS product's, from its own live license
    // (`productTier`, the input `requireProductCapability` reads), never the
    // vendor's. A vendor with a license on another product still gets the 403
    // here, with the same `details` shape.
    const tier = productTier(session, productId);
    assertFieldsEntitled(
      sent,
      (field) => PRODUCT_FIELD_CAPABILITIES[field as ProductEditableField],
      tier,
    );

    // AECI-1237 (§11d.5): the profile handler's lock rule, after ownership and the
    // field gate, before the resolution wave. Ownership has settled, so the 409
    // discloses nothing.
    //
    // AECI-1382: a locked facet compares as a set against the stored terms, so
    // those are read before the screen, and only when a facet lock stands. The
    // resolution wave below reuses the read.
    const [locks, hides] = await Promise.all([
      activeLocksOn(db, 'product', productId, vendorId),
      activeHidesOn(db, 'product', productId, vendorId),
    ]);
    const preloadedTaxonomy = locks.some((lock) => isTaxonomyFacetOverrideField(lock.field))
      ? ((await loadTaxonomySlugs(db, [productId])).get(productId) ?? NO_TAXONOMY)
      : null;
    // AECI-2353: a locked data list compares as a set against the stored list, the same
    // way. Read only when that lock stands.
    const lockedDataList = locks.some((lock) => lock.field === DATA_OBJECT_LIST_OVERRIDE_FIELD)
      ? ((await loadVendorProductRelations(db, [productId], vendorId)).get(productId)
          ?.dataObjectSlugs ?? [])
      : null;
    const screened = screenLockedPatch(sent, locks, before, PRODUCT_OVERRIDE_COLUMNS, {
      ...(preloadedTaxonomy ? facetSlugs(preloadedTaxonomy) : {}),
      ...(lockedDataList ? { [DATA_OBJECT_LIST_OVERRIDE_FIELD]: lockedDataList } : {}),
    });
    if (screened.refused.length > 0) throw fieldLockedError(screened.refused);
    const payload = screened.payload;
    if (Object.keys(payload).length === 0) {
      const unchangedTaxonomy =
        preloadedTaxonomy ??
        (await loadTaxonomySlugs(db, [productId])).get(productId) ??
        NO_TAXONOMY;
      const body: UpdateVendorProductResponse = {
        product: toVendorProduct(
          before,
          isPrimary,
          unchangedTaxonomy,
          entitlementBlock(session, productId),
          locks,
          (await vendorListingHiddenMap(db, [before])).get(productId) ?? null,
          hides,
          await connectorCatalogManagedBy(db, vendorId),
          (await loadVendorProductRelations(db, [productId], vendorId)).get(productId),
        ),
      };
      validateResponseInDev(c.env, () => UpdateVendorProductResponseSchema.parse(body));
      return json(body);
    }
    // Every lockable key sent, the four facets included (AECI-1382).
    const guarded = Object.keys(payload).filter((field) => isFieldOverrideField('product', field));
    const lockSentinel = fieldsUnlockedSentinel(db, 'product', productId, guarded);

    // Now that the caller is known to own the row, the rest goes in one wave.
    // Term resolution happens BEFORE the batch opens, so an unknown slug is a
    // 400 rather than a half-applied edit.
    //
    // AECI-2345 (§14.7): the data list rides the same wave. Its family read is also the
    // response echo's, so it is read on every save, not only on a list save.
    const relationsRead = loadVendorProductRelations(db, [productId], vendorId).then(
      (m) => m.get(productId) ?? noProductRelations(),
    );
    const dataSlugs = payload.data_object_slugs;
    const [relationsBefore, dataList, beforeTaxonomy, usefulness, ...facetIds] = await Promise.all([
      relationsRead,
      dataSlugs === undefined
        ? Promise.resolve(null)
        : relationsRead.then((relations) => planVendorDataObjectList(db, relations, dataSlugs)),
      preloadedTaxonomy ??
        loadTaxonomySlugs(db, [productId]).then((m) => m.get(productId) ?? NO_TAXONOMY),
      // AECI-963. Resolved here, in the SAME pre-batch wave and for the same
      // reason as the facets below: an unknown term slug must be a flat 400, not
      // a batch that half-applies. Unlike the facets this is NOT a join-table
      // replacement — it is one jsonb column — so it rejoins `columns` below.
      resolveUsefulness(db, payload.usefulness),
      ...FACETS.map((facet) => {
        const slugs = payload[facet.field];
        return slugs ? resolveTermIds(db, facet.terms, slugs, facet.field) : Promise.resolve(null);
      }),
    ]);

    const { columns } = splitPatch(payload, PRODUCT_COLUMN_MAP, tier);
    if (payload.logo_url !== undefined) {
      await assertStoredLogo(c.env, payload.logo_url);
      columns.logoSource = 'vendor';
    }
    // AECI-963, the same shape as the `logo_url` block above: `splitPatch` put
    // the caller's RAW value in `columns`, so overwrite it with the canonically
    // resolved one and stamp the provenance fence. Setting `usefulness_source`
    // is what stops the next promote of this product overwriting the vendor's
    // copy (`routes/promote.ts`, ADR 0033) — and it is ONE-WAY: nothing in this
    // codebase clears it back to NULL, so the review app loses the field for
    // this product permanently. That is the decision, not an oversight.
    if (usefulness !== undefined) {
      columns.usefulness = usefulness;
      columns.usefulnessSource = 'vendor';
    }
    // AECI-2345 (§14.7, §14.4): the same one-way fence for the data list. Sending the
    // field fences it even when the set is unchanged, as a usefulness save does.
    if (dataList) columns.dataObjectsSource = 'vendor';
    // ALWAYS stamp `updated_at`, even for a taxonomy-only edit that touches no
    // `products` column. Two things depend on it and both fail silently and
    // permanently otherwise: the nightly Algolia sync selects rows by
    // `updated_at` in the last window (`lib/algolia-sync.ts`) and the product
    // record embeds its facet names, so a taxonomy-only edit would otherwise
    // never reach search at all — not "within 24h", ever. Kept out of `columns`
    // so the audit row records the vendor's edit, not a system column.
    //
    // The AECI-981 maintenance transfer rides the same slot on the same reasoning,
    // and is likewise unconditional: a taxonomy-only or logo-only save is still the
    // vendor taking responsibility for the record.
    const now = new Date().toISOString();
    // AECI-1618: as the profile handler. A promote-owned logo is kept for the removal job.
    const retained =
      payload.logo_url !== undefined
        ? { sourcedLogoUrl: retainSourcedLogo(products) }
        : ({} as Record<string, never>);

    // Set replacement per facet: absent → untouched, `[]` → cleared.
    const afterTaxonomy: TaxonomySlugs = { ...beforeTaxonomy };
    const beforeFacets: Record<string, unknown> = {};
    const afterFacets: Record<string, unknown> = {};
    FACETS.forEach((facet, i) => {
      if (facetIds[i] === null) return;
      const slugs = [...new Set(payload[facet.field])].sort();
      beforeFacets[facet.field] = beforeTaxonomy[facet.bucket];
      afterFacets[facet.field] = slugs;
      afterTaxonomy[facet.bucket] = slugs;
    });
    // AECI-2345: the data list's before and after, under its wire key like a facet.
    const dataListMoved = dataList !== null && !sameIdSet(dataList.beforeIds, dataList.ids);
    if (dataList) {
      beforeFacets['data_object_slugs'] = [...dataList.beforeSlugs].sort();
      afterFacets['data_object_slugs'] = dataList.slugs;
    }

    // AECI-1614: a group's edit stamp moves only when a value in it changed, so an
    // unchanged resend keeps the public "updated {date}". Beside `updatedAt`, out of
    // `columns`, so the audit diff stays a record of what the vendor sent.
    const groupValues = (row: Partial<ProductRow>, taxonomy: TaxonomySlugs) => ({
      description: row.description ?? null,
      summary: row.summary ?? null,
      website: row.website ?? null,
      categories: taxonomy.categories,
      usefulness: row.usefulness,
      toolIntegrationsUrl: row.toolIntegrationsUrl ?? null,
      apiDocsUrl: row.apiDocsUrl ?? null,
      trades: taxonomy.trades,
      audiences: taxonomy.audiences,
      phases: taxonomy.phases,
    });
    const writeColumns = {
      ...columns,
      updatedAt: now,
      ...maintenanceTransferColumns(now),
      ...productEditStamps(
        groupValues(before, beforeTaxonomy),
        groupValues({ ...before, ...columns }, afterTaxonomy),
        now,
      ),
      // AECI-2345: the list's own edit stamp, the one its public caption reads
      // (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8). Moves only when the set changed, as
      // every group stamp does since AECI-1614.
      ...(dataListMoved ? { dataObjectsEditedAt: now } : {}),
    };

    // AECI-1238 (§11d.7): as the profile handler, a changed hidden field ends its hide.
    const hideClear = await vendorEditHideClears(db, {
      entityType: 'product',
      entityId: productId,
      // Only fields the pre-read found hidden, so a save with no hide reads nothing more.
      changedFields: changedHideableFields(
        PRODUCT_HIDE_FIELDS.filter((field) => hides.some((h) => h.field === field)),
        PRODUCT_HIDE_COLUMNS,
        before,
        columns,
      ),
      actor: { actorId: session.userId, actorType: auditActorType(session) },
      stampEntry: (entry) => vendorAuditEntry(c, entry),
      at: now,
      source: AUDIT_SOURCE,
    });

    const auditEntry: AuditLogEntry = {
      actorId: session.userId,
      actorType: auditActorType(session),
      action: 'product.updated',
      entityType: 'product',
      entityId: productId,
      productId,
      beforeState: { ...pickColumns(before, Object.keys(columns)), ...beforeFacets },
      afterState: { ...columns, ...afterFacets },
      // Zod strips unknown keys and omits absent optionals, so the payload's own
      // keys ARE the list of fields the vendor sent.
      //
      // `maintenanceTransfer` marks the save that CHANGED HANDS only — see the
      // profile handler above (AECI-981).
      metadata: {
        source: AUDIT_SOURCE,
        vendorId,
        fields: Object.keys(payload),
        ...(isMaintenanceTransfer(before) ? { maintenanceTransfer: true } : {}),
      },
    };

    // AECI-1912: the hash of each authored text the vendor saved, kept on the record so
    // the removal election outlives the audit rows. Out of `columns`, so the audit diff
    // stays a record of what the vendor sent.
    const authoredHashes = await authoredHashesOnSave(columns);
    const authored = authoredHashes ? { vendorAuthoredHashes: authoredHashes } : {};
    const logoUpload =
      payload.logo_url !== undefined ? logoUploadInsert(db, vendorId, payload.logo_url) : null;

    // One atomic unit: the column patch, each sent facet's delete+reinsert, and
    // the audit row (§26.1).
    const stmts: BatchStmt[] = [
      // AECI-1237: a lock that landed after the read above aborts the save here.
      ...(lockSentinel ? [lockSentinel] : []),
      db
        .update(products)
        .set({ ...writeColumns, ...retained, ...authored })
        .where(eq(products.id, productId)),
      // AECI-1912: the stored logo goes on the vendor's upload list in the same batch.
      ...(logoUpload ? [logoUpload] : []),
    ];
    FACETS.forEach((facet, i) => {
      const ids = facetIds[i];
      if (ids === null) return;
      stmts.push(db.delete(facet.join).where(eq(facet.join.productId, productId)));
      if (ids.length) {
        stmts.push(db.insert(facet.join).values(ids.map((id) => facet.row(productId, id))));
      }
    });
    // AECI-2345 (§14.7): the data list's delete and INSERT … SELECT, unfenced. The
    // vendor is the editor the fence protects, and the same batch sets it.
    if (dataList) {
      stmts.push(...dataObjectsReplaceStmts(db, productId, dataList.ids, now, { fenced: false }));
    }
    stmts.push(auditInsert(db, vendorAuditEntry(c, auditEntry)), ...hideClear.stmts);
    // AECI-2257: a facet rewrite moves the stored taxonomy term counts. Last, so they
    // are computed over the joins as this batch leaves them.
    if (facetIds.some((ids) => ids !== null)) stmts.push(...taxonomyCountRecomputeStmts(db));
    try {
      await db.batch(stmts as BatchTuple);
    } catch (error) {
      if (!isSentinelJsonAbort(error)) throw error;
      throw (await lockRaceRefusal(db, 'product', productId, guarded)) ?? error;
    }

    // The batch committed exactly `writeColumns` and exactly the facets above,
    // so the post-write state is known without reading it back. Re-reading would
    // cost four more statements AND could 404 a write that actually succeeded,
    // if the row vanished between the batch and the read.
    const after = { ...before, ...writeColumns } as ProductRow;

    // The publication floor is resolved AFTER the commit, exactly as the promote
    // path does it (`resolvePublishedTradeSlugs`), because the count that decides
    // whether `/trades/{slug}` is indexable is the post-write count. A vendor
    // edit crosses the floor in BOTH directions: a term gaining its first product
    // becomes indexable, and a term losing its last one stops being. Only the
    // former produces a URL — there is nothing to ask a crawler to look at when
    // the answer is `noindex`.
    //
    // The read is folded into the recrawl derivation rather than awaited inline,
    // so a slow or failing count never delays the response. A rejection resolves
    // to "no trade URLs", which is the safe direction.
    // `vendorProductRecrawlEnabled` is checked BEFORE the read rather than inside
    // the buffer, so a gated environment or a Free product (AECI-1186; per product
    // since the 2026-10-14 ruling) pays nothing: `resolvePublishedTradeSlugs` is a
    // grouped D1 count and running it to feed a buffer that will not be written is
    // pure waste.
    const touchedTrades = symmetricDifference(beforeTaxonomy.trades, afterTaxonomy.trades);
    const productBase = vendorProductRecrawlEnabled(c, productId) ? publicSiteBase(c.env) : null;
    const recrawl = productBase
      ? resolvePublishedTradeSlugs(db, touchedTrades)
          .catch(() => [] as string[])
          .then((publishedTradeSlugs) =>
            productEditRecrawl(
              productBase,
              after.slug,
              Object.keys(payload),
              beforeTaxonomy,
              afterTaxonomy,
              publishedTradeSlugs,
            ),
          )
      : undefined;

    const landedClears = hideClear.audits.length
      ? await landedAuditEntries(db, hideClear.audits)
      : [];
    afterVendorWrite(
      c,
      productEditTags(after.slug, beforeTaxonomy, afterTaxonomy),
      [auditEntry, ...landedClears],
      // AECI-1184: the edited product, which `requireOwnedProduct` proved is the
      // session vendor's own.
      withRecrawlProduct(recrawl, productId),
      db,
    );

    const body: UpdateVendorProductResponse = {
      product: toVendorProduct(
        after,
        isPrimary,
        afterTaxonomy,
        entitlementBlock(session, productId),
        locks,
        (await vendorListingHiddenMap(db, [after])).get(productId) ?? null,
        withoutCleared(hides, hideClear.hides),
        await connectorCatalogManagedBy(db, vendorId),
        // AECI-2345: a list save re-reads the list, so the echo carries it in vocabulary
        // order. Any other save echoes the pre-batch read, which it did not change.
        dataList
          ? ((await loadVendorProductRelations(db, [productId], vendorId)).get(productId) ??
              relationsBefore)
          : relationsBefore,
      ),
    };
    validateResponseInDev(c.env, () => UpdateVendorProductResponseSchema.parse(body));
    return json(body);
  };
}
