/**
 * AECI-1948: the vendor whose admin page holds the fix for a correction, so
 * `/admin/requests` links each card to `/admin/vendors/:id` at Field corrections
 * (`docs/ADMIN_PANEL_SPEC.md` §5.17b).
 *
 * The pick follows the §11d.5 held test (`STAGE_2_VENDOR_PORTAL_SPEC.md`), the one
 * `loadRecordHolderVendorId` runs for one record:
 *
 *   - A vendor target is itself. It is held when it owns its record (`owned_at` set).
 *   - A product target is held when any joined vendor owns its record. The holder is
 *     the owned vendor, primary first, then the lowest id.
 *   - A product no vendor owns is AECi's. The link then goes to its primary vendor,
 *     then the lowest id, with `held: false`, because the fix is made in the review
 *     app and promoted.
 *
 * Two batched reads for the whole page, never one per row. A target that is gone, or
 * a product with no vendor at all, gets no entry, and the caller passes `null`.
 */

import type { RequestRecordVendor } from '@aeci/shared';
import { asc, desc, eq, inArray } from 'drizzle-orm';

import type { Db } from '../db/client';
import { productVendors, vendors } from '../db/schema';

export async function resolveRequestRecordVendors(
  db: Db,
  rows: ReadonlyArray<{ kind: string; targetType: string; targetId: string }>,
): Promise<Map<string, RequestRecordVendor>> {
  const corrections = rows.filter((r) => r.kind === 'correction');
  const vendorIds = [
    ...new Set(corrections.filter((r) => r.targetType === 'vendor').map((r) => r.targetId)),
  ];
  const productIds = [
    ...new Set(corrections.filter((r) => r.targetType === 'product').map((r) => r.targetId)),
  ];
  const map = new Map<string, RequestRecordVendor>();

  await Promise.all([
    vendorIds.length === 0
      ? Promise.resolve()
      : db
          .select({ id: vendors.id, name: vendors.companyName, ownedAt: vendors.ownedAt })
          .from(vendors)
          .where(inArray(vendors.id, vendorIds))
          .then((vs) => {
            for (const v of vs) map.set(v.id, { id: v.id, name: v.name, held: Boolean(v.ownedAt) });
          }),
    productIds.length === 0
      ? Promise.resolve()
      : db
          .select({
            productId: productVendors.productId,
            id: vendors.id,
            name: vendors.companyName,
            ownedAt: vendors.ownedAt,
          })
          .from(productVendors)
          .innerJoin(vendors, eq(vendors.id, productVendors.vendorId))
          .where(inArray(productVendors.productId, productIds))
          // Primary first, then the lowest id: the order both picks below rely on.
          .orderBy(asc(productVendors.productId), desc(productVendors.isPrimary), asc(vendors.id))
          .then((joined) => {
            for (const productId of productIds) {
              const mine = joined.filter((j) => j.productId === productId);
              const pick = mine.find((j) => j.ownedAt) ?? mine[0];
              if (pick) {
                map.set(productId, { id: pick.id, name: pick.name, held: Boolean(pick.ownedAt) });
              }
            }
          }),
  ]);
  return map;
}
