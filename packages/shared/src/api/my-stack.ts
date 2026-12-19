import { z } from 'zod';

import { AGREEMENT_STATES } from '../agreement';
import { compareText } from '../text-sort';
import { ProductFacetsQuerySchema } from './product-facets';
import { ProductsListQuerySchema } from './products';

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
 * A character a reader can see (AECI-2551): not a space or separator (`\p{Z}`), not a
 * control, format, surrogate, private-use or unassigned code point (`\p{C}`, which
 * holds the zero-width space U+200B, the joiners and the byte-order mark), not a
 * combining mark on its own (`\p{M}`), and not one of the Hangul fillers, which are
 * letters that draw nothing.
 */
const VISIBLE_CHAR = /[^\p{Z}\p{C}\p{M}ᅟᅠㅤﾠ]/u;

/** The label as the API stores it: trimmed, then in Unicode NFC. */
export function normalizeStackGroupLabel(raw: string): string {
  return raw.trim().normalize('NFC');
}

/**
 * The label's length as the API counts it: code points after
 * {@link normalizeStackGroupLabel}, so an emoji is one character. The page counts the
 * same way, never in UTF-16 units (`maxlength`).
 */
export function stackGroupLabelLength(raw: string): number {
  return [...normalizeStackGroupLabel(raw)].length;
}

/**
 * What is wrong with a label, or `null` when it is valid (AECI-2551). The page shows a
 * message for each, and the API refuses each as `400 VALIDATION_FAILED`.
 *
 *  - `empty`: nothing left after trimming.
 *  - `invisible`: no character a reader can see, such as only a zero-width space.
 *  - `too_long`: more than {@link STACK_GROUP_LABEL_MAX} code points.
 *  - `control`: a control character such as a tab.
 */
export type StackGroupLabelProblem = 'empty' | 'invisible' | 'too_long' | 'control';

export function stackGroupLabelProblem(raw: string): StackGroupLabelProblem | null {
  const label = normalizeStackGroupLabel(raw);
  if (label.length === 0) return 'empty';
  if (CONTROL_CHARS.test(label)) return 'control';
  if (!VISIBLE_CHAR.test(label)) return 'invisible';
  if ([...label].length > STACK_GROUP_LABEL_MAX) return 'too_long';
  return null;
}

const LABEL_PROBLEM_MESSAGES: Record<StackGroupLabelProblem, string> = {
  empty: 'Label is required',
  invisible: 'Label needs at least one visible character',
  too_long: `Label is at most ${STACK_GROUP_LABEL_MAX} characters`,
  control: 'Label has a control character',
};

/**
 * A group label: trimmed, then NFC, then 1 to {@link STACK_GROUP_LABEL_MAX} code points
 * with at least one visible character and no control character
 * ({@link stackGroupLabelProblem}). The parsed value is the normalised label, which is
 * what the API stores. Labels stored before AECI-2551 are read as they are.
 */
export const StackGroupLabelSchema = z.string().transform((raw, ctx) => {
  const problem = stackGroupLabelProblem(raw);
  if (problem !== null) {
    ctx.addIssue({ code: 'custom', message: LABEL_PROBLEM_MESSAGES[problem] });
    return z.NEVER;
  }
  return normalizeStackGroupLabel(raw);
});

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

/**
 * True when two group labels are the same name: trimmed, NFC, and ignoring case (AECI-2501).
 * The API refuses a create or rename that would give the account two such groups
 * (`409 STACK_GROUP_DUPLICATE`), and the page checks first with the same rule.
 * `compareText` is the repo's case-blind comparison, so accents still count.
 */
export function sameStackGroupLabel(a: string, b: string): boolean {
  return compareText(normalizeStackGroupLabel(a), normalizeStackGroupLabel(b)) === 0;
}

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
 *
 * `logo_url` (AECI-2510) follows the public list card's rule: the stored logo only while
 * the product is claimed and listed, as on every public row read (ADR 0059 floor 3), else
 * `null`, so the page draws its initial tile. The page may show it as sent.
 *
 * `vendor_name` (AECI-2501) is the company name of the product's primary vendor, picked
 * as the product list card picks it (`is_primary` first). `null` for an unlisted
 * product, a product with no vendor on record, or a hidden company. Optional so a page
 * reading an API from before the field treats it as no vendor line.
 */
export const StackProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string().nullable(),
  logo_url: z.string().nullable(),
  vendor_name: z.string().nullable().optional(),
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

// ─── Matches and the filtered browse (A3, §13) ──────────────────────────────────

/** Most product ids one `GET /api/account/stack/matches` call takes: a loaded page. */
export const STACK_MATCHES_MAX_IDS = 100;

/**
 * `GET /api/account/stack/matches?product_ids=a,b,c`: the products on the loaded page,
 * comma-separated, 1 to {@link STACK_MATCHES_MAX_IDS} after trimming and de-duplication.
 * The order is kept. The query takes no group: the client scopes the count to a group
 * from its own `MyStackResponse.items[].group_id` (§5).
 */
