/**
 * Resolver for the product-PAIR page `/products/:contextSlug/integrations/:otherSlug`
 * (Stage 1.5 §7 — AECI-294).
 *
 * The pair page is two-param with a *default-orientation* canonical, so it can't
 * use the single-param `createDetailResolver` scaffold — but it mirrors it: the
 * SSR branch fetches over the service binding and stores into `TransferState`;
 * the client branch reuses that (hydration / back-nav) or fetches via the
 * same-origin `/api/*` passthrough on a genuine in-app navigation; a `null`
 * (either slug unknown or the two equal) sets `RESPONSE_INIT.status = 404` on the
 * server and renders the NotFound shell.
 *
 * Pair-specific rules (§7.3 as superseded by §11.2, AECI-340):
 *   - **A pair with an integration is indexable in both orientations.** Each URL
 *     carries a self-referential canonical and its own direction-framed title,
 *     description and intro (`pair-intro.ts`), so the two pages are not mirrors.
 *   - **An empty pair (no integrations) is `noindex`** — it still renders (the
 *     API returns 200 `mechanisms: []`), but thin content isn't indexed. Its
 *     canonical stays the alphabetically-first orientation, as do the 404 and 301
 *     branches, which have no frame of their own.
 *   - **JSON-LD rides the same `noindex` decision** (AECI-518, §9.2's deferral
 *     resolved): a `WebPage` naming both endpoints in `about` plus the visible
 *     breadcrumb trail, emitted only when the page is indexable.
 *
 * ── AECI-953: AN EMPTY PAIR MAY BE A MOVED PAIR ─────────────────────────────
 * A promote that re-points an endpoint keeps the edge's id and updates its row in
 * place, but the pair page is keyed by two product SLUGS — so the URL moves and the
 * old one served 200 + `noindex` with no redirect. AECI-726 did that to 37 live
 * Procore edges and AECI-950 to 15 more. The API now answers an empty pair with
 * `moved_to` when `integration_endpoint_moves` says the content went somewhere, and
 * this resolver turns that into a **301** on the server and a `replaceUrl` navigation
 * on the client.
 *
 * Two things about the server branch are load-bearing:
 *
 *   1. **It is `RESPONSE_INIT`, not `RedirectCommand`.** Angular's own redirect path
 *      (`@angular/ssr`'s `createRedirectResponse`) unconditionally sets
 *      `Vary: X-Forwarded-Prefix`. `AGENTS.md` forbids any `Vary` value but
 *      `Accept-Language`, and `withCacheHeaders` runs `applySeoHeaders` — the thing
 *      that strips a forbidden `Vary` — on 2xx and 404 only, so a 3xx would carry it
 *      to the edge. The same call also discards the headers set here.
 *   2. **It runs before the `!pair` 404 branch and before the TransferState write.**
 *      The Worker drops the body on a 3xx, so a transferred payload would serialise a
 *      page nobody renders.
 *
 * A pair with even one surviving mechanism never redirects — Smartsheet kept one of
 * its two Procore Project Management edges through AECI-726, and that page is smaller,
 * not moved.
 *
 * ── AECI-991: A 404 MAY BE A RETIRED ENDPOINT SLUG ──────────────────────────
 * `moved_to` only ever rides a **200**, so it cannot answer a pair URL whose endpoint
 * product is *gone*: the API resolves both slugs to rows before it looks at anything
 * else, and a missing row is a 404 with no body to carry a hint. That is the shape a
 * merge-then-retire leaves behind — AECI-809 re-pointed 44 edges onto Autodesk Forma
 * and then retracted the Autodesk Construction Cloud record, and all 44
 * `/products/autodesk-construction-cloud/integrations/*` URLs started 404ing while
 * `/products/autodesk-construction-cloud` itself still 301'd correctly.
 *
 * So the not-found branch consults `slug_redirects` (AECI-978) and rewrites the path
 * **prefix**: `/products/{from}/integrations/{x}` → `/products/{to}/integrations/{x}`.
 * Four things about it:
 *
 *   1. **BOTH slugs are looked up, not just the context one.** §11.2 makes both
 *      orientations of a real pair indexable, so the retired endpoint is the second
 *      segment in half the indexed URLs. One rewrite, one 301, either way.
 *   2. **It is one rule, not one row per pair.** A merge retires ONE slug and fixes
 *      every pair page under it. Minting a per-pair record instead would mean writing
 *      44 rows to say one thing, and re-deriving them at every future merge.
 *   3. **It runs only after the pair read returned nothing** — the same ordering rule
 *      `createDetailResolver` follows, for the same reason: a live page must always
 *      beat a mapping, which is what lets a redirect be seeded ahead of the retraction.
 *   4. **A rewrite that collapses the two slugs is refused.** `{from}` mapping onto
 *      the other endpoint's own slug would produce `/products/x/integrations/x`,
 *      which the API 404s by definition — a 301 onto a guaranteed 404 is worse than
 *      the 404 we already have.
 *
 * ── AECI-303: THE VERSION SELECTORS (§9) ────────────────────────────────────
 * `?context_version=` / `?other_version=` are forwarded to the API, which resolves
 * them and answers with `version_diff`. Three things about that are load-bearing:
 *
 *   1. **`noindex` follows the RESPONSE, not the request.** A stale or garbage label
 *      degrades to latest server-side, so the page *serves* canonical content and
 *      marking it `noindex` would describe a page nobody is being shown; the
 *      already-query-stripped canonical dedupes the URL. Reading it off the payload
 *      also keeps `applyResolvedMeta` a pure function of `pair`, which both branches
 *      call with nothing else — so SSR/client divergence is structurally impossible
 *      rather than test-enforced (stronger than the `taxonomy-browse.resolver.ts`
 *      precedent, which has to keep `kind` in scope).
 *   2. **The API must never 404 on an unknown version label.** The pair exists; a
 *      404 would render the NotFound shell for a valid page.
 *   3. **The route needs `runGuardsAndResolvers`** (see `app.routes.ts`).
 *      Angular's default `paramsChange` explicitly excludes query params, so
 *      without it a selector change would rewrite the URL and refetch nothing.
 *
 * ── AECI-304: THE PAYWALL IS ON THE PAIR'S VENDORS, NOT THE READER ──────────
 * Historical diff depth is open when either endpoint vendor holds
 * `'integration.version_diff'`. That keeps the gate a function of the two slugs in
 * the URL, so this page stays in the shared, URL-keyed edge cache — no cookie, no
 * session, no `Cache-Control: private`, no new cache-key axis. The API decides and
 * clamps server-side (`version_diff.diff_access`); this resolver renders what it
 * gets. Until AECI-1266 it re-gated here off the vendors' `verified` mirror on
 * `ProductListItem.vendor`. That field is gone from the public payload, because it
 * said which vendors pay, so the re-gate went with it (§9.3 as revised).
 *
 * ── THE TRANSFERSTATE KEY CARRIES EVERY AXIS THE PAYLOAD DEPENDS ON ─────────
 * It keys on `contextSlug|otherSlug` **in URL order** plus the selection. The
 * previous key used `orderedPairSlugs` (`{min}__{max}`) and described the shared
 * slot as a feature — but the payload is orientation-**dependent**
 * (`context_product`/`other_product`, the context-relative `direction`,
 * `attestor: 'context'|'other'`), only ONE of a pair's two URLs is SSR'd per
 * document, and `TransferState.get()` never deletes. So the shared slot could only
 * ever produce a FALSE hit: SSR `/products/revit/integrations/procore`, click
 * through to `/products/procore`, then into `/products/procore/integrations/revit`
 * — path params changed, the resolver re-ran, `hasKey` was still true, and the page
 * rendered the two products swapped relative to its URL. Every other resolver key
 * in the repo already carries every axis its payload depends on; this one was the
 * outlier. Orientation-independence still belongs on the canonical, and stays there.
 */
