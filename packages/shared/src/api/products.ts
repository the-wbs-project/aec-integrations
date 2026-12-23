import { COMPANY_SIZE_BANDS, OWNERSHIP_TYPES } from './company-fact-vocabularies';
import { ConnectorKindSchema, connectorKindList } from './connector-kind-schema';
import { LogoReadUrlSchema } from './logo-read';
import { z } from 'zod';

import {
  LinkRefSchema,
  SubjectClaimStatusSchema,
  MaintenanceSchema,
  paginatedResponseSchema,
  PageQuerySchema,
  termSlugList,
  uuidList,
  VendorLinkSchema,
} from './common';
import { ProductFieldCaptionsSchema } from './field-captions';
import { UnderReviewSchema } from './hidden-fields';
import {
  IntegrationTermSchema,
  PoweredIntegrationItemSchema,
  ProductIntegrationItemSchema,
  SharedIntegrationItemSchema,
} from './integrations';
import { PublicReviewSchema } from './reviews';
import { SyncFactsSchema, WhatItSyncsSchema } from './sync-service';

/**
 * Product role enum. Mirrors the `product_role` column on the `products`
 * table (docs/DATABASE_SCHEMA.md §3).
 */
export const ProductRoleSchema = z.enum(['application', 'connector', 'hybrid']);

export type ProductRole = z.infer<typeof ProductRoleSchema>;

/**
 * Public sort key for `GET /api/products`. Phase 2 Spec §7.4: default
 * `created DESC`. Server-side maps `created → DESC`, `name → ASC`,
 * `updated → DESC` per the §7.4 default-direction rule.
 *
 * `rating` ("Highest rated") and `reviews` ("Most reviewed") are the two
 * review-driven sorts, both `DESC`. For `rating`, products whose rating is
 * hidden by the §5.5 gate (`review_count < 5`) sort **last** so the order
 * matches what the card actually displays — the gate lives in
 * `resolveProductOrderBy` (`apps/api/src/lib/sort.ts`).
 *
 * `integrations` ("Most integrations") was retired by AECI-636 PR-B. It was
 * `DESC` on `products.integration_count`, added by AECI-657, and a count of
 * integrations rewards exactly the shallow, oversold connectors AECi exists to
 * warn buyers about. A bookmarked `?sort=integrations` must never become a 400,
 * so the retired value is mapped to the default before the enum sees it. Any
 * OTHER unknown value still fails validation, as before.
 *
 * `name_prefix` (AECI-2501) is for a type-ahead picker, never a browse page: with a
 * `search`, names that START with the text come first, then names that only contain
 * it, each A to Z by `name` (case-insensitive) then `id`. Without a `search` it is
 * `name`. The browse pages do not offer it (`PRODUCT_SORT_KEYS`), and no other picker
 * asks for it, so their order is unchanged.
 */
export const RETIRED_PRODUCT_SORTS: readonly string[] = ['integrations'];

export const ProductSortSchema = z.preprocess(
  (value) =>
    typeof value === 'string' && RETIRED_PRODUCT_SORTS.includes(value) ? undefined : value,
  z.enum(['created', 'name', 'updated', 'rating', 'reviews', 'name_prefix']).default('created'),
);

export type ProductSort = z.infer<typeof ProductSortSchema>;

/**
 * Lean product shape returned by every list endpoint that surfaces products:
 * `GET /api/products`, related products on a product detail, products under a
 * category / audience / phase, and products on a vendor detail. The vendor
 * field is hydrated as `VendorLink` (id + display fields + logo) per Phase 2
 * Spec §7.2 so cards can render without a second fetch.
 *
 * `vendor` is nullable: `product_vendors` has no DB constraint forcing a
 * product to carry at least one link (AECI-115). When absent we surface `null`
 * and the SSR layer renders an empty state — rather than fabricating a sentinel
 * vendor that would render a broken `/vendors/unknown` link.
 */
export const ProductListItemSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.string().min(1),
  logo_url: LogoReadUrlSchema.nullable(),
  product_role: ProductRoleSchema,
  // AECI-2036 (`STAGE_1_5_SPEC.md` §13.13): Integration platform or Sync Service.
  // `null` is unclassified ("Connector"), and always `null` on an `application`
  // (`connectorKindFor`). Admin-set, never promoted. Not on the Algolia record yet
  // (AECI-1662), so a card built from a search hit carries `null`. No public label
  // reads it yet (AECI-2037). Defaulted so an older payload still parses.
  connector_kind: ConnectorKindSchema.nullable().default(null),
  vendor: VendorLinkSchema.nullable(),
  integration_count: z.number().int().min(0),
  review_count: z.number().int().min(0),
  rating_overall_avg: z.number().nullable(),
  rating_onboarding_avg: z.number().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export type ProductListItem = z.infer<typeof ProductListItemSchema>;

