import { LogoUrlSchema } from './logos';
import { z } from 'zod';

import { CAPABILITIES, ENTITLEMENT_STATUSES, TIERS } from '../entitlements';

import { HiddenFieldsSchema } from './hidden-fields';
import { LockedFieldsSchema } from './locked-fields';
import { VendorListingHiddenSchema } from './listing-hides';
import { ProductUsefulnessSchema } from './usefulness';
import { ProductSummarySchema } from './summary';
import { ConnectorKindSchema } from './connector-kind-schema';
import { ConnectorManagedBySchema } from './admin-connector-catalogs';
import { COMPANY_SIZE_BANDS, FUNDING_STAGES, OWNERSHIP_TYPES } from './company-fact-vocabularies';
import {
  DATA_OBJECT_VOCABULARY_SIZE,
  DataObjectTermRefSchema,
  VendorRelatedProductSchema,
} from './product-relations';

/**
 * Vendor-portal contracts (`/api/vendor/*`, AECI-520 / Stage 2), behind the
 * `requireVendor()` guard (`apps/api/src/lib/authz.ts`):
 *
 *   GET   /api/vendor/me             — the signed-in vendor's dashboard payload.
 *   PATCH /api/vendor/profile        — edit the caller's own vendor row.
 *   PATCH /api/vendor/products/:id   — edit one product the caller's vendor owns.
 *   GET   /api/vendor/seats          — the vendor's seat roster (read-only).
 *
 * Source of truth: `STAGE_2_VENDOR_PORTAL_SPEC.md` §4 (the surface + the authz
 * seam) and §6 (the dashboard that consumes it), `API_CONTRACTS.md` §6.14.
 *
 * Two invariants these schemas encode, both load-bearing:
 *
 * 1. **The allow-list IS the guard-rail.** Zod strips unknown keys, so a field
 *    that is absent from an `Update*Schema` can never be written by a vendor —
 *    `verified`, `promotion_status`, slugs, names, `research_status`,
 *    `priority_tier`, and every denormalized count stay AECi-owned.
 *    (The review app's notes, score and VQS columns are no longer declared at all,
 *    AECI-533.) Adding a field here grants a write; do it deliberately.
 * 2. **No vendor id crosses the wire.** Nothing in this module carries a target
 *    vendor id, because the Worker scopes every read and write by the session's
 *    `vendor_id` (there is no RLS behind it — ADR 0016). `PATCH
 *    /api/vendor/products/:id` takes a product id, and ownership of that product
 *    is proven server-side against the session before anything is written.
 *
 * Clearing vs leaving alone: every editable field is `.nullable().optional()`.
 * An ABSENT key leaves the column untouched; an explicit `null` clears it. The
 * taxonomy arrays are set-replacement — absent leaves the assignment alone, `[]`
 * clears it.
 *
 * i18n note: this package is framework-agnostic (no `$localize`) — the messages
 * below are for API consumers / logs; the Angular dashboard renders its own copy.
 */

// ─── Plan read shapes (moved from `admin-entitlements.ts`, AECI-1358) ─────────
//
// As built (AECI-1358, 2026-10-17): `api/admin-entitlements.ts` is deleted with the
// entitlement-table readers. These enums and the `GET /api/vendor/me` plan block
// moved here, the module that ships the block. The registry stays zod-free: this
// file imports FROM `../entitlements`, never the other way (§3.1 / §10 R11).

/**
 * The tier ladder as a wire enum — derived, so a new rung needs no edit here.
 *
 * **This is the READ shape.** It includes `unclaimed`, because the session block
 * (§4) and the grant summary (§6) must be able to *report* that a vendor has no
 * plan.
 */
export const EntitlementTierSchema = z.enum(TIERS);

/** The §2.2 status vocabulary as a wire enum — the same list as the DB CHECK. */
export const EntitlementStatusSchema = z.enum(ENTITLEMENT_STATUSES);

/** The capability vocabulary as a wire enum — derived, so a new capability id
 *  needs no edit here. Consumed by the §4 `GET /api/vendor/me` readout below. */
export const CapabilitySchema = z.enum(CAPABILITIES);

/**
 * The entitlement block on `GET /api/vendor/me` (§4 / AECI-611).
 *
 * Built entirely from `AuthenticatedSession` — the same `entitlementTier` the
 * write gate asserts on — so the dashboard's readout and the 403 it would get
 * from a write **cannot disagree**, and the block costs no extra round-trip.
 *
 * `tier` is always present and is `'unclaimed'` for a vendor with no live license
 * (fail-closed, §3.1). `status` / `period_end` are `null` when the vendor holds no
 * license at all — `null` means "no term on record", never "unknown". `capabilities` is the expansion of `tier` through
 * `TIER_CAPABILITIES`, shipped so the dashboard disables controls off one field
 * rather than re-deriving the ladder in the browser.
 *
 * **This block is never gated** (§4.3 / R13): a `revoked` or `expired`
 * plan still returns 200 here, carrying the downgraded values. Gating it
 * would 404 the whole dashboard — `vendorMeResolver` maps 401/403/404 onto a 404
 * render — and hide the renewal notice from exactly the cohort being billed.
 *
 * Required, not optional (R10): a missed construction site must fail
 * `validateResponseInDev` rather than ship as `undefined`.
 */
