/**
 * Per-request mutable side-channel between Angular SSR resolvers and the
 * SSR Worker runtime. The runtime creates one per request and passes it as
 * the second arg to `AngularAppEngine.handle(req, ctx)`. Angular wires it
 * into DI via the built-in `REQUEST_CONTEXT` token from `@angular/core`
 * whenever `RenderMode.Server` is in effect (verified at
 * `@angular/ssr@21.2.10` `fesm2022/ssr.mjs:1270`).
 *
 * Two things are modelled here because Angular's own SSR plumbing doesn't
 * expose a clean place for them:
 *
 *   1. `api` — a typed `ServerApiClient` over the Cloudflare service binding.
 *      The SSR resolver branch fetches the page's data through this; the Worker
 *      constructs one per request from `env.API`. A genuine client-side
 *      navigation has no `REQUEST_CONTEXT`, so its resolver branch fetches the
 *      same endpoints from the browser via the SSR Worker's same-origin
 *      `/api/*` passthrough (see `app/core/api/http-get-or-null.ts`). "No public
 *      API surface" (Phase 2 Spec §2/§7) means no separately-exposed API
 *      product and no ingress on the API Worker's own hostname — NOT "the
 *      browser may never read `/api/*`" (the index pages already do, via
 *      `httpResource`; ADR 0001 §Consequences sanctions the passthrough).
 *
 *   2. `embedded` — additional `Cache-Tag` entities the resolver knows about
 *      after fetching data (the vendor displayed on a product detail page,
 *      each shown integration). `cacheTagInputsForPath` is path-only and
 *      can't know these; the runtime merges this array in before writing
 *      the header.
 *
 *   3. `legalStateUncertain` — set by the legal resolver (AECI-1689) when it could not
 *      read whether an upcoming agreement version was published. The page then shows
 *      the old version as current (fail safe), and the runtime caches it briefly
 *      (`LEGAL_UNCERTAIN_TTL`) instead of on the 24 h `/legal/*` TTL.
 *
 *   4. `edgeCacheable` — false when the runtime rendered on its non-cacheable branch
 *      (no `ROUTE_CACHE_PATTERNS` match, or not a GET/HEAD). Such a response leaves
 *      `private, no-store` unless it is a 404 (AECI-62), so the skip link's server href
 *      may keep the whole query on a non-404 render (AECI-1848 review). Defaults to true,
 *      which fails closed: the href then keeps only the cache key's params.
 *
 *   5. `navigationFailed` — set by `provideNavigationFailureFlag()` (server only, AECI-2254)
 *      when the router's navigation ends in `NavigationError`, which is what a resolver
 *      rethrowing an API 5xx produces. `@angular/ssr` then returns `null` from `handle()`,
 *      the same value it returns for an unmatched URL. The flag tells the two apart, so
 *      `rendererNullResponse` answers an outage with a no-store 503, never a cached 404.
 *
 *   6. `myStackEnabled` — the tier's My stack switch, `MY_STACK_ENABLED` on the SSR Worker
 *      (AECI-2474). Env state, never visitor state, so it is safe on a cached render. The
 *      app reads it through `MY_STACK_ON` (`app/account/stack/my-stack-flag.ts`): off,
 *      `/account/stack` renders the not-found page and no `aec-stack-*` host renders.
 *      Defaults to false, which fails closed.
 *
 * There is no page-view field. A resolver runs only on a cache MISS, so since
 * AECI-1297 the gateway writes the arrival from the path, on a HIT and a MISS
 * alike, and the API resolves the entity id from that path.
 *
 * HTTP response status is NOT here. Angular ships a `RESPONSE_INIT` token
 * (`{ status, headers }`) that's already mutable from a resolver, and the
 * SSR runtime's `withCacheHeaders` already routes a 404 status to
 * `NOT_FOUND_TTL`. No duplication needed.
 */
import type { ServerApiClient } from '../server-api-client';
import type { CacheTagEntity } from './cache-tags';

export interface AeciRequestContext {
  readonly api: ServerApiClient;
  embedded: CacheTagEntity[];
  legalStateUncertain: boolean;
  readonly edgeCacheable: boolean;
  navigationFailed: boolean;
  readonly myStackEnabled: boolean;
}

export function createRequestContext(
  api: ServerApiClient,
  options: { edgeCacheable?: boolean; myStackEnabled?: boolean } = {},
): AeciRequestContext {
  return {
    api,
    embedded: [],
    legalStateUncertain: false,
    edgeCacheable: options.edgeCacheable ?? true,
    navigationFailed: false,
    myStackEnabled: options.myStackEnabled ?? false,
  };
}
