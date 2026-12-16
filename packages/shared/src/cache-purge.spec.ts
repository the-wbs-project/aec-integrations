import { describe, expect, it } from 'vitest';

import { CACHE_PURGE_QUEUE_MAX_TAGS, chunkPurgeOptions } from './cache-purge';

const tags = (n: number, prefix = 't') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe('CACHE_PURGE_QUEUE_MAX_TAGS', () => {
  it('is the 100-operation cap on one ctx.cache.purge() call (AECI-2053)', () => {
    expect(CACHE_PURGE_QUEUE_MAX_TAGS).toBe(100);
  });
});

describe('chunkPurgeOptions', () => {
  it('returns no calls for empty directives', () => {
    expect(chunkPurgeOptions({})).toEqual([]);
    expect(chunkPurgeOptions({ tags: [], pathPrefixes: [] })).toEqual([]);
  });

  it('keeps 100 tags in one call', () => {
    const calls = chunkPurgeOptions({ tags: tags(100) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tags).toHaveLength(100);
  });

  it('splits 149 tags into 100 and 49, in order', () => {
    const all = tags(149);
    const calls = chunkPurgeOptions({ tags: all });
    expect(calls.map((c) => c.tags?.length)).toEqual([100, 49]);
    expect(calls.flatMap((c) => c.tags)).toEqual(all);
  });

  it('counts path prefixes against the same per-call budget, after tags', () => {
    const calls = chunkPurgeOptions({ tags: tags(150), pathPrefixes: tags(60, '/p') });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({ tags: tags(150).slice(0, 100) });
    expect(calls[1]!.tags).toHaveLength(50);
    expect(calls[1]!.pathPrefixes).toHaveLength(50);
    expect(calls[2]).toEqual({ pathPrefixes: tags(60, '/p').slice(50) });
    for (const call of calls) {
      expect((call.tags?.length ?? 0) + (call.pathPrefixes?.length ?? 0)).toBeLessThanOrEqual(100);
    }
  });

  it('returns purgeEverything alone, as one call', () => {
    expect(chunkPurgeOptions({ purgeEverything: true, tags: tags(5) })).toEqual([
      { purgeEverything: true },
    ]);
  });
});