export const VendorEntitlementBlockSchema = z.object({
  tier: EntitlementTierSchema,
  status: EntitlementStatusSchema.nullable(),
  /** `null` = perpetual or no term on record, not "unknown". */
  period_end: z.string().nullable(),
  /**
   * When the plan ended (AECI-1218, `STAGE_2_PAID_TIERS_SPEC.md` §13.11): the
   * latest `ended_at` of the vendor's licenses since AECI-1355. The pilot-ended
   * banner's date line. `null` when the vendor holds no license, or a live one.
   */
  ended_at: z.string().nullable(),
  capabilities: z.array(CapabilitySchema),
});
export type VendorEntitlementBlock = z.infer<typeof VendorEntitlementBlockSchema>;

// ─── Field primitives ────────────────────────────────────────────────────────

/**
 * A vendor-supplied URL. Stricter than the review app's `z.string().nullish()`
 * (`promote.ts`) because this input is untrusted: `API_CONTRACTS.md` §7.1 —
 * "URLs validated as `http://` or `https://` only". Zod's `.url()` alone accepts
 * `javascript:` and `data:`, which would land in an `href` on a public page.
 */
const editableUrl = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine((value) => /^https?:\/\//i.test(value), {
    message: 'URL must start with http:// or https://',
  });

/** A short editable text column (`API_CONTRACTS.md` §7.2 — 200 chars). */
const shortText = z.string().trim().max(200);

/** A long editable text column (`API_CONTRACTS.md` §7.2 — 2000 chars). */
const longText = z.string().trim().max(2000);

/** A taxonomy term slug (`API_CONTRACTS.md` §7.1 — `[a-z0-9-]+`, max 100). */
const termSlug = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase letters, numbers, and hyphens');

/**
 * A taxonomy assignment: the FULL set for that facet, not a delta. Capped at 10
 * — a product in more than ten categories is a data-quality problem, not a
 * legitimate edit. Vendors may only assign terms that already exist; minting a
 * term stays an AECi curation act, so an unknown slug is a `VALIDATION_FAILED`.
 */
const termSlugList = z.array(termSlug).max(10);

/**
 * One "how teams use it" group a vendor is authoring (AECI-963).
 *
 * Looser than the STORED {@link UsefulnessGroupSchema} in `./products`, which
 * requires `slug` AND `name`: the client sends only the term `slug`, and the
 * server replaces it with the taxonomy row's canonical `{ slug, name }` so a
 * later term rename cannot leave the vendor's typed label behind. That mirrors
 * how promote resolves the same field (`REVIEW_APP_PROMOTE_API.md` §3.3) — with
 * one deliberate difference recorded in the handler: promote DROPS an
 * unresolvable group, this surface rejects the request.
 *
 * `points` is capped at 8 to match the review app's own `update_product` cap, and
 * each point at 200 chars because these render as list items, not paragraphs.
 * The `.min(1)` floor is not cosmetic — `UsefulnessGroupSchema` enforces it on
 * the stored value too, so a group the vendor emptied must be DELETED by the
 * client, never saved with `points: []`.
 */
const VendorUsefulnessGroupSchema = z.object({
  slug: termSlug,
  points: z.array(shortText.min(1)).min(1).max(8),
});

/**
 * The full "how teams use it" value for a product: the complete replacement, not
 * a delta, exactly like the taxonomy arrays above.
 *
 * Ten groups per facet matches {@link termSlugList}'s cap and bounds the audit
 * row, which carries both the before and after state (§26.1). Either facet may
 * be empty; send `null` to clear the section entirely.
 */
export const VendorUsefulnessSchema = z.object({
  audiences: z.array(VendorUsefulnessGroupSchema).max(10),
  phases: z.array(VendorUsefulnessGroupSchema).max(10),
});
export type VendorUsefulnessInput = z.infer<typeof VendorUsefulnessSchema>;

// ─── Entity shapes ───────────────────────────────────────────────────────────

/**
 * The caller's own vendor row, as the portal sees it. A superset of the public
 * `VendorDetail` in the fields the vendor may edit, and it deliberately includes
 * the AECi-owned `verified` bit as READ-ONLY state — the dashboard shows
 * verification status but can never toggle it (`STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §6: "the badge itself is AECi-controlled, not vendor-toggled").
 */
export const VendorAccountSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  company_name: z.string().min(1),
  verified: z.boolean(),

  description: z.string().nullable(),
  website: z.string().nullable(),
  headquarters: z.string().nullable(),
  founded_year: z.number().int().nullable(),
  ownership_type: z.enum(OWNERSHIP_TYPES).nullable(),
  parent_company: z.string().nullable(),
  company_size: z.enum(COMPANY_SIZE_BANDS).nullable(),
  funding_stage: z.enum(FUNDING_STAGES).nullable(),
  contact_email: z.string().nullable(),
  phone_number: z.string().nullable(),
  logo_url: z.string().nullable(),

  linkedin_url: z.string().nullable(),
  x_url: z.string().nullable(),
  facebook_url: z.string().nullable(),
  instagram_url: z.string().nullable(),
  youtube_url: z.string().nullable(),
  crunchbase_url: z.string().nullable(),
  wiki_url: z.string().nullable(),
  github_org: z.string().nullable(),

  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),

  // AECI-1237 (§11d.5). The fields AEC Integrations corrected and locked, with the
  // vendor-visible reason. The profile form renders them read-only. Absent reads as
  // none locked.
  locked_fields: LockedFieldsSchema,

  // AECI-1238 (§11d.7). The fields AECi has hidden from the public page while it checks
  // them, with the vendor-visible reason and the source. The fields stay editable: a
  // save that changes one ends its hide. Absent reads as none hidden.
  hidden_fields: HiddenFieldsSchema,

  // AECI-1238 (§11d.6). Set while AECi has hidden the company from the public site:
  // when, why (the kind) and the vendor-visible reason. Never the internal note.
  // The portal keeps working while it is set.
  hidden: VendorListingHiddenSchema.nullable(),
});
export type VendorAccount = z.infer<typeof VendorAccountSchema>;

