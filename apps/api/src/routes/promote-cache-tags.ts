/**
 * Derive the edge-cache `Cache-Tag`s a promote should invalidate (AECI-105).
 *
 * `POST /api/promote` mutates cacheable product / vendor / taxonomy pages; after
 * the transaction commits, the handler enqueues these tags in a `CachePurgeMessage`
 * onto the `aeci-cache-purge-{env}` Cloudflare Queue (WC-5 / AECI-319); the SSR
 * Worker's consumer issues the native `ctx.cache.purge()`. (The old direct HTTP
 * purge-by-tag API call — Option B, no web↔api binding — was retired in WC-10 /
 * AECI-324; the zone HTTP purge is inert against native Workers Cache.) The strings
 * here MUST match the vocabulary the SSR Worker
 * emits in `apps/web/src/server/cache-tags.ts` (`buildCacheTags`) — the single
 * source of truth is `docs/CACHE_STRATEGY.md` §2. Keep the two in lockstep: a tag
 * we purge that SSR never emits is a silent no-op; a tag SSR emits that we never
 * purge is silent staleness.
 *
 * Composition rules (`docs/CACHE_STRATEGY.md` §3):
 *   - Entity tags (`product:{slug}`, `vendor:{slug}`, `category|audience|phase:
 *     {slug}`) invalidate that entity's detail / browse pages.
 *   - `index:products` invalidates the products listing page. (AECI-165 removed
 *     the `/vendors` and `/integrations` index pages, so `index:vendors` /
 *     `index:integrations` are no longer emitted or purged.)
 *   - `taxonomy` invalidates every page whose HTML renders the full taxonomy
 *     term set (home, `/categories`, `/audiences`, `/phases`, `/trades`) — for the
 *     first three facets only when the *set* of terms changed, i.e. a term was
 *     newly created. Trades are the exception; see below.
 *   - `trade:{slug}` (AECI-542) invalidates a trade browse page, and — unlike the
 *     three sibling facets — ANY touched trade also pulls in `index:trades`,
 *     `taxonomy`, and `sitemap`. The trade facet is **publication-gated**
 *     (`TRADE_PUBLISH_MIN_PRODUCTS`, `STAGE_1_SPEC.md` §5.5a): the `/trades` index,
 *     the facet sidebar, and the sitemap list *published* terms only, so a promote
 *     that pushes a term across — or back under — the floor changes those surfaces
 *     without creating or destroying any term. `CACHE_STRATEGY.md` §2 states this
 *     requirement directly. Both the trades this promote SET and the ones it
 *     REMOVED count: a removal crosses the floor downward, and the response echoes
 *     only what was set, so the handler reads the product's prior trades and passes
 *     them in as `removedTradeSlugs`.
 *   - `sitemap` invalidates `sitemap.xml` (enumerates all entities) — when a
 *     product or vendor was newly created, or any trade was touched (above).
 *   - `pair:{min}__{max}` (Stage 1.5, §6.2) invalidates the consolidated
 *     product-pair page for an integration, keyed by its two product slugs sorted
 *     alphabetically (`promote-pair.ts`). Emitted per integration result that
 *     carries `sourceSlug`/`targetSlug` (the claims ingest, AECI-297); the pair page
 *     (AECI-294) emits the identical tag, so purge and render stay in lockstep.
 *   - `product:{poweredBySlug}` (Stage 1.5 Addendum B) invalidates the *connector*
 *     product's detail page for an integration it powers. The connector is neither
 *     endpoint, so no other rule reaches it, yet its "Integrations it powers"
 *     hub view renders that edge. Emitted per integration result that carries
 *     `poweredBySlug`.
 *   - **No `route:*` tags.** §3.3 reserves the coarse `route:detail|index|browse`
 *     tags for incident bulk-invalidation and explicitly forbids them on routine
 *     writes (they would nuke every detail/index/browse page site-wide).
 *   - **No `index:home` tag.** The home page IS purged on a promote, but NOT here:
 *     its counts come from the `stats_cache`, which the promote must refresh FIRST,
 *     so the home purge lives in `promote.ts`'s ordered refresh-then-purge task
 *     (AECI-305), not in this concurrently-fired set. Adding `index:home` here would
 *     let the purge race ahead of the refresh and re-cache stale HTML.
 *
 *   - `product:{hostSlug}` (AECI-710, `STAGE_1_5_SPEC.md` §13.3b) invalidates the
 *     page of each host the promoted product is built within, whose Extensions
 *     section lists it. Passed in as `opts.extensionHostSlugs`, read post-commit.
 *
 * Known bounded gaps (out of scope here — see the handler doc-comment and
 * `docs/REVIEW_APP_PROMOTE_API.md`):
 *   - Embedded reverse-tagging is Phase 4 and not wired yet, so e.g. a vendor edit
 *     doesn't purge product pages that embed the vendor. Falls back to the TTL.
 *   - Integration seeding is disabled under AECI-86; when it is re-enabled in
 *     `promote.ts`, this deriver must also emit `integration:{id}` and re-purge
 *     the affected source/target `product:{slug}` (tie it to the `affectedProducts`
 *     set the commented integration block maintains).
 *   - ~~An integration whose powered-by product MOVES only purges the NEW
 *     connector.~~ Closed by AECI-1897: the result carries
 *     `movedFromConnectorSlug` on a re-point, and a de-route already names the old
 *     connector in `poweredBySlug`, so both connectors' pages purge.
 *   - A promote that REMOVES a category/audience/phase from a product doesn't purge
 *     that term's browse page: the response echoes only the terms the product now
 *     carries. The page that DRAWS the product still repaints, because each card
 *     is tagged `product:{slug}` and this set always holds the promoted product
 *     (AECI-2056). The term's other pages and its count fall back to their
 *     5-minute browse TTL. Trades are
 *     deliberately exempt (`removedTradeSlugs`, above) because their publication
 *     gate makes a removal change the index and sitemap too, not just one page.
 *   - `index:trades` and the `/trades*` `Cache-Tag` emitters shipped with the
 *     browse pages in AECI-544, so every trade tag purged here now has a matching
 *     emitter in `apps/web/src/server/cache-tags.ts`; `sitemap` gained its trade
 *     URLs in AECI-546.
 */

