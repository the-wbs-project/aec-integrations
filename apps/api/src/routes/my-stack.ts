/**
 * `/api/account/stack` (AECI-2216, `docs/MY_STACK_SPEC.md` §3 to §6, `API_CONTRACTS.md`
 * §6.8a): a signed-in reader's private list of the catalog products their firm uses.
 *
 * Every route is mounted `requireAuth()` → `requireMyStackEnabled()` → (writes only)
 * `rateLimit('write')` → handler (`src/index.ts`). The owner is `c.get('auth').userId`
 * and nothing else: no path, query or body names a profile, and every request schema is
 * strict, so a stray `profile_id` is a 400 (§4.1). Every response is
 * `Cache-Control: private, no-store` (`json()`'s default, and set by hand on the
 * download).
 *
 * Every write commits its `audit_log` row in the same `db.batch` (§4.3). The row's
 * entity is the owner's profile and it holds no product id, no group id and no label
 * (`stackAuditEntry`). The forward to PostHog Logs runs post-commit, except for the
 * item writes and the notice stamp (`STACK_UNFORWARDED_ACTIONS`, AECI-2550). A write that
 * changes nothing writes nothing and audits nothing. Where the row a write touches can
 * vanish between the read and the batch, the audit row is guarded on it
 * (`auditInsertWhere`) and only a landed row is forwarded.
 *
 * Every write answers with the whole list after the write (`MyStackResponse`), so the
 * page never re-reads.
 *
 * No `console.*` line here may carry a product id from a list or a label (§4.6). Every
 * handler is wrapped in `withScrubbedErrors`, because a failed Drizzle query's message
 * carries its bound params and `errorHandler()` logs it. A foreign key failure (a group
 * deleted between the read and the write) answers `404 NOT_FOUND`.
 */

