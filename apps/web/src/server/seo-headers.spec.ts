import { describe, expect, it } from 'vitest';

import {
  CONTENT_SECURITY_POLICY,
  CROSS_ORIGIN_OPENER_POLICY,
  PERMISSIONS_POLICY,
  REFERRER_POLICY,
  applySecurityHeaders,
  applySeoHeaders,
} from './seo-headers';

describe('applySeoHeaders', () => {
  it('sets Vary: Accept-Language, stripping any upstream Vary first', () => {
    const headers = new Headers({ vary: 'Cookie' });
    applySeoHeaders(headers);
    expect(headers.get('vary')).toBe('Accept-Language');
  });

  it('never emits the forbidden Vary values (Cookie / User-Agent)', () => {
    // Seed BOTH forbidden values upstream — delete-then-set must drop them.
    const headers = new Headers();
    headers.append('vary', 'Cookie');
    headers.append('vary', 'User-Agent');
    applySeoHeaders(headers);
    const vary = headers.get('vary') ?? '';
    expect(vary).toBe('Accept-Language');
    expect(vary).not.toMatch(/cookie/i);
    expect(vary).not.toMatch(/user-agent/i);
  });

  it('appends the sitemap Link, preserving an upstream preload Link', () => {
    const headers = new Headers({ link: '</main.js>; rel=preload; as=script' });
    applySeoHeaders(headers);
    const link = headers.get('link') ?? '';
    expect(link).toContain('</sitemap.xml>; rel=sitemap');
    expect(link).toContain('</main.js>; rel=preload; as=script');
  });

  it('emits the sitemap Link when there is no upstream Link', () => {
    const headers = new Headers();
    applySeoHeaders(headers);
    expect(headers.get('link')).toBe('</sitemap.xml>; rel=sitemap');
  });

  it('sets the Content-Security-Policy header', () => {
    const headers = new Headers();
    applySeoHeaders(headers);
    expect(headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
  });

  it('sets Referrer-Policy and Permissions-Policy (AECI-1478)', () => {
    const headers = new Headers();
    applySeoHeaders(headers);
    expect(headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY);
  });

  it('sets Cross-Origin-Opener-Policy to same-origin (AECI-2421)', () => {
    const headers = new Headers();
    applySeoHeaders(headers);
    expect(headers.get('cross-origin-opener-policy')).toBe(CROSS_ORIGIN_OPENER_POLICY);
    expect(CROSS_ORIGIN_OPENER_POLICY).toBe('same-origin');
  });
});

describe('applySecurityHeaders (AECI-1478)', () => {
  it('sets the four security headers and no SEO headers', () => {
    const headers = new Headers();
    applySecurityHeaders(headers);
    expect(headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expect(headers.get('referrer-policy')).toBe(REFERRER_POLICY);
    expect(headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY);
    expect(headers.get('cross-origin-opener-policy')).toBe('same-origin');
    // The SEO pair belongs to cacheable responses only.
    expect(headers.get('vary')).toBeNull();
    expect(headers.get('link')).toBeNull();
  });

  it('overwrites an upstream value instead of appending', () => {
    const headers = new Headers({ 'referrer-policy': 'unsafe-url' });
    applySecurityHeaders(headers);
    expect(headers.get('referrer-policy')).toBe(REFERRER_POLICY);
  });
});

describe('PERMISSIONS_POLICY', () => {
  it('denies the powerful features the app never uses', () => {
    for (const feature of ['camera', 'microphone', 'geolocation', 'payment', 'usb']) {
      expect(PERMISSIONS_POLICY).toContain(`${feature}=()`);
    }
  });

  it('omits the retired FLoC token, which Chrome reports as unrecognized', () => {
    expect(PERMISSIONS_POLICY).not.toContain('interest-cohort');
  });

  it('leaves clipboard-write alone (the admin and vendor copy buttons use it)', () => {
    expect(PERMISSIONS_POLICY).not.toContain('clipboard');
  });
});

describe('CONTENT_SECURITY_POLICY', () => {
  it('allows inline scripts (cache-safe theme + bootstraps + Angular event-replay)', () => {
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self' 'unsafe-inline'");
  });

  it('loads fonts from our own origin only (self-hosted since AECI-1892)', () => {
    expect(CONTENT_SECURITY_POLICY).toContain("font-src 'self';");
    expect(CONTENT_SECURITY_POLICY).toContain("style-src 'self' 'unsafe-inline';");
    expect(CONTENT_SECURITY_POLICY).not.toContain('fonts.googleapis.com');
    expect(CONTENT_SECURITY_POLICY).not.toContain('fonts.gstatic.com');
  });

  it('carries no Datadog intake host on connect-src (AECI-651)', () => {
    // The Datadog leg is gone; a lingering `browser-intake-*` allowlist entry
    // would be a live CSP grant to a vendor the app no longer talks to.
    expect(CONTENT_SECURITY_POLICY).not.toContain('datadoghq');
  });

  it('allows the Algolia search origins on connect-src (AECI-136)', () => {
    // InstantSearch resolves the query host as `{appId}-dsn.algolia.net` with
    // `{appId}-{1,2,3}.algolianet.com` retry fallbacks — the two wildcards cover
    // every search XHR. Without these, /search (Phase 3.9) would be CSP-blocked.
    expect(CONTENT_SECURITY_POLICY).toContain('https://*.algolia.net');
    expect(CONTENT_SECURITY_POLICY).toContain('https://*.algolianet.com');
  });

  it('allows the PostHog US ingestion + assets hosts on connect-src (AECI-239)', () => {
    // The browser PostHog client POSTs events to us.i.posthog.com and fetches
    // remote config from us-assets.i.posthog.com. With
    // disable_external_dependency_loading the SDK never injects a remote script,
    // so these live on connect-src only and script-src is untouched. Region is
    // pinned to US — EU would need the eu.* hosts swapped in here.
    expect(CONTENT_SECURITY_POLICY).toMatch(/connect-src[^;]*https:\/\/us\.i\.posthog\.com/);
    expect(CONTENT_SECURITY_POLICY).toMatch(/connect-src[^;]*https:\/\/us-assets\.i\.posthog\.com/);
    // Must NOT leak into script-src — that's the whole point of bundling + no
    // external dependency loading.
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/script-src[^;]*posthog/);
  });

  it('allows the shared Supabase auth project origin on connect-src (browser auth, AECI-194 / ADR 0017)', () => {
    // The @supabase/ssr browser client XHRs to https://<ref>.supabase.co/auth/v1/*
    // (getSession/token-refresh, magic-link OTP, sign-out). Per ADR 0017 there is
    // ONE shared auth project across all environments, so the SINGLE ref
    // (ktuhnlypztujpsseujzx) is allowlisted explicitly. Missing the origin makes
    // every signed-in page CSP-refuse its SessionStatus probe in a refresh-retry
    // loop (the staging regression).
    expect(CONTENT_SECURITY_POLICY).toMatch(
      /connect-src[^;]*https:\/\/ktuhnlypztujpsseujzx\.supabase\.co/,
    );
    // The retired per-env project refs must NOT linger in the CSP.
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/dmbygwupskttzsvfzluq|jgxebjufabtwkcgxjqvk/);
    // Auth is REST-only (no realtime subscriptions) and OAuth is a top-level
    // navigation — neither needs script-src, so Supabase stays out of it.
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/script-src[^;]*supabase/);
  });

  it('allows the Cloudflare Web Analytics beacon (script + report hosts)', () => {
    // Cloudflare auto-injects beacon.min.js from static.cloudflareinsights.com
    // at the edge; it then POSTs RUM data to cloudflareinsights.com/cdn-cgi/rum.
    // Both hosts must be allowlisted or the injected <script> is CSP-refused.
    expect(CONTENT_SECURITY_POLICY).toContain('https://static.cloudflareinsights.com');
    expect(CONTENT_SECURITY_POLICY).toMatch(
      /script-src[^;]*https:\/\/static\.cloudflareinsights\.com/,
    );
    expect(CONTENT_SECURITY_POLICY).toMatch(/connect-src[^;]*https:\/\/cloudflareinsights\.com/);
  });

  it('allows the Turnstile loader and challenge iframe, and nothing more (AECI-1457)', () => {
    // Cloudflare's Turnstile CSP guidance lists two directives: script-src for
    // api.js and frame-src for the challenge iframe. connect-src stays untouched.
    expect(CONTENT_SECURITY_POLICY).toMatch(/script-src[^;]*https:\/\/challenges\.cloudflare\.com/);
    expect(CONTENT_SECURITY_POLICY).toContain("frame-src 'self' https://challenges.cloudflare.com");
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/connect-src[^;]*challenges\.cloudflare\.com/);
  });

  it('locks down the hardening directives', () => {
    expect(CONTENT_SECURITY_POLICY).toContain("default-src 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("object-src 'none'");
    expect(CONTENT_SECURITY_POLICY).toContain("base-uri 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("form-action 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
  });
});
