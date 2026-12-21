/**
 * What an owner's accept of a product proposal writes (AECI-1417, E6b.5; ADR 0042,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.22, `DATABASE_SCHEMA.md` §8.6f).
 *
 * Two halves, both pure over what the handler read:
 *
 *   - {@link resolveProposalTerms}: the proposal's taxonomy, find-only (ruling Q6). Each
 *     category, audience, phase and trade value is looked up against the stored terms,
 *     exactly as promote looks it up (slug pass, then name pass; trades add an alias
 *     pass). A value that names no term is DROPPED and listed, as promote reports it in
 *     `skipped[]` (AECI-1048). Neither path ever mints a term. "How teams use it" groups
 *     resolve against every stored audience and phase, as in promote, and an unresolved
 *     group is dropped and listed too. An `extensionOf` host must be a live product.
 *     AECI-2343 (§14.17 ruling 4): a `moduleOf` platform passes promote's link checks
 *     (it exists and is not itself a module), and each `dataObjects` value resolves
 *     find-only and is not in the platform's own list. A refused value is dropped and
 *     listed, under the `module` or `data_object` facet.
 *   - {@link planProposalAccept}: the one batch. The guarded decision UPDATE and the
 *     sentinel that aborts the batch when it matched no row (another owner or tab
 *     decided first), the sentinel that aborts it when the addressed vendor stopped
 *     owning its record, then the product INSERT and its joins, built from promote's own
 *     projection (`productEditableData`, `generateSlug` in `routes/promote.ts`). The
 *     handler appends the audit rows to the same batch.
 *
 * ── WHY NOT promote's create block ──────────────────────────────────────────────
 * `runPromoteIngest` plans the product inside a 2,000-line plan that also resolves
 * vendors by payload ref, resolves terms, plans integrations and claims, and fences
 * ownership. Lifting its create branch out would mean threading that state through a
 * new seam, and promote's behaviour must not move. So accept is a narrow builder over
 * the same helpers. What it shares with promote: the slug rule, the column projection,
 * the term-matching keys, the join tables and their order. What it does differently, by
 * ruling: every vendor link is the stored `vendorId` from the
 * proposal payload (ruling B), and the product is vendor-maintained from birth.
 *
 * ── THE MAINTENANCE MARKERS ─────────────────────────────────────────────────────
 * `maintained_by = 'vendor'` and `last_reviewed_at` = the accept time, the
 * `maintenanceTransferColumns` pair every vendor write sets (`STAGE_2_ATTESTATIONS_SPEC.md`
 * §13.9). It is what a vendor-created integration carries (§4c of
 * `STAGE_2_VENDOR_PORTAL_SPEC.md`, `claimColumns`). An owner who accepted the product
 * has reviewed it, and the product exists only because the owned vendor said yes. A
 * `lastReviewedAt` the review app sent is overridden for the same reason.
 * `promotion_status = 'promoted'` and `promoted_at` = the accept time, so the product
 * is public as a promoted product is.
 */

import type {
  DroppedProposalTerm,
  PromoteProduct,
  ProposalTermFacet,
  UsefulnessGroup,
  VendorProposalTerm,
} from '@aeci/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  productDataObjects,
  productAudiences,
  productCategories,
  productExtensions,
  productPhases,
  productProposals,
  productTrades,
  productVendors,
  products,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyPhases,
  taxonomyTrades,
} from '../db/schema';
import type { BatchStmt } from '../lib/audit';
import {
  loadDataObjectResolver,
  safeSlugify,
  type DataObjectResolver,
} from '../lib/data-object-vocabulary';
import { newProductEditStamps } from '../lib/field-captions';
import { changedOneRowSentinel } from '../lib/license-release-requests';
import { proposalVendorOwnedSentinel } from '../lib/product-proposals';
import {
  dataObjectsReplaceStmts,
  isModuleRow,
  MODULE_KIND,
  moduleNestingSentinel,
} from '../lib/product-relations';
import { taxonomyCountRecomputeStmts } from '../lib/taxonomy-counts';
import { productEditableData } from './promote';
import { maintenanceTransferColumns } from './vendor-shared';
import { runBatch } from '../db/batch';

/** A stored term, as the resolution needs it. */
export interface StoredTerm {
  id: string;
  slug: string;
  name: string;
}

