import { z } from 'zod';

import { integrationEditFieldSchema } from './integration-edits';
import { IntegrationRetiredBySchema } from './integration-retire';

/**
 * An integration moves to another product (AECI-2447 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.3, §4.9.4, §4.9.6).
 *
 *   GET /api/vendor/integrations/:id/move-check?from_product_id=&to_product_id=
 *
 * The pre-check read. It returns the status check (§4.9.3), the one lane that
 * applies (§4.9.4) and what the move would keep, clear and re-key (§4.9.5). The move
 * write (AECI-2448) and the AECi move (AECI-2452) run the same check, so the wizard
 * and the save cannot disagree.
 *
 * i18n note: framework-agnostic package (no `$localize`). The codes below are for the
 * portal to branch on. The portal renders its own copy.
 */

/**
 * `from_product_id` is the endpoint to change and `to_product_id` the new product.
 * Both or neither: with neither, the read answers the row's own facts only, for
 * step 1 of the wizard. `.strict()`: an unknown key is a `400`.
 */
export const IntegrationMoveCheckQuerySchema = z
  .object({
    from_product_id: z.string().uuid().optional(),
    to_product_id: z.string().uuid().optional(),
  })
  .strict()
  .refine((q) => (q.from_product_id === undefined) === (q.to_product_id === undefined), {
    path: ['to_product_id'],
    message: 'Name both the product to change and the new product, or neither',
  });
export type IntegrationMoveCheckQuery = z.infer<typeof IntegrationMoveCheckQuerySchema>;

/** The five lanes of §4.9.4: 1 clear, 2 move with changes, 3 needs the other
 *  company, 4 ask AECi, 5 stop. */
export const IntegrationMoveLaneSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);
export type IntegrationMoveLane = z.infer<typeof IntegrationMoveLaneSchema>;

/** The reason code of §4.9.4. Lane 1 has none. */
export const INTEGRATION_MOVE_REASONS = [
  'retired',
  'vetoed',
  'destination_vetoed',
  'duplicate',
  'connector_delivered',
  'not_owner',
  'company_change',
  'items_cleared',
] as const;
export const IntegrationMoveReasonSchema = z.enum(INTEGRATION_MOVE_REASONS);
export type IntegrationMoveReason = z.infer<typeof IntegrationMoveReasonSchema>;

/** Which table holds the row. */
export const IntegrationMoveAnchorSchema = z.enum(['integration', 'evidenced_pair']);
export type IntegrationMoveAnchor = z.infer<typeof IntegrationMoveAnchorSchema>;

/** Who delivers the row: no connector, a Sync Service, or any other connector. */
export const IntegrationMoveDeliverySchema = z.enum(['direct', 'sync_service', 'other_connector']);
export type IntegrationMoveDelivery = z.infer<typeof IntegrationMoveDeliverySchema>;

/** The caller's relation to the row. `aeci` is the AECi move (§4.9.9). A caller
 *  with neither role is a `404`, so it never reaches the wire. */
export const IntegrationMoveCallerRoleSchema = z.enum(['owner', 'endpoint', 'aeci']);
export type IntegrationMoveCallerRole = z.infer<typeof IntegrationMoveCallerRoleSchema>;

/** A product the row names. */
export const IntegrationMoveProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
});
export type IntegrationMoveProduct = z.infer<typeof IntegrationMoveProductSchema>;

/** A record already on the new pair. A match stops the move (ruling 2). */
export const IntegrationMoveDuplicateSchema = z.object({
  id: z.string(),
  anchor: IntegrationMoveAnchorSchema,
  claimed: z.boolean(),
  retired: z.boolean(),
  retired_by: IntegrationRetiredBySchema.nullable(),
});
export type IntegrationMoveDuplicate = z.infer<typeof IntegrationMoveDuplicateSchema>;

/**
 * The status check of §4.9.3. The row's facts are always present. The facts of the
 * proposed move are `null` when the read names no move.
 */
