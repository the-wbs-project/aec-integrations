import { z } from 'zod';

import {
  PageQuerySchema,
  SortOrderSchema,
  paginatedResponseSchema,
  type SortOrder,
} from './common';
import { AdminOverrideReasonSchema } from './admin-reason';
import { ConnectorKindSchema } from './connector-kind-schema';
import { IntegrationRetiredBySchema } from './integration-retire';
import { AdminListingHideProductSchema, AdminListingHideSchema } from './listing-hides';
import { ProductRoleSchema } from './products';
import { SyncFactsSchema } from './sync-service';
import { VendorSeatInviteSchema, VendorSeatSchema } from './vendor';

/**
 * Admin vendor surface contracts (AECI-652 / `docs/STAGE_2_PAID_TIERS_SPEC.md`
 * §5.6). The operator's way into a vendor that never filed a claim, behind
 * `requireAdmin()`:
 *
 *   GET    /api/admin/vendors                    — paginated list + name/slug search
 *   GET    /api/admin/vendors/:id                — basics, seats, counts
 *   GET    /api/admin/vendors/:id/products       — the vendor's product roster
 *   GET    /api/admin/vendors/:id/audit          — the `audit_log` viewer
 *   DELETE /api/admin/vendors/:id/seats/:userId  — revoke one seat; body `{ reason }` (AECI-1191)
 *
 * Before this, the only vendor-management surface in the panel was a
 * `/admin/claims` card — so a vendor with no
 * claim row had nothing to hang it on, which blocked concierge onboarding
 * outright. §5.6 reverses the §11 deferral of "a standalone `/admin/vendors`
 * entitlement browser".
 *
 * **No plan write is here.** Licenses are the plan (AECI-1355), granted, extended
 * and revoked on the Billing tab (`admin-licenses.ts`); AECI-1375 retired the old
 * entitlement set/renew/clear and plan-price routes. This module adds reads and
 * one seat revoke, and no writer of `vendors.verified` (the revoke reuses
 * `revokeSeatStatements`, which by construction never names `vendors`).
 *
 * Two conventions carried from `admin-claims.ts` and worth restating because
 * they are load-bearing here:
 *
 *  - **Required-nullable, never optional (R10).** A field that can genuinely be
 *    absent is `.nullable()`, so a missed construction site fails
 *    `validateResponseInDev` instead of shipping as `undefined`.
 *  - **`null` means UNAVAILABLE, `[]` means computed-and-empty.** The seats
 *    roster is the case that bit production on 2026-08-24: absent
 *    `SUPABASE_SERVICE_ROLE_KEY` must render "unavailable", never an empty list.
 *
 * The envelope is the **bare** `paginatedResponseSchema`, not the admin-console
 * `.extend({ generated_at, source, notes })` shape (`admin-panel.ts`).
 * `/admin/vendors` is an Operations surface — the `/admin/claims`,
 * `/admin/requests`, `/admin/reviewers` lineage — and `AdminNoteCode` is a closed
 * enum with an exhaustive renderer, so borrowing it would cost two extra files
 * for nothing this surface needs.
 */

// ─── GET /api/admin/vendors ──────────────────────────────────────────────────

/**
 * Sort keys for the operator's vendor list — **admin-only, and deliberately not
 * the public `VendorSortSchema`** (`created | name | updated`).
 *
 * Every column this table renders is sortable (AECI-694 shipped only two, on the
 * rule that a header which reorders 25 of 4,000 rows is worse than a plain one).
 * That rule is unchanged; what changed is that the API can now order by all of
 * them, so the headers are honest. The public `/api/vendors` list is untouched —
 * `slug`, `verified` and `licenses` describe operator concerns (mirror drift,
 * live license count) that the public directory has no column for,
 * and `created` has no column on `AdminVendorRowSchema` to hang an arrow off, so
 * it is absent here rather than sortable-but-invisible.
 *
 * **Direction is a separate parameter, and the header toggles it.** Each key
 * still has a NATURAL direction — the one an operator wants first, resolved in
 * `resolveAdminVendorOrderBy` — and that is what an `order`-less request gets,
 * so every pre-existing link and bookmark orders exactly as it did. Supplying
 * `order` overrides it. This replaces the original fixed-direction rule, which
 * was defensible while the API could order by two keys and became a defect once
 * it could order by seven: a header that renders an arrow and no-ops on the
 * second click is a worse lie than the one that rule was avoiding.
 *
 * `claimed` (AECI-1934) orders by `vendors.owned_at`, the record-ownership stamp
 * (ADR 0042). An unclaimed vendor has no date, so it sorts LAST in both
 * directions.
 *
 * Defaults to `name`: this is a lookup surface, and an operator arriving to find
 * one vendor starts by scanning names.
 */
