/**
 * My stack, the shared pieces (AECI-2216, `docs/MY_STACK_SPEC.md`).
 *
 * The routes (`routes/my-stack.ts`), the match and filtered-browse API (A3), the page
 * (A4) and the employer deletion script (A6) all build on what is here:
 *
 * - {@link myStackEnabled} / {@link requireMyStackEnabled}: the release switch.
 * - {@link readMyStack}: the owner's whole list, the read shape every route returns.
 * - {@link stackListedOn}: "this saved product is still in the catalog".
 * - {@link stackErasureStatements}: the deletes for every stack row of one account.
 *   The account erasure (`routes/account.ts`) uses it, and so must any other deletion.
 * - {@link stackAuditEntry}: the audit row, which never holds contents (§4.3).
 *
 * Access rules (§4): the owner is always `c.get('auth').userId`. Nothing here takes a
 * profile id from a request. No log line, trace attribute or error carries a product
 * id from a list or a label.
 */

import { compareText } from '@aeci/shared/text-sort';
import {
  ApiErrorCode,
  STACK_GROUP_LABEL_MAX,
  STACK_MAX_GROUPS,
  STACK_MAX_ITEMS,
  type MyStackResponse,
  type StackAuditAction,
  type StackLimitKind,
  sameStackGroupLabel,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { asc, eq, sql, type Column, type SQL } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { ZodError } from 'zod';

import type { Db } from '../db/client';
import { isForeignKeyViolation } from '../db/errors';
import { productVendors, products, profiles, stackGroups, stackItems, vendors } from '../db/schema';
import type { Env } from '../env';
import { ApiError } from '../errors';
import type { BatchStmt } from './audit';
import { auditActorType, type AuthzVariables } from './authz';
import { claimedProductExtra } from './claimed-vendors';
import { toProductLink } from './drizzle-helpers';
import { visibleProductOn } from './listing-visibility';
import { ONE_ROW } from './integration-claims';
import { runBatch } from '../db/batch';

// ─── The release switch ────────────────────────────────────────────────────────

/**
 * My stack is on only when `MY_STACK_ENABLED` is exactly `"true"`. Absent, empty or any
 * other value is off, the `THREADS_ENABLED` rule. Demo and production ship `"false"`
 * until the step A legal text is live (§12).
 */
export function myStackEnabled(env: Pick<Env, 'MY_STACK_ENABLED'>): boolean {
  return env.MY_STACK_ENABLED === 'true';
}

/**
 * Mounted first on every stack route, before `requireAuth()`, the write limiter and the
 * handler (AECI-2474). Off, the route answers the catch-all's own `404 NOT_FOUND` to
 * every caller, signed in or not, so the feature looks absent, and nothing is
 * verified, read, written, audited or rate-limited. It reads only the env, so running
 * before the guard reveals nothing about the caller and grants nothing.
 */
export function requireMyStackEnabled(): MiddlewareHandler<{
  Bindings: Env;
  Variables: AuthzVariables;
}> {
  return async (c, next) => {
    if (!myStackEnabled(c.env)) throw new ApiError(404, 'NOT_FOUND', 'API route not found');
    await next();
  };
}

// ─── Listed ────────────────────────────────────────────────────────────────────

/**
 * A saved product is LISTED while its public product page shows it: the one rule every
 * public product read uses, `visibleProductOn` (`hidden_at IS NULL`,
 * `lib/listing-visibility.ts`, ADR 0052). One that is not reads as "No longer listed"
 * and counts toward no match or total (§3). Column-based, so it works over an `alias()`.
 *
 * It does not test `promotion_status` (AECI-2551). No public read does: promote resets
 * that column, and retraction deletes the row (`retract-product.ts`), so a D1 row
 * that is not `promoted` is still shown on its public page. Testing it here made the
 * stack say "No longer listed" for a product whose page said "In my stack".
 */
export function stackListedOn(t: { readonly hiddenAt: Column }): SQL {
  return visibleProductOn(t);
}

// ─── The read ──────────────────────────────────────────────────────────────────

/** The caps and the label length, as the read reports them. */
export const STACK_LIMITS: MyStackResponse['limits'] = {
  max_items: STACK_MAX_ITEMS,
  max_groups: STACK_MAX_GROUPS,
  max_label_length: STACK_GROUP_LABEL_MAX,
};

/**
 * The company name of a saved product's primary vendor (AECI-2501), as a correlated
 * scalar subquery on the outer `products` row. The pick is the product list card's
 * (`pickPrimaryVendorRow`): an `is_primary` link first, then the lowest vendor id so a
 * product with two non-primary links always names the same one. A hidden company is
 * never named. Raw aliases inside, so Drizzle cannot re-alias the outer column.
 */
function stackVendorNameSql() {
  return sql<string | null>`(SELECT v."company_name" FROM ${productVendors} pv
    JOIN ${vendors} v ON v."id" = pv."vendor_id"
    WHERE pv."product_id" = ${products.id} AND v."hidden_at" IS NULL
    ORDER BY pv."is_primary" DESC, v."id" ASC LIMIT 1)`;
}

/**
 * The owner's whole list, in one batch of three reads. Items are in product-name order
 * (`compareText`, never a bare sort), then item id. Groups are in `position` order, then
 * id. An unlisted product keeps its name but loses its slug, logo and vendor name, so
 * the page gives it no link.
 *
 * The logo is a row logo, so it follows the public list card's rule (AECI-2510, ADR 0059
 * floor 3, ADR 0051 decision 4): it shows only while the product is claimed and listed,
 * through the same claimed test (`claimedProductExtra`) and the same mapper
 * (`toProductLink`) every public product link uses. An unclaimed product, a claim that
 * ended and a removed logo all read `logo_url: null`, and the page draws its initial tile.
 */
export async function readMyStack(db: Db, profileId: string): Promise<MyStackResponse> {
  const [itemRows, groupRows, profileRows] = await runBatch(db, [
    db
      .select({
        id: stackItems.id,
        groupId: stackItems.groupId,
        addedAt: stackItems.addedAt,
        // Aliased: a D1 batch rebuilds rows by column name, and `id` is taken.
        productId: sql<string>`${products.id}`.as('product_id'),
        name: products.name,
        slug: products.slug,
        logoUrl: products.logoUrl,
        claimed: claimedProductExtra.claimed,
        listed: sql<number>`CASE WHEN ${stackListedOn(products)} THEN 1 ELSE 0 END`,
        vendorName: stackVendorNameSql().as('vendor_name'),
      })
      .from(stackItems)
      .innerJoin(products, eq(products.id, stackItems.productId))
      .where(eq(stackItems.profileId, profileId)),
    db
      .select({ id: stackGroups.id, label: stackGroups.label, position: stackGroups.position })
      .from(stackGroups)
      .where(eq(stackGroups.profileId, profileId))
      .orderBy(asc(stackGroups.position), asc(stackGroups.id)),
    db
      .select({
        excluded: profiles.stackExcludedFromTotals,
        noticeSeenAt: profiles.stackNoticeSeenAt,
      })
      .from(profiles)
      .where(eq(profiles.id, profileId)),
  ]);

  const items = itemRows
    .map((row) => {
      const listed = Number(row.listed) === 1;
      return {
        id: row.id,
        group_id: row.groupId,
        added_at: row.addedAt,
        product: {
          id: row.productId,
          name: row.name,
          slug: listed ? row.slug : null,
          logo_url: listed
            ? toProductLink({
                id: row.productId,
                name: row.name,
                slug: row.slug,
                logoUrl: row.logoUrl,
                claimed: Number(row.claimed) === 1,
              }).logo_url
            : null,
          vendor_name: listed ? (row.vendorName ?? null) : null,
          listed,
        },
      };
    })
    .sort(
      (a, b) =>
        compareText(a.product.name, b.product.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

  const profile = profileRows[0];
  return {
    items,
    groups: groupRows.map((g) => ({ id: g.id, label: g.label, position: g.position })),
    settings: {
      excluded_from_totals: profile?.excluded ?? false,
      notice_seen_at: profile?.noticeSeenAt ?? null,
    },
    limits: STACK_LIMITS,
  };
}

// ─── Deletion ──────────────────────────────────────────────────────────────────

/**
 * Deletes every stack row of one account: items first, then groups (§11.1). The account
 * erasure puts these before its audit row, so the deletion does not lean on the
 * `profiles` cascade. Any other whole-account deletion (the employer script, a Time
 * Travel replay, §11.2) uses the same statements.
 */
export function stackErasureStatements(db: Db, profileId: string): BatchStmt[] {
  return [
    db.delete(stackItems).where(eq(stackItems.profileId, profileId)),
    db.delete(stackGroups).where(eq(stackGroups.profileId, profileId)),
  ];
}

// ─── Audit ─────────────────────────────────────────────────────────────────────

/** What a stack audit row may carry besides its action: counts and the switch only. */
export interface StackAuditDetail {
  beforeState?: { excluded_from_totals: boolean };
  afterState?: { excluded_from_totals: boolean };
  counts?: { items?: number; groups?: number };
}

/**
 * The `audit_log` row for one stack write (§4.3). The entity is the owner's profile, so
 * a whole-list deletion carries the account id a Time Travel replay needs (§11.2). It
 * holds no product id, no group id and no label: the metadata is the source and, at
 * most, counts.
 */
export function stackAuditEntry(
  session: AuthzVariables['auth'],
  action: StackAuditAction,
  detail: StackAuditDetail = {},
): AuditLogEntry {
  return {
    actorId: session.userId,
    actorType: auditActorType(session),
    action,
    entityType: 'profile',
    entityId: session.userId,
    beforeState: detail.beforeState,
    afterState: detail.afterState,
    metadata: { source: 'account', ...(detail.counts ? { counts: detail.counts } : {}) },
  };
}

// ─── The caps ──────────────────────────────────────────────────────────────────

const STACK_LIMIT_TOKEN = 'stack-limit';
const STACK_GROUP_DUPLICATE_TOKEN = 'stack-group-duplicate';

/**
 * A batch statement that aborts the batch when the account holds more than its cap.
 * Placed after the insert, so a race between two adds cannot pass the cap: the second
 * batch sees both rows and rolls back. Selects FROM a one-row constant, so it always
 * evaluates.
 */
export function stackLimitSentinel(db: Db, profileId: string, kind: StackLimitKind): BatchStmt {
  const [table, column, max] =
    kind === 'items'
      ? ([stackItems, stackItems.profileId, STACK_MAX_ITEMS] as const)
      : ([stackGroups, stackGroups.profileId, STACK_MAX_GROUPS] as const);
  return db
    .select({
      guard: sql`CASE WHEN (SELECT count(*) FROM ${table} WHERE ${column} = ${profileId}) > ${max} THEN json(${STACK_LIMIT_TOKEN}) END`,
    })
    .from(ONE_ROW);
}

/** True for the error {@link stackLimitSentinel} or
 *  {@link stackGroupDuplicateSentinel} raises, in D1 or SQLite. Both raise "malformed
 *  JSON". A batch that holds both re-reads to know which fired. */
export function isStackLimitAbort(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const text = String((current as { message?: unknown }).message ?? current);
    if (
      /malformed JSON/i.test(text) ||
      text.includes(STACK_LIMIT_TOKEN) ||
      text.includes(STACK_GROUP_DUPLICATE_TOKEN)
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// ─── Duplicate group labels (AECI-2501) ───────────────────────────────────────

/**
 * A batch statement that aborts a group create or rename when the account then holds
 * two groups whose labels match ignoring case. Placed after the write, like
 * {@link stackLimitSentinel}, so two racing creates of "Field tools" cannot both land:
 * the second batch sees both rows and rolls back. `COLLATE NOCASE` folds ASCII case,
 * the repo's SQL rule. The route's read before the batch applies the full rule
 * (`sameStackGroupLabel`). It raises the same "malformed JSON" as the cap sentinel, so
 * `isStackLimitAbort` matches both, and a create re-reads after an abort to tell the
 * two apart.
 */
export function stackGroupDuplicateSentinel(db: Db, profileId: string, label: string): BatchStmt {
  return db
    .select({
      guard: sql`CASE WHEN (SELECT count(*) FROM ${stackGroups} WHERE ${stackGroups.profileId} = ${profileId} AND ${stackGroups.label} = ${label} COLLATE NOCASE) > 1 THEN json(${STACK_GROUP_DUPLICATE_TOKEN}) END`,
    })
    .from(ONE_ROW);
}

/** True when one of `groups`, other than `exceptId`, already has this label. */
export function hasDuplicateStackGroupLabel(
  groups: readonly { id: string; label: string }[],
  label: string,
  exceptId?: string,
): boolean {
  return groups.some((g) => g.id !== exceptId && sameStackGroupLabel(g.label, label));
}

/** The caller's groups, id and label only, for the duplicate check. */
export async function readStackGroupLabels(
  db: Db,
  profileId: string,
): Promise<{ id: string; label: string }[]> {
  return db
    .select({ id: stackGroups.id, label: stackGroups.label })
    .from(stackGroups)
    .where(eq(stackGroups.profileId, profileId));
}

/** The `409 STACK_GROUP_DUPLICATE`. It carries no label (§5). */
export function stackGroupDuplicateError(): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.STACK_GROUP_DUPLICATE,
    'You already have a group with that name',
    { field: 'label' },
  );
}

/** The `422 STACK_LIMIT` for one cap. */
export function stackLimitError(kind: StackLimitKind): ApiError {
  const max = kind === 'items' ? STACK_MAX_ITEMS : STACK_MAX_GROUPS;
  return new ApiError(
    422,
    ApiErrorCode.STACK_LIMIT,
    kind === 'items'
      ? `A stack holds at most ${max} products`
      : `A stack holds at most ${max} groups`,
    { details: { limit: kind, max } },
  );
}

// ─── Logs hold no contents (§4.6) ───────────────────────────────────────────────

/**
 * A failed Drizzle query's message is `Failed query: <sql> params: <values>`, and the
 * shared `errorHandler()` logs an unknown error's message and cause to the console and
 * PostHog. For a stack statement those values are product ids, group ids and labels,
 * which no log line may hold (§4.6). This returns an error that keeps only the root
 * cause's own text, cut before any `params:`, with no cause chain. `ApiError` and
 * `ZodError` pass through: neither carries a value from the request.
 */
export function scrubStackError(error: unknown): unknown {
  if (error instanceof ApiError || error instanceof ZodError) return error;
  const seen = new Set<unknown>();
  let root: unknown = error;
  while (root && typeof root === 'object' && 'cause' in root && root.cause && !seen.has(root)) {
    seen.add(root);
    root = root.cause;
  }
  const text = String((root as { message?: unknown } | null)?.message ?? 'unknown error');
  const safe = text
    .split(/params:/i)[0]!
    .split(/Failed query:/i)[0]!
    .trim();
  if (isForeignKeyViolation(root)) {
    // A group or product the request named was deleted between the read and the write.
    return new ApiError(404, ApiErrorCode.NOT_FOUND, 'Stack group or product not found');
  }
  const scrubbed = new Error(`My stack request failed: ${safe || 'query error'}`);
  scrubbed.name = error instanceof Error ? error.name : 'Error';
  return scrubbed;
}

/** Wraps a stack handler so every error it throws is {@link scrubStackError}ed. */
export function withScrubbedErrors<C>(
  handler: (c: C) => Promise<Response>,
): (c: C) => Promise<Response> {
  return async (c) => {
    try {
      return await handler(c);
    } catch (error) {
      throw scrubStackError(error);
    }
  };
}
