/**
 * SSR Worker Cloudflare Queue consumer — cross-Worker cache purge (WC-5 / AECI-319 /
 * ADR 0020 §3).
 *
 * Producers in the **API Worker** (`POST /api/promote`, review moderation) enqueue a
 * {@link CachePurgeMessage} onto `aeci-cache-purge-{env}` because their own zone-HTTP
 * purge is INERT against native Workers Cache (`ctx.cache.purge()` is entrypoint-scoped,
 * and the writer lives in a different Worker). This consumer runs on the SSR Worker's
 * **default export** (the queue routes there — wrangler `queues.consumers` has no
 * entrypoint field) and evicts the SSR HTML from the cached `Renderer` entrypoint. It
 * emits `aeci.cache.purge{source,outcome}` (the metric moved here off the producers in
 * WC-5) and retries on `!success`.
 *
 * **Purge from `Renderer` (WC-4 / ADR 0020 §2, load-bearing)**: `ctx.cache.purge()` is
 * entrypoint-scoped, and WC-4 moved `cache.enabled` onto the named `Renderer` entrypoint
 * (the default export is a cache-OFF gateway). So this handler does NOT call
 * `ctx.cache.purge()` on its own (gateway) ctx — that cache is disabled and the purge
 * would silently no-op. It delegates to `Renderer.purgeCache()` over the `ctx.exports`
 * loopback, which runs the purge in `Renderer`'s cache namespace and returns `null` on
 * an env with no cache (local, or a tier whose `exports` block was rolled back).
 *
 * **Chunking (AECI-2053)**: one `ctx.cache.purge()` call takes at most 100 operations
 * (tags plus path prefixes) and is rejected whole above that. Producers already send at
 * most `CACHE_PURGE_QUEUE_MAX_TAGS` (100) tags a message, but this consumer splits any
 * larger message again with `chunkPurgeOptions`, one call per chunk, in order. A
 * producer that forgets to chunk is then still purged, not dropped.
 *
 * **Failure / retry**: `purgeCache()` returns `{ success, errors }` (or `null` for "no
 * cache on this env"). On `!success` (or a thrown error) the remaining chunks are
 * skipped and the message is `retry()`-ed with a backoff delay
 * ({@link purgeRetryDelaySeconds}: 30 s, 60 s, 120 s, 240 s, then 300 s), so a purge
 * that hit Cloudflare's purge rate limit (5 a minute, bucket of 25) waits it out rather
 * than spending every attempt in the same few seconds. After the queue's `max_retries`
 * (`apps/web/wrangler.jsonc`) the message moves to the `aeci-cache-purge-dlq-{env}`
 * dead-letter queue, where it can be inspected. Re-running chunks that already
 * succeeded is harmless: a purge is idempotent. A successful purge (or an env with no
 * cache to purge) is `ack()`-ed so it never redelivers.
 */

import { chunkPurgeOptions, type CachePurgeMessage } from '@aeci/shared';

import type { WebEnv } from '../env';
import { logToPosthog, submitCount } from '../server-posthog';

/**
 * The cached `Renderer` entrypoint reached over the `ctx.exports` loopback. WC-4 put
 * `cache.enabled` on `Renderer` (the default export is a cache-OFF gateway), so the
 * purge MUST originate there — `Renderer.purgeCache()` calls `ctx.cache.purge()` in the
 * right namespace and returns `null` when the env has no cache. Kept as a minimal local
 * shape (rather than importing the `Renderer` class from `server.ts`) to avoid an import
 * cycle. See ADR 0020 §2/§3.
 */
type CachePurgeLoopback = {
  Renderer: { purgeCache(options: CachePurgeOptions): Promise<CachePurgeResult | null> };
};

/** Queue handlers have no inbound `Request`, but `submitCount` derives its host tag
 *  from one. Synthesize a minimal request so the metric resolves a stable host — mirrors
 *  `cronRequest` in `apps/api/src/scheduled.ts`. */
function purgeMetricRequest(): Request {
  return new Request('https://aeci-web/queue/cache-purge');
}

/**
 * Delay before the next delivery of a failed purge, from the message's `attempts`
 * (1 on the first delivery): 30 s, 60 s, 120 s, 240 s, then 300 s. Cloudflare's purge
 * limit refills at 5 requests a minute, so a retry with no delay (the old behaviour)
 * spent all four attempts in about three seconds against a limit that had not reset.
 * The schedule stays inside the 15-minute detail-page TTL, past which a purge is moot.
 */