/**
 * One product's mark on the product page's integrations wheel (AECI-2018, ruling 64,
 * 2026-11-24). One entry per product the page product has an integration with, and one
 * for the page product itself, which the wheel's centre shows. In no order: the wheel
 * joins it to the rows by `product_id`.
 *
 * **The wheel only.** Ruling 64 lets a wheel tile show a product's logo whenever we hold
 * one, claimed or not. Every other surface keeps the AECI-1769 rule, so the rows in
 * `integrations_as_source` / `integrations_as_target` still carry `logo_url: null` for
 * an unclaimed partner, and no list, card, row or search record carries this shape.
 *
 * `logo_url` is a logo we may show (`publicLogoOf` in the API): a claimed product's stored
 * logo, the vendor's upload included; for an unclaimed product, the logo we sourced
 * ourselves, never a vendor upload left over from an ended claim (Vendor Terms 1.3,
 * ADR 0051). A removal on objection clears both, and the purge of `product:{partner}` it
 * sends repaints this page, which carries that tag. `claim_status` decides the
 * "Unclaimed" label in the wheel's card, and nothing else: no tile is marked, and nothing
 * orders, includes or sizes by it.
 */
export const WheelMarkSchema = z.object({
  product_id: z.string().uuid(),
  logo_url: LogoReadUrlSchema.nullable(),
  claim_status: SubjectClaimStatusSchema,
});

export type WheelMark = z.infer<typeof WheelMarkSchema>;

// `usefulness` moved to its own leaf module (AECI-963) so `./vendor` can reach it
// without dragging this file's `./reviews` + `./logo-read` imports onto the lazy
// `/vendor` chunk. Re-exported here because every existing import site names
// `./products`, and because it IS part of the product contract.
export {
  ProductUsefulnessSchema,
  UsefulnessGroupSchema,
  type ProductUsefulness,
  type UsefulnessGroup,
} from './usefulness';
// A re-export creates no local binding, and `ProductDetailSchema` below uses one.
import { ProductUsefulnessSchema } from './usefulness';

/**
 * Full product detail returned by `GET /api/products/:slug`. Embeds every
 * relation the detail page renders (taxonomy chips, integrations as source /
 * target, related products) so the page is a single fetch — Phase 2 Spec §7.2
 * forbids chain-fetching.
 */
