import { z } from 'zod';

/**
 * My stack contracts (AECI-2216, `docs/MY_STACK_SPEC.md` §3 to §6, `API_CONTRACTS.md`
 * §6.8a). "My stack" is a signed-in reader's private list of the catalog products their
 * firm uses, in optional groups. These back `/api/account/stack/*`
 * (`apps/api/src/routes/my-stack.ts`) and the `/account/stack` page.
 *
 * The owner is always the session. No request shape here carries a profile id, and none
 * may (§4.1). A group label leaves the account only in the owner's own read and download
 * (§5): never put one in an analytics event, an audit row or a log line.
 */

// ─── Caps (§3) ───────────────────────────────────────────────────────────────

/** Most items one account may hold. A write over it answers `422 STACK_LIMIT`. */
export const STACK_MAX_ITEMS = 200;
/** Most groups one account may hold. A write over it answers `422 STACK_LIMIT`. */
export const STACK_MAX_GROUPS = 20;
/** Longest group label, in characters (code points), after trimming. */
export const STACK_GROUP_LABEL_MAX = 40;

/** Which cap a `422 STACK_LIMIT` hit, in `error.details.limit`. */
export const StackLimitKindSchema = z.enum(['items', 'groups']);
export type StackLimitKind = z.infer<typeof StackLimitKindSchema>;

// ─── Requests ─────────────────────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * A group label: trimmed, then 1 to {@link STACK_GROUP_LABEL_MAX} characters, no control
 * characters. Length counts code points, so an emoji is one character.
 */
export const StackGroupLabelSchema = z
  .string()
  .trim()
  .refine((s) => s.length > 0, { message: 'Label is required' })
  .refine((s) => [...s].length <= STACK_GROUP_LABEL_MAX, {
    message: `Label is at most ${STACK_GROUP_LABEL_MAX} characters`,
  })
  .refine((s) => !CONTROL_CHARS.test(s), { message: 'Label has a control character' });

/** A catalog product id as the request names it. Existence is checked by the API. */
const ProductIdSchema = z.string().min(1).max(100);
/** A group id, or `null` for "no group". */
const GroupRefSchema = z.string().min(1).max(100).nullable();

/** `POST /api/account/stack/items`. `group_id` absent or `null` is "no group". */
export const AddStackItemSchema = z.strictObject({
  product_id: ProductIdSchema,
  group_id: GroupRefSchema.optional(),
});
export type AddStackItemInput = z.infer<typeof AddStackItemSchema>;

/** `PATCH /api/account/stack/items/:itemId`: move the item to another group. */
export const MoveStackItemSchema = z.strictObject({
  group_id: GroupRefSchema,
});
export type MoveStackItemInput = z.infer<typeof MoveStackItemSchema>;

/** `POST /api/account/stack/groups` and `PATCH /api/account/stack/groups/:groupId`. */
export const StackGroupInputSchema = z.strictObject({
  label: StackGroupLabelSchema,
});
export type StackGroupInput = z.infer<typeof StackGroupInputSchema>;

/**
 * `PUT /api/account/stack/groups/order`: every group id the account holds, once each,
 * in the new order. A list that is not exactly the account's groups is refused.
 */
export const ReorderStackGroupsSchema = z.strictObject({
  group_ids: z
    .array(z.string().min(1).max(100))
    .max(STACK_MAX_GROUPS)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'Duplicate group id' }),
});
export type ReorderStackGroupsInput = z.infer<typeof ReorderStackGroupsSchema>;

/** `PATCH /api/account/stack/settings`: the "Leave my stack out of vendor totals" switch (§6). */
export const UpdateStackSettingsSchema = z.strictObject({
  excluded_from_totals: z.boolean(),
});
export type UpdateStackSettingsInput = z.infer<typeof UpdateStackSettingsSchema>;

/** `GET /api/account/stack/export?format=`. JSON when absent. */
export const StackExportFormatSchema = z.enum(['json', 'csv']);
export type StackExportFormat = z.infer<typeof StackExportFormatSchema>;

