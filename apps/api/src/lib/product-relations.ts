/**
 * Product relations: the module link and the data-object list (AECI-2343,
 * `docs/STAGE_1_5_SPEC.md` §14.3 to §14.7a). The ONE place the writers share.
 *
 * Four writers use it, and each must apply the same checks:
 *
 *   - promote (`routes/promote.ts`, §14.6): `moduleOf` and `dataObjects`, fenced;
 *   - a proposal accept (`routes/vendor-proposal-accept.ts`, §14.17 ruling 4);
 *   - the admin link route (`routes/admin-module-of.ts`, §14.7a);
 *   - the vendor PATCH and the AECi facet lock, AECI-2345 (§14.7): use
 *     {@link planDataObjectList} for the checks and {@link dataObjectsReplaceStmts}
 *     with `fenced: false` for the write, plus the `data_objects_source` /
 *     `data_objects_edited_at` columns in the same batch.
 *
 * The link lives on `product_extensions` with `kind = 'module'`; `host_product_id` is
 * the platform. The partial unique index `product_extensions_module_key` allows one
 * module row per child. Nesting is refused here, in the planning checks: a module's
 * platform may not itself be a module, and a product with modules may not become one.
 *
 * Every read here is a narrow point read. None is rate-limited or cached.
 */
import type {
  DataObjectTermRef,
  ModuleLinkRefusalReason,
  VendorRelatedProduct,
} from '@aeci/shared';
import { and, asc, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  productDataObjects,
  productExtensions,
  products,
  productVendors,
  taxonomyDataObjects,
} from '../db/schema';

import type { BatchStmt } from './audit';
import { textAsc } from './collation';
import { displayOrderAsc } from './display-order';
import type { DataObjectResolver, DataObjectTerm } from './data-object-vocabulary';
import { ONE_ROW } from './integration-claims';
import { runBatch } from '../db/batch';

/** `product_extensions.kind` for the module relation. */
export const MODULE_KIND = 'module' as const;
/** `product_extensions.kind` for the extension relation (§13.3b), the column default. */
export const EXTENSION_KIND = 'extension' as const;

/** `kind = 'module'`, for a `product_extensions` WHERE. */
export const isModuleRow: SQL = eq(productExtensions.kind, MODULE_KIND);
/** `kind = 'extension'`, for a `product_extensions` WHERE (§14.3's scoping). */
export const isExtensionRow: SQL = eq(productExtensions.kind, EXTENSION_KIND);

/** What a module-link check needs to know about the product being linked. */
export interface ModuleLinkState {
  /** The platform the product is a module of now, or `null`. */
  platformId: string | null;
  /** Whether the product is itself a platform: some product is its module. */
  hasModules: boolean;
}

/** The product's current module link and whether it has modules. Two point reads on
 *  the primary key and the host index, in one round trip. */
export async function readModuleLinkState(db: Db, productId: string): Promise<ModuleLinkState> {
  const [linkRows, moduleRows] = await runBatch(db, [
    db
      .select({ platformId: productExtensions.hostProductId })
      .from(productExtensions)
      .where(and(eq(productExtensions.productId, productId), isModuleRow)),
    db
      .select({ productId: productExtensions.productId })
      .from(productExtensions)
      .where(and(eq(productExtensions.hostProductId, productId), isModuleRow))
      .limit(1),
  ]);
  return { platformId: linkRows[0]?.platformId ?? null, hasModules: moduleRows.length > 0 };
}

/** What a module-link check needs to know about the named platform. */
export interface PlatformFacts {
  id: string;
  slug: string;
  hidden: boolean;
  /** The platform is itself a module of some product. */
  isModule: boolean;
}

/** The named platform, or `null` when no product has that id. */
export async function readPlatformFacts(db: Db, platformId: string): Promise<PlatformFacts | null> {
  const [rows, moduleRows] = await runBatch(db, [
    db
      .select({ id: products.id, slug: products.slug, hiddenAt: products.hiddenAt })
      .from(products)
      .where(eq(products.id, platformId)),
    db
      .select({ productId: productExtensions.productId })
      .from(productExtensions)
      .where(and(eq(productExtensions.productId, platformId), isModuleRow)),
  ]);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    hidden: row.hiddenAt !== null,
    isModule: moduleRows.length > 0,
  };
}

