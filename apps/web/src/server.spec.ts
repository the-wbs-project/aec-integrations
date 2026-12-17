import {
  PAGE_VIEW_CF_HEADERS,
  PAGE_VIEW_RAW_HEADERS,
  PAGE_VIEW_WRITER_HEADER,
  VersionResponseSchema,
  decodeCfRaw,
  encodeCfRaw,
} from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRequestContext } from './server/request-context';

import { ACCESSIBILITY_STATEMENT_PUBLISHED } from './app/accessibility/accessibility-published';
import type { LegalUpcomingEntry } from './app/legal/legal-manifest';
import type { LegalNotice } from './app/legal/legal-notices';
import {
  DEFAULT_LOCALE,
  LOCALES,
  NOT_FOUND_TTL,
  RENDER_FAILURE_RETRY_AFTER_S,
  VISITOR_STATE_COOKIES,
  applyCfContextHeaders,
  buildCacheControl,
  cacheControlForRoute,
  capTtlAtLegalEffectiveMoment,
  capTtlAtLegalNoticeBoundary,
  cacheGateway,
  LEGAL_UNCERTAIN_TTL,
  legalPageTtl,
  createApp,
  isOAuthWellKnownPath,
  neverEdgeCachedApi,
  hasSessionCookie,
  isAdminPath,
  isVendorPath,
  isCacheableRoute,
  isNeverCacheablePath,
  isPreviewPath,
  isAccountPath,
  isReviewPath,
  stripLocalePrefix,
  stripVisitorStateCookies,
  TAG_OVERFLOW_TTL,
  TIER_B_LOG_INTERVAL_MS,
  rendererNullResponse,
  resetTierBLogSampling,
  tagOverflowTtl,
  type Bindings,
  type SsrRenderer,
} from './server-runtime';
import {
  CONTENT_SECURITY_POLICY,
  CROSS_ORIGIN_OPENER_POLICY,
  PERMISSIONS_POLICY,
  REFERRER_POLICY,
} from './server/seo-headers';

// ─── Test fixtures ─────────────────────────────────────────────────────────

function recordingApiBinding(response?: Response): {
  binding: { API: Fetcher; ASSETS: Fetcher };
  calls: Request[];
} {
  const calls: Request[] = [];
  const fetcher = {
    fetch: vi.fn(async (input: Request) => {
      calls.push(input);
      return (
        response ??
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
    }),
  } as unknown as Fetcher;
  return {
    binding: { API: fetcher, ASSETS: {} as Fetcher },
    calls,
  };
}

function fakeExecutionContext(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
    props: {},
    exports: {},
  } as unknown as ExecutionContext;
}

/**
 * SSR renderer stub that echoes the inbound request's `Cookie` header into
 * the response body. Lets us assert that the cookies the renderer *saw* match
 * what the cookie-stripping middleware intended.
 */
function cookieEchoRenderer(): SsrRenderer {
  return async (req) => {
    const cookie = req.headers.get('cookie') ?? '<none>';
    return new Response(`cookie:${cookie}`, {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    });
  };
}

function fixedRenderer(response: Response): SsrRenderer {
  return async () => response.clone();
}

/** A rendered HTML page, the only response shape the gateway records (AECI-1297). */
function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

/**
 * Run a request through the gateway entrypoint, which writes the `page_views`
 * arrival (AECI-1297), with its `ctx.exports.Renderer` loopback stubbed to `app`.
 * The gateway hands `Renderer` the original request, so `request.cf` set on it in
 * a test reaches both the render and the arrival write, as in production.
 */
function viaGateway(
  app: ReturnType<typeof createApp>,
  request: Request,
  env: Bindings,
  ctx: ExecutionContext = fakeExecutionContext(),
): Promise<Response> {
  const gatewayCtx = {
    ...ctx,
    exports: { Renderer: { fetch: async (req: Request) => app.fetch(req, env, ctx) } },
  } as unknown as ExecutionContext;
  return cacheGateway.fetch(request, env, gatewayCtx);
}

// ─── Pure helper unit tests ────────────────────────────────────────────────

/**
 * Runs a test with only `Date` faked to a quiet instant: no legal effective moment and no
 * notice boundary falls within a day of it. The cacheable branch caps every TTL at the next
 * real legal moment (`LEGAL_UPCOMING`), so a test that asserts a route's full TTL on the real
 * clock fails in the window before each moment (AECI-2479).
 */
async function onQuietClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 14, 12) });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}
describe('LOCALES', () => {
  it('matches angular.json i18n.locales for Phase 1 (en-US only)', () => {
    expect(LOCALES).toEqual([{ locale: 'en-US', prefix: '', dir: 'ltr' }]);
    expect(DEFAULT_LOCALE).toBe('en-US');
  });
});

describe('stripLocalePrefix', () => {
  it('returns the default locale and pathname unchanged when no prefix matches', () => {
    expect(stripLocalePrefix('/products/procore')).toEqual({
      locale: DEFAULT_LOCALE,
      path: '/products/procore',
    });
  });

  it('preserves the root path', () => {
    expect(stripLocalePrefix('/')).toEqual({
      locale: DEFAULT_LOCALE,
      path: '/',
    });
  });
});

describe('stripVisitorStateCookies', () => {
  it('returns the original request when no cookie header is present', () => {
    const req = new Request('https://x/', {});
    expect(stripVisitorStateCookies(req)).toBe(req);
  });

  it('returns the original request when no visitor-state cookies are present', () => {
    const req = new Request('https://x/', {
      headers: { cookie: 'sb-access-token=abc; csrf=xyz' },
    });
    expect(stripVisitorStateCookies(req)).toBe(req);
  });

  it('is a no-op in Stage 1 — VISITOR_STATE_COOKIES is empty (AECI-226 removed `theme`)', () => {
    // `theme` was the only visitor-state cookie; it was removed with the dark
    // theme. With an empty list nothing is stripped — arbitrary prefs and auth
    // cookies alike pass through. The mechanism is retained (see the next test).
    expect(VISITOR_STATE_COOKIES).toEqual([]);
    const req = new Request('https://x/', {
      headers: { cookie: 'sb-access-token=abc; ui-pref=compact; csrf=xyz' },
    });
    expect(stripVisitorStateCookies(req)).toBe(req);
  });

  it('strips every cookie listed in VISITOR_STATE_COOKIES (extends automatically)', () => {
    // Defensive: if a future change repopulates the list (e.g. the Stage 2
    // vendor-portal theme), the strip behavior must extend automatically.
    // Builds a synthetic cookie header from the list; with it empty this is the
    // pass-through (no-op) case.
    const cookieHeader = [
      'session=keep-me',
      ...VISITOR_STATE_COOKIES.map((name) => `${name}=v`),
    ].join('; ');
    const req = new Request('https://x/', { headers: { cookie: cookieHeader } });
    const stripped = stripVisitorStateCookies(req);
    expect(stripped.headers.get('cookie')).toBe('session=keep-me');
  });
});

describe('isPreviewPath', () => {
  it('matches /preview and /preview/* paths', () => {
    expect(isPreviewPath('/preview')).toBe(true);
    expect(isPreviewPath('/preview/vendor-detail')).toBe(true);
    expect(isPreviewPath('/preview/anything/deeper')).toBe(true);
  });

  it('does not match unrelated paths or sibling segments', () => {
    expect(isPreviewPath('/')).toBe(false);
    expect(isPreviewPath('/previews')).toBe(false);
    expect(isPreviewPath('/products/preview')).toBe(false);
    expect(isPreviewPath('/preview-something')).toBe(false);
  });
});

describe('cacheControlForRoute', () => {
  // WC-3 (AECI-317) — data-backed detail + index/browse routes carry the stale
  // resilience directives; static (`/about`, `/legal`) do not.
  const R = { staleWhileRevalidate: 60, staleIfError: 86_400 };
  it.each([
    ['/', { edge: 900, browser: 300, ...R }],
    ['/about', { edge: 86_400, browser: 3_600 }],
    // Static content pages share the /about TTL. /roadmap is noindex but still
    // cacheable — indexability and cacheability are independent.
    ['/updates', { edge: 86_400, browser: 3_600 }],
    ['/roadmap', { edge: 86_400, browser: 3_600 }],
    // AECI-804 — /methodology is static + indexable, on the same TTL and with
    // the same deliberate absence of the resilience pair.
    ['/methodology', { edge: 86_400, browser: 3_600 }],
    // AECI-1283 — the vendor landing page takes the /about TTL exactly.
    ['/vendor-program', { edge: 86_400, browser: 3_600 }],
    // AECI-1474 — the listing request page under it, the same TTL.
    ['/vendor-program/list-your-product', { edge: 86_400, browser: 3_600 }],
    ['/legal/privacy', { edge: 86_400, browser: 3_600 }],
    // AECI-1104, AECI-1248 — the product docs are static build-inlined content:
    // the bare `/docs` home, a section index and an article share one TTL.
    ['/docs', { edge: 86_400, browser: 3_600 }],
    ['/docs/reviewers', { edge: 86_400, browser: 3_600 }],
    ['/docs/vendors/your-seat', { edge: 86_400, browser: 3_600 }],
    ['/products/procore', { edge: 900, browser: 0, ...R }],
    ['/vendors/autodesk', { edge: 900, browser: 0, ...R }],
    // AECI-294 — the product-PAIR page is a detail-class route (900/0).
    ['/products/procore/integrations/revit', { edge: 900, browser: 0, ...R }],
    // CACHE_STRATEGY.md §4 — index pages AND taxonomy browse pages (category /
    // audience / phase / trade) are 5 min edge / 0 browser. (AECI-61 corrected
    // the taxonomy rows from a stale 30 min edge.) `...R` is the WC-3 resilience
    // pair, which spreads into every data-backed index/browse row.
    ['/products', { edge: 300, browser: 0, ...R }],
    ['/categories', { edge: 300, browser: 0, ...R }],
    ['/categories/design', { edge: 300, browser: 0, ...R }],
    ['/audiences/structural', { edge: 300, browser: 0, ...R }],
    ['/phases/preconstruction', { edge: 300, browser: 0, ...R }],
    ['/trades', { edge: 300, browser: 0, ...R }],
    ['/trades/electrical', { edge: 300, browser: 0, ...R }],
  ])('returns the §9.2 TTL for %s', (path, expected) => {
    expect(cacheControlForRoute(new URL(`https://x${path}`))).toEqual(expected);
  });

  // AECI-1673 / AECI-1687 — the accessibility statement takes the static-page TTL
  // only once published. While hidden the path 404s, and a 404 must not be cached
  // on the 24h static TTL (it would outlive the publish by a day).
  it('gives /accessibility the static-page TTL only when published', () => {
    expect(cacheControlForRoute(new URL('https://x/accessibility'))).toEqual(
      ACCESSIBILITY_STATEMENT_PUBLISHED ? { edge: 86_400, browser: 3_600 } : null,
    );
  });

  it.each([
    '/api/health',
    '/auth/login',
    '/account',
    '/account/settings',
    // AECI-2218 — My stack is a reader's private list.
    '/account/stack',
    // AECI-1296 — the onboarding form renders the user's own answers.
    '/welcome',
    // AECI-203 — the admin surface is non-cacheable (fail-closed classifier).
    // AECI-576 / ADMIN_PANEL_SPEC §9.2 keeps that true for the console screens:
    // every `/admin/*` route must stay absent from ROUTE_CACHE_PATTERNS, because
    // a cached admin response is a visitor-state leak.
    '/admin',
    '/admin/reviews',
    '/admin/overview',
    // AECI-692 — the user surface renders names, email addresses and ban state.
    // If any /admin route were ever cacheable this is the one that would hurt
    // most, so it is pinned here alongside the others.
    '/admin/users',
    '/search',
    '/does-not-exist',
    '/products/procore/extra',
    // AECI-121 — `/disciplines/*` is no longer in the SSR cache matrix; it 301-
    // redirects to `/audiences/*` and the redirect handler sets its own headers.
    '/disciplines/structural',
    // AECI-165 — the `/vendors` and `/integrations` INDEX pages were removed; they
    // 301-redirect to `/products` (the redirect handler sets its own headers), so
    // the bare index paths are no longer in the SSR cache matrix. The `:slug`
    // DETAIL paths remain cacheable (asserted above).
    '/vendors',
    '/integrations',
    // AECI-294 — `/integrations/:id` now 301-redirects to the pair page (the
    // redirect handler sets its own headers), so it's out of the SSR cache matrix.
    '/integrations/abc-123',
  ])('returns null (non-cacheable) for %s', (path) => {
    expect(cacheControlForRoute(new URL(`https://x${path}`))).toBeNull();
  });
});

describe('isCacheableRoute', () => {
  it('returns true for cacheable routes', () => {
    expect(isCacheableRoute(new URL('https://x/'))).toBe(true);
    expect(isCacheableRoute(new URL('https://x/products/foo'))).toBe(true);
  });

  it('returns false for non-cacheable routes', () => {
    expect(isCacheableRoute(new URL('https://x/account/settings'))).toBe(false);
    expect(isCacheableRoute(new URL('https://x/api/health'))).toBe(false);
  });

  // ADMIN_PANEL_SPEC.md §9.2 (AECI-574). The operator console renders one
  // admin's view of the site; the edge cache is keyed by URL, so a single
  // cacheable /admin response would serve that view to the next visitor. The
  // panel spec makes "absent from ROUTE_CACHE_PATTERNS" a standing requirement,
  // and this is where that requirement is enforced in code rather than in prose.
  it('never caches /admin/* — an admin response at the edge is a visitor-state leak', () => {
    expect(isCacheableRoute(new URL('https://x/admin'))).toBe(false);
    expect(isCacheableRoute(new URL('https://x/admin/overview'))).toBe(false);
    expect(isCacheableRoute(new URL('https://x/admin/traffic'))).toBe(false);
    expect(isCacheableRoute(new URL('https://x/admin/reviews'))).toBe(false);
    expect(isCacheableRoute(new URL('https://x/admin/users'))).toBe(false);
    expect(
      isCacheableRoute(new URL('https://x/admin/users/00000000-0000-4000-8000-000000000700')),
    ).toBe(false);
    // Including under a locale prefix, since matching strips it first.
    expect(isCacheableRoute(new URL('https://x/en-US/admin/overview'))).toBe(false);
  });
});

// Cache-key normalization (utm strip / per-route allowlist / canonical order)
// moved out with the manual `caches.default` pipeline (WC-3 / AECI-317); WC-4
// (AECI-318) restored it via the gateway entrypoint (`cacheGateway` →
// `cacheKeyFor`), whose unit tests now live in `cache-key-url.spec.ts`.
// Front-of-Worker HIT/MISS is verified on a deployed tier (staging) via
// `Cf-Cache-Status` (WC-9), not miniflare.
// (AECI-544 `trade_id` cache-key coverage moved with it — see
// `cache-key-url.spec.ts`.)

describe('capTtlAtLegalNoticeBoundary (AECI-1592)', () => {
  const STATIC_TTL = { edge: 86_400, browser: 3_600 };
  const notice: LegalNotice = {
    slug: 'privacy',
    title: 'Privacy Policy',
    version: '1.2',
    effectiveDate: '2027-03-31',
    effectiveDateLabel: 'March 31, 2027',
    summary: 'We change how long we keep visit records.',
  };
  const opens = Date.UTC(2027, 2, 1);
  const closes = Date.UTC(2027, 3, 1);
  const MINUTE = 60_000;

  it('caps edge and browser on the near side of the opening boundary', () => {
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, opens - 10 * MINUTE, [notice])).toEqual({
      edge: 600,
      browser: 600,
    });
  });

  it('caps only the edge when the boundary is past the browser TTL', () => {
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, opens - 120 * MINUTE, [notice])).toEqual({
      edge: 7_200,
      browser: 3_600,
    });
  });

  it('leaves the TTL alone just after opening, because the next boundary is 31 days off', () => {
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, opens, [notice])).toBe(STATIC_TTL);
  });

  it('caps on the near side of the closing boundary', () => {
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, closes - 10 * MINUTE, [notice])).toEqual({
      edge: 600,
      browser: 600,
    });
  });

  it('leaves the TTL alone once the window has closed', () => {
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, closes, [notice])).toBe(STATIC_TTL);
  });

  it('leaves the TTL alone when the boundary is past the whole TTL', () => {
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, opens - 86_400_000, [notice])).toBe(STATIC_TTL);
  });

  it('keeps the other directives and a browser TTL of 0', () => {
    const ttl = { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86_400 };
    expect(capTtlAtLegalNoticeBoundary(ttl, opens - MINUTE, [notice])).toEqual({
      ...ttl,
      edge: 60,
    });
  });

  it('never returns a TTL of 0 in the last second', () => {
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, opens - 1, [notice]).edge).toBe(1);
  });

  it('leaves the TTL alone with no notices', () => {
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, opens, [])).toBe(STATIC_TTL);
  });

  // AECI-1870: the in-force notice opens at 00:00 UTC of its day and closes 14 days on.
  it('caps at both boundaries of an in-force notice', () => {
    const inForce: LegalNotice = {
      kind: 'in-force',
      effectiveDate: '2027-01-15',
      effectiveDateLabel: 'January 15, 2027',
      documents: [{ slug: 'terms', version: '1.2' }],
    };
    const start = Date.UTC(2027, 0, 15);
    const end = Date.UTC(2027, 0, 29);
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, start - 10 * MINUTE, [inForce]).edge).toBe(600);
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, end - 10 * MINUTE, [inForce]).edge).toBe(600);
    expect(capTtlAtLegalNoticeBoundary(STATIC_TTL, end, [inForce])).toBe(STATIC_TTL);
  });
});

