/**
 * Pure (Angular-free) runtime for the SSR Worker — route classification,
 * cookie hygiene, edge cache integration, and Hono wiring. Lives in its own
 * module so it can be unit-tested under plain-Node Vitest without booting
 * Angular. The Worker entry (`server.ts`) imports `createApp` from here and
 * supplies the Angular renderer.
 *
 * Two contracts pinned in `AGENTS.md` and `docs/CACHE_STRATEGY.md` govern this
 * module. Get either wrong and the production edge cache breaks in ways that are
 * hard to detect from staging:
 *
 *   1. Native Cloudflare Workers Cache (WC-3 / AECI-317) sits *in front of* this
 *      Worker: the platform stores each cacheable response from its
 *      `Cache-Control` (`public, s-maxage=…`) and serves future HITs without ever
 *      running the Worker (there is no hand-rolled `caches.default` match/put).
 *      The cache key is URL-based (path + query string + Worker version), NOT
 *      cookies — so if SSR read a per-visitor cookie and baked it into HTML, the
 *      first visitor's render would be served to everyone. So: on the cacheable
 *      branch, strip visitor-state cookies *before* invoking SSR and keep the API
 *      client cookie-free. `VISITOR_STATE_COOKIES` is empty today, but the
 *      stripping mechanism stays as cache-pollution infrastructure. We still
 *      emit `Cache-Tag` (per-route, for queue purge, WC-5) and a
 *      `Vary: Accept-Language` advertisement. Locale variance is already
 *      segmented by URL prefix (see §7 and `server/seo-headers.ts`). ADR 0020.
 *
 *   2. Returning HTTP 200 with a "not found" body and a normal TTL causes the
 *      edge to pin the not-found response. New entities stay invisible until
 *      TTL expiry. So: 404s carry HTTP 404 and a ≤60s TTL.
 *
 * ROUTE CLASSIFICATION MATRIX
 * ────────────────────────────────────────────────────────────────────────────
 * CACHEABLE (cookies stripped, edge-cached with route-specific TTL):
 *   /                                       → 15min edge / 5min browser
 *   /products                               → 5min  edge / 0     browser  (§8.3)
 *   /products/:slug, /vendors/:slug,
 *     /products/:slug/integrations/:other   → 15min edge / 0     browser  (§8.3)
 *   /categories[/*], /audiences[/*],
 *     /phases[/*], /trades[/*]              → 5min  edge / 0     browser
 *   /disciplines, /disciplines/:slug        → 301 → /audiences[/:slug] (AECI-121)
 *   /vendors, /integrations                 → 301 → /products (AECI-165)
 *   /integrations/:id                       → 301 → its pair page (AECI-294)
 *   /about, /updates, /roadmap, /methodology, /accessibility,
 *     /vendor-program[/list-your-product],
 *     /legal/*, /docs[/*]                   → 24hr edge / 1hr  browser
 *
 * NON-CACHEABLE (cookies pass through unchanged, no edge cache, no s-maxage):
 *   /api/*       — forwarded raw to `env.API.fetch` (AECI-30 service binding);
 *                  Supabase session cookies MUST survive this path. This covers
 *                  `/api/admin/*` and `/api/vendor/*` with no special case: the
 *                  prefix is one byte-for-byte passthrough, and the API Worker's
 *                  `requireAdmin()` / `requireVendor()` guards are the real
 *                  enforcement point.
 *   /auth/*      — login / magic-link / OAuth callback all read session state.
 *   /account*    — user-specific.
 *   /welcome     — the first-sign-in "About you" form (AECI-1296); user-specific,
 *                  anon GETs bounce to login like `/account`.
 *   /admin*      — admin-only; anon GETs bounce to login (AECI-203).
 *   /vendor*     — the Stage 2 vendor portal; vendor-specific, anon GETs bounce
 *                  to login (AECI-520). NOTE the singular prefix — the PUBLIC
 *                  `/vendors/:slug` detail page is a different, cacheable route.
 *   /search      — query-string explosion, per §9.2 not cached.
 *   <unknown>    — fail closed (`private, no-store`). A new page is
 *                  non-cacheable until it's explicitly added to the matcher
 *                  table; safer than the inverse.
 *
 * 404s on a non-cacheable path are the one exception (AECI-62): they get
 * `NOT_FOUND_TTL` + `route:404`. That exception skips `/auth`, `/account`,
 * `/welcome`, `/admin`, `/vendor`, `/search` and the email token pages
 * (`isNeverCacheablePath`, AECI-1442, AECI-1848): a 404 there stays
 * `private, no-store`.
 *
 * Locale prefixes from `LOCALES` are stripped before classification so the
 * matcher table stays single-source as locales are added. The `LOCALES`
 * constant MUST match `angular.json` `i18n.locales`; both files change
 * together (§7a.3a).
 *
 * When extending: add the new route pattern to `ROUTE_CACHE_PATTERNS`, update
 * the matrix above, and consider whether the new route needs to be exempted
 * from cookie stripping (i.e. added to the non-cacheable list instead).
 *
 * A page rendered near a legal notice's window boundary gets a shorter TTL
 * (`capTtlAtLegalNoticeBoundary`, AECI-1592, `CACHE_STRATEGY.md` §4). Every page
 * also ends at the next effective moment of an upcoming legal version, and a
 * `/legal/*` page is cached for a minute when the in-force read failed
 * (`legalPageTtl`, AECI-1689).
 */

import {
  defaultIntegrationContext,
  encodeCfRaw,
  hasPrivacySignal,
  isSpeculativeRequest,
  isUntrackedRoute,
  LANDING_CF_HEADERS,
  parseLandingPath,
  PAGE_VIEW_ARRIVAL_FORWARD_HEADERS,
  PAGE_VIEW_CF_HEADERS,
  PAGE_VIEW_CLIENT_SIGNAL_HEADERS,
  PAGE_VIEW_RAW_HEADERS,
  PAGE_VIEW_RETIRED_CF_HEADERS,
  PAGE_VIEW_WRITER_HEADER,
  PAGE_VIEW_WRITERS,
  PRIVACY_SIGNAL_HEADERS,
  SITEMAP_FRAGMENT_HEADERS,
} from '@aeci/shared';
import { isHeldRegionCountry } from '@aeci/shared/api/held-region';
import type { IntegrationDetailResponse, PageViewPayload, TaxonomyResponse } from '@aeci/shared';
import { isPublicSite } from '@aeci/shared/deploy-env';
import { discardResponseBody } from '@aeci/shared/response-drain';
import { Hono } from 'hono';
import type { Context } from 'hono';

import { ACCESSIBILITY_STATEMENT_PUBLISHED } from './app/accessibility/accessibility-published';
import {
  cacheKeyParamsForPath,
  cacheKeyQuery,
  isAdminPath,
  isAudiencesPath,
  isCategoriesPath,
  isListingPath,
  isNeverCacheablePath,
  isPairPagePath,
  isPhasesPath,
  isProductsIndexPath,
  isTradesPath,
  isVendorPath,
} from './app/core/route-cache-key';
import { nextLegalEffectiveMomentMs } from './app/legal/legal-in-force-state';
import { LEGAL_UPCOMING, type LegalUpcomingEntry } from './app/legal/legal-manifest';
import { LEGAL_NOTICES, nextLegalNoticeBoundaryMs } from './app/legal/legal-notices';
import type { WebEnv } from './env';
import { logToPosthog, submitCount, submitDistribution } from './server-posthog';
import { createServerApiClient, isServerApiError } from './server-api-client';
import {
  NO_TERMS,
  hasLegacyFilterParams,
  legacyFilterLocation,
} from './server/legacy-filter-redirect';
import {
  cacheTagInputsForPath,
  composeCacheTags,
  type CacheTagComposition,
  type CacheTagEntity,
  type CacheTagInputs,
} from './server/cache-tags';
import { createRequestContext, type AeciRequestContext } from './server/request-context';
import { webMyStackEnabled } from './my-stack-bootstrap-inject';
import { buildLlmsTxt } from './server/llms';
import { buildRobotsTxt } from './server/robots';
import { NOINDEX_DIRECTIVE, indexingAllowed, pathForcesNoindex } from './server/robots-policy';
import { applySecurityHeaders, applySeoHeaders } from './server/seo-headers';
import { createAdminPurgeHandler } from './server/routes/admin-purge';
import {
  createAuthCallbackHandler,
  signInReturnPath,
  termsAcceptSignInReturnPath,
} from './server/routes/auth-callback';
import { refreshSessionCookies, withRefreshedCookies } from './server/auth/session-refresh';
import { createAuthWhoamiHandler } from './server/routes/auth-whoami';
import { createIndexNowKeyHandler } from './server/routes/indexnow-key';
import { htmlRequestFor, markdownRequestFor, markdownResponseFrom } from './server/markdown-copy';
import { markdownTwinPath } from './app/core/markdown-twin';
import { createVersionHandler } from './server/routes/version';
import { SITEMAP_MAX_URLS, staticSitemapEntries, streamSitemapXml } from './server/sitemap';

export type Bindings = WebEnv;

// ─── i18n ──────────────────────────────────────────────────────────────────

export const DEFAULT_LOCALE = 'en-US';

/**
 * Mirror of `angular.json` `i18n.locales`. The default locale has no URL
 * prefix; additional locales use a single-segment prefix matching their
 * `subPath`. `dir` is the locale's writing direction — `localeAttrsForPath`
 * resolves it onto `<html dir>` so logical Tailwind utilities (`ms-*`, `me-*`,
 * `text-start/end`, …) flip correctly under an RTL locale (AECI-153). Today
 * everything is LTR (en-US only). Adding a locale requires updating BOTH this
 * constant and `angular.json` together (§7a.3a).
 */
export const LOCALES: readonly { locale: string; prefix: string; dir: 'ltr' | 'rtl' }[] = [
  { locale: DEFAULT_LOCALE, prefix: '', dir: 'ltr' },
];

/** A single `LOCALES` entry — the shape `localeAttrsForPath` matches against. */
export type LocaleEntry = (typeof LOCALES)[number];

/**
 * Removes a leading locale prefix from a pathname (if any) and returns the
 * matched locale + the locale-stripped path. Used so the cache-route matchers
 * can stay single-source across locales.
 */
export function stripLocalePrefix(pathname: string): {
  locale: string;
  path: string;
} {
  for (const { locale, prefix } of LOCALES) {
    if (!prefix) continue;
    if (pathname === prefix) return { locale, path: '/' };
    if (pathname.startsWith(`${prefix}/`)) {
      return { locale, path: pathname.slice(prefix.length) };
    }
  }
  return { locale: DEFAULT_LOCALE, path: pathname };
}

/**
 * Resolves the `<html lang>` / `<html dir>` attributes for a pathname from its
 * locale prefix (AECI-153). `lang` is the matched entry's `locale` (already
 * BCP-47 — no parallel map needed); `dir` is that locale's writing direction.
 * Falls back to the default (empty-prefix) entry — LTR en-US today — when no
 * prefix matches, mirroring `stripLocalePrefix`'s match rules.
 *
 * `locales` defaults to `LOCALES` but is injectable so the SSR injection helper
 * and its unit tests can exercise a synthetic RTL table without mutating the
 * readonly production constant.
 */
export function localeAttrsForPath(
  pathname: string,
  locales: readonly LocaleEntry[] = LOCALES,
): { lang: string; dir: 'ltr' | 'rtl' } {
  for (const { locale, prefix, dir } of locales) {
    if (!prefix) continue;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return { lang: locale, dir };
    }
  }
  const fallback = locales.find((l) => l.prefix === '') ?? locales[0];
  return { lang: fallback.locale, dir: fallback.dir };
}

// ─── Preview-route gate ────────────────────────────────────────────────────

/**
 * `/preview/*` hosts dev-only ports of v0.dev screens (see
 * `apps/web/src/app/preview/preview.routes.ts`). The routes are registered in
 * every Angular build so they're available in local dev and on staging, but
 * production must return 404 — production users should never see
 * these surfaces. Locale prefixes are stripped first so future-locale
 * `/es/preview/...` URLs also hit the gate.
 */
export function isPreviewPath(pathname: string): boolean {
  const { path } = stripLocalePrefix(pathname);
  return path === '/preview' || path.startsWith('/preview/');
}

// ─── Review-route auth gate (AECI-200) ─────────────────────────────────────

/**
 * Matches the authenticated review-submission route `/products/:slug/review`
 * (locale prefix already stripped by the caller). Distinct from
 * `/products/:slug` (detail, cacheable) and the claim/correction forms.
 */
export function isReviewPath(localePath: string): boolean {
  return /^\/products\/[^/]+\/review$/.test(localePath);
}

/**
 * Matches the authenticated account routes (locale prefix already stripped):
 * `/account` (AECI-202) and `/account/stack`, the reader's My stack (AECI-2218).
 * Auth-gated + non-cacheable, same as the review form. A trailing slash is
 * tolerated. Any other `/account/*` path is not a route and is not gated.
 *
 * `/account/stack` is a route only while the tier's My stack switch is on (AECI-2474).
 * Off, it is gated like `/account/nope`: not at all, so a signed-out visitor gets the
 * same 404 as for any unknown path, not a sign-in redirect, and a signed-in one gets no
 * session refresh that an unknown path would not get.
 */
export function isAccountPath(localePath: string, myStackEnabled: boolean): boolean {
  if (/^\/account\/?$/.test(localePath)) return true;
  return myStackEnabled && /^\/account\/stack\/?$/.test(localePath);
}

/**
 * Matches the first-sign-in onboarding route `/welcome` (AECI-1296, locale
 * prefix already stripped). Gated exactly like `/account`: a signed-out visitor
 * bounces to login, a signed-in one gets the session refresh. Non-cacheable by
 * the fail-closed default (no `ROUTE_CACHE_PATTERNS` entry).
 */
export function isWelcomePath(localePath: string): boolean {
  return /^\/welcome\/?$/.test(localePath);
}

/**
 * Matches the Terms tick-box page `/auth/terms` (AECI-1637, ruling 53, locale prefix
 * already stripped). `/auth/callback` sends a reader here at the first sign-in after a
 * Terms version that reduces their rights. Gated exactly like `/welcome`: a signed-out
 * visitor bounces to login, a signed-in one gets the session refresh, so the tick's
 * `POST /api/auth/terms/accept` authenticates on the first try. Non-cacheable by the
 * `/auth/*` rule.
 */
export function isTermsAcceptPath(localePath: string): boolean {
  return /^\/auth\/terms\/?$/.test(localePath);
}

