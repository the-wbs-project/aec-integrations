import { describe, expect, it, vi } from 'vitest';

import { inPageHref } from './app/shared/in-page-href-url';
import {
  cacheControlForRoute,
  cacheGateway,
  cacheKeyFor,
  isNeverCacheablePath,
  stripLocalePrefix,
  type Bindings,
} from './server-runtime';

// WC-4 (AECI-318) restored the cache-key normalization WC-3 removed with the
// hand-rolled `caches.default` pipeline. Native Cloudflare Workers Cache keys on
// the full, order-sensitive query string, so a gateway entrypoint normalizes the
// URL and forwards it as `cf.cacheKey` on a `ctx.exports` loopback to the cached
// `Renderer` entrypoint — a custom `cf.cacheKey` *replaces the path + query* in
// the native key. `cacheKeyFor()` IS that normalized key, so whether two URLs
// land in distinct edge entries — or collapse into one — is decided entirely
// here. Because a custom key replaces path+query only, the returned value is
// PATH-RELATIVE (origin dropped): each env / Worker version is already an
// isolated cache namespace, so origin need not (and cannot) be part of the key.
//
// This lives as a unit test, NOT an HTTP HIT/MISS e2e, on purpose: front-of-
// Worker HIT/MISS is unobservable on localhost Miniflare and is verified on a
// deployed tier (staging) via `Cf-Cache-Status` (WC-9). The facet e2e
// (`e2e/facets.spec.ts`) asserts the complementary half — distinct facet URLs
// carry the *same* Cache-Tag (facets live in the key, not the tag).

const ORIGIN = 'https://aeci.test';
const key = (pathWithQuery: string): string => cacheKeyFor(new URL(pathWithQuery, ORIGIN));

describe('cacheKeyFor — distinct facets → distinct cache entries (AECI-145)', () => {
  it('forks the key for distinct values of the same facet dimension', () => {
    expect(key('/products?category_id=cat-a')).not.toBe(key('/products?category_id=cat-b'));
  });

  it('forks the key across different facet dimensions with the same value', () => {
    expect(key('/products?category_id=x')).not.toBe(key('/products?audience_id=x'));
  });

  it('forks the key when a second facet dimension is added', () => {
    expect(key('/products?category_id=x&audience_id=y')).not.toBe(key('/products?category_id=x'));
  });

  it('keeps all three taxonomy dimensions in the key', () => {
    const k = key('/products?category_id=a&audience_id=b&phase_id=c');
    expect(k).toContain('category_id=a');
    expect(k).toContain('audience_id=b');
    expect(k).toContain('phase_id=c');
  });
});

describe('cacheKeyFor — taxonomy index sort (AECI-2188)', () => {
  it.each(['/categories', '/audiences', '/phases', '/trades'])(
    'separates rendered sort orders on %s while stripping tracking params',
    (path) => {
      expect(key(`${path}?sort=products`)).not.toBe(key(`${path}?sort=name`));
      expect(key(`${path}?sort=products&utm_source=test`)).toBe(`${path}?sort=products`);
    },
  );
});

describe('cacheKeyFor — ?view= forks the /products key (AECI-190)', () => {
  // `/products` SSR-renders a different layout for `?view=table` (dense table)
  // vs. the card-grid default. If `view` weren't in the allowlist the two
  // renders would collapse onto one entry and the edge would serve whichever
  // warmed the key first — so the table and cards URLs MUST get distinct keys.
  it('forks the key for the table view vs. the cards default', () => {
    expect(key('/products?view=table')).not.toBe(key('/products'));
  });

  it('forks the key for table vs. an explicit cards view', () => {
    expect(key('/products?view=table')).not.toBe(key('/products?view=cards'));
  });

  it('keeps view alongside the other listing params', () => {
    const k = key('/products?view=table&sort=name&page=2');
    expect(k).toContain('view=table');
    expect(k).toContain('sort=name');
    expect(k).toContain('page=2');
  });
});

describe('cacheKeyFor — ?view= forks the product-PAIR key (mirrors AECI-190)', () => {
  // The pair page /products/:context/integrations/:other SSR-renders a Basic
  // ("Overview": sync headline + descriptions, no claim lanes) for ?view=basic
  // vs. the `detailed` default. `view` is content-affecting, so it's in the pair
  // route's cacheKeyParams — otherwise the two renders collapse onto one entry
  // and the edge serves whichever warmed the key first.
  const pair = '/products/autodesk-revit/integrations/procore';

  it('forks the key for the basic view vs. the detailed default', () => {
    expect(key(`${pair}?view=basic`)).not.toBe(key(pair));
  });

  it('forks the key for basic vs. an explicit detailed view', () => {
    expect(key(`${pair}?view=basic`)).not.toBe(key(`${pair}?view=detailed`));
  });

  it('keeps view while still stripping tracking params on the pair route', () => {
    expect(key(`${pair}?view=basic&utm_source=g&fbclid=z`)).toBe(`${pair}?view=basic`);
  });

  it('strips other query params on the pair route (page/sort are not allowlisted)', () => {
    expect(key(`${pair}?page=2&sort=name`)).toBe(pair);
  });
});

