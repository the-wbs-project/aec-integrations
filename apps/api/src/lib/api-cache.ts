/**
 * API response cache (AECI-2259, ADR 0060, accepted 2026-12-01). Shipped as a staging
 * spike first, then enabled on every deployed tier.
 *
 * Two public reads are served through the `CachedReads` entrypoint, which has Workers
 * Cache enabled (https://developers.cloudflare.com/workers/cache/):
 *
 *   GET /api/products/:slug
 *   GET /api/products/:slug/integrations/:otherSlug    (no query string)
 *
 * Both depend on the URL only (the handlers read no cookie, session or header). The
 * default entrypoint forwards them with `Cookie`, `Authorization` and `x-d1-bookmark`
 * removed, so a cached body can never depend on the caller. Workers Cache bypasses only
 * a request that carries `Authorization`, so this allowlist, not a header, is what keeps
 * per-visitor data out of the cache. A query string (the pair page's
 * `?context_version=` / `?other_version=` variants) is never cached.
 *
 * A 200 is stored for {@link API_CACHE_TTL_SECONDS} with a `Cache-Tag` built from every
 * product, vendor and term slug in the body ({@link apiCacheTags}). Freshness comes from
 * the purge, not the TTL: {@link withApiCachePurge} wraps `CACHE_PURGE_QUEUE`, so before
 * any page purge leaves, the API cache is purged by the same tags. The SSR re-render the
 * page purge triggers then reads a fresh API response. A body whose tags exceed
 * Cloudflare's limits is served uncached.
 *
 * Measuring: the default entrypoint counts every forwarded
 * read (`aeci.api_cache.request`) and `CachedReads` runs only on a miss
 * (`aeci.api_cache.miss`). Hit rate = 1 − miss / request, per `route`.
 */
import { CACHE_PURGE_QUEUE_MAX_TAGS, type CachePurgeMessage } from '@aeci/shared';

import type { Env } from '../env';
import { pairCacheTag } from '../routes/promote-pair';

/**
 * TTL of a cached API read: 24 hours (Chris, 2026-12-01). The staging spike showed about
 * 99% hits inside the TTL and every miss coming from expiry, and a crawler burst over the
 * long tail only hits the cache if most of the catalog is already in it. Freshness comes
 * from the purge at the purge send. The daily `api_cache_drift` check catches a missed tag.
 */
export const API_CACHE_TTL_SECONDS = 86_400;

/** Serve an expiring entry while one request refreshes it. */
export const API_CACHE_SWR_SECONDS = 60;

/** Bulk-purge handle for everything this cache holds. */
export const API_CACHE_ROUTE_TAG = 'route:api-cache';

/** Cloudflare's `Cache-Tag` limits (the same ones `apps/web/src/server/cache-tags.ts` uses). */
const MAX_TAG_BYTES = 16_384;
const MAX_TAG_COUNT = 1_000;
const MAX_TAG_LENGTH = 1_024;

/** Request headers that could make a response caller-specific. Removed before the cache. */
const CALLER_HEADERS = ['cookie', 'authorization', 'x-d1-bookmark'] as const;

export type CacheableRoute = 'product' | 'pair';

/** `/api/products/{slug}` path segments that are routes, not slugs. */
const NOT_A_SLUG = new Set(['facets']);

const PRODUCT_RE = /^\/api\/products\/([^/]+)$/;
const PAIR_RE = /^\/api\/products\/([^/]+)\/integrations\/([^/]+)$/;

/** Which cached route a request is, or null when it must not touch the cache. */
export function cacheableReadRoute(request: Request): CacheableRoute | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const url = new URL(request.url);
  if (url.search !== '') return null;
  const product = url.pathname.match(PRODUCT_RE);
  if (product) return NOT_A_SLUG.has(product[1]!) ? null : 'product';
  if (PAIR_RE.test(url.pathname)) return 'pair';
  return null;
}

/** The request `CachedReads` sees: the same URL and method, with no caller headers. */
export function forCachedEntrypoint(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of CALLER_HEADERS) headers.delete(name);
  return new Request(request.url, { method: request.method, headers });
}

/** The tag kind for a slug found under `key` in a response body. Unknown keys are
 *  products: an extra tag only costs an extra purge, a missing one costs staleness. */
function kindFor(
  key: string,
): 'vendor' | 'category' | 'audience' | 'phase' | 'trade' | 'product' | null {
  const k = key.toLowerCase();
  if (k.includes('vendor')) return 'vendor';
  if (k.includes('categor')) return 'category';
  if (k.includes('audience')) return 'audience';
  if (k.includes('phase')) return 'phase';
  if (k.includes('trade')) return 'trade';
  // A data object is a claim vocabulary term with no page and no tag.
  if (k.includes('data_object') || k.includes('dataobject')) return null;
  return 'product';
}

/**
 * Bare product-slug lists in a body. The walker below reads `{ slug }` objects, so a
 * list of plain strings needs naming here. `sibling_module_slugs` exists only so this
 * read carries every family member's tag (`STAGE_1_5_SPEC.md` §14.12(a), AECI-2344).
 */
const PRODUCT_SLUG_LISTS = new Set(['sibling_module_slugs']);