/**
 * Matches the admin surface `/admin` and everything under it (locale prefix
 * already stripped by the caller). Used by the worker-level anon gate (AECI-203):
 * a logged-out visitor is bounced to login rather than shown a bare 404. NOTE
 * this is the SSR catch-all's concern only — the API Worker's `POST /admin/purge`
 * is a separate, earlier-registered route and is never reached through here.
 */
export { isAdminPath };

/**
 * Matches the Stage 2 vendor-portal surface `/vendor` and everything under it
 * (locale prefix already stripped by the caller). Same anon-gate role as
 * `isAdminPath` — a logged-out visitor is bounced to login rather than shown a
 * bare 404 (AECI-520).
 *
 * SINGULAR on purpose. `/vendors/:slug` is the PUBLIC vendor detail page and is
 * cacheable (`ROUTE_CACHE_PATTERNS`); catching it here would gate a public page
 * behind a session. The prefix check uses `'/vendor/'` with the trailing slash
 * precisely so `/vendors` can never match.
 */
export { isVendorPath };

/**
 * Cheap presence check for a Supabase session cookie (`sb-<ref>-auth-token`,
 * possibly chunked `.0`/`.1`/…). This is deliberately NOT a `getClaims()`
 * verification — no network, no crypto: the API Worker is the real enforcement
 * point on `POST /api/reviews` (it verifies the JWT). The SSR gate only keeps a
 * logged-out visitor from landing on a form they can't submit. An expired
 * cookie still passes here; the form renders and the eventual POST 401s, which
 * the form surfaces as a retryable notice.
 */
export function hasSessionCookie(request: Request): boolean {
  const cookie = request.headers.get('cookie');
  if (!cookie) return false;
  return /(?:^|;)\s*sb-[^=;]*-auth-token[^=;]*=/.test(cookie);
}

// ─── Cookie hygiene ────────────────────────────────────────────────────────

/**
 * Per-visitor cookies that influence rendered HTML. The Worker strips these
 * before invoking SSR on the cacheable branch — see §9.1a.
 *
 * Empty since the dark theme was removed (AECI-226). The list and
 * `stripVisitorStateCookies()` stay as cache-pollution infrastructure. Add a
 * cookie name here the moment SSR begins reading any per-visitor cookie on a
 * cacheable route.
 */
export const VISITOR_STATE_COOKIES: readonly string[] = [];

/**
 * Returns a new Request with every cookie name in `VISITOR_STATE_COOKIES`
 * removed from the `Cookie` header. Other cookies (e.g. Supabase session)
 * pass through unchanged. The original Request is never mutated.
 *
 * Returns the original Request when no relevant cookies are present, to avoid
 * allocating when no work is needed.
 */
export function stripVisitorStateCookies(request: Request): Request {
  // No visitor-state cookies to strip (see VISITOR_STATE_COOKIES) — skip the
  // work and avoid building a degenerate, never-matching regex.
  if (VISITOR_STATE_COOKIES.length === 0) return request;

  const cookie = request.headers.get('cookie');
  if (!cookie) return request;

  const stripPattern = new RegExp(`^(?:${VISITOR_STATE_COOKIES.map(escapeRegExp).join('|')})=`);
  const parts = cookie
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  const kept = parts.filter((p) => !stripPattern.test(p));
  if (kept.length === parts.length) return request;

  const headers = new Headers(request.headers);
  if (kept.length === 0) headers.delete('cookie');
  else headers.set('cookie', kept.join('; '));

  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.body,
    redirect: request.redirect,
  });
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─── Cache classification ──────────────────────────────────────────────────

export type CacheTtl = {
  edge: number;
  browser: number;
  // WC-3 (AECI-317) — optional resilience directives. When set, `buildCacheControl`
  // emits `stale-while-revalidate` / `stale-if-error` so the native Workers Cache
  // can serve a just-expired copy while it revalidates in the background (swr) or
  // when the origin errors during revalidation (sie). Applied to the data-backed
  // detail + index/browse routes only (see `RESILIENCE`).
  staleWhileRevalidate?: number;
  staleIfError?: number;
};

/**
 * §9.1b / AECI-62 AC — 404 responses on cacheable routes get a short edge
 * TTL (so newly-created entities become visible quickly) and `max-age=0` so
 * browsers always revalidate. Status code remains 404 so monitoring and
 * sitemap tooling can distinguish real misses from stale cache.
 */
export const NOT_FOUND_TTL: CacheTtl = { edge: 60, browser: 0 };

/**
 * AECI-62 AC — every 404 emitted by the cacheable branch carries this single
 * tag so the admin purge endpoint can bulk-invalidate negative responses
 * after a config fix (e.g. typo in route table, slug regenerated). 404s have
 * no entity-level tag — they aren't a particular product/vendor, they're an
 * absence. Kept as a constant rather than going through
 * `cacheTagInputsForPath` so the path-mapping table stays focused on
 * positive lookups.
 */
export const CACHE_TAG_NOT_FOUND = 'route:404';

/**
 * AECI-1592 — the legal notice band opens and closes on a date, with no write or
 * deploy to trigger a purge, and no purge reaches a browser copy. So a page's edge
 * and browser TTLs both end at the nearest boundary when it is sooner than the
 * route's TTL. Only the last TTL-length before a boundary is affected.
 * `CACHE_STRATEGY.md` §4.
 */
export function capTtlAtLegalNoticeBoundary(
  ttl: CacheTtl,
  nowMs: number,
  notices = LEGAL_NOTICES,
): CacheTtl {
  return capTtlAt(ttl, nowMs, nextLegalNoticeBoundaryMs(nowMs, notices));
}

/** Both TTLs end at `boundaryMs` when it is sooner than they would. */
function capTtlAt(ttl: CacheTtl, nowMs: number, boundaryMs: number | null): CacheTtl {
  if (boundaryMs === null) return ttl;
  const seconds = Math.max(1, Math.floor((boundaryMs - nowMs) / 1000));
  if (seconds >= ttl.edge && seconds >= ttl.browser) return ttl;
  return { ...ttl, edge: Math.min(ttl.edge, seconds), browser: Math.min(ttl.browser, seconds) };
}

/**
 * AECI-1689 — the TTL of a `/legal/*` page whose in-force read failed: the page shows
 * the old version as current (fail safe), so it must not stay in the edge cache or a
 * browser for the day the route allows. A minute at the edge, never in the browser.
 */
export const LEGAL_UNCERTAIN_TTL: CacheTtl = { edge: 60, browser: 0 };

/**
 * AECI-1689 — an upcoming legal version becomes current at its effective moment with no
 * write and no deploy, so no purge can run. Every cacheable page's edge and browser TTLs
 * end at the next moment when it is sooner, like the notice boundary
 * (`capTtlAtLegalNoticeBoundary`). Only the last TTL-length before a moment is affected.
 * `CACHE_STRATEGY.md` §4.
 */
export function capTtlAtLegalEffectiveMoment(
  ttl: CacheTtl,
  nowMs: number,
  upcoming: readonly LegalUpcomingEntry[] = LEGAL_UPCOMING,
): CacheTtl {
  return capTtlAt(ttl, nowMs, nextLegalEffectiveMomentMs(nowMs, upcoming));
}

/** Whether a locale-stripped path is a `/legal/*` page. */
function isLegalPath(path: string): boolean {
  return path === '/legal' || path.startsWith('/legal/');
}

/**
 * The TTL a cacheable page leaves with: the notice boundary cap and the effective-moment
 * cap on every page, and on a `/legal/*` page {@link LEGAL_UNCERTAIN_TTL} when the render
 * could not read whether an upcoming agreement version was published.
 */
export function legalPageTtl(
  ttl: CacheTtl,
  path: string,
  nowMs: number,
  uncertain: boolean,
  upcoming: readonly LegalUpcomingEntry[] = LEGAL_UPCOMING,
  notices = LEGAL_NOTICES,
): CacheTtl {
  // Every cacheable page, not only `/legal/*`: the claim box on
  // `/vendor-program/list-your-product`, the claim pages and the docs name or link legal
  // versions too, and no list of such pages stays complete (AECI-1689 review). Each page
  // expires once per moment, only in the last TTL-length before it.
  const capped = capTtlAtLegalEffectiveMoment(
    capTtlAtLegalNoticeBoundary(ttl, nowMs, notices),
    nowMs,
    upcoming,
  );
  if (!uncertain || !isLegalPath(path)) return capped;
  return {
    ...capped,
    edge: Math.min(capped.edge, LEGAL_UNCERTAIN_TTL.edge),
    browser: Math.min(capped.browser, LEGAL_UNCERTAIN_TTL.browser),
  };
}

/**
 * AECI-2025 — the TTL of a page whose `Cache-Tag` list was cut to fit Cloudflare's limits,
 * when only tags no "at once" promise depends on were left out (Tier A). A purge on a
 * left-out tag cannot reach the page, so it lives a minute at the edge and never in the
 * browser. `CACHE_STRATEGY.md` §3 "A page never fails on its tag list".
 */
export const TAG_OVERFLOW_TTL: CacheTtl = { edge: 60, browser: 0 };

/**
 * The smaller of `ttl` and {@link TAG_OVERFLOW_TTL}, applied after the legal caps the way
 * {@link LEGAL_UNCERTAIN_TTL} is. `stale-while-revalidate` keeps the route's value, never
 * over 60 s. `stale-if-error` is the route's: it serves a stale copy only while the origin
 * is failing, the same accepted lag as for the legal notice band.
 */
export function tagOverflowTtl(ttl: CacheTtl): CacheTtl {
  return {
    ...ttl,
    edge: Math.min(ttl.edge, TAG_OVERFLOW_TTL.edge),
    browser: Math.min(ttl.browser, TAG_OVERFLOW_TTL.browser),
    ...(ttl.staleWhileRevalidate != null
      ? { staleWhileRevalidate: Math.min(ttl.staleWhileRevalidate, TAG_OVERFLOW_TTL.edge) }
      : {}),
  };
}

type RoutePattern = {
  match: (path: string) => boolean;
  ttl: CacheTtl;
  // The query params that affect a route's HTML, and so stay in its cache key, are NOT on this
  // table. They live in `app/core/route-cache-key.ts` (`cacheKeyParamsForPath`), which the
  // skip link's server render also reads (AECI-1839). A route whose rendered HTML reads a new
  // query param adds it THERE, in the same change. Omitted ⇒ the key strips the whole query.
  // This list MUST be a superset of every param the page component reads from the URL:
  // under-including collapses distinct renders onto one key. See docs/CACHE_STRATEGY.md §4a.
};

/**
 * WC-3 (AECI-317) — resilience directives spread into the data-backed detail
 * and index/browse route TTLs. `stale-while-revalidate` lets the native cache
 * serve a just-expired copy for a short window while it revalidates in the
 * background (smooths the TTL-boundary latency spike); `stale-if-error` lets it
 * serve a day-old copy if the origin 5xxs during revalidation. Static pages
 * (`/about`, `/legal`), redirects, sitemap, robots and 404s deliberately omit
 * these. Values are tunable — see docs/CACHE_STRATEGY.md §4.
 */
const RESILIENCE = { staleWhileRevalidate: 60, staleIfError: 86_400 } as const;