export function purgeRetryDelaySeconds(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(0, attempts - 1), 300);
}

/** Build the purge calls for a message: its directives split into `ctx.cache.purge()`
 *  calls of at most 100 operations each (AECI-2053). WC-5 producers send `tags`;
 *  `pathPrefixes` / `purgeEverything` are ADR-0020 room for datatool (WC-7) / future
 *  callers. Returns an empty list when the message carries no purge directive
 *  (defensive — a producer always sets `tags`). */
function purgeCallsFromMessage(body: CachePurgeMessage): CachePurgeOptions[] {
  return chunkPurgeOptions(body).map((call) => {
    const options: CachePurgeOptions = {};
    if (call.tags?.length) options.tags = call.tags;
    if (call.pathPrefixes?.length) options.pathPrefixes = call.pathPrefixes;
    if (call.purgeEverything) options.purgeEverything = true;
    return options;
  });
}

async function handleMessage(
  message: Message<CachePurgeMessage>,
  env: WebEnv,
  ctx: ExecutionContext,
): Promise<void> {
  const body = message.body;
  const sourceTag = `source:${body.source}`;
  const request = purgeMetricRequest();

  const calls = purgeCallsFromMessage(body);
  if (calls.length === 0) {
    // Nothing to purge (malformed / empty message) — ack so it doesn't redeliver forever.
    submitCount(ctx, env, request, 'aeci.cache.purge', 1, [sourceTag, 'outcome:noop']);
    message.ack();
    return;
  }

  const retry = () => message.retry({ delaySeconds: purgeRetryDelaySeconds(message.attempts) });

  // Delegate into the cached `Renderer` entrypoint (WC-4): `ctx.cache.purge()` is
  // entrypoint-scoped and the cache lives on `Renderer`, not this default-export gateway
  // ctx. `purgeCache()` returns `null` when the env has no cache — e.g. a tier whose
  // `exports` block was removed in a rollback (the queue + consumer stay wired). Nothing
  // to purge then, so ack; do not retry forever.
  const { Renderer } = ctx.exports as unknown as CachePurgeLoopback;
  for (const [index, options] of calls.entries()) {
    try {
      const result = await Renderer.purgeCache(options);
      if (result === null) {
        submitCount(ctx, env, request, 'aeci.cache.purge', 1, [sourceTag, 'outcome:no_cache']);
        message.ack();
        return;
      }
      if (result.success) continue;
      submitCount(ctx, env, request, 'aeci.cache.purge', 1, [sourceTag, 'outcome:purge_failed']);
      logToPosthog(ctx, env, request, {
        level: 'warn',
        message: 'aeci.cache.purge.failed',
        source: 'cache-purge-queue',
        purge_source: body.source,
        reason: result.errors.map((e) => `${e.code}: ${e.message}`).join('; ') || 'unknown',
        attempt: message.attempts,
        chunk: `${index + 1}/${calls.length}`,
        ...(options.tags?.length ? { tags: options.tags.join(',') } : {}),
      });
      retry();
      return;
    } catch (error) {
      submitCount(ctx, env, request, 'aeci.cache.purge', 1, [sourceTag, 'outcome:purge_failed']);
      logToPosthog(ctx, env, request, {
        level: 'error',
        message: 'aeci.cache.purge.crashed',
        source: 'cache-purge-queue',
        purge_source: body.source,
        reason: error instanceof Error ? error.message : String(error),
        attempt: message.attempts,
        chunk: `${index + 1}/${calls.length}`,
      });
      retry();
      return;
    }
  }
  submitCount(ctx, env, request, 'aeci.cache.purge', 1, [sourceTag, 'outcome:ok']);
  message.ack();
}

/**
 * Factory for the SSR Worker's `queue()` handler. Registered on the default export in
 * `server.ts`; the consumer binding is wired per-env in `apps/web/wrangler.jsonc`
 * (staging / demo / production only — no queue on local, a graceful no-op). Each
 * message is handled independently so one failure retries only that message (the
 * consumer runs with `max_batch_size: 1`).
 */
export function createCachePurgeQueueHandler(): ExportedHandlerQueueHandler<
  WebEnv,
  CachePurgeMessage
> {
  return async (batch, env, ctx) => {
    for (const message of batch.messages) {
      await handleMessage(message, env, ctx);
    }
  };
}
