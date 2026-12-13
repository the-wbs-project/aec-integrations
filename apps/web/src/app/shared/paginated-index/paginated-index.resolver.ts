/**
 * Server-side prefetch of a listing page's FIRST page (AECI-746).
 *
 * ─── What was broken ────────────────────────────────────────────────────────
 *
 * `createPaginatedIndex` drives its data with `httpResource({ url: '/api/...' })`
 * — a RELATIVE URL. On production that fetch does not happen: `resource.error()`
 * goes truthy and `/products` plus every taxonomy browse page server-render their
 * "Couldn't load products. Refresh to try again." branch. Humans never saw it —
 * in a browser the same relative URL resolves against the page origin and works —
 * but every crawler was served that error document on its first pass. Googlebot
 * reached 177 of 1,445 sitemap URLs in August 2026 (12%) against Bingbot's 940
 * (65%); the ~80 hub pages it needed as entry points were all dead ends.
 *
 * ─── What is measured, and what is inferred ─────────────────────────────────
 *
 * **Measured, on production 2026-08-31:** the error copy in the HTML, zero
 * product names, a serialized `ng-state` containing NO fetched payload at all
 * (not the listing's and not the facet sidebar's), across 5/5 cache-busted
 * requests.
 *
 * **Inferred:** that the relative URL is why. The most likely mechanism is that a
 * Worker cannot usefully subrequest its own public hostname, so the resolved
 * `https://<host>/api/...` fetch fails at the edge. Note that **local `wrangler
 * dev` does NOT reproduce the failure** — there the relative URL resolves to
 * `http://localhost:<port>` and succeeds, which is precisely why this survived so
 * long. Do not treat a green local run as proof this route is healthy; run
 * `scripts/check-ssr-listings.sh` against a DEPLOYED environment.
 *
 * The fix is deliberately indifferent to which inference is right: it stops
 * depending on the relative URL at all.
 *
 * ─── Why a resolver, and not an HTTP interceptor ────────────────────────────
 *
 * An interceptor that answered relative `/api/*` GETs from the service binding is
 * the tidier-looking fix. It was tried and abandoned:
 *
 *   - SSR can serialize the HTML before `httpResource` settles, making the render
 *     a race against the fetch.
 *   - Blocking stability with `PendingTasks.add()` did not save it: the binding
 *     call made from inside the render failed with "Network connection lost",
 *     while the detail resolvers' calls to the SAME `ctx.api` succeeded in the
 *     same process. (Some of that was local-dev binding flakiness — see above
 *     about local not being a faithful environment — but the approach was
 *     unreliable enough to reject.)
 *
 * A `ResolveFn` runs inside route resolution, which the router awaits before it
 * renders — the same window `create-detail-resolver.ts` and
 * `taxonomy-browse.resolver.ts` have always used, and which works in production
 * today for every detail page. That is the strongest available evidence that this
 * path is sound where it matters.
 *
 * ─── The contract with `server-api-interceptor.ts` ──────────────────────────
 *
 * This resolver only *stores*. `serverApiInterceptor` is what *serves*: it answers
 * any relative `/api/*` GET whose request line is already in `TransferState`
 * without touching the network, on the server and again on the client during
 * hydration. Neither half calls the network from inside the render.
 *
 * The two are joined by the request line, and that string has to match exactly.
 * That is why both go through `indexRequestLine()` / `buildIndexParams()` in
 * `paginated-index-controller.ts` rather than each formatting their own URL, and
 * why those functions build the query with Angular's own `HttpParams` — so the
 * encoding cannot drift from what `HttpRequest.urlWithParams` produces.
 *
 * ─── In the browser too (AECI-2504) ─────────────────────────────────────────
 *
 * A client navigation used to skip the prefetch and let the component fetch. The
 * route then activated with no rows: `/products` rendered a 1,028px `<main>` and
 * grew to 2,763px about 0.4s later, pushing the mailing-list band out of view.
 * Chrome scored 0.22, and on a slow connection that growth lands more than 500ms
 * after the click, so it counts toward field CLS (AECI-2469).
 *
 * In the browser the resolver now fetches page 1 with `HttpClient` and stores it
 * under the same key. The component's first render reads it as its seed
 * (`readSeed` in `paginated-index-controller.ts`), so the route swaps in at full
 * height, as the detail pages do. `serverApiInterceptor` then answers the
 * component's request from `TransferState` and removes the entry, so there is
 * still one request. A navigation superseded while it waits stores nothing, since
 * no render would spend the entry. Two cases skip the fetch:
 *
 *   - The entry is already there: hydration of a server-rendered page.
 *   - Back and Forward (`popstate`): the listing history store restores the rows
 *     the reader left (AECI-1900). A page stored then would never be spent.
 *
 * ─── Deliberately page 1 only ───────────────────────────────────────────────
 *
 * `mode: 'append'` listings load pages 2..N client-side as the reader scrolls,
 * and a crawler that does not run our JavaScript never asks for them. Prefetching
 * more would inflate every edge-cached document for nobody's benefit. A crawler
 * that wants the rest follows `pagination-footer`'s real `?page=N+1` anchor,
 * which server-renders through this same resolver.
 */