/**
 * One product the caller's vendor owns (a `product_vendors` join row). Carries
 * the editable content plus the taxonomy assignment, so the dashboard can render
 * an edit form from one payload. `is_primary` mirrors `product_vendors.is_primary`
 * and is AECi-owned. Counts and ratings are read-only context.
 */
export const VendorProductSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.string().min(1),
  is_primary: z.boolean(),

  description: z.string().nullable(),
  // AECI-2198. The one-line hero summary; null shows the clamped description.
  summary: z.string().nullable(),
  website: z.string().nullable(),
  tool_integrations_url: z.string().nullable(),
  api_docs_url: z.string().nullable(),
  logo_url: z.string().nullable(),

  // AECI-963. The STORED shape (canonical `{slug, name}` per group), not the
  // `VendorUsefulnessSchema` write shape — the form renders the names it was
  // given rather than re-deriving them from the taxonomy payload.
  usefulness: ProductUsefulnessSchema.nullable(),

  category_slugs: z.array(z.string()),
  audience_slugs: z.array(z.string()),
  phase_slugs: z.array(z.string()),
  // SPARSE BY DESIGN, and the only facet that usually reads empty: a trade tag
  // means the product has trade-SPECIFIC value, so horizontal platforms carry
  // none (`TRADES_VOCABULARY.md` §1.1). An empty array is the intended answer
  // for most products, never missing data.
  trade_slugs: z.array(z.string()),

  // AECI-2345 (`STAGE_1_5_SPEC.md` §14.7). The data list as stored, in vocabulary
  // `display_order`, under its PATCH key. Only a module or a platform carries one. The
  // three relation fields beside it take their names from `ProductDetail` (§14.9) and
  // are read-only here: AECi sets the link (ruling 3 on AECI-2340). `module_of` is the
  // platform this product is part of; `modules` this product's modules, A to Z;
  // `platform_shared_data_objects` the platform's own list on a module, which the
  // module's picker leaves out (§14.5). All defaulted so an older payload still parses.
  data_object_slugs: z.array(z.string()).default([]),
  module_of: VendorRelatedProductSchema.nullable().default(null),
  modules: z.array(VendorRelatedProductSchema).default([]),
  platform_shared_data_objects: z.array(DataObjectTermRefSchema).default([]),

  product_role: z.string(),
  // AECI-2036 (`STAGE_1_5_SPEC.md` §13.13): AECi's classification of this connector,
  // read-only for the vendor. `null` is unclassified, and always `null` on an
  // `application`. Defaulted so an older payload still parses.
  connector_kind: ConnectorKindSchema.nullable().default(null),
  // AECI-2044: `true` when this is a `connector` product AECi holds a connector
  // catalogue for (`connector_catalogs`, the Catalog tab's read). Only such a product
  // is the §8.9 catalogue-maintenance seat's (`isCatalogueProduct` in the portal).
  // Defaulted so an older payload still parses.
  has_connector_catalog: z.boolean().default(false),
  // AECI-2206: who maintains that catalogue (`connector_catalogs.managed_by`): `review`
  // while AEC Integrations does, `vendor` once it is handed to the vendor. `null` when
  // `has_connector_catalog` is false. The portal shows the Catalog tab, the overview's
  // catalog link and the plan panel's `catalogue` state only on `vendor`. Defaulted so
  // an older payload still parses, and reads as no tab.
  connector_catalog_managed_by: ConnectorManagedBySchema.nullable().default(null),
  integration_count: z.number().int().min(0),
  review_count: z.number().int().min(0),
  updated_at: z.string().datetime(),

  // AECI-1214 (`STAGE_2_PAID_TIERS_SPEC.md` §13.7). This product's plan. Product
  // screens gate on it through `productCan`, never on `me.entitlement`. Since
  // AECI-1355 the server builds it per product from the product's own license
  // (`productPlan` in `apps/api/src/lib/authz.ts`), so this and the server gate
  // read the same field.
  plan: VendorEntitlementBlockSchema,

  // AECI-1237 (§11d.5). As on `VendorAccountSchema`: the product fields AECi locked.
  locked_fields: LockedFieldsSchema,

  // AECI-1238 (§11d.7). As on `VendorAccountSchema`: the product fields AECi hid.
  hidden_fields: HiddenFieldsSchema,

  // AECI-1238 (§11d.6). As on `VendorAccountSchema`: set while this product is hidden.
  hidden: VendorListingHiddenSchema.nullable(),
});
export type VendorProduct = z.infer<typeof VendorProductSchema>;