import type { PromoteResponse } from '@aeci/shared';

import { pairCacheTag } from './promote-pair';

/**
 * Every trade slug this promote touched — the ones it SET (echoed on the
 * response) union the ones it REMOVED (which the response cannot echo, so the
 * handler reads the product's prior trades before the batch and passes them in).
 * A removal counts because it can push a term back *under* the publication floor,
 * which changes the `/trades` index and the sitemap just as a crossing upward does.
 *
 * Lives here, with the tag deriver, and is shared with `affectedUrlsForPromote`
 * (`promote-indexnow-urls.ts`) — the URL counterpart to this module. The two must
 * model the identical touched set: a trade URL we ping IndexNow about but never
 * purge from the edge hands the crawler a stale page. Pure, and deliberately free
 * of any DB import; the publication floor that narrows this set needs a
 * `product_count` and lives in `promote-trade-publication.ts`.
 */
export function touchedTradeSlugs(
  response: PromoteResponse,
  removedTradeSlugs: readonly string[] = [],
): string[] {
  return [...new Set([...response.taxonomy.trades.map((t) => t.slug), ...removedTradeSlugs])];
}

/**
 * Every product slug an edge in this promote touches (AECI-1897): both endpoints, the
 * connector, the endpoints an edge moved away from, and the connector it moved away
 * from. A vendor's `integration_count` is its reach, so each of these products'
 * vendors saw its count move. Two readers, kept on one set: the purge below tags
 * `product:{slug}` for each (the vendor page carries that tag for every product it
 * lists, and so does a counterpart's product page), and the Algolia hook re-indexes
 * their vendors. The slugs are already on the response, so this needs no read.
 */
