/**
 * Cross-Worker cache-purge queue contract (WC-5 / ADR 0020 §3).
 *
 * Single source of truth for the typed message that crosses the
 * `aeci-cache-purge-{env}` Cloudflare Queue. Native Workers Cache made the old
 * zone-level HTTP purge (`POST https://api.cloudflare.com/.../zones/{zone}/purge_cache`)
 * **inert against the SSR cache** — `ctx.cache.purge()` is entrypoint-scoped and "no
 * zone configuration for caching applies to Workers Caching". So a writer in the API
 * Worker can no longer invalidate SSR HTML cached in front of the SSR Worker by calling
 * Cloudflare directly. Instead, API-Worker producers (`POST /api/promote`, review
 * moderation) and the datatool enqueue a typed message onto `aeci-cache-purge-{env}`,
 * and a `queue()` consumer on the SSR Worker issues `ctx.cache.purge()` from its own
 * cache.
 *
 * The historical HTTP transport (`callCloudflarePurge` + `CF_PURGE_MAX_TAGS`) and its
 * `CF_PURGE_API_TOKEN` secret were retired in WC-10 (AECI-324) once every caller had
 * moved to native/queue purge. See `docs/adr/0020-workers-cache-and-queue-purge.md` §3
 * and `docs/CACHE_STRATEGY.md` §5.
 */

/** Which producer enqueued a purge — carried on the message so the SSR consumer can
 *  tag its `aeci.cache.purge{source:…}` metric (the metric moved off the producers to
 *  the consumer in WC-5). `manual` = SSR `/admin/purge` (WC-6), `datatool` = WC-7,
 *  `vendor` = a vendor-portal self-service edit (`/api/vendor/*`, AECI-520) — kept
 *  distinct from `moderation` so the metric separates AECi-initiated invalidation
 *  from vendor-initiated. `scheduled` = the API Worker's `sitemap-rebuild` cron
 *  job, which purges `sitemap` once after it stores a fresh build (AECI-1505). */
export type CachePurgeSource =
  | 'promote'
  | 'moderation'
  | 'manual'
  | 'datatool'
  | 'vendor'
  | 'scheduled';

/**
 * The typed payload on the `aeci-cache-purge-{env}` Cloudflare Queue. Its purge
 * fields mirror Cloudflare's `CachePurgeOptions` (`ctx.cache.purge(options)`), so the
 * SSR consumer can forward them straight through. WC-5 producers only ever send
 * `{ tags, source }`; `pathPrefixes` / `purgeEverything` are ADR-0020 room for the
 * datatool broad purge (WC-7) and future callers.
 */
export type CachePurgeMessage = {
  tags?: string[];
  pathPrefixes?: string[];
  purgeEverything?: boolean;
  source: CachePurgeSource;
};

/**
 * Max purge operations in one `ctx.cache.purge()` call, and so the max `Cache-Tag`s one
 * queue message carries. Cloudflare's Workers Cache purges "always use the Free tier
 * limits": 100 operations per request, at 5 requests a minute with a bucket of 25
 * (developers.cloudflare.com/workers/cache/limitations). A call over 100 is rejected
 * whole, so not one of its tags is purged. Production showed exactly that: 64 failed
 * purges of 101 to 149 tags from 16 promotes, 2026-11-25 to 2026-12-01 (AECI-2053).
 *
 * Producers chunk their tag set at this size, one message a chunk, all in ONE
 * `sendBatch()` (AECI-666). The SSR consumer and `POST /admin/purge` split anything
 * larger again with {@link chunkPurgeOptions}, so a producer that forgets is still safe.
 * (The old 1000 here was the per-RESPONSE tag ceiling, not the per-purge-call one.)
 */
export const CACHE_PURGE_QUEUE_MAX_TAGS = 100;

/** The purge directives a message or `POST /admin/purge` body carries. Mirrors the
 *  Workers `CachePurgeOptions` shape without depending on the Workers types, which this
 *  package does not load. */
export type CachePurgeDirectives = {
  tags?: string[];
  pathPrefixes?: string[];
  purgeEverything?: boolean;
};

/**
 * Split purge directives into calls of at most {@link CACHE_PURGE_QUEUE_MAX_TAGS}
 * operations each. Tags and path prefixes both count as operations, so they share one
 * budget per call: tags fill a call first, then prefixes. `purgeEverything` is exclusive
 * and is returned alone as one call. Empty directives return no calls.
 */
export function chunkPurgeOptions(directives: CachePurgeDirectives): CachePurgeDirectives[] {
  if (directives.purgeEverything) return [{ purgeEverything: true }];
  const ops: Array<{ kind: 'tags' | 'pathPrefixes'; value: string }> = [
    ...(directives.tags ?? []).map((value) => ({ kind: 'tags' as const, value })),
    ...(directives.pathPrefixes ?? []).map((value) => ({ kind: 'pathPrefixes' as const, value })),
  ];
  const calls: CachePurgeDirectives[] = [];
  for (let i = 0; i < ops.length; i += CACHE_PURGE_QUEUE_MAX_TAGS) {
    const call: CachePurgeDirectives = {};
    for (const op of ops.slice(i, i + CACHE_PURGE_QUEUE_MAX_TAGS)) {
      (call[op.kind] ??= []).push(op.value);
    }
    calls.push(call);
  }
  return calls;
}