export const IntegrationMoveStatusSchema = z.object({
  anchor: IntegrationMoveAnchorSchema,
  delivery: IntegrationMoveDeliverySchema,
  caller_role: IntegrationMoveCallerRoleSchema,
  /** The two endpoints. On `integrations` `a` is the source, on a pair the lower id. */
  products: z.object({ a: IntegrationMoveProductSchema, b: IntegrationMoveProductSchema }),
  /** The connector that delivers the row, or `null` on a direct row. */
  connector: IntegrationMoveProductSchema.nullable(),
  /** The owner on file, or `null` when none is. */
  owner: z.object({ id: z.string(), name: z.string() }).nullable(),
  claimed: z.boolean(),
  /** An unclaimed row whose owner on file is the caller. The move's batch claims it
   *  first, and the portal names the action "Claim and move". */
  claim_and_move: z.boolean(),
  retired: z.boolean(),
  vetoed: z.boolean(),
  /** The row's claims. */
  data_flows: z.number().int().nonnegative(),
  /** Live attestations on the row's claims by a vendor other than the owner. Zero on
   *  a connector-delivered row, where only the owner answers. */
  other_confirmations: z.number().int().nonnegative(),
  open_contests: z.number().int().nonnegative(),
  open_reports: z.number().int().nonnegative(),
  open_threads: z.number().int().nonnegative(),
  /** Promote would still write the row. The AECi move refuses such a row (§4.9.9). */
  promote_writable: z.boolean(),
  from_product_id: z.string().nullable(),
  to_product_id: z.string().nullable(),
  /** The new product, or `null` when the read names no move. */
  to_product: IntegrationMoveProductSchema.nullable(),
  same_company: z.boolean().nullable(),
  in_family: z.boolean().nullable(),
  /** Per-side links of the changed side. Always `0` on a pair, which has none. */
  changed_side_links: z.number().int().nonnegative().nullable(),
  duplicates: z.array(IntegrationMoveDuplicateSchema).nullable(),
  destination_vetoed: z.boolean().nullable(),
  /** The new pair reverses the A and B order of a pair row (§4.9.2). */
  frame_reversed: z.boolean().nullable(),
  /**
   * AECI-2453 (§4.9.5): a move from a module to its own platform, on a row with a
   * data flow of data the module holds. The module page can still list the row in
   * its "Through {platform}" group, and the wizard says so. `null` on every other
   * move, and when no move is named. Defaulted for deploy skew.
   */
  module_through: z
    .object({ module: IntegrationMoveProductSchema, platform: IntegrationMoveProductSchema })
    .nullable()
    .default(null),
  /**
   * AECI-2481: the row's current name, so the wizard can offer it renamed for the new
   * product (`suggestMovedIntegrationName`). `null` when the row has none. Defaulted
   * for deploy skew.
   */
  name: z.string().nullable().default(null),
  /**
   * AECI-2481: AECi corrected and locked the row's name (an active `field_overrides`
   * lock on `name`, §11d.5). A move then cannot rename it, and the wizard shows the
   * name read-only. Defaulted for deploy skew.
   */
  name_locked: z.boolean().default(false),
});
export type IntegrationMoveStatus = z.infer<typeof IntegrationMoveStatusSchema>;

/** One item of the §4.9.5 outcome. */
export const INTEGRATION_MOVE_OUTCOME_ITEMS = [
  /** Id, owner, `claimed_at`, `origin` and every content field. */
  'record',
  'data_flows',
  'owner_confirmations',
  'other_confirmations',
  'open_contests',
  'open_reports',
  'open_threads',
  'unchanged_side_links',
  'changed_side_links',
  /** A value hide or field lock on the row. Keyed by the row's id. */
  'hides_and_locks',
  /** The old pair page address, which then sends readers to the new one (`301`). */
  'pair_address',
] as const;
export const IntegrationMoveOutcomeItemSchema = z.object({
  item: z.enum(INTEGRATION_MOVE_OUTCOME_ITEMS),
  /** How many, or `null` for an item that is not counted. */
  count: z.number().int().positive().nullable(),
});
export type IntegrationMoveOutcomeItem = z.infer<typeof IntegrationMoveOutcomeItemSchema>;