export const AdminVendorSortSchema = z
  .enum(['name', 'slug', 'verified', 'licenses', 'products', 'updated', 'claimed'])
  .default('name');
export type AdminVendorSort = z.infer<typeof AdminVendorSortSchema>;

/**
 * The direction each key sorts when the caller sends no `order`.
 *
 * **One copy, read by both sides**, and that is the point of putting it here:
 * the API resolves the ORDER BY from it (`apps/api/src/lib/sort.ts`) and the
 * table renders its arrows and its first-click direction from it
 * (`admin/vendors/vendor-list.ts`). Two copies would drift silently — a header
 * would draw ↑ while the server sorted descending, and nothing would fail.
 */
export const ADMIN_VENDOR_SORT_DEFAULT_ORDER: Record<AdminVendorSort, SortOrder> = {
  name: 'asc',
  slug: 'asc',
  // Account active first: the operator is auditing the mirror.
  verified: 'desc',
  // Most live licenses first (AECI-1375): the paying accounts lead.
  licenses: 'desc',
  products: 'desc',
  updated: 'desc',
  // Most recently claimed first (AECI-1934). Unclaimed vendors trail either way.
  claimed: 'desc',
};

/**
 * List filter. AECI-1375 retired the `verified` filter: the Live licenses column
 * and its sort answer "who is paying" from the license rows themselves.
 *
 * `claimed` (AECI-1934): `true` = `vendors.owned_at IS NOT NULL`, `false` = the
 * exact complement, absent = every vendor. Ruled 2026-11-18: "claimed" here means
 * the vendor owns its record (ADR 0042), not "holds a live seat" and not the paid
 * `verified` mirror. It does not read `claim_ended_at`. The `'true'|'false'` enum
 * form, never `z.coerce.boolean()`, for the AECI-691 reason `admin-users.ts`
 * records: `Boolean("false") === true`.
 *
 * `search` matches company name OR slug, substring, case-insensitively (SQLite
 * `LIKE` is case-insensitive for ASCII). Wildcards in the operator's box are
 * escaped, not honoured — see `likeContains` in `apps/api/src/lib/sql-like.ts`.
 */
export const AdminVendorsListQuerySchema = PageQuerySchema.extend({
  sort: AdminVendorSortSchema,
  /** Absent = the key's natural direction. See `SortOrderSchema`. */
  order: SortOrderSchema.optional(),
  search: z.string().optional(),
  claimed: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});
export type AdminVendorsListQuery = z.infer<typeof AdminVendorsListQuerySchema>;

/**
 * One row on the operator's vendor list.
 *
 * `live_license_count` is the vendor's licenses with `ended_at IS NULL`, across
 * every billing account it holds (AECI-1375; `liveLicenseCountSql` in
 * `apps/api/src/lib/license.ts`, the same count the `license_mirror_drift` check
 * reads). `verified` is the denormalized mirror of "count > 0", and showing both
 * side by side is how an operator spots drift.
 *
 * `product_count` is the same correlated subquery the public `/api/vendors` list
 * already ships (`vendorListConfig.extras.productCount`), so it costs one
 * statement, not a fan-out.
 *
 * There is **no `integration_count`**. The list rendered one until this revision
 * and it earned nothing: an operator on this screen is triaging licenses and
 * seats, and the number they act on is on `/admin/vendors/:id` (where it is the
 * §13.5 union of direct + connector-evidenced edges). Dropping it also drops a
 * correlated subquery per row. `vendorListConfig.extras.integrationCount` is
 * untouched — the public vendor list and the Algolia record still ship it, and
 * `count-lockstep.spec.ts` still pins the union rule on the config itself.
 */
export const AdminVendorRowSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  company_name: z.string().min(1),
  /** The `vendors.verified` mirror, shown as-is. */
  verified: z.boolean(),
  /** Licenses with `ended_at IS NULL` on the vendor's billing accounts. */
  live_license_count: z.number().int().nonnegative(),
  product_count: z.number().int().min(0),
  updated_at: z.string(),
  /** `vendors.owned_at` (AECI-1934): when the vendor came to own its record, or
   *  `null` when it does not. Required-nullable (R10). */
  owned_at: z.string().nullable(),
});
export type AdminVendorRow = z.infer<typeof AdminVendorRowSchema>;

export const AdminVendorsListResponseSchema = paginatedResponseSchema(AdminVendorRowSchema);
export type AdminVendorsListResponse = z.infer<typeof AdminVendorsListResponseSchema>;

// ─── GET /api/admin/vendors/:id ──────────────────────────────────────────────

