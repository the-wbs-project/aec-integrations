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
