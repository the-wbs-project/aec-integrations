/**
 * Runtime environment surface for the SSR Worker (`apps/web/`).
 *
 * Cloudflare injects `env` per request. Service bindings (`ASSETS`, `API`) are
 * fetcher RPC handles configured in `wrangler.jsonc`. `ENV` is a public `vars`
 * value.
 *
 * Observability holds NO Worker secret: the Worker reaches PostHog through
 * `logToPosthog()` in `server-posthog.ts`, and the publishable `phc_`
 * `POSTHOG_PROJECT_KEY` — a committed per-env wrangler var, not a secret
 * (AECI-640) — authenticates all three intakes. The four `DD_*` Datadog
 * credentials this file used to carry were removed with the Datadog leg in
 * AECI-651.
 *
 * Cache-tag purge surface (AECI-56 / Phase 2.10):
 *
 *   - ADMIN_PURGE_TOKEN — caller-facing bearer for `POST /admin/purge`.
 *     Wrangler secret. Phase 6 replaces this with Cloudflare Access.
 *     `/admin/purge` invalidates in-process via native `ctx.cache.purge()`
 *     (WC-6 / AECI-320) — it reads no Cloudflare API token (the old
 *     `CF_PURGE_API_TOKEN` / `CF_ZONE_ID` purge secrets were retired in
 *     WC-10 / AECI-324).
 *
 * Algolia search surface (AECI-134 / Phase 3.1):
 *
 *   - ALGOLIA_APP_ID, ALGOLIA_SEARCH_KEY — explicitly client-exposed. The
 *     SEARCH key is query-only and scoped to this env's three indexes; both are
 *     rendered into the SSR HTML by `injectAlgoliaBootstrap` so InstantSearch
 *     can pick them up at hydration (consumer lands in 3.9). Stored as secrets
 *     (not `vars`) only to keep values out of git.
 *   - The Algolia ADMIN/management key is **never** part of `WebEnv` — it must
 *     never reach the browser (review gate). It lives on the API Worker only
 *     (`apps/api/src/env.ts`) — a server-only key never reaches the browser.
 *
 * The purge and Algolia fields are optional so the Worker boots cleanly in
 * local dev before secrets have been provisioned — the purge endpoint reports a
 * `skipped: 'cache_disabled'` no-op when native Workers Cache is off on the
 * entrypoint (local / miniflare); the Algolia bootstrap injects nothing (no
 * `window.__AECI_ALGOLIA__`).
 */

import type { AlgoliaIndexNames, DocsIndexName } from '@aeci/shared/algolia';

/**
 * Public Algolia config rendered into the SSR HTML for the browser
 * (`window.__AECI_ALGOLIA__`). Carries the app id, the query-only search key,
 * and this env's physical index names — all non-secret. The admin/management
 * key is intentionally absent (review gate). Consumed by InstantSearch in 3.9.
 */
export type AlgoliaPublicConfig = {
  appId: string;
  searchKey: string;
  indexes: AlgoliaIndexNames;
  /**
   * The docs search index this tier reads (AECI-1270): `staging_docs`, or
   * `production_docs` on production and demo. Optional because HTML rendered
   * before it existed carries a config without it, and the docs search box
   * treats that as "no docs search". `/search` never reads it.
   */
  docsIndex?: DocsIndexName;
};

/**
 * Public Supabase config rendered into the SSR HTML for the browser
 * (`window.__AECI_SUPABASE__`, AECI-194). Carries the project base URL and the
 * publishable/anon key — both non-secret (the anon key only unlocks anon-RLS
 * access + the auth endpoints; same security class as `ALGOLIA_SEARCH_KEY`).
 * The service-role key is intentionally never part of `WebEnv` (review gate,
 * AUTH_AND_RLS.md §3). Consumed by the login page's browser Supabase client.
 */
export type SupabasePublicConfig = {
  url: string;
  anonKey: string;
};

/**
 * Public PostHog config rendered into the SSR HTML for the browser
 * (`window.__AECI_POSTHOG__`, AECI-239 / §14.1). Carries the project API key
 * and the ingestion host — both client-exposed by design (the project API key
 * is a publishable key, same security class as `ALGOLIA_SEARCH_KEY`).
 * Consumed at hydration by `app/analytics/posthog-config.ts`
 * → the `Analytics` service. Absent → the bootstrap injects nothing and the
 * browser analytics layer no-ops (fail-open).
 */
export type PostHogPublicConfig = {
  key: string;
  host: string;
};

/**
 * Public Turnstile config rendered into the SSR HTML for the browser
 * (`window.__AECI_TURNSTILE__`, AECI-1457). Carries only the widget site key,
 * which Cloudflare designs to be public. Consumed at hydration by
 * `app/core/turnstile.service.ts`. Absent → no script is injected and the
 * browser never loads Turnstile (the feature is dark).
 */