/**
 * Promote's module-link checks (§14.6), shared by every link writer. Returns the reason
 * the link is refused, or `null` when it may be written. `requireVisible` is the admin
 * route's extra rule (§14.7a: "The platform exists and is visible"); promote and accept
 * only require the platform to exist, as `extensionOf` does.
 */
export function moduleLinkRefusal(input: {
  productId: string;
  platformId: string;
  platform: PlatformFacts | null;
  productHasModules: boolean;
  requireVisible?: boolean;
}): ModuleLinkRefusalReason | null {
  if (input.platformId === input.productId) return 'self';
  if (!input.platform) return 'platform_not_found';
  if (input.requireVisible && input.platform.hidden) return 'platform_not_found';
  if (input.platform.isModule) return 'platform_is_module';
  if (input.productHasModules) return 'product_has_modules';
  return null;
}

/** The sentence `skipped[].reason` carries for each refusal. */
export function moduleLinkRefusalMessage(
  reason: ModuleLinkRefusalReason,
  platformId: string,
): string {
  switch (reason) {
    case 'platform_not_found':
      return `platform product ${platformId} not found; the stored module link is unchanged`;
    case 'self':
      return 'moduleOf names the product itself; the stored module link is unchanged';
    case 'platform_is_module':
      return `platform product ${platformId} is itself a module, and modules do not nest; the stored module link is unchanged`;
    case 'product_has_modules':
      return 'this product has modules, so it cannot be a module; the stored module link is unchanged';
    case 'pair_is_extension':
      return `this product is an extension of ${platformId}, and one pair holds one kind`;
  }
}

/**
 * The statements that move a product's module link to `platformId`, or clear it on
 * `null`: delete the product's module row, then insert the new one. No `ON CONFLICT DO
 * NOTHING` on the insert (§14.6): the checks make a conflict impossible, so one is a
 * bug and failing the batch is the right answer. The caller orders these after the
 * scoped extension delete, so a pair that was an extension converts in one batch.
 */
export function moduleLinkStmts(
  db: Db,
  productId: string,
  platformId: string | null,
): { remove: BatchStmt; insert: BatchStmt | null } {
  return {
    remove: db
      .delete(productExtensions)
      .where(and(eq(productExtensions.productId, productId), isModuleRow)),
    insert:
      platformId === null
        ? null
        : db
            .insert(productExtensions)
            .values({ productId, hostProductId: platformId, kind: MODULE_KIND }),
  };
}

/** The token {@link moduleNestingSentinel} raises. */
export const MODULE_NESTING_ABORT = 'module-link-nesting';

/**
 * The commit-time half of the nesting checks (§14.3). A batch statement that ABORTS the
 * batch when the link would nest: the platform has become a module, or the product has
 * gained a module, since the planning read. The `json()` abort every sentinel uses
 * (SQLite has no `RAISE()` outside triggers), selected FROM a one-row constant so it
 * runs once. Every module-link writer pushes it just before its module insert: promote,
 * a proposal accept and the admin route.
 */
export function moduleNestingSentinel(db: Db, productId: string, platformId: string): BatchStmt {
  return db
    .select({
      guard: sql`CASE WHEN EXISTS (SELECT 1 FROM ${productExtensions}
          WHERE ${productExtensions.productId} = ${platformId}
            AND ${productExtensions.kind} = ${MODULE_KIND})
        OR EXISTS (SELECT 1 FROM ${productExtensions}
          WHERE ${productExtensions.hostProductId} = ${productId}
            AND ${productExtensions.kind} = ${MODULE_KIND})
        THEN json(${MODULE_NESTING_ABORT}) END`,
    })
    .from(ONE_ROW);
}

/** Whether a link of `productId` under `platformId` would nest now. The re-read a writer
 *  runs after {@link moduleNestingSentinel} aborted its batch, to name the cause. */