const ROUTE_CACHE_PATTERNS: readonly RoutePattern[] = [
  { match: (p) => p === '/', ttl: { edge: 900, browser: 300, ...RESILIENCE } },
  { match: (p) => p === '/about', ttl: { edge: 86_400, browser: 3_600 } },
  // AECI-536 — /updates signup page: static + visitor-state-neutral, same static-
  // page TTL as /about. No cache-key params, so the whole query string (incl. UTM)
  // is dropped from the cache key; UTM still survives in the real browser URL for
  // `buildAttribution` at submit time (same as every other lead-capture surface).
  { match: (p) => p === '/updates', ttl: { edge: 86_400, browser: 3_600 } },
  // /roadmap — coming-soon placeholder, linked from the footer's Company column
  // (it sat behind the header "More" menu until that was retired). Static and
  // visitor-state-neutral like /about, so the same static-page TTL. It is
  // `robots: noindex` (component-set) and absent from sitemap.xml; neither
  // affects cacheability.
  { match: (p) => p === '/roadmap', ttl: { edge: 86_400, browser: 3_600 } },
  // AECI-804 — /methodology, the editorial methodology page. Static and
  // visitor-state-neutral like /about, so the same static-page TTL and, like the
  // other static pages, deliberately NO `...RESILIENCE`. No cache-key params, so
  // the whole query string (incl. UTM) is dropped from the cache key — the page
  // reads no query params at all. Indexable and in `sitemap.xml`.
  { match: (p) => p === '/methodology', ttl: { edge: 86_400, browser: 3_600 } },
  // AECI-1673 — /accessibility, the accessibility statement. Static and
  // visitor-state-neutral, the /methodology TTL exactly, no `...RESILIENCE`.
  // Hidden until AECI-1687: while off, the path 404s and must not take a 24h TTL.
  {
    match: (p) => p === '/accessibility' && ACCESSIBILITY_STATEMENT_PUBLISHED,
    ttl: { edge: 86_400, browser: 3_600 },
  },
  // AECI-1283 — /vendor-program, the public vendor landing page
  // (`docs/VENDOR_PROGRAM_PAGE_SPEC.md` §2.2). Static and visitor-neutral (every
  // signed-in variant is applied after hydration), so the /about TTL with no
  // `...RESILIENCE`. No cache-key params: LinkedIn and outreach links carry UTM,
  // which PostHog reads from the browser URL, so the query string stays out of the
  // cache key. `?vendor=` (§2.4) is read in the browser after hydration only, so
  // it does not change the HTML either. Indexable and in `sitemap.xml`.
  { match: (p) => p === '/vendor-program', ttl: { edge: 86_400, browser: 3_600 } },
  // AECI-1474 — /vendor-program/list-your-product, the listing request form on a
  // page of its own (§2.5). The same rules as /vendor-program: the form renders
  // empty on the server (cookies are stripped, so no email prefill), the /about
  // TTL, no `...RESILIENCE`, no cache-key params. Indexable and in `sitemap.xml`.
  {
    match: (p) => p === '/vendor-program/list-your-product',
    ttl: { edge: 86_400, browser: 3_600 },
  },
  {
    match: (p) => p === '/legal' || p.startsWith('/legal/'),
    ttl: { edge: 86_400, browser: 3_600 },
  },
  // AECI-1104, AECI-1248: the product docs, `/docs` (home), `/docs/:section`
  // (section index) and `/docs/:section/:slug` (article). Build-inlined Markdown,
  // static and visitor-state-neutral, so the static-page TTL. Content is fresh on
  // every deploy because the cache key includes the Worker version. Bare `/docs`
  // needs its own match, or the docs home falls to the fail-closed
  // `private, no-store` default.
  {
    match: (p) => p === '/docs' || p.startsWith('/docs/'),
    ttl: { edge: 86_400, browser: 3_600 },
  },
  // Phase 2 §8.3: detail pages are `s-maxage=900, max-age=0`. The product-PAIR
  // page /products/:contextSlug/integrations/:otherSlug (AECI-294) is a
  // detail-class route on the same TTL. Listed BEFORE the plain /products/:slug
  // matcher for clarity (a three-segment path can't match the single-segment
  // product pattern, so ordering here isn't load-bearing). The pair page
  // SSR-renders a different layout for `?view=basic` (the Overview: sync headline
  // + descriptions, no claim lanes) vs. the `detailed` default, so `view` is
  // content-affecting and MUST stay in the key (same rationale as AECI-190's
  // `/products ?view=table`). `cacheKeyFor` builds the key from these params.
  //
  // AECI-303 (§9.2) adds the two version selectors. They are ALSO
  // content-affecting: `?context_version=` / `?other_version=` change which claims
  // render and what each one's added/removed/unchanged marker says, and the
  // resolver flips the page to `noindex` for a non-default selection — a decision
  // WC-8 bakes into the stored payload, so omitting them here would serve one
  // visitor's version selection (and its robots tag) to everyone. The listing
  // union isn't reused: this route reads exactly these three params.
  //
  // Deliberately NOT in `MULTI_VALUE_CACHE_KEY_PARAMS`. These are single-valued
  // version LABELS, not comma-separated sets, and `sortCsv` would rewrite a
  // legitimate comma-bearing label (`R2024,SP1`) into a different string — turning
  // a valid selection into one that no longer matches any row.
  {
    match: isPairPagePath,
    ttl: { edge: 900, browser: 0, ...RESILIENCE },
  },
  { match: (p) => /^\/products\/[^/]+$/.test(p), ttl: { edge: 900, browser: 0, ...RESILIENCE } },
  { match: (p) => /^\/vendors\/[^/]+$/.test(p), ttl: { edge: 900, browser: 0, ...RESILIENCE } },
  // Phase 2 Spec §8.3 — the `/products` index: edge 5 min, browser 0. The
  // shorter edge TTL is fine because the route also carries the `index:products`
  // tag the purge path can invalidate on writes; the browser is told to refetch
  // on every navigation so users always see fresh server HTML.
  {
    match: isProductsIndexPath,
    ttl: { edge: 300, browser: 0, ...RESILIENCE },
  },
  // CACHE_STRATEGY.md §4 — taxonomy browse pages AND the `/categories` index are
  // `s-maxage=300, max-age=0` (5 min edge, browser revalidates every nav), same
  // as the other index/browse routes. Per-slug pages also carry `{type}:{slug}`
  // + embedded `product:{slug}` tags for targeted purge.
  {
    match: isCategoriesPath,
    ttl: { edge: 300, browser: 0, ...RESILIENCE },
  },
  {
    match: isAudiencesPath,
    ttl: { edge: 300, browser: 0, ...RESILIENCE },
  },
  {
    match: isPhasesPath,
    ttl: { edge: 300, browser: 0, ...RESILIENCE },
  },
  // AECI-544: trades, the fourth facet. Cacheable on the same terms as its three
  // siblings, `...RESILIENCE` included, published or not: the publication gate
  // controls indexability, not cacheability (CACHE_STRATEGY.md §2).
  {
    match: isTradesPath,
    ttl: { edge: 300, browser: 0, ...RESILIENCE },
  },
];

/**
 * Returns the TTL for a cacheable route, or `null` if the URL is not
 * cacheable. Locale prefixes are stripped before matching, so the patterns
 * stay single-source across locales.
 */
export function cacheControlForRoute(url: URL): CacheTtl | null {
  const { path } = stripLocalePrefix(url.pathname);
  for (const pattern of ROUTE_CACHE_PATTERNS) {
    if (pattern.match(path)) return pattern.ttl;
  }
  return null;
}

/**
 * Whether a URL is eligible for edge caching. Equivalent to
 * `cacheControlForRoute(url) !== null` but named to read as a predicate at
 * call sites.
 */
export function isCacheableRoute(url: URL): boolean {
  return cacheControlForRoute(url) !== null;
}

/**
 * AECI-1442 — paths whose responses must never enter the shared edge cache, at
 * any status. Input is the locale-stripped path (`stripLocalePrefix`). True for
 * `/auth`, `/account`, `/welcome`, `/admin`, `/vendor`, `/search` and the email
 * token pages `/unsubscribe`, `/claims/confirm` and `/notifications/mute`
 * (AECI-1848), each as an exact match or a `prefix/` match. `/vendor` is SINGULAR: the public
 * `/vendors/:slug` page and `/vendor-program` are not matched (`isVendorPath`).
 *
 * The non-cacheable branch of `handleSsr` reads this to keep the AECI-62 404
 * exception (`NOT_FOUND_TTL` + `route:404`) off these paths. A 404 there is
 * often a per-visitor answer, for example a vendor-portal page shown to a
 * signed-in visitor without access, so it stays `private, no-store`.
 *
 * `/api/*` is not listed because it never reaches `handleSsr`: `app.all('/api/*')`
 * forwards it to the API Worker first.
 */
export { isNeverCacheablePath };

/**
 * Build the `Cache-Control` for a cacheable route. Always `public` so the native
 * Workers Cache stores it (WC-3 / AECI-317 — the platform caches from this header
 * in front of the Worker), with `max-age` (browser) + `s-maxage` (edge). When the
 * route opts into resilience (see `RESILIENCE`), also emit `stale-while-revalidate`
 * / `stale-if-error` so the edge can serve a slightly-stale copy while revalidating
 * or when the origin errors.
 */
export function buildCacheControl(ttl: CacheTtl): string {
  const parts = ['public', `max-age=${ttl.browser}`, `s-maxage=${ttl.edge}`];
  if (ttl.staleWhileRevalidate != null) {
    parts.push(`stale-while-revalidate=${ttl.staleWhileRevalidate}`);
  }
  if (ttl.staleIfError != null) {
    parts.push(`stale-if-error=${ttl.staleIfError}`);
  }
  return parts.join(', ');
}

// ─── Cache-key normalization + gateway entrypoint (WC-4 / AECI-318) ──────────

/**
 * Normalized cache key for a request (WC-4, AECI-318). Native Workers Cache keys
 * on the full, order-sensitive query string, so the gateway entrypoint forwards
 * this string as `cf.cacheKey` on the `ctx.exports` loopback to the cached
 * `Renderer` entrypoint. A custom `cf.cacheKey` *replaces the path + query
 * string* in the native key, so the value is PATH-RELATIVE. Origin isn't part of
 * a custom key, and each env / Worker version is already an isolated cache
 * namespace, so no cross-env leakage.
 *
 * Drops marketing/tracking params (`utm_*`, `fbclid`, `gclid`, `ref`, …) so
 * query-independent pages share one entry, keeps only the content-affecting
 * params declared per route in `ROUTE_CACHE_PATTERNS`, and canonicalizes order —
 * `URLSearchParams.sort()` on names (`?sort=name&page=2` == `?page=2&sort=name`)
 * plus a value sort on multi-select facet CSVs (`category=a,b` == `b,a`). A
 * path with no matching pattern (or no cache-key params) yields the bare
 * `pathname` — the safe "strip everything" default. The pathname (incl. any
 * locale prefix) is preserved verbatim; locale variance is segmented by URL
 * prefix, so the key must keep it.
 */
export function cacheKeyFor(url: URL): string {
  const { path } = stripLocalePrefix(url.pathname);
  const allowed = cacheKeyParamsForPath(path);
  const query = cacheKeyQuery(allowed, url.searchParams);
  return query ? `${url.pathname}?${query}` : url.pathname;
}

/** The subset of the Worker's own entrypoints the gateway reaches via `ctx.exports`. */
type GatewayExports = { Renderer: Fetcher };

/**
 * Gateway entrypoint — the SSR Worker's `default` export (WC-4 / AECI-318). Its
 * own cache is DISABLED in `apps/web/wrangler.jsonc` (`exports.default`), so it
 * runs on every request: it computes the normalized cache key and forwards the
 * request to the cached `Renderer` entrypoint through the `ctx.exports` loopback.
 * Passing `cf.cacheKey` there replaces the path+query in the native cache key
 * with the utm-stripped, allowlisted, canonically ordered one. The request's URL,
 * method, headers and body are untouched (utm_* etc. survive for the render +
 * client analytics); only the cache *lookup key* is normalized. Non-GET/HEAD
 * requests forward with no custom key — they aren't cached. `Renderer` (declared
 * in `server.ts`) wraps the Hono `app`, so all routing / SSR / `Cache-Control`
 * emission is unchanged and sits behind the cache.
 *
 * ⚠️ **MERGE into `request.cf`, NEVER replace it (AECI-868).** A `cf` object
 * supplied to `Fetcher.fetch` REPLACES the incoming `request.cf` wholesale on the
 * loopback. The runtime does not merge it. A bare `{ cacheKey }` would hand
 * `Renderer` a one-field `request.cf`, and anything there that reads it fails
 * silently. The incident and its guards are in `docs/CACHE_STRATEGY.md` §4a.1.
 */
export const cacheGateway = {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    // `ctx.exports` is typed `Cloudflare.Exports`; cast to the one entrypoint we
    // call so this compiles independently of the generated loopback typings.
    const { Renderer } = ctx.exports as unknown as GatewayExports;
    // apex → www 301 (canonical host = `www.`, ADR 0011). Production binds BOTH the bare
    // apex (`aecintegrations.com`) and `www.aecintegrations.com` to this Worker; the
    // canonical host is `www.` (self-referential canonicals + `PUBLIC_SITE_URL`,
    // ADR 0011), so the bare apex is folded to `www.` with a permanent redirect, for
    // every method. Path + query are preserved in the Location.
    // It lives HERE, ahead of the `Renderer` call, because the native Workers Cache
    // key carries no host (AECI-1441). Inside the cached `Renderer` a `www.` page
    // already in the cache would answer an apex request with a 200, and the redirect
    // would never run. The gateway's own cache is disabled, so this check runs on
    // every request, HIT or MISS.
    // Cache-Control is `private, max-age=3600`: browser-cacheable but NOT
    // edge-cacheable. The Location embeds the query, but the shared-edge cache key is
    // normalized (and host-less), so a shared edge entry would collapse distinct-query
    // apex hits onto whichever Location warmed it first. `private` keeps the redirect
    // off the edge; the browser keys on the full URL and stays correct.
    // Only the EXACT bare apex matches. `www.` itself (which serves), the `prod.`/
    // `demo.`/`staging.` tiers, `localhost`, and `*.workers.dev` never carry it.
    // `www.` never redirects, so a fresh client does at most one apex→www hop and
    // there is no apex↔www loop.
    const url = new URL(request.url);
    if (url.hostname === 'aecintegrations.com') {
      return withGatewayServerTiming(
        new Response(null, {
          status: 301,
          headers: {
            Location: `${url.protocol}//www.${url.hostname}${url.pathname}${url.search}`,
            'Cache-Control': 'private, max-age=3600',
          },
        }),
        request,
      );
    }
    let response: Response;
    // AECI-1433 — a Markdown copy (`/x.md`, or `/x` with `Accept: text/markdown`). Made
    // here from the HTML page's own cache entry, so it needs no entry or tag of its own
    // (`server/markdown-copy.ts`). No arrival row: a copy is not a page view.
    const mdRequest =
      request.method === 'GET' || request.method === 'HEAD'
        ? markdownRequestFor(url, request.headers.get('Accept'), stripLocalePrefix)
        : null;
    if (mdRequest) {
      const cf = {
        ...(request as { cf?: CfLike }).cf,
        cacheKey: cacheKeyFor(mdRequest.htmlUrl),
      };
      const html = await Renderer.fetch(htmlRequestFor(request, mdRequest.htmlUrl), { cf });
      const copy = await markdownResponseFrom(request, mdRequest, html, stripLocalePrefix);
      const routeClass = cacheTagInputsForPath(
        stripLocalePrefix(mdRequest.htmlUrl.pathname).path,
      )?.route;
      submitCount(ctx, env, request, 'aeci.markdown.served', 1, [
        `route_class:${routeClass ?? 'other'}`,
        `via:${mdRequest.via}`,
        `status_class:${Math.floor(copy.status / 100)}xx`,
      ]);
      return withGatewayServerTiming(copy, request);
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      // Structural `CfLike` rather than the global `IncomingRequestCfProperties`,
      // matching `applyCfContextHeaders` below — it names only the fields we read,
      // but the SPREAD copies every field the runtime actually put there, and a
      // `.cf`-less request (Node tests, local dev) spreads to nothing. Held in a
      // local so the extra keys pass `RequestInitCfProperties` assignability.
      const cf = {
        ...(request as { cf?: CfLike }).cf,
        cacheKey: cacheKeyFor(new URL(request.url)),
      };
      response = await Renderer.fetch(request, { cf });
    } else {
      response = await Renderer.fetch(request);
    }
    // AECI-1297 — the arrival write lives HERE, the one code path a native-cache
    // HIT and a MISS share. `request` is the original eyeball request, so its
    // `request.cf` is untouched.
    recordGatewayArrival(request, response, env, ctx);
    return withGatewayServerTiming(response, request);
  },
};

/**
 * The `cf-ray` value is a 16-hex id with an optional `-COLO` suffix. Anything
 * else (a local test header, a malformed value) is never stamped, so a stray
 * quote or backslash can never break out of the quoted `desc` string.
 */
const STAMPABLE_RAY = /^[0-9A-Za-z-]{1,64}$/;