/**
 * A claim/correction request touching this vendor or one of its products
 * (`vendor_requests`), so the dashboard can show "we're looking at it". The
 * free-text `body` and the submitter's identity are deliberately NOT here —
 * a correction may be filed by a member of the public, and the vendor has no
 * business reading who or what verbatim.
 */
export const VendorRequestSummarySchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['claim', 'correction']),
  target_type: z.enum(['product', 'vendor']),
  target_id: z.string().uuid(),
  status: z.enum(['open', 'in_review', 'resolved', 'rejected']),
  created_at: z.string().datetime(),
  resolved_at: z.string().datetime().nullable(),
});
export type VendorRequestSummary = z.infer<typeof VendorRequestSummarySchema>;

/**
 * One seat on this vendor. Multi-seat is flat in ONE sense and no longer flat in
 * another (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6 + §11a): every seat has identical
 * DATA capabilities, but AECI-664 split out an `owner` bit that gates seat
 * management alone. A seat arrives either from an AECi claim grant (owner) or by
 * redeeming an owner's invite (not an owner) — the bound that stops one reviewed
 * human seeding an unbounded chain of unreviewed ones.
 *
 * `email` lives in Supabase `auth.users`, not D1, and is resolved through the
 * privileged admin seam. It degrades to `null` when the service-role key is
 * absent (local dev), never a 500.
 *
 * `banned` reflects `profiles.banned_at` — a banned seat still appears on the
 * roster (per-seat ban never touches `vendors.verified`, §7) so co-admins can
 * see why a colleague is locked out.
 */
export const VendorSeatSchema = z.object({
  user_id: z.string().uuid(),
  display_name: z.string().nullable(),
  email: z.string().nullable(),
  banned: z.boolean(),
  created_at: z.string().datetime(),
  /** This seat is the CALLER's own (AECI-664). Server-computed: the roster has no
   *  other way to know, and the surface needs it twice — to label the row "you",
   *  and to hide a Remove button the API would 422 anyway (nobody removes
   *  themselves; leaving is a support conversation, not a button that can strand
   *  a vendor). */
  is_self: z.boolean(),
  /** This seat may invite and remove — `profiles.seat_owner` (§11a). On the
   *  roster so a member can see WHO to ask, which is the whole reason the
   *  non-owner copy can name a person instead of saying "contact support". */
  owner: z.boolean(),
});
export type VendorSeat = z.infer<typeof VendorSeatSchema>;

// ─── GET /api/vendor/me ──────────────────────────────────────────────────────

/**
 * The dashboard payload. One round-trip renders the whole surface: the vendor,
 * everything it owns, the state of any request against it, and how many seats
 * share the account. The seat ROSTER is a separate call (`GET /api/vendor/seats`)
 * because it needs the Supabase email lookup and the dashboard's first paint
 * shouldn't wait on it.
 *
 * `entitlement` (AECI-611, `STAGE_2_PAID_TIERS_SPEC.md` §4) rides along for free:
 * it is built from the session the guard already loaded, so it costs no query.
 * It is REQUIRED — this read is never gated (§4.3), so every caller gets a block,
 * and a lapsed vendor gets the downgraded one rather than a 404 dashboard.
 */
export const VendorMeResponseSchema = z.object({
  vendor: VendorAccountSchema,
  products: z.array(VendorProductSchema),
  requests: z.array(VendorRequestSummarySchema),
  seat_count: z.number().int().min(1),
  /** The CALLER's seat is an owner seat: `profiles.seat_owner` (decision 10 of
   *  `VENDOR_SIGNUP_PROCESS.md` §2; AECI-1387). The portal hides the Billing tab from
   *  member seats on it. A display hint only: every owner route re-reads the bit
   *  through `requireSeatOwner()`. */
  seat_owner: z.boolean(),
  entitlement: VendorEntitlementBlockSchema,
  /** The tier's release switch for private row threads (AECI-1553,
   *  `STAGE_2_ATTESTATIONS_SPEC.md` §15.16): `THREADS_ENABLED` is exactly `"true"`.
   *  False means every vendor thread route answers `404`, so the portal shows no
   *  thread panel, no Conversations entry and no thread page, and requests none. */
  threads_enabled: z.boolean(),
});
export type VendorMeResponse = z.infer<typeof VendorMeResponseSchema>;

// ─── PATCH /api/vendor/profile ───────────────────────────────────────────────

/**
 * The vendor-editable fields on `vendors`. Everything absent from this object is
 * AECi-owned — most importantly `slug`, `company_name`, `verified`,
 * and `promotion_status`.
 *
 * The review app's research columns (`source_url`, `admin_notes`, the VQS scores) are
 * not declared on `vendors` since AECI-533, so nothing here can name them.
 */
export const UpdateVendorProfileSchema = z
  .object({
    description: longText.nullable().optional(),
    website: editableUrl.nullable().optional(),
    headquarters: shortText.nullable().optional(),
    founded_year: z.number().int().min(1800).max(2100).nullable().optional(),
    ownership_type: z.enum(OWNERSHIP_TYPES).nullable().optional(),
    parent_company: shortText.nullable().optional(),
    company_size: z.enum(COMPANY_SIZE_BANDS).nullable().optional(),
    funding_stage: z.enum(FUNDING_STAGES).nullable().optional(),
    contact_email: z.string().trim().toLowerCase().email().max(200).nullable().optional(),
    phone_number: shortText.nullable().optional(),
    logo_url: LogoUrlSchema.nullable().optional(),

    linkedin_url: editableUrl.nullable().optional(),
    x_url: editableUrl.nullable().optional(),
    facebook_url: editableUrl.nullable().optional(),
    instagram_url: editableUrl.nullable().optional(),
    youtube_url: editableUrl.nullable().optional(),
    crunchbase_url: editableUrl.nullable().optional(),
    wiki_url: editableUrl.nullable().optional(),
    github_org: shortText.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (Object.keys(value).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: 'Request must change at least one field',
      });
    }
  });
