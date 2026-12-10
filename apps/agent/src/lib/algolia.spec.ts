import { describe, expect, it } from 'vitest';

import { ALGOLIA_MAX_HITS, algoliaProductSlugs, type AlgoliaCaller } from './algolia';

/**
 * Algolia is stubbed in every case. No spec here reaches the network: the
 * stub is injected as `algoliaFetch`, and the global `fetch` is never used.
 */
type Call = { url: string; init: RequestInit };

function stubFetch(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  let cancelled = false;
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  const body = (value: unknown, status = 200) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(JSON.stringify(value)));
          c.close();
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status },
    );
  return { fn, calls, cancelled: () => cancelled, body };
}

function env(fetchImpl: typeof fetch, over: Partial<AlgoliaCaller> = {}): AlgoliaCaller {
  return {
    ALGOLIA_APP_ID: 'APPID123',
    ALGOLIA_SEARCH_KEY: 'search-only-key',
    ALGOLIA_PRODUCTS_INDEX: 'production_products',
    algoliaFetch: fetchImpl,
    ...over,
  };
}

describe('algoliaProductSlugs', () => {
  it('queries the products index on name only, with the search key, and returns slugs', async () => {
    const s = stubFetch(() => s.body({ hits: [{ slug: 'procore' }, { slug: 'procore-pay' }] }));
    const out = await algoliaProductSlugs(env(s.fn), 'procor');
    expect(out).toEqual({ ok: true, slugs: ['procore', 'procore-pay'] });
    expect(s.calls).toHaveLength(1);
    const call = s.calls[0]!;
    expect(call.url).toBe('https://APPID123-dsn.algolia.net/1/indexes/production_products/query');
    expect(call.init.method).toBe('POST');
    expect((call.init.headers as Record<string, string>)['x-algolia-api-key']).toBe(
      'search-only-key',
    );
    const sent = JSON.parse(call.init.body as string) as Record<string, unknown>;
    expect(sent).toMatchObject({
      query: 'procor',
      hitsPerPage: ALGOLIA_MAX_HITS,
      // A description is vendor text; it must not pull a product in.
      restrictSearchableAttributes: ['name'],
      attributesToRetrieve: ['slug'],
    });
  });

  it('does not call Algolia without credentials', async () => {
    const s = stubFetch(() => s.body({ hits: [] }));
    for (const over of [
      { ALGOLIA_APP_ID: undefined },
      { ALGOLIA_SEARCH_KEY: undefined },
      { ALGOLIA_PRODUCTS_INDEX: undefined },
      { ALGOLIA_APP_ID: 'evil.example.com/x' },
    ]) {
      expect(await algoliaProductSlugs(env(s.fn, over), 'x')).toEqual({
        ok: false,
        reason: 'not_configured',
      });
    }
    expect(s.calls).toEqual([]);
  });

  it('fails soft on a non-2xx and releases the body (AECI-666)', async () => {
    const s = stubFetch(() => s.body({ message: 'Too many requests' }, 429));
    expect(await algoliaProductSlugs(env(s.fn), 'x')).toEqual({
      ok: false,
      reason: 'upstream_error',
    });
    expect(s.cancelled()).toBe(true);
  });

  it('fails soft on a network error or timeout', async () => {
    const s = stubFetch(() => {
      throw new DOMException('timed out', 'TimeoutError');
    });
    expect(await algoliaProductSlugs(env(s.fn), 'x')).toEqual({
      ok: false,
      reason: 'timeout_or_network',
    });
  });

  it('fails soft on a malformed body', async () => {
    const s = stubFetch(() => new Response('not json', { status: 200 }));
    expect(await algoliaProductSlugs(env(s.fn), 'x')).toEqual({ ok: false, reason: 'malformed' });
    const t = stubFetch(() => t.body({ nohits: true }));
    expect(await algoliaProductSlugs(env(t.fn), 'x')).toEqual({ ok: false, reason: 'malformed' });
  });
});
