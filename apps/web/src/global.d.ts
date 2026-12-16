/**
 * Ambient global augmentations for the SSR Worker's browser runtime.
 *
 * `window.__AECI_ALGOLIA__` is the public Algolia search config the SSR Worker
 * inlines into the HTML head (`algolia-bootstrap-inject.ts`). The `/search`
 * adapter (`app/search/algolia-config.ts`, AECI-142) reads it at hydration to
 * construct the browser-side InstantSearch client. It is absent in local dev
 * without Algolia secrets and in any env where search is not yet provisioned —
 * hence optional; the reader degrades gracefully on `undefined`.
 *
 * Covered by `tsconfig.app.json`'s `src` glob include. `export {}` keeps this a
 * module so the `declare global` augments rather than redeclares.
 */
import type {
  AlgoliaPublicConfig,
  BrowserEvidencePublicConfig,
  MyStackPublicConfig,
  PostHogPublicConfig,
  SupabasePublicConfig,
  TurnstilePublicConfig,
} from './env';

declare global {
  interface Window {
    __AECI_ALGOLIA__?: AlgoliaPublicConfig;
    /**
     * Public Supabase auth config (`supabase-bootstrap-inject.ts`, AECI-194).
     * Read at hydration by `app/auth/supabase-config.ts` to construct the
     * browser Supabase client. Absent in local dev without Supabase config —
     * the reader degrades gracefully on `undefined`.
     */
    __AECI_SUPABASE__?: SupabasePublicConfig;
    /**
     * Public PostHog analytics config (`posthog-bootstrap-inject.ts`, AECI-239).
     * Read at hydration by `app/analytics/posthog-config.ts` → the `Analytics`
     * service. Absent in local dev without a PostHog key — the reader degrades
     * gracefully on `undefined` and analytics never loads.
     */
    __AECI_POSTHOG__?: PostHogPublicConfig;
    /**
     * Public Turnstile config (`turnstile-bootstrap-inject.ts`, AECI-1457).
     * Read at hydration by `app/core/turnstile.service.ts`. Absent on every env
     * that has no `TURNSTILE_SITE_KEY` (local dev by default); the service then
     * never loads the Turnstile script.
     */
    __AECI_TURNSTILE__?: TurnstilePublicConfig;
    /**
     * The browser report's per-tier switch (`browser-evidence-bootstrap-inject.ts`,
     * AECI-1714). Read at start-up by `app/core/browser-evidence-config.ts`. Absent
     * on a tier whose `BROWSER_EVIDENCE_ENABLED` is not `"true"`. The tracker then
     * sends no report. Every tier is `"true"` since AECI-1715.
     */
    __AECI_BROWSER_EVIDENCE__?: BrowserEvidencePublicConfig;
    /**
     * My stack's per-tier switch (`my-stack-bootstrap-inject.ts`, AECI-2474). Read by
     * `app/account/stack/my-stack-flag.ts`. Absent on a tier whose `MY_STACK_ENABLED`
     * is not `"true"` (demo and production until AECI-2464); the feature then stays
     * hidden and the browser never reads the list.
     */
    __AECI_MY_STACK__?: MyStackPublicConfig;
  }
}

export {};