export const StackMatchesQuerySchema = z.object({
  product_ids: z.string().transform((raw, ctx) => {
    const ids = [
      ...new Set(
        raw
          .split(',')
          .map((value) => value.trim())
          .filter((value) => value.length > 0),
      ),
    ];
    if (ids.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'Expected at least one product id' });
      return z.NEVER;
    }
    if (ids.length > STACK_MATCHES_MAX_IDS) {
      ctx.addIssue({
        code: 'custom',
        message: `At most ${STACK_MATCHES_MAX_IDS} product ids`,
      });
      return z.NEVER;
    }
    if (ids.some((id) => id.length > 100)) {
      ctx.addIssue({ code: 'custom', message: 'A product id is too long' });
      return z.NEVER;
    }
    return ids;
  }),
});
export type StackMatchesQuery = z.infer<typeof StackMatchesQuerySchema>;

/**
 * One stack product a page product integrates with. `agreement` rolls up the
 * verification state of every live edge between the two, by the product page's rule
 * (`computeAgreement` per claim, `integrationAgreement` across claims and edges).
 * `null` when no edge lists a flow to agree on.
 */
export const StackMatchSchema = z.object({
  product: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
  agreement: z.enum(AGREEMENT_STATES).nullable(),
});
export type StackMatch = z.infer<typeof StackMatchSchema>;

/** One requested page product and the stack products it integrates with. */
export const StackProductMatchesSchema = z.object({
  product_id: z.string(),
  /** `compareText` on the name, then id. Empty when nothing matches. */
  matches: z.array(StackMatchSchema),
});
export type StackProductMatches = z.infer<typeof StackProductMatchesSchema>;

/**
 * `GET /api/account/stack/matches`: one entry per requested id, in request order.
 * Carries no group id and no group label.
 */
export const StackMatchesResponseSchema = z.object({
  data: z.array(StackProductMatchesSchema),
});
export type StackMatchesResponse = z.infer<typeof StackMatchesResponseSchema>;

/**
 * How several ticked groups combine (AECI-2564, `MY_STACK_SPEC.md` §13). `any`: a
 * product that works with at least one stack product in any ticked group. `all`: one
 * that works with at least one stack product in EACH ticked group that holds a listed
 * product. With fewer than two groups the two are the same.
 */
export const STACK_GROUP_MATCHES = ['any', 'all'] as const;
export const StackGroupMatchSchema = z.enum(STACK_GROUP_MATCHES);
export type StackGroupMatch = z.infer<typeof StackGroupMatchSchema>;

/**
 * The reader's own "Most matches with my stack" order (AECI-2564, ruled 2026-12-16).
 * Only the stack list endpoint takes it, in its own `stack_sort` param, so the public
 * `sort` vocabulary never learns it and a page URL can never carry it.
 */
export const STACK_SORTS = ['matches'] as const;
export const StackSortSchema = z.enum(STACK_SORTS);
export type StackSort = z.infer<typeof StackSortSchema>;

/**
 * `group_ids=a,b,c`: the caller's groups to scope to, comma-separated, 1 to
 * {@link STACK_MAX_GROUPS} after trimming and de-duplication, each at most 100
 * characters. The order is kept. Named by id, never by label (§5).
 */
export const StackGroupIdsSchema = z.string().transform((raw, ctx) => {
  const ids = [
    ...new Set(
      raw
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ),
  ];
  if (ids.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'Expected at least one group id' });
    return z.NEVER;
  }
  if (ids.length > STACK_MAX_GROUPS) {
    ctx.addIssue({ code: 'custom', message: `At most ${STACK_MAX_GROUPS} group ids` });
    return z.NEVER;
  }
  if (ids.some((id) => id.length > 100)) {
    ctx.addIssue({ code: 'custom', message: 'A group id is too long' });
    return z.NEVER;
  }
  return ids;
});

/** The scope params both stack browse reads take (AECI-2564). */
const stackScopeParams = {
  /** Absent: the whole stack. */
  group_ids: StackGroupIdsSchema.optional(),
  /** `any` when absent. Read only with two or more `group_ids`. */
  group_match: StackGroupMatchSchema.default('any'),
};

/**
 * `GET /api/account/stack/products`: every `GET /api/products` param, plus the scope:
 * `group_ids` (the caller's groups, by id) and `group_match` (`any` or `all`), and the
 * reader's own `stack_sort=matches`, which replaces `sort` when present. Non-strict like
 * the products query, so a stray param is ignored and never read. The single `group_id`
 * of AECI-2217 was replaced by `group_ids` (AECI-2564): nothing public read it. The
 * response is `ProductsListResponse`.
 */
export const StackProductsQuerySchema = ProductsListQuerySchema.extend({
  ...stackScopeParams,
  stack_sort: StackSortSchema.optional(),
});
export type StackProductsQuery = z.infer<typeof StackProductsQuerySchema>;

/**
 * `GET /api/account/stack/products/facets` (AECI-2219): every `GET /api/products/facets`
 * param, plus the same scope as {@link StackProductsQuerySchema}. The sidebar's counts
 * while "Works with my stack" is on, narrowed by the same stack condition as the list.
 * It takes no `stack_sort`: an order never changes a count. The response is
 * `ProductFacetsResponse`.
 */
export const StackProductFacetsQuerySchema = ProductFacetsQuerySchema.extend(stackScopeParams);
export type StackProductFacetsQuery = z.infer<typeof StackProductFacetsQuerySchema>;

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