/**
 * Stamp `Server-Timing: cfray;desc="<ray>"` on a response leaving the gateway
 * (AECI-1330). The browser reads it from
 * `performance.getEntriesByType('navigation')[0].serverTiming`, which is how a
 * landing view learns the Ray ID its arrival row was stored under
 * (`page_views.cf_ray`), and posts its Turnstile verdict against it (AECI-1457).
 *
 * The ray is read from the inbound `cf-ray` header, exactly as
 * `applyCfContextHeaders` reads it, so the stamped value equals the stored one
 * byte for byte. The stamp lives HERE and never in `Renderer`: the gateway's
 * own cache is disabled, so it runs on every HIT and MISS, while a stamp inside
 * the cached `Renderer` would be stored with the page and replayed to the next
 * visitor with the wrong ray.
 *
 * The header is APPENDED, so any `Server-Timing` entry the response already
 * carries survives. No `cf-ray` (Node tests, local dev) adds no `cfray` entry. The
 * copy goes through `new Response(body, response)` because a response from the
 * cache loopback can carry immutable headers.
 *
 * AECI-1581 adds `Server-Timing: geo;desc="eu"` for a held-region visitor
 * (`isTurnstileExcludedRegion`, ruling 21). It serves two holds: Turnstile's and the
 * browser report's (AECI-1713). The browser reads it in `turnstile-config.ts`
 * (`regionAllowsCollection`), which both gates call. The stamp is permanent while
 * ruling 21 stands. AECI-1529 removes only the Turnstile uses, never this append:
 * without it the browser would post the report from the EEA, and the server's
 * refusal would come after the device access counsel called an Article 5(3) event.
 * Lift list: `docs/environments.md`, "Lifting the exclusion after AECI-1458". It is
 * stamped here for the same reason as the ray: a cached body stays visitor-neutral.
 * Unlike the ray it does not depend on `cf-ray`, and its value is a fixed literal.
 */
function withGatewayServerTiming(response: Response, request: Request): Response {
  const ray = request.headers.get('cf-ray');
  const stampRay = !!ray && STAMPABLE_RAY.test(ray);
  const stampGeo = isTurnstileExcludedRegion((request as { cf?: CfLike }).cf);
  if (!stampRay && !stampGeo) return response;
  const stamped = new Response(response.body, response);
  if (stampRay) stamped.headers.append('Server-Timing', `cfray;desc="${ray}"`);
  if (stampGeo) stamped.headers.append('Server-Timing', 'geo;desc="eu"');
  return stamped;
}

/**
 * Whether this visitor's region excludes Turnstile and the browser report
 * (AECI-1581, ruling 21). `cf.isEUCountry` is trusted when Cloudflare sets it. The
 * country list itself lives in `@aeci/shared` (`isHeldRegionCountry`,
 * `HELD_REGION_COUNTRIES`) since AECI-1713, so the API applies the same hold to the
 * rows it writes. A `cf` with no country fails closed, because the privacy policy
 * says the check does not run in these regions. No `cf` at all is a Node test,
 * never a deployed request.
 */
function isTurnstileExcludedRegion(cf: CfLike | undefined): boolean {
  if (!cf) return false;
  if (cf.isEUCountry === '1') return true;
  return isHeldRegionCountry(cf.country);
}

/**
 * Write the `page_views` arrival row for a full-document load (AECI-1297, ruling
 * 2026-10-21: the gateway writes arrivals, not the browser). Runs on every
 * request the gateway forwards, after `Renderer` answers, so it covers a
 * native-cache HIT exactly as it covers a MISS. A no-JS visitor and an AI
 * assistant's fetch are recorded, which a browser writer would drop.
 *
 * Fires only for a GET that came back `200` with an HTML body on a cacheable
 * route. A 301, a 404 and a 5xx write nothing, and neither does a non-cacheable
 * route: the review form, the claim pages and `/admin` are not a page view of
 * anything (AECI-177/179). The response body is never read. Everything else
 * (untracked routes, speculative loads, the trusted headers) is `firePageView`.
 * The route pattern and the entity come from the path (`parseLandingPath`); the
 * API resolves the entity id from that same path.
 */
function recordGatewayArrival(
  request: Request,
  response: Response,
  env: Bindings,
  ctx: WaitUntilContext,
): void {
  if (request.method !== 'GET' || response.status !== 200) return;
  if (!(response.headers.get('content-type') ?? '').startsWith('text/html')) return;
  const url = new URL(request.url);
  if (!isCacheableRoute(url)) return;
  const { route } = parseLandingPath(stripLocalePrefix(url.pathname).path);
  firePageView(ctx, env, { route }, request);
}

// ─── SSR pipeline ──────────────────────────────────────────────────────────

/**
 * SSR renderer contract. The runtime creates an `AeciRequestContext` per
 * request and passes it as the second arg; the renderer (in `server.ts`)
 * forwards it to `AngularAppEngine.handle(req, ctx)` so resolvers can mutate
 * it via Angular's built-in `REQUEST_CONTEXT` token. The runtime reads it
 * back after rendering to merge embedded cache tags. See
 * `server/request-context.ts` for the contract.
 */
export type SsrRenderer = (request: Request, ctx: AeciRequestContext) => Promise<Response>;

/**
 * Seconds a client should wait before retrying a failed render (AECI-2254). Short: the
 * failure is a burst on the API or D1, which clears in seconds, not minutes.
 */
export const RENDER_FAILURE_RETRY_AFTER_S = 30;

/**
 * The response for an `AngularAppEngine.handle()` that returned `null` (AECI-2254).
 *
 * `null` has two causes. Either Angular has no route for the URL, which with the `**`
 * wildcard means only its well-known non-Angular URLs (`/favicon.ico`, the DevTools
 * probe), or the navigation failed, usually a resolver rethrowing an API 5xx. The first
 * is a real miss and stays a 404. The second is an outage: it answers 503 with
 * `Retry-After` and `no-store`, so crawlers retry, the edge stores nothing, and a page
 * already cached keeps serving from `stale-if-error`. Before AECI-2254 both were a 404
 * that the edge cached for 60 s, so a D1 overload told crawlers real pages were gone.
 */
export function rendererNullResponse(ctx: AeciRequestContext): Response {
  if (ctx.navigationFailed) {
    return new Response('Service temporarily unavailable. Please retry shortly.', {
      status: 503,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Retry-After': String(RENDER_FAILURE_RETRY_AFTER_S),
        'Cache-Control': 'private, no-store',
      },
    });
  }
  return new Response('Page not found.', { status: 404 });
}

/**
 * A 5xx is never stored by the shared cache (AECI-2254). Unlike `ensureNoStore`, this
 * overwrites any `Cache-Control` the render set through `RESPONSE_INIT` and drops any
 * `Cache-Tag`, so no path can make a failed render cacheable.
 */
function forceNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  headers.delete('Cache-Tag');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Ensures a response carries an explicit non-cacheable directive when none is
 * already set. Cloudflare will otherwise apply default cache heuristics.
 */
function ensureNoStore(response: Response): Response {
  if (response.headers.has('Cache-Control')) return response;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Stamps the static security headers (CSP, `Referrer-Policy`,
 * `Permissions-Policy`) on an SSR response that does not go through
 * `applySeoHeaders`: the non-cacheable branch (signed-in `/admin` and
 * `/vendor` renders) and the 3xx/5xx exits of `withCacheHeaders` (AECI-1478).
 * The response is rebuilt because its headers may be immutable.
 */
function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Wraps a rendered SSR response with the cache headers for a cacheable route.
 * 404s receive `NOT_FOUND_TTL` (§9.1b); 2xx receive the route's TTL. Other
 * statuses (5xx, redirects) are returned non-cacheable. A 5xx is forced to
 * `private, no-store` with no `Cache-Tag`, whatever the render set (AECI-2254).
 *
 * On 2xx, also writes `Cache-Tag` from the provided inputs (AECI-56 /
 * `docs/CACHE_STRATEGY.md` §2–3). On 404, writes the single `route:404`
 * sentinel tag (AECI-62) so the admin purge endpoint can bulk-invalidate
 * negative responses after a config fix — the native Workers Cache stores the
 * 404 from its `NOT_FOUND_TTL` `Cache-Control` (short edge TTL), and the tag is
 * the only way to evict it early without waiting for TTL expiry.
 */
function withCacheHeaders(
  response: Response,
  routeTtl: CacheTtl,
  tagInputs: CacheTagInputs | null,
): Response {
  return withCacheHeadersAndTags(response, routeTtl, tagInputs).response;
}

/**
 * {@link withCacheHeaders}, plus the tag composition it used on a 2xx (`null` otherwise),
 * so the caller can report a cut tag list (AECI-2025). Three outcomes on a 2xx:
 *
 * - The tags fit: the route TTL and the full list, exactly as before.
 * - Tier A, some tags left out but none an "at once" purge needs: the kept list and
 *   {@link tagOverflowTtl}.
 * - Tier B, a mandatory, `pair:`, `product:` or lead `vendor:` tag left out: `private,
 *   no-store` and no `Cache-Tag`, so the shared cache never stores the page. It still
 *   returns 200 with the SEO and security headers.
 */
function withCacheHeadersAndTags(
  response: Response,
  routeTtl: CacheTtl,
  tagInputs: CacheTagInputs | null,
): { response: Response; tags: CacheTagComposition | null } {
  const isOk = response.status >= 200 && response.status < 300;
  const tags = isOk && tagInputs ? composeCacheTags(tagInputs) : null;
  if (tags && !tags.cacheable) {
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'private, no-store');
    headers.delete('Cache-Tag');
    applySeoHeaders(headers);
    return {
      response: new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      tags,
    };
  }
  const ttl = tags?.truncated ? tagOverflowTtl(routeTtl) : routeTtl;
  return { response: applyCacheHeaders(response, ttl, tags), tags };
}

function applyCacheHeaders(
  response: Response,
  routeTtl: CacheTtl,
  tags: CacheTagComposition | null,
): Response {
  const isOk = response.status >= 200 && response.status < 300;
  const is404 = response.status === 404;

  if (!isOk && !is404) {
    // A redirect the SSR render itself asked for (AECI-953's moved-pair 301, via
    // `RESPONSE_INIT`). Angular always hands back the rendered HTML stream, so drop
    // the body: a 301 with a page in it is wasted bytes, and the `Location` is the
    // whole message. Its own `Cache-Control`/`Cache-Tag` came through `RESPONSE_INIT`
    // and are preserved — `ensureNoStore` only fills in a missing directive, so a
    // redirect that set none still degrades to `private, no-store`.
    if (response.status >= 300 && response.status < 400) {
      return withSecurityHeaders(
        ensureNoStore(
          new Response(null, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          }),
        ),
      );
    }
    if (response.status >= 500) return withSecurityHeaders(forceNoStore(response));
    return withSecurityHeaders(ensureNoStore(response));
  }

  const ttl = is404 ? NOT_FOUND_TTL : routeTtl;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', buildCacheControl(ttl));
  if (isOk && tags) {
    headers.set('Cache-Tag', tags.value);
  }
  if (is404) {
    headers.set('Cache-Tag', CACHE_TAG_NOT_FOUND);
  }
  // SEO/security header set (AECI-89, AECI-1478 / §7, §8.6): `Vary: Accept-Language`,
  // `Link: </sitemap.xml>; rel=sitemap`, the CSP, `Referrer-Policy` and
  // `Permissions-Policy`. The Vary handling is delete-then-set — any upstream
  // `Cookie`/`User-Agent` Vary is stripped (those fragment the edge cache with no
  // purge handle) while the URL-segmented locale dimension is advertised.
  applySeoHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** The OAuth discovery paths the SSR Worker forwards to the API Worker (AECI-2574). */
export function isOAuthWellKnownPath(path: string): boolean {
  return (
    path.startsWith('/.well-known/oauth-authorization-server') ||
    path.startsWith('/.well-known/oauth-protected-resource')
  );
}

/**
 * AECI-2259: an `/api/*` passthrough response is never stored by THIS Worker's cache.
 * The API marks two reads `public` with a `Cache-Tag` so its own cached entrypoint can
 * store them. This Worker's `Renderer` cache would store them too, under a key that
 * drops the query string on `/api` paths (`cacheKeyFor`), so a pair read with
 * `?context_version=` would be answered by the cached default. The API's cache keys on
 * the full URL and is purged before every page purge, so it is the only layer that
 * stores API JSON. The browser gets `private, no-store`, as before.
 */