export type UpdateVendorProfileInput = z.infer<typeof UpdateVendorProfileSchema>;

/** `PATCH /api/vendor/profile` echoes the vendor's post-edit state. */
export const UpdateVendorProfileResponseSchema = z.object({ vendor: VendorAccountSchema });
export type UpdateVendorProfileResponse = z.infer<typeof UpdateVendorProfileResponseSchema>;

// ─── PATCH /api/vendor/products/:id ──────────────────────────────────────────

/**
 * The vendor-editable fields on an owned `products` row, plus taxonomy
 * assignment. `name`/`slug` are NOT editable — renaming a product breaks its
 * URL, its Algolia record, and every inbound link, so a rename stays a
 * correction request. Research/priority/score columns and the denormalized counts
 * are all AECi-owned. (`has_api_docs` was on this list until AECI-534 removed it.)
 *
 * `usefulness` USED to be on that AECi-owned list and no longer is (AECI-963 /
 * ADR 0033). It is the one field here whose ownership MOVES on first write: until
 * a vendor saves it the review app owns it and every promote overwrites it, and
 * from the first save onward `products.usefulness_source` fences promote off the
 * column permanently. That is the `logo_source` mechanism (AECI-955 / ADR 0032)
 * applied to narrative copy — see `STAGE_2_5_SPEC.md` §12. A license ending does not
 * lift the fence (AECI-1414, ruling on AECI-1341).
 */
export const UpdateVendorProductSchema = z
  .object({
    description: longText.nullable().optional(),
    // AECI-2198. One line, at most 155 characters after trimming; empty clears it.
    summary: ProductSummarySchema.optional(),
    website: editableUrl.nullable().optional(),
    tool_integrations_url: editableUrl.nullable().optional(),
    api_docs_url: editableUrl.nullable().optional(),
    logo_url: LogoUrlSchema.nullable().optional(),
    // AECI-963. Full replacement, like the taxonomy arrays and unlike the scalar
    // columns above: there is no way to patch one group without resending the
    // rest, because a group has no stable id. `null` clears the section.
    usefulness: VendorUsefulnessSchema.nullable().optional(),

    category_slugs: termSlugList.optional(),
    audience_slugs: termSlugList.optional(),
    phase_slugs: termSlugList.optional(),
    // The fourth facet (AECI-538). Same shape and same cap as its siblings —
    // deliberately NOT stricter. The `trade` vocabulary is closed and governed,
    // so resolution stays find-only (an unknown slug is a `VALIDATION_FAILED`
    // exactly as for the other three), but WHICH of the 34 terms describe a
    // product is the vendor's call to make and defend, not ours to ration. The
    // over-tagging risk is real — trades are the highest-leverage discovery
    // facet — and it is accepted deliberately: the write is audited and
    // reversible, and challenging a suspicious change is a review workflow we
    // have chosen not to build yet.
    trade_slugs: termSlugList.optional(),
    // AECI-2345 (`STAGE_1_5_SPEC.md` §14.7). The data a module or a platform holds: the
    // FULL list, find-only against the closed `data_object` vocabulary, capped at the
    // vocabulary's size because a platform may hold most of it. On the Free plan
    // (`product.listing.edit`): it says what the product holds, which is accuracy, not
    // promotion. The first write fences promote off the list (`data_objects_source`).
    data_object_slugs: z.array(termSlug).max(DATA_OBJECT_VOCABULARY_SIZE).optional(),
  })
  .superRefine((value, ctx) => {
    if (Object.keys(value).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: 'Request must change at least one field',
      });
    }
  });
export type UpdateVendorProductInput = z.infer<typeof UpdateVendorProductSchema>;

/** `PATCH /api/vendor/products/:id` echoes the product's post-edit state. */
export const UpdateVendorProductResponseSchema = z.object({ product: VendorProductSchema });
export type UpdateVendorProductResponse = z.infer<typeof UpdateVendorProductResponseSchema>;

// ─── Vendor product create (AECI-1424) ───────────────────────────────────────
//
//   POST /api/vendor/products
//
// `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.8. An owner seat of a company that owns its
// record adds a product the catalog does not have. Ruled 2026-10-22: the body carries
// the Free fields only, because a new product holds no license, and the edit route
// would refuse the rest (`PRODUCT_FIELD_CAPABILITIES`). The owner adds trades,
// audiences, phases, the two doc URLs and "How teams use it" on the product's tabs.

/** The longest product name a vendor may type, the short-text cap (§7.2). */
export const VENDOR_PRODUCT_NAME_MAX = 200;

/**
 * The create body. `.strict()`, unlike the edit schema: any other key is a `400`.
 * That refuses the paid fields AND the curation columns promote's projection carries
 * (`research_status`, `priority_tier`, `product_role`, …), so a vendor cannot set what
 * AECi owns by naming it.
 */
