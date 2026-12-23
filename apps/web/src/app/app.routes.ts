import { Injector, inject, runInInjectionContext } from '@angular/core';
import { type ResolveFn, type Route, Router, Routes, type UrlSegment } from '@angular/router';

import { CONTEXT_VERSION_PARAM, OTHER_VERSION_PARAM } from '@aeci/shared/version-diff';

import { ACCESSIBILITY_STATEMENT_PUBLISHED } from './accessibility/accessibility-published';
import { lazyResolver } from './core/lazy-resolver';
import { legalVersionMatcher } from './legal/legal-version-matcher';
import { notFoundResolver } from './not-found/not-found.resolver';

/*
 * AECI-2465 — the page resolvers load with their route, not with the app. Each one
 * imported here statically would put its module and helpers in the initial bundle.
 * `lazyResolver` runs the same resolver in the same injector (`core/lazy-resolver.ts`).
 * `notFoundResolver` stays eager: it is a few hundred bytes, smaller than its wrapper.
 */
const homeBrowseResolver = lazyResolver(() =>
  import('./home/home-browse.resolver').then((m) => m.homeBrowseResolver),
);
const homeStatsResolver = lazyResolver(() =>
  import('./home/home-stats.resolver').then((m) => m.homeStatsResolver),
);
const productsIndexResolver = lazyResolver(() =>
  import('./products/products-index.resolver').then((m) => m.productsIndexResolver),
);
const claimProductResolver = lazyResolver(() =>
  import('./requests/claim-target.resolver').then((m) => m.claimProductResolver),
);
const claimVendorResolver = lazyResolver(() =>
  import('./requests/claim-target.resolver').then((m) => m.claimVendorResolver),
);
const reviewProductResolver = lazyResolver(() =>
  import('./reviews/review-product.resolver').then((m) => m.reviewProductResolver),
);
const productsPairResolver = lazyResolver(() =>
  import('./products/products-pair.resolver').then((m) => m.productsPairResolver),
);
const productDetailResolver = lazyResolver(() =>
  import('./products/product-detail.resolver').then((m) => m.productDetailResolver),
);
const vendorDetailResolver = lazyResolver(() =>
  import('./vendors/vendor-detail.resolver').then((m) => m.vendorDetailResolver),
);
const categoriesIndexResolver = lazyResolver(() =>
  import('./taxonomy/taxonomy-index.resolver').then((m) => m.categoriesIndexResolver),
);
const audiencesIndexResolver = lazyResolver(() =>
  import('./taxonomy/taxonomy-index.resolver').then((m) => m.audiencesIndexResolver),
);
const phasesIndexResolver = lazyResolver(() =>
  import('./taxonomy/taxonomy-index.resolver').then((m) => m.phasesIndexResolver),
);
const tradesIndexResolver = lazyResolver(() =>
  import('./taxonomy/taxonomy-index.resolver').then((m) => m.tradesIndexResolver),
);
const categoryBrowseResolver = lazyResolver(() =>
  import('./taxonomy/taxonomy-browse.resolver').then((m) => m.categoryBrowseResolver),
);
const audienceBrowseResolver = lazyResolver(() =>
  import('./taxonomy/taxonomy-browse.resolver').then((m) => m.audienceBrowseResolver),
);
const phaseBrowseResolver = lazyResolver(() =>
  import('./taxonomy/taxonomy-browse.resolver').then((m) => m.phaseBrowseResolver),
);
const tradeBrowseResolver = lazyResolver(() =>
  import('./taxonomy/taxonomy-browse.resolver').then((m) => m.tradeBrowseResolver),
);
const adminSummaryResolver = lazyResolver(() =>
  import('./admin/admin-summary.resolver').then((m) => m.adminSummaryResolver),
);

/** Build-time dev flag (see the `_dev/error-bench` entry below). No runtime
 *  binding is emitted, which is what lets the build's `define` substitution
 *  reach the bare identifier. */
declare const ngDevMode: unknown;

/**
 * AECI-1689 — whether a legal page's upcoming version is in force for this request
 * (`legal/legal-in-force.resolver.ts`). Lazy, so the version lists stay out of the
 * initial bundle; the injector is captured before the import so the resolver body
 * still runs in an injection context.
 */
const legalSwitchedResolver: ResolveFn<boolean> = (route) => {
  const injector = inject(Injector);
  return import('./legal/legal-in-force.resolver').then((m) =>
    runInInjectionContext(injector, () => m.resolveLegalSwitched(route)),
  );
};

/**
 * AECI-2237 — every slug's answer for the `/legal` index, decided as each document page
 * decides its own. Lazy for the same reason as `legalSwitchedResolver`.
 */
const legalSwitchedAllResolver: ResolveFn<Readonly<Record<string, boolean>>> = () => {
  const injector = inject(Injector);
  return import('./legal/legal-in-force.resolver').then((m) =>
    runInInjectionContext(injector, () => m.resolveLegalSwitchedAll()),
  );
};

