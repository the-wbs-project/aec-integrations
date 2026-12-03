/**
 * The admin module link (AECI-2343, `docs/STAGE_1_5_SPEC.md` §14.7a).
 *
 *   PUT /api/admin/products/:id/module-of — behind `requireAdmin()`, then
 *   `rateLimit('write')`. Body `{ platform_product_id: string | null }`.
 *
 * Sets or clears which platform a product is a module of ("Part of {platform}").
 * Ruling 3 on AECI-2340 makes the link AECi's, and promote cannot write a record its
 * vendor owns (§14.6, `REVIEW_APP_PROMOTE_API.md` §4a), so AECi needs this direct write.
 * Modelled on `PATCH /api/admin/products/:id/connector-kind`.
 *
 * Order: body (400) → 404 (unknown product) → no-op when the link is already as asked
 * (200, `changed: false`, nothing written or purged) → promote's checks, each a
 * **409 `MODULE_LINK_REFUSED`** with `details.reason` → one `db.batch`: the nesting
 * sentinel, the module-row delete, the insert, and the `product.module_linked` or
 * `product.module_unlinked` audit row → post-commit purge and forward.
 *
 * The checks are promote's (`lib/product-relations.ts`): the platform exists and is
 * visible, it is not the product, it is not itself a module, and the product has no
 * modules. One more is the route's own: a pair that already holds an `extension` row is
 * refused (`pair_is_extension`), because one pair holds one kind and the extension row is
 * promote's (`extensionOf`). Converting it is a promote that moves the parent from
 * `extensionOf` to `moduleOf` (§14.15).
 *
 * A promote or another admin can link the platform as a module, or link a module under
 * this product, between the read and the batch. {@link nestingSentinel} runs first in the
 * batch and aborts it then, so neither the link nor its audit row commits, and the caller
 * gets the 409 a fresh read would give. A second module row for the same product trips
 * the partial unique index `product_extensions_module_key` and fails the batch.
 *
 * Purge (§14.12(c)): the product itself, the old platform and the new one, and both
 * families (every module of each). The product's page shows "Part of"; each platform's
 * page lists its modules; each sibling's lane can change. Sent in chunks of
 * {@link CACHE_PURGE_QUEUE_MAX_TAGS}.
 *
 * Not done here on purpose: the data-object list is left as stored (a product unlinked
 * from its platform keeps its list; readers show a list only inside a family, §14.4).
 * No review-app mirror (the link is not mirrored, §14.4), no search re-index (no Algolia
 * record reads the kind, §14.11), no vendor notice.
 */

import {
  AdminSetModuleOfResponseSchema,
  AdminSetModuleOfSchema,
  ApiErrorCode,
  CACHE_PURGE_QUEUE_MAX_TAGS,
  PRODUCT_MODULE_LINKED_ACTION,
  PRODUCT_MODULE_UNLINKED_ACTION,
  type AdminSetModuleOfResponse,
  type AuditLogEntry,
  type ModuleLinkRefusalReason,
} from '@aeci/shared';
import { and, eq, sql } from 'drizzle-orm';

import { getDb, type Db } from '../db/client';
import { productExtensions, products } from '../db/schema';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { auditInsert, type BatchStmt, type BatchTuple } from '../lib/audit';
import { productAuditStamp } from '../lib/audit-vendor';
import { auditActorType } from '../lib/authz';
import { isSentinelJsonAbort } from '../lib/field-overrides';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { ONE_ROW } from '../lib/integration-claims';
import { forwardAuditBatch } from '../lib/moderation-forward';
import {
  isExtensionRow,
  MODULE_KIND,
  moduleFamilySlugs,
  moduleLinkRefusal,
  moduleLinkStmts,
  readModuleLinkState,
  readPlatformFacts,
} from '../lib/product-relations';
import { parseJsonBody, purgeTags, type VendorContext } from './vendor-shared';

/** The audit `source` facet and forward tag. */
export const MODULE_OF_AUDIT_SOURCE = 'admin-panel';

/**
 * A batch statement that ABORTS the batch when the link would nest: the platform has
 * become a module, or the product has gained a module, since the read. The same
 * `json()` abort every sentinel uses. Selected FROM a one-row constant so it runs once.
 */