export type TurnstilePublicConfig = {
  siteKey: string;
};

/**
 * Public browser-report switch rendered into the SSR HTML
 * (`window.__AECI_BROWSER_EVIDENCE__`, AECI-1714) by
 * `browser-evidence-bootstrap-inject.ts`. Present only on a tier whose
 * `BROWSER_EVIDENCE_ENABLED` is `"true"`. Read by `app/core/browser-evidence-config.ts`.
 */
export type BrowserEvidencePublicConfig = {
  enabled: true;
};

/**
 * The My stack switch rendered into the SSR HTML (`window.__AECI_MY_STACK__`, AECI-2474)
 * by `my-stack-bootstrap-inject.ts`. Present only on a tier whose `MY_STACK_ENABLED` is
 * `"true"`. Read by `app/account/stack/my-stack-flag.ts`.
 */
export type MyStackPublicConfig = {
  enabled: true;
};

export type WebEnv = {
  ASSETS: Fetcher;
  API: Fetcher;
  /**
   * Deployment environment label. Each wrangler env block sets this explicitly
   * (`staging`/`demo`/`production`); local dev runs the top-level block, which
   * sets `development`. When unset (tests) the logs/metrics tags and the browser bootstrap report `development` —
   * matching the API Worker's `/api/version` convention (AECI-119). `demo` +
   * `production` are the two public, non-Access-gated tiers (see
   * `@aeci/shared/deploy-env`).
   */
  ENV?: 'development' | 'staging' | 'demo' | 'production';
  /**
   * Crawler-indexing gate (`server/robots-policy.ts`). FAIL-CLOSED: indexing is
   * blocked on every environment unless this is exactly the string `"true"`.
   * Since the apex cutover (AECI-247/277) exactly ONE env sets it: `production`,
   * which serves `aecintegrations.com` + `www.aecintegrations.com`. Everything
   * else — `demo.aecintegrations.com` (public but no-index by decision), staging,
   * local dev — emits `X-Robots-Tag: noindex` (the authoritative block) plus a
   * sitemap-less `robots.txt` that still allows crawling so the noindex is seen.
   *
   * Deliberately NOT derived from `ENV`: an env can serve more than one hostname,
   * and this flag is per-ENV, not per-host. That is precisely how
   * `prod.aecintegrations.com` became an indexable duplicate — it rode the
   * `production` env's `"true"` (AECI-807, now retired). Adding a hostname to an
   * indexed env opts it into indexing with no separate decision.
   */
  ALLOW_INDEXING?: string;
  /**
   * Build metadata for `GET /_version` (AECI-92), injected via `wrangler --var`
   * at deploy/dev time. Optional so the handler returns sentinels (`unknown` /
   * epoch) rather than throwing when no `--var` flag is passed (bare
   * `wrangler dev`, tests). Mirrors the API Worker's `COMMIT_SHA`/`DEPLOYED_AT`
   * (`apps/api/src/env.ts`) so both Workers report the same shape.
   */
  COMMIT_SHA?: string;
  DEPLOYED_AT?: string;
  ADMIN_PURGE_TOKEN?: string;
  /**
   * IndexNow verification key (AECI-236 / §20.2). The plaintext key served as the
   * body of the `{INDEXNOW_KEY}.txt` file at the site root
   * (`server/routes/indexnow-key.ts`) so search engines can verify host ownership
   * before honoring the IndexNow submissions the API Worker sends on promote. Set
   * as a CI-pushed Wrangler secret (kept out of git); must match the API Worker's
   * `INDEXNOW_KEY`. Absent → the key file 404s (graceful no-op) — the expected
   * state until public launch, when it is provisioned alongside
   * `ALLOW_INDEXING="true"`.
   */
  INDEXNOW_KEY?: string;
  /**
   * Public Algolia credentials (AECI-134). `ALGOLIA_SEARCH_KEY` is query-only
   * and index-scoped — safe to render into HTML. Both are absent until the
   * operator provisions them; absent → the Algolia bootstrap is a no-op. The
   * admin/management key is deliberately NOT here (review gate).
   */
  ALGOLIA_APP_ID?: string;
  ALGOLIA_SEARCH_KEY?: string;
  /**
   * Supabase auth surface (AECI-193 / Phase 5.2).
   *
   * - SUPABASE_URL — public project base URL (`https://<ref>.supabase.co`),
   *   plain `vars` entry per env (dev project for local/staging/demo, prod
   *   project for production).
   * - SUPABASE_ANON_KEY — the publishable/anon key. Safe to expose (it only
   *   unlocks anon-RLS access + the auth endpoints) but stored as a CI-pushed
   *   secret to keep values out of git — same convention as
   *   `ALGOLIA_SEARCH_KEY`. Absent → `createSupabaseServerClient` returns
   *   `null` and auth surfaces degrade gracefully (no throw at boot).
   * - The service-role key is NEVER part of `WebEnv` (nor any web-Worker env) —
   *   AUTH_AND_RLS.md §3.1. Mirrors the Algolia admin-key rule above. (Since
   *   AECI-530 it IS a runtime secret on the API Worker for the Admin-API seams,
   *   read only in `apps/api/src/lib/supabase-admin.ts` — never here.)
   */
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  /**
   * Public PostHog surface (AECI-239 / Phase 7.4, §14.1; renamed AECI-640).
   *
   * - POSTHOG_PROJECT_KEY — the project API key (`phc_…`). Publishable by
   *   design: it is rendered into the served HTML on every page, so it is not
   *   and cannot be a secret. Since AECI-640 it is a **committed per-env
   *   `vars` entry** in `wrangler.jsonc`, not a CI-pushed secret. AECI-239
   *   kept it out of git for tidiness only, and that choice is what produced
   *   the weeks-dark production analytics of AECI-326: the push step existed,
   *   the secret did not, and the warn-and-skip path was silent. A committed
   *   var has no provisioning step to forget, and local dev (the top-level
   *   block) gets analytics automatically. Absent → `injectPostHogBootstrap` is
   *   a no-op (no `window.__AECI_POSTHOG__`) and the browser layer never loads
   *   PostHog (fail-open) — the state unit tests run in.
   *   Since AECI-642 the SSR Worker's own server-side telemetry authenticates
   *   with this same token (PostHog's log/metric/event intakes all accept the
   *   publishable project key), which is why the Worker holds **no** PostHog
   *   secret at all.
   * - POSTHOG_HOST — the **ingest** host, `https://us.i.posthog.com` (US
   *   Cloud). Note `us.posthog.com` (no `.i`) is the *management* API — mixing
   *   them up yields a confusing 404. The static CSP `connect-src` is pinned to
   *   the US ingest + assets hosts, so changing region requires a CSP update
   *   (`server/seo-headers.ts`).
   *
   * Project topology (POSTHOG_MIGRATION_SPEC.md §3.6 / D4): production points
   * at `aec-integrations` (354071); local/staging/demo all point at
   * `aec-integrations-dev` (525793). Demo previously received the *production*
   * key and polluted the prod project with synthetic traffic — AECI-640.
   */
  POSTHOG_PROJECT_KEY?: string;
  POSTHOG_HOST?: string;
  /**
   * Turnstile site key for the invisible classifier-input widget (AECI-1457).
   * Public by design: it is rendered into the served HTML
   * (`window.__AECI_TURNSTILE__`) by `injectTurnstileBootstrap`. Per-env: each
   * env gets its own Invisible widget in the Cloudflare dashboard, and the key
   * is a committed `vars` entry. Rulings 2026-10-29 and 2026-11-02: required on
   * staging, demo and production (`turnstile-site-key.spec.ts`). Unset means dark:
   * no script is injected, the browser never loads Turnstile, and beacons carry no
   * token. EU, EEA, UK and Swiss visitors skip it in the browser until the AECI-1458
   * ruling (AECI-1581, `turnstile-config.ts`). The matching secret (`TURNSTILE_SECRET_KEY`) lives
   * only on the API Worker, pushed by CI and deploy-required on every tier.
   */
  TURNSTILE_SITE_KEY?: string;
  /**
   * The browser report's per-tier switch (AECI-1714, epic AECI-1711). `"true"` injects
   * `window.__AECI_BROWSER_EVIDENCE__ = { enabled: true }`, and the tracker then posts
   * `ran` and `interacted` to `POST /api/page-views/browser-evidence`. Anything else is
   * off. A committed var in every `apps/web/wrangler.jsonc` block: `"true"` for local,
   * staging and demo, `"false"` for production until Privacy Policy 1.1 is in force
   * (AECI-1715). `src/browser-evidence-enabled.spec.ts` pins the values.
   */
  BROWSER_EVIDENCE_ENABLED?: string;
  /**
   * My stack's per-tier switch (AECI-2474, `docs/MY_STACK_SPEC.md` §1), the SSR Worker's
   * copy of the API var of the same name. Only `"true"` is on. Off, `/account/stack` is
   * the not-found page, no `aec-stack-*` host renders, and the browser never reads the
   * list. On, the page carries `window.__AECI_MY_STACK__ = { enabled: true }`. Every
   * `apps/web/wrangler.jsonc` block equals the API's: `src/my-stack-enabled.spec.ts`.
   */
  MY_STACK_ENABLED?: string;
};