/**
 * A seat on the vendor, admin view.
 *
 * Reuses `VendorSeatSchema` (the shape the vendor portal already renders) minus
 * `is_self` — an admin holds no seat, so the field would always be `false` and
 * inviting the reader to wonder. Adds the two fields the operator needs and a
 * peer does not: `role` (so a mis-provisioned row is visible rather than silently
 * filtered) and `work_email_verified` (the "does this person really work there?"
 * signal the claim queue shows).
 *
 * **`created_at` is ACCOUNT creation, not seat grant.** `profiles.created_at` is
 * when the Supabase user first got a profile row; the grant is a
 * `vendor_claim.granted` audit row. `profiles.updated_at` is no better — it moves
 * on any profile edit. The UI labels this "Account created" and points at the
 * audit trail for the grant; do not relabel it.
 *
 * `role` is a plain string, not an enum: `profiles_role_check` is a DB CHECK that
 * can gain a value without this file, and a roster that 500s on an unrecognised
 * role would be worse than one that shows it.
 */
export const AdminVendorSeatRowSchema = VendorSeatSchema.omit({ is_self: true }).extend({
  role: z.string(),
  work_email_verified: z.boolean(),
});
export type AdminVendorSeatRow = z.infer<typeof AdminVendorSeatRowSchema>;

/**
 * Claim counts by `vendor_requests.status`, scoped to this vendor AND the
 * products it owns (a product claim's `target_id` is a PRODUCT id, so a naive
 * `target_type='vendor'` test misses it).
 *
 * **All four statuses**, including `in_review`. `vendor_requests_status_check`
 * allows `open | in_review | resolved | rejected`; reporting three would give an
 * operator numbers that silently fail to sum.
 */
export const AdminVendorClaimCountsSchema = z.object({
  open: z.number().int().min(0),
  in_review: z.number().int().min(0),
  resolved: z.number().int().min(0),
  rejected: z.number().int().min(0),
});
export type AdminVendorClaimCounts = z.infer<typeof AdminVendorClaimCountsSchema>;

/**
 * The vendor's owned products broken down by `products.product_role`, so the
 * §5.2 **payer test** is answerable from the console (AECI-738).
 *
 * `STAGE_2_SPEC.md` §8.8(1): the test is *"does this vendor own any product with
 * `product_role IN ('application','hybrid')`?"* — `hybrid` counts as an endpoint.
 * Only a vendor **all** of whose products are `'connector'` is a pure connector
 * vendor, and it routes to the partnership track rather than being granted or
 * rejected (`STAGE_2_VENDOR_PORTAL_SPEC.md` §5.2).
 *
 * **Derived per product, never per vendor.** `vendors` carries no connector
 * marker at all (no `role`/`kind`/`is_connector`), and it must not gain one:
 * Autodesk, Trimble, Deltek and Sage Group each own connector-role products
 * while being among the largest ENDPOINT accounts in the catalogue, so a
 * per-vendor flag would catch the exact inverse of the intent. Ownership is
 * every `product_vendors` row, not just the primary one — §8.8(1) asks what the
 * vendor owns, not what it owns first.
 *
 * `total` is carried rather than left to the caller to sum, because
 * `total === 0` is a distinct, load-bearing state: a vendor with no products is
 * **unknown**, not exempt, and must never read as a pure connector vendor.
 */