export async function moduleLinkNestsNow(
  db: Db,
  productId: string,
  platformId: string,
): Promise<boolean> {
  const [state, platform] = await Promise.all([
    readModuleLinkState(db, productId),
    readPlatformFacts(db, platformId),
  ]);
  return state.hasModules || (platform?.isModule ?? false);
}

/** `products.id = ? AND data_objects_source IS NULL`: the guard on the
 *  `product.data_objects_updated` audit row promote writes, so a list the fence kept
 *  out records no write (§14.6). For `auditInsertWhere` with `from: products`. */
export function dataObjectsFenceOpenRow(productId: string): SQL {
  return and(eq(products.id, productId), sql`${products.dataObjectsSource} IS NULL`) as SQL;
}

/** The product's stored data-object ids. */
export async function readDataObjectIds(db: Db, productId: string): Promise<string[]> {
  const rows = await db
    .select({ id: productDataObjects.dataObjectId })
    .from(productDataObjects)
    .where(eq(productDataObjects.productId, productId));
  return rows.map((r) => r.id);
}

/** One value the list write refused, and why. */
export interface DataObjectListMiss {
  value: string;
  reason: 'unknown' | 'platform_wide';
}

/** The outcome of {@link planDataObjectList}. */
export interface DataObjectListPlan {
  /** The terms to store, deduplicated, in input order. */
  terms: DataObjectTerm[];
  misses: DataObjectListMiss[];
}

/**
 * Resolve a data-object list (§14.4, §14.6, §14.7), find-only by slug then alias with
 * the claim resolver's rule. Duplicates collapse to one term. On a module,
 * `platformListIds` is the platform's own list, and a term in it is refused as
 * platform-wide (§14.5). Pass an empty list for a platform: its own list has no such
 * check. The caller decides first whether the product has a family at all, because a
 * product in no family carries no list and that refusal is the whole field.
 */
export function planDataObjectList(
  values: readonly string[],
  resolve: DataObjectResolver,
  platformListIds: readonly string[],
): DataObjectListPlan {
  const platformWide = new Set(platformListIds);
  const terms: DataObjectTerm[] = [];
  const misses: DataObjectListMiss[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const term = resolve(value);
    if (!term) {
      misses.push({ value, reason: 'unknown' });
      continue;
    }
    if (platformWide.has(term.id)) {
      misses.push({ value, reason: 'platform_wide' });
      continue;
    }
    if (seen.has(term.id)) continue;
    seen.add(term.id);
    terms.push(term);
  }
  return { terms, misses };
}

/** Whether two id lists hold the same set. A restated list writes nothing (§14.6). */
export function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = new Set(a);
  return b.every((id) => left.has(id)) && left.size === new Set(b).size;
}

/** `(SELECT data_objects_source FROM products WHERE id = ?) IS NULL`: the promote fence
 *  (§14.6), evaluated inside each statement so a vendor edit landing between the plan
 *  and the commit still wins. */
export function dataObjectsFenceOpen(productId: string): SQL {
  return sql`(SELECT ${products.dataObjectsSource} FROM ${products} WHERE ${products.id} = ${productId}) IS NULL`;
}

/**
 * Replace the product's data-object list with `ids`. Two statements: the delete, then
 * one INSERT … SELECT from the vocabulary table, so the row count never costs a bound
 * parameter per row beyond the id list (at most the vocabulary's size, well under D1's
 * 100). With `fenced: true` (promote) both carry {@link dataObjectsFenceOpen}, so a
 * list a vendor or AECi has edited is left alone. The vendor PATCH and the facet lock
 * write with `fenced: false` (AECI-2345).
 */