import { isPlatformServer } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import {
  LOCALE_ID,
  PLATFORM_ID,
  REQUEST_CONTEXT,
  RESPONSE_INIT,
  TransferState,
  inject,
  makeStateKey,
} from '@angular/core';
import { ResolveFn, Router } from '@angular/router';

import { orderedPairSlugs, type PairAlternatives, type ProductPairResponse } from '@aeci/shared';
import { CONTEXT_VERSION_PARAM, OTHER_VERSION_PARAM } from '@aeci/shared/version-diff';

import type { AeciRequestContext } from '../../server/request-context';
import {
  fetchPairAlternatives,
  fetchProductPair,
  pairAlternativesPath,
  pairPath,
  type PairPageData,
  type PairVersionSelectionParams,
} from '../core/api/product-pairs';
import { httpGetOrNull } from '../core/api/http-get-or-null';
import {
  fetchSlugRedirect,
  httpGetSlugRedirect,
  movedPairPath,
  rewriteRetiredPairSlugs,
} from '../core/api/slug-redirects';
import { canonicalUrl } from '../core/canonical';
import { META_DESCRIPTION_MAX } from '../core/meta.helpers';
import { MetaService } from '../core/meta.service';
import { integrationsZeroCaveat } from '../shared/figure/figure';
import { pairIntroDescription } from './pair-intro';