export function neverEdgeCachedApi(response: Response): Response {
  if (
    !response.headers.has('Cache-Tag') &&
    !/\bpublic\b|s-maxage/i.test(response.headers.get('Cache-Control') ?? '')
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  headers.delete('Cache-Tag');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Subset of `ExecutionContext` the cache pipeline actually uses. Typed as the
 * minimum needed so call sites (Hono's `c.executionCtx`, tests, raw Worker
 * `fetch(req, env, ctx)`) don't fight type-narrowing differences between
 * Hono's `ExecutionContext<unknown>` and Cloudflare's looser
 * `ExecutionContext`.
 */
type WaitUntilContext = { waitUntil(promise: Promise<unknown>): void };

/**
 * Optional post-SSR hook. `server.ts` uses this to (a) inject the public
 * bootstrap `<script>`s into the rendered HTML before it reaches the edge
 * cache, so the cached payload already carries deployment-scoped public
 * tokens, and (b) emit the gated per-render log (`shouldEmitRenderLog`) to
 * PostHog (ADR 0024). This file stays vendor-neutral so `createApp` remains a
 * pure cache/cookie/SSR pipeline.
 *
 * Receives the request and the waitUntil-capable ctx so transforms can fan
 * out async side-effects (logging, metrics) without blocking the response.
 */
export type ResponseTransform = (
  response: Response,
  env: Bindings,
  request: Request,
  ctx: WaitUntilContext,
) => Promise<Response> | Response;

/**
 * Cloudflare request context (`request.cf`) the API Worker needs to enrich
 * `page_views` (AECI-177). It is populated on the inbound eyeball request but
 * does NOT survive the `env.API` service binding, so we copy the needed fields
 * onto the trusted `PAGE_VIEW_CF_HEADERS` (`x-aeci-cf-*`) before forwarding.
 * Structural — we read only the fields we forward, so no global CF typing is
 * required and a `.cf`-less request (Node tests, local dev) is a clean no-op.
 */
interface CfLike {
  country?: string | null;
  /** `'1'` for an EU country, otherwise omitted or `false` (AECI-1581). */
  isEUCountry?: string | boolean | null;
  colo?: string | null;
  asn?: number | null;
  /** AS holder name (AECI-585) — the label the bare `asn` cannot supply. */
  asOrganization?: string | null;
  /** Present only on a zone with Bot Management, which we do not license (AECI-1300). */
  botManagement?: { score?: number | null } | null;
  /** Verified-bot category (AECI-1301). Cloudflare fills it without Bot Management,
   *  so it is the only verified-bot signal we forward (AECI-1348). Absent from the generated
   *  `worker-configuration.d.ts`, which is one reason this type is structural. */
  verifiedBotCategory?: string | null;
  /** Negotiated TLS version / protocol (AECI-658). Available on Pro, unlike the
   *  bot score; low-entropy corroboration only, never a fingerprint. */
  tlsVersion?: string | null;
  httpProtocol?: string | null;
}

/**
 * Set the trusted `x-aeci-cf-*` headers from `request.cf` and the inbound
 * `cf-ray` header. Only fields that are actually present are set, so the API
 * Worker sees a header exactly when the value exists. A request with neither
 * `request.cf` nor `cf-ray` (Node tests, local dev) is a clean no-op.
 */
export function applyCfContextHeaders(headers: Headers, request: Request): void {
  // AECI-1301. The Ray ID is a request HEADER, not a `request.cf` field, so it is
  // copied before the `cf` guard below. `request` is always the eyeball request
  // this Worker received (the page load, or the beacon POST), so this is the ray
  // Cloudflare logs for the visitor. The API's own `cf-ray` would be the hop's.
  const ray = request.headers.get('cf-ray');
  if (ray) headers.set(PAGE_VIEW_CF_HEADERS.ray, ray);
  const cf = (request as { cf?: CfLike }).cf;
  if (!cf) return;
  if (cf.country) headers.set(PAGE_VIEW_CF_HEADERS.country, cf.country);
  if (cf.colo) headers.set(PAGE_VIEW_CF_HEADERS.colo, cf.colo);
  if (typeof cf.asn === 'number') headers.set(PAGE_VIEW_CF_HEADERS.asn, String(cf.asn));
  if (cf.asOrganization) {
    headers.set(PAGE_VIEW_CF_HEADERS.asOrganization, String(cf.asOrganization));
  }
  const score = cf.botManagement?.score;
  if (typeof score === 'number') headers.set(PAGE_VIEW_CF_HEADERS.botScore, String(score));
  // AECI-658. Two low-entropy connection facts Pro does expose, forwarded for the
  // same reason as everything above: `request.cf` does not survive the service
  // binding, so the value has to be copied onto a header or it is lost.
  if (cf.tlsVersion) headers.set(PAGE_VIEW_CF_HEADERS.tlsVersion, String(cf.tlsVersion));
  if (cf.httpProtocol) headers.set(PAGE_VIEW_CF_HEADERS.httpProtocol, String(cf.httpProtocol));
  // AECI-1301. Cloudflare's verified-bot category. The `botManagement.verifiedBot`
  // boolean is not forwarded: Cloudflare sends `botManagement` only to a zone with
  // Bot Management, which we do not license (AECI-1300), so it never arrives
  // (AECI-1348). A non-empty category is the verification.
  if (typeof cf.verifiedBotCategory === 'string' && cf.verifiedBotCategory !== '') {
    headers.set(PAGE_VIEW_CF_HEADERS.verifiedBotCategory, cf.verifiedBotCategory);
  }
}

/**
 * Rebuild a proxied `POST /api/page-views` request carrying trusted CF context.
 * The SSR Worker is the sole writer of `PAGE_VIEW_CF_HEADERS`, so any
 * client-supplied copies are stripped first (anti-spoof) before we set fresh
 * values from `request.cf` and the beacon's own `cf-ray` (AECI-1301). Body /
 * method / other headers (incl. `user-agent`, which the API hashes) pass through
 * unchanged.
 *
 * AECI-871 adds a second trusted header on exactly the same footing:
 * `PAGE_VIEW_WRITER_HEADER`, stamped `browser-spa` because reaching this function
 * means the write came through the browser's own `POST` to the passthrough. It is
 * stripped before it is set, for the same anti-spoof reason the CF set is. The
 * API's `client_verdict` reads *this*, never the body's `navigation` field, which
 * any HTTP client can set to `'spa'`.
 *
 * What deliberately passes through untouched is the browser's own request-shape
 * header set (`PAGE_VIEW_CLIENT_SIGNAL_HEADERS`: `sec-fetch-*`, `accept-language`,
 * …). The API requires those *alongside* the provenance header before it will issue
 * `browser` for an in-app hop, so this function silently losing them would downgrade
 * every SPA row to `unknown`. `server.spec.ts` pins that.
 *
 * AECI-1386: a request with a privacy signal (`Sec-GPC: 1` / `DNT: 1`) gets no
 * raw-store headers. The API writes no envelope for it, so the full `request.cf`
 * and the client IP would only be carried for nothing. The client-supplied copies
 * are still stripped.
 */
export function withForwardedCfContext(request: Request): Request {
  // AECI-1384 put the raw-store headers on the same footing as the CF set and the
  // writer stamp. AECI-2376 widened the strip to every trusted name, landing geo
  // included, through the one shared helper.
  const headers = stripTrustedForwardHeaders(request.headers);
  applyCfContextHeaders(headers, request);
  if (!hasPrivacySignal(request.headers)) {
    applyRawStoreHeaders(headers, request, { includeEyeballUrl: false });
  }
  headers.set(PAGE_VIEW_WRITER_HEADER, PAGE_VIEW_WRITERS.browserSpa);
  return new Request(request, { headers });
}

/**
 * Set the raw page-view store's trusted headers (AECI-1384, ADR 0041) from the SSR
 * Worker's OWN view of the eyeball request. Never copied from a client header.
 *
 * - The whole `request.cf`, base64-encoded (`encodeCfRaw`), because a raw JSON
 *   header throws on a non-Latin-1 city name and would kill the write.
 * - The eyeball's `cf-connecting-ip`, onto a name the SSR Worker owns. The API
 *   hashes it under a monthly key and never stores it.
 * - The full document URL, query included, on the arrival path only. The proxy
 *   path's own URL is the beacon endpoint, and the page URL already arrives there
 *   as the browser's `referer`.
 *
 * Nothing in the `page_views` row reads these. They feed the raw envelope only.
 */
function applyRawStoreHeaders(
  headers: Headers,
  request: Request,
  opts: { includeEyeballUrl: boolean },
): void {
  const cfRaw = encodeCfRaw((request as { cf?: unknown }).cf);
  if (cfRaw) headers.set(PAGE_VIEW_RAW_HEADERS.cfRaw, cfRaw);
  const clientIp = request.headers.get('cf-connecting-ip');
  if (clientIp) headers.set(PAGE_VIEW_RAW_HEADERS.clientIp, clientIp);
  if (opts.includeEyeballUrl) headers.set(PAGE_VIEW_RAW_HEADERS.eyeballUrl, request.url);
}

/**
 * Cloudflare request context (`request.cf`) the API Worker needs to enrich the
 * landing lead-capture rows (`mailing_list` / `feedback`, AECI-275). Like the
 * page-view fields it is populated on the inbound eyeball request but does NOT
 * survive the `env.API` service binding, so the SSR Worker copies it onto the
 * trusted `LANDING_CF_HEADERS` (`x-aeci-cf-*`) before forwarding the unified
 * home's closing-CTA island `POST /api/subscribe` + `/api/feedback`. Structural —
 * only the fields we forward are read, so a `.cf`-less request (Node tests, local
 * dev) is a clean no-op and geo simply stays null.
 */
interface LandingCfLike {
  country?: string | null;
  city?: string | null;
  region?: string | null;
  timezone?: string | null;
  asOrganization?: string | null;
  asn?: number | null;
  metroCode?: number | null;
}

/**
 * Set the trusted `LANDING_CF_HEADERS` from `request.cf`. Only fields that are
 * actually present are set, so the API Worker sees a header exactly when the
 * value exists. No-op when `request.cf` is absent.
 */
export function applyLandingCfHeaders(headers: Headers, request: Request): void {
  const cf = (request as { cf?: LandingCfLike }).cf;
  if (!cf) return;
  if (cf.country) headers.set(LANDING_CF_HEADERS.country, cf.country);
  if (cf.city) headers.set(LANDING_CF_HEADERS.city, cf.city);
  if (cf.region) headers.set(LANDING_CF_HEADERS.region, cf.region);
  if (cf.timezone) headers.set(LANDING_CF_HEADERS.timezone, cf.timezone);
  if (cf.asOrganization) {
    headers.set(LANDING_CF_HEADERS.asOrganization, String(cf.asOrganization));
  }
  if (typeof cf.asn === 'number') headers.set(LANDING_CF_HEADERS.asn, String(cf.asn));
  if (typeof cf.metroCode === 'number') {
    headers.set(LANDING_CF_HEADERS.metroCode, String(cf.metroCode));
  }
}

/**
 * The lead-capture POSTs whose API handler reads `LANDING_CF_HEADERS`, so the proxy
 * must strip and set them (AECI-275). A path that reads the headers but is missing
 * here would trust whatever the client sent.
 */
export const LANDING_CF_PATHS: ReadonlySet<string> = new Set(['/api/subscribe', '/api/feedback']);

/**
 * Rebuild a proxied lead-capture POST (`LANDING_CF_PATHS`) request carrying
 * trusted CF geo context (AECI-275). The SSR Worker is the sole writer of
 * `LANDING_CF_HEADERS`, so any client-supplied copies are stripped first
 * (anti-spoof) before fresh values are set from `request.cf`. Body / method /
 * other headers (incl. the body's UTM + referrer) pass through unchanged.
 */
export function withForwardedLandingCf(request: Request): Request {
  const headers = stripTrustedForwardHeaders(request.headers);
  applyLandingCfHeaders(headers, request);
  return new Request(request, { headers });
}

/**
 * Every request-header name the SSR Worker alone may write onto a forwarded
 * `/api/*` request (AECI-2376). The API Worker trusts these because it has no
 * public ingress, so a client-supplied copy must never cross the binding.
 * `isTrustedForwardHeader` also covers any other `x-aeci-cf-*` name, so a header
 * added to `PAGE_VIEW_CF_HEADERS` or `LANDING_CF_HEADERS` later is stripped even
 * if this list is not updated.
 */
export const TRUSTED_FORWARD_HEADERS: ReadonlySet<string> = new Set<string>([
  ...Object.values(PAGE_VIEW_CF_HEADERS),
  ...PAGE_VIEW_RETIRED_CF_HEADERS,
  PAGE_VIEW_WRITER_HEADER,
  ...Object.values(PAGE_VIEW_RAW_HEADERS),
  ...Object.values(LANDING_CF_HEADERS),
]);

const TRUSTED_FORWARD_HEADER_PREFIX = 'x-aeci-cf-';

/** Whether a request header name is one only the SSR Worker may set (AECI-2376). */
export function isTrustedForwardHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return TRUSTED_FORWARD_HEADERS.has(lower) || lower.startsWith(TRUSTED_FORWARD_HEADER_PREFIX);
}

/**
 * Drop every client-supplied trusted header from a request bound for the API
 * Worker (AECI-2376). Runs on every forwarded `/api/*` request, before the per-path
 * branch, so a path the branch fails to recognise (for example the percent-encoded
 * `/api/page%2Dviews`, which the API still routes to the page-views handler) cannot
 * carry forged values. A request with no trusted header is returned as is, so the
 * ordinary passthrough still forwards the original request object.
 */
export function withoutTrustedForwardHeaders(request: Request): Request {
  if (![...request.headers.keys()].some(isTrustedForwardHeader)) return request;
  return new Request(request, { headers: stripTrustedForwardHeaders(request.headers) });
}

/** A copy of `source` with every trusted header removed (AECI-2376). */
function stripTrustedForwardHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of [...headers.keys()]) {
    if (isTrustedForwardHeader(name)) headers.delete(name);
  }
  return headers;
}

/** The arrival forward headers a privacy-signal request still sends (AECI-1386). */
const PRIVACY_SIGNAL_FORWARD: ReadonlySet<string> = new Set<string>(PRIVACY_SIGNAL_HEADERS);

/**
 * Schedule a fire-and-forget `POST /api/page-views` against the API Worker via
 * the service binding: the arrival write for one full-document load (§14.2).
 * Its only caller is the gateway's `recordGatewayArrival` (AECI-1297), which
 * runs on a native-cache HIT and a MISS alike. The browser `PageViewTracker`
 * (AECI-151) skips the landing and counts in-app navigations only, so the two
 * writers never count the same view.
 *
 * Errors are swallowed — the page render must not fail because analytics did.
 * The payload shape is pinned in `@aeci/shared` (`PageViewPayloadSchema`).
 * `sourceRequest` is the inbound eyeball request: its `request.cf`,
 * `user-agent`, and `Referer` are forwarded so the API Worker enriches this write
 * (CF context, UA hash, bot classification, traffic source) the same way it
 * enriches the browser's proxied POST.
 *
 * The payload is `{ route }` from the path. No Angular resolver runs on a HIT,
 * so nothing here names an entity id. The API derives the entity from `path`
 * (`parseLandingPath`), and the pair endpoints the same way (AECI-929).
 *
 * Operator-only routes are skipped (AECI-575 / ADMIN_PANEL_SPEC §9.6). Today that
 * guard is unreachable for `/admin` and `/account`: both are absent from
 * `ROUTE_CACHE_PATTERNS`, and the gateway writes cacheable routes only. It sits
 * at this single choke point anyway so the invariant survives a future caller.
 *
 * AECI-585 stamps `path` (the concrete URL path) and `navigation: 'arrival'` HERE.
 * Every write through this function is by definition a full-document load, so
 * `'arrival'` is a property of the function, not of its caller. The request URL
 * is the authority on where the visitor actually is, so both overwrite whatever
 * the caller passed.
 *
 * AECI-1386: on a request with a privacy signal the write still fires, but it
 * carries no raw-store headers and, from the arrival forward list, only `dnt` and
 * `sec-gpc`. The API needs those two to see the signal. The UA, referer, cookie,
 * client-signal and `x-aeci-cf-*` headers still travel: the API computes its
 * verdicts from them in memory and stores none of the raw values. This touches
 * only the `waitUntil` side request, never the rendered response or its cache key.
 */