export function dataObjectsReplaceStmts(
  db: Db,
  productId: string,
  ids: readonly string[],
  now: string,
  opts: { fenced: boolean },
): BatchStmt[] {
  const fence = opts.fenced ? dataObjectsFenceOpen(productId) : undefined;
  const stmts: BatchStmt[] = [
    db.delete(productDataObjects).where(and(eq(productDataObjects.productId, productId), fence)),
  ];
  if (ids.length) {
    stmts.push(
      db.insert(productDataObjects).select(
        db
          .select({
            productId: sql`${productId}`.as('product_id'),
            dataObjectId: taxonomyDataObjects.id,
            createdAt: sql`${now}`.as('created_at'),
          })
          .from(taxonomyDataObjects)
          .where(and(inArray(taxonomyDataObjects.id, [...ids]), fence)),
      ),
    );
  }
  return stmts;
}

/**
 * Slugs of every family the given platforms head: each platform and all of its modules,
 * minus `exceptProductId`. For the admin link route's purge (§14.12(c)): the old
 * platform's family and the new one's. One read.
 */
export async function moduleFamilySlugs(
  db: Db,
  platformIds: readonly string[],
  exceptProductId: string,
): Promise<string[]> {
  if (platformIds.length === 0) return [];
  const ids = [...new Set(platformIds)];
  const rows = await db
    .select({ slug: products.slug })
    .from(products)
    .where(
      and(
        ne(products.id, exceptProductId),
        sql`(${inArray(products.id, ids)} OR ${products.id} IN (
          SELECT ${productExtensions.productId} FROM ${productExtensions}
           WHERE ${productExtensions.kind} = ${MODULE_KIND}
             AND ${inArray(productExtensions.hostProductId, ids)}))`,
      ),
    );
  return rows.map((r) => r.slug);
}

/**
 * A related product as the loader reads it. `listed` is whether the vendor portal may
 * name it: the public page would show it (`visibleProductWhere`), or the calling vendor
 * owns it.
 */
export interface RelatedProductRow extends VendorRelatedProduct {
  listed: boolean;
}

/**
 * A product's module link, modules and data lists (AECI-2345, §14.7), as stored. The
 * PATCH checks read it whole, hidden relations included, so a hidden platform's list
 * still refuses a platform-wide term. The portal reads it through
 * {@link vendorRelationsView}, which drops what the vendor may not see.
 */
export interface VendorProductRelations {
  /** The stored list's slugs, in vocabulary `display_order`. */
  dataObjectSlugs: string[];
  /** The platform this product is a module of, or `null`. */
  moduleOf: RelatedProductRow | null;
  /** This product's modules, A to Z by `textAsc`, then `id`. */
  modules: RelatedProductRow[];
  /** On a module, its platform's own list (§14.5), in vocabulary `display_order`. */
  platformSharedDataObjects: DataObjectTermRef[];
}

/** No relation and no list: what a product in no family reads as. */
export function noProductRelations(): VendorProductRelations {
  return { dataObjectSlugs: [], moduleOf: null, modules: [], platformSharedDataObjects: [] };
}

/** The relation fields `VendorProduct` carries (§14.9 names, AECI-2345). */
export interface VendorRelationsView {
  dataObjectSlugs: string[];
  moduleOf: VendorRelatedProduct | null;
  modules: VendorRelatedProduct[];
  platformSharedDataObjects: DataObjectTermRef[];
}

/**
 * What the vendor portal may show of {@link VendorProductRelations}. A related product
 * that the public page hides is dropped, unless the calling vendor owns it: its id,
 * slug and name would otherwise reach a vendor that may not own it (security review on
 * AECI-2345). A dropped platform takes its shared list with it, so the module reads as
 * in no family and its portal shows no Data tab. The stored list itself is the
 * vendor's own and always shows.
 */
export function vendorRelationsView(relations: VendorProductRelations): VendorRelationsView {
  const strip = ({ id, slug, name }: RelatedProductRow): VendorRelatedProduct => ({
    id,
    slug,
    name,
  });
  const platform = relations.moduleOf?.listed ? relations.moduleOf : null;
  return {
    dataObjectSlugs: relations.dataObjectSlugs,
    moduleOf: platform ? strip(platform) : null,
    modules: relations.modules.filter((m) => m.listed).map(strip),
    platformSharedDataObjects: platform ? relations.platformSharedDataObjects : [],
  };
}