export const ProductDetailSchema = ProductListItemSchema.extend({
  /**
   * The vendor card's one line (AECI-1310). Each value has passed the display rule in
   * `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.23. Sources stay on the vendor page.
   */
  vendor_facts: z.object({
    company_size: z.enum(COMPANY_SIZE_BANDS).nullable(),
    ownership_type: z.enum(OWNERSHIP_TYPES).nullable(),
  }),
  /** AECI-1618. Unclaimed pages carry the wording beside the logo. */
  claim_status: SubjectClaimStatusSchema,
  description: z.string().nullable(),
  /**
   * The one-line hero summary (AECI-2198). `null` means the hero falls back to the
   * clamped first paragraph of `description`, and the meta description to
   * `description`. Masked to `null` while AECi hides it (§11d.7). Never an Algolia
   * field, a search-card field or a ranking input.
   */
  summary: z.string().nullable(),
  website: z.string().url().nullable(),
  tool_integrations_url: z.string().url().nullable(),
  api_docs_url: z.string().url().nullable(),
  categories: z.array(LinkRefSchema),
  audiences: z.array(LinkRefSchema),
  phases: z.array(LinkRefSchema),
  // The fourth facet (§5.5a / AECI-541) — "what work does the company sell?".
  // SPARSE BY DESIGN: most products carry zero trades (a tag means the product
  // has trade-SPECIFIC value; horizontal platforms get none — TRADES_VOCABULARY.md
  // §1.1), so an empty array is the common, correct case, not missing data.
  trades: z.array(LinkRefSchema),
  // Narrative value grouped by audience/phase, distinct from the `audiences`/`phases`
  // facet LinkRef[] above. `null` when the source has nothing for either facet;
  // otherwise either facet array may be empty.
  usefulness: ProductUsefulnessSchema.nullable(),
  // Who wrote `usefulness` (AECI-1316): `products.usefulness_source` read
  // through. `'vendor'` means the product's vendor wrote it in the portal, and
  // the page labels the section "Written by {vendor}". `null` is AECi's own
  // copy, via promote. `'admin'` is reserved for an admin editor that does not
  // exist yet (ADR 0033). Defaulted so an older payload still parses.
  usefulness_source: z.enum(['vendor', 'admin']).nullable().default(null),
  integrations_as_source: z.array(ProductIntegrationItemSchema),
  integrations_as_target: z.array(ProductIntegrationItemSchema),
  /**
   * The integrations wheel's marks (AECI-2018, ruling 64): one per partner in the two
   * arrays above, and one for this product, for the wheel's centre. See `WheelMarkSchema`. Optional so an older payload, and a fixture
   * that predates the wheel, still parse. A missing entry shows the initial tile.
   */
  wheel_marks: z.array(WheelMarkSchema).optional(),
  // Integrations this product POWERS as the connector/mechanism
  // (`integrations.powered_by_product_id`), not as an endpoint — the edges a
  // connector-role product exists to provide (Stage 1.5 Addendum B). Row shape
  // is the list item plus `data_object_slugs` (AECI-1080, the hub's depth axis):
  // both endpoints are "other" products here, so there is no
  // `context_direction` — the row's `direction` is between `source` and
  // `target`, and grouping/presentation is a client concern.
  integrations_as_connector: z.array(PoweredIntegrationItemSchema),
  related_products: z.array(ProductListItemSchema),
  // The `product_extensions` relation, both directions (AECI-710 / Stage 1.5
  // §13.3b). `extension_of` is the hosts this product is built WITHIN;
  // `extensions` is the products built within this one. An extension runs
  // inside its host, so there is no boundary for data to cross: these are NOT
  // integrations, never enter an integrations list, and never reach
  // `integration_count` or any §13.5 lockstep site. Sorted by name.
  //
  // Defaulted because every non-production database holds zero rows today.
  extension_of: z.array(ProductListItemSchema).default([]),
  extensions: z.array(ProductListItemSchema).default([]),
  // The `module` relation (AECI-2344, `STAGE_1_5_SPEC.md` §14.9). A module runs on its
  // platform's API and tenant ("Part of {platform}"). Every field is defaulted, so an
  // older client parses a newer response and the reverse. None of them is an
  // integration count, and none reaches `integration_count` or a §13.5 lockstep site
  // (§14.11).
  //
  // `module_of`: the platform this product is a module of. `null` when it is none, or
  // when the platform is hidden.
  module_of: ProductListItemSchema.nullable().default(null),
  // `modules`: this product's modules, A to Z by `textAsc`, then `id`.
  modules: z.array(ProductListItemSchema).default([]),
  // `sibling_module_slugs`: the other modules of this module's platform. For cache tags
  // only (§14.12(a)): never rendered.
  sibling_module_slugs: z.array(z.string()).default([]),
  // `data_objects_held`: this product's effective data list (§14.5), in vocabulary
  // `display_order`. On a module, its stored list minus the platform's list. On a
  // platform, its own list. `[]` for a product in no family.
  data_objects_held: z.array(IntegrationTermSchema).default([]),
  // `platform_shared_data_objects`: on a module, the platform's list, the data every
  // module shares. `[]` elsewhere.
  platform_shared_data_objects: z.array(IntegrationTermSchema).default([]),
  // `integrations_through_platform`: the "Through {platform}" lane (§14.8): rows filed
  // on the platform or a sibling that move data this module holds, minus a row whose
  // partner already has a direct row here. By partner name, then id. Its length is the
  // lane's count, and no other field carries it.
  integrations_through_platform: z.array(SharedIntegrationItemSchema).default([]),
  // First page of approved reviews, newest-first, SSR'd into the cached product
  // page so the reviews section renders without a client round-trip (AECI-199 /
  // §5.4). `review_count` (inherited from ProductListItem) is the approved total
  // for paginating the rest via `GET /api/products/:slug/reviews`. The ≥5 gate
  // (§5.5) nulls `rating_overall_avg` / `rating_onboarding_avg` (inherited) when
  // `review_count < 5` — a single-review average is statistically misleading.
  reviews: z.array(PublicReviewSchema),
  // The REACHABLE tier's one number (AECI-892 / Stage 1.5 §13.7): how many more
  // products this one could be joined to through a connector, over and above the
  // delivered edges in the two arrays above. Feeds exactly one unattributed
  // sentence under the Integrations section and nothing else.
  //
  // It is NOT an integration count and must never be added to one. §13.5 is
  // categorical: reachable never counts — not in the section heading, not in
  // `integration_count`, not in a facet, not in the home stats. Publishing the
  // tail would bury the products with real integrations underneath it.
  //
  // Defaulted so a database with no connector rows — every non-production
  // environment today — parses as 0 rather than failing the schema.
  reachable_pair_count: z.number().int().min(0).default(0),
  // The maintenance marker's inputs (AECI-616). Detail-only — the marker renders in
  // the page header, never on a card, so `ProductListItem` deliberately doesn't carry
  // them. `last_reviewed_at` is `null` for almost every product; that renders bare
  // attribution, which is correct rather than missing.
  maintenance: MaintenanceSchema.default({ maintained_by: 'aeci', last_reviewed_at: null }),
  // The field captions per group, and AECi's corrections (AECI-1614). Unlike the
  // page-level marker above, each is backed by a real vendor write.
  captions: ProductFieldCaptionsSchema.optional(),
  // AECI-1238 (§11d.7): the product fields AECi hid while it checks them. Each is `null`
  // on this payload, and no "Corrected by" caption names it. Never the reason, note or
  // source. The vendor's hidden facts in `vendor_facts` are `null` too, silently.
  under_review: UnderReviewSchema,
  // AECI-2046 (ruling 15 on AECI-2035, `STAGE_1_5_SPEC.md` §13.13): the "What it
  // syncs" block. Both `null` unless the product is a Sync Service (`isSyncService`).
  // `sync_facts` is AECi-curated (admin-set, never promoted, never vendor-written);
  // it is `null` too when none of the three is recorded. `what_it_syncs` is the
  // record-type roll-up across the pairs it delivers (`apps/api/src/lib/what-it-syncs.ts`),
  // after the owner's answers (`STAGE_2_ATTESTATIONS_SPEC.md` §14.10). Optional, read
  // as `null`, so an older payload and a hand-built fixture still parse.
  sync_facts: SyncFactsSchema.nullable().optional(),
  what_it_syncs: WhatItSyncsSchema.nullable().optional(),
});