/** Every stored term, keyed the way promote matches an incoming value. */
export interface ProposalTermIndex {
  categories: Map<string, StoredTerm>;
  audiences: Map<string, StoredTerm>;
  phases: Map<string, StoredTerm>;
  trades: Map<string, StoredTerm>;
  /** AECI-2343: the data-object vocabulary, the claim resolver's slug-then-alias rule. */
  dataObjects: DataObjectResolver;
}

/** What the accept needs to know about a `moduleOf` platform (AECI-2343, §14.6). */
export interface ProposalPlatformFacts {
  /** The platform is itself a module: nesting is refused. */
  isModule: boolean;
  /** The platform's own list. A proposed module may not repeat it (§14.5). */
  dataObjectIds: readonly string[];
}

/** Promote's two passes (AECI-970): every row's slug first, then `slugify(name)`, so a
 *  row's name can never shadow another row's slug. */
function facetIndex(rows: readonly StoredTerm[]): Map<string, StoredTerm> {
  const byKey = new Map<string, StoredTerm>();
  for (const row of rows) byKey.set(row.slug, row);
  for (const row of rows) {
    const key = safeSlugify(row.name);
    if (key && !byKey.has(key)) byKey.set(key, row);
  }
  return byKey;
}

/** Promote's three trade passes: slug, then name, then alias (`TRADES_VOCABULARY.md` §4). */
function tradeIndex(
  rows: ReadonlyArray<StoredTerm & { aliases: string[] | null }>,
): Map<string, StoredTerm> {
  const byKey = new Map<string, StoredTerm>();
  const add = (value: string | null | undefined, row: StoredTerm) => {
    const key = value ? safeSlugify(value) : null;
    if (key && !byKey.has(key)) byKey.set(key, row);
  };
  const terms = rows.map((r) => ({ term: { id: r.id, slug: r.slug, name: r.name }, row: r }));
  for (const { term } of terms) add(term.slug, term);
  for (const { term } of terms) add(term.name, term);
  for (const { term, row } of terms) for (const alias of row.aliases ?? []) add(alias, term);
  return byKey;
}

/** One read per facet table, in one round trip. The vocabularies are small and closed. */
export async function loadProposalTermIndex(db: Db): Promise<ProposalTermIndex> {
  const [[categories, audiences, phases, trades], dataObjects] = await Promise.all([
    loadFacetRows(db),
    loadDataObjectResolver(db),
  ]);
  return {
    categories: facetIndex(categories),
    audiences: facetIndex(audiences),
    phases: facetIndex(phases),
    trades: tradeIndex(trades),
    dataObjects,
  };
}

function loadFacetRows(db: Db) {
  return runBatch(db, [
    db
      .select({
        id: taxonomyCategories.id,
        slug: taxonomyCategories.slug,
        name: taxonomyCategories.name,
      })
      .from(taxonomyCategories),
    db
      .select({
        id: taxonomyAudiences.id,
        slug: taxonomyAudiences.slug,
        name: taxonomyAudiences.name,
      })
      .from(taxonomyAudiences),
    db
      .select({ id: taxonomyPhases.id, slug: taxonomyPhases.slug, name: taxonomyPhases.name })
      .from(taxonomyPhases),
    db
      .select({
        id: taxonomyTrades.id,
        slug: taxonomyTrades.slug,
        name: taxonomyTrades.name,
        aliases: taxonomyTrades.aliases,
      })
      .from(taxonomyTrades),
  ]);
}

/** The platform id a proposal's `moduleOf` names, if any (AECI-2343). Loaded with the
 *  `extensionOf` hosts, so it resolves through the same live-product map. */
export function proposalPlatformIds(product: PromoteProduct): string[] {
  return product.moduleOf?.supabaseId ? [product.moduleOf.supabaseId] : [];
}

/** For each named platform: whether it is itself a module, and its own data list. One
 *  round trip. A platform that does not exist is simply absent. */
export async function loadProposalPlatformFacts(
  db: Db,
  platformIds: readonly string[],
): Promise<Map<string, ProposalPlatformFacts>> {
  const ids = [...new Set(platformIds)];
  const out = new Map<string, ProposalPlatformFacts>();
  if (ids.length === 0) return out;
  const [moduleRows, listRows] = await runBatch(db, [
    db
      .select({ id: productExtensions.productId })
      .from(productExtensions)
      .where(and(inArray(productExtensions.productId, ids), isModuleRow)),
    db
      .select({ id: productDataObjects.productId, dataObjectId: productDataObjects.dataObjectId })
      .from(productDataObjects)
      .where(inArray(productDataObjects.productId, ids)),
  ]);
  const modules = new Set(moduleRows.map((r) => r.id));
  for (const id of ids) {
    out.set(id, {
      isModule: modules.has(id),
      dataObjectIds: listRows.filter((r) => r.id === id).map((r) => r.dataObjectId),
    });
  }
  return out;
}