import {
  AddStackItemSchema,
  ApiErrorCode,
  MoveStackItemSchema,
  ReorderStackGroupsSchema,
  STACK_AUDIT_ACTIONS,
  STACK_EXPORT_CSV_COLUMNS,
  STACK_MAX_GROUPS,
  STACK_MAX_ITEMS,
  StackExportFormatSchema,
  StackGroupInputSchema,
  StackMatchesQuerySchema,
  StackMatchesResponseSchema,
  StackProductsQuerySchema,
  StackProductFacetsQuerySchema,
  ProductFacetsResponseSchema,
  ProductsListResponseSchema,
  UpdateStackSettingsSchema,
  type StackExport,
  type StackExportRow,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { toCsv } from '@aeci/shared/csv';
import { and, count, eq, isNull, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import type { ZodType } from 'zod';

import { getDb, type Db } from '../db/client';
import { products, profiles, stackGroups, stackItems } from '../db/schema';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { json } from '../http';
import {
  auditInsert,
  auditInsertWhere,
  landedAuditEntries,
  type BatchStmt,
  type BatchTuple,
} from '../lib/audit';
import type { AuthzVariables } from '../lib/authz';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { forwardAuditBatch } from '../lib/moderation-forward';
import {
  hasDuplicateStackGroupLabel,
  isStackLimitAbort,
  readMyStack,
  readStackGroupLabels,
  stackAuditEntry,
  stackErasureStatements,
  stackGroupDuplicateError,
  stackGroupDuplicateSentinel,
  stackLimitError,
  stackLimitSentinel,
  stackListedOn,
  withScrubbedErrors,
} from '../lib/my-stack';
import {
  readStackMatches,
  readStackProductsByMatches,
  readStackScopeGroups,
  stackScopeWhere,
  type StackScope,
} from '../lib/my-stack-matches';
import { readProductFacets } from './product-facets';
import { readProductsPage } from './products';
import { runBatch } from '../db/batch';

type StackContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;
type Handler = (c: StackContext) => Promise<Response>;

/** The UTF-8 byte-order mark the CSV download starts with (AECI-2551). */
export const STACK_EXPORT_CSV_BOM = '\uFEFF';

/** `metadata.source` of the forward, the account routes' own. */
const FORWARD_SOURCE = 'account';

/**
 * Audit actions that stay in D1 and are never forwarded to PostHog Logs (AECI-2550,
 * `docs/MY_STACK_SPEC.md` §4.4). Each can come from the product hero. The forwarded
 * record carries the reader's id and the time, and the same reader's page view of
 * `/products/<slug>` sits a second earlier in PostHog, so the pair would say which
 * product was saved, removed or moved. The notice stamp follows the first save. The
 * D1 `audit_log` row is written as before. Group, delete-all and settings writes happen
 * only on `/account/stack` or `/account` and still forward: `docs/runbooks/legal.md`
 * reads the `stack.deleted` copy after a restore.
 */
export const STACK_UNFORWARDED_ACTIONS: ReadonlySet<string> = new Set([
  STACK_AUDIT_ACTIONS.itemAdded,
  STACK_AUDIT_ACTIONS.itemRemoved,
  STACK_AUDIT_ACTIONS.itemMoved,
  STACK_AUDIT_ACTIONS.noticeSeen,
]);

async function parseJsonBody<T>(c: StackContext, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
  }
  return schema.parse(raw);
}

function notFound(what: 'item' | 'group'): ApiError {
  return new ApiError(404, ApiErrorCode.NOT_FOUND, `Stack ${what} not found`);
}

/**
 * A body `group_id` that names no group of the caller's: `404 NOT_FOUND` with
 * `field: 'group_id'` (AECI-2551). The same answer as a group deleted while the write
 * ran (`scrubStackError`), so a page whose copy is stale gets one code for both and
 * re-reads the list.
 */
function groupNotFound(): ApiError {
  return new ApiError(404, ApiErrorCode.NOT_FOUND, 'Stack group not found', {
    field: 'group_id',
  });
}

function invalid(field: string, message: string): ApiError {
  return new ApiError(400, ApiErrorCode.VALIDATION_FAILED, message, { field });
}

/** Runs a stack batch, turning a cap sentinel's abort into `422 STACK_LIMIT`. */
async function commit(db: Db, stmts: BatchStmt[], limit?: 'items' | 'groups'): Promise<void> {
  try {
    await runBatch(db, stmts as BatchTuple);
  } catch (error) {
    if (limit && isStackLimitAbort(error)) throw stackLimitError(limit);
    throw error;
  }
}

/** Forwards the audit rows that landed, less {@link STACK_UNFORWARDED_ACTIONS}, then
 *  answers with the list. */
async function respond(
  c: StackContext,
  db: Db,
  audits: readonly AuditLogEntry[],
  status: 200 | 201 = 200,
): Promise<Response> {
  const forwarded = audits.filter((entry) => !STACK_UNFORWARDED_ACTIONS.has(entry.action));
  if (forwarded.length > 0) forwardAuditBatch(c, forwarded, [], FORWARD_SOURCE);
  return json(await readMyStack(db, c.get('auth').userId), { status });
}

/** The caller's group with this id, or `undefined`. */
async function ownGroup(
  db: Db,
  userId: string,
  groupId: string,
): Promise<{ id: string; label: string } | undefined> {
  const [row] = await db
    .select({ id: stackGroups.id, label: stackGroups.label })
    .from(stackGroups)
    .where(and(eq(stackGroups.id, groupId), eq(stackGroups.profileId, userId)))
    .limit(1);
  return row;
}

/** The caller's item with this id, or `undefined`. */
async function ownItem(
  db: Db,
  userId: string,
  itemId: string,
): Promise<{ id: string; productId: string; groupId: string | null } | undefined> {
  const [row] = await db
    .select({ id: stackItems.id, productId: stackItems.productId, groupId: stackItems.groupId })
    .from(stackItems)
    .where(and(eq(stackItems.id, itemId), eq(stackItems.profileId, userId)))
    .limit(1);
  return row;
}

async function countOf(db: Db, kind: 'items' | 'groups', userId: string): Promise<number> {
  const [row] =
    kind === 'items'
      ? await db.select({ n: count() }).from(stackItems).where(eq(stackItems.profileId, userId))
      : await db.select({ n: count() }).from(stackGroups).where(eq(stackGroups.profileId, userId));
  return row?.n ?? 0;
}

// ─── Reads ─────────────────────────────────────────────────────────────────────

/** `GET /api/account/stack`: the whole list. A read: never rate-limited. */
export function createGetMyStackHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const { db } = dbFor(c.env);
    return json(await readMyStack(db, c.get('auth').userId));
  });
}