export const CreateVendorProductSchema = z
  .object({
    name: shortText.min(1, 'Enter the product name').max(VENDOR_PRODUCT_NAME_MAX),
    description: longText.optional(),
    // AECI-2198. Free, like `description`: one line, at most 155 characters.
    summary: ProductSummarySchema.optional(),
    website: editableUrl.optional(),
    logo_url: LogoUrlSchema.optional(),
    // Find-only: an unknown slug is a `VALIDATION_FAILED`, as on the edit route.
    category_slugs: termSlugList.optional(),
  })
  .strict();
export type CreateVendorProductInput = z.infer<typeof CreateVendorProductSchema>;

/**
 * Something already on record under the company with the same name, trimmed and
 * case-insensitive. A warning only: the create is never refused for it (§4.7.2's
 * rule, ruled 2026-10-22).
 */
export const VendorProductDuplicateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('product'), id: z.string(), name: z.string(), slug: z.string() }),
  z.object({ kind: z.literal('proposal'), id: z.string(), name: z.string() }),
]);
export type VendorProductDuplicate = z.infer<typeof VendorProductDuplicateSchema>;

/** `POST /api/vendor/products` → `201`. */
export const CreateVendorProductResponseSchema = z.object({
  product: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
  possible_duplicates: z.array(VendorProductDuplicateSchema),
});
export type CreateVendorProductResponse = z.infer<typeof CreateVendorProductResponseSchema>;

// ─── "Looks right" (AECI-1216) ───────────────────────────────────────────────
//
//   POST /api/vendor/profile/review
//   POST /api/vendor/products/:id/review
//   POST /api/vendor/products/:id/integrations/review
//
// `STAGE_2_PAID_TIERS_SPEC.md` §13.8 and §13.9. Each records "checked, nothing to
// change". The edit schemas above refuse an empty save, so these routes are the only
// way to stamp a review with no content edit. Seat-only: no capability, every plan.

/**
 * The request body of all three "Looks right" routes: an empty JSON object, or no
 * body at all (the handler reads a missing body as `{}`).
 *
 * `.strict()`, unlike the edit schemas above, which strip unknown keys. Stripping
 * would turn `{ "description": "…" }` sent here by mistake into a silent review
 * stamp with the edit thrown away. A 400 tells the caller it used the wrong route.
 */
export const ReviewVendorRecordSchema = z.object({}).strict();
export type ReviewVendorRecordInput = z.infer<typeof ReviewVendorRecordSchema>;

/** `POST /api/vendor/profile/review` echoes the new `vendors.last_reviewed_at`. */
export const ReviewVendorProfileResponseSchema = z.object({
  last_reviewed_at: z.string().datetime(),
});
export type ReviewVendorProfileResponse = z.infer<typeof ReviewVendorProfileResponseSchema>;

/** `POST /api/vendor/products/:id/review` echoes the new `products.last_reviewed_at`. */
export const ReviewVendorProductResponseSchema = z.object({
  product_id: z.string().uuid(),
  last_reviewed_at: z.string().datetime(),
});
export type ReviewVendorProductResponse = z.infer<typeof ReviewVendorProductResponseSchema>;

/**
 * `POST /api/vendor/products/:id/integrations/review` echoes the new
 * `products.integrations_reviewed_at` and how many rows it stamped.
 *
 * `stamped_count` counts `integrations` and `connector_evidenced_pairs` rows together.
 * Zero is a normal answer: a vendor that maintains no row on this product still
 * completes the checklist step (§13.9), and nothing else is written.
 */
export const ReviewVendorProductIntegrationsResponseSchema = z.object({
  product_id: z.string().uuid(),
  integrations_reviewed_at: z.string().datetime(),
  stamped_count: z.number().int().min(0),
});
export type ReviewVendorProductIntegrationsResponse = z.infer<
  typeof ReviewVendorProductIntegrationsResponseSchema
>;

// ─── GET /api/vendor/seats ───────────────────────────────────────────────────

/**
 * A pending seat invite (AECI-664 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a).
 *
 * **The `token` is never in this payload.** The roster is readable by every seat
 * on the vendor, and a token is the redeem handle — putting it here would let any
 * seat redeem an invite addressed to somebody else's mailbox. The only place a
 * token appears is the invite email itself; revoking uses the row `id`.
 *
 * `email` IS here, unlike on `VendorSeat`: an invite has no account behind it
 * yet, so the address is the only thing that identifies it, and the person who
 * typed it already knows it.
 */
export const VendorSeatInviteSchema = z.object({
  id: z.string().uuid(),
  email: z.string(),
  /** `display_name` of the seat that sent it; `null` once that account is erased
   *  (the FK is `ON DELETE SET NULL` — the invite outlives its sender). */
  invited_by: z.string().nullable(),
  expires_at: z.string().datetime(),
  created_at: z.string().datetime(),
});
export type VendorSeatInvite = z.infer<typeof VendorSeatInviteSchema>;

/**
 * An invite as seen by the OWNER who can act on it (AECI-927) — the base plus the
 * two fields that only mean something to a caller holding the re-send control.
 *
 * Split rather than folded into the base because the base has two other consumers
 * — the admin user detail and the admin vendor detail — and **neither has a
 * re-send action**. Shipping them `can_resend` would put a permission claim on a
 * surface that cannot honour it, which is the same category of mistake as
 * re-deriving `can_manage_seats` in the browser. The `.extend()` idiom is
 * `AdminUserPendingInviteSchema`'s, for the same reason.
 */