/**
 * `Cache-Control` for the moved-pair 301 (AECI-953).
 *
 * The same `public, max-age=3600, s-maxage=86400` the SSR Worker's other permanent
 * redirects carry (`server-runtime.ts` — `/integrations/:id`, `/vendors/bluebeam`,
 * `/disciplines`), rather than a detail page's 900s. A redirect is a mapping, not
 * content: it changes only when a promote moves the edge again, and that promote
 * purges the `pair:` tag below. No `stale-while-revalidate` — `RESILIENCE` deliberately
 * omits it on redirects.
 *
 * Written as a literal because `buildCacheControl` lives in `server-runtime.ts`, which
 * app code cannot import (it pulls in the Worker `Bindings` types).
 */
const MOVED_PAIR_CACHE_CONTROL = 'public, max-age=3600, s-maxage=86400';

/**
 * `Cache-Tag` for a retired-endpoint pair 301 (AECI-991), per `CACHE_STRATEGY.md`
 * §2 and §3 rule 6.
 *
 * Four tags, and each answers a different way this redirect goes wrong:
 *
 *   - **the OLD `pair:` tag** — the retired endpoint COMES BACK. A re-promote of that
 *     slug purges its pair tags and nothing else, and without this the edge would keep
 *     redirecting readers away from a page that is live again for the full 24h
 *     `s-maxage`. This is rule 6's `{from_slug}` argument, applied to a pair URL.
 *   - **the NEW `pair:` tag** — the destination pair changes or empties, so the 301
 *     stops being the right answer.
 *   - **`product:` for both mapped slugs** — the survivor being renamed or retired in
 *     turn purges `product:{to_slug}` through the ordinary rules, and a re-promote of
 *     the retired slug purges `product:{from_slug}`.
 *
 * Both pair tags are built in the alphabetical `{min}__{max}` form the rest of the
 * system uses, so a purge from any producer matches. Editing `slug_redirects` itself
 * purges nothing — that is an operator action with no writer to hook (rule 6).
 */
function retiredPairCacheTags(
  contextSlug: string,
  otherSlug: string,
  rewritten: { context_slug: string; other_slug: string },
): string {
  const [oldMin, oldMax] = orderedPairSlugs(contextSlug, otherSlug);
  const [newMin, newMax] = orderedPairSlugs(rewritten.context_slug, rewritten.other_slug);
  const tags = [`pair:${oldMin}__${oldMax}`, `pair:${newMin}__${newMax}`];
  // Only the slugs that actually changed carry a `product:` tag — an unmapped
  // endpoint's product page has nothing to do with this redirect.
  for (const [from, to] of [
    [contextSlug, rewritten.context_slug],
    [otherSlug, rewritten.other_slug],
  ]) {
    if (from !== to) tags.push(`product:${from}`, `product:${to}`);
  }
  return [...new Set(tags)].join(',');
}