function collectSlugTags(value: unknown, key: string, out: Set<string>): void {
  if (PRODUCT_SLUG_LISTS.has(key) && Array.isArray(value)) {
    for (const slug of value) if (typeof slug === 'string') out.add(`product:${slug}`);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSlugTags(item, key, out);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record['slug'] === 'string' && key !== '') {
    const kind = kindFor(key);
    if (kind) out.add(`${kind}:${record['slug']}`);
  }
  for (const [child, v] of Object.entries(record)) {
    if (child !== 'slug') collectSlugTags(v, child, out);
  }
}

/**
 * The `Cache-Tag` set for a cached read: the URL's own product (and pair) tags, every
 * entity slug in the body, and {@link API_CACHE_ROUTE_TAG}. Null when the set exceeds
 * Cloudflare's limits, in which case the response is served uncached.
 */
export function apiCacheTags(url: URL, body: unknown): string[] | null {
  const tags = new Set<string>([API_CACHE_ROUTE_TAG]);
  const pair = url.pathname.match(PAIR_RE);
  const product = url.pathname.match(PRODUCT_RE);
  if (pair) {
    const [a, b] = [decodeURIComponent(pair[1]!), decodeURIComponent(pair[2]!)];
    tags.add(`product:${a}`).add(`product:${b}`).add(pairCacheTag(a, b));
  } else if (product) {
    tags.add(`product:${decodeURIComponent(product[1]!)}`);
  }
  collectSlugTags(body, 'root', tags);
  tags.delete('product:undefined');
  const list = [...tags];
  if (list.length > MAX_TAG_COUNT) return null;
  if (list.some((t) => t.length > MAX_TAG_LENGTH || !/^[\x21-\x7e]+$/.test(t))) return null;
  if (list.join(',').length > MAX_TAG_BYTES) return null;
  return list;
}

/** Make a handler's 200 storable: public, short edge TTL, tagged. Anything else passes
 *  through with its own `private, no-store`. */
export async function cacheableResponse(response: Response, url: URL): Promise<Response> {
  if (response.status !== 200 || response.headers.has('set-cookie')) return response;
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(text, response);
  }
  const tags = apiCacheTags(url, body);
  const headers = new Headers(response.headers);
  if (tags) {
    headers.set(
      'Cache-Control',
      `public, max-age=0, s-maxage=${API_CACHE_TTL_SECONDS}, stale-while-revalidate=${API_CACHE_SWR_SECONDS}`,
    );
    headers.set('Cache-Tag', tags.join(','));
  }
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

/** The purge RPC `CachedReads` exposes. `ctx.cache.purge()` is entrypoint-scoped, so the
 *  purge must run inside that entrypoint, as `Renderer.purgeCache` does on the SSR Worker. */
export interface ApiCachePurger {
  purgeCache(options: { tags?: string[]; purgeEverything?: boolean }): Promise<unknown>;
}

function purgeOptionsFor(bodies: readonly CachePurgeMessage[]): {
  tags: string[];
  everything: boolean;
} {
  const tags = new Set<string>();
  let everything = false;
  for (const body of bodies) {
    if (body.purgeEverything) everything = true;
    for (const tag of body.tags ?? []) tags.add(tag);
  }
  return { tags: [...tags], everything };
}

/** Purge the API cache by the tags a page purge carries. Never throws. */
export async function purgeApiCacheFor(
  purger: ApiCachePurger | undefined,
  bodies: readonly CachePurgeMessage[],
): Promise<void> {
  if (!purger) return;
  const { tags, everything } = purgeOptionsFor(bodies);
  try {
    if (everything) {
      await purger.purgeCache({ purgeEverything: true });
      return;
    }
    for (let i = 0; i < tags.length; i += CACHE_PURGE_QUEUE_MAX_TAGS) {
      await purger.purgeCache({ tags: tags.slice(i, i + CACHE_PURGE_QUEUE_MAX_TAGS) });
    }
  } catch (error) {
    console.warn('[api-cache] purge failed; entries expire within the TTL', error);
  }
}

/**
 * The env with `CACHE_PURGE_QUEUE` wrapped so every page purge first purges the API
 * cache by the same tags (the AECI-2258 ordering: the source is fresh before the page is
 * purged). A no-op when there is no queue or no purger.
 */
export function withApiCachePurge(env: Env, purger: ApiCachePurger | undefined): Env {
  const queue = env.CACHE_PURGE_QUEUE;
  if (!queue || !purger) return env;
  const wrapped = {
    send: async (body: CachePurgeMessage, options?: QueueSendOptions) => {
      await purgeApiCacheFor(purger, [body]);
      return queue.send(body, options);
    },
    sendBatch: async (
      messages: Iterable<MessageSendRequest<CachePurgeMessage>>,
      options?: QueueSendBatchOptions,
    ) => {
      const list = [...messages];
      await purgeApiCacheFor(
        purger,
        list.map((m) => m.body),
      );
      return queue.sendBatch(list, options);
    },
  } as typeof queue;
  return { ...env, CACHE_PURGE_QUEUE: wrapped };
}

/** The purger reachable from an execution context, when the runtime exposes the loopback. */
export function apiCachePurgerFrom(ctx: unknown): ApiCachePurger | undefined {
  const exportsObj = (ctx as { exports?: { CachedReads?: ApiCachePurger } } | undefined)?.exports;
  return exportsObj?.CachedReads;
}