export function edgeProductSlugs(response: PromoteResponse): string[] {
  const slugs = new Set<string>();
  for (const edge of response.integrations) {
    for (const slug of [
      edge.sourceSlug,
      edge.targetSlug,
      edge.poweredBySlug,
      edge.movedFromConnectorSlug,
      ...(edge.movedFromSlugs ?? []),
    ]) {
      if (slug) slugs.add(slug);
    }
  }
  return [...slugs].sort();
}

/**
 * Returns the deduplicated set of cache tags to purge for a promote `response`,
 * or an empty array when nothing cacheable changed (e.g. an all-skipped push).
 * Pure — depends only on its arguments.
 *
 * `opts.removedTradeSlugs` are trades the promote dropped from the product. They
 * can't be derived from the response (which echoes only what was set), so the
 * handler reads them pre-batch and passes them in — see the `trade:{slug}` rule
 * in the module comment.
 */
export function cacheTagsForPromote(
  response: PromoteResponse,
  opts: { removedTradeSlugs?: string[]; extensionHostSlugs?: readonly string[] } = {},
): string[] {
  const tags = new Set<string>();

  // Product detail + products index.
  if (response.product) {
    tags.add(`product:${response.product.slug}`);
    tags.add('index:products');
    if (response.product.operation === 'created') tags.add('sitemap');
    // AECI-710 / `STAGE_1_5_SPEC.md` §13.3b: each host this product is built
    // within lists it under "Extensions built on {host}". An edit to a listed
    // extension, or its removal, reaches the host through the embedded
    // `product:{extension}` tag. A NEWLY added extension does not, because the
    // host's cached page does not carry that tag yet. So name the host directly.
    // The handler reads the post-commit host set and passes it in.
    for (const slug of opts.extensionHostSlugs ?? []) tags.add(`product:${slug}`);
  }

  // Vendor detail pages. (No `index:vendors` — the `/vendors` index page was
  // removed in AECI-165; it now 301-redirects to `/products`.)
  for (const vendor of response.vendors) {
    tags.add(`vendor:${vendor.slug}`);
    if (vendor.operation === 'created') tags.add('sitemap');
  }

  // Taxonomy browse pages: one tag per touched term (created *and* reused — the
  // product's facet membership changed either way, so its browse pages repaint).
  const taxonomy: ReadonlyArray<
    ['category' | 'audience' | 'phase', typeof response.taxonomy.categories]
  > = [
    ['category', response.taxonomy.categories],
    ['audience', response.taxonomy.audiences],
    ['phase', response.taxonomy.phases],
  ];
  let taxonomyCreated = false;
  for (const [prefix, results] of taxonomy) {
    for (const result of results) {
      tags.add(`${prefix}:${result.slug}`);
      if (result.operation === 'created') taxonomyCreated = true;
    }
  }
  // Global taxonomy nav (home / `/categories` / footer) only changes when a new
  // term was minted — a reused term is already in the nav. Promote is find-only
  // since AECI-1048, so only a replay of an older job (AECI-571) reports `created`.
  if (taxonomyCreated) tags.add('taxonomy');

  // Trades (AECI-542) — their own block, NOT folded into the loop above, because
  // the rule differs: trades can never be `created` (find-only), yet ANY touched
  // trade still changes the publication-gated `/trades` index, facet sidebar, and
  // sitemap. Removed trades count for the same reason (`CACHE_STRATEGY.md` §2).
  const tradeSlugs = touchedTradeSlugs(response, opts.removedTradeSlugs);
  for (const slug of tradeSlugs) tags.add(`trade:${slug}`);
  if (tradeSlugs.length) {
    tags.add('index:trades');
    tags.add('taxonomy');
    tags.add('sitemap');
  }

  // Pair pages (Stage 1.5, §6.2 / §7.3): a promote that touches an integration —
  // or the claims riding on it — invalidates the consolidated product-pair page.
  // Tag it by both product slugs (`pair:{min}__{max}`) so either orientation
  // repaints. The slugs come from the response's integration results (populated by
  // the claims ingest, AECI-297); older responses may omit them, so guard. The
  // pair page (AECI-294) emits the identical tag — keep them in lockstep.
  for (const integration of response.integrations) {
    if (integration.sourceSlug && integration.targetSlug) {
      tags.add(pairCacheTag(integration.sourceSlug, integration.targetSlug));
    }
    // The connector product that POWERS the edge renders it in its own
    // "Integrations it powers" hub view (Stage 1.5 Addendum B), so its detail
    // page must repaint too. Absent for edges with no powered-by product (and on
    // older responses) — guard.
    if (integration.poweredBySlug) tags.add(`product:${integration.poweredBySlug}`);
    // AECI-953 — the pair page the edge moved OFF. Closes the "endpoint-move gap" that
    // `CACHE_STRATEGY.md` §3 rule 4 and `STAGE_1_5_SPEC.md` §12.4 both name: the loop
    // above derives its tags from the POST-update endpoints, so the old pair page kept
    // serving a cached copy of an edge it no longer holds until TTL. Since this promote
    // also wrote the `integration_endpoint_moves` row, that stale copy is now hiding a
    // 301 rather than an empty page — so purging it is what makes the redirect visible.
    //
    // Both old endpoints get a `product:` tag too. One of them is the product that lost
    // the row from its own integrations table and is otherwise unreachable here: it is
    // neither endpoint of the edge any more, and on a promote of the OTHER endpoint it
    // is not `response.product` either.
    if (integration.movedFromSlugs) {
      const [fromA, fromB] = integration.movedFromSlugs;
      tags.add(pairCacheTag(fromA, fromB));
    }
  }

  // AECI-1897: every product an edge touches, now or before this promote. This covers
  // the old endpoints of a move (AECI-953), the connector and the connector the edge
  // moved away from. It also covers the OTHER endpoint, whose page did not carry the
  // promoted product's tag before the edge existed. That page's own count moved, and
  // so did the reach count on its vendor's page, which tags each product it lists.
  for (const slug of edgeProductSlugs(response)) tags.add(`product:${slug}`);

  return [...tags];
}