export type ProductDetail = z.infer<typeof ProductDetailSchema>;

/**
 * Query for `GET /api/products`. The four taxonomy dimensions
 * (`category_id` / `audience_id` / `phase_id` / `trade_id`) accept a
 * **comma-separated UUID list** for multi-select faceting (AECI-223) — **OR
 * within a dimension, AND across dimensions** — decoded to `string[]` by
 * `uuidList`. The param names are unchanged, so a single id (a detail-page
 * taxonomy chip link, or the browse-page facet sidebar's locked `{kind}_id`) is
 * just a one-element list. `vendor_id` stays a single UUID (a non-faceted scope, out
 * of scope for AECI-223).
 *
 * `category_slug` / `audience_slug` / `phase_slug` / `trade_slug` (AECI-1508)
 * filter one dimension by a single term **slug**. They exist for the browse
 * grid's lock: the slug is in the page URL, so the SSR resolver can fetch the
 * grid at the same time as the term instead of waiting for `term.id`. A slug
 * ANDs with any `{kind}_id` list on the same dimension, and an unknown slug is
 * an empty page, never a 404. Not a regex: the API only compares it for
 * equality, and a regex stricter than the seeded vocabulary would 400 a real
 * page.
 *
 * `category` / `audience` / `phase` / `trade` (AECI-2572) are the multi-select
 * filters by **slug list**: OR within a dimension, AND across, like the id lists.
 * The facet sidebar writes them, so the page URL holds slugs, not UUIDs. Each is
 * its own clause, so it ANDs with an id list or a `{kind}_slug` lock on the same
 * dimension. An unknown slug in the list matches nothing.
 */
const termSlug = z.string().min(1).max(200);

export const ProductsListQuerySchema = PageQuerySchema.extend({
  sort: ProductSortSchema,
  search: z.string().optional(),
  category_id: uuidList.optional(),
  audience_id: uuidList.optional(),
  phase_id: uuidList.optional(),
  trade_id: uuidList.optional(), // AECI-541 (trades facet, §5.5a)
  category_slug: termSlug.optional(), // AECI-1508 (browse-grid lock)
  audience_slug: termSlug.optional(),
  phase_slug: termSlug.optional(),
  trade_slug: termSlug.optional(),
  // AECI-2572 — the filter sidebar's multi-select, by slug: OR within a dimension,
  // AND across. These are the names the page URL carries (`?category=bim,mep`).
  category: termSlugList.optional(),
  audience: termSlugList.optional(),
  phase: termSlugList.optional(),
  trade: termSlugList.optional(),
  vendor_id: z.string().uuid().optional(),
  product_role: ProductRoleSchema.optional(),
  // AECI-1662 — the "Connector type" filter: a comma-separated list of kinds, OR
  // within the list. Matches what `connectorKindFor` reads, so only a `connector` or
  // `hybrid` with that stored kind. It filters and never sorts.
  connector_kind: connectorKindList.optional(),
  // `has_api_docs` was a filter here until AECI-534. A leftover `?has_api_docs=` is
  // stripped by this non-strict object: ignored, not refused (as `?verified=` is).
});

export type ProductsListQuery = z.infer<typeof ProductsListQuerySchema>;

export const ProductsListResponseSchema = paginatedResponseSchema(ProductListItemSchema);

export type ProductsListResponse = z.infer<typeof ProductsListResponseSchema>;