describe('cacheKeyFor — the version selectors fork the product-PAIR key (AECI-303 §9.2)', () => {
  // The two selectors are content-affecting URL params: they change which claims
  // render, what each added/removed/unchanged marker says, AND whether the
  // resolver marks the page `noindex` — which WC-8 bakes into the stored payload.
  // Under-including them would serve one visitor's version selection, and its
  // robots tag, to everyone.
  const pair = '/products/autodesk-revit/integrations/procore';

  it('forks the key for a context-product version vs. the latest default', () => {
    expect(key(`${pair}?context_version=2026.1`)).not.toBe(key(pair));
  });

  it('forks the key for an other-product version vs. the latest default', () => {
    expect(key(`${pair}?other_version=v5.2`)).not.toBe(key(pair));
  });

  it('forks on WHICH side the version is for, not just the value', () => {
    // The same label on opposite axes is a different selection: 2026.1 of the
    // context product against latest, vs. latest against 2026.1 of the other.
    expect(key(`${pair}?context_version=2026.1`)).not.toBe(key(`${pair}?other_version=2026.1`));
  });

  it('keeps the pair ORDERED — swapping the two values is a different selection', () => {
    // This is the test that catches a future "let's add these to
    // MULTI_VALUE_CACHE_KEY_PARAMS for consistency" change: any cross-name value
    // normalization would collapse these two distinct diffs onto one entry.
    expect(key(`${pair}?context_version=a&other_version=b`)).not.toBe(
      key(`${pair}?context_version=b&other_version=a`),
    );
  });

  it('forks the key for each distinct version pair', () => {
    expect(key(`${pair}?context_version=2026.1&other_version=v5`)).not.toBe(
      key(`${pair}?context_version=2026.9&other_version=v5`),
    );
  });

  it('canonicalizes param order across all three allowlisted params', () => {
    expect(key(`${pair}?view=basic&context_version=x&other_version=y`)).toBe(
      key(`${pair}?other_version=y&context_version=x&view=basic`),
    );
  });

  it('keeps the version params while still stripping tracking params', () => {
    expect(key(`${pair}?context_version=2026.1&utm_source=g&fbclid=z`)).toBe(
      `${pair}?context_version=2026.1`,
    );
  });

  it('preserves a comma inside a version label (NOT a multi-value CSV param)', () => {
    // Version labels are vendor-authored free text and may legally contain a
    // comma. `sortCsv` would rewrite `R2024,SP1` — pinning this stops the params
    // being added to MULTI_VALUE_CACHE_KEY_PARAMS, which would corrupt the
    // selection rather than merely fragment the cache.
    expect(key(`${pair}?context_version=R2024,SP1`)).toContain('R2024%2CSP1');
    expect(key(`${pair}?context_version=SP1,R2024`)).not.toBe(
      key(`${pair}?context_version=R2024,SP1`),
    );
  });
});

describe('cacheKeyFor — canonicalization (param order must not fork the key)', () => {
  it('is invariant to the order of page + sort', () => {
    expect(key('/products?page=2&sort=name')).toBe(key('/products?sort=name&page=2'));
  });

  it('is invariant to the order of facet params', () => {
    expect(key('/products?category_id=x&audience_id=y')).toBe(
      key('/products?audience_id=y&category_id=x'),
    );
  });
});

describe('cacheKeyFor — multi-select facet CSV order-independence (AECI-223 / WC-4)', () => {
  // The taxonomy facets are multi-select: a dimension's set is a comma-separated
  // list in one `{kind}_id` param. `a,b` and `b,a` are the same filter, so they
  // MUST resolve to one key. The producer (`aec-facet-sidebar`) emits the CSV
  // sorted, but WC-4 also sorts it in the key so a raw/hand-typed/bot `b,a`
  // collapses too. (Comma serializes to `%2C` in the key string, so these assert
  // key equality rather than a literal comma substring.)
  it('collapses `a,b` and `b,a` of one dimension onto a single key', () => {
    expect(key('/products?category_id=a,b')).toBe(key('/products?category_id=b,a'));
  });

  it('sorts an unsorted CSV into the same key as its sorted form', () => {
    expect(key('/products?category_id=c,a,b')).toBe(key('/products?category_id=a,b,c'));
  });

  it('holds order-independence for one dimension while another is present', () => {
    expect(key('/products?category_id=b,a&audience_id=x')).toBe(
      key('/products?category_id=a,b&audience_id=x'),
    );
  });

  it('still forks distinct sets (a,b is not the same filter as just a)', () => {
    expect(key('/products?category_id=a,b')).not.toBe(key('/products?category_id=a'));
  });

  // AECI-657 — `trade_id` is the fourth multi-select dimension (AECI-544) and was
  // missing from MULTI_VALUE_CACHE_KEY_PARAMS, so it alone kept forking on CSV
  // order. Asserted per-dimension rather than only on `category_id` so the next
  // facet added to `DIMENSIONS` can't repeat the omission silently.
  it.each([
    'category',
    'audience',
    'phase',
    'trade',
    'category_id',
    'audience_id',
    'phase_id',
    'trade_id',
    'connector_kind',
  ])('collapses CSV order for the %s dimension', (param) => {
    expect(key(`/products?${param}=b,a`)).toBe(key(`/products?${param}=a,b`));
  });
});

describe('cacheKeyFor — tracking/marketing params are stripped', () => {
  it('drops utm_* and fbclid while keeping content-affecting params', () => {
    expect(key('/products?category_id=x&utm_source=g&utm_medium=cpc&fbclid=z')).toBe(
      key('/products?category_id=x'),
    );
  });

  it('collapses a tracking-only query down to the bare index key', () => {
    expect(key('/products?utm_source=g&gclid=abc')).toBe(key('/products'));
  });

  it('collapses utm_*/fbclid/gclid variants of a detail route to one key', () => {
    // AC #1 — these all resolve to the same cache entry.
    expect(key('/products/foo?utm_source=x')).toBe(key('/products/foo'));
    expect(key('/products/foo?fbclid=y')).toBe(key('/products/foo'));
    expect(key('/products/foo?utm_source=x&utm_medium=email&fbclid=y&gclid=z')).toBe(
      key('/products/foo'),
    );
  });

  it('strips the query on home, browse, and static routes (no content params)', () => {
    expect(key('/?utm_campaign=launch')).toBe('/');
    expect(key('/about?utm_source=x')).toBe('/about');
    expect(key('/categories?ref=newsletter')).toBe('/categories');
  });
});

describe('cacheKeyFor — the email link tag never forks a key (AECI-1209)', () => {
  // Every site link in a transactional email carries `utm_source=email`,
  // `utm_campaign=<template id>` and `n=<send ledger id>`. `n` is unique per send, so
  // if it reached the key every email click would mint its own edge entry. The
  // allowlist drops all three. Miniflare has no front cache, so this unit test is the
  // check for the issue's "one cache entry" E2E.
  const TAG = `utm_source=email&utm_campaign=claim-approved&n=${'4'.repeat(15)}`;

  // One path per kind of route pattern: no params, the pair allowlist, the listing
  // allowlist, an unmatched path, and a locale prefix.
  it.each([
    ['/', ''],
    ['/about', ''],
    ['/vendor', ''],
    ['/admin/claims/req-1', ''],
    ['/products/revit', ''],
    ['/vendors/bentley', ''],
    ['/products/microstation/integrations/revit', 'view=table'],
    ['/products', 'page=2&category_id=a,b'],
    ['/categories/structural', 'page=3'],
    ['/audiences', ''],
    ['/phases/design', ''],
    ['/trades', 'trade_id=t1'],
    ['/fr/products', 'page=2'],
  ])('%s?%s keys the same with and without the tag', (path, query) => {
    const plain = query ? `${path}?${query}` : path;
    const tagged = `${path}?${query ? `${query}&` : ''}${TAG}`;
    expect(key(tagged)).toBe(key(plain));
  });

  it('no route keeps n, utm_source or utm_campaign in its key', () => {
    for (const param of ['n', 'utm_source', 'utm_campaign']) {
      for (const path of ['/', '/products', '/products/a/integrations/b', '/categories/x']) {
        expect(key(`${path}?${param}=1`)).toBe(key(path));
      }
    }
  });
});

