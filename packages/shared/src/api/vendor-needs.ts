import { z } from 'zod';

/**
 * `GET /api/vendor/needs` (AECI-1952, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.26,
 * `STAGE_2_REALTIME_SPEC.md` §2.3): one count per kind of pending vendor work that no
 * other portal read carries, for the caller's seat.
 *
 * The Overview's "What needs you" list and the portal's tab counts both read it, so
 * the two cannot disagree. The kinds the portal already holds stay on their own reads
 * and scopes: conflicts and rows another company added (`integrations`), field
 * contests and protests (`contests`), corrections (`me`).
 *
 * Owner-only kinds (`seat_claims`, `license_grants`, `proposals`) are `0` on a member
 * seat, the rule their tabs already follow. A member seat never sees those tabs.
 *
 * No kind has a freshness scope of its own. The portal refetches this read when any
 * scope moves, when the tab becomes visible again, and after a portal write that
 * changes a kind. It writes nothing. It is never rate-limited.
 */

/** One product with a count. */
export const VendorNeedsProductCountSchema = z.object({
  product: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
  count: z.number().int().positive(),
});
export type VendorNeedsProductCount = z.infer<typeof VendorNeedsProductCountSchema>;

export const VendorNeedsResponseSchema = z.object({
  /** Open threads with a message from the other company newer than this seat's read
   *  marker, or no marker. The digest's rule (`loadUnreadThreadCounts`). `0` while the
   *  tier's threads switch is off. */
  unread_threads: z.number().int().nonnegative(),
  /** Open data flow reports on the company's Sync Service pairs, routed to it as owner. */
  reports_to_answer: z.number().int().nonnegative(),
  /** Removals of the company's Sync Service pairs still in force with no open objection. */
  removals_to_object: z.number().int().nonnegative(),
  /** Claims routed to the company's owners ("Wants to join"). Owner seats only. */
  seat_claims: z.number().int().nonnegative(),
  /** License grants waiting for an owner's accept, not yet past their end. Owner seats only. */
  license_grants: z.number().int().nonnegative(),
  /** Open product proposals addressed to the company. Owner seats only. */
  proposals: z.number().int().nonnegative(),
  /** Per owned product, approved reviews whose reply from this company was rejected.
   *  Products with none are left out. In product name order. */
  replies_not_published: z.array(VendorNeedsProductCountSchema),
});
export type VendorNeedsResponse = z.infer<typeof VendorNeedsResponseSchema>;

/** The read before it lands, and the value a failed first read leaves. */
export const NO_VENDOR_NEEDS: VendorNeedsResponse = {
  unread_threads: 0,
  reports_to_answer: 0,
  removals_to_object: 0,
  seat_claims: 0,
  license_grants: 0,
  proposals: 0,
  replies_not_published: [],
};
