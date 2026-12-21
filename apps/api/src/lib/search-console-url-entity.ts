/**
 * Search-console URL → entity columns (AECI-936, `VENDOR_PERFORMANCE_SPEC.md` §3.6).
 *
 * Google Search Console and Bing Webmaster Tools key every figure on an absolute URL.
 * The four `search_console_*` tables store that URL and, beside it, the catalogue
 * entity it names, resolved here at write time:
 *
 * - `/products/:slug` sets `productId`;
 * - `/vendors/:slug` sets `vendorId`;
 * - a pair page (`parsePairPagePath`) sets the two pair columns in `canonicalPairIds`
 *   order and leaves `productId` NULL, the `page_views` rule (AECI-929, §13 D25);
 * - any other path, and any host but the canonical one, sets nothing.
 *
 * A slug that resolves to no row stores NULL, never a guess (the existence check).
 * The row itself is still written: the URL is the key, the entity is a label.
 *
 * ── UNLIKE `page_views`, THIS FOLLOWS `slug_redirects` ─────────────────────────
 *
 * Page-view ingest looks slugs up in `products` / `vendors` only, because a retired
 * slug 301s before the page renders and the view is recorded under the new URL.
 * Search engines keep reporting the old URL for weeks after a rename, and those
 * impressions belong to the renamed entity. So a slug with no live row is walked
 * through `slug_redirects` to its terminal slug (`followSlugRedirectChain`). A live
 * row always beats a redirect, as everywhere else (`slug-redirect.ts`).
 *
 * ── ONE BATCH PER CALL ─────────────────────────────────────────────────────────
 *
 * The caller hands over every URL of a pull at once. The slugs are read in ONE
 * `db.batch`: the redirect map, the products and vendors named by the URLs, and the
 * products and vendors the redirects point to. The `IN` lists are chunked under D1's
 * 100-bound-parameter cap, all inside that one batch. No query per URL.
 */
import { canonicalPairIds, parsePairPagePath } from '@aeci/shared';
import { inArray, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { products, slugRedirects, vendors } from '../db/schema';
import { followSlugRedirectChain } from './slug-redirect';
import { runBatch } from '../db/batch';

/** The only host whose URLs resolve. `demo.` and the apex report rows too (the
 *  Google property is a domain property), and they never name a production entity. */
export const SEARCH_CONSOLE_CANONICAL_HOST = 'www.aecintegrations.com';

/** Slugs per `IN (…)` list. D1 allows 100 bound parameters per statement. */
const SLUG_CHUNK = 90;

/** The entity columns every `search_console_*` row carries. */
export interface SearchConsoleUrlEntity {
  productId: string | null;
  vendorId: string | null;
  pairProductAId: string | null;
  pairProductBId: string | null;
}

export const NO_SEARCH_CONSOLE_ENTITY: Readonly<SearchConsoleUrlEntity> = Object.freeze({
  productId: null,
  vendorId: null,
  pairProductAId: null,
  pairProductBId: null,
});

/** What a URL names before any slug is looked up. */
export type SearchConsoleUrlTarget =
  | { kind: 'product'; slug: string }
  | { kind: 'vendor'; slug: string }
  | { kind: 'pair'; a: string; b: string };

const PRODUCT_PATH_RE = /^\/products\/([^/]+)$/;
const VENDOR_PATH_RE = /^\/vendors\/([^/]+)$/;

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * The catalogue page an absolute URL names, or `null`.
 *
 * Only the canonical host counts. The query string and fragment are ignored, and
 * trailing slashes are stripped, because an engine reports `…/procore/` and
 * `…/procore?utm=x` as their own URLs while the page is the same one. An
 * unparseable URL, or a segment that does not decode, is `null`.
 */
export function parseSearchConsoleUrl(url: string): SearchConsoleUrlTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== SEARCH_CONSOLE_CANONICAL_HOST) return null;
  const path = parsed.pathname.replace(/\/+$/, '');

  const pair = parsePairPagePath(path);
  if (pair) {
    const a = decodeSegment(pair.a);
    const b = decodeSegment(pair.b);
    return a && b && a !== b ? { kind: 'pair', a, b } : null;
  }
  const product = PRODUCT_PATH_RE.exec(path);
  if (product) {
    const slug = decodeSegment(product[1]!);
    return slug ? { kind: 'product', slug } : null;
  }
  const vendor = VENDOR_PATH_RE.exec(path);
  if (vendor) {
    const slug = decodeSegment(vendor[1]!);
    return slug ? { kind: 'vendor', slug } : null;
  }
  return null;
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += SLUG_CHUNK) out.push(items.slice(i, i + SLUG_CHUNK));
  return out;
}