// AECI-1689: an upcoming version becomes current at 12:00 UTC of its day, with no
// write and no deploy, so a cached `/legal/*` page must expire at that moment.
// Miniflare does not emulate the front cache, so the TTL is pinned here.
describe('legal effective-moment TTL (AECI-1689)', () => {
  const STATIC_TTL = { edge: 86_400, browser: 3_600 };
  const entry: LegalUpcomingEntry = {
    slug: 'vendor-terms',
    version: '1.4',
    effectiveOn: '2027-03-31',
  };
  const moment = Date.UTC(2027, 2, 31, 12);
  const MINUTE = 60_000;

  it('caps edge and browser at the next moment', () => {
    expect(capTtlAtLegalEffectiveMoment(STATIC_TTL, moment - 10 * MINUTE, [entry])).toEqual({
      edge: 600,
      browser: 600,
    });
    expect(capTtlAtLegalEffectiveMoment(STATIC_TTL, moment - 1, [entry]).edge).toBe(1);
  });

  it('leaves the TTL alone at and after the moment, and with no upcoming entry', () => {
    expect(capTtlAtLegalEffectiveMoment(STATIC_TTL, moment, [entry])).toBe(STATIC_TTL);
    expect(capTtlAtLegalEffectiveMoment(STATIC_TTL, moment - 2 * 86_400_000, [entry])).toBe(
      STATIC_TTL,
    );
    expect(capTtlAtLegalEffectiveMoment(STATIC_TTL, moment - MINUTE, [])).toBe(STATIC_TTL);
  });

  // The claim box, the claim pages and the docs name legal versions too, so the cap is
  // on every cacheable page (AECI-1689 review).
  it.each([
    '/legal/vendor-terms',
    '/vendor-program/list-your-product',
    '/vendor-program',
    '/docs/vendors/plans',
    '/about',
  ])('caps %s at the next moment', (path) => {
    expect(legalPageTtl(STATIC_TTL, path, moment - MINUTE, false, [entry], [])).toEqual({
      edge: 60,
      browser: 60,
    });
  });

  it('only a /legal/* page takes the uncertain TTL', () => {
    expect(legalPageTtl(STATIC_TTL, '/about', moment + MINUTE, true, [entry], [])).toBe(STATIC_TTL);
  });

  it("the cacheable branch keeps /vendor-program/list-your-product on its route TTL with today's empty manifest", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(moment - 10 * MINUTE);
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<html></html>')) });
      const res = await app.fetch(
        new Request('https://www.aecintegrations.com/vendor-program/list-your-product'),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );
      // The real manifest is empty today, so the real TTL is the route's.
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600, s-maxage=86400');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed in-force read caches the page for a minute at the edge and never in the browser', () => {
    expect(LEGAL_UNCERTAIN_TTL).toEqual({ edge: 60, browser: 0 });
    expect(legalPageTtl(STATIC_TTL, '/legal/vendor-terms', moment, true, [entry], [])).toEqual({
      edge: 60,
      browser: 0,
    });
    // AECI-2237: the `/legal` index shows the version in force too.
    expect(legalPageTtl(STATIC_TTL, '/legal', moment, true, [entry], [])).toEqual({
      edge: 60,
      browser: 0,
    });
  });

  it("today's data: the /legal/* TTL is the route's", () => {
    expect(legalPageTtl(STATIC_TTL, '/legal/terms', Date.UTC(2026, 10, 12), false)).toEqual(
      STATIC_TTL,
    );
  });

  it('the cacheable branch sends the uncertain TTL when the render flags it', async () => {
    const { binding } = recordingApiBinding();
    const renderer: SsrRenderer = async (_req, ctx) => {
      ctx.legalStateUncertain = true;
      return htmlResponse('<html><body>legal</body></html>');
    };
    const app = createApp({ ssrRenderer: renderer });
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/legal/vendor-terms'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=60');
    expect(res.headers.get('Cache-Tag')).toContain('route:index');
    expect(res.headers.get('Vary')).toBe('Accept-Language');
  });

  it('the cacheable branch keeps the 24 h TTL on a legal page that read fine', () =>
    onQuietClock(async () => {
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<html></html>')) });
      const res = await app.fetch(
        new Request('https://www.aecintegrations.com/legal/vendor-terms'),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600, s-maxage=86400');
    }));
});

describe('buildCacheControl', () => {
  it('formats edge and browser TTLs as a Cache-Control header value', () => {
    expect(buildCacheControl({ edge: 3600, browser: 300 })).toBe(
      'public, max-age=300, s-maxage=3600',
    );
    // AECI-62 — 404s revalidate on every navigation (max-age=0); edge still
    // holds them for 60s so a flood of 404s doesn't melt the SSR Worker.
    expect(buildCacheControl(NOT_FOUND_TTL)).toBe('public, max-age=0, s-maxage=60');
  });

  it('appends the WC-3 stale directives when the TTL opts into resilience', () => {
    expect(
      buildCacheControl({ edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86_400 }),
    ).toBe('public, max-age=0, s-maxage=900, stale-while-revalidate=60, stale-if-error=86400');
  });
});

// ─── Smoke tests: end-to-end through the Hono app ──────────────────────────

describe('createApp /api/* passthrough (AC: cookies intact to API Worker)', () => {
  it('forwards /api/* requests to env.API.fetch with cookies unchanged', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run')) });

    const req = new Request('https://www.aecintegrations.com/api/health', {
      method: 'GET',
      headers: { cookie: 'sb-access-token=abc.def.ghi; ui-pref=compact' },
    });

    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());
    expect(res.status).toBe(200);

    expect(calls).toHaveLength(1);
    const forwarded = calls[0]!;
    // Cookies pass through the /api/* path untouched — the AECI-35 contract is
    // that visitor-state cookie stripping only ever runs on the cacheable SSR
    // branch, never on the API proxy. Auth cookies obviously must survive too.
    expect(forwarded.headers.get('cookie')).toBe('sb-access-token=abc.def.ghi; ui-pref=compact');
    expect(forwarded.method).toBe('GET');
    expect(new URL(forwarded.url).pathname).toBe('/api/health');
  });

  it('forwards GET /api/version to the API Worker unchanged (AECI-74)', async () => {
    // Guards: AECI-74 contract — apps/web must serve the same /api/version
    // shape as apps/api. The existing /api/* catch-all already does this;
    // this test pins it so a future refactor (e.g., per-route handlers) can't
    // silently break the promote-to-prod workflow's version probe.
    const apiBody = JSON.stringify({
      sha: 'abc123def456',
      deployedAt: '2026-05-25T03:30:00.000Z',
      environment: 'staging',
    });
    const { binding, calls } = recordingApiBinding(
      new Response(apiBody, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'private, no-store',
        },
      }),
    );
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run')) });

    const req = new Request('https://www.aecintegrations.com/api/version');
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(apiBody);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toBe('/api/version');
  });

  it('forwards non-GET /api/* requests (cookie-bearing writes)', async () => {
    const { binding, calls } = recordingApiBinding(new Response('{}', { status: 201 }));
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run')) });

    const req = new Request('https://www.aecintegrations.com/api/reviews', {
      method: 'POST',
      headers: {
        cookie: 'sb-access-token=session',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ rating: 5 }),
    });

    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());
    expect(res.status).toBe(201);
    expect(calls[0]!.headers.get('cookie')).toBe('sb-access-token=session');
    expect(calls[0]!.method).toBe('POST');
  });
});

describe('createApp X-Robots-Tag egress block (pre-launch crawler gate)', () => {
  const htmlRenderer = (): SsrRenderer =>
    fixedRenderer(
      new Response('<!doctype html><title>x</title>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );

  it('stamps noindex,nofollow on SSR pages when ALLOW_INDEXING is unset (fail-closed)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: htmlRenderer() });

    const req = new Request('https://demo.aecintegrations.com/products/acme');
    const res = await app.fetch(
      req,
      { ...binding, ENV: 'production' } as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('bakes noindex + the SEO/CSP header set together onto a cacheable 200 — the stored payload (WC-8/AECI-322)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: htmlRenderer() });

    // A product-detail render is cacheable, so this 200 is the exact response the
    // native Workers Cache (WC-3) stores and replays on every HIT — the Worker does
    // NOT run on a HIT. Every egress-time SEO/robots header must therefore already be
    // baked onto the MISS render; assert the whole set is present together (the
    // front-of-Worker "noindex + CSP/Vary baked pre-cache" guarantee, AECI-322 AC).
    const req = new Request('https://demo.aecintegrations.com/products/acme');
    const res = await app.fetch(
      req,
      { ...binding, ENV: 'production' } as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('public'); // cacheable ⇒ the platform stores it
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(res.headers.get('Vary')).toBe('Accept-Language');
  });

  it('does NOT stamp when ALLOW_INDEXING is "true" (post-launch indexable env)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: htmlRenderer() });

    const req = new Request('https://www.aecintegrations.com/products/acme');
    const res = await app.fetch(
      req,
      { ...binding, ENV: 'production', ALLOW_INDEXING: 'true' } as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.headers.get('X-Robots-Tag')).toBeNull();
  });

  it.each(['/docs/vendors/overview', '/docs/vendors/plans', '/docs/vendors'])(
    'leaves the vendor guide page %s indexable where ALLOW_INDEXING is "true" (AECI-1253)',
    async (path) => {
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: htmlRenderer() });

      const res = await app.fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        { ...binding, ENV: 'production', ALLOW_INDEXING: 'true' } as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toContain('public');
      expect(res.headers.get('X-Robots-Tag')).toBeNull();
    },
  );

  it('still stamps the vendor guide where ALLOW_INDEXING is not "true" (demo, staging)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: htmlRenderer() });

    const res = await app.fetch(
      new Request('https://demo.aecintegrations.com/docs/vendors/overview'),
      { ...binding, ENV: 'demo' } as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it.each(['/docs', '/docs/reviewers', '/docs/reviewers/requests-and-corrections'])(
    'leaves %s indexable and cacheable where ALLOW_INDEXING is "true" (AECI-1248)',
    async (path) => {
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: htmlRenderer() });

      const res = await app.fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        { ...binding, ENV: 'production', ALLOW_INDEXING: 'true' } as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toContain('public');
      expect(res.headers.get('Cache-Tag')).toContain('route:index');
      expect(res.headers.get('X-Robots-Tag')).toBeNull();
    },
  );

  it.each(['/legal/terms/v1.0', '/legal/privacy/v1.0'])(
    'stamps the archived legal version %s even where ALLOW_INDEXING is "true" (AECI-1361)',
    async (path) => {
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: htmlRenderer() });

      const res = await app.fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        { ...binding, ENV: 'production', ALLOW_INDEXING: 'true' } as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
      // Same cache rules as the current version.
      expect(res.headers.get('Cache-Tag')).toContain('route:index');
    },
  );

  it.each(['/legal/terms', '/legal/vendor-terms'])(
    'leaves the current legal page %s indexable where ALLOW_INDEXING is "true" (AECI-1361)',
    async (path) => {
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: htmlRenderer() });

      const res = await app.fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        { ...binding, ENV: 'production', ALLOW_INDEXING: 'true' } as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.headers.get('X-Robots-Tag')).toBeNull();
    },
  );

  it('stamps redirects too (301 → /products) so removed URLs drop from the index', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: htmlRenderer() });

    const req = new Request('https://demo.aecintegrations.com/vendors');
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(301);
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('does NOT stamp /api/* passthrough (raw proxy; JSON is never indexable)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: htmlRenderer() });

    const req = new Request('https://demo.aecintegrations.com/api/health');
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.headers.get('X-Robots-Tag')).toBeNull();
  });

  it('serves a crawl-allowed, sitemap-less robots.txt when blocked, sitemap when indexable', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: htmlRenderer() });

    const blocked = await app.fetch(
      new Request('https://demo.aecintegrations.com/robots.txt'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    const blockedBody = await blocked.text();
    // Crawling stays permitted (so the noindex header is seen); no Disallow:/,
    // and the sitemap is withheld. The header is the authoritative block.
    expect(blockedBody).toContain('Allow: /');
    expect(blockedBody).not.toContain('Disallow: /');
    expect(blockedBody).not.toContain('Sitemap:');
    // The robots.txt body itself also carries the header.
    expect(blocked.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');

    const allowed = await app.fetch(
      new Request('https://www.aecintegrations.com/robots.txt'),
      { ...binding, ALLOW_INDEXING: 'true' } as unknown as Bindings,
      fakeExecutionContext(),
    );
    const allowedBody = await allowed.text();
    expect(allowedBody).toContain('Allow: /');
    expect(allowedBody).toContain('Sitemap: https://www.aecintegrations.com/sitemap.xml');
    expect(allowed.headers.get('X-Robots-Tag')).toBeNull();
  });
});

describe('createApp GET /_version (AECI-92: SSR Worker’s OWN SHA, not proxied)', () => {
  it('returns the SSR Worker’s build metadata from env without calling the API binding', async () => {
    // Guards AECI-92: /_version must be served by the SSR Worker itself so CI
    // can verify the SSR bundle is current independently of the proxied
    // /api/version (which only ever reports the API Worker's SHA). If a future
    // refactor accidentally proxies this path, `calls` would be non-empty and
    // the gate would go back to validating only the API Worker.
    const { binding, calls } = recordingApiBinding();
    const env = {
      ...binding,
      ENV: 'staging',
      COMMIT_SHA: 'ssr123abc456',
      DEPLOYED_AT: '2026-06-02T03:30:00.000Z',
    };
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run')) });

    const req = new Request('https://www.aecintegrations.com/_version');
    const res = await app.fetch(req, env as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    // private, no-store so a stale value never lies about what's deployed and
    // the response is never pinned at the edge.
    expect(res.headers.get('cache-control')).toBe('private, no-store');

    const body = await res.json();
    expect(VersionResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      sha: 'ssr123abc456',
      deployedAt: '2026-06-02T03:30:00.000Z',
      environment: 'staging',
    });

    // Served by SSR, NOT proxied to the API Worker.
    expect(calls).toHaveLength(0);
  });

  it('falls back to sentinels when COMMIT_SHA/DEPLOYED_AT/ENV are unset', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run')) });

    const req = new Request('https://www.aecintegrations.com/_version');
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      sha: 'unknown',
      deployedAt: '1970-01-01T00:00:00.000Z',
      environment: 'development',
    });
    expect(calls).toHaveLength(0);
  });
});

describe('createApp cookie-stripping on cacheable routes (AC: §9.1a)', () => {
  it('applies the visitor-state cookie-strip before SSR on the cacheable branch (§9.1a)', async () => {
    // The cacheable branch strips VISITOR_STATE_COOKIES before SSR so a
    // per-visitor cookie can't poison the URL-keyed edge cache. The list is
    // empty in Stage 1 (AECI-226 removed `theme`), so this is currently a
    // pass-through; the expectation is driven off stripVisitorStateCookies so
    // the test stays correct if a name is re-added (e.g. the Stage 2 vendor
    // portal). The renderer echoes back the cookie header SSR saw.
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: cookieEchoRenderer() });

    const cookie = 'ui-pref=compact; sb-access-token=abc';
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/', { headers: { cookie } }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const seen = await res.text();
    const expected =
      stripVisitorStateCookies(new Request('https://x/', { headers: { cookie } })).headers.get(
        'cookie',
      ) ?? '';
    expect(seen).toContain(expected);
    expect(seen).toContain('sb-access-token=abc');
  });

  it('sets Cache-Control + the SEO/security header set on the cacheable branch (AECI-89)', () =>
    onQuietClock(async () => {
      const { binding } = recordingApiBinding();
      const app = createApp({
        ssrRenderer: fixedRenderer(
          new Response('<html>home</html>', {
            status: 200,
            headers: {
              'content-type': 'text/html',
              vary: 'Cookie', // upstream tries to set a forbidden Vary — middleware must strip it
            },
          }),
        ),
      });

      const res = await app.fetch(
        new Request('https://www.aecintegrations.com/'),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.status).toBe(200);
      // WC-3 (AECI-317) — home is an index-class route, so the TTL opts into the
      // `stale-while-revalidate` / `stale-if-error` resilience directives.
      expect(res.headers.get('cache-control')).toBe(
        'public, max-age=300, s-maxage=900, stale-while-revalidate=60, stale-if-error=86400',
      );

      // AC #1: the three headers are present on a representative cacheable route.
      const vary = res.headers.get('vary') ?? '';
      expect(vary).toBe('Accept-Language');
      expect(res.headers.get('link')).toContain('</sitemap.xml>; rel=sitemap');
      expect(res.headers.get('content-security-policy')).toContain(
        "script-src 'self' 'unsafe-inline'",
      );

      // AC #2: the forbidden Vary values are never emitted (delete-then-set).
      expect(vary).not.toMatch(/cookie/i);
      expect(vary).not.toMatch(/user-agent/i);
    }));
});