export const VendorProductRolesSchema = z.object({
  application: z.number().int().min(0),
  connector: z.number().int().min(0),
  hybrid: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type VendorProductRoles = z.infer<typeof VendorProductRolesSchema>;

/**
 * The live integrations a vendor OWNS, so the second clause of the §5.2 payer
 * test is answerable from the console (AECI-1041).
 *
 * `STAGE_2_SPEC.md` §8.10(1): a pure connector vendor still pays when it is the
 * recorded owner of a live integration and wants to manage it through the portal.
 * The owner is `built_by_vendor_id`. This counts it over BOTH delivered-tier
 * tables, because promote routes an edge whose connector is a third product into
 * `connector_evidenced_pairs`, so a count over `integrations` alone reads zero for
 * most third-party owners.
 *
 * - `integrations`: live rows only (`retired_at IS NULL`, AECI-1010).
 * - `connector_evidenced`: live rows only (`retired_at IS NULL`, AECI-1091).
 * - `total`: the sum, and the number the operator reads.
 *
 * It answers only "is it an owner". Whether it wants to manage those integrations
 * is a question for the claimant, so no surface may treat `total > 0` as a gate.
 */
export const VendorOwnedIntegrationsSchema = z.object({
  integrations: z.number().int().min(0),
  connector_evidenced: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type VendorOwnedIntegrations = z.infer<typeof VendorOwnedIntegrationsSchema>;

/**
 * The vendor detail payload.
 *
 * `seats` is `null` for UNAVAILABLE and `[]` for "no seats" — see the module note.
 * `seat_emails_available` says which of the two a `null` email on a present seat
 * means: `false` and every `email` is `null` because the GoTrue seam is
 * unreachable; `true` and a `null` email means that account genuinely has none.
 * Without it the surface cannot honestly distinguish them, which is exactly the
 * failure that produced "Account status unknown" on every row in production.
 */
export const AdminVendorDetailSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  company_name: z.string().min(1),
  description: z.string().nullable(),
  website: z.string().nullable(),
  headquarters: z.string().nullable(),
  logo_url: z.string().nullable(),
  verified: z.boolean(),
  promotion_status: z.string(),
  maintained_by: z.string(),
  last_reviewed_at: z.string().nullable(),
  /** Record ownership (AECI-1415, ADR 0042): when the vendor's records became its
   *  own, or `null` while AECi owns them. Seat loss never clears it. The admin
   *  "Return records to AECi" action is the only writer of `null`. */
  owned_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),

  seats: AdminVendorSeatRowSchema.array().nullable(),
  /** Whether the GoTrue email lookup succeeded at all (AECI-652 / the
   *  2026-08-24 incident). `false` ⇒ every `seats[].email` is `null` because the
   *  seam was unavailable, NOT because the accounts have no address. */
  seat_emails_available: z.boolean(),
  pending_invites: VendorSeatInviteSchema.array().nullable(),

  product_count: z.number().int().min(0),
  /** The same set as `product_count`, split by role (AECI-738). Both come out of
   *  ONE grouped read, and `product_count` is the sum — they cannot drift.
   *  Non-nullable, unlike the claim-queue copy: this runs inside the request's
   *  own `db.batch`, so it either resolves or the whole response fails. */
  product_roles: VendorProductRolesSchema,
  /** `true` ⇒ the vendor owns ≥1 product and EVERY one is `'connector'`.
   *  `false` when it owns an `application`/`hybrid` product **and** when it owns
   *  none at all — zero products is unknown, not exempt (read `product_roles.total`
   *  to tell those two apart). */
  is_pure_connector_vendor: z.boolean(),
  /** The live integrations this vendor owns, split by table (AECI-1041). The §5.2
   *  step 1a owner test. Non-nullable for the same reason as `product_roles`. */
  owned_integrations: VendorOwnedIntegrationsSchema,
  /** Always equal to `owned_integrations.total`. Both come out of one fold. Kept
   *  because it predates the split. */
  integration_count: z.number().int().min(0),
  claim_counts: AdminVendorClaimCountsSchema,
  /** Open `product_proposals` addressed to this vendor (AECI-1416): new products the
   *  review app sent while the vendor owns its records. "Return records to AECi"
   *  discards every one of them, so its confirmation shows this count. */
  open_proposal_count: z.number().int().min(0),
  /** AECI-1238: the company's active listing hide, internal note included, or `null`
   *  while it is on the public site. */
  listing_hide: AdminListingHideSchema.nullable(),
  /** AECI-1238: every product joined to the company, A to Z, with its hide state. The
   *  "Listing visibility" confirm step lists the ones a hide would also take down. */
  listing_hide_products: z.array(AdminListingHideProductSchema),
});
export type AdminVendorDetail = z.infer<typeof AdminVendorDetailSchema>;

// ─── GET /api/admin/vendors/:id/products ─────────────────────────────────────

/**
 * The vendor's product roster (the Products tab on `/admin/vendors/:id`).
 *
 * Paginated rather than folded into the detail payload: the detail response is
 * already one 404 gate plus a seven-statement batch, and a vendor like Autodesk
 * owns enough products that inlining them would make every read of the page —
 * including the ones that only want the entitlement — carry the whole catalogue.
 *
 * **Ownership is every `product_vendors` row, not just the primary one**, the
 * same rule `product_roles` counts by (§8.8(1) asks what the vendor *owns*, not
 * what it owns first). `is_primary` is carried per row so an operator can see
 * which of those are co-owned — a product this vendor merely shares is a
 * different fact from one it leads, and the payer test turns on the former.
 */
export const AdminVendorProductsQuerySchema = PageQuerySchema;
export type AdminVendorProductsQuery = z.infer<typeof AdminVendorProductsQuerySchema>;

/**
 * One product row on the operator's vendor page.
 *
 * `product_role` is the enum here rather than the tolerant string `role` on a
 * seat: unlike `profiles_role_check`, `products_product_role_check` is a closed
 * three-value list that `ProductRoleSchema` already mirrors, and the §5.2 payer
 * test reads it — a value this contract has never seen must not render as if it
 * were understood.
 *
 * `integration_count` is the DENORMALIZED `products.integration_count` column
 * (what the public product card shows), not the `built_by_vendor_id` rule the
 * vendor-level count uses. They answer different questions — "how many pairs
 * does this product appear in" vs "how many did this vendor build" — and the
 * column is what `recompute-counts.ts` maintains, so an operator comparing this
 * table against the public product page sees the same number.
 *
 * `promotion_status` is a plain string for the reason `maintained_by` is — a value
 * this screen has never seen must render as itself rather than 500 the tab. Note the
 * column DOES carry a CHECK (an earlier note here said otherwise, corrected by
 * AECI-592); the point is that widening that CHECK must not break a reader. In D1 the
 * column holds exactly one value, `'promoted'`, which the `promotion_status_invariant`
 * data-quality check asserts nightly.
 */
export const AdminVendorProductRowSchema = z.object({
  logo_url: z.string().nullable(),
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.string().min(1),
  product_role: ProductRoleSchema,
  /** AECI-2036: the stored connector kind, `null` when unclassified or on an
   *  `application`. The roster's kind control edits it. */
  connector_kind: ConnectorKindSchema.nullable(),
  /** AECI-2046: the three curated Sync Service facts as stored, each `null` when unset.
   *  Read whatever the kind, so the form shows what a kind change kept. The roster's
   *  facts form edits them, on a Sync Service row only. Optional: absent reads as all
   *  three unset. */
  sync_facts: SyncFactsSchema.optional(),
  /** `true` when this vendor is the product's primary owner. */
  is_primary: z.boolean(),
  promotion_status: z.string(),
  integration_count: z.number().int().min(0),
  review_count: z.number().int().min(0),
  /** Withheld below the §5.5 review floor, exactly as the public surfaces
   *  withhold it — the operator console must not be the one place a
   *  statistically misleading sub-5 average is readable. */
  rating_overall_avg: z.number().nullable(),
  updated_at: z.string(),
  /** The product's current term slugs per facet, sorted, read from the join tables
   *  (AECI-1382). The facet correction form pre-ticks them. */
  category_slugs: z.array(z.string()),
  audience_slugs: z.array(z.string()),
  phase_slugs: z.array(z.string()),
  trade_slugs: z.array(z.string()),
  /** AECI-2353: the product's stored data list, sorted. The data list correction form
   *  pre-ticks it. */
  data_object_slugs: z.array(z.string()),
  /** AECI-2353: whether the product is a module or a platform, so it may carry a data
   *  list (`STAGE_1_5_SPEC.md` §14.4). A product in no family is offered the field only
   *  while it still stores a list, which a correction may clear. */
  in_product_family: z.boolean(),
  /** AECI-1238: the product's active listing hide, or `null`. `parent_id` set means
   *  it is hidden with its company, so only a company restore brings it back. */
  listing_hide: AdminListingHideSchema.nullable(),
});
export type AdminVendorProductRow = z.infer<typeof AdminVendorProductRowSchema>;

export const AdminVendorProductsResponseSchema = paginatedResponseSchema(
  AdminVendorProductRowSchema,
);
export type AdminVendorProductsResponse = z.infer<typeof AdminVendorProductsResponseSchema>;

// ─── GET /api/admin/vendors/:id/integrations (AECI-1046) ─────────────────────

/**
 * The vendor-held integrations this vendor owns (the Integrations tab on
 * `/admin/vendors/:id`), live and retired, for the admin retire and restore.
 *
 * Scope: `built_by_vendor_id = :id` AND vendor-held (`claimed_at IS NOT NULL OR
 * origin = 'vendor'`). An AECi-held row is not listed, because the admin retire
 * refuses it: promote and the review app own it. A vendor-held row with no owner on
 * file is not reachable from any vendor page; the API still accepts its id.
 *
 * Since AECI-1091 the list spans both anchor tables: the vendor-held
 * `connector_evidenced_pairs` rows this vendor owns are listed beside its
 * `integrations` rows, with `anchor: 'evidenced_pair'` and the `connector` they are
 * delivered through. `source` / `target` on a pair are its canonical A / B. One
 * order across both tables: name case-insensitively, then id.
 */
/**
 * `scope` (AECI-2315): `held` (the default) is the vendor-held rows the vendor owns, the
 * list the admin retire and restore act from. `hideable` adds every live row, held or
 * not, that touches one of the vendor's products: the value hide's record picker, which
 * reaches integrations AECi holds.
 */
export const AdminVendorIntegrationsQuerySchema = PageQuerySchema.extend({
  scope: z.enum(['held', 'hideable']).default('held'),
});
export type AdminVendorIntegrationsQuery = z.infer<typeof AdminVendorIntegrationsQuerySchema>;

const AdminIntegrationEndpointSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.string().min(1),
});