/**
 * The entity columns for each URL, keyed by the URL exactly as passed in. Every
 * input URL has an entry; a URL that names nothing maps to all-NULL. Runs no query
 * when no URL names a catalogue page.
 */
export async function resolveSearchConsoleUrlEntities(
  db: Db,
  urls: readonly string[],
): Promise<Map<string, SearchConsoleUrlEntity>> {
  const targets = new Map<string, SearchConsoleUrlTarget | null>();
  const productSlugs = new Set<string>();
  const vendorSlugs = new Set<string>();
  for (const url of urls) {
    if (targets.has(url)) continue;
    const target = parseSearchConsoleUrl(url);
    targets.set(url, target);
    if (target?.kind === 'product') productSlugs.add(target.slug);
    else if (target?.kind === 'pair') {
      productSlugs.add(target.a);
      productSlugs.add(target.b);
    } else if (target?.kind === 'vendor') vendorSlugs.add(target.slug);
  }

  const out = new Map<string, SearchConsoleUrlEntity>();
  if (productSlugs.size === 0 && vendorSlugs.size === 0) {
    for (const url of targets.keys()) out.set(url, { ...NO_SEARCH_CONSOLE_ENTITY });
    return out;
  }

  // Redirect targets are read by subquery, so the one batch also holds the rows a
  // walked chain can end on. The redirect table holds a handful of rows.
  const redirectTargets = (entity: 'product' | 'vendor') =>
    sql`(SELECT ${slugRedirects.toSlug} FROM ${slugRedirects} WHERE ${slugRedirects.entity} = ${entity})`;
  const productReads = [
    ...chunks([...productSlugs]).map((chunk) =>
      db
        .select({ id: products.id, slug: products.slug })
        .from(products)
        .where(inArray(products.slug, chunk)),
    ),
    db
      .select({ id: products.id, slug: products.slug })
      .from(products)
      .where(sql`${products.slug} IN ${redirectTargets('product')}`),
  ];
  const vendorReads = [
    ...chunks([...vendorSlugs]).map((chunk) =>
      db
        .select({ id: vendors.id, slug: vendors.slug })
        .from(vendors)
        .where(inArray(vendors.slug, chunk)),
    ),
    db
      .select({ id: vendors.id, slug: vendors.slug })
      .from(vendors)
      .where(sql`${vendors.slug} IN ${redirectTargets('vendor')}`),
  ];
  const [redirectRows, ...slugRows] = await runBatch(db, [
    db
      .select({
        entity: slugRedirects.entity,
        fromSlug: slugRedirects.fromSlug,
        toSlug: slugRedirects.toSlug,
      })
      .from(slugRedirects)
      .where(inArray(slugRedirects.entity, ['product', 'vendor'])),
    ...productReads,
    ...vendorReads,
  ]);

  const productIdBySlug = new Map<string, string>();
  const vendorIdBySlug = new Map<string, string>();
  slugRows.forEach((rows, i) => {
    const into = i < productReads.length ? productIdBySlug : vendorIdBySlug;
    for (const r of rows) into.set(r.slug, r.id);
  });
  const redirects = { product: new Map<string, string>(), vendor: new Map<string, string>() };
  for (const r of redirectRows) {
    if (r.entity === 'product' || r.entity === 'vendor')
      redirects[r.entity].set(r.fromSlug, r.toSlug);
  }

  /** A live slug first, then the terminal slug of its redirect chain. */
  const idFor = (entity: 'product' | 'vendor', slug: string): string | null => {
    const ids = entity === 'product' ? productIdBySlug : vendorIdBySlug;
    const live = ids.get(slug);
    if (live !== undefined) return live;
    const to = followSlugRedirectChain(redirects[entity], slug);
    return to === null ? null : (ids.get(to) ?? null);
  };

  for (const [url, target] of targets) {
    const entity: SearchConsoleUrlEntity = { ...NO_SEARCH_CONSOLE_ENTITY };
    if (target?.kind === 'product') entity.productId = idFor('product', target.slug);
    else if (target?.kind === 'vendor') entity.vendorId = idFor('vendor', target.slug);
    else if (target?.kind === 'pair') {
      const a = idFor('product', target.a);
      const b = idFor('product', target.b);
      // Two slugs that resolve to one product (a merge, then the pair's old URL) name
      // no integration, the same rule `parsePairPagePath` applies to equal slugs.
      if (a === null || a !== b) {
        [entity.pairProductAId, entity.pairProductBId] = canonicalPairIds(a, b);
      }
    }
    out.set(url, entity);
  }
  return out;
}