/** §4.9.5 for this move, as three lists. An item with nothing in it is left out. */
export const IntegrationMoveOutcomeSchema = z.object({
  kept: z.array(IntegrationMoveOutcomeItemSchema),
  cleared: z.array(IntegrationMoveOutcomeItemSchema),
  rekeyed: z.array(IntegrationMoveOutcomeItemSchema),
});
export type IntegrationMoveOutcome = z.infer<typeof IntegrationMoveOutcomeSchema>;

/** `200 { lane, reason, status, outcome }`. `lane`, `reason` and `outcome` are `null`
 *  when the read names no move. `reason` is also `null` on lane 1. */
export const IntegrationMoveCheckResponseSchema = z.object({
  lane: IntegrationMoveLaneSchema.nullable(),
  reason: IntegrationMoveReasonSchema.nullable(),
  status: IntegrationMoveStatusSchema,
  outcome: IntegrationMoveOutcomeSchema.nullable(),
});
export type IntegrationMoveCheckResponse = z.infer<typeof IntegrationMoveCheckResponseSchema>;

/**
 * AECI-2481 (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.15): the optional new name a move
 * writes in its own batch. The owner edit's field (`integrationEditFieldSchema`):
 * trimmed, capped, and `''` read as `null`. The route then applies the owner edit's
 * rule (`integrationEditValueProblem`), so a `null` is `422`: a name cannot be cleared.
 * The current name is a no-op. A change to a name AECi locked is `409
 * FIELD_LOCKED_BY_AECI`. Shared by the three move bodies.
 */
export const MoveIntegrationNameSchema = integrationEditFieldSchema('name');

/**
 * `POST /api/vendor/integrations/:id/move` (AECI-2448 / §4.9.7). The owner moves the
 * row. `expected_lane` is the lane the wizard showed. A lane 2 result when the body
 * said 1 is `409 INTEGRATION_MOVE_OUTCOME_CHANGED`, and nothing is written. `.strict()`:
 * an unknown key is a `400`.
 */
export const MoveIntegrationSchema = z
  .object({
    from_product_id: z.string().uuid(),
    to_product_id: z.string().uuid(),
    expected_lane: z.union([z.literal(1), z.literal(2)]),
    name: MoveIntegrationNameSchema,
  })
  .strict();
export type MoveIntegrationRequest = z.infer<typeof MoveIntegrationSchema>;

/** `200 { integration, outcome }`. `outcome` is what the move kept, cleared and
 *  re-keyed (§4.9.5): the lists the pre-check showed. */
export const MoveIntegrationResponseSchema = z.object({
  integration: z.object({
    id: z.string(),
    anchor: IntegrationMoveAnchorSchema,
    lane: z.union([z.literal(1), z.literal(2)]),
    from_product_id: z.string(),
    to_product_id: z.string(),
    /** The row's two endpoints after the move. On `integrations` `a` is the source,
     *  on a pair the lower id. */
    products: z.object({ a: IntegrationMoveProductSchema, b: IntegrationMoveProductSchema }),
    frame_reversed: z.boolean(),
    /** True when this batch claimed the row first ("Claim and move"). */
    claimed_now: z.boolean(),
    claimed_at: z.string(),
    maintained_by: z.literal('vendor'),
    last_reviewed_at: z.string(),
    updated_at: z.string(),
    /** The new public pair page, and the old one that now answers `301` to it. */
    pair_path: z.string(),
    previous_pair_path: z.string(),
  }),
  outcome: IntegrationMoveOutcomeSchema,
});
export type MoveIntegrationResponse = z.infer<typeof MoveIntegrationResponseSchema>;