/** Which table the row is in (AECI-1091). The admin retire and restore routes take
 *  either id; the UI only labels the difference. */
export const ADMIN_INTEGRATION_ANCHORS = ['integration', 'evidenced_pair'] as const;

export const AdminVendorIntegrationRowSchema = z.object({
  id: z.string().uuid(),
  anchor: z.enum(ADMIN_INTEGRATION_ANCHORS).default('integration'),
  name: z.string().nullable(),
  source: AdminIntegrationEndpointSchema,
  target: AdminIntegrationEndpointSchema,
  /** The connector product an evidenced pair is delivered through. `null` on an
   *  `integrations` row. */
  connector: AdminIntegrationEndpointSchema.nullable().default(null),
  /** Connector-powered (`isConnectorPoweredEdge`): its `mechanism_kind` is frozen
   *  (AECI-1040 ruling 5). Always `true` on an evidenced pair. AECI-1237: the field
   *  correction picker drops `mechanism_kind` on such a row, as the server does.
   *  Defaults on parse for deploy skew. */
  connector_powered: z.boolean().default(false),
  /** `'aeci'` (seeded by promote, then claimed) or `'vendor'` (created by the vendor). */
  origin: z.enum(['aeci', 'vendor']),
  claimed_at: z.string().nullable(),
  retired_at: z.string().nullable(),
  /** `null` while live; `'owner'` for a pre-0046 retire with no stored value. */
  retired_by: IntegrationRetiredBySchema.nullable(),
  /** The public pair page, which a retired row no longer appears on. */
  pair_path: z.string().nullable(),
  updated_at: z.string(),
});
export type AdminVendorIntegrationRow = z.infer<typeof AdminVendorIntegrationRowSchema>;