export const routes: Routes = [
  // AECI-186 — Phase 4.11 home assembly. Two parallel SSR resolvers feed the
  // page (both via the service binding; hydration reads from TransferState):
  //   - `browse` (`homeBrowseResolver`, AECI-184) — the live aggregate taxonomy
  //     (`GET /api/taxonomy`, with `product_count`) for the browse block.
  //     Counts are LIVE, not `stats_cache` (§10).
  //   - `stats` (`homeStatsResolver`, AECI-186) — the daily `stats_cache`
  //     snapshot (`GET /api/stats/home`, AECI-179) for the credibility
  //     row + the hero's "Most viewed" row.
  // The home carries `Cache-Tag: route:index,index:home,taxonomy` (`cacheTagInputsForPath`),
  // so a taxonomy edit purges it; the daily stats snapshot needs no purge handle
  // (the §4 900s edge TTL bounds staleness). Home meta/JSON-LD is set by the
  // `Home` component (static copy), not a resolver.
  {
    path: '',
    pathMatch: 'full',
    loadComponent: () => import('./home/home').then((m) => m.Home),
    resolve: { browse: homeBrowseResolver, stats: homeStatsResolver },
  },
  {
    path: '_demo/spartan',
    loadComponent: () => import('./demo/spartan-demo').then((m) => m.SpartanDemo),
  },
  {
    path: 'products',
    pathMatch: 'full',
    loadComponent: () => import('./products/products-index').then((m) => m.ProductsIndex),
    // AECI-746 — prefetch page 1 through the service binding during resolution so
    // the grid is in the server-rendered HTML. Without it this route SSR'd its
    // "Couldn't load products" branch to every crawler.
    resolve: { prefetch: productsIndexResolver },
  },
  // AECI-57 — Phase 2.11 product detail page. The detail route resolves data
  // SSR-side via the service binding (see `productDetailResolver`).
  // AECI-128 — claim/correction submission forms. One `RequestForm` component
  // renders all four routes (products/vendors × claim/correction), keyed by the
  // static route `data` ({ entity, kind }); it addresses its target by
  // (entity, slug) and the API resolves the slug, so it works whether landed on
  // (SSR) or reached via a detail-page CTA (client-side `[routerLink]`).
  // AECI-1364: the claim routes resolve the entity for the "Claim <Company>" title
  // (`claim-target.resolver.ts`); the correction routes need no read.
  {
    path: 'products/:slug/claim',
    loadComponent: () => import('./requests/request-form').then((m) => m.RequestForm),
    data: { entity: 'product', kind: 'claim' },
    resolve: { target: claimProductResolver },
  },
  {
    path: 'products/:slug/correction',
    loadComponent: () => import('./requests/request-form').then((m) => m.RequestForm),
    data: { entity: 'product', kind: 'correction' },
  },
  // AECI-200 — Phase 5.9 authenticated review-submission form. Uses the
  // dedicated `reviewProductResolver` for `product.id` (the POST body) +
  // `name`/`slug` (copy + back link); a null product renders the shared 404
  // shell. It is the detail-resolver scaffold WITHOUT the product-detail side
  // effects (no canonical/JSON-LD, no `Cache-Tag`). The route is
  // non-cacheable (no `ROUTE_CACHE_PATTERNS` match → fail-closed
  // `private, no-store`), and the SSR Worker gates it: an unauthenticated
  // visitor is 303-redirected to `/auth/login?return=<path>` before SSR (see
  // `server-runtime.ts`'s review auth-gate). The API (`POST /api/reviews`,
  // AECI-197) is the real enforcement point on submit.
  {
    path: 'products/:slug/review',
    loadComponent: () => import('./reviews/review-form').then((m) => m.ReviewForm),
    resolve: { product: reviewProductResolver },
  },
  // AECI-294 — Stage 1.5 product-PAIR page. Two params (context + other product
  // slugs); the pair is a query-time grouping of every integration between them
  // (§7). More specific than `products/:slug` (three segments), so it must
  // precede it in the table. The legacy `/integrations/:id` route is retired —
  // the SSR Worker 301-redirects it here (see `server-runtime.ts`).
  {
    path: 'products/:contextSlug/integrations/:otherSlug',
    loadComponent: () => import('./products/products-pair').then((m) => m.ProductsPairPage),
    resolve: { pair: productsPairResolver },
    // AECI-303 (§9) — the version selectors are QUERY params, and Angular's default
    // `paramsChange` policy "does not include query parameters" (its own typedoc).
    // Without an opt-in, changing a selector rewrites the URL and refetches nothing,
    // so the controls look dead until a reload.
    //
    // The PREDICATE form, not `paramsOrQueryParamsChange`: that would also re-run the
    // resolver on every `?view=` Basic/Detailed toggle, turning a client-side
    // disclosure into an API round trip. This fires only when a version selector
    // actually moves; path-param changes still re-run resolvers under the built-in
    // rule, so this predicate is consulted only when the route is otherwise unchanged.
    runGuardsAndResolvers: (from, to) =>
      from.queryParamMap.get(CONTEXT_VERSION_PARAM) !==
        to.queryParamMap.get(CONTEXT_VERSION_PARAM) ||
      from.queryParamMap.get(OTHER_VERSION_PARAM) !== to.queryParamMap.get(OTHER_VERSION_PARAM),
  },
  {
    path: 'products/:slug',
    loadComponent: () => import('./products/product-detail').then((m) => m.ProductDetailPage),
    resolve: { product: productDetailResolver },
  },
  // AECI-59 — Phase 2.13 vendor detail. Resolver runs SSR-side, hydration reads
  // from TransferState. Claim/correction forms (AECI-128) use the shared
  // `RequestForm` (see the product block above). There is no `/vendors` index
  // route: the SSR Worker 301s it to `/products` (AECI-165, `server-runtime.ts`).
  {
    path: 'vendors/:slug/claim',
    loadComponent: () => import('./requests/request-form').then((m) => m.RequestForm),
    data: { entity: 'vendor', kind: 'claim' },
    resolve: { target: claimVendorResolver },
  },
  {
    path: 'vendors/:slug/correction',
    loadComponent: () => import('./requests/request-form').then((m) => m.RequestForm),
    data: { entity: 'vendor', kind: 'correction' },
  },
  {
    path: 'vendors/:slug',
    loadComponent: () => import('./vendors/vendor-detail').then((m) => m.VendorDetailPage),
    resolve: { vendor: vendorDetailResolver },
  },
  // AECI-61 / AECI-157 / AECI-544 — Phase 2.15 taxonomy index + browse pages.
  // Both the four flat indexes and the four `:slug` browse pages each share one
  // component + one resolver factory, keyed by the static `data.kind`. Trades is
  // the fourth facet (STAGE_1_SPEC.md §5.5a).
  // Resolvers run SSR-side; hydration reads from TransferState.
  {
    path: 'categories',
    pathMatch: 'full',
    loadComponent: () => import('./taxonomy/taxonomy-index').then((m) => m.TaxonomyIndexPage),
    data: { kind: 'category' },
    resolve: { terms: categoriesIndexResolver },
  },
  {
    path: 'categories/:slug',
    loadComponent: () => import('./taxonomy/taxonomy-browse').then((m) => m.TaxonomyBrowsePage),
    data: { kind: 'category' },
    resolve: { term: categoryBrowseResolver },
  },
  {
    path: 'audiences',
    pathMatch: 'full',
    loadComponent: () => import('./taxonomy/taxonomy-index').then((m) => m.TaxonomyIndexPage),
    data: { kind: 'audience' },
    resolve: { terms: audiencesIndexResolver },
  },
  {
    path: 'audiences/:slug',
    loadComponent: () => import('./taxonomy/taxonomy-browse').then((m) => m.TaxonomyBrowsePage),
    data: { kind: 'audience' },
    resolve: { term: audienceBrowseResolver },
  },
  {
    path: 'phases',
    pathMatch: 'full',
    loadComponent: () => import('./taxonomy/taxonomy-index').then((m) => m.TaxonomyIndexPage),
    data: { kind: 'phase' },
    resolve: { terms: phasesIndexResolver },
  },
  {
    path: 'phases/:slug',
    loadComponent: () => import('./taxonomy/taxonomy-browse').then((m) => m.TaxonomyBrowsePage),
    data: { kind: 'phase' },
    resolve: { term: phaseBrowseResolver },
  },
  // Trades (AECI-544 / AECI-546). The index applies the
  // `TRADE_PUBLISH_MIN_PRODUCTS` floor to the terms it lists — though the index
  // page itself is always indexable. A sub-floor TERM page still resolves 200, so
  // its URL is stable across the gate; what it loses is indexability (`noindex`
  // via `applyBrowseMeta`) and its sitemap entry.
  {
    path: 'trades',
    pathMatch: 'full',
    loadComponent: () => import('./taxonomy/taxonomy-index').then((m) => m.TaxonomyIndexPage),
    data: { kind: 'trade' },
    resolve: { terms: tradesIndexResolver },
  },
  {
    path: 'trades/:slug',
    loadComponent: () => import('./taxonomy/taxonomy-browse').then((m) => m.TaxonomyBrowsePage),
    data: { kind: 'trade' },
    resolve: { term: tradeBrowseResolver },
  },
  // No `/integrations` routes: the SSR Worker 301s `/integrations/:id` to its pair
  // page (AECI-294) and `/integrations` to `/products` (AECI-165).
  // AECI-142 — Phase 3.9 search page. Results are queried browser-side from
  // Algolia with the search-only key (the API Worker is not in the read path,
  // §7.5), so there is NO resolver — the SSR shell paints meta + search box +
  // tabs + empty state, and the browser runs the search after hydration. The
  // route is non-cacheable (`private, no-store`) by virtue of NOT being in
  // `server-runtime.ts`'s `ROUTE_CACHE_PATTERNS` (fail-closed default), and the
  // component sets `robots: noindex` (search-results pages aren't canonical,
  // §4.6). Registered before the `**` wildcard so it matches.
  {
    path: 'search',
    loadComponent: () => import('./search/search-page').then((m) => m.SearchPage),
  },
  // AECI-194 — Phase 5.3 login page. Magic-link + Google OAuth, both
  // redirecting through /auth/callback?return=<validated path> (AECI-195).
  // Non-cacheable by the /auth/* rule in `server-runtime.ts`'s route
  // classifier (no classifier change needed); the component sets
  // `robots: noindex` (utility page). No resolver — the browser talks to
  // Supabase directly with the SSR-injected public config.
  {
    path: 'auth/login',
    loadComponent: () => import('./auth/login').then((m) => m.LoginPage),
  },
  // AECI-202 / Phase 5.11 — the signed-in user's account page. Auth-gated +
  // non-cacheable: the SSR Worker 303s an unauthenticated visitor to
  // `/auth/login?return=/account` before SSR (`isAccountPath` gate in
  // `server-runtime.ts`); `/account` is non-cacheable by the fail-closed default
  // (no classifier change). No resolver — identity + actions are user-specific
  // and fetched client-side over the `/api/*` proxy after hydration; the
  // component sets `robots: noindex`.
  {
    path: 'account',
    loadComponent: () => import('./account/account').then((m) => m.AccountPage),
  },
  // AECI-2218 — My stack, the reader's private software list (`docs/MY_STACK_SPEC.md`).
  // Gated like `/account` (`isAccountPath` in `server-runtime.ts`) and never cacheable
  // (`/account/*` in `isNeverCacheablePath`). No resolver: the list loads in the browser
  // after hydration. AECI-2474: the child route matches only while the tier's switch is
  // on (`my-stack.routes.ts`). Off, a second child renders the `**` route's not-found
  // page and 404, like `/account/nope`. The check lives in the lazy chunk to keep the
  // initial bundle flat.
  {
    path: 'account/stack',
    loadChildren: () => import('./account/stack/my-stack.routes'),
  },
  // AECI-1296 — the first-sign-in "About you" form. `/auth/callback` sends a
  // just-created profile here with `?next=<return>`. Gated like `/account`
  // (`isWelcomePath` in `server-runtime.ts`), non-cacheable by the fail-closed
  // default, no resolver; the component sets `robots: noindex`.
  {
    path: 'welcome',
    loadComponent: () => import('./welcome/welcome').then((m) => m.WelcomePage),
  },
  // AECI-1637 (counsel Q63, ruling 53) — the one Terms tick box. `/auth/callback` sends a
  // reader here only at the first sign-in after a Terms version that reduces their rights,
  // with `?version=<v>&next=<path>`. Gated like `/welcome` (`isTermsAcceptPath` in
  // `server-runtime.ts`), non-cacheable by the `/auth/*` rule, no resolver; the component
  // sets `robots: noindex`.
  {
    path: 'auth/terms',
    loadComponent: () => import('./auth/terms-accept').then((m) => m.TermsAcceptPage),
  },
  // Dev-only preview routes for v0.dev → Angular ports. Always registered in
  // the Angular bundle (lazy-loaded, no eager-bundle cost) but blocked at the
  // SSR Worker on the public tiers (production + demo, `isPublicSite`). See
  // `apps/web/src/server-runtime.ts` (`isPreviewPath`) and
  // `apps/web/src/app/preview/preview.routes.ts`.
  {
    path: 'preview',
    loadChildren: () => import('./preview/preview.routes').then((m) => m.previewRoutes),
  },
  // AECI-203 — Phase 5.12 admin surface gate + shell, extended to a layout in
  // AECI-205 / Phase 5.14. Non-cacheable (fail-closed classifier — no change
  // needed) and RenderMode.Server (the `**` catch-all in app.routes.server.ts).
  // `adminSummaryResolver` calls `GET /api/admin/summary` (gated by
  // `requireAdmin()`): a 403 → 404 render (don't reveal the surface); a 200 →
  // the shell + pending-count badge. A 401 redirects to `/auth/login?return=<url>`
  // instead (AECI-954, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.6) — the worker-level
  // `isAdminPath` gate only catches a visitor with NO session cookie, so an
  // expired token reaches the resolver. `AdminShell` is the layout
  // (gate + nav + badge + <router-outlet/>); the children render in the outlet.
  // The area is the operator console (`docs/ADMIN_PANEL_SPEC.md` §5), so `/admin`
  // redirects to the Overview.
  {
    path: 'admin',
    loadComponent: () => import('./admin/admin-shell').then((m) => m.AdminShell),
    resolve: { summary: adminSummaryResolver },
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'overview' },
      {
        path: 'overview',
        loadComponent: () => import('./admin/overview/overview').then((m) => m.AdminOverview),
      },
      // AECI-577 / Phase 8.3 P1.3 — the §5.2 Activity feed, under Insights.
      {
        path: 'activity',
        loadComponent: () => import('./admin/activity/activity-feed').then((m) => m.ActivityFeed),
      },
      {
        path: 'reviews',
        loadComponent: () => import('./admin/reviews/review-queue').then((m) => m.ReviewQueue),
      },
      // AECI-1613 — the reviewer-update queue (`ADMIN_PANEL_SPEC.md` §5.20). One flat
      // child, like review-responses: a row carries the update and the original review.
      {
        path: 'review-updates',
        loadComponent: () =>
          import('./admin/review-updates/review-update-queue').then((m) => m.ReviewUpdateQueue),
      },
      // AECI-1177 — the vendor review-reply queue (`ADMIN_PANEL_SPEC.md` §5.13). One
      // flat child and no detail route: a row already carries everything a decision
      // needs, as on `/admin/contests`.
      {
        path: 'review-responses',
        loadComponent: () =>
          import('./admin/review-responses/review-response-queue').then(
            (m) => m.ReviewResponseQueue,
          ),
      },
      {
        path: 'requests',
        loadComponent: () => import('./admin/requests/request-queue').then((m) => m.RequestQueue),
      },
      // AECI-521 — the claim-review queue (reviewer-assist signals). Clones the
      // requests child; claims moderate via the AECI-519 grant/reject PATCH.
      {
        path: 'claims',
        loadComponent: () => import('./admin/claims/claim-queue').then((m) => m.ClaimQueue),
      },
      // AECI-739 — the claim detail page (`STAGE_2_VENDOR_PORTAL_SPEC.md` §5.2
      // step 6): where the operator note is written and the queue's duplicate chip
      // is explained. Same flat-child shape and the same reasoning as the vendor
      // and user pairs below: its sections are read together, so a route per
      // section would buy nothing but resolvers, and `adminSummaryResolver` on the
      // parent is the gate. NOT in `ADMIN_NAV_GROUPS`: a parameterised route has no
      // nav-able URL.
      {
        path: 'claims/:id',
        loadComponent: () => import('./admin/claims/claim-detail').then((m) => m.ClaimDetail),
      },
      // AECI-1008 — the integration field contest queue (`ADMIN_PANEL_SPEC.md`
      // §5.12). One flat child and no detail route: the API has no single-contest
      // read, and a row already carries everything a decision needs.
      {
        path: 'contests',
        loadComponent: () => import('./admin/contests/contest-queue').then((m) => m.ContestQueue),
      },
      // AECI-1539 — private row threads (`ADMIN_PANEL_SPEC.md` §5.19,
      // `STAGE_2_ATTESTATIONS_SPEC.md` §15.12). A read-only list and a read-only
      // detail, the claims pair's flat-child shape. The detail is NOT in
      // `ADMIN_NAV_GROUPS`: a parameterised route has no nav-able URL.
      {
        path: 'threads',
        loadComponent: () => import('./admin/threads/thread-list').then((m) => m.ThreadList),
      },
      {
        path: 'threads/:id',
        loadComponent: () => import('./admin/threads/thread-detail').then((m) => m.ThreadDetail),
      },
      // AECI-946 — the manual Google re-index worklist (`ADMIN_PANEL_SPEC.md`
      // §5.11). Google publishes no API that accepts our content types, so a
      // changed page is re-fetched only by a human pasting its URL into Search
      // Console. One flat child, no resolver: `adminSummaryResolver` on the parent
      // is the gate, and the worklist is fetched client-side.
      {
        path: 'reindex',
        loadComponent: () => import('./admin/reindex/reindex-list').then((m) => m.ReindexList),
      },
      // AECI-1223 — the email screen (`ADMIN_PANEL_SPEC.md` §5.14): what we sent and
      // whether it arrived, from the send ledger and Resend's delivery reports. One
      // flat child, no resolver; the parent's `adminSummaryResolver` is the gate.
      {
        path: 'email',
        loadComponent: () => import('./admin/email/email-activity').then((m) => m.EmailActivity),
      },
      // AECI-1688 — the legal publish page (`ADMIN_PANEL_SPEC.md` §5.22): record an
      // upcoming Vendor Terms or Managed Plan Agreement version. Lazy, one flat child,
      // no resolver; the parent's `adminSummaryResolver` is the gate.
      {
        path: 'legal',
        loadComponent: () =>
          import('./admin/legal/legal-versions').then((m) => m.AdminLegalVersions),
      },
      // AECI-2574 — the admin MCP server's sign-in consent (ADR 0064). The OAuth
      // authorize step redirects here with the handle in the path. Lazy, no resolver: the parent's
      // `adminSummaryResolver` is the gate, and the API checks `requireAdmin()` again.
      {
        path: 'oauth/consent/:handle',
        loadComponent: () => import('./admin/oauth/oauth-consent').then((m) => m.AdminOAuthConsent),
      },
      // AECI-1665 — the copyright notice log (`ADMIN_PANEL_SPEC.md` §5.23): every DMCA
      // notice and counter-notice, with the restore clock. Lazy, one flat child, no
      // resolver; the parent's `adminSummaryResolver` is the gate. `?account=` and
      // `?open=` are read by the component after render.
      {
        path: 'dmca',
        loadComponent: () => import('./admin/dmca/dmca-notices').then((m) => m.AdminDmcaNotices),
      },
      // AECI-722 — the connector admin surface (`ADMIN_PANEL_SPEC.md` §5.9), the
      // read layer over the connector lane. Two flat children, the
      // same arrangement and the same reason as the vendor pair below: the detail
      // page's five sections are read together, so a route per section would buy
      // nothing but resolvers. `adminSummaryResolver` on the parent is the gate.
      {
        path: 'connectors',
        loadComponent: () =>
          import('./admin/connectors/connector-list').then((m) => m.ConnectorList),
      },
      {
        path: 'connectors/:id',
        loadComponent: () =>
          import('./admin/connectors/connector-detail').then((m) => m.ConnectorDetail),
      },
      // AECI-652: the vendor surface. The list is the way into a vendor that never
      // filed a claim (which the claim queue structurally cannot reach), and the
      // detail page is where the license controls live. Two flat children rather
      // than a nested layout: the detail page's sections are read together, so a
      // route per tab would buy nothing but resolvers.
      {
        path: 'vendors',
        loadComponent: () => import('./admin/vendors/vendor-list').then((m) => m.VendorList),
      },
      {
        path: 'vendors/:id',
        loadComponent: () => import('./admin/vendors/vendor-detail').then((m) => m.VendorDetail),
      },
      // AECI-692 — the §5.8 user surface. Same two-flat-children shape as vendors
      // and the same reasoning: the detail page's sections are read together, so
      // a route per tab would buy nothing but resolvers.
      {
        path: 'users',
        loadComponent: () => import('./admin/users/user-list').then((m) => m.UserList),
      },
      {
        path: 'users/:id',
        loadComponent: () => import('./admin/users/user-detail').then((m) => m.UserDetail),
      },
      // `/admin/reviewers` folded into `/admin/users?banned=true` (AECI-692): it
      // listed exactly `banned_at IS NOT NULL`, loaded `perPage=100` once with no
      // paginator, and could only ever un-ban. Kept as a REDIRECT rather than
      // deleted because runbooks and `AUTH_AND_RLS.md` §7 name the old path, and
      // a 404 on a documented URL is worse than a hop. The endpoint it used
      // (`GET /api/admin/reviewers`) is untouched.
      //
      // A FUNCTIONAL `redirectTo` returning a `UrlTree`, not the string form: a
      // string `redirectTo` is parsed as path segments, so `'users?banned=true'`
      // would redirect to a literal path containing a `?` rather than applying
      // the filter — and landing on an unfiltered user list is precisely the
      // regression this redirect exists to avoid.
      {
        path: 'reviewers',
        pathMatch: 'full',
        redirectTo: () => inject(Router).parseUrl('/admin/users?banned=true'),
      },
      // AECI-578: the §5.3 Traffic section. Inherits the parent's gate and
      // non-cacheable branch, so nothing route-level changes here.
      {
        path: 'traffic',
        loadComponent: () => import('./admin/traffic/traffic').then((m) => m.AdminTraffic),
      },
      // AECI-2544: AI crawler trends and AI-referred visits (§5.3a). Same gate, same
      // client-side fetch, one endpoint.
      {
        path: 'ai-traffic',
        loadComponent: () => import('./admin/ai-traffic/ai-traffic').then((m) => m.AdminAiTraffic),
      },
      // AECI-822: the §5.24 search console, Panels 1 and 2. Same gate, same
      // non-cacheable branch. Each panel reads its own `/api/admin/seo/*` endpoint
      // client-side, and the screen writes nothing.
      {
        path: 'seo',
        loadComponent: () => import('./admin/seo/seo-page').then((m) => m.SeoPage),
      },
      // AECI-586: the §5.4 Audience section. Same gate, same client-side fetch.
      // It reads `GET /api/admin/audience` (subscribers, churn, UTM, geography) and
      // `GET /api/admin/feedback`.
      {
        path: 'audience',
        loadComponent: () => import('./admin/audience/audience').then((m) => m.AdminAudience),
      },
      // AECI-859: the §5.4 roster, the row-level half of the same section. Reads
      // `GET /api/admin/subscribers` (`mailing_list` rows); Audience above reads that
      // table only in aggregate. Same gate, same non-cacheable branch, no resolver of its own.
      {
        path: 'subscribers',
        loadComponent: () =>
          import('./admin/subscribers/subscriber-list').then((m) => m.SubscriberList),
      },
      // AECI-579: the operator console's catalog section
      // (`ADMIN_PANEL_SPEC.md` §5.5). No resolver of its own: the parent's
      // `adminSummaryResolver` is the gate, and the screen fetches its own data
      // client-side in `afterNextRender`, like the moderation queues.
      {
        path: 'catalog',
        loadComponent: () =>
          import('./admin/catalog/catalog-coverage').then((m) => m.CatalogCoverage),
      },
      // AECI-580: the §5.6 System status screen. Same layout,
      // same gate; it reads `GET /api/admin/system` client-side (plus the SSR
      // Worker's own `/_version`, so a stale SSR deploy is visible).
      {
        path: 'system',
        loadComponent: () => import('./admin/system/system-status').then((m) => m.SystemStatus),
      },
      // AECI-653 — the global audit log (`ADMIN_PANEL_SPEC.md` §5.18). One flat
      // child, no resolver: the parent's `adminSummaryResolver` is the gate, and the
      // ledger is fetched client-side from the URL's query params.
      {
        path: 'audit',
        loadComponent: () => import('./admin/audit/audit-log').then((m) => m.AuditLog),
      },
    ],
  },
  // AECI-522 — Phase 2 (Stage 2) vendor portal, at the singular `/vendor` (the
  // public `/vendors/:slug` detail is a different, cacheable route). The whole
  // sub-tree — the bare-`/vendor` redirect guard, the gated `:vendorSlug` layout
  // route and its section children — lives in `vendor/vendor.routes.ts` and is
  // loaded lazily, so a private surface used by a handful of vendor accounts
  // costs the initial bundle nothing. Registered before the `**` wildcard so it
  // matches. See that file for the gate, the slug check and the URL shape.
  {
    path: 'vendor',
    loadChildren: () => import('./vendor/vendor.routes').then((m) => m.VENDOR_ROUTES),
  },
  // AECI-238 — Phase 7.3 static content pages (About + Contact). No resolver:
  // the copy is static, so meta (title/description/canonical/OG) is set in each
  // component constructor via `MetaService.setStaticPageMeta` (the `Home`
  // pattern), not by a resolver. Both render `RenderMode.Server` (the `**`
  // catch-all in app.routes.server.ts) and are indexable (canonical set, no
  // noindex). `/about` is CACHEABLE (24h edge / 1h browser, `Cache-Tag:
  // route:index`) — pre-wired in `ROUTE_CACHE_PATTERNS` + `cacheTagInputsForPath`.
  // `/contact` is NON-cacheable (§3.1 "No cache"): absent from those tables, it
  // gets the fail-closed `private, no-store` default. Registered before the `**`
  // wildcard so they match.
  {
    path: 'about',
    loadComponent: () => import('./about/about').then((m) => m.AboutPage),
  },
  // AECI-536 — focused first-party mailing-list signup page for external links
  // (LinkedIn etc.). Static + indexable + CACHEABLE (24h edge / 1h browser,
  // `Cache-Tag: route:index`) like /about — pre-wired in `ROUTE_CACHE_PATTERNS`
  // + `cacheTagInputsForPath`. Meta set in the component constructor. No resolver
  // (the signup POSTs to the non-cached `/api/subscribe` only on a user action).
  {
    path: 'updates',
    loadComponent: () => import('./updates/updates').then((m) => m.UpdatesPage),
  },
  // /roadmap — a coming-soon placeholder, reached from the footer's Company
  // column (it was behind the header "More" menu until that was retired). Static
  // + CACHEABLE on the same static-page TTL as /about and /updates, but NOINDEX
  // (thin placeholder content) and deliberately absent from `sitemap.xml`.
  {
    path: 'roadmap',
    loadComponent: () => import('./roadmap/roadmap').then((m) => m.RoadmapPage),
  },
  // AECI-804: the editorial methodology page (`/methodology`). Static +
  // indexable + CACHEABLE on the same 24h edge / 1h browser static-page TTL as
  // /about, and pre-wired in `ROUTE_CACHE_PATTERNS` + `cacheTagInputsForPath`.
  // Unlike /about, /updates and /roadmap it IS in `sitemap.xml`: it is the citable
  // trust surface, so discovery is the point. Body is Markdown inlined at build
  // time (`methodology-content.ts`, the `/legal/*` pattern); meta is set in the
  // component constructor, no resolver. Governed by `docs/STAGE_2_5_SPEC.md` §7.
  {
    path: 'methodology',
    loadComponent: () => import('./methodology/methodology').then((m) => m.MethodologyPage),
  },
  // AECI-1673 — the accessibility statement (`/accessibility`, counsel Q40,
  // ruling 22). The /methodology pattern: static, indexable, CACHEABLE on the
  // static-page TTL, pre-wired in `ROUTE_CACHE_PATTERNS` + `cacheTagInputsForPath`,
  // in `sitemap.xml`, no resolver. Not a `/legal/*` page: it has no version
  // registry. Governed by `docs/STAGE_1_SPEC.md` §27.6.
  // Hidden until AECI-1687 (`accessibility-published.ts`): off, the path 404s.
  ...(ACCESSIBILITY_STATEMENT_PUBLISHED
    ? [
        {
          path: 'accessibility',
          loadComponent: () =>
            import('./accessibility/accessibility').then((m) => m.AccessibilityPage),
        },
      ]
    : []),
  // AECI-1283 — the public vendor landing page (`docs/VENDOR_PROGRAM_PAGE_SPEC.md`
  // §2). Static + indexable + CACHEABLE on the /about static-page TTL, pre-wired in
  // `ROUTE_CACHE_PATTERNS` + `cacheTagInputsForPath`, and in `sitemap.xml`. No
  // resolver: the body needs no API data at SSR time, and every signed-in variant
  // (§5) is applied after hydration. Not `/vendors`, which stays a 301 to
  // `/products` (AECI-165).
  //
  // AECI-1474 — `/vendor-program/list-your-product`, the listing request form on
  // a page of its own (§2.5). The same rules as `/vendor-program`: static,
  // indexable, cacheable, in `sitemap.xml`, no resolver. Listed first so the more
  // specific path reads before its parent.
  {
    path: 'vendor-program/list-your-product',
    loadComponent: () =>
      import('./vendor-program/list-your-product').then((m) => m.ListYourProductPage),
  },
  {
    path: 'vendor-program',
    loadComponent: () => import('./vendor-program/vendor-program').then((m) => m.VendorProgramPage),
  },
  {
    path: 'contact',
    loadComponent: () => import('./contact/contact').then((m) => m.ContactPage),
  },
  // AECI-537 — mailing-list opt-out, the destination for the welcome email's
  // tokenized `/unsubscribe?token=…` link. Deliberately NOT cacheable and NOT
  // indexed: the URL carries a per-subscriber token, so it is absent from
  // `ROUTE_CACHE_PATTERNS` + `cacheTagInputsForPath` (fail-closed `private,
  // no-store`) and the component sets `robots: noindex`. It is also on the
  // never-cached list (`isNeverCacheablePath`, AECI-1848), so even a 404 is never
  // edge-cached and the skip link's server-rendered href keeps the token. RenderMode.Server (the
  // `**` default). No resolver — the opt-out POSTs to `/api/unsubscribe` only on
  // the confirm click (a GET must never mutate). Not linked from site nav.
  {
    path: 'unsubscribe',
    loadComponent: () => import('./unsubscribe/unsubscribe').then((m) => m.UnsubscribePage),
  },
  // AECI-1435 — the confirm page behind the claim-confirm email
  // (`/claims/confirm?token=…`, ADR 0043). Same rules as `/unsubscribe`: NOT
  // cacheable (absent from `ROUTE_CACHE_PATTERNS`, fail-closed `private, no-store`),
  // never-cached even on a 404 (AECI-1848), noindex, no resolver, and it POSTs to
  // `/api/requests/confirm` only on the confirm
  // click, because mail scanners prefetch links. Not linked from nav.
  {
    path: 'claims/confirm',
    loadComponent: () => import('./claims/claim-confirm').then((m) => m.ClaimConfirmPage),
  },
  // AECI-2428 — the claim offer page behind an invitation link
  // (`/claims/offer?token=…`, ADR 0062). The confirm page's rules: NOT cacheable
  // (absent from `ROUTE_CACHE_PATTERNS`), never-cached even on a 404
  // (`isNeverCacheablePath`), noindex, no resolver. It asks the API what to show only
  // after render, and records interest only on the button. Not linked from nav.
  {
    path: 'claims/offer',
    loadComponent: () => import('./claims/claim-offer').then((m) => m.ClaimOfferPage),
  },
  // AECI-1204 — the confirm page for the "Mute the daily reminder email" link in the daily
  // attestation digest (`/notifications/mute?token=…`). Same rules as
  // `/unsubscribe`: NOT cacheable (absent from `ROUTE_CACHE_PATTERNS`, fail-closed
  // `private, no-store`), never-cached even on a 404 (AECI-1848), noindex, no
  // resolver, and it POSTs to
  // `/api/notifications/nudges/mute` only on the confirm click. Not linked from nav.
  {
    path: 'notifications/mute',
    loadComponent: () => import('./notifications/nudge-mute').then((m) => m.NudgeMutePage),
  },
  // AECI-1104, AECI-1248 — the product docs (`docs/STAGE_2_PRODUCT_DOCS_SPEC.md`):
  // `/docs` (home), `/docs/<section>` (section index), `/docs/<section>/<slug>`
  // (article). Lazy children generated from the docs manifest, so the Markdown
  // ships only on docs routes and an unknown `/docs/*` falls through to the `**`
  // 404. Cacheable on the static-page TTL. Every docs page, the vendor guide
  // included, is indexable and in `sitemap.xml`.
  {
    path: 'docs',
    loadChildren: () => import('./docs/docs.routes').then((m) => m.DOCS_ROUTES),
  },
  // AECI-2237 — the `/legal` index: one row per document, linking its page, with the
  // version in force and its effective date. Same `/legal/*` cache rules, indexable,
  // in `sitemap.xml`. `legalSwitched` here is every slug's answer.
  {
    path: 'legal',
    pathMatch: 'full',
    loadComponent: () => import('./legal/legal-index').then((m) => m.LegalIndexPage),
    resolve: { legalSwitched: legalSwitchedAllResolver },
  },
  // AECI-237 — Phase 7.2 legal pages. Four counsel-tracked documents
  // (`STAGE_1_SPEC.md` §13/§27) rendered from Markdown (`src/content/legal/`) by
  // one `LegalPage`, selected by the route's `data.slug` (short public slug →
  // long §27.1 filename in `legal-content.ts`). All four are static, indexable,
  // RenderMode.Server, and CACHEABLE (24h edge / 1h browser, `Cache-Tag:
  // route:index`) — pre-wired in `ROUTE_CACHE_PATTERNS` + `cacheTagInputsForPath`
  // for the `/legal/*` prefix. Explicit routes (not `legal/:slug`) so an unknown
  // `/legal/*` falls through to the `**` 404 (NOT_FOUND_TTL + `Cache-Tag:
  // route:404`). Registered before the `**` wildcard so they match.
  {
    path: 'legal/terms',
    loadComponent: () => import('./legal/legal-page').then((m) => m.LegalPage),
    data: { slug: 'terms' },
    resolve: { legalSwitched: legalSwitchedResolver },
  },
  {
    path: 'legal/privacy',
    loadComponent: () => import('./legal/legal-page').then((m) => m.LegalPage),
    data: { slug: 'privacy' },
    resolve: { legalSwitched: legalSwitchedResolver },
  },
  {
    path: 'legal/review-guidelines',
    loadComponent: () => import('./legal/legal-page').then((m) => m.LegalPage),
    data: { slug: 'review-guidelines' },
    resolve: { legalSwitched: legalSwitchedResolver },
  },
  {
    path: 'legal/listing-accuracy',
    loadComponent: () => import('./legal/legal-page').then((m) => m.LegalPage),
    data: { slug: 'listing-accuracy' },
    resolve: { legalSwitched: legalSwitchedResolver },
  },
  // AECI-1359 / AECI-1360: the two vendor agreements (`docs/VENDOR_SIGNUP_PROCESS.md`
  // §4), on the same LegalPage and the same `/legal/*` cache rules.
  {
    path: 'legal/vendor-terms',
    loadComponent: () => import('./legal/legal-page').then((m) => m.LegalPage),
    data: { slug: 'vendor-terms' },
    resolve: { legalSwitched: legalSwitchedResolver },
  },
  {
    path: 'legal/managed-plan-agreement',
    loadComponent: () => import('./legal/legal-page').then((m) => m.LegalPage),
    data: { slug: 'managed-plan-agreement' },
    resolve: { legalSwitched: legalSwitchedResolver },
  },
  // AECI-1361, AECI-1610 — every version with a page at `/legal/<slug>/v<version>`:
  // each archive (`LEGAL_ARCHIVES`), each version not yet in force (`LEGAL_UPCOMING`)
  // and each current version at its own address (`LEGAL_CURRENT_VERSIONS`). A
  // change notice links that address, so it keeps serving the same text once the
  // version becomes current. One route: the matcher reads the URL shape only, and
  // the guard lazy-loads the version lists (`legal-version-route.ts`), so they stay
  // out of the initial bundle. An unknown slug or version fails the guard and falls
  // through to the `**` 404. Same LegalPage, same `/legal/*` cache rules. The page
  // sets `robots: noindex` and a canonical to the current version; the SSR egress
  // stamps `X-Robots-Tag` (`NOINDEX_PATH_PREFIXES`); the sitemap leaves them out.
  // Every legal route resolves `legalSwitched` (AECI-1689): from its effective moment
  // an upcoming version is current with no deploy, and the same URLs serve it.
  {
    matcher: legalVersionMatcher,
    canMatch: [
      (_route: Route, segments: UrlSegment[]) =>
        import('./legal/legal-version-route').then((m) =>
          m.servesLegalVersion(segments[1].path, segments[2].path.slice(1)),
        ),
    ],
    loadComponent: () => import('./legal/legal-page').then((m) => m.LegalPage),
    resolve: { legalSwitched: legalSwitchedResolver },
  },
  // AECI-643 — dev-only error bench (POSTHOG_MIGRATION_SPEC §6.5). Spread in
  // behind `ngDevMode` so the optimized build folds this to `[]` and never
  // references the chunk: `@angular/build` substitutes the literal `false` when
  // script optimization is on, so esbuild removes the branch (and, with it, the
  // greppable marker string in `error-bench.ts`). The `typeof` prefix keeps dev
  // working, where the global may not be installed yet at module-eval time. See
  // `dev/error-bench.ts` for the verification grep.
  ...(typeof ngDevMode === 'undefined' || ngDevMode
    ? [
        {
          path: '_dev/error-bench',
          loadComponent: () => import('./dev/error-bench').then((m) => m.ErrorBench),
        },
      ]
    : []),
  // AECI-62 — Phase 2.16 global 404. Must be the last entry so every other
  // route gets a chance to match first. The resolver sets RESPONSE_INIT.status
  // to 404 and the noindex meta tags; the SSR runtime then emits NOT_FOUND_TTL
  // (60s edge / 0 browser) and `Cache-Tag: route:404` per AECI-56.
  {
    path: '**',
    loadComponent: () => import('./not-found/not-found').then((m) => m.NotFound),
    resolve: { _: notFoundResolver },
  },
];