function firePageView(
  execCtx: WaitUntilContext,
  env: Bindings,
  payload: PageViewPayload,
  sourceRequest: Request,
): void {
  if (isUntrackedRoute(payload.route)) return;
  // AECI-743 — a HEAD (or any non-GET) is not a page view. A HEAD-then-GET probe
  // used to write two byte-identical `arrival` rows. Guarded HERE rather than only
  // at the caller, so the invariant survives a future call site.
  if (sourceRequest.method !== 'GET') return;
  // AECI-743 — a browser prefetch/prerender is speculative: the visitor may never
  // see this page, and a prerender is otherwise indistinguishable from a real
  // arrival (it sends `Sec-Fetch-Dest: document` like any navigation). Skipped
  // rather than recorded under a new `navigation` value, so no read surface has to
  // learn a new exclusion. Counted so the volume stays observable.
  if (isSpeculativeRequest(sourceRequest.headers)) {
    submitCount(execCtx, env, sourceRequest, 'aeci.pageviews.speculative', 1, []);
    return;
  }
  const headers = new Headers({ 'content-type': 'application/json' });
  applyCfContextHeaders(headers, sourceRequest);
  // AECI-871 — trusted writer provenance. Every write through this function is the
  // SSR Worker's own arrival capture (the gateway's, since AECI-1297), so the
  // value is a property of the function exactly as `navigation: 'arrival'` below is. No strip step is needed
  // here (unlike the proxy path): these headers are built from an empty `Headers`
  // rather than copied from the eyeball, and the client-signal copy loop below
  // enumerates a closed list this name is not in.
  headers.set(PAGE_VIEW_WRITER_HEADER, PAGE_VIEW_WRITERS.ssrArrival);
  const userAgent = sourceRequest.headers.get('user-agent');
  if (userAgent) headers.set('user-agent', userAgent);
  // Forward the eyeball's `Referer` so the API can classify the traffic source
  // (LinkedIn / Google / …). Only meaningful on full-document arrivals, which is
  // exactly what fires this write. AECI-526.
  const referer = sourceRequest.headers.get('referer');
  if (referer) headers.set('referer', referer);
  // Forward the eyeball's request-shape headers (`Sec-Fetch-*`, `Accept-Language`,
  // `sec-ch-ua`, `Accept`) so the API can record how browser-shaped this arrival
  // was (AECI-658, `lib/client-signals.ts`). This is the ONLY path that needs the
  // copy: the browser tracker POSTs its own fetch, which carries them natively.
  //
  // Copied verbatim under their real names rather than renamed onto `x-aeci-*`,
  // because nothing is trusted on the strength of them — they produce an
  // annotation (`client_verdict`), never an `is_bot` verdict, so there is no
  // spoofing boundary to defend. Cache-neutral for the same reason `cookie` below
  // is: this header set exists only on the fire-and-forget analytics subrequest.
  for (const name of PAGE_VIEW_CLIENT_SIGNAL_HEADERS) {
    const value = sourceRequest.headers.get(name);
    if (value) headers.set(name, value);
  }
  // AECI-1384 — the rest of the eyeball's request, for the raw store only. A closed
  // allow-list with no IP-bearing header in it. Same no-trust footing as the loop
  // above: none of these feeds a `page_views` column.
  //
  // AECI-1386 — a privacy request writes no raw envelope, so it forwards only the
  // two signal headers from this list, and none of the raw-store headers.
  const privacy = hasPrivacySignal(sourceRequest.headers);
  for (const name of PAGE_VIEW_ARRIVAL_FORWARD_HEADERS) {
    if (privacy && !PRIVACY_SIGNAL_FORWARD.has(name)) continue;
    const value = sourceRequest.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!privacy) applyRawStoreHeaders(headers, sourceRequest, { includeEyeballUrl: true });
  // Forward the eyeball's `Cookie` so the API can decide whether this arrival is
  // the operator checking their own work (`is_operator`, ADMIN_PANEL_SPEC §13 D13).
  // The API verifies the session token itself — this header is transport, and
  // nothing in it is trusted before JWKS verification.
  //
  // This is the ONLY page-view path that needs it: the browser tracker POSTs
  // same-origin, so its cookies already ride the `/api/*` passthrough untouched.
  // Forwarding it here makes arrivals and in-app hops agree.
  //
  // Cache-neutral by construction: this header is set on the fire-and-forget
  // analytics subrequest only, after the response already exists. It can never
  // reach a response written to the shared edge cache.
  const cookie = sourceRequest.headers.get('cookie');
  if (cookie) headers.set('cookie', cookie);
  // Pathname only — never the query or hash. `page_views` stores a referrer HOST
  // for the same reason (§9.7); a concrete path carrying `?token=…` would put the
  // full URL back into the table the privacy rule keeps it out of.
  const { path: concretePath } = stripLocalePrefix(new URL(sourceRequest.url).pathname);
  const body: PageViewPayload = { ...payload, path: concretePath, navigation: 'arrival' };
  execCtx.waitUntil(
    env.API.fetch(
      new Request('https://api/api/page-views', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }),
    )
      .then((res) => {
        // Nothing here reads the body, and an unread body holds its stream open
        // (AECI-666). This fires on EVERY full-document arrival, so release it.
        discardResponseBody(res);
      })
      .catch(() => undefined),
  );
}

/**
 * Merge resolver-supplied embedded entities into the path-derived tag inputs.
 * `cacheTagInputsForPath` is path-only; the resolver knows which vendor and
 * which integrations the page actually renders. Returns `null` when the path
 * isn't cacheable (matching `cacheTagInputsForPath`'s contract).
 */
function mergeEmbeddedTags(
  base: CacheTagInputs | null,
  embedded: readonly CacheTagEntity[],
): CacheTagInputs | null {
  if (!base) return null;
  if (embedded.length === 0) return base;
  return {
    ...base,
    embedded: base.embedded ? [...base.embedded, ...embedded] : [...embedded],
  };
}

/** The metric a cut `Cache-Tag` list emits (AECI-2025, `docs/OBSERVABILITY.md`). */
export const CACHE_TAGS_TRUNCATED_METRIC = 'aeci.cache.tags.truncated';

/** A Tier B path logs at most once per isolate in this window (AECI-2025). */
export const TIER_B_LOG_INTERVAL_MS = 10 * 60 * 1000;

/** Paths an isolate holds a Tier B sample for. Past this, the oldest entry goes. */
const TIER_B_LOG_MAX_PATHS = 500;

/**
 * Per-isolate Tier B log sample: path → when it last logged and how many it skipped
 * since. Module state is deliberate: it is a rate limit on a log line, lost on isolate
 * restart at the cost of one extra line, and never read by a response.
 */
const tierBLogState = new Map<string, { loggedAtMs: number; skipped: number }>();

/**
 * Whether a Tier B render of `path` logs now. Returns the count of renders skipped since
 * the last line, or `null` to skip this one.
 */
function tierBLogSample(path: string, nowMs: number): number | null {
  const entry = tierBLogState.get(path);
  if (entry && nowMs - entry.loggedAtMs < TIER_B_LOG_INTERVAL_MS) {
    entry.skipped += 1;
    return null;
  }
  const skipped = entry?.skipped ?? 0;
  tierBLogState.delete(path);
  if (tierBLogState.size >= TIER_B_LOG_MAX_PATHS) {
    const oldest = tierBLogState.keys().next().value;
    if (oldest !== undefined) tierBLogState.delete(oldest);
  }
  tierBLogState.set(path, { loggedAtMs: nowMs, skipped: 0 });
  return skipped;
}

/** Test seam: forget every Tier B log sample. */
export function resetTierBLogSampling(): void {
  tierBLogState.clear();
}

/**
 * Counts and logs a render whose `Cache-Tag` list did not fit (AECI-2025). `reason` is
 * `degraded_ttl` for Tier A (cached on {@link TAG_OVERFLOW_TTL}) and
 * `uncacheable_product_tags_dropped` for Tier B (not stored). The metric carries only
 * `route_class` and `reason`: 3 × 2 series. Path and counts go on the warn log.
 *
 * The metric counts every occurrence. The Tier B log is sampled: a Tier B page is never
 * stored, so a busy one renders on every visit. It logs at most once per path per isolate
 * per {@link TIER_B_LOG_INTERVAL_MS}, and the line carries how many it skipped. Tier A
 * logs every time: its page is cached, so a MISS comes at most once a minute per key.
 */
function reportTruncatedTags(
  execCtx: WaitUntilContext,
  env: Bindings,
  request: Request,
  routeClass: string | undefined,
  path: string,
  tags: CacheTagComposition,
  nowMs: number = Date.now(),
): void {
  const reason = tags.cacheable ? 'degraded_ttl' : 'uncacheable_product_tags_dropped';
  const route = routeClass ?? 'unknown';
  submitCount(execCtx, env, request, CACHE_TAGS_TRUNCATED_METRIC, 1, [
    `route_class:${route}`,
    `reason:${reason}`,
  ]);
  let skipped = 0;
  if (!tags.cacheable) {
    const sample = tierBLogSample(path, nowMs);
    if (sample === null) return;
    skipped = sample;
  }
  logToPosthog(execCtx, env, request, {
    level: 'warn',
    message: CACHE_TAGS_TRUNCATED_METRIC,
    source: 'ssr-cache-tags',
    path,
    route_class: route,
    reason,
    ...(tags.cacheable ? {} : { skipped_since_last_log: skipped }),
    tags_total: tags.total,
    tags_kept: tags.kept,
    tags_bytes: tags.bytes,
    tags_invalid: tags.invalid,
    dropped_by_type: Object.entries(tags.droppedByType)
      .map(([type, count]) => `${type}:${count}`)
      .join(','),
  });
}

async function handleSsr(
  request: Request,
  env: Bindings,
  renderer: SsrRenderer,
  execCtx: WaitUntilContext,
  transformResponse?: ResponseTransform,
): Promise<Response> {
  const start = Date.now();
  const url = new URL(request.url);
  const ttl = request.method === 'GET' ? cacheControlForRoute(url) : null;
  // The API client is built per-branch (below) so cache-neutrality is structural:
  // the cookie-FORWARDING client (which lets an authenticated SSR resolver read
  // the visitor's `sb-…-auth-token` cookie — AECI-203) is constructed ONLY in the
  // non-cacheable branch and can never reach the response written to the shared
  // edge cache. The cacheable branch keeps the cookie-free client.

  // AECI-103 — bounded per-render *count* covering every branch the Worker runs:
  // the non-cacheable branch (which `aeci.page.render.duration_ms` excludes — see
  // the comment below) and the cacheable render (a native-cache MISS). Edge HITs
  // skip the Worker under WC-3, so there is no `hit` count here — HIT visibility
  // moves to `Cf-Cache-Status` + the Workers observability dashboard (WC-8). This
  // is the cost-bounded pipe-health signal. Tags are deliberately low-cardinality
  // (`cache_status` + `status_class`), with no path/slug tags, so metric cost can't blow up.
  // Documented in docs/OBSERVABILITY.md.
  const emitRenderCount = (cacheStatus: 'miss' | 'non_cacheable', statusCode: number): void => {
    submitCount(execCtx, env, request, 'aeci.ssr.render', 1, [
      `cache_status:${cacheStatus}`,
      `status_class:${Math.floor(statusCode / 100)}xx`,
    ]);
  };

  if (ttl === null) {
    // Non-cacheable branch: pass cookies through, never cache. Forward the
    // inbound `Cookie` onto the SSR→API service-binding calls so an
    // authenticated resolver (e.g. the `/admin` gate) can read the session
    // cookie. Safe here precisely because this branch never writes the response
    // to the shared edge cache.
    // `edgeCacheable: false` lets the skip link keep the whole query on a non-404
    // render here, since nothing on this branch but a 404 is stored (AECI-1848).
    const reqCtx = createRequestContext(
      createServerApiClient(env, { forwardCookieFrom: request }),
      { edgeCacheable: false, myStackEnabled: webMyStackEnabled(env) },
    );
    const rendered = await renderer(request, reqCtx);
    const transformed = transformResponse
      ? await transformResponse(rendered, env, request, execCtx)
      : rendered;
    // §9.1b / AECI-62 — a 404 on a public non-cacheable path (an unknown URL
    // hitting the wildcard route) still carries NOT_FOUND_TTL + the route:404
    // sentinel tag, so admin keeps the bulk-purge handle for negative responses.
    // AECI-1442 — never on a never-cacheable path (`isNeverCacheablePath`). A
    // 404 under `/vendor/*` or `/admin/*` can be a per-visitor "no access"
    // answer, and caching it publicly would serve it to everyone for 60 s.
    // AECI-1478 — the no-store exit still carries the security headers, so a
    // signed-in `/admin` or `/vendor` page has the same CSP as a public one.
    const finalResponse =
      transformed.status === 404 && !isNeverCacheablePath(stripLocalePrefix(url.pathname).path)
        ? withCacheHeaders(transformed, NOT_FOUND_TTL, null)
        : withSecurityHeaders(
            transformed.status >= 500 ? forceNoStore(transformed) : ensureNoStore(transformed),
          );
    emitRenderCount('non_cacheable', finalResponse.status);
    return finalResponse;
  }

  const { path: localePath } = stripLocalePrefix(url.pathname);

  // AECI-66 / Phase 2 §14 — emit `aeci.page.render.duration_ms` for cacheable
  // routes, tagged by `route_class` (detail/index/browse) + `cache_status` +
  // `status_class` so the dashboard's 4xx/5xx widget can split on it. Under WC-3
  // the Worker only runs on a native-cache MISS (edge HITs skip it), so the sole
  // `cache_status` value here is `MISS`; HIT-rate visibility moves to
  // `Cf-Cache-Status` + the Workers observability dashboard (WC-8). Non-cacheable
  // paths (the 404 wildcard, non-GET) have no route_class and are intentionally
  // excluded from this histogram — they're covered by the `aeci.ssr.render` count
  // metric (AECI-103, emitted on every branch). Documented in docs/OBSERVABILITY.md.
  //
  // No raw `status_code` tag (AECI-642/AECI-645, POSTHOG_MIGRATION_SPEC.md §3.5):
  // it multiplied this metric's series against PostHog's per-window series
  // guardrail. The exact code lives on the error log for the same render. No new
  // tag goes on this metric without redoing the §AW4 series arithmetic.
  const routeClass = cacheTagInputsForPath(localePath)?.route;
  const emitRenderMetric = (statusCode: number): void => {
    if (!routeClass) return;
    // `status_class` (2xx/4xx/5xx) is what the error-rate widget + alert split
    // on — tag filters can't do a numeric `>= 400` comparison on a status code.
    submitDistribution(execCtx, env, request, 'aeci.page.render.duration_ms', Date.now() - start, [
      `route_class:${routeClass}`,
      'cache_status:MISS',
      `status_class:${Math.floor(statusCode / 100)}xx`,
    ]);
  };

  // Cacheable branch: cookie-stripped render. The native Workers Cache (WC-3)
  // stores the response from its `Cache-Control` and serves future HITs in front
  // of the Worker, so there is no `caches.default` match/put here — reaching this
  // code at all means the platform cache missed (or is revalidating).
  const sanitized = stripVisitorStateCookies(request);
  // Cookie-FREE API client on the cacheable branch: this render can be stored by
  // the shared edge cache, so it must never forward a visitor's session cookie
  // (cache-neutrality). The cookie-stripped `sanitized` request goes to SSR; the
  // client below carries no inbound auth.
  // The My stack switch is tier state, not visitor state, so it may shape a cached
  // render (AECI-2474). Flipping it is a deploy, which starts a fresh cache namespace.
  const reqCtx = createRequestContext(createServerApiClient(env), {
    myStackEnabled: webMyStackEnabled(env),
  });
  const rendered = await renderer(sanitized, reqCtx);
  // Transform BEFORE the response is returned so the cached payload carries any
  // deployment-scoped inserts (e.g. the PostHog `phc_` token).
  const transformed = transformResponse
    ? await transformResponse(rendered, env, request, execCtx)
    : rendered;
  const tagInputs = mergeEmbeddedTags(cacheTagInputsForPath(localePath), reqCtx.embedded);
  // `start` was read before the render. A clock read after it could put a page
  // rendered just before a boundary on a full TTL past that boundary. Every page also
  // ends at the next legal effective moment (AECI-1689).
  const { response, tags } = withCacheHeadersAndTags(
    transformed,
    legalPageTtl(ttl, localePath, start, reqCtx.legalStateUncertain),
    tagInputs,
  );
  // AECI-2025: this branch runs only on a native-cache MISS, so a cut tag list is
  // reported once per render that could have been stored, never on a HIT.
  if (tags?.truncated) reportTruncatedTags(execCtx, env, request, routeClass, url.pathname, tags);
  emitRenderMetric(response.status);
  emitRenderCount('miss', response.status);

  return withMarkdownAlternateLink(response, url.pathname, localePath);
}