// ─── Responses ────────────────────────────────────────────────────────────────

/**
 * The saved product. `listed: false` is a product that left the catalog: the page shows
 * it as "No longer listed", gives it no link (`slug` and `logo_url` are `null`), and it
 * counts toward no match or total (§3).
 */
export const StackProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string().nullable(),
  logo_url: z.string().nullable(),
  listed: z.boolean(),
});
export type StackProduct = z.infer<typeof StackProductSchema>;

export const StackItemSchema = z.object({
  id: z.string(),
  /** `null` is "no group". */
  group_id: z.string().nullable(),
  added_at: z.string(),
  product: StackProductSchema,
});
export type StackItem = z.infer<typeof StackItemSchema>;

export const StackGroupSchema = z.object({
  id: z.string(),
  label: z.string(),
  position: z.number().int(),
});
export type StackGroup = z.infer<typeof StackGroupSchema>;

export const StackSettingsSchema = z.object({
  /** The switch (§6). `true` leaves the list out of every vendor total. */
  excluded_from_totals: z.boolean(),
  /** When the first-save notice was shown (§6). `null` until then. */
  notice_seen_at: z.string().nullable(),
});
export type StackSettings = z.infer<typeof StackSettingsSchema>;

/**
 * `GET /api/account/stack`, and the body of every stack write: the whole list after the
 * write. Items are in product-name order (`compareText`), then id. Groups are in
 * `position` order.
 */
export const MyStackResponseSchema = z.object({
  items: z.array(StackItemSchema),
  groups: z.array(StackGroupSchema),
  settings: StackSettingsSchema,
  limits: z.object({
    max_items: z.number().int(),
    max_groups: z.number().int(),
    max_label_length: z.number().int(),
  }),
});
export type MyStackResponse = z.infer<typeof MyStackResponseSchema>;

/** One row of "Download my stack" (§4.7). The group label goes to its owner here only. */
export const StackExportRowSchema = z.object({
  product_name: z.string(),
  product_slug: z.string().nullable(),
  listed: z.boolean(),
  group: z.string().nullable(),
  added_at: z.string(),
});
export type StackExportRow = z.infer<typeof StackExportRowSchema>;

/** `GET /api/account/stack/export?format=json`. */
export const StackExportSchema = z.object({
  exported_at: z.string(),
  items: z.array(StackExportRowSchema),
  groups: z.array(z.object({ label: z.string(), position: z.number().int() })),
  settings: StackSettingsSchema,
});
export type StackExport = z.infer<typeof StackExportSchema>;

/** The CSV header of `?format=csv`, in column order. */
export const STACK_EXPORT_CSV_COLUMNS = [
  'product_name',
  'product_slug',
  'listed',
  'group',
  'added_at',
] as const satisfies readonly (keyof StackExportRow)[];

// ─── Audit actions (§4.3) ──────────────────────────────────────────────────────

/**
 * Every `audit_log.action` a stack write records. The row's entity is the owner's
 * profile. It names the kind of change only: no product id, no group id, no label.
 */
export const STACK_AUDIT_ACTIONS = {
  itemAdded: 'stack.item_added',
  itemRemoved: 'stack.item_removed',
  itemMoved: 'stack.item_moved',
  groupCreated: 'stack.group_created',
  groupRenamed: 'stack.group_renamed',
  groupDeleted: 'stack.group_deleted',
  groupsReordered: 'stack.groups_reordered',
  deleted: 'stack.deleted',
  noticeSeen: 'stack.notice_seen',
  totalsSwitchChanged: 'stack.totals_switch_changed',
  /** An operator deleted the list on an employer's notice (§11.2, AECI-2220). */
  employerDeleted: 'stack.employer_deleted',
  /** An operator re-ran a recorded deletion after a D1 Time Travel restore (§11.2). */
  restoreReplayed: 'stack.restore_replayed',
} as const;
export type StackAuditAction = (typeof STACK_AUDIT_ACTIONS)[keyof typeof STACK_AUDIT_ACTIONS];