export const ManageableSeatInviteSchema = VendorSeatInviteSchema.extend({
  /** When it was last RE-sent; `null` means it has only ever gone out once, at
   *  `created_at`. Render `last_sent_at ?? created_at` — a surface that reads
   *  this alone reports "never sent" for every invite nobody re-sent. */
  last_sent_at: z.string().datetime().nullable(),
  /**
   * May the CALLER re-send this invite right now, and if not, why not?
   * Server-computed, for the same reason `can_manage_seats` is: the two send caps
   * (a per-invite cooldown and a lifetime send limit) are server policy, and a
   * client that re-derived them would hold a second copy of the numbers that
   * drifts.
   *
   * **The reason travels, not just a boolean.** A disabled control with no
   * explanation is a dead end, and the two refusals need opposite copy: a
   * cooldown resolves on its own in minutes, while a spent invite never does and
   * has to point the owner at revoke-and-re-invite. Collapsing them to
   * `can_resend: false` would make that distinction unrenderable.
   *
   * Time-dependent, so it goes stale in a tab left open — deliberately in the
   * safe direction. A stale `cooling_down` disables the control slightly too long
   * until the next roster read; a stale `ok` earns the 429 the surface already
   * renders. Neither can grant anything: the handler re-runs this same verdict.
   */
  resend_state: z.enum(['ok', 'cooling_down', 'send_limit']),
});
export type ManageableSeatInvite = z.infer<typeof ManageableSeatInviteSchema>;

/**
 * A claim on this company that was routed to its owners (AECI-1368,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10): someone asked to join, and the
 * company already has an unbanned owner seat, so the owners decide first. AECi
 * steps in if they have not decided within 7 days.
 *
 * **Claimant PII.** The server returns these to OWNER seats only; every other
 * seat gets an empty array. The fields are what the claimant typed on the claim
 * form and nothing the reviewer adds (no domain signal, no admin notes).
 */
/** How long a company's owners have to decide a claim routed to them before AECi
 *  takes it over (AECI-1368, `docs/VENDOR_SIGNUP_PROCESS.md` decision 4). One number
 *  for the fallback cron, the owner email, the Seats list and the admin queue. */
export const CLAIM_OWNER_REVIEW_DAYS = 7;

/** The instant AECi takes a routed claim over: `routed_to_owners_at` plus
 *  {@link CLAIM_OWNER_REVIEW_DAYS}. ISO in, ISO out. */
export function claimOwnerReviewDeadline(routedToOwnersAt: string): string {
  return new Date(
    Date.parse(routedToOwnersAt) + CLAIM_OWNER_REVIEW_DAYS * 86_400_000,
  ).toISOString();
}

export const PendingSeatClaimSchema = z.object({
  id: z.string().uuid(),
  submitter_name: z.string().nullable(),
  /** The role a claim stored before AECI-1649 gave. Null on newer claims. Kept on the
   *  wire so a portal bundle loaded before that change still parses the response. */
  submitter_role: z.string().nullable(),
  /** The claimant's title, else the pre-AECI-1649 role (`claimantTitle`). Optional so
   *  a response from an API older than this field still parses. */
  submitter_title: z.string().nullable().optional(),
  /** The work email the claimant gave. Accepting sends the seat invite here. */
  submitter_email: z.string(),
  submitter_linkedin_url: z.string().nullable(),
  /** The claim form's "Additional comments" (`vendor_requests.body`). */
  comments: z.string(),
  created_at: z.string().datetime(),
  /** When it was routed to the owners. AECi takes it over 7 days after this. */
  routed_to_owners_at: z.string().datetime(),
  /** The product page the claim was sent from, or null. */
  context_product_name: z.string().nullable(),
});
export type PendingSeatClaim = z.infer<typeof PendingSeatClaimSchema>;

/**
 * The vendor's seat roster. A bare object — the list is bounded by how many seats
 * a vendor has, so it is never paginated at launch.
 *
 * **Never capability-gated** (`STAGE_2_PAID_TIERS_SPEC.md` §4.3 — an acceptance
 * criterion with its own test): a vendor whose entitlement lapsed must still be
 * able to see and manage who has access.
 */
export const ListVendorSeatsResponseSchema = z.object({
  seats: z.array(VendorSeatSchema),
  /** Live invites (neither accepted nor revoked, not past `expires_at`). */
  pending_invites: z.array(ManageableSeatInviteSchema),
  /**
   * Whether the CALLER may invite and remove — `profiles.seat_owner` (§11a).
   * Server-computed and shipped so the UI's enabled state and the 403 its write
   * would get cannot disagree; the surface never re-derives it from the roster.
   */
  can_manage_seats: z.boolean(),
  /**
   * Open claims routed to this company's owners (AECI-1368), oldest first. Owner
   * seats only: a member seat, or any caller where `can_manage_seats` is false,
   * gets `[]`, because each row carries the claimant's contact details.
   */
  pending_claims: z.array(PendingSeatClaimSchema),
});
export type ListVendorSeatsResponse = z.infer<typeof ListVendorSeatsResponseSchema>;

// ─── POST /api/vendor/seats/claims/:id/accept | decline ──────────────────────