describe('cacheKeyFor — index/browse routes keep only content-affecting params', () => {
  it('keeps page/perPage and drops tracking on /products', () => {
    // AC #2 — distinct content keyed; tracking noise dropped.
    expect(key('/products?page=2&utm_source=x&fbclid=y')).toBe('/products?page=2');
    expect(key('/products?perPage=50')).toBe('/products?perPage=50');
  });

  it('keys distinct pages of an index as distinct entries', () => {
    expect(key('/products?page=1')).not.toBe(key('/products?page=2'));
  });

  it('treats stray filter params on /products as noise (not content params)', () => {
    // `sourceProductId` is not in the products index cacheKeyParams, so it drops.
    expect(key('/products?sourceProductId=abc')).toBe('/products');
  });

  it('keeps the AECI-143 taxonomy filter ids and drops tracking noise', () => {
    expect(key('/products?category_id=abc&utm_source=x')).toBe('/products?category_id=abc');
    expect(key('/products?audience_id=a&phase_id=p')).toBe('/products?audience_id=a&phase_id=p');
  });

  it('keeps the cross-filter ids on a taxonomy browse page (AECI-143)', () => {
    // A browse page's own dimension rides the path; the other three ride the query.
    expect(key('/categories/structural?audience_id=a&fbclid=y')).toBe(
      '/categories/structural?audience_id=a',
    );
    expect(key('/phases/preconstruction?category_id=c')).toBe(
      '/phases/preconstruction?category_id=c',
    );
    // AECI-544 — `trade_id` is content-affecting on every listing route. These
    // cases came over from `server.spec.ts` at the AECI-619 reconciliation, when
    // the pre-WC-3 `cacheKeyUrl` suite they lived in was retired.
    expect(key('/trades/electrical?category_id=c&fbclid=y')).toBe(
      '/trades/electrical?category_id=c',
    );
    expect(key('/categories/structural?trade_id=t')).toBe('/categories/structural?trade_id=t');
  });

  it('keys distinct trade filters as distinct entries (AECI-544)', () => {
    // Under-including `trade_id` would collapse these onto one entry and serve
    // the wrong HTML (CACHE_STRATEGY.md §4a).
    expect(key('/products?trade_id=a')).not.toBe(key('/products?trade_id=b'));
    expect(key('/products')).not.toBe(key('/products?trade_id=a'));
  });

  // AECI-1662 — the "Connector type" filter changes the grid, so it keys the entry on
  // /products and on every browse page, and its CSV order never forks one.
  it('keys the connector_kind filter on /products and the browse pages', () => {
    expect(key('/products?connector_kind=sync_service')).not.toBe(key('/products'));
    expect(key('/products?connector_kind=sync_service')).not.toBe(
      key('/products?connector_kind=integration_platform'),
    );
    expect(key('/categories/structural?connector_kind=sync_service&utm_source=x')).toBe(
      '/categories/structural?connector_kind=sync_service',
    );
  });
});

describe('cacheKeyFor — path-relative key (origin dropped, pathname preserved)', () => {
  it('keeps the pathname and appends only the allowlisted params', () => {
    expect(key('/products?category_id=x')).toBe('/products?category_id=x');
  });

  it('returns the bare pathname for a no-query listing URL', () => {
    expect(key('/products')).toBe('/products');
  });

  it('drops the origin (host + port) — a custom cf.cacheKey replaces path+query only', () => {
    // The removed pre-WC-3 `cacheKeyUrl` returned a full-origin URL for the
    // `caches.default` match/put; the gateway's `cf.cacheKey` is path-relative.
    expect(cacheKeyFor(new URL('http://localhost:8788/products/foo?utm_source=x'))).toBe(
      '/products/foo',
    );
  });

  // LOCALES is en-US-only today (the default entry has an empty prefix), so
  // there is no non-trivial locale prefix to exercise. When a prefixed locale
  // lands, add a case asserting the prefix survives in the key (locale variance
  // is segmented by URL prefix, so the key MUST keep it).
});

describe('cacheKeyFor — browse routes share the listing allowlist', () => {
  it('forks the key for distinct facets on a /categories/:slug browse page', () => {
    expect(key('/categories/structural?audience_id=a')).not.toBe(
      key('/categories/structural?audience_id=b'),
    );
  });

  it('preserves the browse pathname and keeps the facet param', () => {
    expect(key('/categories/structural?audience_id=a')).toBe(
      '/categories/structural?audience_id=a',
    );
  });
});

describe('cacheKeyFor — non-listing routes strip every param', () => {
  it('strips even page/sort on a detail route (no cacheKeyParams)', () => {
    expect(key('/products/procore?page=2&sort=name')).toBe('/products/procore');
  });

  it('strips the query on an uncacheable/unmatched route (e.g. /search)', () => {
    expect(key('/search?q=revit')).toBe('/search');
  });
});