describe('createApp Cache-Tag header (AECI-56, CACHE_STRATEGY.md §2–3)', () => {
  function appReturningOk(): ReturnType<typeof createApp> {
    return createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>x</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    });
  }

  it.each([
    ['/', 'route:index,index:home,taxonomy'],
    ['/products', 'route:index,index:products'],
    ['/products/procore', 'route:detail,product:procore'],
    ['/vendors/autodesk', 'route:detail,vendor:autodesk'],
    // AECI-294 — the pair page: orientation-independent `pair:` tag + both products.
    [
      '/products/procore/integrations/revit',
      'route:detail,pair:procore__revit,product:procore,product:revit',
    ],
    ['/categories', 'route:index,index:categories,taxonomy'],
    ['/categories/structural', 'route:browse,category:structural'],
    ['/audiences/architecture', 'route:browse,audience:architecture'],
    ['/phases/preconstruction', 'route:browse,phase:preconstruction'],
    ['/trades', 'route:index,index:trades,taxonomy'],
    ['/trades/electrical', 'route:browse,trade:electrical'],
  ])('cacheable path %s emits Cache-Tag=%s', async (path, expected) => {
    const { binding } = recordingApiBinding();
    const res = await appReturningOk().fetch(
      new Request(`https://www.aecintegrations.com${path}`),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-tag')).toBe(expected);
  });

  it('emits filter-independent Cache-Tags on a filtered listing/browse URL (AECI-143)', async () => {
    // Filters are query params; `cacheTagInputsForPath` is path-only, so a
    // filtered URL depends on the same entity set as the unfiltered one — no new
    // tag namespace is introduced by the facet sidebar.
    const { binding } = recordingApiBinding();
    const cases: [string, string][] = [
      ['/products?category=bim', 'route:index,index:products'],
      ['/categories/structural?audience=contractors', 'route:browse,category:structural'],
    ];
    for (const [path, expected] of cases) {
      const res = await appReturningOk().fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-tag')).toBe(expected);
    }
  });

  it('omits Cache-Tag for static cacheable pages with no §2 entity (/about, /legal/*)', async () => {
    const { binding } = recordingApiBinding();
    for (const path of ['/about', '/legal/privacy']) {
      const res = await appReturningOk().fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );
      expect(res.status).toBe(200);
      // Route tag still set; entity-specific tag absent.
      expect(res.headers.get('cache-tag')).toBe('route:index');
    }
  });

  it('does not write Cache-Tag on non-cacheable paths (/account/settings)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>account</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    });
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/account/settings'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.headers.get('cache-tag')).toBeNull();
  });

  it('writes Cache-Tag: route:404 on cacheable-route 404 responses (AECI-62)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('Not found', { status: 404 })),
    });
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/missing'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(404);
    // Single sentinel tag — 404s have no entity identity, just the absence
    // class. Bulk-purge target after admin fixes a config typo, etc.
    expect(res.headers.get('cache-tag')).toBe('route:404');
  });
});

describe('createApp old filter-id links → slug 301 (AECI-2572)', () => {
  const term = (id: string, slug: string) => ({
    id,
    slug,
    name: slug,
    description: null,
    display_order: 0,
    product_count: 1,
    integration_count: 0,
  });
  const taxonomy = {
    categories: [term('c-1', 'bim')],
    audiences: [],
    phases: [],
    trades: [term('t-1', 'electrical')],
    total_products: 2,
  };

  it('301s a listing URL with id params to the slug form, without invoking SSR', async () => {
    const { binding, calls } = recordingApiBinding(
      new Response(JSON.stringify(taxonomy), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    const res = await createApp({ ssrRenderer }).fetch(
      new Request(
        'https://www.aecintegrations.com/products?trade_id=t-1&category_id=c-1&utm_source=x',
      ),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(
      'https://www.aecintegrations.com/products?category=bim&trade=electrical',
    );
    expect(res.headers.get('cache-control')).toContain('s-maxage=86400');
    // A slug change purges `taxonomy`, which must reach this cached redirect too.
    expect(res.headers.get('cache-tag')).toBe('taxonomy');
    expect(new URL(calls[0]!.url).pathname).toBe('/api/taxonomy');
    expect(ssrRenderer).not.toHaveBeenCalled();
  });

  it('answers an uncached 302 without the id params when the taxonomy read fails', async () => {
    const { binding } = recordingApiBinding(
      new Response(JSON.stringify({ error: { code: 'INTERNAL', message: 'down' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    const res = await createApp({ ssrRenderer }).fetch(
      new Request('https://www.aecintegrations.com/products?category_id=c-1&sort=name'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://www.aecintegrations.com/products?sort=name');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('cache-tag')).toBeNull();
    expect(ssrRenderer).not.toHaveBeenCalled();
  });

  it('renders normally when the URL has no id params', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    });
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products?category=bim'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(calls.some((c) => new URL(c.url).pathname === '/api/taxonomy')).toBe(false);
  });
});

describe('createApp /disciplines → /audiences 301 redirects (AECI-121)', () => {
  function appWithSpyRenderer(): { app: ReturnType<typeof createApp>; ssrRenderer: SsrRenderer } {
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    return { app: createApp({ ssrRenderer }), ssrRenderer };
  }

  it('redirects /disciplines/:slug → /audiences/:slug (301, browser-cached, edge-excluded) without invoking SSR', async () => {
    const { binding } = recordingApiBinding();
    const { app, ssrRenderer } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/disciplines/architecture'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(
      'https://www.aecintegrations.com/audiences/architecture',
    );
    // Browser-cacheable but `private` (edge-EXCLUDED, no s-maxage): the Location
    // embeds the query, but the WC-4 gateway strips the query from the shared-edge
    // key (AECI-318), so an edge entry would collapse distinct-query links onto one
    // Location. No `Cache-Tag` — nothing is edge-stored to purge.
    expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(res.headers.get('cache-tag')).toBeNull();
    // The redirect is emitted standalone — it never reaches the SSR pipeline.
    expect(ssrRenderer).not.toHaveBeenCalled();
  });

  it('redirects the bare /disciplines index → /audiences (browser-cached, no tag)', async () => {
    const { binding } = recordingApiBinding();
    const { app } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/disciplines'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://www.aecintegrations.com/audiences');
    expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(res.headers.get('cache-tag')).toBeNull();
  });

  it('preserves the query string across the redirect (edge-excluded so it is safe)', async () => {
    const { binding } = recordingApiBinding();
    const { app } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/disciplines/structural?utm_source=x'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(
      'https://www.aecintegrations.com/audiences/structural?utm_source=x',
    );
    // Query preservation is only correct because the redirect is edge-excluded
    // (`private`) — the WC-4 gateway would otherwise collapse distinct queries
    // onto one edge entry (AECI-318).
    expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
  });
});

describe('createApp /vendors + /integrations → /products 301 redirects (AECI-165)', () => {
  function appWithSpyRenderer(): { app: ReturnType<typeof createApp>; ssrRenderer: SsrRenderer } {
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    return { app: createApp({ ssrRenderer }), ssrRenderer };
  }

  it.each(['/vendors', '/integrations'])(
    'redirects the removed %s index → /products (301, edge-cacheable) without invoking SSR',
    async (path) => {
      const { binding } = recordingApiBinding();
      const { app, ssrRenderer } = appWithSpyRenderer();
      const res = await app.fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );
      expect(res.status).toBe(301);
      expect(res.headers.get('location')).toBe('https://www.aecintegrations.com/products');
      // Permanent mapping → long edge TTL (NOT no-store). No Cache-Tag: the
      // mapping never changes, so there is no purge handle to mint.
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
      expect(res.headers.get('cache-tag')).toBeNull();
      // The redirect is emitted standalone — it never reaches the SSR pipeline.
      expect(ssrRenderer).not.toHaveBeenCalled();
    },
  );

  it('drops the listing query string across the redirect (params do not map to /products)', async () => {
    const { binding } = recordingApiBinding();
    const { app } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/integrations?sourceProductId=abc&page=2'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://www.aecintegrations.com/products');
  });

  it('leaves the vendor DETAIL route to the SSR pipeline (only the bare index redirects)', async () => {
    const { binding } = recordingApiBinding();
    const { app, ssrRenderer } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/vendors/autodesk'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    // Detail page renders via SSR (200), not a redirect. (The integration DETAIL
    // route now 301s to the pair page — see the AECI-294 block below.)
    expect(res.status).toBe(200);
    expect(ssrRenderer).toHaveBeenCalledTimes(1);
  });
});

describe('createApp: no per-entity vendor route (AECI-978)', () => {
  function appWithSpyRenderer(): { app: ReturnType<typeof createApp>; ssrRenderer: SsrRenderer } {
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    return { app: createApp({ ssrRenderer }), ssrRenderer };
  }

  it('routes /vendors/bluebeam through the SSR pipeline, not a hardcoded 301', async () => {
    // AECI-685's `/vendors/bluebeam` -> `/vendors/nemetschek-group` route lived
    // here and was deleted by AECI-978. The mapping did not go away — it moved
    // into `slug_redirects`, where the vendor detail RESOLVER emits the same 301
    // after its own read misses. This asserts the Worker no longer short-circuits,
    // which is what makes that resolver the single mechanism.
    //
    // The redirect itself is covered by the resolver harness's retired-slug suite
    // and by `apps/api/src/routes/slug-redirects.spec.ts`, which asserts the
    // migration actually seeds the row.
    const { binding } = recordingApiBinding();
    const { app, ssrRenderer } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/vendors/bluebeam'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(ssrRenderer).toHaveBeenCalledTimes(1);
  });
});

describe('createApp /categories/reality-capture-scan-to-bim (AECI-926 -> AECI-979)', () => {
  function appWithSpyRenderer(): { app: ReturnType<typeof createApp>; ssrRenderer: SsrRenderer } {
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    return { app: createApp({ ssrRenderer }), ssrRenderer };
  }

  it('routes the retired category through the SSR pipeline, not a hardcoded 301', async () => {
    // AECI-926's `/categories/reality-capture-scan-to-bim` -> `/categories/reality-capture`
    // route lived here and was deleted by AECI-979. The mapping moved into
    // `slug_redirects` (migration 0112), where the taxonomy browse RESOLVER emits the
    // 301 after its own read misses. This asserts the Worker no longer short-circuits.
    //
    // The redirect itself is covered by `taxonomy-browse.resolver.component.spec.ts`
    // and by `apps/api/src/test/migration-0112.spec.ts`, which asserts the seed row.
    const { binding } = recordingApiBinding();
    const { app, ssrRenderer } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/categories/reality-capture-scan-to-bim'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(ssrRenderer).toHaveBeenCalledTimes(1);
  });
});

describe('createApp renamed docs page 301 (AECI-1264)', () => {
  function appWithSpyRenderer(): { app: ReturnType<typeof createApp>; ssrRenderer: SsrRenderer } {
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    return { app: createApp({ ssrRenderer }), ssrRenderer };
  }

  it('301-redirects the old plans URL to /docs/vendors/plans without invoking SSR', async () => {
    const { binding } = recordingApiBinding();
    const { app, ssrRenderer } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/docs/vendors/plans-and-the-account-label'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://www.aecintegrations.com/docs/vendors/plans');
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
    expect(res.headers.get('cache-tag')).toBeNull();
    expect(ssrRenderer).not.toHaveBeenCalled();
  });

  it('drops the query, so the Location never depends on it (WC-4 redirect rule)', async () => {
    const { binding } = recordingApiBinding();
    const { app } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/docs/vendors/plans-and-the-account-label?x=1'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.headers.get('location')).toBe('https://www.aecintegrations.com/docs/vendors/plans');
  });

  it('leaves the new URL, and the never-shipped reader page, on the SSR pipeline', async () => {
    // The target must not itself redirect (a loop), and `/docs/trust/the-account-label`
    // never shipped, so it gets no redirect: the SSR `**` route answers it.
    for (const path of ['/docs/vendors/plans', '/docs/trust/the-account-label']) {
      const { binding } = recordingApiBinding();
      const { app, ssrRenderer } = appWithSpyRenderer();
      const res = await app.fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );
      expect(res.status, path).toBe(200);
      expect(ssrRenderer, path).toHaveBeenCalledTimes(1);
    }
  });
});

describe('createApp renamed vendor-guide pages 301 (AECI-1267)', () => {
  function appWithSpyRenderer(): { app: ReturnType<typeof createApp>; ssrRenderer: SsrRenderer } {
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    return { app: createApp({ ssrRenderer }), ssrRenderer };
  }

  const RENAMED = [
    ['/docs/vendors/contests-and-protests', '/docs/vendors/requesting-changes-and-appeals'],
    ['/docs/vendors/attesting-an-integration', '/docs/vendors/confirming-integration-data'],
  ] as const;

  it.each(RENAMED)('301-redirects %s to %s without invoking SSR', async (from, to) => {
    const { binding } = recordingApiBinding();
    const { app, ssrRenderer } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request(`https://www.aecintegrations.com${from}`),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(`https://www.aecintegrations.com${to}`);
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
    expect(res.headers.get('cache-tag')).toBeNull();
    expect(ssrRenderer).not.toHaveBeenCalled();
  });

  it.each(RENAMED)('drops the query when redirecting %s', async (from, to) => {
    const { binding } = recordingApiBinding();
    const { app } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request(`https://www.aecintegrations.com${from}?x=1`),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(`https://www.aecintegrations.com${to}`);
  });

  it.each(RENAMED)('leaves the new URL for %s on the SSR pipeline', async (_from, to) => {
    // The target must not itself redirect, which would be a loop.
    const { binding } = recordingApiBinding();
    const { app, ssrRenderer } = appWithSpyRenderer();
    const res = await app.fetch(
      new Request(`https://www.aecintegrations.com${to}`),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(ssrRenderer).toHaveBeenCalledTimes(1);
  });
});

describe('createApp /integrations/:id → pair 301 (AECI-294)', () => {
  const integrationResponse = () =>
    new Response(
      // The redirect only reads the two product slugs. Procore < Revit, so the
      // canonical context is procore.
      JSON.stringify({ id: 'int-1', source: { slug: 'revit' }, target: { slug: 'procore' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  it('301-redirects a legacy integration URL to the canonical pair page without invoking SSR', async () => {
    const { binding, calls } = recordingApiBinding(integrationResponse());
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>x</html>', { status: 200 })),
    );
    const app = createApp({ ssrRenderer });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/integrations/int-1'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(
      'https://www.aecintegrations.com/products/procore/integrations/revit',
    );
    // Permanent, edge-cacheable mapping; tagged so a promote on the integration purges it.
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
    expect(res.headers.get('cache-tag')).toBe('integration:int-1');
    expect(ssrRenderer).not.toHaveBeenCalled();
    // It resolved the slugs via the API binding.
    expect(calls.some((r) => new URL(r.url).pathname === '/api/integrations/int-1')).toBe(true);
  });

  it('renders the SSR 404 for an unknown integration id rather than 301-ing to /products', async () => {
    const notFound = new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
    const { binding, calls } = recordingApiBinding(notFound);
    // An unknown id falls through to the SSR pipeline (the `**` wildcard renders
    // the branded, accessible, noindex 404), so the renderer IS invoked and its
    // 404 status carries NOT_FOUND_TTL + the route:404 sentinel tag.
    const ssrRenderer = vi.fn<SsrRenderer>(
      fixedRenderer(new Response('<html>not found</html>', { status: 404 })),
    );
    const app = createApp({ ssrRenderer });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/integrations/does-not-exist'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
    expect(res.headers.get('cache-tag')).toBe('route:404');
    expect(ssrRenderer).toHaveBeenCalledTimes(1);
    // It consulted the API binding to distinguish a real id (301) from junk (404).
    expect(calls.some((r) => new URL(r.url).pathname === '/api/integrations/does-not-exist')).toBe(
      true,
    );
  });
});

describe('createApp /preview/* public-tier gate', () => {
  it.each<['production' | 'demo', string]>([
    ['production', 'https://www.aecintegrations.com/preview/vendor-detail'],
    ['demo', 'https://demo.aecintegrations.com/preview/vendor-detail'],
  ])(
    'returns 404 with no-store on /preview/* on the %s tier (renderer never invoked)',
    async (env, url) => {
      const { binding } = recordingApiBinding();
      const ssrRenderer = vi.fn<SsrRenderer>(async (_req, ctx) =>
        fixedRenderer(new Response('<html>preview</html>', { status: 200 }))(
          new Request('https://x/'),
          ctx,
        ),
      );
      const app = createApp({ ssrRenderer });

      const res = await app.fetch(
        new Request(url),
        { ...binding, ENV: env } as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(ssrRenderer).not.toHaveBeenCalled();
    },
  );

  it('serves /preview/* on preview Worker deploys (non-public tier)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>preview screen</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    });

    const res = await app.fetch(
      new Request('https://aeci-web.workers.dev/preview/vendor-detail'),
      { ...binding, ENV: 'staging' } as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<html>preview screen</html>');
  });
});

describe('OAuth discovery passthrough for the admin MCP server (AECI-2574)', () => {
  it.each([
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/api/mcp/admin',
  ])('forwards %s to the API Worker, never edge-cached', async (path) => {
    const { binding, calls } = recordingApiBinding(
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
      }),
    );
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run')) });
    const res = await app.fetch(
      new Request(`https://www.aecintegrations.com${path}`),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toBe(path);
  });

  it('stamps no-store on a discovery answer that carries no Cache-Control', async () => {
    const { binding } = recordingApiBinding(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run')) });
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/.well-known/oauth-authorization-server'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('leaves every other /.well-known/ path to the SSR app', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('ssr', { status: 404 })) });
    await app.fetch(
      new Request('https://www.aecintegrations.com/.well-known/security.txt'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(calls.filter((r) => new URL(r.url).pathname.startsWith('/.well-known/'))).toHaveLength(
      0,
    );
  });

  it('matches only the two OAuth discovery families', () => {
    expect(isOAuthWellKnownPath('/.well-known/oauth-authorization-server')).toBe(true);
    expect(isOAuthWellKnownPath('/.well-known/oauth-protected-resource/api/mcp/admin')).toBe(true);
    expect(isOAuthWellKnownPath('/.well-known/openid-configuration')).toBe(false);
    expect(isOAuthWellKnownPath('/.well-known/security.txt')).toBe(false);
  });
});

describe('/api/* passthrough is never stored by the SSR cache (AECI-2259)', () => {
  it('turns a public, tagged API read into private, no-store with no Cache-Tag', async () => {
    const { binding, calls } = recordingApiBinding(
      new Response('{"slug":"revit"}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'Cache-Control': 'public, max-age=0, s-maxage=300',
          'Cache-Tag': 'route:api-cache,product:revit',
        },
      }),
    );
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('unused')) });
    const res = await app.fetch(
      new Request(
        'https://www.aecintegrations.com/api/products/revit/integrations/x?context_version=2024',
        {
          headers: { cookie: 'sb-x=1' },
        },
      ),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('cache-tag')).toBeNull();
    expect(await res.text()).toBe('{"slug":"revit"}');
    // The passthrough still forwards the request untouched, cookies included.
    expect(calls[0]!.headers.get('cookie')).toBe('sb-x=1');
  });

  it('leaves an ordinary private API response alone', async () => {
    const original = new Response('{}', { headers: { 'Cache-Control': 'private, no-store' } });
    expect(neverEdgeCachedApi(original)).toBe(original);
  });
});

describe('failed navigation answers 503, never a cached 404 (AECI-2254)', () => {
  /**
   * What `server.ts` does when a resolver rethrows an API 5xx: Angular returns `null`,
   * `provideNavigationFailureFlag` has set the flag, and `rendererNullResponse` maps it.
   */
  const failingRenderer: SsrRenderer = async (_req, ctx) => {
    ctx.navigationFailed = true;
    return rendererNullResponse(ctx);
  };

  it('rendererNullResponse: a miss stays a plain 404', () => {
    const res = rendererNullResponse(createRequestContext({} as never));
    expect(res.status).toBe(404);
    expect(res.headers.get('retry-after')).toBeNull();
  });

  it('rendererNullResponse: a failed navigation is a no-store 503 with Retry-After', () => {
    const ctx = createRequestContext({} as never);
    ctx.navigationFailed = true;
    const res = rendererNullResponse(ctx);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(RENDER_FAILURE_RETRY_AFTER_S));
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  for (const path of [
    '/categories',
    '/vendors/adp',
    '/products/acculynx',
    '/this-route-does-not-exist',
  ]) {
    it(`API 500 on ${path} → 503, no-store, no Cache-Tag`, async () => {
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: failingRenderer });
      const res = await app.fetch(
        new Request(`https://www.aecintegrations.com${path}`),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('cache-tag')).toBeNull();
      expect(res.headers.get('retry-after')).toBe(String(RENDER_FAILURE_RETRY_AFTER_S));
      expect(res.headers.get('content-security-policy')).not.toBeNull();
    });
  }

  it('a 5xx render cannot make itself cacheable through RESPONSE_INIT headers', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>boom</html>', {
          status: 500,
          headers: {
            'Content-Type': 'text/html',
            'Cache-Control': 'public, s-maxage=3600',
            'Cache-Tag': 'product:acculynx',
          },
        }),
      ),
    });
    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/acculynx'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('cache-tag')).toBeNull();
  });
});