/** The host product ids an `extensionOf` list names by id. A payload-local `ref` can
 *  name only the proposed product itself, which is never a host. */
export function proposalHostIds(product: PromoteProduct): string[] {
  return product.extensionOf.flatMap((h) => (h.supabaseId ? [h.supabaseId] : []));
}

export interface ResolvedProposalTerms {
  categories: StoredTerm[];
  audiences: StoredTerm[];
  phases: StoredTerm[];
  trades: StoredTerm[];
  /** `undefined`: the payload sent none, so the column is left at its default. */
  usefulness: { audiences: UsefulnessGroup[]; phases: UsefulnessGroup[] } | null | undefined;
  hosts: StoredTerm[];
  /** AECI-2343: the platform the product becomes a module of, or `null`. */
  platform: StoredTerm | null;
  /** AECI-2343: the data objects the product holds. Empty without a platform. */
  dataObjects: StoredTerm[];
  /** Every value the proposal names, in payload order, with whether it resolves. */
  terms: VendorProposalTerm[];
  /** The values an accept drops: `terms` with `exists: false`. */
  dropped: DroppedProposalTerm[];
}

/**
 * Resolve a proposal's taxonomy, find-only (ruling Q6). Pure: `index` is every stored
 * term and `hosts` every live product the `extensionOf` list names by id. Duplicate
 * values that resolve to one term link it once, as in promote.
 */
export function resolveProposalTerms(
  product: PromoteProduct,
  index: ProposalTermIndex,
  hosts: ReadonlyMap<string, StoredTerm>,
  platforms: ReadonlyMap<string, ProposalPlatformFacts> = new Map(),
): ResolvedProposalTerms {
  const terms: VendorProposalTerm[] = [];
  const note = (facet: ProposalTermFacet, value: string, found: StoredTerm | undefined) =>
    terms.push({ facet, value, name: found?.name ?? null, exists: found !== undefined });

  const facet = (
    values: readonly string[],
    byKey: ReadonlyMap<string, StoredTerm>,
    name: ProposalTermFacet,
  ): StoredTerm[] => {
    const out: StoredTerm[] = [];
    const seen = new Set<string>();
    for (const value of values) {
      const key = safeSlugify(value);
      const found = key ? byKey.get(key) : undefined;
      note(name, value, found);
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        out.push(found);
      }
    }
    return out;
  };

  const categories = facet(product.categories, index.categories, 'category');
  const audiences = facet(product.audiences, index.audiences, 'audience');
  const phases = facet(product.phases, index.phases, 'phase');
  const trades = facet(product.trades, index.trades, 'trade');

  // Usefulness resolves against every stored audience and phase, not only the
  // product's own: the promote rule (`resolveUsefulnessFacet`). Groups that land on
  // one term merge their points, as there.
  const groups = (
    input: ReadonlyArray<{ slug?: string; name?: string; points: string[] }>,
    byKey: ReadonlyMap<string, StoredTerm>,
  ): UsefulnessGroup[] => {
    const lookup = (value?: string) => {
      const key = value ? safeSlugify(value) : null;
      return key ? byKey.get(key) : undefined;
    };
    const merged = new Map<string, UsefulnessGroup>();
    for (const g of input) {
      const found = lookup(g.slug) ?? lookup(g.name);
      note('usefulness', g.slug ?? g.name ?? '', found);
      if (!found) continue;
      const existing = merged.get(found.slug);
      if (existing) existing.points.push(...g.points);
      else merged.set(found.slug, { slug: found.slug, name: found.name, points: [...g.points] });
    }
    return [...merged.values()];
  };
  const usefulness =
    product.usefulness === null
      ? null
      : product.usefulness
        ? {
            audiences: groups(product.usefulness.audiences, index.audiences),
            phases: groups(product.usefulness.phases, index.phases),
          }
        : undefined;

  const hostTerms: StoredTerm[] = [];
  for (const ref of product.extensionOf) {
    const id = ref.supabaseId ?? ref.ref ?? '';
    const found = ref.supabaseId ? hosts.get(ref.supabaseId) : undefined;
    note('extension', id, found);
    if (found && !hostTerms.some((h) => h.id === found.id)) hostTerms.push(found);
  }

  // AECI-2343: promote's module-link checks. A new product has no modules and is never
  // its own platform, so what is left is "exists" and "is not itself a module".
  let platform: StoredTerm | null = null;
  const platformId = product.moduleOf?.supabaseId;
  if (platformId) {
    const found = hosts.get(platformId);
    const facts = platforms.get(platformId);
    const ok = found !== undefined && facts !== undefined && !facts.isModule;
    note('module', platformId, ok ? found : undefined);
    if (ok) platform = found;
  }
  // The list is stored only on a module or a platform. A new product cannot be a
  // platform yet, so without a platform every value is dropped.
  const platformWide = new Set(platformId ? (platforms.get(platformId)?.dataObjectIds ?? []) : []);
  const dataObjects: StoredTerm[] = [];
  for (const value of product.dataObjects ?? []) {
    const term = platform ? index.dataObjects(value) : undefined;
    const ok = term !== undefined && !platformWide.has(term.id);
    note('data_object', value, ok ? term : undefined);
    if (ok && !dataObjects.some((d) => d.id === term.id)) dataObjects.push(term);
  }

  return {
    categories,
    audiences,
    phases,
    trades,
    usefulness,
    hosts: hostTerms,
    platform,
    dataObjects,
    terms,
    dropped: terms.filter((t) => !t.exists).map(({ facet: f, value }) => ({ facet: f, value })),
  };
}