/**
 * The tags one connector-catalogue page invalidates (AECI-892).
 *
 * The obligation `CACHE_STRATEGY.md` §3 rule 5 parked when AECI-714 landed:
 * *"no cacheable route's output depends on these rows yet … the obligation
 * transfers to whichever issue first renders them."* §13.7's reach line is that
 * first public reader, so this is the transfer.
 *
 * Three prohibitions, all from §13.7, and each is a way this could be wrong:
 *
 *   - **Never `pair:{a}__{b}`.** §13.7 forbids enumerating reachable pairs at
 *     all, so no pair page renders one and the tag would purge a page whose
 *     content did not move. The delivered tier keeps that tag; the reachable tier
 *     has no URL to name.
 *   - **Never `sitemap`.** Reachable pairs create no URLs. A sync of 3,573 stubs
 *     would otherwise repaint `sitemap.xml` on every page of a 30-page run.
 *   - **Never `index:products` and never `route:*`.** The reach line is on detail
 *     pages only, and §3.3 reserves the coarse route tags for incidents.
 *
 * `product:{slug}` and `product:{connectorSlug}` are the whole vocabulary, and
 * both already exist — this needs no new tag names, only the emission.
 *
 * Pure: the caller resolves ids to slugs.
 */
export function cacheTagsForConnectorPage(productSlugs: readonly string[]): string[] {
  const tags = new Set<string>();
  for (const slug of productSlugs) tags.add(`product:${slug}`);
  return [...tags];
}