/**
 * AECI-1433 — a 200 page that has a Markdown copy names it in a `Link` header, beside
 * the `<link rel="alternate">` `MetaService` writes into the head. Path-derived, so it
 * is the same for every visitor and safe in the cached payload.
 */
function withMarkdownAlternateLink(
  response: Response,
  pathname: string,
  localePath: string,
): Response {
  if (response.status !== 200) return response;
  const twin = markdownTwinPath(localePath);
  if (twin === null) return response;
  const prefix = pathname.slice(0, pathname.length - localePath.length);
  const headers = new Headers(response.headers);
  headers.append('Link', `<${prefix}${twin}>; rel="alternate"; type="text/markdown"`);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ─── Hono app wiring ───────────────────────────────────────────────────────

/**
 * Build the Hono app. The SSR renderer is required so tests can inject a
 * stub without booting Angular; the Worker entry (`server.ts`) supplies the
 * real Angular renderer.
 */
export function createApp(options: {
  ssrRenderer: SsrRenderer;
  transformResponse?: ResponseTransform;
}): Hono<{
  Bindings: Bindings;
}> {
  const renderer = options.ssrRenderer;
  const transformResponse = options.transformResponse;
  const app = new Hono<{ Bindings: Bindings }>();

  // Crawler block for the non-indexed envs (`server/robots-policy.ts`). FAIL-CLOSED: unless
  // `ALLOW_INDEXING=true`, stamp `X-Robots-Tag: noindex, nofollow` on every
  // response so demo (public, NOT behind Access), and staging never
  // enter a search index — even when a crawler ignores robots.txt or reaches a
  // URL via an external link. Registered first so it wraps every route.
  //
  // `/api/*` is skipped: those are byte-for-byte proxied to the private API
  // Worker (JSON, never indexable) and the passthrough contract keeps them
  // untouched. The response is rebuilt rather than mutated in place because a
  // response's headers may be immutable. Under native Workers Cache (WC-3) a HIT
  // skips the Worker, so this egress stamp runs only on the render that populates
  // the cache. Because the middleware is registered on the default entrypoint the
  // cache wraps, the stamp lands BEFORE the platform stores the response — the
  // `noindex` decision is baked into the stored payload and served verbatim on
  // every subsequent HIT (no per-HIT re-stamp is possible, and none is needed).
  // The env-specific bake is safe: each env is its own Worker + cache with its own
  // `ALLOW_INDEXING`. This is the single stamp site on purpose — an egress wrapper
  // over EVERY response covers redirects, /robots.txt, /sitemap.xml, and 404s that
  // `withCacheHeaders` (2xx/404 only) would miss. The WC-8 (AECI-322) bake test in
  // server.spec.ts pins this, so a front-of-Worker HIT can never leak an indexable
  // non-prod page (docs/CACHE_STRATEGY.md §7.1).
  app.use('*', async (c, next) => {
    await next();
    const pathname = new URL(c.req.url).pathname;
    // A path `pathForcesNoindex` covers stays noindex even in the indexed env.
    // Same stamp, same bake. Today that is only the archived legal versions
    // (AECI-1361).
    if (indexingAllowed(c.env) && !pathForcesNoindex(stripLocalePrefix(pathname).path)) return;
    if (pathname.startsWith('/api/')) return;
    const res = c.res;
    if (res.headers.get('X-Robots-Tag')) return;
    const headers = new Headers(res.headers);
    headers.set('X-Robots-Tag', NOINDEX_DIRECTIVE);
    c.res = new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  });

  // /api/* — raw passthrough to the private API Worker via the service
  // binding. Cookies (Supabase session, anti-CSRF, anything else) MUST reach
  // the API Worker untouched. No envelope normalization on this path; SSR
  // data loaders that want normalization go through `createServerApiClient`.
  //
  // Two enriched POST exceptions rebuild the request with trusted Cloudflare
  // request-context headers (request.cf doesn't survive the binding) after
  // stripping any client-supplied copies (anti-spoof):
  //   - `POST /api/page-views` (AECI-177) → `PAGE_VIEW_CF_HEADERS`, plus the
  //     `PAGE_VIEW_WRITER_HEADER` provenance stamp (AECI-871) that tells the API
  //     this write really did come from a browser POST rather than from a body
  //     field claiming so.
  //   - `POST /api/subscribe` + `/api/feedback` (AECI-275), the `LANDING_CF_PATHS` →
  //     `LANDING_CF_HEADERS`, the lead-capture geo. UTM + referrer still ride the
  //     body; only geo is header-forwarded.
  // Every other `/api/*` request forwards `c.req.raw` byte-for-byte, except that a
  // client-supplied trusted header is dropped first.
  //
  // AECI-2376: the strip runs on EVERY forwarded request, and the branch matches
  // `c.req.path`. That is the percent-decoded path Hono routes
  // on, in this Worker and in the API Worker alike. Matching the raw
  // `URL.pathname` let `POST /api/page%2Dviews` skip the strip while the API still
  // routed it to the page-views handler, so a forged writer stamp or CF context
  // reached the row.
  //
  // The two enriched builders take the eyeball request itself, not a rebuilt copy,
  // because they read its `request.cf`. Each strips the full trusted set first.
  app.all('/api/*', async (c) => {
    const req = c.req.raw;
    if (req.method === 'POST') {
      const pathname = c.req.path;
      if (pathname === '/api/page-views') {
        return c.env.API.fetch(withForwardedCfContext(req));
      }
      if (LANDING_CF_PATHS.has(pathname)) {
        return c.env.API.fetch(withForwardedLandingCf(req));
      }
    }
    return neverEdgeCachedApi(await c.env.API.fetch(withoutTrustedForwardHeaders(req)));
  });

  // AECI-2574: OAuth discovery for the admin MCP server. Clients look for
  // `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`
  // at the host root, so these two families forward to the API Worker like `/api/*`
  // (`apps/api/src/lib/admin-mcp/`). Any other `/.well-known/` path falls through.
  // Never edge-cached, whatever the API sets: the API answers 404 on a tier where the
  // server is off, and a header-less answer would fall to Cloudflare's default heuristics.
  app.all('/.well-known/*', async (c, next) => {
    if (!isOAuthWellKnownPath(c.req.path)) return next();
    return forceNoStore(await c.env.API.fetch(withoutTrustedForwardHeaders(c.req.raw)));
  });

  // POST /admin/purge: manual cache invalidation (AECI-56, WC-6). Non-cacheable; the handler
  // authenticates with `ADMIN_PURGE_TOKEN` and evicts this SSR Worker's own
  // native cache in-process via `ctx.cache.purge()` (no CF REST call).
  app.post('/admin/purge', createAdminPurgeHandler());

  // GET /sitemap.xml — SEO discovery surface (AECI-63 / Phase 2.17). Handled
  // here, not by Angular. Since AECI-1505 the catalog half is NOT built per
  // request: `GET /api/sitemap.xml` streams the fragment the API's
  // `sitemap-rebuild` cron stored in KV, and this route wraps it with the
  // prolog, the static and docs entries, and `</urlset>` (`streamSitemapXml`).
  // `Cache-Tag: sitemap,taxonomy` is set literally rather than via
  // `buildCacheTags` (which only emits `route:*`/entity tags). The rebuild job
  // purges `sitemap` once after each store. On an API failure we return a
  // non-cacheable 500, and a stream that fails part-way errors the body, so a
  // broken document is never pinned at the edge for the hour-long TTL.
  app.get('/sitemap.xml', async (c) => {
    try {
      const res = await c.env.API.fetch(new Request('https://api/api/sitemap.xml'));
      const base = res.headers.get(SITEMAP_FRAGMENT_HEADERS.base);
      if (!res.ok || !res.body || !base) {
        discardResponseBody(res);
        throw new Error(`sitemap fragment unavailable: ${res.status}`);
      }
      const own = await staticSitemapEntries(base, webMyStackEnabled(c.env) ? ['my-stack'] : []);
      const catalogCount = Number(res.headers.get(SITEMAP_FRAGMENT_HEADERS.urlCount) ?? 0);
      if (own.length + catalogCount > SITEMAP_MAX_URLS) {
        console.warn(
          `[sitemap] ${own.length + catalogCount} URLs exceeds the ${SITEMAP_MAX_URLS}-URL ` +
            `sitemap protocol limit; a <sitemapindex> split is required (deferred per AECI-63).`,
        );
      }
      const body = streamSitemapXml(own, res.body, (p) => c.executionCtx.waitUntil(p));
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          'Cache-Control': buildCacheControl({ edge: 3600, browser: 0 }),
          'Cache-Tag': 'sitemap,taxonomy',
        },
      });
    } catch {
      return new Response('sitemap unavailable', {
        status: 500,
        headers: { 'Cache-Control': 'private, no-store' },
      });
    }
  });

  // GET /robots.txt — when indexing is allowed, allows the public surface and
  // points at the sitemap (the `Sitemap:` line is derived from the request
  // origin so it is correct per environment). When indexing is disallowed
  // (every env but production), `Allow: /` with no sitemap line:
  // crawling stays permitted so the `X-Robots-Tag: noindex` egress stamp above
  // is actually seen and honored; a `Disallow: /` would hide the noindex from
  // compliant crawlers. Long-lived edge + browser TTL (CACHE_STRATEGY.md §4).
  app.get('/robots.txt', (c) => {
    const origin = new URL(c.req.url).origin;
    return new Response(buildRobotsTxt(origin, indexingAllowed(c.env)), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': buildCacheControl({ edge: 86_400, browser: 86_400 }),
      },
    });
  });

  // GET /llms.txt — the index for AI assistants (AECI-785, STAGE_2_5_SPEC.md §7.3). Static
  // and build-inlined (`server/llms.ts`), so it changes only on deploy and needs no
  // `Cache-Tag`; links are built from the request origin, like robots.txt. Served in every
  // tier; the egress stamp above adds `noindex` off production. Registered before the
  // IndexNow `*.txt` param route below, which would otherwise answer it with a 404.
  app.get('/llms.txt', (c) => {
    const origin = new URL(c.req.url).origin;
    return new Response(buildLlmsTxt(origin), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': buildCacheControl({ edge: 86_400, browser: 86_400 }),
      },
    });
  });

  // GET /{INDEXNOW_KEY}.txt — IndexNow key-verification file (AECI-236, §20.2).
  // Search engines fetch it to confirm host ownership before honoring the daily
  // IndexNow batch the `indexnow-send` runner submits (AECI-1476). Only the
  // configured key file is served (text/plain = the key); every other root-level
  // `*.txt` (and a wrong/unset key) falls through to the SSR catch-all → branded
  // 404. The literal `/robots.txt` above is registered first, so this param route
  // never intercepts it. Only production sets INDEXNOW_KEY.
  app.get('/:file{[^/]+\\.txt}', createIndexNowKeyHandler());

  // GET /_version — the SSR Worker's OWN build metadata (AECI-92). Served here,
  // NOT proxied: `/api/version` forwards raw to the API Worker and so only ever
  // reports the API Worker's SHA. This route reports the SSR Worker's
  // `COMMIT_SHA` so CI can verify the SSR bundle is current independently of the
  // API deploy. `private, no-store` (set in the handler), no `Cache-Tag`.
  app.get('/_version', createVersionHandler());

  // GET /auth/whoami: the AECI-193 auth-spike smoke route. It was marked
  // throwaway until Phase 5.5, which has shipped; `e2e/auth-whoami.spec.ts` still
  // uses it. Registered before the SSR catch-all so
  // it wins; `/auth/*` is already non-cacheable in the route classifier (the
  // fail-closed matrix above), so no classifier or `VISITOR_STATE_COOKIES`
  // change accompanies it. 401 without a session cookie, 200 (with a
  // full-chain API-Worker verification payload) with one.
  app.get('/auth/whoami', createAuthWhoamiHandler());

  // GET /auth/callback: the PKCE callback (AECI-195): code → session
  // (cookies set via the @supabase/ssr Hono adapter), defensive
  // profile-ensure over the service binding, 303 to the validated same-origin
  // `return` path (errors → /auth/login?error=…). Registered before the SSR
  // catch-all so it wins; `/auth/*` is already non-cacheable in the route
  // classifier, so no classifier or `VISITOR_STATE_COOKIES` change.
  app.get('/auth/callback', createAuthCallbackHandler());

  // AECI-121 — permanent redirects for the renamed taxonomy facet
  // (Discipline → Audience). Registered BEFORE the SSR catch-all so they win;
  // `/disciplines/*` no longer SSRs (the Angular route is `/audiences/:slug` and
  // `ROUTE_CACHE_PATTERNS` lists `/audiences`). 301 (permanent) so search engines
  // transfer link equity to the canonical `/audiences/*` URLs, with the query
  // string preserved in the Location so a filtered legacy link keeps its facets.
  //
  // Cache-Control is `private, max-age=3600` — browser-cacheable but NOT
  // edge-cacheable (AECI-318 / WC-4). The Location embeds the query, but the WC-4
  // gateway normalizes the shared-edge cache key and strips the query for
  // non-listing paths like `/disciplines/*` (not in `ROUTE_CACHE_PATTERNS`); a
  // shared edge entry would therefore collapse distinct-query links onto whichever
  // Location warmed it first, serving the wrong redirect target. `private` keeps
  // this off the edge; the browser keys on the full URL, so per-URL client caching
  // stays correct. No `Cache-Tag` — nothing is edge-stored to purge, and the
  // slug→audience mapping is immutable. Locale-prefixed `/es/disciplines/...` (no
  // locales ship yet) would fall through to the SSR 404, acceptable until a locale
  // is added.
  const audienceRedirect = (c: Context<{ Bindings: Bindings }>): Response => {
    const url = new URL(c.req.url);
    const targetPath = url.pathname.replace(/^\/disciplines/, '/audiences');
    return new Response(null, {
      status: 301,
      headers: {
        Location: `${url.origin}${targetPath}${url.search}`,
        'Cache-Control': 'private, max-age=3600',
      },
    });
  };
  app.get('/disciplines', audienceRedirect);
  app.get('/disciplines/:slug', audienceRedirect);

  // AECI-165 — the `/vendors` and `/integrations` index/listing pages were
  // removed. They were previously
  // indexable and in `sitemap.xml`, so they 301-redirect to `/products` (the
  // remaining directory listing) rather than 404 — search engines transfer link
  // equity instead of dropping the URLs. Registered BEFORE the SSR catch-all so
  // they win, and as a standalone Response (NOT through `handleSsr`, which forces
  // 3xx to `no-store`) so the permanent mapping stays edge-cacheable. Only the
  // bare index paths match here — `/vendors/:slug`, the claim/correction forms,
  // and `/integrations/:id` fall through to the SSR pipeline unchanged. The
  // mapping never changes, so no `Cache-Tag` purge handle is needed. The query
  // string is dropped: the old listing's `page` / `sort` / `sourceProductId`
  // params don't map onto `/products`. Locale-prefixed `/es/vendors` (no locales
  // ship yet) would fall through to the SSR 404, acceptable until a locale lands.
  const removedIndexRedirect = (c: Context<{ Bindings: Bindings }>): Response => {
    const url = new URL(c.req.url);
    return new Response(null, {
      status: 301,
      headers: {
        Location: `${url.origin}/products`,
        'Cache-Control': buildCacheControl({ edge: 86_400, browser: 3_600 }),
      },
    });
  };
  app.get('/vendors', removedIndexRedirect);
  app.get('/integrations', removedIndexRedirect);

  // AECI-978 / AECI-979: a retired product, vendor or taxonomy slug is a DATA change,
  // not a deploy. Insert a `slug_redirects` row (`STAGE_3_SPEC.md` §2.6 option B). Do
  // not add a route. The detail resolvers and the taxonomy browse resolver read the
  // map on their not-found branch and emit the 301 with the same `Cache-Control`.
  // The map is read only after the entity read missed, so a row can be seeded ahead
  // of the data op that deletes the entity.
  //
  // The redirects left in this file are whole route CLASSES with immutable
  // mappings (`/disciplines/*`, `/vendors`, `/integrations`, `/integrations/:id`)
  // plus three renamed docs pages, below. None of them is a per-entity 301.

  // AECI-1264: a renamed docs page, from
  // `/docs/vendors/plans-and-the-account-label` to `/docs/vendors/plans`. The old
  // URL was live in production and linked from emails and bookmarks, so it answers a permanent
  // redirect rather than the `**` 404. A standalone Response registered before the SSR catch-all, edge-cacheable,
  // no `Cache-Tag` (the mapping never changes and docs content only changes on
  // deploy). The query string is dropped: docs pages read none, and keeping a
  // query-free `Location` is what lets this stay `public` (`CACHE_STRATEGY.md`,
  // the WC-4 standalone-redirect rule). A `#fragment` never reaches the server,
  // and browsers carry it across the 301 themselves.
  app.get('/docs/vendors/plans-and-the-account-label', (c) => {
    const url = new URL(c.req.url);
    return new Response(null, {
      status: 301,
      headers: {
        Location: `${url.origin}/docs/vendors/plans`,
        'Cache-Control': buildCacheControl({ edge: 86_400, browser: 3_600 }),
      },
    });
  });

  // AECI-1267 — two more renamed vendor-guide pages, with plainer names. The old
  // slugs were live in production and linked from the portal's "Learn more"
  // links, so each answers a permanent redirect. Same shape as the plans redirect
  // above: standalone, edge-cacheable, no `Cache-Tag`, query string dropped.
  const RENAMED_VENDOR_DOCS: ReadonlyArray<readonly [from: string, to: string]> = [
    ['/docs/vendors/contests-and-protests', '/docs/vendors/requesting-changes-and-appeals'],
    ['/docs/vendors/attesting-an-integration', '/docs/vendors/confirming-integration-data'],
  ];
  for (const [from, to] of RENAMED_VENDOR_DOCS) {
    app.get(from, (c) => {
      const url = new URL(c.req.url);
      return new Response(null, {
        status: 301,
        headers: {
          Location: `${url.origin}${to}`,
          'Cache-Control': buildCacheControl({ edge: 86_400, browser: 3_600 }),
        },
      });
    });
  }

  // AECI-294 (Stage 1.5) — the standalone `/integrations/:id` detail page was
  // consolidated into the product-PAIR page. Any legacy link 301-redirects to the
  // canonical pair URL: we resolve the integration's two product slugs via the
  // API binding, pick the alphabetically-first as the context (`defaultIntegrationContext`
  // — the SAME rule the pair route, canonical, and sitemap use), and redirect.
  // The 301 is emitted as a standalone Response (NOT via `handleSsr`, which forces
  // 3xx to `no-store`) so the permanent mapping stays edge-cacheable, and tagged
  // `integration:{id}` so a promote touching that integration can purge the
  // redirect. Slugs are immutable (§6.2), so the target is stable. Registered
  // BEFORE the SSR catch-all so it wins. An unknown id is NOT redirected — it
  // renders the standard SSR 404 (the Angular `**` wildcard: branded, accessible,
  // `noindex`, with `NOT_FOUND_TTL` + `route:404`), exactly like a junk
  // product/vendor slug, so junk ids never 301 to `/products`.
  const pairRedirect = async (c: Context<{ Bindings: Bindings }>): Promise<Response> => {
    const url = new URL(c.req.url);
    const id = c.req.param('id');
    // Delegate to the SSR pipeline so a missing/unknown id gets the real 404 page
    // (accessible + noindex), not a bare text body. `/integrations/:id` is
    // non-cacheable, so `handleSsr` renders the `**` wildcard and applies
    // `NOT_FOUND_TTL` + `route:404` to the 404 response.
    const notFound = () => handleSsr(c.req.raw, c.env, renderer, c.executionCtx, transformResponse);
    if (!id) return notFound();

    // A retired row answers only its two slugs (AECI-1010), which is all this reads.
    let integration: IntegrationDetailResponse | null = null;
    try {
      integration = await createServerApiClient(c.env).request<IntegrationDetailResponse>(
        `/api/integrations/${encodeURIComponent(id)}`,
      );
    } catch (err) {
      // A NOT_FOUND (unknown/malformed id) → render the SSR 404 below; any other
      // API error is a real failure and must surface.
      if (!(isServerApiError(err) && err.status === 404)) throw err;
    }

    if (!integration) return notFound();

    const context = defaultIntegrationContext(integration.source.slug, integration.target.slug);
    const other =
      context === integration.source.slug ? integration.target.slug : integration.source.slug;

    return new Response(null, {
      status: 301,
      headers: {
        Location: `${url.origin}/products/${context}/integrations/${other}`,
        'Cache-Control': buildCacheControl({ edge: 86_400, browser: 3_600 }),
        'Cache-Tag': `integration:${id}`,
      },
    });
  };
  app.get('/integrations/:id', pairRedirect);

  // AECI-2572 — an old directory filter link (`/products?category_id=<uuid>`) 301s to
  // the slug form (`?category=bim`). The sidebar has written slugs since AECI-2572;
  // the id params are still cache-key params so this redirect is edge-cached per
  // id set. One `/api/taxonomy` read maps every id. The 301 carries the `taxonomy`
  // tag, so a purge of the term vocabulary also clears a redirect whose target
  // names a slug that has since changed.
  //
  // A failed read answers an uncached 302 to the same URL without the id params,
  // never the SSR page: that page would render unfiltered and be edge-cached
  // under the old link's key until it expired, even after the API recovered.
  app.get('*', async (c, next) => {
    const url = new URL(c.req.url);
    const { path } = stripLocalePrefix(url.pathname);
    if (!isListingPath(path) || !hasLegacyFilterParams(url.searchParams)) return next();
    let terms: TaxonomyResponse;
    try {
      terms = await createServerApiClient(c.env).request<TaxonomyResponse>('/api/taxonomy');
    } catch (err) {
      console.warn('legacy filter redirect: taxonomy read failed', err);
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${url.origin}${legacyFilterLocation(url, NO_TERMS)}`,
          'Cache-Control': 'private, no-store',
        },
      });
    }
    return new Response(null, {
      status: 301,
      headers: {
        Location: `${url.origin}${legacyFilterLocation(url, terms)}`,
        'Cache-Control': buildCacheControl({ edge: 86_400, browser: 3_600 }),
        'Cache-Tag': 'taxonomy',
      },
    });
  });

  // Everything else: cache-aware SSR pipeline.
  app.all('*', async (c) => {
    // `/preview/*` is dev/preview-only. Block on the public tiers (production +
    // demo) before invoking Angular so the lazy preview chunks never load on a
    // public, non-Access-gated Worker. See `isPreviewPath` above for the
    // path-shape contract and `@aeci/shared/deploy-env` for `isPublicSite`.
    if (isPublicSite(c.env.ENV)) {
      const url = new URL(c.req.url);
      if (isPreviewPath(url.pathname)) {
        return new Response('Page not found.', {
          status: 404,
          headers: { 'Cache-Control': 'private, no-store' },
        });
      }
    }

    // AECI-200 / AECI-202 — auth-gate the review-submission form and the
    // `/account` page, and since AECI-1296 the `/welcome` onboarding form. All
    // three routes are already non-cacheable (no
    // `ROUTE_CACHE_PATTERNS` match), so this gate runs on a request that would
    // otherwise SSR. A logged-out visitor (no session cookie) is 303-redirected
    // to `/auth/login?return=<path>` so they bounce straight back after signing
    // in; the `return` value is narrowed by `sanitizeReturnPath` (same-origin
    // only) and carries the arrival params and no other query (`signInReturnPath`,
    // AECI-1208). The redirect is `no-store`. With a cookie present the request falls
    // through to the normal SSR render (the API verifies the token on writes).
    {
      const url = new URL(c.req.url);
      const { path } = stripLocalePrefix(url.pathname);
      if (
        (isReviewPath(path) ||
          isAccountPath(path, webMyStackEnabled(c.env)) ||
          isWelcomePath(path) ||
          isTermsAcceptPath(path)) &&
        !hasSessionCookie(c.req.raw)
      ) {
        // `/auth/terms` returns to the destination it carried, not to itself: its own
        // query would be dropped here and the seat invite or page lost (AECI-1637).
        const returnPath = isTermsAcceptPath(path)
          ? termsAcceptSignInReturnPath(url)
          : signInReturnPath(url);
        const query = returnPath === '/' ? '' : `?return=${encodeURIComponent(returnPath)}`;
        return new Response(null, {
          status: 303,
          headers: {
            Location: `/auth/login${query}`,
            'Cache-Control': 'private, no-store',
          },
        });
      }
    }

    // AECI-203 — anon gate for the admin surface. `/admin/*` is non-cacheable
    // (fail-closed classifier). A logged-out GET (no session cookie) is
    // 303-redirected to `/auth/login?return=<path>` — friendlier than a bare 404
    // for an admin whose session expired, and the same bounce as the review gate.
    // An AUTHENTICATED non-admin is NOT handled here: the request falls through to
    // SSR, the `/admin` resolver calls `GET /api/admin/summary`, and a 403 is
    // mapped to a 404 render (don't reveal the surface). GET-only so it can't
    // intercept the API Worker's earlier-registered `POST /admin/purge`.
    // AECI-520 extends the same gate to the Stage 2 vendor portal `/vendor*`,
    // which carries the `/admin` resolver pattern:
    // `vendorMeResolver` calls `GET /api/vendor/me` and maps a 403/404 to a
    // 404 render, a 401 to `/auth/login?return=<url>` (AECI-954). That is not
    // optional, because this gate only stops ANONYMOUS visitors: an
    // authenticated non-vendor reaches SSR either way, and so does a visitor
    // whose access token expired — `hasSessionCookie` is presence-only.
    // `isVendorPath` matches the deep section paths too
    // (`/vendor/:vendorSlug/products/:productSlug`,
    // `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.2), so the bounce carries the whole
    // path through in `?return=` and the visitor lands back where they aimed.
    if (c.req.method === 'GET') {
      const url = new URL(c.req.url);
      const { path } = stripLocalePrefix(url.pathname);
      if ((isAdminPath(path) || isVendorPath(path)) && !hasSessionCookie(c.req.raw)) {
        const returnPath = signInReturnPath(url);
        const query = returnPath === '/' ? '' : `?return=${encodeURIComponent(returnPath)}`;
        return new Response(null, {
          status: 303,
          headers: {
            Location: `/auth/login${query}`,
            'Cache-Control': 'private, no-store',
          },
        });
      }

      // Server-side session refresh on the authenticated surfaces. A cookie
      // that got past the presence gate above may hold an EXPIRED access token
      // beside a live refresh token (the ordinary "back after an hour" state).
      // Trading it here lets the resolver's forwarded cookie authenticate on the
      // first try, instead of a 401 → `/auth/login` → "Restoring your session"
      // → client navigation back. A fresh token costs no network. All five
      // paths are non-cacheable, which is what makes the `Set-Cookie` safe —
      // see `server/auth/session-refresh.ts` for why this does not reopen
      // ADMIN_PANEL_SPEC.md §13 D22.
      if (
        (isAdminPath(path) ||
          isVendorPath(path) ||
          isAccountPath(path, webMyStackEnabled(c.env)) ||
          isWelcomePath(path) ||
          isTermsAcceptPath(path)) &&
        hasSessionCookie(c.req.raw)
      ) {
        const refreshed = await refreshSessionCookies(c.req.raw, c.env);
        const response = await handleSsr(
          refreshed.request,
          c.env,
          renderer,
          c.executionCtx,
          transformResponse,
        );
        return withRefreshedCookies(response, refreshed.setCookies);
      }
    }

    return handleSsr(c.req.raw, c.env, renderer, c.executionCtx, transformResponse);
  });

  return app;
}