export interface ProposalAcceptInput {
  proposalId: string;
  /** The owned vendor the proposal is addressed to. */
  vendorId: string;
  productId: string;
  slug: string;
  product: PromoteProduct;
  /** Every vendor link, in payload order, with its stored primary flag (ruling B). */
  links: ReadonlyArray<{ vendorId: string; isPrimary: boolean }>;
  resolved: ResolvedProposalTerms;
  now: string;
  decidedBy: string;
  /** AECI-1238: the hide plan (`prepareHiddenProductInsert`). Its columns go on the
   *  product INSERT and its statements after the join rows. */
  hidden?: { columns: Partial<typeof products.$inferInsert>; stmts: BatchStmt[] };
}

/**
 * The accept's statements, audit rows excluded (the handler stamps and appends them).
 *
 * Order is load-bearing:
 *   1. the guarded decision UPDATE (`decision IS NULL`), then
 *   2. `changedOneRowSentinel`, which reads `changes()` of statement 1 and aborts the
 *      batch when it matched nothing: another owner or tab decided first;
 *   3. `proposalVendorOwnedSentinel`: aborts when the addressed vendor no longer owns
 *      its record (a "Return records to AECi" between the read and the batch);
 *   4. {@link planProductInsert}: the product INSERT, then its join rows. A vendor deleted since the read fails
 *      the `product_vendors` FK and rolls the batch back: no half-linked product.
 */
export function planProposalAccept(db: Db, input: ProposalAcceptInput): BatchStmt[] {
  const { productId: pid, resolved } = input;
  return [
    db
      .update(productProposals)
      .set({
        decision: 'accepted',
        decidedAt: input.now,
        decidedBy: input.decidedBy,
        createdProductId: pid,
      })
      .where(and(eq(productProposals.id, input.proposalId), isNull(productProposals.decision))),
    changedOneRowSentinel(db),
    proposalVendorOwnedSentinel(db, input.vendorId),
    ...planProductInsert(db, {
      productId: pid,
      slug: input.slug,
      name: input.product.name,
      now: input.now,
      columns: {
        ...(resolved.usefulness ? { usefulness: resolved.usefulness } : {}),
        ...productEditableData(input.product),
        ...(input.hidden?.columns ?? {}),
      },
      links: input.links,
      terms: resolved,
    }),
    ...(input.hidden?.stmts ?? []),
    // AECI-2257: the new product's joins move the stored taxonomy term counts. After the
    // hide statements, so a product created hidden counts toward no term.
    ...taxonomyCountRecomputeStmts(db),
  ];
}

/** What {@link planProductInsert} writes. */
export interface ProductInsertInput {
  productId: string;
  slug: string;
  name: string;
  now: string;
  /** The editable columns. The maintenance markers are applied AFTER them, so a
   *  projected `lastReviewedAt` never survives. */
  columns: Partial<typeof products.$inferInsert>;
  links: ReadonlyArray<{ vendorId: string; isPrimary: boolean }>;
  terms: Pick<ResolvedProposalTerms, 'categories' | 'audiences' | 'phases' | 'trades' | 'hosts'> &
    Partial<Pick<ResolvedProposalTerms, 'platform' | 'dataObjects'>>;
}