describe('createApp 404 handling (AC: §9.1b, not the pinned-404 trap)', () => {
  it('returns HTTP 404 with NOT_FOUND_TTL + route:404 tag for unknown (non-cacheable) routes', async () => {
    // AECI-62 — the global `**` wildcard route is non-cacheable per the
    // matcher table, but 404s on that branch must still carry NOT_FOUND_TTL
    // so a fix at the routing layer propagates quickly, and the route:404
    // sentinel tag so admin can bulk-purge after a fix.
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('Page not found.', { status: 404 })),
    });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/this-route-does-not-exist'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
    expect(res.headers.get('cache-tag')).toBe('route:404');
  });

  it('returns HTTP 404 with TTL ≤60s for cacheable-route 404s (e.g. /products/missing)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('Not found', { status: 404 })),
    });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/missing'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(404);
    // AECI-62 — browser revalidates every navigation; edge caches for 60s.
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
    expect(res.headers.get('cache-tag')).toBe('route:404');
  });

  // AECI-1442 — a 404 on a never-cacheable path can be a per-visitor "no access"
  // answer, so it must stay `private, no-store` with no `route:404` tag. The
  // `/admin` and `/vendor` cases carry a session cookie to clear the anon gate.
  it.each([
    ['/vendor/acme/products', true],
    ['/admin/missing', true],
    ['/account/missing', false],
    ['/auth/missing', false],
    ['/search', false],
    // AECI-1848 — the email token pages.
    ['/unsubscribe', false],
    ['/claims/confirm', false],
    ['/notifications/mute', false],
  ])('keeps a 404 on %s private and untagged (AECI-1442)', async (path, needsSession) => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('Not found', { status: 404 })),
    });

    const res = await app.fetch(
      new Request(`https://www.aecintegrations.com${path}`, {
        headers: needsSession ? { cookie: 'sb-proj-auth-token=session' } : {},
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('cache-tag')).toBeNull();
  });
});

describe('createApp security headers on every SSR render (AECI-1478)', () => {
  function expectSecurityHeaders(res: Response): void {
    expect(res.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expect(res.headers.get('referrer-policy')).toBe(REFERRER_POLICY);
    expect(res.headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY);
    expect(res.headers.get('cross-origin-opener-policy')).toBe(CROSS_ORIGIN_OPENER_POLICY);
  }

  it('stamps them on a cacheable 200', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<p>ok</p>')) });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/acme'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('public');
    expectSecurityHeaders(res);
  });

  // The non-cacheable branch used to return through `ensureNoStore` alone, so a
  // signed-in console page carried no CSP at all.
  it.each(['/admin', '/vendor/acme'])(
    'stamps them on a signed-in non-cacheable 200 at %s',
    async (path) => {
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<p>console</p>')) });

      const res = await app.fetch(
        new Request(`https://www.aecintegrations.com${path}`, {
          headers: { cookie: 'sb-proj-auth-token=session' },
        }),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expectSecurityHeaders(res);
    },
  );

  it('stamps them on a 5xx from a cacheable route', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<p>boom</p>', 500)) });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/acme'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expectSecurityHeaders(res);
  });
});

// AECI-1848 review — the skip link keeps the whole query on a render the edge will not store,
// so the runtime must say which branch it rendered on.
describe('request context edgeCacheable (AECI-1848)', () => {
  it.each([
    ['/contact?topic=add-product', false],
    ['/products/acme', true],
  ])('%s renders with edgeCacheable %s', async (path, expected) => {
    const { binding } = recordingApiBinding();
    let seen: boolean | undefined;
    const renderer: SsrRenderer = async (_req, ctx) => {
      seen = ctx.edgeCacheable;
      return htmlResponse('<p>ok</p>');
    };
    const app = createApp({ ssrRenderer: renderer });
    await app.fetch(
      new Request(`https://www.aecintegrations.com${path}`),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );
    expect(seen).toBe(expected);
  });
});

describe('isNeverCacheablePath (AECI-1442)', () => {
  it.each([
    '/auth',
    '/auth/login',
    '/account',
    '/account/x',
    '/welcome',
    '/admin',
    '/admin/reviews',
    '/vendor',
    '/vendor/acme',
    '/search',
    '/search/x',
    '/unsubscribe',
    '/unsubscribe/x',
    '/claims/confirm',
    '/claims/confirm/x',
    '/claims/offer',
    '/notifications/mute',
    '/notifications/mute/x',
  ])('is true for %s', (path) => {
    expect(isNeverCacheablePath(path)).toBe(true);
  });

  it.each([
    '/',
    '/vendors',
    '/vendors/acme',
    '/vendor-program',
    '/vendor-program/list-your-product',
    '/products/missing',
    '/authors',
    '/accounts',
    '/searching',
    '/unsubscribed',
    '/claims',
    '/claims/confirmation',
    '/claims/offers',
    '/notifications',
    '/notifications/muted',
    '/this-route-does-not-exist',
  ])('is false for %s', (path) => {
    expect(isNeverCacheablePath(path)).toBe(false);
  });
});

// WC-3 (AECI-317) removed the hand-rolled `caches.default` match/put pipeline,
// so the former "edge-cache integration (only 2xx is stored)" and "edge-cache key
// normalization end-to-end" describe blocks (which stubbed `globalThis.caches`
// and asserted on `cache.match`/`cache.put`) no longer have a Worker-level seam to
// exercise: under native Workers Cache a HIT never runs the Worker, and the
// platform stores from `Cache-Control`. Front-of-Worker HIT/MISS is now verified
// on a deployed tier (staging) via `Cf-Cache-Status` (WC-9). The response-header contract
// the native cache consumes is still covered here — Cache-Control (buildCacheControl,
// cacheControlForRoute), Cache-Tag emission, cookie-strip, and the 404 short-TTL.

/**
 * Reads one metric out of the PostHog OTLP metrics intake by NAME.
 *
 * Both the render distribution (histogram) and the `ssr.render` count (sum)
 * POST to the same `/i/v1/metrics` endpoint, so a URL probe cannot tell them
 * apart the way the old two-URL Datadog intake could (AECI-651). The returned
 * `tags` are the data point's attributes flattened back to `key:value` strings
 * so the existing tag assertions read unchanged.
 */
function otlpMetric(
  fetchSpy: ReturnType<typeof vi.fn>,
  name: string,
): { metric: string; type: number; tags: string[] } | undefined {
  type Attr = { key: string; value: { stringValue?: string; doubleValue?: number } };
  type Point = { attributes: Attr[] };
  type Metric = {
    name: string;
    sum?: { dataPoints: Point[] };
    gauge?: { dataPoints: Point[] };
    histogram?: { dataPoints: Point[] };
  };
  for (const call of fetchSpy.mock.calls) {
    if (!String(call[0]).endsWith('/i/v1/metrics')) continue;
    const body = JSON.parse(call[1]!.body as string) as {
      resourceMetrics: { scopeMetrics: { metrics: Metric[] }[] }[];
    };
    for (const rm of body.resourceMetrics) {
      for (const sm of rm.scopeMetrics) {
        for (const m of sm.metrics) {
          if (m.name !== name) continue;
          const points = m.sum?.dataPoints ?? m.gauge?.dataPoints ?? m.histogram?.dataPoints ?? [];
          const tags = (points[0]?.attributes ?? []).map(
            (a) => `${a.key}:${a.value.doubleValue ?? a.value.stringValue}`,
          );
          // `type: 1` mirrors the old count assertion: a monotonic sum.
          return { metric: m.name, type: m.sum ? 1 : m.gauge ? 3 : 0, tags };
        }
      }
    }
  }
  return undefined;
}

describe('createApp render-duration metric (AECI-66, Phase 2 §14)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Only metric submission uses global fetch here; the API binding is a
    // separate mock, so any distribution_points POST is unambiguously a metric.
    fetchSpy = vi.fn().mockResolvedValue(new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function envWithTelemetry(): Bindings {
    const { binding } = recordingApiBinding();
    return {
      ...binding,
      POSTHOG_PROJECT_KEY: 'phc_test_token',
      ENV: 'staging',
    } as unknown as Bindings;
  }

  function renderMetricSeries(): { metric: string; tags: string[] } | undefined {
    return otlpMetric(fetchSpy, 'aeci.page.render.duration_ms');
  }

  it('emits aeci.page.render.duration_ms with cache_status:MISS + route_class on a cacheable miss', async () => {
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>p</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      ),
    });
    await app.fetch(
      new Request('https://www.aecintegrations.com/products/procore'),
      envWithTelemetry(),
      fakeExecutionContext(),
    );
    const series = renderMetricSeries();
    expect(series?.metric).toBe('aeci.page.render.duration_ms');
    expect(series!.tags).toEqual(
      expect.arrayContaining(['route_class:detail', 'cache_status:MISS', 'status_class:2xx']),
    );
    // The raw `status_code` tag was dropped as a cardinality multiplier
    // (AECI-642/AECI-645, POSTHOG_MIGRATION_SPEC.md §3.5) — the exact code lives
    // on the error log for the same render.
    expect(series!.tags).not.toContain('status_code:200');
  });

  it('does not emit a render metric on non-cacheable routes (no route_class)', async () => {
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>acct</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    });
    await app.fetch(
      new Request('https://www.aecintegrations.com/account/settings'),
      envWithTelemetry(),
      fakeExecutionContext(),
    );
    expect(renderMetricSeries()).toBeUndefined();
  });
});

describe('createApp ssr.render count metric (AECI-103)', () => {
  // The bounded per-render count fires on every branch the Worker runs — the
  // cacheable render (a native-cache MISS) and the non-cacheable branch, which
  // the render-duration distribution (and the old ssr.render log) never covered.
  // Edge HITs skip the Worker under WC-3, so there is no `hit` count here.
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn().mockResolvedValue(new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function envWithTelemetry(): Bindings {
    const { binding } = recordingApiBinding();
    return {
      ...binding,
      POSTHOG_PROJECT_KEY: 'phc_test_token',
      ENV: 'staging',
    } as unknown as Bindings;
  }

  // Both pipes POST to the one OTLP metrics intake, so they are told apart by
  // metric NAME (and by `sum` vs `histogram`), not by URL.
  function ssrRenderCountSeries(): { metric: string; type: number; tags: string[] } | undefined {
    return otlpMetric(fetchSpy, 'aeci.ssr.render');
  }

  function distributionCalled(): boolean {
    return otlpMetric(fetchSpy, 'aeci.page.render.duration_ms') !== undefined;
  }

  it('emits aeci.ssr.render with cache_status:miss on a cacheable miss', async () => {
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>p</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      ),
    });
    await app.fetch(
      new Request('https://www.aecintegrations.com/products/procore'),
      envWithTelemetry(),
      fakeExecutionContext(),
    );
    const series = ssrRenderCountSeries();
    expect(series?.metric).toBe('aeci.ssr.render');
    expect(series?.type).toBe(1); // count
    expect(series!.tags).toEqual(expect.arrayContaining(['cache_status:miss', 'status_class:2xx']));
  });

  it('emits cache_status:non_cacheable on a non-cacheable route (where the distribution is silent)', async () => {
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>acct</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    });
    await app.fetch(
      new Request('https://www.aecintegrations.com/account/settings'),
      envWithTelemetry(),
      fakeExecutionContext(),
    );
    expect(ssrRenderCountSeries()!.tags).toEqual(
      expect.arrayContaining(['cache_status:non_cacheable', 'status_class:2xx']),
    );
    // Pins the coverage contract: the render-duration histogram excludes this
    // branch, so the count metric is its only signal.
    expect(distributionCalled()).toBe(false);
  });
});