/**
 * `<title>` name, framed from the context product (AECI-340, §11.2; wording ruled by
 * Chris 2026-12-16): "{context} integrations with {other}". The reverse orientation
 * reads from the other side, so the two titles answer two different questions.
 */
function pairMetaName(pair: ProductPairResponse): string {
  const context = pair.context_product.name;
  const other = pair.other_product.name;
  return $localize`:@@pair.meta.title.directional:${context}:context: integrations with ${other}:other:`;
}

/**
 * Shorter `<title>` wordings for a long pair, tried in order once dropping the
 * brand suffix is not enough (Phase 2 Spec §9.1 ladder, AECI-1055). Both keep
 * both product names whole, because the second name is the half of the title
 * that matches the query and the half Google would otherwise cut. The last rung
 * is the two names alone.
 */
function pairMetaTitleFallbacks(pair: ProductPairResponse): string[] {
  const context = pair.context_product.name;
  const other = pair.other_product.name;
  return [
    $localize`:@@pair.meta.titleShort.directional:${context}:context: + ${other}:other: integrations`,
    $localize`:@@pair.meta.titleNames:${context}:context: + ${other}:other:`,
  ];
}

/**
 * Meta description: the page's data-derived intro (AECI-340, §11.2), whole sentences
 * while they fit. It differs by orientation because the counts are context-relative.
 */
function pairMetaDescription(pair: ProductPairResponse, locale: string): string {
  return pairIntroDescription(pair, locale, META_DESCRIPTION_MAX);
}

/**
 * AECI-1827: the empty pair's `<title>` (legal review item 1, `STAGE_1_5_SPEC.md` §11.4:
 * the caveat goes wherever the statement appears, the title included). Ruling 97: the
 * two names, then the caveat word for word. Truncation only ever cuts from the end, so a
 * cut title still reads "{A} and {B}: Not on record…" and never a bare "no integration".
 * It is longer than the 60-character budget on purpose: `fitTitle` emits its last rung
 * whole, the page is `noindex`, and the app cuts nothing. No brand suffix, because the
 * caveat must come before anything else.
 */
export function emptyPairMetaTitle(pair: ProductPairResponse): string {
  const context = pair.context_product.name;
  const other = pair.other_product.name;
  const caveat = integrationsZeroCaveat();
  return $localize`:@@pair.empty.meta.title:${context}:context: and ${other}:other:: ${caveat}:caveat:`;
}

/**
 * AECI-1827: the empty pair's meta description, which `og:description` and
 * `twitter:description` copy. The statement and the caveat, word for word, while both
 * fit the 155-character budget. When long names push past it, the title's form (names,
 * then the caveat), and as a last rung the caveat alone. Each rung fits whole, so
 * `truncateAtWordBoundary` never cuts it and the statement never shows without the caveat.
 */
export function emptyPairMetaDescription(pair: ProductPairResponse): string {
  const context = pair.context_product.name;
  const other = pair.other_product.name;
  const caveat = integrationsZeroCaveat();
  const statement = $localize`:@@pair.empty.statement.plain:We have no integration between ${context}:context: and ${other}:other: on record.`;
  const rungs = [`${statement} ${caveat}`, emptyPairMetaTitle(pair), caveat];
  return rungs.find((rung) => rung.length <= META_DESCRIPTION_MAX) ?? caveat;
}

