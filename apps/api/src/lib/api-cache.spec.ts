/**
 * AECI-2259 spike: which requests reach the API cache, what a cached response carries,
 * and that a page purge purges the API cache first.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CachePurgeMessage } from '@aeci/shared';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import { createProductPairHandler } from '../routes/integrations';
import { createProductDetailHandler } from '../routes/products';
import { makeTestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import {
  API_CACHE_ROUTE_TAG,
  API_CACHE_SWR_SECONDS,
  API_CACHE_TTL_SECONDS,
  apiCacheTags,
  cacheableReadRoute,
  cacheableResponse,
  forCachedEntrypoint,
  withApiCachePurge,
} from './api-cache';

const get = (path: string, init: RequestInit = {}) => new Request(`https://api${path}`, init);

describe('cacheableReadRoute: the allowlist', () => {
  it.each([
    ['/api/products/revit', 'product'],
    ['/api/products/revit/integrations/navisworks', 'pair'],
  ])('%s is cached as %s', (path, route) => {
    expect(cacheableReadRoute(get(path))).toBe(route);
    expect(cacheableReadRoute(get(path, { method: 'HEAD' }))).toBe(route);
  });

  it.each([
    '/api/products',
    '/api/products/facets',
    '/api/products/revit/reviews',
    '/api/products/revit/integrations/navisworks/timeline',
    '/api/products/revit/integrations/navisworks/alternatives',
    '/api/products/revit/integrations/navisworks?context_version=2024',
    '/api/products/revit?x=1',
    '/api/vendor/me',
    '/api/categories',
  ])('%s is never cached', (path) => {
    expect(cacheableReadRoute(get(path))).toBeNull();
  });

  it('a write is never cached', () => {
    expect(cacheableReadRoute(get('/api/products/revit', { method: 'POST' }))).toBeNull();
  });
});

describe('forCachedEntrypoint: no caller-specific input reaches a cached read', () => {
  it('drops the cookie, Authorization and the D1 bookmark, keeps the rest', () => {
    const out = forCachedEntrypoint(
      get('/api/products/revit', {
        headers: {
          cookie: 'sb-x-auth-token=secret',
          authorization: 'Bearer t',
          'x-d1-bookmark': 'b',
          accept: 'application/json',
        },
      }),
    );
    expect(out.headers.get('cookie')).toBeNull();
    expect(out.headers.get('authorization')).toBeNull();
    expect(out.headers.get('x-d1-bookmark')).toBeNull();
    expect(out.headers.get('accept')).toBe('application/json');
    expect(out.url).toBe('https://api/api/products/revit');
  });
});

describe('apiCacheTags', () => {
  it('tags the URL product and every entity in the body by kind', () => {
    const tags = apiCacheTags(new URL('https://api/api/products/revit'), {
      slug: 'revit',
      vendor: { slug: 'autodesk' },
      categories: [{ slug: 'bim' }],
      audiences: [{ slug: 'architects' }],
      phases: [{ slug: 'design' }],
      trades: [{ slug: 'concrete' }],
      integrations_as_source: [
        { target: { slug: 'navisworks' }, partner_categories: [{ slug: 'vdc' }] },
      ],
      related_products: [{ slug: 'archicad', vendor: { slug: 'graphisoft' } }],
      claims: [{ data_object: { slug: 'rfis' } }],
    });
    expect(tags).toEqual(
      expect.arrayContaining([
        API_CACHE_ROUTE_TAG,
        'product:revit',
        'vendor:autodesk',
        'category:bim',
        'audience:architects',
        'phase:design',
        'trade:concrete',
        'product:navisworks',
        'category:vdc',
        'product:archicad',
        'vendor:graphisoft',
      ]),
    );
    // A data object has no page and no tag.
    expect(tags!.some((t) => t.endsWith(':rfis'))).toBe(false);
  });

  it('tags a pair with both products and the orientation-free pair tag', () => {
    const tags = apiCacheTags(new URL('https://api/api/products/revit/integrations/archicad'), {});
    expect(tags).toEqual(
      expect.arrayContaining(['product:revit', 'product:archicad', 'pair:archicad__revit']),
    );
  });

  it('gives up (serves uncached) past Cloudflare tag limits', () => {
    const many = Array.from({ length: 1_200 }, (_, i) => ({ slug: `p${i}` }));
    expect(
      apiCacheTags(new URL('https://api/api/products/x'), { related_products: many }),
    ).toBeNull();
  });
});

describe('cacheableResponse', () => {
  it('makes a 200 public with the short edge TTL and its tags', async () => {
    const res = await cacheableResponse(
      new Response(JSON.stringify({ slug: 'revit', vendor: { slug: 'autodesk' } }), {
        headers: { 'Cache-Control': 'private, no-store', 'content-type': 'application/json' },
      }),
      new URL('https://api/api/products/revit'),
    );
    expect(res.headers.get('cache-control')).toBe(
      `public, max-age=0, s-maxage=${API_CACHE_TTL_SECONDS}, stale-while-revalidate=${API_CACHE_SWR_SECONDS}`,
    );
    // Chris's ruling of 2026-12-01: 24 hours.
    expect(API_CACHE_TTL_SECONDS).toBe(86_400);
    expect(res.headers.get('cache-tag')?.split(',')).toEqual(
      expect.arrayContaining(['product:revit', 'vendor:autodesk']),
    );
    expect(await res.json()).toEqual({ slug: 'revit', vendor: { slug: 'autodesk' } });
  });

  it.each([404, 500])('leaves a %i uncached', async (status) => {
    const res = await cacheableResponse(
      new Response('{}', { status, headers: { 'Cache-Control': 'private, no-store' } }),
      new URL('https://api/api/products/x'),
    );
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('cache-tag')).toBeNull();
  });

  it('never caches a response that sets a cookie', async () => {
    const res = await cacheableResponse(
      new Response('{}', {
        headers: { 'set-cookie': 'a=b', 'Cache-Control': 'private, no-store' },
      }),
      new URL('https://api/api/products/x'),
    );
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('withApiCachePurge: the API cache is purged before the page purge leaves', () => {
  function queue(log: string[]) {
    return {
      send: vi.fn(async () => void log.push('page purge sent')),
      sendBatch: vi.fn(async () => void log.push('page purge batch sent')),
    };
  }

  it('purges by the same tags, then sends', async () => {
    const log: string[] = [];
    const purger = {
      purgeCache: vi.fn(async (o: unknown) => void log.push(`api purge ${JSON.stringify(o)}`)),
    };
    const env = withApiCachePurge(
      { ...TEST_ENV, CACHE_PURGE_QUEUE: queue(log) } as unknown as Env,
      purger,
    );
    await env.CACHE_PURGE_QUEUE!.send({
      tags: ['product:revit'],
      source: 'vendor',
    } as CachePurgeMessage);
    await env.CACHE_PURGE_QUEUE!.sendBatch([
      { body: { tags: ['pair:a__b'], source: 'moderation' } as CachePurgeMessage },
      { body: { tags: ['vendor:autodesk'], source: 'moderation' } as CachePurgeMessage },
    ]);
    expect(log).toEqual([
      'api purge {"tags":["product:revit"]}',
      'page purge sent',
      'api purge {"tags":["pair:a__b","vendor:autodesk"]}',
      'page purge batch sent',
    ]);
  });

  it('a failing API purge warns and never blocks the page purge', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log: string[] = [];
    const purger = { purgeCache: vi.fn(async () => Promise.reject(new Error('down'))) };
    const env = withApiCachePurge(
      { ...TEST_ENV, CACHE_PURGE_QUEUE: queue(log) } as unknown as Env,
      purger,
    );
    await env.CACHE_PURGE_QUEUE!.send({
      tags: ['product:revit'],
      source: 'vendor',
    } as CachePurgeMessage);
    expect(log).toEqual(['page purge sent']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('is a no-op without a purger (local dev, tests, tiers without the cache)', () => {
    const env = { ...TEST_ENV, CACHE_PURGE_QUEUE: queue([]) } as unknown as Env;
    expect(withApiCachePurge(env, undefined)).toBe(env);
  });
});

describe('the cached routes depend on the URL only', () => {
  // The safety of the allowlist: the same URL with and without a session cookie returns
  // the same bytes. A handler that started reading the visitor would fail here.
  it.each([
    ['/api/products/:slug', (a: string) => `/api/products/${a}`, createProductDetailHandler],
    [
      '/api/products/:slug/integrations/:otherSlug',
      (a: string, b: string) => `/api/products/${a}/integrations/${b}`,
      createProductPairHandler,
    ],
  ] as const)('%s', async (path, urlFor, factory) => {
    const t = await makeTestDb();
    try {
      for (const f of ['taxonomy.sql', 'trades.sql', 'catalog.sql']) {
        t.raw.exec(readFileSync(join(process.cwd(), 'seed', f), 'utf8'));
      }
      const pair = t.raw
        .prepare(
          `SELECT s.slug a, d.slug b FROM integrations i JOIN products s ON s.id = i.source_product_id JOIN products d ON d.id = i.target_product_id LIMIT 1`,
        )
        .get() as { a: string; b: string };
      const app = buildAppWithHandler({
        method: 'get',
        path,
        handler: factory(t.factory) as never,
      });
      const url = urlFor(pair.a, pair.b);
      const anon = await app.request(url, {}, TEST_ENV, fakeExecutionContext());
      const signedIn = await app.request(
        url,
        { headers: { cookie: 'sb-aeci-auth-token=abc', authorization: 'Bearer abc' } },
        TEST_ENV,
        fakeExecutionContext(),
      );
      expect(anon.status).toBe(200);
      expect(await signedIn.text()).toBe(await anon.text());
    } finally {
      t.dispose();
    }
  });
});

describe('the cache is enabled on every deployed tier, and only on CachedReads', () => {
  const raw = readFileSync(join(process.cwd(), 'wrangler.jsonc'), 'utf8');
  const config = JSON.parse(
    raw
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
      .replace(/,(\s*[}\]])/g, '$1'),
  ) as { env: Record<string, { exports?: Record<string, { cache?: { enabled?: boolean } }> }> };

  it.each(['staging', 'demo', 'production'])('%s', (env) => {
    const exportsBlock = config.env[env]?.exports;
    expect(exportsBlock?.['CachedReads']?.cache?.enabled).toBe(true);
    // The default entrypoint handles every write: it must never be cached.
    expect(exportsBlock?.['default']?.cache?.enabled).toBe(false);
  });
});