/**
 * A vendor-maintained, promoted product and its join rows: the half the proposal accept
 * and the owner's own create (AECI-1424, `routes/vendor-product-create.ts`) share. No
 * statement here touches a `taxonomy_*` table: every term id was resolved before.
 *
 * `promotion_status = 'promoted'` and `promoted_at` = `now`, so the product is public
 * as a promoted product is. `maintained_by = 'vendor'` and `last_reviewed_at` = `now`
 * (`maintenanceTransferColumns`), the markers a vendor-created integration carries.
 * A vendor deleted since the caller's read fails the `product_vendors` FK and rolls
 * the batch back: no half-linked product.
 */
export function planProductInsert(db: Db, input: ProductInsertInput): BatchStmt[] {
  const { productId: pid, terms } = input;
  const stmts: BatchStmt[] = [
    db.insert(products).values({
      id: pid,
      slug: input.slug,
      name: input.name,
      promotionStatus: 'promoted',
      promotedAt: input.now,
      ...input.columns,
      // AFTER the projection, which can carry the review app's `lastReviewedAt`.
      ...maintenanceTransferColumns(input.now),
      // AECI-1614: what the vendor's own write put in each group, so a caption's date is
      // a real write. An empty group earns no stamp, and so no caption.
      ...newProductEditStamps(
        {
          description: input.columns.description ?? null,
          summary: input.columns.summary ?? null,
          website: input.columns.website ?? null,
          categories: terms.categories.map((t) => t.id),
          usefulness: input.columns.usefulness ?? null,
          toolIntegrationsUrl: input.columns.toolIntegrationsUrl ?? null,
          apiDocsUrl: input.columns.apiDocsUrl ?? null,
          trades: terms.trades.map((t) => t.id),
          audiences: terms.audiences.map((t) => t.id),
          phases: terms.phases.map((t) => t.id),
        },
        input.now,
      ),
      // AECI-2343: the data list's caption stamp, as the groups above get theirs. The
      // source stays NULL, as `usefulness_source` does on an accept.
      ...(terms.dataObjects?.length ? { dataObjectsEditedAt: input.now } : {}),
    }),
  ];
  if (input.links.length) {
    stmts.push(
      db
        .insert(productVendors)
        .values(
          input.links.map((l) => ({
            productId: pid,
            vendorId: l.vendorId,
            isPrimary: l.isPrimary,
          })),
        )
        .onConflictDoNothing(),
    );
  }
  if (terms.categories.length) {
    stmts.push(
      db
        .insert(productCategories)
        .values(terms.categories.map((t) => ({ productId: pid, categoryId: t.id }))),
    );
  }
  if (terms.audiences.length) {
    stmts.push(
      db
        .insert(productAudiences)
        .values(terms.audiences.map((t) => ({ productId: pid, audienceId: t.id }))),
    );
  }
  if (terms.phases.length) {
    stmts.push(
      db.insert(productPhases).values(terms.phases.map((t) => ({ productId: pid, phaseId: t.id }))),
    );
  }
  if (terms.trades.length) {
    stmts.push(
      db.insert(productTrades).values(terms.trades.map((t) => ({ productId: pid, tradeId: t.id }))),
    );
  }
  if (terms.hosts.length) {
    stmts.push(
      db
        .insert(productExtensions)
        .values(terms.hosts.map((h) => ({ productId: pid, hostProductId: h.id }))),
    );
  }
  // AECI-2343 (§14.6 order): the module insert after the extension insert, then the list.
  if (terms.platform) {
    // The commit-time nesting check: aborts when the platform became a module since the
    // read. The accept handler re-reads and answers 409 MODULE_LINK_REFUSED.
    stmts.push(moduleNestingSentinel(db, pid, terms.platform.id));
    stmts.push(
      db
        .insert(productExtensions)
        .values({ productId: pid, hostProductId: terms.platform.id, kind: MODULE_KIND }),
    );
  }
  if (terms.dataObjects?.length) {
    stmts.push(
      ...dataObjectsReplaceStmts(
        db,
        pid,
        terms.dataObjects.map((d) => d.id),
        input.now,
        { fenced: false },
      ),
    );
  }
  return stmts;
}