export const AdminVendorIntegrationsResponseSchema = paginatedResponseSchema(
  AdminVendorIntegrationRowSchema,
);
export type AdminVendorIntegrationsResponse = z.infer<typeof AdminVendorIntegrationsResponseSchema>;

// ─── GET /api/admin/vendors/:id/audit ────────────────────────────────────────

/**
 * Which half of the ledger to read.
 *
 *  - `entity` — what was done **to** this vendor: its own rows, its entitlement
 *    trail, its claims, its seat/invite lifecycle.
 *  - `actor`  — what this vendor's **people** did, including edits to their
 *    products, versions and attestations.
 *  - `all`    — the union, and the default. An operator's question is "what
 *    happened to this vendor", and the union was measured to stay a single
 *    index-driven scan, so making them choose up front is implementer's
 *    bookkeeping, not the user's.
 *
 * The two halves are separately selectable because they answer genuinely
 * different questions once a page is busy — a vendor with a hundred product
 * edits would otherwise bury its entitlement history.
 */
export const AdminVendorAuditScopeSchema = z.enum(['all', 'entity', 'actor']).default('all');
export type AdminVendorAuditScope = z.infer<typeof AdminVendorAuditScopeSchema>;

export const AdminVendorAuditQuerySchema = PageQuerySchema.extend({
  scope: AdminVendorAuditScopeSchema,
});
export type AdminVendorAuditQuery = z.infer<typeof AdminVendorAuditQuerySchema>;

/** Who performed an audited action. `null` for a `system`/`workflow` actor (cron,
 *  the promote Workflow) — those rows carry `actor_type` but no `actor_id`. */
export const AdminAuditActorSchema = z.object({
  id: z.string().uuid(),
  display_name: z.string().nullable(),
  /** From the GoTrue seam; `null` when unavailable OR genuinely absent. The
   *  response-level `actor_emails_available` disambiguates. */
  email: z.string().nullable(),
});
export type AdminAuditActor = z.infer<typeof AdminAuditActorSchema>;

/**
 * One `audit_log` row, rendered.
 *
 * **`before_state` / `after_state` are `z.unknown().nullable()` on purpose.**
 * They are free-form JSON snapshots of only the changed fields, with no shared
 * contract, written by ~34 call sites across three years of schema — and the
 * table is hard-excluded from the retention prune, so today's reader is parsing
 * rows written by code that no longer exists. A `z.record(...)` would make
 * `validateResponseInDev` throw in dev the first time it met a scalar snapshot.
 * `z.unknown()` is non-optional in Zod 4, so this still satisfies R10: a MISSING
 * key is rejected, an explicit `null` is fine.
 *
 * `action` and `entity_type` are plain strings for the same reason — `entity_type`
 * carries no CHECK by deliberate design, and an enum here would turn a new writer
 * elsewhere into a 500 on this screen.
 */
export const AdminAuditRowSchema = z.object({
  id: z.string().uuid(),
  action: z.string(),
  actor: AdminAuditActorSchema.nullable(),
  actor_type: z.string(),
  entity_type: z.string().nullable(),
  entity_id: z.string().nullable(),
  created_at: z.string(),
  before_state: z.unknown().nullable(),
  after_state: z.unknown().nullable(),
});
export type AdminAuditRow = z.infer<typeof AdminAuditRowSchema>;

/** Paginated envelope for `GET /api/admin/vendors/:id/audit`, plus the same
 *  GoTrue availability flag the detail payload carries — for identical reasons. */
export const AdminVendorAuditResponseSchema = paginatedResponseSchema(AdminAuditRowSchema).extend({
  actor_emails_available: z.boolean(),
});
export type AdminVendorAuditResponse = z.infer<typeof AdminVendorAuditResponseSchema>;

