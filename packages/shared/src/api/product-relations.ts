/**
 * Product relations (AECI-2343, `docs/STAGE_1_5_SPEC.md` §14, Addendum D).
 *
 * One product-to-product relation with a kind (§14.2). `extension` is "Built within
 * {host}" (§13.3b). `module` is "Part of {platform}": the child runs on the parent's API
 * and tenant, and shares the parent's integrations through the "Through {platform}" lane.
 * `member` is specified and reserved, so it is not listed: no code writes it and no
 * reader renders it. `product_extensions.kind` has no SQL CHECK, so this list is the
 * only validation the value gets, and adding `member` later needs no DDL.
 *
 * The public read of the relation (`module_of`, `modules`, the lane) is AECI-2344's
 * (§14.9). This module holds what the writers share: the kinds, the refusal reasons
 * promote and the admin route give, and the admin route's body and response.
 */
import { z } from 'zod';

/** The kinds a writer may store. Never add `member` here without its build issue. */
export const PRODUCT_RELATION_KINDS = ['extension', 'module'] as const;
export type ProductRelationKind = (typeof PRODUCT_RELATION_KINDS)[number];

/**
 * Why a module link was refused (§14.6, §14.7a). The same checks run in promote, in a
 * proposal accept and in the admin route.
 *
 * - `platform_not_found`: the platform id names no product, or (admin route) a hidden one.
 * - `self`: the platform is the product itself.
 * - `platform_is_module`: the platform is itself a module. Nesting is refused (§14.3).
 * - `product_has_modules`: the product is a platform. A platform cannot become a module.
 * - `pair_is_extension`: (admin route) the pair already holds an `extension` row, and one
 *   pair holds one kind. Promote converts it in one push instead (§14.15).
 */
export const MODULE_LINK_REFUSAL_REASONS = [
  'platform_not_found',
  'self',
  'platform_is_module',
  'product_has_modules',
  'pair_is_extension',
] as const;
export type ModuleLinkRefusalReason = (typeof MODULE_LINK_REFUSAL_REASONS)[number];

/**
 * `PUT /api/admin/products/:id/module-of` body (§14.7a). `null` clears the link. Strict,
 * so a typo in the key is a 400 rather than a silent clear.
 */
export const AdminSetModuleOfSchema = z
  .object({
    platform_product_id: z.string().uuid().nullable(),
  })
  .strict();
export type AdminSetModuleOfInput = z.infer<typeof AdminSetModuleOfSchema>;

/** Response of the same PUT. `changed: false` means the link was already as asked, and
 *  nothing was written, audited or purged. */
export const AdminSetModuleOfResponseSchema = z.object({
  id: z.string().uuid(),
  platform_product_id: z.string().uuid().nullable(),
  changed: z.boolean(),
});
export type AdminSetModuleOfResponse = z.infer<typeof AdminSetModuleOfResponseSchema>;

/** The audit actions the module link and the data-object list write (§14.6). */
export const PRODUCT_MODULE_LINKED_ACTION = 'product.module_linked';
export const PRODUCT_MODULE_UNLINKED_ACTION = 'product.module_unlinked';
export const PRODUCT_DATA_OBJECTS_UPDATED_ACTION = 'product.data_objects_updated';

/**
 * The number of terms in the closed `data_object` vocabulary
 * (`docs/DATA_OBJECT_VOCABULARY.md`, mirrored in `docs/data-object-vocabulary.json`).
 * It caps the vendor's data list (`STAGE_1_5_SPEC.md` §14.7): a platform may hold most of
 * the vocabulary, so the facet lists' cap of 10 is too small. A spec pins it to the JSON
 * mirror, so a vocabulary change that forgets this number fails CI.
 */
export const DATA_OBJECT_VOCABULARY_SIZE = 33;

/** A product the vendor portal names beside the data list (AECI-2345): the platform a
 *  module is part of, or one of a platform's modules. */
export const VendorRelatedProductSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.string().min(1),
});
export type VendorRelatedProduct = z.infer<typeof VendorRelatedProductSchema>;

/** One data-object term with its display name (`STAGE_1_5_SPEC.md` §14.9). */
export const DataObjectTermRefSchema = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
});
export type DataObjectTermRef = z.infer<typeof DataObjectTermRefSchema>;

/**
 * Why the vendor PATCH refused `data_object_slugs` (§14.7), in
 * `details.reason` of the `400 VALIDATION_FAILED`:
 *
 * - `no_family`: the product is not a module and has no modules, so it carries no list.
 * - `unknown`: a slug is not in the vocabulary. `details.slugs` names them.
 * - `platform_wide`: on a module, a slug its platform's list already holds (§14.5).
 *   `details.slugs` names them.
 */
export const DATA_OBJECT_LIST_REFUSAL_REASONS = ['no_family', 'unknown', 'platform_wide'] as const;
export type DataObjectListRefusalReason = (typeof DATA_OBJECT_LIST_REFUSAL_REASONS)[number];

// ─── GET /api/vendor/products/:id/shared-integrations (AECI-2345, §14.7b) ─────

/**
 * One "Through {platform}" row as the vendor portal names it: the integration, the
 * record it is filed on (the platform or a sibling), its partner, and the held data
 * objects it matched on (§14.8 step 6), in vocabulary order. Every product named here
 * is one the public page shows, because the read reuses the lane's SQL.
 */
export const VendorSharedRowSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  filed_on: VendorRelatedProductSchema,
  partner: VendorRelatedProductSchema,
  /**
   * AECI-2407: the connector the row runs through, as the public page groups it under
   * "Via {connector}". `null` on a plain row. Defaulted, so an older payload parses.
   */
  via: VendorRelatedProductSchema.nullable().default(null),
  data_objects: z.array(DataObjectTermRefSchema),
});
export type VendorSharedRow = z.infer<typeof VendorSharedRowSchema>;

/**
 * A row §14.8 step 7 hid, with the module's own row that hid it: a row to the same
 * partner for a plain row, a row to the same partner through the same connector for a
 * connector row (AECI-2407).
 */
export const VendorHiddenSharedRowSchema = VendorSharedRowSchema.extend({
  /** The id of the module's direct row (either delivered-tier table). Its partner is
   *  this row's partner, and it is filed on the module. */
  hidden_by_integration_id: z.string().uuid(),
});
export type VendorHiddenSharedRow = z.infer<typeof VendorHiddenSharedRowSchema>;

/**
 * The read's response. `platform` is `null` when the product is not a module of a
 * visible platform, and then every list is empty. `preview` is set only when the
 * request named a staged list: the rows that list would add to the lane and the rows
 * it would drop from it, against the stored list. Nothing is written.
 */
export const VendorSharedIntegrationsResponseSchema = z.object({
  platform: VendorRelatedProductSchema.nullable(),
  shown: z.array(VendorSharedRowSchema),
  hidden: z.array(VendorHiddenSharedRowSchema),
  preview: z
    .object({
      data_object_slugs: z.array(z.string()),
      added: z.array(VendorSharedRowSchema),
      removed: z.array(VendorSharedRowSchema),
    })
    .nullable(),
});
export type VendorSharedIntegrationsResponse = z.infer<
  typeof VendorSharedIntegrationsResponseSchema
>;