describe('createApp transformResponse hook (AECI-31 RUM bootstrap injection)', () => {
  it('invokes the hook with the rendered response and env on cacheable routes', async () => {
    const { binding } = recordingApiBinding();
    const transform = vi.fn(async (res: Response, _env: Bindings) => {
      const body = await res.clone().text();
      return new Response(`${body}|injected`, {
        status: res.status,
        headers: res.headers,
      });
    });
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>home</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
      transformResponse: transform,
    });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(transform).toHaveBeenCalledTimes(1);
    // Second arg of the hook is the Worker env — the bootstrap injectors
    // (AECI-134 / AECI-194 / AECI-239 / AECI-1457) read their public config
    // from it. Identity check is enough: same object we passed in.
    expect(transform.mock.calls[0]![1]).toBe(binding);
    expect(await res.text()).toContain('|injected');
  });

  it('invokes the hook on non-cacheable routes too (admin pages must get RUM)', async () => {
    const { binding } = recordingApiBinding();
    const transform = vi.fn(async (res: Response) => res);
    const app = createApp({
      ssrRenderer: fixedRenderer(
        new Response('<html>account</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
      transformResponse: transform,
    });

    await app.fetch(
      new Request('https://www.aecintegrations.com/account/settings'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(transform).toHaveBeenCalledTimes(1);
  });
});

// ─── AECI-57 resolver-supplied Cache-Tag merge ─────────────────────────────

describe('createApp resolver-supplied embedded Cache-Tag merge (AECI-57)', () => {
  it('merges ctx.embedded entities into Cache-Tag on a 2xx cacheable response', async () => {
    const { binding } = recordingApiBinding();
    const renderer: SsrRenderer = async (_req, ctx) => {
      // Simulate a product detail resolver pushing vendor + integration tags
      // it learned from the API response.
      ctx.embedded.push({ type: 'vendor', slug: 'autodesk' });
      ctx.embedded.push({ type: 'integration', id: 'abc-123' });
      ctx.embedded.push({ type: 'integration', id: 'def-456' });
      return new Response('<html>product</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    const app = createApp({ ssrRenderer: renderer });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/procore'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-tag')).toBe(
      'route:detail,product:procore,vendor:autodesk,integration:abc-123,integration:def-456',
    );
  });

  it('deduplicates entity tags when the same value appears twice', async () => {
    // The merge layer relies on `buildCacheTags`'s Set dedupe; this test pins
    // that the contract is end-to-end, not just in the helper.
    const { binding } = recordingApiBinding();
    const renderer: SsrRenderer = async (_req, ctx) => {
      ctx.embedded.push({ type: 'integration', id: 'abc' });
      ctx.embedded.push({ type: 'integration', id: 'abc' });
      return new Response('<html>x</html>', { status: 200 });
    };
    const app = createApp({ ssrRenderer: renderer });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/procore'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.headers.get('cache-tag')).toBe('route:detail,product:procore,integration:abc');
  });

  it('overrides embedded tags with the sentinel route:404 on a cacheable-route 404', async () => {
    // Sanity check: if a resolver pushed embedded tags before realising the
    // entity was missing, the 404 short-circuit in `withCacheHeaders` still
    // takes precedence — the resolver's leaked entity tags must not leak into
    // the response. The single sentinel tag wins (AECI-62).
    const { binding } = recordingApiBinding();
    const renderer: SsrRenderer = async (_req, ctx) => {
      ctx.embedded.push({ type: 'vendor', slug: 'should-not-leak' });
      return new Response('Not found', { status: 404 });
    };
    const app = createApp({ ssrRenderer: renderer });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/missing'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(404);
    expect(res.headers.get('cache-tag')).toBe('route:404');
  });

  // ── AECI-953: an SSR render that asks for a redirect ─────────────────────────
  // The moved-pair 301 is emitted from the pair resolver via `RESPONSE_INIT`, so it
  // arrives here as a 3xx carrying a full HTML body Angular rendered anyway.
  describe('a 3xx from the SSR render (AECI-953)', () => {
    const redirectRenderer = (headers: Record<string, string>): SsrRenderer => {
      return async () => new Response('<html>rendered anyway</html>', { status: 301, headers });
    };

    it('drops the body and keeps the render own Cache-Control and Cache-Tag', async () => {
      const { binding } = recordingApiBinding();
      const app = createApp({
        ssrRenderer: redirectRenderer({
          Location: 'https://www.aecintegrations.com/products/procore/integrations/okta',
          'Cache-Control': 'public, max-age=3600, s-maxage=86400',
          'Cache-Tag': 'pair:okta__procore-project-management',
        }),
      });

      const res = await app.fetch(
        new Request(
          'https://www.aecintegrations.com/products/procore-project-management/integrations/okta',
        ),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.status).toBe(301);
      expect(await res.text()).toBe('');
      expect(res.headers.get('location')).toBe(
        'https://www.aecintegrations.com/products/procore/integrations/okta',
      );
      // `ensureNoStore` only fills a MISSING directive, so the permanent mapping stays
      // edge-cacheable with a purge handle rather than being re-rendered per crawl.
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=86400');
      expect(res.headers.get('cache-tag')).toBe('pair:okta__procore-project-management');
    });

    it('still falls back to no-store for a 3xx that set no Cache-Control', async () => {
      const { binding } = recordingApiBinding();
      const app = createApp({
        ssrRenderer: redirectRenderer({ Location: 'https://www.aecintegrations.com/products' }),
      });

      const res = await app.fetch(
        new Request('https://www.aecintegrations.com/products/procore'),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );

      expect(res.status).toBe(301);
      expect(await res.text()).toBe('');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    });
  });

  it('leaves Cache-Tag at the path-derived value when ctx.embedded is empty', async () => {
    // Empty array is the common case for routes that haven't been wired with
    // a resolver yet — the merge must not introduce trailing commas or extra
    // entries.
    const { binding } = recordingApiBinding();
    const renderer: SsrRenderer = async () => new Response('<html>x</html>', { status: 200 });
    const app = createApp({ ssrRenderer: renderer });

    const res = await app.fetch(
      new Request('https://www.aecintegrations.com/products/procore'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.headers.get('cache-tag')).toBe('route:detail,product:procore');
  });
});

// ─── AECI-58: SSR → POST /api/page-views fire-and-forget hook ──────────────
// Extended in AECI-57 to cover resolver-supplied payloads (entity_type /
// entity_id) and the 404 status gate.

describe('createApp page-view capture (AECI-58)', () => {
  // AECI-1297: the gateway writes the arrival, after `Renderer` answers, so a
  // native-cache HIT is counted exactly like a MISS. These cases drive the
  // gateway with the `Renderer` loopback stubbed to `createApp` (`viaGateway`).
  // The browser `PageViewTracker` counts in-app navigations only.
  function pageViewCalls(calls: Request[]): Request[] {
    return calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
  }

  it('writes no page view from the Renderer alone (AECI-1297)', async () => {
    // A HIT never runs `Renderer`, so a write there would count MISSes only.
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<html>detail</html>')) });

    await app.fetch(
      new Request('https://www.aecintegrations.com/products/procore'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(pageViewCalls(calls)).toHaveLength(0);
  });

  it('fires POST /api/page-views with the locale-stripped route on a cacheable page', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products?page=2'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const pv = pageViewCalls(calls);
    expect(pv).toHaveLength(1);
    expect(pv[0]!.method).toBe('POST');
    expect(pv[0]!.headers.get('content-type')).toContain('application/json');
    // Query string is not part of the captured route — `cacheControlForRoute`
    // matches by pathname only and the body mirrors that. `path` + `navigation`
    // are stamped by `firePageView` itself (AECI-585).
    expect(await pv[0]!.clone().json()).toEqual({
      route: '/products',
      path: '/products',
      navigation: 'arrival',
    });
  });

  it('forwards the eyeball Cookie so the API can flag an operator arrival (§13 D13)', async () => {
    // The API decides `is_operator` by verifying the session itself; without this
    // header an SSR arrival is anonymous to it, which is exactly why §13 D7 judged
    // a per-view role signal "right half the time".
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products', {
        headers: { cookie: 'sb-abc-auth-token=base64-xyz; theme=light' },
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const pv = pageViewCalls(calls);
    expect(pv).toHaveLength(1);
    expect(pv[0]!.headers.get('cookie')).toBe('sb-abc-auth-token=base64-xyz; theme=light');
  });

  it('sends no cookie header on an anonymous arrival', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(pageViewCalls(calls)[0]!.headers.get('cookie')).toBeNull();
  });

  // ── AECI-743: one full-document load, one row ──────────────────────────────

  it.each([
    ['sec-purpose', 'prefetch'],
    ['sec-purpose', 'prefetch;prerender'],
    ['purpose', 'prefetch'],
    ['x-moz', 'prefetch'],
    ['x-purpose', 'preview'],
  ])('does NOT fire page-views for a speculative load (%s: %s)', async (name, value) => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products/revit', {
        headers: { [name]: value },
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(pageViewCalls(calls)).toHaveLength(0);
  });

  it('still fires page-views when Sec-Purpose carries a non-speculative value', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products/revit', {
        headers: { 'sec-purpose': 'something-else' },
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(pageViewCalls(calls)).toHaveLength(1);
  });

  it('does NOT fire page-views for a HEAD request (AECI-743)', async () => {
    // A HEAD-then-GET probe used to write two byte-identical `arrival` rows.
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<html>detail</html>')) });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products/revit', { method: 'HEAD' }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(pageViewCalls(calls)).toHaveLength(0);
  });

  it('does NOT fire page-views on non-cacheable routes', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>account</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/account/settings'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(pageViewCalls(calls)).toHaveLength(0);
  });

  it('does NOT fire page-views on /api/* passthrough requests', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/api/health'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    // The /api/health request itself is the only API call; no page-view.
    expect(pageViewCalls(calls)).toHaveLength(0);
  });

  it('never throws when the API binding rejects (fire-and-forget semantics)', async () => {
    const calls: Request[] = [];
    const rejectingFetcher = {
      fetch: vi.fn(async (req: Request) => {
        calls.push(req);
        if (new URL(req.url).pathname === '/api/page-views') {
          throw new Error('api down');
        }
        return new Response('ok', { status: 200 });
      }),
    } as unknown as Fetcher;
    const binding = { API: rejectingFetcher, ASSETS: {} as Fetcher };

    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>ok</html>')),
    });

    const ctx = fakeExecutionContext();
    const res = await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products'),
      binding as unknown as Bindings,
      ctx,
    );

    // The user-facing response is still 200; the page-view rejection is
    // swallowed inside the waitUntil promise.
    expect(res.status).toBe(200);
    expect(calls.some((c) => new URL(c.url).pathname === '/api/page-views')).toBe(true);
  });

  it('sends the route pattern from the path on a detail page, with no entity id', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<html>x</html>')) });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products/procore'),
      binding as unknown as Bindings,
    );

    const pv = pageViewCalls(calls);
    expect(pv).toHaveLength(1);
    // The API resolves the entity id from `path` (AECI-1297). A HIT has no
    // resolver, so the gateway never sends one.
    expect(await pv[0]!.clone().json()).toEqual({
      route: '/products/:slug',
      path: '/products/procore',
      navigation: 'arrival',
    });
  });

  it('does NOT fire page-views for an operator-only route (AECI-575)', async () => {
    // `/admin/*` is non-cacheable, so the gateway never writes it. This pins that
    // so the table the console reads stays clean (ADMIN_PANEL_SPEC §9.6).
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<html>admin</html>')) });

    const res = await viaGateway(
      app,
      // A session cookie is required to clear the anon admin gate (303 → login).
      new Request('https://www.aecintegrations.com/admin/reviews', {
        headers: { cookie: 'sb-proj-auth-token=session' },
      }),
      binding as unknown as Bindings,
    );

    expect(res.status).toBe(200);
    expect(pageViewCalls(calls)).toHaveLength(0);
  });

  it('does NOT fire POST /api/page-views when the renderer returns 404', async () => {
    // A resolver that 404s sets RESPONSE_INIT.status=404; the gateway writes on a
    // 200 only, so missing entities don't pollute view counts.
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('Not found', 404)) });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products/missing'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(pageViewCalls(calls)).toHaveLength(0);
  });

  it('forwards the user-agent header (for API-side hashing) but never the raw UA in the body (AECI-177)', async () => {
    // The SSR supplementary write forwards the eyeball `user-agent` so the API
    // Worker can SHA-256 it; the body stays a lean route payload — the raw UA
    // must never appear in the JSON the SSR Worker sends.
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products', {
        headers: { 'user-agent': 'Mozilla/5.0 (AECI test)' },
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const pv = pageViewCalls(calls);
    expect(pv).toHaveLength(1);
    expect(pv[0]!.headers.get('user-agent')).toBe('Mozilla/5.0 (AECI test)');
    expect(await pv[0]!.clone().json()).toEqual({
      route: '/products',
      path: '/products',
      navigation: 'arrival',
    });
  });

  it('forwards the Referer header so the API can classify the traffic source (AECI-526)', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products', {
        headers: { referer: 'https://www.linkedin.com/feed/' },
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const pv = pageViewCalls(calls);
    expect(pv).toHaveLength(1);
    expect(pv[0]!.headers.get('referer')).toBe('https://www.linkedin.com/feed/');
  });

  // ─── AECI-585: concrete path + navigation flag ───────────────────────────

  it('uses the path itself as the route on a page with no route pattern', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<html>ok</html>')) });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/methodology'),
      binding as unknown as Bindings,
    );

    const pv = pageViewCalls(calls);
    expect(pv).toHaveLength(1);
    expect(await pv[0]!.clone().json()).toEqual({
      route: '/methodology',
      path: '/methodology',
      navigation: 'arrival',
    });
  });

  it('sends the taxonomy route pattern plus the concrete path on a browse page', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: fixedRenderer(htmlResponse('<html>trade</html>')) });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/trades/electrical'),
      binding as unknown as Bindings,
    );

    const pv = pageViewCalls(calls);
    expect(await pv[0]!.clone().json()).toEqual({
      route: '/trades/:slug',
      path: '/trades/electrical',
      navigation: 'arrival',
    });
  });

  it('excludes the query string and hash from the concrete path', async () => {
    // `page_views` stores a referrer HOST for the same privacy reason (§9.7) — a
    // concrete path carrying `?token=…` would put the full URL back in the table.
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products?ref=waitlist&token=secret'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const body = (await pageViewCalls(calls)[0]!.clone().json()) as { path: string };
    expect(body.path).toBe('/products');
  });
});

// ─── AECI-177: CF request-context forwarding across the SSR→API binding ──────
// `request.cf` does not survive the service binding, so the SSR Worker copies
// the needed fields onto trusted `x-aeci-cf-*` headers — for the browser's
// proxied POST and for the gateway's `firePageView` arrival write — after stripping any
// client-supplied copies (anti-spoof). See docs/API_CONTRACTS.md §6.9.