// ─── POST /api/admin/vendors/:id/seats ───────────────────────────────────────

/**
 * Provision one catalogue-maintenance seat (AECI-740 / `STAGE_2_SPEC.md`
 * §8.9(3)).
 *
 * **Why this endpoint exists at all.** §8.9(1) settled that a pure *connector*
 * vendor — one whose every product is `product_role = 'connector'` — is never
 * sold verification, and gets a **catalogue-maintenance seat** instead, carried
 * by **no plan** (no entitlement row then, no license now). §8.9(2) then proved
 * every existing path to a seat was foreclosed: `approveClaim` composed
 * `grantSeatStatements` with the entitlement activator in one batch, so
 * approving such a claim *always* opened an entitlement and flipped `verified`
 * (AECI-1367 has since made every approval land on Free, with no entitlement); the
 * seat-invite redeem needs an existing OWNER seat, which only a grant creates;
 * and no admin route wrote `role = 'vendor_admin'` at all. So
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §5.2 was a nine-step operator procedure whose
 * last step could not be performed — a connector vendor's claim could only be
 * PARKED, indefinitely. This is §8.9(3)'s "or a small admin action".
 *
 * **The request body names an EMAIL, not a user id.** The account is resolved
 * through the same `resolveClaimantIdentity` seam the claim grant uses
 * (`apps/api/src/lib/claimant-identity.ts`), which links an existing
 * `auth.users` row or provisions one — a connector-lane contact typically has no
 * AECi account yet, and requiring them to sign up first would reintroduce the
 * out-of-band round trip this action exists to remove. The cost is that the seam
 * needs `SUPABASE_SERVICE_ROLE_KEY`, so this endpoint reports **503
 * `DEPENDENCY_FAILURE`** on local dev exactly as the grant does.
 */
export const ProvisionVendorSeatSchema = z.object({
  email: z.string().email(),
  /** Recorded in the audit row's metadata; never emailed, never shown to the
   *  seat holder — the same internal-note convention as the claim reviewer's
   *  `reason` (`STAGE_2_VENDOR_PORTAL_SPEC.md` §9). */
  reason: z.string().max(500).optional(),
});
export type ProvisionVendorSeat = z.infer<typeof ProvisionVendorSeatSchema>;

/**
 * `DELETE /api/admin/vendors/:id/seats/:userId` body (AECI-1191). The reason is
 * required and lands in the `vendor_claim.seat_revoked` audit row. Since AECI-1159
 * it is shown to the vendor's remaining seats on a portal notice; with no seat
 * left, nothing is sent. `internalNote` is optional and never shown. The portal's
 * owner-only `DELETE /api/vendor/seats/:userId` takes no body.
 */
export const AdminRevokeSeatSchema = AdminOverrideReasonSchema.strict();
export type AdminRevokeSeat = z.infer<typeof AdminRevokeSeatSchema>;

/**
 * `POST /api/admin/vendors/:id/return-to-aeci` body (AECI-1415, ADR 0042): "Return
 * records to AECi". The one action that moves ownership back to AECi, for a mistaken
 * claim approval. `reason` is required (1 to 1,000 characters) and lands in the
 * `vendor.records_returned` audit row. `internalNote` is optional. No seat is left to
 * read either, because the endpoint refuses while the vendor holds one.
 */
export const AdminReturnRecordsSchema = AdminOverrideReasonSchema.strict();
export type AdminReturnRecords = z.infer<typeof AdminReturnRecordsSchema>;

/**
 * What the return handed back. The id lists are the records that are AECi's again,
 * so promote writes them on the next push: every product joined to the vendor that
 * no other owned vendor holds, and every live integration and evidenced pair it had
 * claimed. A retired claimed row keeps its claim and is not listed. This is the
 * payload the ownership message to the review app will carry (AECI-1418).
 */
export const AdminReturnRecordsResponseSchema = z.object({
  vendor_id: z.string().uuid(),
  owned_at: z.null(),
  product_ids: z.array(z.string()),
  integration_ids: z.array(z.string()),
  evidenced_pair_ids: z.array(z.string()),
  contests_rerouted: z.number().int().nonnegative(),
  /** The vendor's OPEN product proposals the return deleted (AECI-1416). Decided
   *  proposals stay. With the open row gone, a re-send of that ref creates the
   *  product normally, because the vendor is AECi's again. */
  discarded_proposal_ids: z.array(z.string()),
});
export type AdminReturnRecordsResponse = z.infer<typeof AdminReturnRecordsResponseSchema>;