/** Product ids per {@link loadVendorProductRelations} batch. The list statement binds
 *  each id twice and the two link statements once plus the vendor id, so 40 ids stay
 *  under D1's 100 bound parameters. */
const RELATIONS_CHUNK = 40;

/** `products` is visible, or the vendor owns it: whether the portal may name it. */
function listedFor(vendorId: string) {
  return sql<number>`(${products.hiddenAt} IS NULL OR EXISTS (SELECT 1 FROM ${productVendors}
    WHERE ${productVendors.productId} = ${products.id}
      AND ${productVendors.vendorId} = ${vendorId}))`;
}

/**
 * The module link, the modules and the data lists of the given products, for
 * `VendorProduct` (`GET /api/vendor/me` and the PATCH, AECI-2345). Three reads in one
 * `db.batch` per 40 ids: the module rows with their platform, the module rows that
 * name these products as platform, and every list held by these products or by their
 * platforms. A platform the vendor does not own still appears, because the module's
 * picker needs its list (§14.7). Each related product carries `listed` for
 * `vendorId`, and {@link vendorRelationsView} applies it before anything reaches the
 * wire.
 */
export async function loadVendorProductRelations(
  db: Db,
  productIds: readonly string[],
  vendorId: string,
): Promise<Map<string, VendorProductRelations>> {
  const out = new Map<string, VendorProductRelations>(
    productIds.map((id) => [id, noProductRelations()]),
  );
  const listed = listedFor(vendorId);
  for (let i = 0; i < productIds.length; i += RELATIONS_CHUNK) {
    const ids = productIds.slice(i, i + RELATIONS_CHUNK);
    const [links, children, lists] = await runBatch(db, [
      db
        .select({
          productId: productExtensions.productId,
          id: products.id,
          slug: products.slug,
          name: products.name,
          listed,
        })
        .from(productExtensions)
        .innerJoin(products, eq(products.id, productExtensions.hostProductId))
        .where(and(inArray(productExtensions.productId, ids), isModuleRow)),
      db
        .select({
          platformId: productExtensions.hostProductId,
          id: products.id,
          slug: products.slug,
          name: products.name,
          listed,
        })
        .from(productExtensions)
        .innerJoin(products, eq(products.id, productExtensions.productId))
        .where(and(inArray(productExtensions.hostProductId, ids), isModuleRow))
        .orderBy(textAsc(products.name), asc(products.id)),
      db
        .select({
          productId: productDataObjects.productId,
          slug: taxonomyDataObjects.slug,
          name: taxonomyDataObjects.name,
        })
        .from(productDataObjects)
        .innerJoin(taxonomyDataObjects, eq(taxonomyDataObjects.id, productDataObjects.dataObjectId))
        .where(
          or(
            inArray(productDataObjects.productId, ids),
            sql`${productDataObjects.productId} IN (SELECT ${productExtensions.hostProductId}
              FROM ${productExtensions}
              WHERE ${productExtensions.kind} = ${MODULE_KIND}
                AND ${inArray(productExtensions.productId, ids)})`,
          ),
        )
        .orderBy(
          ...displayOrderAsc(taxonomyDataObjects.displayOrder),
          textAsc(taxonomyDataObjects.name),
          asc(taxonomyDataObjects.slug),
        ),
    ]);
    const listOf = new Map<string, DataObjectTermRef[]>();
    for (const row of lists) {
      const list = listOf.get(row.productId) ?? [];
      list.push({ slug: row.slug, name: row.name });
      listOf.set(row.productId, list);
    }
    for (const id of ids) {
      out.get(id)!.dataObjectSlugs = (listOf.get(id) ?? []).map((term) => term.slug);
    }
    for (const link of links) {
      const entry = out.get(link.productId);
      if (!entry) continue;
      entry.moduleOf = { id: link.id, slug: link.slug, name: link.name, listed: !!link.listed };
      entry.platformSharedDataObjects = listOf.get(link.id) ?? [];
    }
    for (const child of children) {
      out.get(child.platformId)?.modules.push({
        id: child.id,
        slug: child.slug,
        name: child.name,
        listed: !!child.listed,
      });
    }
  }
  return out;
}