// ─── The move notice (AECI-2453) ─────────────────────────────────────────────

/** What one vendor of the three products kept, lost or had re-keyed. Counts only. */
export const IntegrationMoveNoticeCountsSchema = z.object({
  confirmations: z.number().int().nonnegative(),
  contests: z.number().int().nonnegative(),
  reports: z.number().int().nonnegative(),
  links: z.number().int().nonnegative(),
});
export type IntegrationMoveNoticeCounts = z.infer<typeof IntegrationMoveNoticeCountsSchema>;

/**
 * An integration on one of this vendor's products moved to another product
 * (`kind: 'integration_move'` on `GET /api/vendor/notifications`, registry id
 * `portal-integration-move`, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.7).
 *
 * Written in the move's batch, one row per vendor of the product left, the product
 * joined and the unchanged product, the owner excepted. A snapshot: names as they
 * were at the time. `role` says which of the three products the recipient holds.
 */
export const VendorIntegrationMoveNotificationSchema = z.object({
  kind: z.literal('integration_move'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  integration_id: z.string().uuid(),
  integration_name: z.string().nullable(),
  owner_name: z.string().nullable(),
  role: z.enum(['left', 'joined', 'unchanged']),
  from_product: IntegrationMoveProductSchema,
  to_product: IntegrationMoveProductSchema,
  unchanged_product: IntegrationMoveProductSchema,
  /** What of the recipient's own the move cleared. */
  cleared: IntegrationMoveNoticeCountsSchema,
  /** AECI-1159's rule: the AECi move (AECI-2452) names AEC Integrations. */
  by_aeci: z.boolean().default(false),
  /** The new public pair page. */
  pair_path: z.string().nullable(),
  created_at: z.string(),
});
export type VendorIntegrationMoveNotification = z.infer<
  typeof VendorIntegrationMoveNotificationSchema
>;

// ─── The name in a move (AECI-2481) ──────────────────────────────────────────

/** A product name as a regular expression, every metacharacter escaped. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Every case-insensitive, whole-word occurrence of `needle` in `haystack`, as
 * `[start, end)` spans. "Whole word" means no letter or digit touches either end, so
 * a name ending in a symbol ("C++") still matches before a space.
 */
function wholeWordSpans(haystack: string, needle: string): Array<[number, number]> {
  if (needle.length === 0) return [];
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(needle)}(?![\\p{L}\\p{N}])`, 'giu');
  return [...haystack.matchAll(pattern)].map((m) => [m.index, m.index + m[0].length]);
}

/**
 * The name a moved integration is offered (AECI-2481, `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §4.9.15): every case-insensitive, whole-word occurrence of the old product's name
 * replaced by the new product's name. `null` when the integration has no name, or its
 * name does not mention the old product.
 *
 * One pass, so a replacement is never replaced again. An occurrence of the old name
 * that sits inside an occurrence of the new one is left alone: moving
 * "Procore Project Financials and Acumatica" from Procore to Procore Project
 * Financials changes nothing, rather than doubling the words.
 *
 * Pure and framework-free: the wizard and the AECi console both call it.
 */
export function suggestMovedIntegrationName(
  name: string | null,
  fromName: string,
  toName: string,
): string | null {
  if (name === null) return null;
  const from = fromName.trim();
  const to = toName.trim();
  if (from.length === 0) return null;
  const covered = wholeWordSpans(name, to).filter(([s, e]) => e - s > from.length);
  const hits = wholeWordSpans(name, from).filter(
    ([s, e]) => !covered.some(([cs, ce]) => cs <= s && e <= ce),
  );
  if (hits.length === 0) return null;
  let out = '';
  let at = 0;
  for (const [s, e] of hits) {
    out += name.slice(at, s) + to;
    at = e;
  }
  out += name.slice(at);
  return out === name ? null : out;
}