/**
 * What a provision reports back.
 *
 * **`entitlement_granted` is `z.literal(false)`, not `z.boolean()`.** That is the
 * §8.9(2) fence expressed as a type: a future edit that composes this path with a
 * license writer (`lib/license.ts`) cannot report the truth without failing to
 * compile. It mirrors the `seat_not_granted: true` literal AECI-720 writes into
 * its own audit metadata, from the opposite direction — that endpoint says "I
 * granted no seat", this one says "I opened no entitlement".
 *
 * **`verified` is read back, never written.** No statement on this path names
 * `vendors`, so the flag is whatever it already was; it is on the wire so the
 * operator can see at a glance that provisioning did not flip `verified`.
 *
 * `is_pure_connector_vendor` / `product_roles` are the §8.8(1) payer test as it
 * stood at the moment of the write (AECI-738's shared derivation). They are
 * **recorded, never enforced** — `product_role` is curated upstream in the
 * review app, so a mis-roled record must not hard-block a legitimate operator.
 * The console warns; it does not gate. Same rule the claim queue's Grant/Reject
 * buttons follow (`STAGE_2_VENDOR_PORTAL_SPEC.md` §5.2 step 1).
 */
export const ProvisionVendorSeatResponseSchema = z.object({
  user_id: z.string(),
  vendor_id: z.string().uuid(),
  email: z.string(),
  /** `linked` = an `auth.users` row already owned this address; `invited` = one
   *  was provisioned. Audit-and-readout only, exactly as on the claim grant. */
  identity_outcome: z.enum(['linked', 'invited']),
  /** Whether a brand-new `profiles` row was written (a seat granted before the
   *  holder's first sign-in). */
  seat_created: z.boolean(),
  seat_owner: z.boolean(),
  /** Surfaced so the console can warn. A banned account is **not** refused here:
   *  ban policy is `PATCH /api/admin/reviewers/:id`'s (AECI-524), and the claim
   *  grant does not refuse one either — diverging would make two admin paths
   *  tell different stories about the same account. */
  banned: z.boolean(),
  /** `true` when nothing was written because the seat already read exactly this
   *  way — a 200 no-op with no `audit_log` row, following the
   *  `PATCH /api/admin/claims/:id/notes` rule that a trail of identical states is
   *  not a history. */
  noop: z.boolean(),
  entitlement_granted: z.literal(false),
  verified: z.boolean(),
  is_pure_connector_vendor: z.boolean(),
  product_roles: VendorProductRolesSchema,
});
export type ProvisionVendorSeatResponse = z.infer<typeof ProvisionVendorSeatResponseSchema>;

// ─── Brand asset removals (AECI-1618) ────────────────────────────────────────

/** One row the next run clears: a vendor-set logo on the company or one of its products. */
export const BrandAssetRowSchema = z.object({
  entity_type: z.enum(['vendor', 'product']),
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.string().min(1),
  /** Null when the vendor cleared its logo: the row is still vendor-set. */
  logo_url: z.string().nullable(),
  /** What replaces it. Null leaves the initial tile. */
  sourced_logo_url: z.string().nullable(),
});
export type BrandAssetRow = z.infer<typeof BrandAssetRowSchema>;

/**
 * One company on `GET /api/admin/brand-asset-removals`. `cause` is `metadata.cause` of its
 * `vendor.claim_ended` row. `limit_at` is 14 days past the claim end. `next_run_at` is the
 * run that will act: the next daily run, or with a hold the last run before `limit_at`.
 * `skipped_product_ids` are co-owned products another claimed vendor still holds.
 */
export const BrandAssetRemovalSchema = z.object({
  vendor_id: z.string().uuid(),
  vendor_slug: z.string().min(1),
  company_name: z.string().min(1),
  claim_ended_at: z.string().datetime(),
  cause: z.string().nullable(),
  hold_at: z.string().datetime().nullable(),
  limit_at: z.string().datetime(),
  next_run_at: z.string().datetime(),
  affected_rows: z.array(BrandAssetRowSchema),
  skipped_product_ids: z.array(z.string().uuid()),
});
export type BrandAssetRemoval = z.infer<typeof BrandAssetRemovalSchema>;

export const ListBrandAssetRemovalsResponseSchema = z.object({
  data: z.array(BrandAssetRemovalSchema),
});
export type ListBrandAssetRemovalsResponse = z.infer<typeof ListBrandAssetRemovalsResponseSchema>;

/** `POST` and `DELETE /api/admin/vendors/:id/brand-assets/hold`. The reason is required. */
export const AdminBrandAssetHoldSchema = z.object({ ...AdminOverrideReasonSchema.shape }).strict();
export type AdminBrandAssetHoldInput = z.infer<typeof AdminBrandAssetHoldSchema>;

export const AdminBrandAssetHoldResponseSchema = z.object({
  vendor_id: z.string().uuid(),
  hold_at: z.string().datetime().nullable(),
});
export type AdminBrandAssetHoldResponse = z.infer<typeof AdminBrandAssetHoldResponseSchema>;
