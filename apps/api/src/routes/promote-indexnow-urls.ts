/**
 * Derive the public URLs a promote should submit to IndexNow (AECI-236).
 *
 * `POST /api/promote` mutates public product / vendor / integration / taxonomy
 * pages; after the transaction commits, the handler submits the affected URLs to
 * IndexNow (Bing, Yandex, Seznam, Naver) so they re-crawl quickly — the same
 * write-event hook that fires the Cloudflare cache purge (§20.2 / §20.5). This
 * module is the URL counterpart to `cacheTagsForPromote` (`promote-cache-tags.ts`):
 * the purge speaks the edge's `Cache-Tag` vocabulary, IndexNow speaks absolute
 * URLs, but both model the same "what changed" set.
 *
 * URLs are built against `baseUrl` (the API Worker's `PUBLIC_SITE_URL`, e.g.
 * `https://aecintegrations.com`). The API Worker is private — its own request URL
 * is NOT the public origin — so the canonical host must be configured, not derived
 * from the request. At launch `PUBLIC_SITE_URL` is set to the same canonical host
 * the SSR Worker serves (canonicals are self-referential to the serving origin,
 * ADR 0011), so these URLs match the indexed `<link rel="canonical">` forms.
 *
 * Composition (narrower than `cacheTagsForPromote` for hub and facet pages,
 * AECI-1130; see "Hub and facet pages" below):
 *   - product → `/products/{slug}` detail. The `/products` index only when the
 *     product was `created`.
 *   - each vendor → `/vendors/{slug}` detail.
 *   - each integration with both endpoint slugs → the pair page in BOTH
 *     orientations, `/products/{a}/integrations/{b}` and the reverse (Stage 1.5,
 *     §6.2 / §11.2; each is indexable with a self-canonical since AECI-340). These
 *     are the *only* URLs an integration contributes — the retired `/integrations/{id}`
 *     detail route (Stage 1.5 / AECI-294) now 301-redirects to the pair page, and
 *     submitting a redirecting URL to indexing services is undesirable, so AECI-298
 *     dropped it. An integration missing either endpoint slug contributes nothing.
 *   - a taxonomy term → `/{categories|audiences|phases}/{slug}` browse page,
 *     only when the term was `created` or the product was `created`.
 *   - a *newly created* taxonomy term also changes the global taxonomy nav →
 *     home (`/`) + the three taxonomy index pages.
 *   - **No sitemap URL.** `sitemap.xml` is not an IndexNow target; engines
 *     re-fetch it on their own and `updated_at`/`<lastmod>` covers it (§20.5
 *     step 5).
 *   - **Trade URLs — PUBLISHED terms only (AECI-546).** AECI-542 excluded trades
 *     outright and deferred the call here; this issue took it. Two of that
 *     deferral's three reasons are now answered: `/trades/:slug` exists (AECI-544),
 *     and the caller resolves the floor for us and passes
 *     `opts.publishedTradeSlugs` (`promote-trade-publication.ts`) so this function
 *     stays pure over its inputs. The third reason stands and is exactly what the
 *     filter enforces: a trade under `TRADE_PUBLISH_MIN_PRODUCTS` renders
 *     `noindex` and is absent from the sitemap, and pinging an indexing service
 *     for a noindex'd URL is the same correctness bug the `INDEXNOW_KEY` gate
 *     exists to prevent. Recorded in `REVIEW_APP_PROMOTE_API.md` §6a.
 *   - **`/trades` index on any touched trade.** Unlike the three sibling facets —
 *     whose index pages are pinged only when a term was newly *created* — the
 *     `/trades` index repaints whenever any trade is touched at all, published or
 *     not: it renders live per-term product counts, and a term crossing (or
 *     falling back under) the floor adds or removes a whole tile. Trades are
 *     find-only, so `operation: 'created'` never fires for them and the
 *     created-term branch below would never catch this.
 *   - **No `/` on a trade touch.** Home renders the taxonomy nav, whose trades
 *     flyout is gated the same way — but home is pinged on term *creation*, which
 *     a find-only vocabulary cannot produce. Adding it on every trade touch would
 *     ping the site's most-crawled URL for a change no crawler needs told about.
 *
 * ─── Hub and facet pages (AECI-1130) ─────────────────────────────────────────
 *
 * A hub or facet URL is announced only when its set of listed entries changes:
 * a new product, or a new term. An update to a product that stays on the same
 * pages changes only their counts, and announcing those pages on every promote
 * is what drew Bing's 429 ("potential spam") from 2026-10-13. The cache purge
 * still covers every touched page, because the rendered counts did change.
 *
 * Known miss: an `updated` product's response echoes its current terms but not
 * its earlier ones, so this cannot tell a joined term from a kept one. A promote
 * that moves an existing product between categories therefore announces no facet
 * page. Crawlers still reach those pages through the sitemap. ADR 0025's
 * AECI-1130 amendment records the ruling.
 *
 * Trades are out of scope for that rule. A `/trades/{slug}` page that has just
 * crossed the publication floor is genuinely new, and the trade rules below are
 * unchanged.
 *
 * This models the same "what changed" set as `cacheTagsForPromote` for
 * integrations — both point at the pair page, not the retired detail route
 * (AECI-298 resolved the earlier interim asymmetry) — and the same touched-trade
 * set for trades, narrowed by the publication floor.
 */