describe('CF context forwarding for page-views (AECI-177)', () => {
  it('maps request.cf onto the trusted x-aeci-cf-* headers', () => {
    const headers = new Headers();
    applyCfContextHeaders(headers, {
      headers: new Headers(),
      cf: {
        country: 'US',
        colo: 'SJC',
        asn: 13335,
        asOrganization: 'Cloudflare, Inc.',
        botManagement: { score: 88 },
      },
    } as unknown as Request);

    expect(headers.get('x-aeci-cf-country')).toBe('US');
    expect(headers.get('x-aeci-cf-colo')).toBe('SJC');
    expect(headers.get('x-aeci-cf-asn')).toBe('13335');
    // AECI-585 / §13 D10 — the holder NAME beside the number, so the panel's
    // internal-traffic filter can label itself instead of showing a bare AS number.
    expect(headers.get('x-aeci-cf-as-organization')).toBe('Cloudflare, Inc.');
    expect(headers.get('x-aeci-cf-bot-score')).toBe('88');
  });

  it('forwards the AS organization on the SSR write when request.cf carries it', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    const request = new Request('https://www.aecintegrations.com/products');
    Object.defineProperty(request, 'cf', {
      value: { country: 'ID', asn: 23700, asOrganization: 'Biznet Networks' },
    });
    await viaGateway(app, request, binding as unknown as Bindings, fakeExecutionContext());

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    expect(pv[0]!.headers.get('x-aeci-cf-as-organization')).toBe('Biznet Networks');
  });

  it('sets only the CF fields that are present (no empty headers)', () => {
    const headers = new Headers();
    // bot score 0 is a real value and must still be forwarded.
    applyCfContextHeaders(headers, {
      headers: new Headers(),
      cf: { country: 'GB', botManagement: { score: 0 } },
    } as unknown as Request);

    expect(headers.get('x-aeci-cf-country')).toBe('GB');
    expect(headers.get('x-aeci-cf-bot-score')).toBe('0');
    expect(headers.get('x-aeci-cf-colo')).toBeNull();
    expect(headers.get('x-aeci-cf-asn')).toBeNull();
  });

  // AECI-1301 — the Ray ID and Cloudflare's verified-bot category.
  it('maps cf-ray and verifiedBotCategory onto the trusted headers', () => {
    const request = new Request('https://www.aecintegrations.com/products', {
      headers: { 'cf-ray': '8f1e2d3c4b5a6978-SJC' },
    });
    Object.defineProperty(request, 'cf', {
      value: {
        botManagement: { score: 1, verifiedBot: true },
        verifiedBotCategory: 'Search Engine Crawler',
      },
    });
    const headers = new Headers();
    applyCfContextHeaders(headers, request);

    expect(headers.get('x-aeci-cf-ray')).toBe('8f1e2d3c4b5a6978-SJC');
    expect(headers.get('x-aeci-cf-verified-bot-category')).toBe('Search Engine Crawler');
  });

  // AECI-1348 — `botManagement.verifiedBot` exists only with Bot Management, which
  // we do not license (AECI-1300). It is never forwarded, true or false.
  it('never forwards a verified-bot boolean, even when botManagement carries one', () => {
    for (const verifiedBot of [true, false]) {
      const headers = new Headers();
      applyCfContextHeaders(headers, {
        headers: new Headers(),
        cf: { botManagement: { verifiedBot } },
      } as unknown as Request);

      expect(headers.get('x-aeci-cf-verified-bot')).toBeNull();
    }
  });

  it('sets none of the AECI-1301 headers when the fields are absent or empty', () => {
    const headers = new Headers();
    applyCfContextHeaders(headers, {
      headers: new Headers(),
      cf: { country: 'GB', botManagement: { score: 30 }, verifiedBotCategory: '' },
    } as unknown as Request);

    expect(headers.get('x-aeci-cf-ray')).toBeNull();
    expect(headers.get('x-aeci-cf-verified-bot')).toBeNull();
    expect(headers.get('x-aeci-cf-verified-bot-category')).toBeNull();
  });

  it('copies cf-ray even when request.cf is absent', () => {
    // The ray is a header, so a `.cf`-less request must not lose it to the
    // early return that guards the `request.cf` fields.
    const headers = new Headers();
    applyCfContextHeaders(
      headers,
      new Request('https://www.aecintegrations.com/products', {
        headers: { 'cf-ray': '8f1e2d3c4b5a6978-SJC' },
      }),
    );
    expect([...headers.entries()]).toEqual([['x-aeci-cf-ray', '8f1e2d3c4b5a6978-SJC']]);
  });

  it('is a no-op when request.cf is absent (local dev / non-CF runtime)', () => {
    const headers = new Headers();
    applyCfContextHeaders(headers, new Request('https://api/api/page-views'));
    expect([...headers.keys()]).toEqual([]);
  });

  it('strips client-supplied x-aeci-cf-* on the proxied POST /api/page-views (anti-spoof)', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    await app.fetch(
      new Request('https://www.aecintegrations.com/api/page-views', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // A malicious client forging CF context — must not survive the proxy.
          'x-aeci-cf-country': 'SPOOF',
          'x-aeci-cf-bot-score': '99',
          'x-aeci-cf-as-organization': 'Definitely Not A Bot Inc.',
          'x-aeci-cf-ray': '0000000000000000-FAK',
          'x-aeci-cf-verified-bot': '1',
          'x-aeci-cf-verified-bot-category': 'Search Engine Crawler',
        },
        body: JSON.stringify({ route: '/products/procore' }),
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    // The test request carries no real request.cf, so the stripped spoof is not
    // replaced — the API Worker would see no (untrusted) CF context.
    expect(pv[0]!.headers.get('x-aeci-cf-country')).toBeNull();
    expect(pv[0]!.headers.get('x-aeci-cf-bot-score')).toBeNull();
    expect(pv[0]!.headers.get('x-aeci-cf-as-organization')).toBeNull();
    // AECI-1301 — the forged Ray ID and verified-bot claim go the same way. The
    // retired boolean header is still stripped (AECI-1348).
    expect(pv[0]!.headers.get('x-aeci-cf-ray')).toBeNull();
    expect(pv[0]!.headers.get('x-aeci-cf-verified-bot')).toBeNull();
    expect(pv[0]!.headers.get('x-aeci-cf-verified-bot-category')).toBeNull();
    // Body and method pass through unchanged — the browser POST is proxied, not
    // rebuilt, so the tracker's own `navigation: 'spa'` survives untouched.
    expect(pv[0]!.method).toBe('POST');
    expect(await pv[0]!.clone().json()).toEqual({ route: '/products/procore' });
  });

  it("carries the beacon POST's own cf-ray on the proxied POST /api/page-views (AECI-1301)", async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    const beacon = new Request('https://www.aecintegrations.com/api/page-views', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-ray': '1a2b3c4d5e6f7081-LHR',
        'x-aeci-cf-ray': '0000000000000000-FAK',
      },
      body: JSON.stringify({ route: '/products/procore', navigation: 'spa' }),
    });
    Object.defineProperty(beacon, 'cf', {
      value: { botManagement: { verifiedBot: false } },
    });
    // The retired verified-bot boolean is not forwarded (AECI-1348).
    await app.fetch(beacon, binding as unknown as Bindings, fakeExecutionContext());

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    expect(pv[0]!.headers.get('x-aeci-cf-ray')).toBe('1a2b3c4d5e6f7081-LHR');
    expect(pv[0]!.headers.get('x-aeci-cf-verified-bot')).toBeNull();
  });

  it('forwards a non-page-views /api/* request byte-for-byte (no CF rebuild)', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    const original = new Request('https://www.aecintegrations.com/api/health', {
      headers: { 'x-aeci-locale': 'en-US' },
    });
    await app.fetch(original, binding as unknown as Bindings, fakeExecutionContext());

    // With no trusted header to drop, the passthrough hands the raw request
    // straight to the binding.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(original);
  });

  // AECI-2376 — the API routes on the percent-decoded path, so the strip cannot
  // depend on the raw path matching a known route.
  it('replaces a forged writer stamp on a percent-encoded POST /api/page%2Dviews', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    await app.fetch(
      new Request('https://www.aecintegrations.com/api/page%2Dviews', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aeci-writer': 'ssr-arrival',
          'x-aeci-cf-country': 'SPOOF',
          'x-aeci-client-ip': '203.0.113.9',
          'x-aeci-cf-raw': 'Zm9yZ2Vk',
        },
        body: JSON.stringify({ route: '/products/procore' }),
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(calls).toHaveLength(1);
    const forwarded = calls[0]!;
    expect(forwarded.headers.get('x-aeci-writer')).toBe('browser-spa');
    expect(forwarded.headers.get('x-aeci-cf-country')).toBeNull();
    expect(forwarded.headers.get('x-aeci-client-ip')).toBeNull();
    expect(forwarded.headers.get('x-aeci-cf-raw')).toBeNull();
  });

  it('strips forged lead-capture geo on a percent-encoded POST /api/%73ubscribe', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    await app.fetch(
      new Request('https://www.aecintegrations.com/api/%73ubscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aeci-cf-city': 'Forged City' },
        body: JSON.stringify({ email: 'a@example.com' }),
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('x-aeci-cf-city')).toBeNull();
  });

  it('strips every trusted header from an ordinary /api/* passthrough', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    await app.fetch(
      new Request('https://www.aecintegrations.com/api/health', {
        headers: {
          'x-aeci-cf-country': 'SPOOF',
          'x-aeci-writer': 'ssr-arrival',
          'x-aeci-eyeball-url': 'https://evil.example/',
          'x-aeci-cf-not-yet-named': '1',
          'x-aeci-locale': 'en-US',
          cookie: 'sb-session=abc',
        },
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(calls).toHaveLength(1);
    const forwarded = calls[0]!;
    expect(forwarded.headers.get('x-aeci-cf-country')).toBeNull();
    expect(forwarded.headers.get('x-aeci-writer')).toBeNull();
    expect(forwarded.headers.get('x-aeci-eyeball-url')).toBeNull();
    expect(forwarded.headers.get('x-aeci-cf-not-yet-named')).toBeNull();
    // A client hint and the session cookie are not trusted headers, so they travel.
    expect(forwarded.headers.get('x-aeci-locale')).toBe('en-US');
    expect(forwarded.headers.get('cookie')).toBe('sb-session=abc');
  });
});

// ─── AECI-868: the arrival write's CF context is request.cf, never a header ──
//
// Companion to the gateway `cf`-merge tests in `cache-key-url.spec.ts`. Those
// prove the eyeball's `request.cf` survives the `ctx.exports` loopback; these
// prove what `Renderer` then does with it — that `firePageView` derives the
// trusted `x-aeci-cf-*` set from `request.cf` alone, so restoring the merge
// restores real metadata rather than forgeable metadata.
//
// The strip is structural here, not a `headers.delete()` call: `firePageView`
// builds a FRESH `Headers` for its subrequest and copies in only what it names
// (`applyCfContextHeaders`, `user-agent`, `referer`, `PAGE_VIEW_CLIENT_SIGNAL_HEADERS`,
// `cookie`). A client-supplied `x-aeci-cf-*` is in none of those sets, so it is
// never carried. The proxied `POST /api/page-views` path is different — it clones
// the caller's headers and therefore needs `withForwardedCfContext`'s explicit
// delete loop (tested above). Both are asserted because they are two mechanisms.

describe('SSR arrival page-view CF context (AECI-868)', () => {
  /** A document GET the gateway forwards and writes one arrival row for. */
  function documentGet(
    url: string,
    opts: { cf?: Record<string, unknown>; headers?: Record<string, string> } = {},
  ): Request {
    const request = new Request(url, { headers: opts.headers });
    if (opts.cf) Object.defineProperty(request, 'cf', { value: opts.cf });
    return request;
  }

  async function arrivalWrite(request: Request): Promise<Request> {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });
    await viaGateway(app, request, binding as unknown as Bindings, fakeExecutionContext());
    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    return pv[0]!;
  }

  it('overwrites a forged x-aeci-cf-* on a document GET with the real request.cf', async () => {
    const write = await arrivalWrite(
      documentGet('https://www.aecintegrations.com/products', {
        cf: { country: 'ID', asn: 23700, asOrganization: 'Biznet Networks' },
        headers: {
          // A scraper forging the trusted set on the DOCUMENT request, hoping the
          // SSR Worker copies its own inbound headers onto the analytics subrequest.
          'x-aeci-cf-asn': '15169',
          'x-aeci-cf-country': 'SPOOF',
          'x-aeci-cf-as-organization': 'Definitely Not A Bot Inc.',
          'x-aeci-cf-bot-score': '99',
          'x-aeci-cf-colo': 'SPOOF',
          'x-aeci-cf-tls-version': 'TLSv9.9',
          'x-aeci-cf-http-protocol': 'HTTP/9',
          'x-aeci-cf-ray': '0000000000000000-FAK',
          'x-aeci-cf-verified-bot': '1',
          'x-aeci-cf-verified-bot-category': 'Search Engine Crawler',
        },
      }),
    );

    // Every value is the edge's, not the client's.
    expect(write.headers.get('x-aeci-cf-asn')).toBe('23700');
    expect(write.headers.get('x-aeci-cf-country')).toBe('ID');
    expect(write.headers.get('x-aeci-cf-as-organization')).toBe('Biznet Networks');
    // And the fields `request.cf` did NOT carry are absent rather than forged —
    // `applyCfContextHeaders` sets a header exactly when the value exists, so the
    // API stores NULL instead of the attacker's string.
    expect(write.headers.get('x-aeci-cf-bot-score')).toBeNull();
    expect(write.headers.get('x-aeci-cf-colo')).toBeNull();
    expect(write.headers.get('x-aeci-cf-tls-version')).toBeNull();
    expect(write.headers.get('x-aeci-cf-http-protocol')).toBeNull();
    // AECI-1301 — no `cf-ray` and no verified-bot fields on the edge request, so
    // the forged copies are dropped rather than carried.
    expect(write.headers.get('x-aeci-cf-ray')).toBeNull();
    expect(write.headers.get('x-aeci-cf-verified-bot')).toBeNull();
    expect(write.headers.get('x-aeci-cf-verified-bot-category')).toBeNull();
  });

  it("carries the page load's cf-ray and verified-bot category on the arrival write (AECI-1301)", async () => {
    const write = await arrivalWrite(
      documentGet('https://www.aecintegrations.com/products', {
        cf: {
          asn: 15169,
          botManagement: { verifiedBot: true },
          verifiedBotCategory: 'Search Engine Crawler',
        },
        headers: {
          'cf-ray': '8f1e2d3c4b5a6978-SJC',
          'x-aeci-cf-ray': '0000000000000000-FAK',
        },
      }),
    );

    expect(write.headers.get('x-aeci-cf-ray')).toBe('8f1e2d3c4b5a6978-SJC');
    // AECI-1348 — the boolean is retired, so it is absent even when present on cf.
    expect(write.headers.get('x-aeci-cf-verified-bot')).toBeNull();
    expect(write.headers.get('x-aeci-cf-verified-bot-category')).toBe('Search Engine Crawler');
  });

  it('drops a forged x-aeci-cf-* entirely when there is no request.cf to replace it', async () => {
    const write = await arrivalWrite(
      documentGet('https://www.aecintegrations.com/products', {
        headers: { 'x-aeci-cf-asn': '15169', 'x-aeci-cf-country': 'SPOOF' },
      }),
    );

    // The failure mode this guards: a strip that only *overwrote* would leave the
    // forgery standing on a `.cf`-less request (local dev, a non-CF runtime, or a
    // future path that loses `cf` again — which is the AECI-868 defect itself).
    for (const name of Object.values(PAGE_VIEW_CF_HEADERS)) {
      expect(write.headers.get(name)).toBeNull();
    }
  });

  // The three shapes the AECI-868 outage made indistinguishable: a named crawler,
  // a person, and a shared-proxy pool. All three are supposed to store their ASN —
  // `cf_asn` is an input to `DATACENTER_ASNS` classification, the swarm/rotator
  // groupings and the §9.8 `(user_agent_hash, cf_asn)` visitor definition, and NONE
  // of those care whether the row is a bot. A check that only covered the browser
  // case would pass while the bot half of the split stayed blind.
  const SHAPES = [
    {
      name: 'a named-bot UA',
      ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      cf: { asn: 15169, country: 'US', asOrganization: 'GOOGLE' },
      asn: '15169',
    },
    {
      name: 'an ordinary browser',
      ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
      cf: { asn: 23700, country: 'ID', asOrganization: 'Biznet Networks' },
      asn: '23700',
    },
    {
      name: 'a shared-proxy request',
      ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      cf: { asn: 27411, country: 'LT', asOrganization: 'UAB code200' },
      asn: '27411',
    },
  ] as const;

  it.each(SHAPES)('stores cf_asn for $name', async ({ ua, cf, asn }) => {
    const write = await arrivalWrite(
      documentGet('https://www.aecintegrations.com/products', {
        cf: cf as unknown as Record<string, unknown>,
        headers: { 'user-agent': ua },
      }),
    );

    expect(write.headers.get('x-aeci-cf-asn')).toBe(asn);
    // The UA rides along too — the API hashes it, and `(user_agent_hash, cf_asn)`
    // is only a visitor pair when BOTH halves arrive.
    expect(write.headers.get('user-agent')).toBe(ua);
  });

  it('keeps one ASN across many user agents (the shared-proxy pool shape)', async () => {
    // A rotating-UA pool behind one exit network: `detectAsnRotators` groups on
    // `cf_asn` and is structurally blind to a NULL one, which is why the outage
    // zeroed every rotator ratio rather than lowering it.
    const uas = ['UA-alpha/1.0', 'UA-beta/2.0', 'UA-gamma/3.0'];
    const seen: (string | null)[] = [];
    for (const ua of uas) {
      const write = await arrivalWrite(
        documentGet('https://www.aecintegrations.com/products', {
          cf: { asn: 47544, country: 'PL', asOrganization: 'Rockion LLC' },
          headers: { 'user-agent': ua },
        }),
      );
      seen.push(write.headers.get('x-aeci-cf-asn'));
    }
    expect(seen).toEqual(['47544', '47544', '47544']);
  });
});

// ─── AECI-871: trusted writer provenance across the SSR→API binding ──────────
// `client_verdict` used to hand any body saying `navigation: 'spa'` the strongest
// verdict the system issues. `navigation` is client-controlled, so the SSR Worker
// now stamps WHICH of its two writers originated each write, on the same
// sole-writer / strip-then-set footing as `x-aeci-cf-*`.