export const productsPairResolver: ResolveFn<ProductPairResponse | null> = async (route) => {
  const contextSlug = route.paramMap.get('contextSlug') ?? '';
  const otherSlug = route.paramMap.get('otherSlug') ?? '';
  const platformId = inject(PLATFORM_ID);
  const transferState = inject(TransferState);
  const meta = inject(MetaService);
  const locale = inject(LOCALE_ID);

  // ── The §9 version selection ─────────────────────────────────────────────
  // The requested selection is forwarded unconditionally and the API is the
  // authority: AECI-304 put the gate on the PAIR'S vendors, and the API alone
  // decides it (`version_diff.diff_access`). The web never re-gates (AECI-1266).
  const requestedContext = route.queryParamMap.get(CONTEXT_VERSION_PARAM);
  const requestedOther = route.queryParamMap.get(OTHER_VERSION_PARAM);
  const historical = Boolean(requestedContext ?? requestedOther);
  const selection: PairVersionSelectionParams | undefined = historical
    ? { contextVersion: requestedContext, otherVersion: requestedOther }
    : undefined;

  // The key carries every axis the payload depends on — slugs in URL order plus the
  // selection. See the module header for the orientation bug the old
  // `orderedPairSlugs` key produced.
  const selectionKey = `${selection?.contextVersion ?? ''}|${selection?.otherVersion ?? ''}`;
  const stateKey = makeStateKey<ProductPairResponse | null>(
    `aeci.product-pair:${contextSlug}|${otherSlug}|${selectionKey}`,
  );
  // AECI-340 (§11.2): a pair with an integration canonicalises to its OWN orientation;
  // an empty pair, a 404 and a 301 to the alphabetically-first one. Both are built
  // here because `canonicalUrl` injects `REQUEST`, and the first `await` below ends the
  // injection context. `MetaService` strips the query, so a version selection never
  // reaches either. The cache tags stay orientation-independent (`minSlug`/`maxSlug`).
  const [minSlug, maxSlug] = orderedPairSlugs(contextSlug, otherSlug);
  const canonical = canonicalUrl(`/products/${minSlug}/integrations/${maxSlug}`);
  const selfCanonical = canonicalUrl(`/products/${contextSlug}/integrations/${otherSlug}`);

  const applyResolvedMeta = (pair: ProductPairResponse): void => {
    // Two independent reasons not to index, OR'd:
    //   - no integrations between the two products → renders, but thin content;
    //   - a non-default version selection (§9.2) → every (vA × vB) combination
    //     would otherwise be an indexable near-duplicate.
    // `?.` + `=== false` is deliberate: the web never Zod-parses this response
    // (`core/api/fetch-or-null.ts` is types-only), so `version_diff` can be
    // genuinely `undefined` at runtime against an API Worker that predates it —
    // and `undefined?.is_default === false` is `false`, i.e. indexable, which is
    // the correct degradation.
    const empty = pair.mechanisms.length === 0;
    const noindex = empty || pair.version_diff?.is_default === false;
    // AECI-1827: an empty pair's title and description carry the caveat. No fallbacks, so
    // `fitTitle` emits the caveat title whole rather than a shorter rung without it.
    const name = empty ? emptyPairMetaTitle(pair) : pairMetaName(pair);
    const description = empty ? emptyPairMetaDescription(pair) : pairMetaDescription(pair, locale);
    const pageCanonical = empty ? canonical : selfCanonical;

    meta.setEntityMeta({
      entity: 'integration',
      name,
      titleFallbacks: empty ? [] : pairMetaTitleFallbacks(pair),
      description,
      canonical: pageCanonical,
      // Pairs have no own logo; OG falls back to the site default.
      ogImage: undefined,
      noindex,
    });

    // AECI-518 — the Stage 2 resolution of §9.2's integration-JSON-LD deferral
    // (decision record: `STAGE_2_SPEC.md` §8.7). Gated on the SAME `noindex`
    // condition: structured data must never describe a page we are telling
    // crawlers to skip, and an empty pair has no subject matter to describe
    // beyond its two endpoints. `setEntityMeta` clears prior JSON-LD, so the
    // noindex branch leaves the head clean without an explicit removal here.
    //
    // Built from `pair` — the payload the API already gated (AECI-304), so the LD
    // can never describe version depth the page does not serve. Reusing
    // `name` / `description` verbatim is what keeps the structured data and the
    // `<title>` from drifting; the breadcrumb labels reuse the template's own
    // `@@pair.breadcrumb.home` / `@@pair.breadcrumb.integrations` message ids for
    // the same reason.
    if (!noindex) {
      meta.setPairJsonLd({
        canonical: pageCanonical,
        name,
        description,
        homeLabel: $localize`:@@pair.breadcrumb.home:Home`,
        integrationsLabel: $localize`:@@pair.breadcrumb.integrations:Integrations`,
        context: pair.context_product,
        other: pair.other_product,
      });
    }
  };

  const notFoundSlug = `${contextSlug}/${otherSlug}`;

  // ── Client path: in-app navigation or initial hydration. ──────────────────
  if (!isPlatformServer(platformId)) {
    // Injected HERE, before the fetch — `inject()` only works while the injection
    // context is live, and the first `await` below ends it. `optional` because the
    // component-spec harness runs this resolver without a router; the app itself
    // always has one, and a null router simply skips the redirect and renders.
    const router = inject(Router, { optional: true });
    const http = inject(HttpClient);
    const transferred = transferState.hasKey(stateKey);
    let pair: PairPageData | null = transferred
      ? transferState.get(stateKey, null)
      : await httpGetOrNull<ProductPairResponse>(http, pairPath(contextSlug, otherSlug, selection));
    // AECI-1829 / AECI-1830: an in-app navigation to an empty pair reads its alternatives
    // too. A hydration hit already carries what the server rendered, in the same slot.
    if (!transferred && pair && pair.mechanisms.length === 0 && !pair.moved_to) {
      const alternatives = await httpGetOrNull<PairAlternatives>(
        http,
        pairAlternativesPath(contextSlug, otherSlug),
      );
      pair = { ...pair, alternatives };
    }

    // AECI-953 — the client half of the moved-pair redirect. A SPA navigation has no
    // HTTP status, so the equivalent of a 301 is a `replaceUrl` navigation: the moved
    // URL must not sit in the history stack, or Back from the new page lands on the
    // page that just redirected and bounces forward again.
    const movedTo = pair?.moved_to;
    if (movedTo && router) {
      void router.navigateByUrl(movedPairPath(movedTo), { replaceUrl: true });
      return null;
    }

    // AECI-991 — the client half of the retired-endpoint rewrite. Same `replaceUrl`
    // reasoning as above: the retired URL must not sit in the history stack.
    if (!pair && router) {
      const rewritten = await rewriteRetiredPairSlugs(contextSlug, otherSlug, (slug) =>
        httpGetSlugRedirect(http, 'product', slug),
      );
      if (rewritten) {
        void router.navigateByUrl(movedPairPath(rewritten), { replaceUrl: true });
        return null;
      }
    }

    if (pair) applyResolvedMeta(pair);
    else meta.setNotFoundMeta({ kind: 'integration', slug: notFoundSlug, canonical });
    return pair;
  }

  // ── Server path (RenderMode.Server). ──────────────────────────────────────
  const ctx = inject(REQUEST_CONTEXT) as AeciRequestContext | null;
  const responseInit = inject(RESPONSE_INIT, { optional: true });

  if (!ctx) {
    transferState.set(stateKey, null);
    return null;
  }

  let pair: PairPageData | null = await fetchProductPair(
    ctx.api,
    contextSlug,
    otherSlug,
    selection,
  );

  // ── AECI-953: the moved-pair 301, before anything else the server does ──────
  // Checked ahead of the `!pair` 404 branch and ahead of the TransferState write:
  // this response has no readable body, so transferring a payload into it would
  // serialise a page nobody renders.
  const movedTo = pair?.moved_to;
  if (movedTo && responseInit) {
    responseInit.status = 301;
    // `ResponseInit.headers` is typed `HeadersInit | undefined`, though `@angular/ssr`
    // always builds a real `Headers` and hands the SAME object to both DI and the final
    // `new Response(...)`. Normalising rather than casting keeps that an assumption we
    // can be wrong about without losing the headers.
    const headers = responseInit.headers instanceof Headers ? responseInit.headers : new Headers();
    responseInit.headers = headers;
    // The origin comes off `canonical`, which `canonicalUrl` already built ABOVE, in
    // the injection context. Calling `canonicalUrl` here would throw — it injects
    // `REQUEST`, and the `await` on the fetch has ended that context.
    headers.set('Location', `${new URL(canonical).origin}${movedPairPath(movedTo)}`);
    // Set HERE rather than left to the SSR Worker. `withCacheHeaders` treats a 3xx as
    // neither 2xx nor 404 and hands it to `ensureNoStore`, which only fills in a
    // Cache-Control when one is absent — so a permanent mapping would otherwise be
    // re-rendered on every crawler hit. The tag is the OLD pair's, which is what the
    // promote purges when the edge moves again or moves back.
    headers.set('Cache-Control', MOVED_PAIR_CACHE_CONTROL);
    headers.set('Cache-Tag', `pair:${minSlug}__${maxSlug}`);
    transferState.set(stateKey, null);
    return null;
  }

  // AECI-1829 / AECI-1830: an empty pair renders its alternatives on the server, in the
  // same TransferState slot, so the cached HTML holds them for every visitor. A failed
  // read renders the page without them rather than failing it.
  if (pair && pair.mechanisms.length === 0) {
    const alternatives = await fetchPairAlternatives(ctx.api, contextSlug, otherSlug).catch(
      () => null,
    );
    pair = { ...pair, alternatives };
  }

  transferState.set(stateKey, pair);

  if (!pair) {
    // ── AECI-991: the pair 404 may be a retired ENDPOINT slug ────────────────
    // Consulted here and nowhere else, so §2.6's "only on the not-found branch"
    // rule is literally true for this route too: the read has already missed.
    const rewritten = responseInit
      ? await rewriteRetiredPairSlugs(contextSlug, otherSlug, (slug) =>
          fetchSlugRedirect(ctx.api, 'product', slug),
        )
      : null;
    if (rewritten && responseInit) {
      responseInit.status = 301;
      const headers =
        responseInit.headers instanceof Headers ? responseInit.headers : new Headers();
      responseInit.headers = headers;
      headers.set('Location', `${new URL(canonical).origin}${movedPairPath(rewritten)}`);
      headers.set('Cache-Control', MOVED_PAIR_CACHE_CONTROL);
      headers.set('Cache-Tag', retiredPairCacheTags(contextSlug, otherSlug, rewritten));
      return null;
    }
    if (responseInit) responseInit.status = 404;
    meta.setNotFoundMeta({ kind: 'integration', slug: notFoundSlug, canonical });
    return null;
  }

  applyResolvedMeta(pair);

  // Embedded cache tags: the two `product:` tags come from the path
  // (`cacheTagInputsForPath`); push only the data-derived per-mechanism vendor /
  // connector-product tags so a purge on those cascades here.
  //
  // The connector is in one of two fields and never both: `powered_by_product` on an
  // `integrations` row, `via` on a `connector_evidenced_pairs` row (AECI-721). The card
  // prints either one in the same "Powered by {connector}" byline, so both are tagged.
  for (const mechanism of pair.mechanisms) {
    if (mechanism.built_by_vendor) {
      ctx.embedded.push({ type: 'vendor', slug: mechanism.built_by_vendor.slug });
    }
    const connector = mechanism.via ?? mechanism.powered_by_product;
    if (connector) {
      ctx.embedded.push({ type: 'product', slug: connector.slug });
    }
  }
  // AECI-341: the closest matches are data-derived, so a purge on any matched product
  // must reach this page. Both lanes render in the HTML, so both are tagged.
  const lanes = pair.alternatives?.lanes;
  for (const match of [...(lanes?.context.matches ?? []), ...(lanes?.other.matches ?? [])]) {
    ctx.embedded.push({ type: 'product', slug: match.product.slug });
  }

  return pair;
};
