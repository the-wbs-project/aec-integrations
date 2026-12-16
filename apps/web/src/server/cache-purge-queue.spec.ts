import type { CachePurgeMessage } from '@aeci/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebEnv } from '../env';

// The Datadog transport is mocked so we can assert the `aeci.cache.purge` emission
// (the metric moved to this consumer in WC-5) without a real network dispatch.
vi.mock('../server-posthog', () => ({
  submitCount: vi.fn(),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
}));

import { logToPosthog, submitCount } from '../server-posthog';
import { createCachePurgeQueueHandler, purgeRetryDelaySeconds } from './cache-purge-queue';

const env = { ENV: 'staging' } as unknown as WebEnv;
const handler = createCachePurgeQueueHandler();

function makeMessage(body: CachePurgeMessage, attempts = 1) {
  return {
    id: 'msg-1',
    timestamp: new Date(0),
    attempts,
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

function makeBatch(messages: ReturnType<typeof makeMessage>[]): MessageBatch<CachePurgeMessage> {
  return {
    queue: 'aeci-cache-purge-staging',
    messages,
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<CachePurgeMessage>;
}

// WC-4: the purge is delegated into the cached `Renderer` entrypoint over the
// `ctx.exports` loopback (the default-export consumer's own ctx.cache is the disabled
// gateway cache). So the stub exposes `ctx.exports.Renderer.purgeCache`, which resolves
// a `CachePurgeResult` when the env has a cache, or `null` when it doesn't.
function makeCtx(purgeCache: ReturnType<typeof vi.fn>): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
    props: {},
    exports: { Renderer: { purgeCache } },
    cache: undefined,
  } as unknown as ExecutionContext;
}

beforeEach(() => {
  vi.mocked(submitCount).mockClear();
  vi.mocked(logToPosthog).mockClear();
});

describe('createCachePurgeQueueHandler (WC-5 / AECI-319)', () => {
  it('purges the message tags, acks, and emits outcome:ok on success', async () => {
    const purgeCache = vi.fn().mockResolvedValue({ success: true, errors: [] });
    const ctx = makeCtx(purgeCache);
    const msg = makeMessage({ tags: ['product:revit', 'index:products'], source: 'promote' });

    await handler(makeBatch([msg]), env, ctx);

    expect(purgeCache).toHaveBeenCalledWith({ tags: ['product:revit', 'index:products'] });
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.retry).not.toHaveBeenCalled();
    expect(submitCount).toHaveBeenCalledWith(ctx, env, expect.any(Request), 'aeci.cache.purge', 1, [
      'source:promote',
      'outcome:ok',
    ]);
  });

  it('carries the message source into the metric tag (moderation)', async () => {
    const purgeCache = vi.fn().mockResolvedValue({ success: true, errors: [] });
    const ctx = makeCtx(purgeCache);

    await handler(
      makeBatch([makeMessage({ tags: ['product:revit'], source: 'moderation' })]),
      env,
      ctx,
    );

    expect(submitCount).toHaveBeenCalledWith(ctx, env, expect.any(Request), 'aeci.cache.purge', 1, [
      'source:moderation',
      'outcome:ok',
    ]);
  });

  it('retries + emits outcome:purge_failed + warns when purge reports !success', async () => {
    const purgeCache = vi
      .fn()
      .mockResolvedValue({ success: false, errors: [{ code: 10, message: 'boom' }] });
    const ctx = makeCtx(purgeCache);
    const msg = makeMessage({ tags: ['product:revit'], source: 'promote' });

    await handler(makeBatch([msg]), env, ctx);

    expect(msg.retry).toHaveBeenCalledTimes(1);
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(msg.ack).not.toHaveBeenCalled();
    expect(submitCount).toHaveBeenCalledWith(ctx, env, expect.any(Request), 'aeci.cache.purge', 1, [
      'source:promote',
      'outcome:purge_failed',
    ]);
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      env,
      expect.any(Request),
      expect.objectContaining({ level: 'warn', message: 'aeci.cache.purge.failed' }),
    );
  });

  it('retries + emits outcome:purge_failed + errors when purge throws', async () => {
    const purgeCache = vi.fn().mockRejectedValue(new Error('cache down'));
    const ctx = makeCtx(purgeCache);
    const msg = makeMessage({ tags: ['product:revit'], source: 'promote' });

    await handler(makeBatch([msg]), env, ctx);

    expect(msg.retry).toHaveBeenCalledTimes(1);
    expect(submitCount).toHaveBeenCalledWith(ctx, env, expect.any(Request), 'aeci.cache.purge', 1, [
      'source:promote',
      'outcome:purge_failed',
    ]);
    expect(logToPosthog).toHaveBeenCalledWith(
      ctx,
      env,
      expect.any(Request),
      expect.objectContaining({ level: 'error', message: 'aeci.cache.purge.crashed' }),
    );
  });

  it('acks + emits outcome:no_cache when Renderer has no cache (demo/prod pre-WC-8)', async () => {
    // `Renderer.purgeCache()` returns null when the entrypoint has no cache namespace.
    const purgeCache = vi.fn().mockResolvedValue(null);
    const ctx = makeCtx(purgeCache);
    const msg = makeMessage({ tags: ['product:revit'], source: 'promote' });

    await handler(makeBatch([msg]), env, ctx);

    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.retry).not.toHaveBeenCalled();
    expect(submitCount).toHaveBeenCalledWith(ctx, env, expect.any(Request), 'aeci.cache.purge', 1, [
      'source:promote',
      'outcome:no_cache',
    ]);
  });

  it('acks a message with no purge directive as outcome:noop (never calls purge)', async () => {
    const purgeCache = vi.fn();
    const ctx = makeCtx(purgeCache);
    const msg = makeMessage({ source: 'promote' });

    await handler(makeBatch([msg]), env, ctx);

    expect(purgeCache).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(submitCount).toHaveBeenCalledWith(ctx, env, expect.any(Request), 'aeci.cache.purge', 1, [
      'source:promote',
      'outcome:noop',
    ]);
  });

  it('forwards purgeEverything / pathPrefixes to Renderer.purgeCache', async () => {
    const purgeCache = vi.fn().mockResolvedValue({ success: true, errors: [] });
    const ctx = makeCtx(purgeCache);

    await handler(
      makeBatch([makeMessage({ purgeEverything: true, source: 'datatool' })]),
      env,
      ctx,
    );

    expect(purgeCache).toHaveBeenCalledWith({ purgeEverything: true });
  });

  it('processes each message in a batch independently', async () => {
    const purgeCache = vi
      .fn()
      .mockResolvedValueOnce({ success: true, errors: [] })
      .mockResolvedValueOnce({ success: false, errors: [{ code: 1, message: 'x' }] });
    const ctx = makeCtx(purgeCache);
    const good = makeMessage({ tags: ['product:a'], source: 'promote' });
    const bad = makeMessage({ tags: ['product:b'], source: 'promote' });

    await handler(makeBatch([good, bad]), env, ctx);

    expect(good.ack).toHaveBeenCalledTimes(1);
    expect(bad.retry).toHaveBeenCalledTimes(1);
  });
  // AECI-2053: one ctx.cache.purge() call takes at most 100 operations and is rejected
  // whole above that. Production saw 64 such rejections at 101 to 149 tags.
  describe('100-operation chunking and delayed retry (AECI-2053)', () => {
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `integration:pair-${i}`);

    it('splits a 149-tag message into calls of 100 and 49, then acks once', async () => {
      const purgeCache = vi.fn().mockResolvedValue({ success: true, errors: [] });
      const ctx = makeCtx(purgeCache);
      const msg = makeMessage({ tags: tags(149), source: 'promote' });

      await handler(makeBatch([msg]), env, ctx);

      expect(purgeCache).toHaveBeenCalledTimes(2);
      expect(purgeCache.mock.calls[0]![0].tags).toHaveLength(100);
      expect(purgeCache.mock.calls[1]![0].tags).toEqual(tags(149).slice(100));
      expect(msg.ack).toHaveBeenCalledTimes(1);
      expect(msg.retry).not.toHaveBeenCalled();
      expect(submitCount).toHaveBeenCalledTimes(1);
      expect(submitCount).toHaveBeenCalledWith(
        ctx,
        env,
        expect.any(Request),
        'aeci.cache.purge',
        1,
        ['source:promote', 'outcome:ok'],
      );
    });

    it('stops at the first failed chunk and retries the message with a delay', async () => {
      const purgeCache = vi
        .fn()
        .mockResolvedValueOnce({
          success: false,
          errors: [{ code: 1101, message: 'rate limited' }],
        })
        .mockResolvedValue({ success: true, errors: [] });
      const ctx = makeCtx(purgeCache);
      const msg = makeMessage({ tags: tags(250), source: 'promote' }, 3);

      await handler(makeBatch([msg]), env, ctx);

      expect(purgeCache).toHaveBeenCalledTimes(1);
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
      expect(logToPosthog).toHaveBeenCalledWith(
        ctx,
        env,
        expect.any(Request),
        expect.objectContaining({ message: 'aeci.cache.purge.failed', attempt: 3, chunk: '1/3' }),
      );
    });

    it('backs off 30, 60, 120, 240 seconds, then holds at 300', () => {
      expect([1, 2, 3, 4, 5, 6, 10].map(purgeRetryDelaySeconds)).toEqual([
        30, 60, 120, 240, 300, 300, 300,
      ]);
    });
  });
});