import { isPlatformServer } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { PLATFORM_ID, REQUEST_CONTEXT, TransferState, inject, makeStateKey } from '@angular/core';
import { type ParamMap, type ResolveFn, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import type { AeciRequestContext } from '../../../server/request-context';

import {
  type PaginatedIndexRequestConfig,
  buildIndexParams,
  indexRequestLine,
  parseIndexPage,
} from './paginated-index-request';

// One key function, imported — never a second copy that agrees by coincidence.
import { apiStateKey } from '../../core/server-api-interceptor';

/**
 * Builds the SSR prefetch resolver for one listing surface.
 *
 * `config` must be the SAME object the component hands `createPaginatedIndex` —
 * pass a shared constant, never a second literal that happens to look alike, or
 * `baseParams`/`passthroughParams` can diverge and the prefetch silently misses.
 */
export function createPaginatedIndexResolver(
  config: PaginatedIndexRequestConfig,
): ResolveFn<boolean> {
  return async (route) => {
    if (!isPlatformServer(inject(PLATFORM_ID))) {
      // AECI-2504: see "In the browser too" above.
      const router = inject(Router);
      const navigation = router.currentNavigation();
      if (navigation?.trigger === 'popstate') return true;
      const transferState = inject(TransferState);
      const hit = await fetchIndexPageInBrowser(
        inject(HttpClient),
        transferState,
        config,
        route.queryParamMap,
      );
      // A superseded navigation never renders this listing, so nothing would spend
      // the entry, and a later visit would be seeded with this older page.
      if (router.currentNavigation() === navigation) storeIndexPage(transferState, hit);
      return true;
    }

    const ctx = inject(REQUEST_CONTEXT) as AeciRequestContext | null;
    if (!ctx) return true;

    await prefetchIndexPage(ctx, inject(TransferState), config, route.queryParamMap);
    return true;
  };
}

/**
 * The prefetch itself, callable directly: `fetchIndexPage` then `storeIndexPage`.
 *
 * **Fails open, deliberately.** A listing whose prefetch failed still renders —
 * the client fetches on hydration exactly as it did before this existed — whereas
 * a resolver that rejects takes the whole route down. The cost of a miss is one
 * unindexable page; the cost of a throw is a 500.
 */
export async function prefetchIndexPage(
  ctx: AeciRequestContext,
  transferState: TransferState,
  config: PaginatedIndexRequestConfig,
  qp: ParamMap,
): Promise<void> {
  storeIndexPage(transferState, await fetchIndexPage(ctx, config, qp));
}

/**
 * The browser prefetch (AECI-2504), without the store. `null` when the request
 * line is already stored, which is hydration of a server-rendered page. Fails open
 * like the server path: `null` on any error, so nothing is stored and the
 * component fetches and shows its own error state, as it did before.
 *
 * The caller stores the hit only while its navigation is still current. The
 * taxonomy browse grid also waits for the term to exist, as its server path does.
 */
export async function fetchIndexPageInBrowser(
  http: HttpClient,
  transferState: TransferState,
  config: PaginatedIndexRequestConfig,
  qp: ParamMap,
): Promise<IndexPageHit | null> {
  try {
    const params = buildIndexParams(config, qp, { page: parseIndexPage(qp.get('page')) });
    const requestLine = indexRequestLine(config, params);
    if (transferState.hasKey(makeStateKey<unknown>(apiStateKey(requestLine)))) return null;
    const body = await firstValueFrom(http.get<unknown>(requestLine));
    return { requestLine, body };
  } catch {
    // Fails open: see above.
    return null;
  }
}

/** One fetched listing page, keyed by the request line the client will ask for. */
export interface IndexPageHit {
  requestLine: string;
  body: unknown;
}

/**
 * The fetch half, without the store. `null` on any failure (see "Fails open"
 * above).
 *
 * Split out for the taxonomy browse grid (AECI-1508). Its resolver starts this
 * fetch alongside the term fetch, because the grid locks its dimension by the
 * route's slug and so needs nothing from the term. It then stores the page only
 * once the term turns out to exist, so a 404 serializes no listing payload.
 */
export async function fetchIndexPage(
  ctx: AeciRequestContext,
  config: PaginatedIndexRequestConfig,
  qp: ParamMap,
): Promise<IndexPageHit | null> {
  try {
    // `?page=` is honoured for BOTH modes. In append mode the component starts its
    // buffer at the same page (`firstPage`), so a crawler following the footer's
    // `?page=2` anchor gets page 2 server-rendered, not page 1.
    //
    // Building the request line sits INSIDE the try with the fetch. It reads
    // `config.baseParams()`, which is caller-supplied, so it is not guaranteed
    // total — and a throw here would take down a route that renders perfectly
    // well without any prefetch at all.
    const params = buildIndexParams(config, qp, { page: parseIndexPage(qp.get('page')) });
    const requestLine = indexRequestLine(config, params);
    const body = await ctx.api.request<unknown>(requestLine);
    return { requestLine, body };
  } catch {
    // See the note above: silence here is the correct behaviour, not an oversight.
    return null;
  }
}

/** The store half: put a fetched page where `serverApiInterceptor` will serve it. */
export function storeIndexPage(transferState: TransferState, hit: IndexPageHit | null): void {
  if (!hit) return;
  transferState.set(makeStateKey<unknown>(apiStateKey(hit.requestLine)), hit.body);
}