describe('writer provenance for page-views (AECI-871)', () => {
  const postPageView = (headers: Record<string, string>) =>
    new Request('https://www.aecintegrations.com/api/page-views', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ route: '/products/procore', navigation: 'spa' }),
    });

  async function proxied(headers: Record<string, string> = {}) {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });
    await app.fetch(postPageView(headers), binding as unknown as Bindings, fakeExecutionContext());
    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    return pv[0]!;
  }

  it('stamps browser-spa on the proxied browser POST', async () => {
    expect((await proxied()).headers.get('x-aeci-writer')).toBe('browser-spa');
  });

  it('strips a client-supplied provenance header before setting its own', async () => {
    // The anti-spoof half. Without the strip a forged `ssr-arrival` would be judged
    // by the document-arrival rules instead of the same-origin fetch rules.
    const forwarded = await proxied({ 'x-aeci-writer': 'ssr-arrival' });
    expect(forwarded.headers.get('x-aeci-writer')).toBe('browser-spa');
  });

  it('preserves the browser request-shape headers the API now requires', async () => {
    // Load-bearing, and the reason this assertion exists at all: since AECI-871 a
    // `browser` verdict on an in-app hop needs BOTH the stamp and these headers. If
    // the passthrough ever stopped forwarding them, every SPA row would silently
    // drop to `unknown` with no test failing.
    const forwarded = await proxied({
      'sec-fetch-site': 'same-origin',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'accept-language': 'en-US,en;q=0.9',
    });
    expect(forwarded.headers.get('sec-fetch-site')).toBe('same-origin');
    expect(forwarded.headers.get('sec-fetch-dest')).toBe('empty');
    expect(forwarded.headers.get('sec-fetch-mode')).toBe('cors');
    expect(forwarded.headers.get('accept-language')).toBe('en-US,en;q=0.9');
  });

  it('leaves the body untouched — navigation is still stored, just no longer trusted', async () => {
    expect(await (await proxied()).clone().json()).toEqual({
      route: '/products/procore',
      navigation: 'spa',
    });
  });

  it('stamps ssr-arrival on the gateway arrival capture', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products'),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    expect(pv[0]!.headers.get('x-aeci-writer')).toBe('ssr-arrival');
  });

  it('cannot have an eyeball provenance header reach the SSR arrival write', async () => {
    // This path builds a fresh `Headers` rather than copying the eyeball's, and the
    // client-signal copy loop enumerates a closed list this name is not in — so the
    // forgery has no route in. Pinned because that is a property of the code, not a
    // guarantee of the header name.
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    await viaGateway(
      app,
      new Request('https://www.aecintegrations.com/products', {
        headers: { 'x-aeci-writer': 'browser-spa', 'sec-fetch-dest': 'document' },
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    expect(pv[0]!.headers.get('x-aeci-writer')).toBe('ssr-arrival');
    // The eyeball's own request-shape headers still ride along, unrenamed.
    expect(pv[0]!.headers.get('sec-fetch-dest')).toBe('document');
  });
});

// ─── AECI-200 review-route auth gate ───────────────────────────────────────

describe('isReviewPath (AECI-200)', () => {
  it('matches /products/:slug/review only', () => {
    expect(isReviewPath('/products/acme-build/review')).toBe(true);
    expect(isReviewPath('/products/x/review')).toBe(true);
  });

  it('does not match the detail page, listing, or other product sub-routes', () => {
    expect(isReviewPath('/products/acme-build')).toBe(false);
    expect(isReviewPath('/products')).toBe(false);
    expect(isReviewPath('/products/acme-build/claim')).toBe(false);
    expect(isReviewPath('/products/acme-build/review/extra')).toBe(false);
    expect(isReviewPath('/reviews')).toBe(false);
  });
});

describe('hasSessionCookie (AECI-200)', () => {
  function req(cookie?: string): Request {
    return new Request('https://www.aecintegrations.com/products/x/review', {
      headers: cookie ? { cookie } : {},
    });
  }

  it('detects a Supabase auth-token cookie (incl. chunked variants)', () => {
    expect(hasSessionCookie(req('sb-abcdef-auth-token=base64-xyz'))).toBe(true);
    expect(
      hasSessionCookie(req('sb-abcdef-auth-token.0=part0; sb-abcdef-auth-token.1=part1')),
    ).toBe(true);
    expect(hasSessionCookie(req('theme=dark; sb-proj-auth-token=tok'))).toBe(true);
  });

  it('returns false when no auth-token cookie is present', () => {
    expect(hasSessionCookie(req())).toBe(false);
    expect(hasSessionCookie(req('theme=dark'))).toBe(false);
    expect(hasSessionCookie(req('sb-proj-other=tok'))).toBe(false);
  });
});

describe('createApp review-route auth gate (AECI-200)', () => {
  it('redirects an unauthenticated visitor to /auth/login with a sanitized return path', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run for a logged-out visitor')),
    });

    const req = new Request('https://www.aecintegrations.com/products/acme-build/review', {
      headers: { cookie: 'theme=dark' }, // no session cookie
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      '/auth/login?return=%2Fproducts%2Facme-build%2Freview',
    );
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('carries the arrival params on the review and account bounce too (AECI-1208)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run for a logged-out visitor')),
    });

    const req = new Request('https://www.aecintegrations.com/account?ref=x&utm_source=email', {
      headers: { cookie: 'theme=dark' },
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      `/auth/login?return=${encodeURIComponent('/account?utm_source=email')}`,
    );
  });

  // AECI-2218: My stack is private. A logged-out visitor never reaches its render.
  it('bounces a logged-out /account/stack to login, no-store (AECI-2218)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run for a logged-out visitor')),
    });
    const req = new Request('https://www.aecintegrations.com/account/stack', {
      headers: { cookie: 'theme=dark' },
    });
    const env = { ...binding, MY_STACK_ENABLED: 'true' } as unknown as Bindings;
    const res = await app.fetch(req, env, fakeExecutionContext());
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/login?return=%2Faccount%2Fstack');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('matches /account and /account/stack only (AECI-2218)', () => {
    expect(isAccountPath('/account', true)).toBe(true);
    expect(isAccountPath('/account/', true)).toBe(true);
    expect(isAccountPath('/account/stack', true)).toBe(true);
    expect(isAccountPath('/account/stack/', true)).toBe(true);
    expect(isAccountPath('/account/stacks', true)).toBe(false);
    expect(isAccountPath('/account/stack/x', true)).toBe(false);
  });

  // AECI-2474: with the switch off, `/account/stack` is not a route, like `/account/nope`.
  it('matches /account but not /account/stack while My stack is off (AECI-2474)', () => {
    expect(isAccountPath('/account', false)).toBe(true);
    expect(isAccountPath('/account/', false)).toBe(true);
    expect(isAccountPath('/account/stack', false)).toBe(false);
    expect(isAccountPath('/account/stack/', false)).toBe(false);
  });

  // AECI-2474: with `MY_STACK_ENABLED` off on the SSR Worker, `/account/stack` must be
  // indistinguishable from `/account/nope`, signed in or out (`MY_STACK_SPEC.md` §1).
  describe('/account/stack and the My stack switch (AECI-2474)', () => {
    /** Stands in for Angular: `**` renders the not-found page unless the stack route matches. */
    function switchAwareRenderer(seen: boolean[]): SsrRenderer {
      return async (req, ctx) => {
        seen.push(ctx.myStackEnabled);
        const { pathname } = new URL(req.url);
        if (pathname === '/account/stack' && ctx.myStackEnabled) {
          return htmlResponse('<html><head><title>My stack</title></head><body></body></html>');
        }
        return htmlResponse(
          '<html><head><title>Not found · AEC Integrations</title></head><body></body></html>',
          404,
        );
      };
    }

    async function get(path: string, env: Record<string, unknown>, cookie: string) {
      const seen: boolean[] = [];
      const { binding } = recordingApiBinding();
      const app = createApp({ ssrRenderer: switchAwareRenderer(seen) });
      const req = new Request(`https://www.aecintegrations.com${path}`, { headers: { cookie } });
      const res = await app.fetch(
        req,
        { ...binding, ...env } as unknown as Bindings,
        fakeExecutionContext(),
      );
      return { res, body: await res.text(), seen };
    }

    const OFF_TIERS = [{}, { MY_STACK_ENABLED: 'false' }, { MY_STACK_ENABLED: 'TRUE' }];
    const VISITORS = [
      { who: 'signed out', cookie: 'theme=dark' },
      { who: 'signed in', cookie: 'sb-proj-auth-token=session' },
    ];

    it.each(OFF_TIERS.flatMap((env) => VISITORS.map((v) => ({ env, ...v }))))(
      '$who, env $env: /account/stack answers exactly as /account/nope',
      async ({ env, cookie }) => {
        const stack = await get('/account/stack', env, cookie);
        const nope = await get('/account/nope', env, cookie);

        expect(stack.res.status).toBe(404);
        expect(stack.res.status).toBe(nope.res.status);
        expect(stack.body).toBe(nope.body);
        expect(stack.body).not.toContain('My stack');
        expect(stack.res.headers.get('location')).toBeNull();
        expect(stack.res.headers.get('set-cookie')).toBeNull();
        expect([...stack.res.headers.entries()]).toEqual([...nope.res.headers.entries()]);
        // The render was told the switch is off, so Angular's route cannot match.
        expect(stack.seen).toEqual([false]);
      },
    );

    it('tells the render the switch is on when it is, and keeps the sign-in bounce', async () => {
      const signedIn = await get(
        '/account/stack',
        { MY_STACK_ENABLED: 'true' },
        'sb-proj-auth-token=session',
      );
      expect(signedIn.seen).toEqual([true]);
      expect(signedIn.res.status).toBe(200);

      const signedOut = await get('/account/stack', { MY_STACK_ENABLED: 'true' }, 'theme=dark');
      expect(signedOut.res.status).toBe(303);
      expect(signedOut.seen).toEqual([]);
    });

    it('tells a cacheable render the switch too, so a browse page can leave out the host', async () => {
      const off = await get('/products', { MY_STACK_ENABLED: 'false' }, 'theme=dark');
      const on = await get('/products', { MY_STACK_ENABLED: 'true' }, 'theme=dark');
      expect(off.seen).toEqual([false]);
      expect(on.seen).toEqual([true]);
    });
  });

  it('bounces a logged-out /welcome to login with the whole URL as return (AECI-1296)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run for a logged-out visitor')),
    });
    const req = new Request('https://www.aecintegrations.com/welcome?next=%2Fproducts', {
      headers: { cookie: 'theme=dark' },
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());
    expect(res.status).toBe(303);
    // `signInReturnPath` keeps only the arrival params, so `next` is dropped and
    // the user lands on bare `/welcome` after signing in.
    expect(res.headers.get('location')).toBe('/auth/login?return=%2Fwelcome');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('falls through to SSR when a session cookie is present', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR-OK', { status: 200 })) });

    const req = new Request('https://www.aecintegrations.com/products/acme-build/review', {
      headers: { cookie: 'sb-proj-auth-token=session' },
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('SSR-OK');
  });

  it('does not gate the product detail page (cacheable, public)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR-OK', { status: 200 })) });

    const req = new Request('https://www.aecintegrations.com/products/acme-build', {
      headers: { cookie: 'theme=dark' },
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('SSR-OK');
  });
});

describe('isAdminPath (AECI-203)', () => {
  it('matches /admin and everything under it', () => {
    expect(isAdminPath('/admin')).toBe(true);
    expect(isAdminPath('/admin/reviews')).toBe(true);
    expect(isAdminPath('/admin/reviews/anything/deep')).toBe(true);
  });

  it('does not match look-alike paths', () => {
    expect(isAdminPath('/administrator')).toBe(false);
    expect(isAdminPath('/admin-tools')).toBe(false);
    expect(isAdminPath('/products/admin')).toBe(false);
    expect(isAdminPath('/')).toBe(false);
  });
});

describe('createApp admin-surface anon gate (AECI-203)', () => {
  it('redirects a logged-out visitor to /auth/login with a sanitized return path', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run for a logged-out visitor')),
    });

    const req = new Request('https://www.aecintegrations.com/admin', {
      headers: { cookie: 'theme=dark' }, // no session cookie
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/login?return=%2Fadmin');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('redirects a logged-out visitor on a deep admin path too', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run')),
    });

    const req = new Request('https://www.aecintegrations.com/admin/reviews', {
      headers: { cookie: 'theme=light' },
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/login?return=%2Fadmin%2Freviews');
  });

  it('falls through to SSR when a session cookie is present (role check happens in the resolver)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR-OK', { status: 200 })) });

    const req = new Request('https://www.aecintegrations.com/admin', {
      headers: { cookie: 'sb-proj-auth-token=session' },
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('SSR-OK');
  });

  it('is GET-only — a non-GET admin request is not redirected to login', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR-OK', { status: 200 })) });

    // No real POST handler under /admin besides the earlier-registered
    // /admin/purge, so this falls through to SSR rather than a login bounce.
    const req = new Request('https://www.aecintegrations.com/admin/not-purge', {
      method: 'POST',
      headers: { cookie: 'theme=dark' }, // no session cookie
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).not.toBe(303);
  });
});

describe('isVendorPath (AECI-520)', () => {
  it('matches /vendor and everything under it', () => {
    expect(isVendorPath('/vendor')).toBe(true);
    expect(isVendorPath('/vendor/products')).toBe(true);
    expect(isVendorPath('/vendor/products/revit/edit')).toBe(true);
  });

  it('does NOT match the public /vendors detail surface', () => {
    // The whole reason the portal prefix is singular. `/vendors/:slug` is a
    // cacheable public page; gating it would put a login wall on the catalog.
    expect(isVendorPath('/vendors')).toBe(false);
    expect(isVendorPath('/vendors/autodesk')).toBe(false);
  });

  it('does not match look-alike paths', () => {
    expect(isVendorPath('/vendor-portal')).toBe(false);
    // AECI-1283 — the public vendor landing page must stay cacheable and anon-open.
    expect(isVendorPath('/vendor-program')).toBe(false);
    expect(isVendorPath('/vendor-program/list-your-product')).toBe(false);
    expect(isVendorPath('/products/vendor')).toBe(false);
    expect(isVendorPath('/')).toBe(false);
  });
});

describe('createApp vendor-portal anon gate + cacheability (AECI-520)', () => {
  it('redirects a logged-out visitor to /auth/login with a sanitized return path', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run for a logged-out visitor')),
    });

    const req = new Request('https://www.aecintegrations.com/vendor', {
      headers: { cookie: 'theme=dark' }, // no session cookie
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/login?return=%2Fvendor');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('carries the arrival params, and only those, through the bounce (AECI-1208)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(new Response('SSR shouldn’t run for a logged-out visitor')),
    });

    const req = new Request(
      'https://www.aecintegrations.com/vendor/acme?utm_source=email&utm_campaign=seat_invite&n=42&tab=x&token=t',
      { headers: { cookie: 'theme=dark' } },
    );
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      `/auth/login?return=${encodeURIComponent('/vendor/acme?utm_source=email&utm_campaign=seat_invite&n=42')}`,
    );
  });

  it('falls through to SSR when a session cookie is present (role check is the resolver’s)', async () => {
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR-OK', { status: 200 })) });

    const req = new Request('https://www.aecintegrations.com/vendor/products', {
      headers: { cookie: 'sb-proj-auth-token=session' },
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('SSR-OK');
  });

  it('never edge-caches a /vendor page and emits no Cache-Tag', async () => {
    // The portal renders one vendor's private data. The native cache is keyed by
    // URL, not cookie, so a cached /vendor page would serve the first vendor's
    // dashboard to the next one. It is non-cacheable by fail-closed default —
    // this pins that nobody adds it to ROUTE_CACHE_PATTERNS by accident.
    expect(isCacheableRoute(new URL('https://www.aecintegrations.com/vendor'))).toBe(false);
    expect(isCacheableRoute(new URL('https://www.aecintegrations.com/vendor/products'))).toBe(
      false,
    );

    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: fixedRenderer(new Response('SSR-OK', { status: 200 })) });
    const req = new Request('https://www.aecintegrations.com/vendor', {
      headers: { cookie: 'sb-proj-auth-token=session' },
    });
    const res = await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(res.headers.get('cache-tag')).toBeNull();
    expect(res.headers.get('cache-control')).toContain('no-store');
  });

  it('leaves the PUBLIC /vendors/:slug page cacheable', async () => {
    expect(isCacheableRoute(new URL('https://www.aecintegrations.com/vendors/autodesk'))).toBe(
      true,
    );
  });
});

describe('createApp authenticated-SSR cookie neutrality (AECI-203)', () => {
  // A renderer that makes an authenticated API read through the request context,
  // so we can assert WHICH branch's client (cookie-forwarding vs cookie-free) the
  // resolver got. The recording binding captures the outbound `/api/probe` call.
  function apiProbeRenderer(): SsrRenderer {
    return async (_req, ctx) => {
      await ctx.api.request('/api/probe').catch(() => undefined);
      return new Response('SSR-OK', { status: 200, headers: { 'content-type': 'text/plain' } });
    };
  }

  function probeCookie(calls: Request[]): string | null {
    const probe = calls.find((r) => new URL(r.url).pathname === '/api/probe');
    if (!probe) throw new Error('expected the renderer to call /api/probe');
    return probe.headers.get('cookie');
  }

  it('forwards the session cookie to the API on a NON-cacheable route (/admin)', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: apiProbeRenderer() });

    const req = new Request('https://www.aecintegrations.com/admin', {
      headers: { cookie: 'sb-proj-auth-token=session; theme=dark' },
    });
    await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(probeCookie(calls)).toBe('sb-proj-auth-token=session; theme=dark');
  });

  it('does NOT forward the session cookie to the API on a CACHEABLE route (/)', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: apiProbeRenderer() });

    // The session cookie survives into the SSR render (it is not visitor-state),
    // but the cacheable branch's API client must never carry it — else a
    // per-user response could be written to the shared edge cache.
    const req = new Request('https://www.aecintegrations.com/', {
      headers: { cookie: 'sb-proj-auth-token=session' },
    });
    await app.fetch(req, binding as unknown as Bindings, fakeExecutionContext());

    expect(probeCookie(calls)).toBeNull();
  });
});