function nestingSentinel(db: Db, productId: string, platformId: string) {
  return db
    .select({
      guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${productExtensions}
          WHERE ${productExtensions.productId} = ${platformId}
            AND ${productExtensions.kind} = ${MODULE_KIND})
        OR EXISTS (SELECT 1 FROM ${productExtensions}
          WHERE ${productExtensions.hostProductId} = ${productId}
            AND ${productExtensions.kind} = ${MODULE_KIND})
        THEN json('module-link-nesting') END`,
    })
    .from(ONE_ROW);
}

function refusedError(reason: ModuleLinkRefusalReason): ApiError {
  const messages: Record<ModuleLinkRefusalReason, string> = {
    platform_not_found: 'That platform does not exist or is not public.',
    self: 'A product cannot be a module of itself.',
    platform_is_module: 'That platform is itself a module, and modules do not nest.',
    product_has_modules: 'This product has modules of its own, so it cannot be a module.',
    pair_is_extension:
      'This product is listed as built within that platform. Send the change through promote to convert it.',
  };
  return new ApiError(409, ApiErrorCode.MODULE_LINK_REFUSED, messages[reason], {
    details: { reason },
  });
}

export function createAdminSetModuleOfHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const id = c.req.param('id');
    if (!id) throw new ApiError(400, 'VALIDATION_FAILED', 'Missing product id', { field: 'id' });
    const input = await parseJsonBody(c, AdminSetModuleOfSchema);
    const { db } = writeDb(c, dbFor);
    const next = input.platform_product_id;

    const [[product], state, stamp] = await Promise.all([
      db.select({ slug: products.slug }).from(products).where(eq(products.id, id)),
      readModuleLinkState(db, id),
      productAuditStamp(db, id),
    ]);
    if (!product) throw notFoundError('product', { id });
    if (state.platformId === next) {
      return respond(c, { id, platform_product_id: next, changed: false });
    }

    if (next !== null) {
      const refusal = moduleLinkRefusal({
        productId: id,
        platformId: next,
        platform: await readPlatformFacts(db, next),
        productHasModules: state.hasModules,
        requireVisible: true,
      });
      if (refusal) throw refusedError(refusal);
      const [extensionPair] = await db
        .select({ id: productExtensions.productId })
        .from(productExtensions)
        .where(
          and(
            eq(productExtensions.productId, id),
            eq(productExtensions.hostProductId, next),
            isExtensionRow,
          ),
        );
      if (extensionPair) throw refusedError('pair_is_extension');
    }

    // Read before the batch, so the new family is read without the product in it and
    // the old family with it. The purge reaches both either way.
    const family = await moduleFamilySlugs(
      db,
      [state.platformId, next].filter((p): p is string => p !== null),
      id,
    );

    const session = c.get('auth');
    const entry: AuditLogEntry = {
      actorId: session.userId,
      actorType: auditActorType(session),
      action: next === null ? PRODUCT_MODULE_UNLINKED_ACTION : PRODUCT_MODULE_LINKED_ACTION,
      entityType: 'product',
      entityId: id,
      ...stamp,
      productId: id,
      beforeState: { moduleOf: state.platformId },
      afterState: { moduleOf: next },
      // §14.6: the platform the link names. On an unlink, the one it left.
      metadata: { source: MODULE_OF_AUDIT_SOURCE, platformId: next ?? state.platformId },
    };
    const link = moduleLinkStmts(db, id, next);
    try {
      const stmts: BatchStmt[] = [
        ...(next === null ? [] : [nestingSentinel(db, id, next)]),
        link.remove,
        ...(link.insert ? [link.insert] : []),
        auditInsert(db, entry),
      ];
      await db.batch(stmts as BatchTuple);
    } catch (error) {
      // Nothing committed. A promote or another admin made the link nest between the
      // read and the batch. Re-read and refuse as the read would have.
      if (isSentinelJsonAbort(error) && next !== null) {
        const fresh = await readModuleLinkState(db, id);
        if (fresh.hasModules) throw refusedError('product_has_modules');
        throw refusedError('platform_is_module');
      }
      throw error;
    }

    const tags = [...new Set([product.slug, ...family].map((slug) => `product:${slug}`))];
    for (let i = 0; i < tags.length; i += CACHE_PURGE_QUEUE_MAX_TAGS) {
      c.executionCtx.waitUntil(
        purgeTags(c, tags.slice(i, i + CACHE_PURGE_QUEUE_MAX_TAGS), 'moderation'),
      );
    }
    forwardAuditBatch(c, [entry], [], MODULE_OF_AUDIT_SOURCE);
    return respond(c, { id, platform_product_id: next, changed: true });
  };
}

function respond(c: VendorContext, body: AdminSetModuleOfResponse): Response {
  validateResponseInDev(c.env, () => {
    AdminSetModuleOfResponseSchema.parse(body);
  });
  return json(body);
}