/**
 * `201` from accept (AECI-1368): the seat invite the accept issued to the
 * claimant's address, so the roster can move the row from "Wants to join" to
 * the pending invites without refetching. Decline returns `204`.
 *
 * `invite_sent` is `true` when accept created the invite and mailed it, and
 * `false` when the address already had a live invite: accept resolved the claim
 * against that one and sent no email, so the UI must not say it did.
 */
export const AcceptSeatClaimResponseSchema = z.object({
  invite: ManageableSeatInviteSchema,
  invite_sent: z.boolean(),
});
export type AcceptSeatClaimResponse = z.infer<typeof AcceptSeatClaimResponseSchema>;

// ─── POST /api/vendor/seats/invites ──────────────────────────────────────────

/**
 * Invite a colleague. The ONLY field is the address: the vendor is the session's
 * (`requireVendor()`), the sender is the session's, and expiry is server policy.
 * Anything else here would be a client-supplied value on an authorization path.
 */
export const CreateSeatInviteSchema = z.object({
  email: z.string().trim().min(3).max(320).email(),
});
export type CreateSeatInviteInput = z.infer<typeof CreateSeatInviteSchema>;

/** `201` — echoes the created invite so the roster can append without refetching. */
export const CreateSeatInviteResponseSchema = z.object({ invite: ManageableSeatInviteSchema });
export type CreateSeatInviteResponse = z.infer<typeof CreateSeatInviteResponseSchema>;

// ─── POST /api/vendor/seats/invites/:id/resend ───────────────────────────────

/**
 * `200` — echoes the invite AFTER the re-send (AECI-927).
 *
 * There is no request schema, and that absence is the same argument
 * `CreateSeatInviteSchema` makes in the other direction: the invite is named by
 * the path, the vendor is the session's, and the new expiry is server policy, so
 * a body could only carry a client-supplied value on an authorization path.
 *
 * The echo matters more here than on create, because a re-send CHANGES fields
 * the caller is already displaying — `expires_at` moves forward and `can_resend`
 * flips false for the cooldown. Returning the row lets the surface reconcile
 * without inventing either value locally.
 */
export const ResendSeatInviteResponseSchema = z.object({ invite: ManageableSeatInviteSchema });
export type ResendSeatInviteResponse = z.infer<typeof ResendSeatInviteResponseSchema>;

// ─── GET/POST /api/seat-invites/:token ───────────────────────────────────────

/**
 * What the invitee sees BEFORE accepting — deliberately thin.
 *
 * The token is in a URL, so treat everything behind it as semi-public: this
 * names the company and nothing else. No inviter identity, no seat roster, no
 * product list. `email` is echoed because the page has to be able to say *which*
 * address must be signed in, which is exactly the mismatch the redeemer needs
 * explained; it is the address they were already sent the link at.
 *
 * `redeemable` is the server's verdict, not a state machine the client
 * re-implements: `false` covers expired, revoked, already-accepted and
 * signed-in-as-the-wrong-address, with `reason` naming which.
 */
export const SeatInvitePreviewSchema = z.object({
  vendor_name: z.string(),
  email: z.string(),
  expires_at: z.string().datetime(),
  redeemable: z.boolean(),
  reason: z.enum(['ok', 'expired', 'revoked', 'accepted', 'email_mismatch']),
});
export type SeatInvitePreview = z.infer<typeof SeatInvitePreviewSchema>;

/** `POST /api/seat-invites/:token/accept` — where to send the redeemer next. */
export const AcceptSeatInviteResponseSchema = z.object({
  vendor_slug: z.string(),
  vendor_name: z.string(),
});
export type AcceptSeatInviteResponse = z.infer<typeof AcceptSeatInviteResponseSchema>;

// ─── The removal election (AECI-1618) ────────────────────────────────────────

/** The text an owner seat may blank for 30 days after Managed ends. Tags stay. */
export const REMOVAL_ELECTION_FIELDS = [
  'description',
  'summary',
  'usefulness',
  'tool_integrations_url',
  'api_docs_url',
] as const;
export const RemovalElectionFieldSchema = z.enum(REMOVAL_ELECTION_FIELDS);
export type RemovalElectionField = z.infer<typeof RemovalElectionFieldSchema>;

/**
 * `GET /api/vendor/products/:id/removal-election`. `closes_at` is null when no window is
 * open, and `eligible_fields` is then empty. `elected_at` is the latest election on this
 * product, whether or not a window is open.
 */
export const RemovalElectionResponseSchema = z.object({
  eligible_fields: z.array(RemovalElectionFieldSchema),
  closes_at: z.string().datetime().nullable(),
  elected_at: z.string().datetime().nullable(),
});
export type RemovalElectionResponse = z.infer<typeof RemovalElectionResponseSchema>;

/** `POST /api/vendor/products/:id/removal-election`: no options, it blanks every eligible field. */
export const CreateRemovalElectionSchema = z.object({}).strict();
export type CreateRemovalElectionInput = z.infer<typeof CreateRemovalElectionSchema>;

export const CreateRemovalElectionResponseSchema = z.object({
  removed_fields: z.array(RemovalElectionFieldSchema).min(1),
  elected_at: z.string().datetime(),
});
export type CreateRemovalElectionResponse = z.infer<typeof CreateRemovalElectionResponseSchema>;