describe('createApp server-side session refresh on authenticated surfaces', () => {
  const SUPABASE = { SUPABASE_URL: 'https://proj.supabase.co', SUPABASE_ANON_KEY: 'anon' };
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  function expiredSessionCookie(): string {
    const session = {
      access_token: 'access-old',
      refresh_token: 'refresh-old',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: nowSeconds() - 60,
      user: { id: 'u1', aud: 'authenticated', app_metadata: {}, user_metadata: {} },
    };
    return `sb-proj-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
  }

  function stubGoTrue() {
    const goTrue = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({
        access_token: 'access-new',
        refresh_token: 'refresh-new',
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: nowSeconds() + 3600,
        user: { id: 'u1', aud: 'authenticated', app_metadata: {}, user_metadata: {} },
      }),
    );
    vi.stubGlobal('fetch', goTrue);
    return goTrue;
  }

  function probeRenderer(): SsrRenderer {
    return async (_req, ctx) => {
      await ctx.api.request('/api/probe').catch(() => undefined);
      return new Response('SSR-OK', { status: 200 });
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refreshes an expired /admin session before SSR and hands the new cookie back', async () => {
    const goTrue = stubGoTrue();
    const { binding, calls } = recordingApiBinding();
    const app = createApp({ ssrRenderer: probeRenderer() });

    const req = new Request('https://www.aecintegrations.com/admin/claims', {
      headers: { cookie: expiredSessionCookie() },
    });
    const res = await app.fetch(
      req,
      { ...binding, ...SUPABASE } as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(200);
    expect(goTrue).toHaveBeenCalledOnce();
    const probe = calls.find((r) => new URL(r.url).pathname === '/api/probe');
    const forwarded = decodeURIComponent(probe?.headers.get('cookie') ?? '');
    const payload = forwarded.replace(/^sb-proj-auth-token=base64-/, '');
    expect(Buffer.from(payload, 'base64url').toString('utf8')).toContain('access-new');
    expect(res.headers.getSetCookie().some((c) => c.startsWith('sb-proj-auth-token='))).toBe(true);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('never refreshes on a cacheable route', async () => {
    const goTrue = stubGoTrue();
    const { binding } = recordingApiBinding();
    const app = createApp({ ssrRenderer: probeRenderer() });

    const req = new Request('https://www.aecintegrations.com/', {
      headers: { cookie: expiredSessionCookie() },
    });
    const res = await app.fetch(
      req,
      { ...binding, ...SUPABASE } as unknown as Bindings,
      fakeExecutionContext(),
    );

    expect(goTrue).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});

describe('raw page-view store headers (AECI-1384)', () => {
  it('sets the whole request.cf, the full URL and the client IP on the SSR arrival write', async () => {
    const { binding, calls } = recordingApiBinding();
    const app = createApp({
      ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
    });

    const request = new Request('https://www.aecintegrations.com/products?utm_source=li', {
      headers: {
        'cf-connecting-ip': '203.0.113.9',
        // `0` is no privacy signal (AECI-1386), so the full raw-store set travels.
        'sec-gpc': '0',
        'sec-ch-ua-platform': '"macOS"',
        'x-forwarded-for': '198.51.100.1',
      },
    });
    const cf = { country: 'BR', city: 'São Paulo', asn: 28573 };
    Object.defineProperty(request, 'cf', { value: cf });
    await viaGateway(app, request, binding as unknown as Bindings, fakeExecutionContext());

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    const h = pv[0]!.headers;
    expect(decodeCfRaw(h.get(PAGE_VIEW_RAW_HEADERS.cfRaw))).toEqual(cf);
    expect(h.get(PAGE_VIEW_RAW_HEADERS.eyeballUrl)).toBe(
      'https://www.aecintegrations.com/products?utm_source=li',
    );
    expect(h.get(PAGE_VIEW_RAW_HEADERS.clientIp)).toBe('203.0.113.9');
    expect(h.get('sec-gpc')).toBe('0');
    expect(h.get('sec-ch-ua-platform')).toBe('"macOS"');
    // IP headers are never forwarded under their own names; only the owned copy.
    expect(h.get('x-forwarded-for')).toBeNull();
    expect(h.get('cf-connecting-ip')).toBeNull();
    // The body's path stays pathname-only.
    expect(await pv[0]!.clone().json()).toMatchObject({ path: '/products' });
  });

  it('strips client-supplied raw-store headers on the proxy path and sets its own cf, no URL', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    const beacon = new Request('https://www.aecintegrations.com/api/page-views', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '203.0.113.9',
        [PAGE_VIEW_RAW_HEADERS.cfRaw]: encodeCfRaw({ forged: true }) as string,
        [PAGE_VIEW_RAW_HEADERS.eyeballUrl]: 'https://evil.test/',
        [PAGE_VIEW_RAW_HEADERS.clientIp]: '10.0.0.1',
      },
      body: JSON.stringify({ route: '/products/procore', navigation: 'spa' }),
    });
    Object.defineProperty(beacon, 'cf', { value: { country: 'US', city: 'Zürich' } });
    await app.fetch(beacon, binding as unknown as Bindings, fakeExecutionContext());

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    const h = pv[0]!.headers;
    expect(decodeCfRaw(h.get(PAGE_VIEW_RAW_HEADERS.cfRaw))).toEqual({
      country: 'US',
      city: 'Zürich',
    });
    expect(h.get(PAGE_VIEW_RAW_HEADERS.eyeballUrl)).toBeNull();
    expect(h.get(PAGE_VIEW_RAW_HEADERS.clientIp)).toBe('203.0.113.9');
  });

  it('drops a forged cf header on the proxy path when the runtime has no request.cf', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    await app.fetch(
      new Request('https://www.aecintegrations.com/api/page-views', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PAGE_VIEW_RAW_HEADERS.cfRaw]: encodeCfRaw({ forged: true }) as string,
          [PAGE_VIEW_RAW_HEADERS.clientIp]: '10.0.0.1',
        },
        body: JSON.stringify({ route: '/products/procore' }),
      }),
      binding as unknown as Bindings,
      fakeExecutionContext(),
    );

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv[0]!.headers.get(PAGE_VIEW_RAW_HEADERS.cfRaw)).toBeNull();
    expect(pv[0]!.headers.get(PAGE_VIEW_RAW_HEADERS.clientIp)).toBeNull();
  });
});

describe('privacy signal on the page-view writes (AECI-1386)', () => {
  it.each([
    ['sec-gpc', '1'],
    ['dnt', '1'],
  ])(
    'SSR arrival with %s: %s still fires, with no raw-store headers and only the signal forwarded',
    async (name, value) => {
      const { binding, calls } = recordingApiBinding();
      const app = createApp({
        ssrRenderer: fixedRenderer(htmlResponse('<html>index</html>')),
      });

      const request = new Request('https://www.aecintegrations.com/products?utm_source=li', {
        headers: {
          'cf-connecting-ip': '203.0.113.9',
          [name]: value,
          'sec-ch-ua-platform': '"macOS"',
          'accept-encoding': 'gzip, br',
          via: '1.1 proxy',
          'user-agent': 'Mozilla/5.0 Chrome/128.0.0.0',
          'sec-fetch-dest': 'document',
          referer: 'https://www.google.com/',
          cookie: 'sb-x=1',
        },
      });
      Object.defineProperty(request, 'cf', {
        value: { country: 'FR', city: 'Lyon', asn: 3215 },
      });
      const res = await viaGateway(
        app,
        request,
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );

      // The rendered response is untouched by the signal.
      expect(await res.text()).toContain('index');
      expect(res.headers.get('vary') ?? '').not.toMatch(/sec-gpc|dnt/i);

      const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
      expect(pv).toHaveLength(1);
      const h = pv[0]!.headers;
      expect(h.get(PAGE_VIEW_RAW_HEADERS.cfRaw)).toBeNull();
      expect(h.get(PAGE_VIEW_RAW_HEADERS.eyeballUrl)).toBeNull();
      expect(h.get(PAGE_VIEW_RAW_HEADERS.clientIp)).toBeNull();
      // From the arrival forward list, only the signal itself.
      expect(h.get(name)).toBe(value);
      expect(h.get('sec-ch-ua-platform')).toBeNull();
      expect(h.get('accept-encoding')).toBeNull();
      expect(h.get('via')).toBeNull();
      // What the API still needs in memory for its verdicts.
      expect(h.get('user-agent')).toBe('Mozilla/5.0 Chrome/128.0.0.0');
      expect(h.get('sec-fetch-dest')).toBe('document');
      expect(h.get('referer')).toBe('https://www.google.com/');
      expect(h.get('cookie')).toBe('sb-x=1');
      expect(h.get(PAGE_VIEW_CF_HEADERS.country)).toBe('FR');
    },
  );

  it('proxy path with sec-gpc: 1 strips forged raw-store headers and sets none of its own', async () => {
    const { binding, calls } = recordingApiBinding(new Response(null, { status: 204 }));
    const app = createApp({ ssrRenderer: vi.fn() as unknown as SsrRenderer });

    const beacon = new Request('https://www.aecintegrations.com/api/page-views', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '203.0.113.9',
        'sec-gpc': '1',
        [PAGE_VIEW_RAW_HEADERS.cfRaw]: encodeCfRaw({ forged: true }) as string,
        [PAGE_VIEW_RAW_HEADERS.eyeballUrl]: 'https://evil.test/',
        [PAGE_VIEW_RAW_HEADERS.clientIp]: '10.0.0.1',
      },
      body: JSON.stringify({ route: '/products/procore', navigation: 'spa' }),
    });
    Object.defineProperty(beacon, 'cf', { value: { country: 'US', city: 'Zürich' } });
    await app.fetch(beacon, binding as unknown as Bindings, fakeExecutionContext());

    const pv = calls.filter((r) => new URL(r.url).pathname === '/api/page-views');
    expect(pv).toHaveLength(1);
    const h = pv[0]!.headers;
    expect(h.get(PAGE_VIEW_RAW_HEADERS.cfRaw)).toBeNull();
    expect(h.get(PAGE_VIEW_RAW_HEADERS.eyeballUrl)).toBeNull();
    expect(h.get(PAGE_VIEW_RAW_HEADERS.clientIp)).toBeNull();
    expect(h.get('sec-gpc')).toBe('1');
    expect(h.get(PAGE_VIEW_CF_HEADERS.country)).toBe('US');
    expect(h.get(PAGE_VIEW_WRITER_HEADER)).toBe('browser-spa');
  });
});

// ─── AECI-2025: a page never fails on its Cache-Tag list ───────────────────

describe('createApp Cache-Tag overflow tiers (AECI-2025)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn().mockResolvedValue(new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchSpy);
    resetTierBLogSampling();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function envWithTelemetry(): Bindings {
    const { binding } = recordingApiBinding();
    return {
      ...binding,
      POSTHOG_PROJECT_KEY: 'phc_test_token',
      ENV: 'staging',
    } as unknown as Bindings;
  }

  function truncatedMetricPosts(): number {
    return fetchSpy.mock.calls.filter(
      (call) =>
        String(call[0]).endsWith('/i/v1/metrics') &&
        String(call[1]!.body).includes('aeci.cache.tags.truncated'),
    ).length;
  }

  const uuid = (i: number): string => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;

  /** A product page pushing `n` partner rows of four embedded entities each. */
  function partnerRenderer(n: number): SsrRenderer {
    return async (_req, ctx) => {
      ctx.embedded.push({ type: 'vendor', slug: 'procore-technologies', lead: true });
      for (let i = 0; i < n; i++) {
        const pad = String(i).padStart(4, '0');
        ctx.embedded.push({ type: 'integration', id: uuid(i) });
        ctx.embedded.push({ type: 'integration', id: uuid(100_000 + i) });
        ctx.embedded.push({ type: 'product', slug: `partner-product-number-${pad}` });
        ctx.embedded.push({ type: 'vendor', slug: `partner-vendor-${pad}` });
      }
      return new Response('<html>product</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
  }

  async function get(renderer: SsrRenderer): Promise<Response> {
    const app = createApp({ ssrRenderer: renderer });
    return app.fetch(
      new Request('https://www.aecintegrations.com/products/procore'),
      envWithTelemetry(),
      fakeExecutionContext(),
    );
  }

  function truncatedLogs(): string[] {
    return fetchSpy.mock.calls
      .filter((call) => String(call[0]).endsWith('/i/v1/logs'))
      .map((call) => String(call[1]!.body))
      .filter((body) => body.includes('aeci.cache.tags.truncated'));
  }

  it('Tier A: a 400-partner page returns 200, cached for 60 s with a cut tag list', async () => {
    const res = await get(partnerRenderer(400));
    expect(res.status).toBe(200);
    const tag = res.headers.get('Cache-Tag')!;
    expect(tag.length).toBeLessThanOrEqual(16_384);
    expect(tag.split(',').length).toBeLessThanOrEqual(1_000);
    expect(tag).toContain('product:partner-product-number-0399');
    expect(res.headers.get('Cache-Control')).toBe(
      'public, max-age=0, s-maxage=60, stale-while-revalidate=60, stale-if-error=86400',
    );
    expect(res.headers.get('Vary')).toBe('Accept-Language');
    expect(await res.text()).toBe('<html>product</html>');

    const metric = otlpMetric(fetchSpy, 'aeci.cache.tags.truncated');
    expect(metric?.type).toBe(1);
    expect(metric!.tags).toEqual(
      expect.arrayContaining(['route_class:detail', 'reason:degraded_ttl']),
    );
    const logs = truncatedLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('degraded_ttl');
    expect(logs[0]).toContain('/products/procore');
    expect(logs[0]).toContain('integration:800');
  });

  it('Tier B: a 600-partner page returns 200 and is not edge-cached', async () => {
    const res = await get(partnerRenderer(600));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Cache-Tag')).toBeNull();
    // Still a public page: the SEO and security header set is on it.
    expect(res.headers.get('Vary')).toBe('Accept-Language');
    expect(res.headers.get('Content-Security-Policy')).toBe(CONTENT_SECURITY_POLICY);
    expect(await res.text()).toBe('<html>product</html>');

    const metric = otlpMetric(fetchSpy, 'aeci.cache.tags.truncated');
    expect(metric!.tags).toEqual(
      expect.arrayContaining(['route_class:detail', 'reason:uncacheable_product_tags_dropped']),
    );
    expect(truncatedLogs()[0]).toContain('uncacheable_product_tags_dropped');
  });

  it('Tier B: counts every render but logs a path once per interval', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 24, 12));
    for (let i = 0; i < 3; i++) await get(partnerRenderer(600));
    expect(truncatedMetricPosts()).toBe(3);
    expect(truncatedLogs()).toHaveLength(1);

    now.mockReturnValue(Date.UTC(2026, 10, 24, 12) + TIER_B_LOG_INTERVAL_MS);
    await get(partnerRenderer(600));
    expect(truncatedMetricPosts()).toBe(4);
    const logs = truncatedLogs();
    expect(logs).toHaveLength(2);
    // The second line says how many renders the sample skipped.
    expect(logs[1]).toContain('skipped_since_last_log');
    expect(logs[1]).toMatch(/skipped_since_last_log[^0-9]*2/);
  });

  it('Tier A logs every render', async () => {
    await get(partnerRenderer(400));
    await get(partnerRenderer(400));
    expect(truncatedLogs()).toHaveLength(2);
  });

  it('a normal page keeps the 15-minute TTL and its full tag list, and logs nothing', () =>
    onQuietClock(async () => {
      const res = await get(partnerRenderer(20));
      expect(res.headers.get('Cache-Control')).toBe(
        'public, max-age=0, s-maxage=900, stale-while-revalidate=60, stale-if-error=86400',
      );
      expect(res.headers.get('Cache-Tag')!.split(',')).toHaveLength(2 + 1 + 20 * 4);
      expect(otlpMetric(fetchSpy, 'aeci.cache.tags.truncated')).toBeUndefined();
      expect(truncatedLogs()).toEqual([]);
    }));
});

describe('tagOverflowTtl (AECI-2025)', () => {
  it('caps the edge at 60 s, the browser at 0, and stale-while-revalidate at 60 s', () => {
    expect(TAG_OVERFLOW_TTL).toEqual({ edge: 60, browser: 0 });
    expect(
      tagOverflowTtl({ edge: 900, browser: 300, staleWhileRevalidate: 120, staleIfError: 86_400 }),
    ).toEqual({ edge: 60, browser: 0, staleWhileRevalidate: 60, staleIfError: 86_400 });
  });

  it('keeps a shorter TTL, and adds no stale-while-revalidate a route did not have', () => {
    expect(tagOverflowTtl({ edge: 30, browser: 0 })).toEqual({ edge: 30, browser: 0 });
  });

  // The runtime applies `tagOverflowTtl` to what `legalPageTtl` returns. Whichever is
  // smaller wins, in both directions.
  describe('composed after legalPageTtl', () => {
    const DETAIL_TTL = { edge: 900, browser: 0, staleWhileRevalidate: 60, staleIfError: 86_400 };
    const entry: LegalUpcomingEntry = {
      slug: 'vendor-terms',
      version: '1.4',
      effectiveOn: '2027-03-31',
    };
    const moment = Date.UTC(2027, 2, 31, 12);

    it('the legal cap wins when the moment is under 60 s away', () => {
      const legal = legalPageTtl(
        DETAIL_TTL,
        '/products/procore',
        moment - 30_000,
        false,
        [entry],
        [],
      );
      expect(legal.edge).toBe(30);
      expect(tagOverflowTtl(legal)).toEqual({ ...DETAIL_TTL, edge: 30, browser: 0 });
    });

    it('the overflow TTL wins when the moment is further away', () => {
      const legal = legalPageTtl(
        DETAIL_TTL,
        '/products/procore',
        moment - 600_000,
        false,
        [entry],
        [],
      );
      expect(legal.edge).toBe(600);
      expect(tagOverflowTtl(legal)).toEqual({ ...DETAIL_TTL, edge: 60, browser: 0 });
    });

    it('an uncertain legal page with a cut tag list leaves on a minute, through the app', async () => {
      const { binding } = recordingApiBinding();
      const renderer: SsrRenderer = async (_req, ctx) => {
        ctx.legalStateUncertain = true;
        for (let i = 0; i < 1_200; i++) ctx.embedded.push({ type: 'integration', id: `i-${i}` });
        return htmlResponse('<html>legal</html>');
      };
      const res = await createApp({ ssrRenderer: renderer }).fetch(
        new Request('https://www.aecintegrations.com/legal/vendor-terms'),
        binding as unknown as Bindings,
        fakeExecutionContext(),
      );
      // The static legal route has no stale-while-revalidate, and the cap adds none.
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=60');
      expect(res.headers.get('Cache-Tag')!.split(',').length).toBeLessThanOrEqual(1_000);
    });
  });
});