/**
 * `GET /api/account/stack/export?format=json|csv`: "Download my stack" (§4.7). The
 * owner's own list as a file, group labels included, because it goes to its owner.
 * Support answers an access request by pointing here (§4.7).
 */
export function createExportMyStackHandler(
  dbFor: DbFactory = getDb,
  now: () => Date = () => new Date(),
): Handler {
  return withScrubbedErrors(async (c) => {
    const format = StackExportFormatSchema.parse(c.req.query('format') ?? 'json');
    const { db } = dbFor(c.env);
    const stack = await readMyStack(db, c.get('auth').userId);
    const labels = new Map(stack.groups.map((g) => [g.id, g.label]));
    const rows: StackExportRow[] = stack.items.map((item) => ({
      product_name: item.product.name,
      product_slug: item.product.slug,
      listed: item.product.listed,
      group: item.group_id === null ? null : (labels.get(item.group_id) ?? null),
      added_at: item.added_at,
    }));
    const stamp = now();
    const date = stamp.toISOString().slice(0, 10);
    const headers = new Headers({
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="my-stack-${date}.${format}"`,
    });
    if (format === 'csv') {
      headers.set('Content-Type', 'text/csv; charset=utf-8');
      // A UTF-8 byte-order mark first (AECI-2551): Excel on Windows reads a CSV without
      // one as the system code page and garbles every non-Latin name.
      const body =
        STACK_EXPORT_CSV_BOM +
        toCsv(
          STACK_EXPORT_CSV_COLUMNS,
          rows.map((row) => STACK_EXPORT_CSV_COLUMNS.map((column) => row[column])),
        );
      return new Response(body, { status: 200, headers });
    }
    const body: StackExport = {
      exported_at: stamp.toISOString(),
      items: rows,
      groups: stack.groups.map((g) => ({ label: g.label, position: g.position })),
      settings: stack.settings,
    };
    return json(body, { headers });
  });
}

// ─── Matches and the filtered browse (A3, §13) ─────────────────────────────────

/** The query string as a plain object, the way `GET /api/products` reads it. */
function queryOf(c: StackContext): Record<string, string> {
  return Object.fromEntries(new URL(c.req.url).searchParams);
}

/**
 * `GET /api/account/stack/matches?product_ids=a,b,c`: for each product on the loaded
 * page (up to 100), the listed stack products a live edge joins it to, each with its
 * agreement state (§13 "Match count"). One entry per requested id, in request order.
 * No group id or label: the client scopes the count to a group from its own read (§5).
 * A read: never rate-limited.
 */
export function createStackMatchesHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const { product_ids } = StackMatchesQuerySchema.parse(queryOf(c));
    const { db } = dbFor(c.env);
    const body = await readStackMatches(db, c.get('auth').userId, product_ids);
    validateResponseInDev(c.env, () => {
      StackMatchesResponseSchema.parse(body);
    });
    return json(body);
  });
}

/**
 * The scope of a browse read (AECI-2564): the whole stack, or the caller's ticked
 * groups and how they combine. Every ticked id must be one of the caller's groups,
 * else `404 NOT_FOUND` with `field: 'group_ids'`: another account's id and a missing
 * one answer alike, and a page whose copy is stale (a group deleted in another tab)
 * re-reads the list and drops it. One extra batch, read before the list, as the single
 * `group_id` check read before AECI-2564.
 */
async function resolveScope(
  db: Db,
  userId: string,
  scope: StackScope,
): Promise<{ scope: StackScope; withListed: readonly string[] }> {
  if (scope.groupIds === undefined) return { scope, withListed: [] };
  const { found, withListed } = await readStackScopeGroups(db, userId, scope.groupIds);
  if (found !== scope.groupIds.length) {
    throw new ApiError(404, ApiErrorCode.NOT_FOUND, 'Stack group not found', {
      field: 'group_ids',
    });
  }
  return { scope, withListed };
}

/**
 * `GET /api/account/stack/products?<GET /api/products params>[&group_ids=][&group_match=]
 * [&stack_sort=matches]`: the "Works with my stack" filter (§13). The same params,
 * paging, sort and shape as `GET /api/products`, through the same builder
 * (`readProductsPage`), narrowed to the products a live edge joins to the stack, or to
 * the ticked groups (`any` or `all`, {@link stackScopeWhere}). The filter changes which
 * products appear, never their order. `stack_sort=matches` is the reader's own "Most
 * matches with my stack" order (AECI-2564, `readStackProductsByMatches`): it replaces
 * `sort`, counts within the same scope, and returns the same shape, filters and total.
 *
 * It does not call `reportMissingVendors`: that sends product ids to PostHog, and here
 * they would be the match set, which analytics never carries (§4.4). A read: never
 * rate-limited.
 */
export function createStackProductsHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const {
      group_ids: groupIds,
      group_match: match,
      stack_sort: stackSort,
      ...query
    } = StackProductsQuerySchema.parse(queryOf(c));
    const { db } = dbFor(c.env);
    const userId = c.get('auth').userId;
    const { scope, withListed } = await resolveScope(db, userId, { groupIds, match });
    const narrow = stackScopeWhere(db, userId, scope, withListed);
    const body =
      stackSort === 'matches'
        ? await readStackProductsByMatches(db, userId, query, scope, narrow)
        : await readProductsPage(db, query, narrow);
    validateResponseInDev(c.env, () => {
      ProductsListResponseSchema.parse(body);
    });
    return json(body);
  });
}

/**
 * `GET /api/account/stack/products/facets?<GET /api/products/facets params>[&group_ids=]
 * [&group_match=]`: the sidebar's counts while "Works with my stack" is on (AECI-2219).
 * The same builder as `GET /api/products/facets` (`readProductFacets`), narrowed by the
 * same stack condition as {@link createStackProductsHandler}, so each count is the
 * number of products the filtered list would show under that term, in the same scope
 * and mode. The ticked ids follow the list's rule. A read: never rate-limited.
 */
export function createStackProductFacetsHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const {
      group_ids: groupIds,
      group_match: match,
      ...query
    } = StackProductFacetsQuerySchema.parse(queryOf(c));
    const { db } = dbFor(c.env);
    const userId = c.get('auth').userId;
    const { scope, withListed } = await resolveScope(db, userId, { groupIds, match });
    const body = await readProductFacets(db, query, stackScopeWhere(db, userId, scope, withListed));
    validateResponseInDev(c.env, () => {
      ProductFacetsResponseSchema.parse(body);
    });
    return json(body);
  });
}

// ─── Items ─────────────────────────────────────────────────────────────────────

/**
 * `POST /api/account/stack/items` `{ product_id, group_id? }`. Saves a listed catalog
 * product, in a group or in "no group". Saving one already there is a 200 that writes
 * nothing. A new item is a 201. Past 200 items is `422 STACK_LIMIT`.
 */
export function createAddStackItemHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const payload = await parseJsonBody(c, AddStackItemSchema);
    const groupId = payload.group_id ?? null;
    const { db } = writeDb(c, dbFor);

    const [product] = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.id, payload.product_id), stackListedOn(products)))
      .limit(1);
    if (!product) throw invalid('product_id', 'Unknown product');
    if (groupId !== null && !(await ownGroup(db, userId, groupId))) throw groupNotFound();

    const [existing] = await db
      .select({ id: stackItems.id })
      .from(stackItems)
      .where(
        and(
          eq(stackItems.profileId, userId),
          eq(stackItems.productId, product.id),
          // A known value or a known NULL, so `=` / `IS NULL` and never
          // `IS NOT DISTINCT FROM`: Postgres cannot use an index for the latter.
          groupId === null ? isNull(stackItems.groupId) : eq(stackItems.groupId, groupId),
        ),
      )
      .limit(1);
    if (existing) return respond(c, db, []);
    if ((await countOf(db, 'items', userId)) >= STACK_MAX_ITEMS) throw stackLimitError('items');

    const id = crypto.randomUUID();
    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.itemAdded);
    await commit(
      db,
      [
        // A racing save of the same product wins the unique index, and this one then
        // inserts nothing. The guarded audit row lands only with our own row.
        db
          .insert(stackItems)
          .values({ id, profileId: userId, productId: product.id, groupId })
          .onConflictDoNothing(),
        auditInsertWhere(db, entry, {
          from: stackItems,
          where: eq(stackItems.id, id),
        }),
        stackLimitSentinel(db, userId, 'items'),
      ],
      'items',
    );
    const landed = await landedAuditEntries(db, [entry]);
    return respond(c, db, landed, landed.length > 0 ? 201 : 200);
  });
}

/** `DELETE /api/account/stack/items/:itemId`. Deletes the row at once (§11.1). */
export function createRemoveStackItemHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const itemId = c.req.param('itemId') ?? '';
    const { db } = writeDb(c, dbFor);
    if (!(await ownItem(db, userId, itemId))) throw notFound('item');

    const owned = and(eq(stackItems.id, itemId), eq(stackItems.profileId, userId));
    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.itemRemoved);
    await commit(db, [
      auditInsertWhere(db, entry, { from: stackItems, where: owned }),
      db.delete(stackItems).where(owned),
    ]);
    return respond(c, db, await landedAuditEntries(db, [entry]));
  });
}

/**
 * `PATCH /api/account/stack/items/:itemId` `{ group_id }`. Moves the item to another
 * group, or to "no group" with `null`. When the target already holds the product, the
 * moved row is dropped, so the product ends up in the target once.
 */
export function createMoveStackItemHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const itemId = c.req.param('itemId') ?? '';
    const payload = await parseJsonBody(c, MoveStackItemSchema);
    const target = payload.group_id;
    const { db } = writeDb(c, dbFor);

    const item = await ownItem(db, userId, itemId);
    if (!item) throw notFound('item');
    if (target !== null && !(await ownGroup(db, userId, target))) throw groupNotFound();
    if (item.groupId === target) return respond(c, db, []);

    const owned = and(eq(stackItems.id, itemId), eq(stackItems.profileId, userId));
    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.itemMoved);
    await commit(db, [
      auditInsertWhere(db, entry, { from: stackItems, where: owned }),
      // Move it, unless the target already holds the product.
      db
        .update(stackItems)
        .set({ groupId: target })
        .where(
          and(
            owned,
            sql`NOT EXISTS (SELECT 1 FROM stack_items AS dup WHERE dup.profile_id = ${userId} AND dup.product_id = ${item.productId} AND ${target === null ? sql`dup.group_id IS NULL` : sql`dup.group_id = ${target}`})`,
          ),
        ),
      // It did: drop the row that stayed behind.
      db
        .delete(stackItems)
        .where(and(owned, sql`${stackItems.groupId} IS DISTINCT FROM ${target}`)),
    ]);
    return respond(c, db, await landedAuditEntries(db, [entry]));
  });
}

// ─── Groups ────────────────────────────────────────────────────────────────────

/** `POST /api/account/stack/groups` `{ label }`. Adds a group at the end. 201. */
export function createCreateStackGroupHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const { label } = await parseJsonBody(c, StackGroupInputSchema);
    const { db } = writeDb(c, dbFor);
    const groups = await readStackGroupLabels(db, userId);
    // A duplicate is refused before the cap: it is the more useful answer (AECI-2501).
    if (hasDuplicateStackGroupLabel(groups, label)) throw stackGroupDuplicateError();
    if (groups.length >= STACK_MAX_GROUPS) throw stackLimitError('groups');

    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.groupCreated);
    try {
      await runBatch(db, [
        db.insert(stackGroups).values({
          profileId: userId,
          label,
          position: sql`(SELECT coalesce(max(${stackGroups.position}), -1) + 1 FROM ${stackGroups} WHERE ${stackGroups.profileId} = ${userId})`,
        }),
        auditInsert(db, entry),
        stackLimitSentinel(db, userId, 'groups'),
        stackGroupDuplicateSentinel(db, userId, label),
      ]);
    } catch (error) {
      if (!isStackLimitAbort(error)) throw error;
      // Both sentinels raise the same error. A racing write landed, so re-read: a
      // matching label now means the duplicate fired, otherwise the cap did.
      const now = await readStackGroupLabels(db, userId);
      throw hasDuplicateStackGroupLabel(now, label)
        ? stackGroupDuplicateError()
        : stackLimitError('groups');
    }
    return respond(c, db, [entry], 201);
  });
}

/** `PATCH /api/account/stack/groups/:groupId` `{ label }`. Renames the group. */
export function createRenameStackGroupHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const groupId = c.req.param('groupId') ?? '';
    const { label } = await parseJsonBody(c, StackGroupInputSchema);
    const { db } = writeDb(c, dbFor);

    const groups = await readStackGroupLabels(db, userId);
    const group = groups.find((g) => g.id === groupId);
    if (!group) throw notFound('group');
    if (group.label === label) return respond(c, db, []);
    // Another group with this name, ignoring case (AECI-2501). The group's own name in
    // another case is a rename, not a duplicate.
    if (hasDuplicateStackGroupLabel(groups, label, groupId)) throw stackGroupDuplicateError();

    const owned = and(eq(stackGroups.id, groupId), eq(stackGroups.profileId, userId));
    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.groupRenamed);
    try {
      await runBatch(db, [
        auditInsertWhere(db, entry, { from: stackGroups, where: owned }),
        db.update(stackGroups).set({ label }).where(owned),
        stackGroupDuplicateSentinel(db, userId, label),
      ]);
    } catch (error) {
      // The batch's one sentinel: a racing create or rename took the name.
      if (isStackLimitAbort(error)) throw stackGroupDuplicateError();
      throw error;
    }
    return respond(c, db, await landedAuditEntries(db, [entry]));
  });
}

/**
 * `DELETE /api/account/stack/groups/:groupId`. Deletes the group at once (§11.1). Its
 * products are kept and move to "no group". One already in "no group" is not doubled.
 * Removing products is the item route's job.
 */
export function createDeleteStackGroupHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const groupId = c.req.param('groupId') ?? '';
    const { db } = writeDb(c, dbFor);
    if (!(await ownGroup(db, userId, groupId))) throw notFound('group');

    const owned = and(eq(stackGroups.id, groupId), eq(stackGroups.profileId, userId));
    const inGroup = and(eq(stackItems.profileId, userId), eq(stackItems.groupId, groupId));
    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.groupDeleted);
    await commit(db, [
      auditInsertWhere(db, entry, { from: stackGroups, where: owned }),
      // A product already in "no group" keeps that row, and its grouped twin goes.
      db
        .delete(stackItems)
        .where(
          and(
            inGroup,
            sql`${stackItems.productId} IN (SELECT ungrouped.product_id FROM stack_items AS ungrouped WHERE ungrouped.profile_id = ${userId} AND ungrouped.group_id IS NULL)`,
          ),
        ),
      db.update(stackItems).set({ groupId: null }).where(inGroup),
      db.delete(stackGroups).where(owned),
    ]);
    return respond(c, db, await landedAuditEntries(db, [entry]));
  });
}

/**
 * `PUT /api/account/stack/groups/order` `{ group_ids }`. The list must name every group
 * the account holds, once each. Positions become 0, 1, 2… in that order.
 */
export function createReorderStackGroupsHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const { group_ids: ids } = await parseJsonBody(c, ReorderStackGroupsSchema);
    const { db } = writeDb(c, dbFor);

    const current = await db
      .select({ id: stackGroups.id, position: stackGroups.position })
      .from(stackGroups)
      .where(eq(stackGroups.profileId, userId));
    const known = new Set(current.map((g) => g.id));
    if (ids.length !== current.length || ids.some((id) => !known.has(id))) {
      throw invalid('group_ids', 'Send every group id once, in the new order');
    }
    const positionOf = new Map(current.map((g) => [g.id, g.position]));
    if (ids.every((id, index) => positionOf.get(id) === index)) return respond(c, db, []);

    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.groupsReordered);
    await commit(db, [
      ...ids.map((id, position) =>
        db
          .update(stackGroups)
          .set({ position })
          .where(and(eq(stackGroups.id, id), eq(stackGroups.profileId, userId))),
      ),
      auditInsert(db, entry),
    ]);
    return respond(c, db, [entry]);
  });
}

// ─── The whole list ───────────────────────────────────────────────────────────

/**
 * `DELETE /api/account/stack`: deletes every item and group of the account (§11.1). The
 * audit row carries the account id and the counts, which is all a Time Travel replay
 * needs (§11.2). An empty list writes nothing.
 */
export function createDeleteMyStackHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const { db } = writeDb(c, dbFor);
    const items = await countOf(db, 'items', userId);
    const groups = await countOf(db, 'groups', userId);
    if (items === 0 && groups === 0) return respond(c, db, []);

    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.deleted, {
      counts: { items, groups },
    });
    await commit(db, [...stackErasureStatements(db, userId), auditInsert(db, entry)]);
    return respond(c, db, [entry]);
  });
}

// ─── The notice and the switch (§6) ─────────────────────────────────────────────

/**
 * `POST /api/account/stack/notice-seen`: records that the first-save notice was shown.
 * The first call stamps `profiles.stack_notice_seen_at`. A later call writes nothing.
 */
export function createMarkStackNoticeSeenHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const { db } = writeDb(c, dbFor);
    const unseen = and(eq(profiles.id, userId), isNull(profiles.stackNoticeSeenAt));
    const [row] = await db.select({ id: profiles.id }).from(profiles).where(unseen).limit(1);
    if (!row) return respond(c, db, []);

    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.noticeSeen);
    await commit(db, [
      // Guarded on the stamp still being empty, so two racing calls audit once.
      auditInsertWhere(db, entry, { from: profiles, where: unseen }),
      db.update(profiles).set({ stackNoticeSeenAt: new Date().toISOString() }).where(unseen),
    ]);
    return respond(c, db, await landedAuditEntries(db, [entry]));
  });
}

/**
 * `PATCH /api/account/stack/settings` `{ excluded_from_totals }`: the "Leave my stack
 * out of vendor totals" switch (§6). A change takes effect at the next monthly snapshot.
 * The audit row records the switch's before and after values, which are not contents.
 */
export function createUpdateStackSettingsHandler(dbFor: DbFactory = getDb): Handler {
  return withScrubbedErrors(async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const { excluded_from_totals: next } = await parseJsonBody(c, UpdateStackSettingsSchema);
    const { db } = writeDb(c, dbFor);
    const [row] = await db
      .select({ excluded: profiles.stackExcludedFromTotals })
      .from(profiles)
      .where(eq(profiles.id, userId))
      .limit(1);
    if (!row || row.excluded === next) return respond(c, db, []);

    const entry = stackAuditEntry(session, STACK_AUDIT_ACTIONS.totalsSwitchChanged, {
      beforeState: { excluded_from_totals: row.excluded },
      afterState: { excluded_from_totals: next },
    });
    await commit(db, [
      db.update(profiles).set({ stackExcludedFromTotals: next }).where(eq(profiles.id, userId)),
      auditInsert(db, entry),
    ]);
    return respond(c, db, [entry]);
  });
}