import type { PromoteResponse } from '@aeci/shared';

import { touchedTradeSlugs } from './promote-cache-tags';
import { sortedPairSlugs } from './promote-pair';

/**
 * Trade inputs the response alone cannot supply. Both default to empty, so a
 * caller that doesn't resolve them submits no trade URLs at all — the pre-AECI-546
 * behaviour, and the safe direction if the publication read fails.
 */
export interface AffectedUrlOptions {
  /**
   * Touched trades that clear `TRADE_PUBLISH_MIN_PRODUCTS` **after** the promote
   * committed, from `resolvePublishedTradeSlugs`. Only these get a term URL.
   */
  publishedTradeSlugs?: readonly string[];
  /**
   * Trades this promote dropped from the product. The response echoes only what
   * was SET, so removals arrive separately — same input `cacheTagsForPromote`
   * takes, and it feeds the same `/trades`-index decision.
   */
  removedTradeSlugs?: readonly string[];
}

/**
 * Returns the deduplicated set of absolute public URLs to submit to IndexNow for
 * a promote `response`, or an empty array when nothing public changed (e.g. an
 * all-skipped push). Pure — depends only on its arguments; the publication floor
 * is resolved by the caller and handed in via `opts`.
 */
export function affectedUrlsForPromote(
  response: PromoteResponse,
  baseUrl: string,
  opts: AffectedUrlOptions = {},
): string[] {
  const base = baseUrl.replace(/\/+$/, '');
  const urls = new Set<string>();

  // Product detail, and the products index only when the product is new: an
  // update leaves the index listing the same entries (AECI-1130).
  const productCreated = response.product?.operation === 'created';
  if (response.product) {
    urls.add(`${base}/products/${response.product.slug}`);
    if (productCreated) urls.add(`${base}/products`);
  }

  // Vendor detail pages. (No `/vendors` index — AECI-165 removed it; it
  // 301-redirects to `/products`.)
  for (const vendor of response.vendors) {
    urls.add(`${base}/vendors/${vendor.slug}`);
  }

  // Pair pages (Stage 1.5, §6.2 / §11.2): an integration contributes the
  // consolidated product-pair page in BOTH orientations,
  // `/products/{a}/integrations/{b}` and the reverse. Since AECI-340 each is an
  // indexable page with a self-referential canonical. The legacy
  // `/integrations/{id}` route is a 301 redirect now, so it is not submitted
  // (AECI-298). Slugs come from the response integration results (populated by the
  // claims ingest, AECI-297); guard on both — an integration missing either slug
  // contributes no URL.
  for (const integration of response.integrations) {
    if (integration.sourceSlug && integration.targetSlug) {
      const [context, other] = sortedPairSlugs(integration.sourceSlug, integration.targetSlug);
      urls.add(`${base}/products/${context}/integrations/${other}`);
      urls.add(`${base}/products/${other}/integrations/${context}`);
    }
  }

  // Taxonomy browse pages (AECI-1130): a term's page gains an entry only when
  // the term is new or the product is new. A reused term on an updated product
  // may be one the product already had, so it is not announced (the known miss
  // in the header). The URL segment is the plural facet name, matching the
  // Angular routes.
  const taxonomy: ReadonlyArray<
    ['categories' | 'audiences' | 'phases', typeof response.taxonomy.categories]
  > = [
    ['categories', response.taxonomy.categories],
    ['audiences', response.taxonomy.audiences],
    ['phases', response.taxonomy.phases],
  ];
  let taxonomyCreated = false;
  for (const [segment, results] of taxonomy) {
    for (const result of results) {
      const termCreated = result.operation === 'created';
      if (termCreated || productCreated) urls.add(`${base}/${segment}/${result.slug}`);
      if (termCreated) taxonomyCreated = true;
    }
  }

  // Global taxonomy nav (home + the three taxonomy index pages) only changes when
  // a new term was minted — a reused term is already in the nav. Promote is
  // find-only since AECI-1048, so only a replay of an older job reports `created`. Home is the
  // canonical `${origin}/` form (trailing slash; see `meta.helpers.ts`).
  if (taxonomyCreated) {
    urls.add(`${base}/`);
    urls.add(`${base}/categories`);
    urls.add(`${base}/audiences`);
    urls.add(`${base}/phases`);
  }

  // Trades (AECI-546) — their own block, NOT folded into the loop above, because
  // both rules differ. Term URLs are filtered by the publication floor, and the
  // index is pinged on ANY touch rather than on a creation that find-only
  // resolution can never produce. See the header for the full reasoning.
  for (const slug of opts.publishedTradeSlugs ?? []) {
    urls.add(`${base}/trades/${slug}`);
  }
  if (touchedTradeSlugs(response, opts.removedTradeSlugs).length) {
    urls.add(`${base}/trades`);
  }

  return [...urls];
}