describe('cacheGateway — forwards to the Renderer entrypoint with the normalized key', () => {
  // The gateway's own cache is disabled (wrangler `exports.default`), so it runs
  // on every request. It computes `cacheKeyFor(url)` and forwards the ORIGINAL
  // request to `ctx.exports.Renderer.fetch(request, { cf: { cacheKey } })`. Here
  // we stub the loopback and assert the key + that the request is untouched.
  const stubCtx = (rendererFetch: ReturnType<typeof vi.fn>) =>
    ({ exports: { Renderer: { fetch: rendererFetch } } }) as unknown as ExecutionContext;
  const env = {} as unknown as Bindings;

  it('forwards a GET with the normalized cf.cacheKey (utm stripped)', async () => {
    const rendererFetch = vi.fn().mockResolvedValue(new Response('rendered'));
    const request = new Request('https://aeci.test/products?category_id=x&utm_source=g');

    await cacheGateway.fetch(request, env, stubCtx(rendererFetch));

    expect(rendererFetch).toHaveBeenCalledTimes(1);
    const [forwarded, init] = rendererFetch.mock.calls[0];
    // The cache LOOKUP key is normalized...
    expect(init).toEqual({ cf: { cacheKey: '/products?category_id=x' } });
    // ...but the request the Renderer sees is the original (utm_* intact for the
    // render + client analytics — only the key is de-fragmented).
    expect(forwarded).toBe(request);
    expect(new URL((forwarded as Request).url).search).toContain('utm_source=g');
  });

  it('returns the Renderer response with its status, body and headers intact', async () => {
    const response = new Response('rendered', {
      status: 200,
      statusText: 'OK',
      // Not HTML, so this suite's bare `env` (no API binding) skips the arrival write.
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-tag': 'home' },
    });
    const rendererFetch = vi.fn().mockResolvedValue(response);

    const result = await cacheGateway.fetch(
      new Request('https://aeci.test/', { headers: { 'cf-ray': '8f2a1b3c4d5e6f70-SIN' } }),
      env,
      stubCtx(rendererFetch),
    );

    // The AECI-1330 stamp makes a copy, so assert what a client sees rather
    // than object identity.
    expect(result.status).toBe(200);
    expect(result.statusText).toBe('OK');
    expect(await result.text()).toBe('rendered');
    expect(result.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(result.headers.get('cache-tag')).toBe('home');
  });

  it('forwards a non-GET request with no custom cache key (not cacheable)', async () => {
    const rendererFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const request = new Request('https://aeci.test/api/subscribe', { method: 'POST' });

    await cacheGateway.fetch(request, env, stubCtx(rendererFetch));

    expect(rendererFetch).toHaveBeenCalledTimes(1);
    expect(rendererFetch.mock.calls[0]).toEqual([request]);
  });
});

// ─── AECI-868: the gateway MERGES into request.cf, it does not replace it ─────
//
// A `cf` object supplied to `Fetcher.fetch` REPLACES `request.cf` on the loopback.
// From WC-4 until AECI-868 this branch passed a bare `{ cacheKey }`, so `Renderer`
// saw a one-field `cf` and `applyCfContextHeaders` — which derives every trusted
// `x-aeci-cf-*` header from exactly that object — set none of them. `page_views`
// stored NULL asn/country/colo/asOrganization/tlsVersion/httpProtocol on EVERY
// full-document arrival, for four days on production and two months on staging +
// preview. The tests above assert the key and never asserted the rest survived,
// which is precisely why it shipped. These are the ones that would have caught it.
describe('cacheGateway — preserves the original request.cf alongside the cache key', () => {
  const stubCtx = (rendererFetch: ReturnType<typeof vi.fn>) =>
    ({ exports: { Renderer: { fetch: rendererFetch } } }) as unknown as ExecutionContext;
  const env = {} as unknown as Bindings;

  /** The eyeball `request.cf` shape the SSR arrival write reads (AECI-177/585/658). */
  const EYEBALL_CF = {
    country: 'ID',
    colo: 'SIN',
    asn: 23700,
    asOrganization: 'Biznet Networks',
    tlsVersion: 'TLSv1.3',
    httpProtocol: 'HTTP/2',
    // AECI-1301 — the verified-bot verdict + category ride the same merge.
    botManagement: { score: 88, verifiedBot: true },
    verifiedBotCategory: 'Search Engine Crawler',
  };

  function requestWithCf(url: string, method: 'GET' | 'HEAD' = 'GET'): Request {
    const request = new Request(url, { method });
    Object.defineProperty(request, 'cf', { value: EYEBALL_CF });
    return request;
  }

  it.each(['GET', 'HEAD'] as const)(
    'passes every original cf field plus the normalized cacheKey on a %s',
    async (method) => {
      const rendererFetch = vi.fn().mockResolvedValue(new Response('rendered'));
      const request = requestWithCf(
        'https://aeci.test/products?category_id=x&utm_source=g',
        method,
      );

      await cacheGateway.fetch(request, env, stubCtx(rendererFetch));

      const [, init] = rendererFetch.mock.calls[0];
      expect(init).toEqual({
        cf: { ...EYEBALL_CF, cacheKey: '/products?category_id=x' },
      });
      // Named individually too: `toEqual` on the whole object would still pass if
      // a future edit renamed a field, and each of these is a `page_views` column.
      const cf = (init as { cf: Record<string, unknown> }).cf;
      expect(cf['asn']).toBe(23700);
      expect(cf['country']).toBe('ID');
      expect(cf['colo']).toBe('SIN');
      expect(cf['asOrganization']).toBe('Biznet Networks');
      expect(cf['tlsVersion']).toBe('TLSv1.3');
      expect(cf['httpProtocol']).toBe('HTTP/2');
      expect(cf['botManagement']).toEqual({ score: 88, verifiedBot: true });
      expect(cf['verifiedBotCategory']).toBe('Search Engine Crawler');
      expect(cf['cacheKey']).toBe('/products?category_id=x');
    },
  );

  // AECI-1301 — `cf_ray` is the inbound `cf-ray` HEADER, not a `cf` field. The
  // loopback hands `Renderer` the same `Request` object, so its headers (and the
  // ray among them) arrive untouched. Whether the runtime rewrites `cf-ray` on a
  // `ctx.exports` loopback is not observable here; only a deployed env can say.
  it('hands Renderer the same request, so the inbound cf-ray header survives', async () => {
    const rendererFetch = vi.fn().mockResolvedValue(new Response('rendered'));
    const request = new Request('https://aeci.test/products', {
      headers: { 'cf-ray': '8f1e2d3c4b5a6978-SIN' },
    });
    Object.defineProperty(request, 'cf', { value: EYEBALL_CF });

    await cacheGateway.fetch(request, env, stubCtx(rendererFetch));

    const [forwarded] = rendererFetch.mock.calls[0];
    expect(forwarded).toBe(request);
    expect((forwarded as Request).headers.get('cf-ray')).toBe('8f1e2d3c4b5a6978-SIN');
  });

  it('lets the normalized cacheKey win over a cacheKey already on request.cf', async () => {
    const rendererFetch = vi.fn().mockResolvedValue(new Response('rendered'));
    const request = new Request('https://aeci.test/products?utm_source=g');
    Object.defineProperty(request, 'cf', { value: { asn: 13335, cacheKey: '/stale' } });

    await cacheGateway.fetch(request, env, stubCtx(rendererFetch));

    const [, init] = rendererFetch.mock.calls[0];
    expect(init).toEqual({ cf: { asn: 13335, cacheKey: '/products' } });
  });

  it('still forwards a bare cacheKey when request.cf is absent (Node tests / local dev)', async () => {
    const rendererFetch = vi.fn().mockResolvedValue(new Response('rendered'));

    await cacheGateway.fetch(new Request('https://aeci.test/'), env, stubCtx(rendererFetch));

    expect(rendererFetch.mock.calls[0][1]).toEqual({ cf: { cacheKey: '/' } });
  });

  it('does not add a cf override to a POST, so request.cf reaches Renderer untouched', async () => {
    const rendererFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const request = new Request('https://aeci.test/api/page-views', { method: 'POST' });
    Object.defineProperty(request, 'cf', { value: EYEBALL_CF });

    await cacheGateway.fetch(request, env, stubCtx(rendererFetch));

    // No second argument at all — the browser tracker's SPA rows kept their
    // metadata throughout the outage for exactly this reason.
    expect(rendererFetch.mock.calls[0]).toEqual([request]);
  });
});

// ─── AECI-1441: the apex → www 301 is a gateway step, ahead of the cache ──────
//
// The native Workers Cache key carries no host. While the redirect lived inside
// the cached `Renderer`, a `www.` page already in the cache answered an apex
// request with a 200 and the redirect never ran. The gateway's own cache is
// disabled, so the redirect now runs here on every request and the `Renderer`
// loopback is never reached for the bare apex.
describe('cacheGateway — apex → www 301 ahead of the cache (ADR 0011 amendment, AECI-1441)', () => {
  const stubCtx = (rendererFetch: ReturnType<typeof vi.fn>) =>
    ({ exports: { Renderer: { fetch: rendererFetch } } }) as unknown as ExecutionContext;
  const env = {} as unknown as Bindings;

  it.each(['GET', 'HEAD', 'POST'])(
    '301-redirects a bare-apex %s to www without calling the Renderer',
    async (method) => {
      const rendererFetch = vi.fn().mockResolvedValue(new Response('rendered'));
      const request = new Request(
        'https://aecintegrations.com/products/acme?ref=waitlist&token=xyz',
        { method },
      );

      const res = await cacheGateway.fetch(request, env, stubCtx(rendererFetch));

      expect(rendererFetch).not.toHaveBeenCalled();
      expect(res.status).toBe(301);
      expect(res.headers.get('Location')).toBe(
        'https://www.aecintegrations.com/products/acme?ref=waitlist&token=xyz',
      );
      // Browser-cacheable but edge-excluded (`private`, no s-maxage): the Location
      // embeds the query, but the shared-edge key is normalized and host-less, so an
      // edge entry would collapse distinct-query apex hits.
      expect(res.headers.get('Cache-Control')).toBe('private, max-age=3600');
      expect(res.headers.get('Cache-Tag')).toBeNull();
      expect(await res.text()).toBe('');
    },
  );

  it('forwards www to the Renderer (the canonical served host never redirects)', async () => {
    const response = new Response('rendered', { status: 200 });
    const rendererFetch = vi.fn().mockResolvedValue(response);

    const result = await cacheGateway.fetch(
      new Request('https://www.aecintegrations.com/'),
      env,
      stubCtx(rendererFetch),
    );

    expect(rendererFetch).toHaveBeenCalledTimes(1);
    expect(result).toBe(response);
  });
});

// ─── AECI-1297: the gateway writes the page_views arrival ─────────────────────
//
// A native-cache HIT never runs `Renderer`, so the arrival write lives in the
// gateway, after `Renderer` answers. These stub the loopback with a response and
// the `API` binding with a recorder.
describe('cacheGateway — writes the arrival row (AECI-1297)', () => {
  const HTML = { 'content-type': 'text/html; charset=utf-8' };

  function harness(response: Response) {
    const rendererFetch = vi.fn().mockResolvedValue(response);
    const apiFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const waits: Promise<unknown>[] = [];
    const ctx = {
      exports: { Renderer: { fetch: rendererFetch } },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    } as unknown as ExecutionContext;
    const env = { API: { fetch: apiFetch } } as unknown as Bindings;
    const run = async (request: Request) => {
      const result = await cacheGateway.fetch(request, env, ctx);
      await Promise.all(waits);
      return result;
    };
    return { run, apiFetch };
  }

  it('writes one ssr-arrival POST for a 200 HTML GET on a detail page', async () => {
    const response = new Response('<html></html>', { status: 200, headers: HTML });
    const { run, apiFetch } = harness(response);
    const request = new Request('https://aeci.test/products/acme?utm_source=g');
    Object.defineProperty(request, 'cf', { value: { asn: 23700, country: 'ID' } });

    const result = await run(request);

    expect(result).toBe(response);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    const sent = apiFetch.mock.calls[0][0] as Request;
    expect(sent.method).toBe('POST');
    expect(new URL(sent.url).pathname).toBe('/api/page-views');
    expect(sent.headers.get('x-aeci-writer')).toBe('ssr-arrival');
    // The ORIGINAL request.cf feeds the trusted headers (AECI-868).
    expect(sent.headers.get('x-aeci-cf-asn')).toBe('23700');
    expect(sent.headers.get('x-aeci-cf-country')).toBe('ID');
    expect(await sent.json()).toEqual({
      route: '/products/:slug',
      path: '/products/acme',
      navigation: 'arrival',
    });
  });

  it.each([
    ['a 404', 'https://aeci.test/products/ghost', 'GET', 404, HTML],
    ['a 301', 'https://aeci.test/products/old', 'GET', 301, HTML],
    ['a HEAD', 'https://aeci.test/products/acme', 'HEAD', 200, HTML],
    ['a POST', 'https://aeci.test/products/acme', 'POST', 200, HTML],
    [
      'a non-HTML 200',
      'https://aeci.test/products/acme',
      'GET',
      200,
      { 'content-type': 'text/plain' },
    ],
    ['a non-cacheable path', 'https://aeci.test/search', 'GET', 200, HTML],
    ['an untracked path', 'https://aeci.test/admin', 'GET', 200, HTML],
  ])('writes nothing for %s', async (_label, url, method, status, headers) => {
    const { run, apiFetch } = harness(new Response(null, { status, headers }));

    await run(new Request(url, { method }));

    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('writes nothing for a speculative prefetch', async () => {
    const { run, apiFetch } = harness(
      new Response('<html></html>', { status: 200, headers: HTML }),
    );

    await run(
      new Request('https://aeci.test/products/acme', { headers: { 'sec-purpose': 'prefetch' } }),
    );

    expect(apiFetch).not.toHaveBeenCalled();
  });
});

// ─── AECI-1330: the gateway stamps Server-Timing: cfray ──────────────────────
//
// A landing view sends no page-view beacon, so the browser learns the Ray ID its
// arrival row was stored under from this header (performance navigation timing),
// then posts its Turnstile verdict against it (AECI-1457). The stamp lives in the
// gateway, which runs on every HIT and MISS; inside the cached Renderer it would
// be stored with the page and replayed to the next visitor.
describe('cacheGateway — stamps Server-Timing: cfray (AECI-1330)', () => {
  const RAY = '8f2a1b3c4d5e6f70-SIN';
  const HTML = { 'content-type': 'text/html; charset=utf-8' };

  function harness(response: Response) {
    const rendererFetch = vi.fn().mockResolvedValue(response);
    const apiFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const waits: Promise<unknown>[] = [];
    const ctx = {
      exports: { Renderer: { fetch: rendererFetch } },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    } as unknown as ExecutionContext;
    const env = { API: { fetch: apiFetch } } as unknown as Bindings;
    const run = async (request: Request) => {
      const result = await cacheGateway.fetch(request, env, ctx);
      await Promise.all(waits);
      return result;
    };
    return { run, apiFetch, rendererFetch };
  }

  it.each([
    ['a GET 200', 'https://aeci.test/products/acme', 'GET', 200],
    ['a HEAD 200', 'https://aeci.test/products/acme', 'HEAD', 200],
    ['a POST', 'https://aeci.test/api/subscribe', 'POST', 204],
    ['a Renderer redirect', 'https://aeci.test/products/old', 'GET', 301],
    ['a 404', 'https://aeci.test/products/ghost', 'GET', 404],
  ])('stamps the inbound ray on %s', async (_label, url, method, status) => {
    const { run } = harness(new Response(null, { status, headers: HTML }));

    const result = await run(new Request(url, { method, headers: { 'cf-ray': RAY } }));

    expect(result.status).toBe(status);
    expect(result.headers.get('Server-Timing')).toBe(`cfray;desc="${RAY}"`);
  });

  it('stamps the apex → www 301 too', async () => {
    const { run, rendererFetch } = harness(new Response('rendered'));

    const result = await run(
      new Request('https://aecintegrations.com/products/acme', { headers: { 'cf-ray': RAY } }),
    );

    expect(rendererFetch).not.toHaveBeenCalled();
    expect(result.status).toBe(301);
    expect(result.headers.get('Location')).toBe('https://www.aecintegrations.com/products/acme');
    expect(result.headers.get('Server-Timing')).toBe(`cfray;desc="${RAY}"`);
  });

  it('emits nothing and returns the response untouched when cf-ray is absent', async () => {
    const response = new Response('<html></html>', { status: 200, headers: HTML });
    const { run } = harness(response);

    const result = await run(new Request('https://aeci.test/products/acme'));

    expect(result).toBe(response);
    expect(result.headers.get('Server-Timing')).toBeNull();
  });

  it('never stamps a ray that could break out of the quoted desc', async () => {
    const { run } = harness(new Response('<html></html>', { status: 200, headers: HTML }));

    const result = await run(
      new Request('https://aeci.test/products/acme', {
        headers: { 'cf-ray': 'abc", evil;desc="x' },
      }),
    );

    expect(result.headers.get('Server-Timing')).toBeNull();
  });

  it('appends, so a Server-Timing entry already on the response survives', async () => {
    const { run } = harness(
      new Response('<html></html>', {
        status: 200,
        headers: { ...HTML, 'Server-Timing': 'render;dur=12' },
      }),
    );

    const result = await run(
      new Request('https://aeci.test/products/acme', { headers: { 'cf-ray': RAY } }),
    );

    expect(result.headers.get('Server-Timing')).toBe(`render;dur=12, cfray;desc="${RAY}"`);
  });

  it('keeps the body and the other headers on the stamped copy', async () => {
    const { run } = harness(
      new Response('<html>page</html>', {
        status: 200,
        headers: { ...HTML, 'Cache-Tag': 'product:acme' },
      }),
    );

    const result = await run(
      new Request('https://aeci.test/products/acme', { headers: { 'cf-ray': RAY } }),
    );

    expect(await result.text()).toBe('<html>page</html>');
    expect(result.headers.get('Cache-Tag')).toBe('product:acme');
    expect(result.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });

  it('stamps a response whose headers are immutable (a cache-loopback response)', async () => {
    const immutable = Response.redirect('https://aeci.test/products/new', 302);
    const { run } = harness(immutable);

    const result = await run(
      new Request('https://aeci.test/products/old', { headers: { 'cf-ray': RAY } }),
    );

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('https://aeci.test/products/new');
    expect(result.headers.get('Server-Timing')).toBe(`cfray;desc="${RAY}"`);
  });

  it('still writes the arrival row, carrying the same ray it stamps', async () => {
    const { run, apiFetch } = harness(
      new Response('<html></html>', { status: 200, headers: HTML }),
    );

    const result = await run(
      new Request('https://aeci.test/products/acme', { headers: { 'cf-ray': RAY } }),
    );

    expect(apiFetch).toHaveBeenCalledTimes(1);
    const sent = apiFetch.mock.calls[0][0] as Request;
    expect(sent.headers.get('x-aeci-cf-ray')).toBe(RAY);
    expect(result.headers.get('Server-Timing')).toBe(`cfray;desc="${RAY}"`);
  });
});

// ─── AECI-1581: the gateway stamps Server-Timing: geo ────────────────────────
//
// Turnstile skips these visitors until the AECI-1458 ruling. The stamp lives in the
// gateway for the reason cfray does: a cached Renderer body stays visitor-neutral.
describe('cacheGateway — stamps Server-Timing: geo (AECI-1581)', () => {
  const RAY = '8f2a1b3c4d5e6f70-SIN';
  const HTML = { 'content-type': 'text/html; charset=utf-8' };
  const GEO = 'geo;desc="eu"';

  function run(response: Response, request: Request) {
    const ctx = {
      exports: { Renderer: { fetch: vi.fn().mockResolvedValue(response) } },
      waitUntil: () => undefined,
    } as unknown as ExecutionContext;
    const env = {
      API: { fetch: vi.fn().mockResolvedValue(new Response(null, { status: 204 })) },
    } as unknown as Bindings;
    return cacheGateway.fetch(request, env, ctx);
  }

  function withCf(cf: unknown, url = 'https://aeci.test/products/acme', ray: string | null = RAY) {
    const request = new Request(url, { headers: ray ? { 'cf-ray': ray } : {} });
    Object.defineProperty(request, 'cf', { value: cf });
    return request;
  }

  it.each([
    ['an EU country', { country: 'DE', isEUCountry: '1' }],
    ['the UK', { country: 'GB' }],
    ['Switzerland', { country: 'CH' }],
    ['Iceland', { country: 'IS' }],
    ['Liechtenstein', { country: 'LI' }],
    ['Norway', { country: 'NO' }],
    ['an unknown location', { country: 'XX' }],
    ['Tor', { country: 'T1' }],
    ['a null country', { country: null }],
    ['a missing country', { asn: 13335 }],
    ['Åland', { country: 'AX' }],
    ['French Guiana', { country: 'GF' }],
    ['Guadeloupe', { country: 'GP' }],
    ['Saint Martin', { country: 'MF' }],
    ['Martinique', { country: 'MQ' }],
    ['Réunion', { country: 'RE' }],
    ['Mayotte', { country: 'YT' }],
    // AECI-1713: the list now lives in @aeci/shared and names the EU member states
    // itself, so an EU country is held even when Cloudflare omits isEUCountry.
    ['an EU country with no isEUCountry flag', { country: 'DE' }],
  ])('stamps %s, after the ray', async (_label, cf) => {
    const result = await run(new Response('<html></html>', { headers: HTML }), withCf(cf));

    expect(result.headers.get('Server-Timing')).toBe(`cfray;desc="${RAY}", ${GEO}`);
  });

  it.each([
    ['the US', { country: 'US' }],
    ['a non-EU country flagged false', { country: 'CA', isEUCountry: false }],
  ])('does not stamp %s', async (_label, cf) => {
    const result = await run(new Response('<html></html>', { headers: HTML }), withCf(cf));

    expect(result.headers.get('Server-Timing')).toBe(`cfray;desc="${RAY}"`);
  });

  it('stamps with no cf-ray, because the two do not depend on each other', async () => {
    const result = await run(
      new Response('<html></html>', { headers: HTML }),
      withCf({ country: 'FR', isEUCountry: '1' }, undefined, null),
    );

    expect(result.headers.get('Server-Timing')).toBe(GEO);
  });

  it('stamps the apex → www 301 too', async () => {
    const result = await run(
      new Response('rendered'),
      withCf({ country: 'GB' }, 'https://aecintegrations.com/products/acme'),
    );

    expect(result.status).toBe(301);
    expect(result.headers.get('Server-Timing')).toBe(`cfray;desc="${RAY}", ${GEO}`);
  });

  it('leaves a cached response body and headers unchanged, and varies per visitor', async () => {
    const cached = () =>
      new Response('<html>page</html>', {
        headers: { ...HTML, 'Cache-Tag': 'product:acme', 'CF-Cache-Status': 'HIT' },
      });

    const eu = await run(cached(), withCf({ country: 'DE', isEUCountry: '1' }));
    const us = await run(cached(), withCf({ country: 'US' }));

    expect(await eu.text()).toBe(await us.text());
    expect(eu.headers.get('Cache-Tag')).toBe('product:acme');
    expect(eu.headers.get('Vary')).toBeNull();
    expect(eu.headers.get('Server-Timing')).toContain(GEO);
    expect(us.headers.get('Server-Timing')).not.toContain('geo');
  });
});

// AECI-1839: one source for the cache-key query rule. `cacheKeyFor` reads the per-route
// params from `cacheKeyParamsForPath` (`app/core/route-cache-key.ts`), the same function the
// skip link's server render uses (`injectInPageHref`). The rows below pin, for each URL, the
// key and the TTL exactly as they were before that change (captured from the route table at
// 87d0432e5), so the refactor cannot move a key or flip cacheability. A `null` TTL is a route
// the edge does not cache.
type CacheTtl = NonNullable<ReturnType<typeof cacheControlForRoute>>;

const KEY_TABLE: readonly (readonly [string, string, CacheTtl | null])[] = [
  [
    '/products',
    '/products',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?page=2',
    '/products?page=2',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?page=2&sort=name',
    '/products?page=2&sort=name',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?sort=name&page=2',
    '/products?page=2&sort=name',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?view=table',
    '/products?view=table',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?view=cards&perPage=24',
    '/products?perPage=24&view=cards',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?category_id=b,a',
    '/products?category_id=a%2Cb',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?category_id=a,b&audience_id=y,x',
    '/products?audience_id=x%2Cy&category_id=a%2Cb',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?phase_id=p2,p1&trade_id=t2,t1',
    '/products?phase_id=p1%2Cp2&trade_id=t1%2Ct2',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?category_id=a&category_id=b',
    '/products?category_id=a&category_id=b',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?page=',
    '/products?page=',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?page=1&page=2',
    '/products?page=1&page=2',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?q=a%20b&page=3',
    '/products?page=3',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?sort=name%20desc',
    '/products?sort=name+desc',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?unknown=1&page=2',
    '/products?page=2',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?utm_source=x&utm_campaign=y&page=2',
    '/products?page=2',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products?fbclid=1&gclid=2&n=7',
    '/products',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  ['/products/', '/products/', null],
  ['/products/?page=2', '/products/', null],
  ['/Products?page=2', '/Products', null],
  ['/en-US/products?page=2', '/en-US/products', null],
  [
    '/products/egnyte',
    '/products/egnyte',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products/egnyte?page=2&utm_source=x',
    '/products/egnyte',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  ['/products/egnyte/', '/products/egnyte/', null],
  [
    '/products/revit/integrations/procore',
    '/products/revit/integrations/procore',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products/revit/integrations/procore?view=basic',
    '/products/revit/integrations/procore?view=basic',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products/revit/integrations/procore?view=basic&utm_source=x&fbclid=1',
    '/products/revit/integrations/procore?view=basic',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products/revit/integrations/procore?other_version=R2024,SP1&context_version=2025&view=detailed',
    '/products/revit/integrations/procore?context_version=2025&other_version=R2024%2CSP1&view=detailed',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/products/revit/integrations/procore?page=2',
    '/products/revit/integrations/procore',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  ['/products/revit/integrations/procore/', '/products/revit/integrations/procore/', null],
  [
    '/vendors/autodesk',
    '/vendors/autodesk',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/vendors/autodesk?page=2&utm_source=x',
    '/vendors/autodesk',
    { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  ['/vendors', '/vendors', null],
  [
    '/categories',
    '/categories',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/categories?page=2&sort=name',
    '/categories?page=2&sort=name',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/categories/bim?page=2&category_id=b,a&view=table',
    '/categories/bim?category_id=a%2Cb&page=2&view=table',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/audiences/architects?audience_id=z,y',
    '/audiences/architects?audience_id=y%2Cz',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/phases/design?phase_id=b,a&n=1',
    '/phases/design?phase_id=a%2Cb',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  [
    '/trades/electrical?trade_id=b,a&page=3',
    '/trades/electrical?page=3&trade_id=a%2Cb',
    { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  ['/trades', '/trades', { edge: 300, browser: 0, staleWhileRevalidate: 60, staleIfError: 86400 }],
  ['/docs', '/docs', { edge: 86400, browser: 3600 }],
  ['/docs?x=1', '/docs', { edge: 86400, browser: 3600 }],
  ['/docs/vendors', '/docs/vendors', { edge: 86400, browser: 3600 }],
  [
    '/docs/reviewers/requests-and-corrections?utm_source=x',
    '/docs/reviewers/requests-and-corrections',
    { edge: 86400, browser: 3600 },
  ],
  ['/legal/terms', '/legal/terms', { edge: 86400, browser: 3600 }],
  ['/legal/terms?probe=1', '/legal/terms', { edge: 86400, browser: 3600 }],
  ['/legal', '/legal', { edge: 86400, browser: 3600 }],
  ['/about?utm_source=x', '/about', { edge: 86400, browser: 3600 }],
  ['/updates?n=5', '/updates', { edge: 86400, browser: 3600 }],
  ['/roadmap', '/roadmap', { edge: 86400, browser: 3600 }],
  ['/methodology?x=1', '/methodology', { edge: 86400, browser: 3600 }],
  ['/vendor-program?vendor=acme', '/vendor-program', { edge: 86400, browser: 3600 }],
  [
    '/vendor-program/list-your-product?utm_source=x',
    '/vendor-program/list-your-product',
    { edge: 86400, browser: 3600 },
  ],
  ['/', '/', { edge: 900, browser: 300, staleWhileRevalidate: 60, staleIfError: 86400 }],
  [
    '/?utm_source=x',
    '/',
    { edge: 900, browser: 300, staleWhileRevalidate: 60, staleIfError: 86400 },
  ],
  ['/search', '/search', null],
  ['/search?q=x', '/search', null],
  ['/search?q=x&page=2&utm_source=y', '/search', null],
  ['/admin', '/admin', null],
  ['/admin/claims?status=open', '/admin/claims', null],
  ['/admin/claims/abc?tab=1', '/admin/claims/abc', null],
  ['/vendor', '/vendor', null],
  ['/vendor/acme?tab=integrations', '/vendor/acme', null],
  ['/auth/callback?code=1&state=2', '/auth/callback', null],
  ['/auth/login?next=/x', '/auth/login', null],
  ['/account?tab=1', '/account', null],
  ['/account/security', '/account/security', null],
  ['/welcome', '/welcome', null],
  ['/welcome?x=1', '/welcome', null],
  ['/api/products?page=2', '/api/products', null],
  ['/api/health', '/api/health', null],
  ['/unsubscribe/abc123?n=1', '/unsubscribe/abc123', null],
  ['/unsubscribe?token=abc', '/unsubscribe', null],
  // AECI-1848 — the email token pages are never cached, so the skip link keeps the token.
  ['/unsubscribe?token=abc&utm_source=email', '/unsubscribe', null],
  ['/claims/confirm?token=abc&utm_source=email', '/claims/confirm', null],
  // AECI-2428 — the claim offer page carries an offer's token the same way.
  ['/claims/offer?token=abc&utm_source=email', '/claims/offer', null],
  ['/notifications/mute?token=abc&utm_source=email', '/notifications/mute', null],
  ['/claims?token=abc', '/claims', null],
  ['/claim/abc?utm_source=x', '/claim/abc', null],
  ['/contact?utm_source=x', '/contact', null],
  ['/totally-unknown', '/totally-unknown', null],
  ['/totally-unknown?page=2&sort=name', '/totally-unknown', null],
  ['/administrator', '/administrator', null],
  ['/administrator?x=1', '/administrator', null],
  ['/authors', '/authors', null],
  ['/authors?page=2', '/authors', null],
  ['/searching', '/searching', null],
  ['/searching?q=x', '/searching', null],
  ['/vendors-program', '/vendors-program', null],
  ['/vendors-program?x=1', '/vendors-program', null],
  ['/accounts', '/accounts', null],
  ['/welcomes', '/welcomes', null],
  ['/productsx?page=2', '/productsx', null],
  ['/products-x/y?page=2', '/products-x/y', null],
  ['/docsx', '/docsx', null],
  ['/legalx?x=1', '/legalx', null],
  ['/categoriesx?page=2', '/categoriesx', null],
  ['/PRODUCTS?page=2', '/PRODUCTS', null],
  ['/Admin/claims?x=1', '/Admin/claims', null],
  ['/Search?q=x', '/Search', null],
];

describe('cacheKeyFor and cacheControlForRoute are pinned per URL (AECI-1839)', () => {
  it.each(KEY_TABLE)('%s', (url, expectedKey, expectedTtl) => {
    const u = new URL(url, ORIGIN);
    expect(cacheKeyFor(u)).toBe(expectedKey);
    expect(cacheControlForRoute(u)).toEqual(expectedTtl);
  });

  it('covers at least 60 URLs', () => {
    expect(KEY_TABLE.length).toBeGreaterThanOrEqual(60);
  });
});

describe('skip link server href matches the cache key (AECI-1839)', () => {
  const queryOf = (s: string): string => (s.includes('?') ? s.slice(s.indexOf('?')) : '');

  it.each(KEY_TABLE)('%s', (url, expectedKey, expectedTtl) => {
    const u = new URL(url, ORIGIN);
    const href = inPageHref(`${u.pathname}${u.search}`, 'main', false);
    const hrefQuery = queryOf(href.replace(/#main$/, ''));
    if (expectedTtl === null && isNeverCacheablePath(stripLocalePrefix(u.pathname).path)) {
      // Never cached: the whole query survives, untouched.
      expect(hrefQuery).toBe(u.search);
    } else {
      // A cached route: exactly the key's query, so every request that shares the cache
      // entry renders the same href. An uncached route outside the never-cached list fails
      // closed to no query, which is also what the key carries.
      expect(hrefQuery).toBe(queryOf(expectedKey));
    }
  });
});
