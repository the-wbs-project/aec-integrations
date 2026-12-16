import {
  provideHttpClient,
  withInterceptors,
  withRequestsMadeViaParent,
} from '@angular/common/http';
import type { Routes } from '@angular/router';

import { VendorApi } from './vendor-api';
import { vendorLegalRequiredInterceptor } from './vendor-legal-required';

import { vendorHomeRedirectGuard } from './vendor-home-redirect.guard';
import { vendorLegalResolver } from './vendor-legal.resolver';
import { vendorMeResolver } from './vendor-me.resolver';

/**
 * The vendor portal's section routes — the children of the dashboard shell.
 *
 * Exported separately from {@link VENDOR_ROUTES} because THREE surfaces mount
 * them and they must not drift:
 *
 *   1. `/vendor/:vendorSlug/...` — the real, gated portal (below).
 *   2. `/preview/vendor-dashboard/...` — the dev-only concept preview, which
 *      renders the same shell against fixtures (`preview/preview.routes.ts`).
 *   3. The shell's own spec, which mounts them under a test host.
 *
 * Every section reads its data from `VendorPortalStore` (seeded by the surface
 * owner) rather than from route data, so none of them needs a resolver: the
 * portal's ONE authenticated read (`GET /api/vendor/me`) happens on the parent
 * route and stays there. Navigating between sections therefore costs no
 * round-trip, and the AECI-631 live entitlement flip keeps landing without a
 * reload.
 *
 * ── WHY `products` IS TWO ENTRIES ────────────────────────────────────────────
 * Since §6.11 they are two different pages. The bare path is the vendor's product
 * list (`vendor-product-list-page.ts`), which is where the Products tab and the
 * Products breadcrumb point. The slugged path is the product LAYOUT route, whose
 * children are one product's sections; while it is active the shell switches its
 * header and tab row to that product.
 *
 * (Between AECI-666 and §6.11 the bare path rendered the product layout and
 * redirected into the primary product. That made "Products" a destination you
 * could never actually stand on.)
 *
 * ── WHY INTEGRATIONS IS NOT A TOP-LEVEL SECTION ──────────────────────────────
 * An integration is a thing that happens *to a product*, so it is filed under
 * one: `…/products/:productSlug/integrations`. The API supports this by emitting
 * one entry per owned endpoint, which means an integration whose two endpoints
 * the vendor owns is listed under BOTH of them, framed each way. The read itself
 * stays vendor-wide — one `GET /api/vendor/integrations`, one `integrations`
 * cursor scope — because the AECI-627 freshness cursor must reuse its handler's
 * scoping predicate; only the VIEW narrows.
 *
 * Its slot in the portal row went to `messages`, which is the surface that
 * genuinely is vendor-wide.
 */
export const VENDOR_SECTION_ROUTES: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'overview' },
  {
    path: 'overview',
    loadComponent: () =>
      import('./sections/vendor-overview-section').then((m) => m.VendorOverviewSection),
  },
  {
    path: 'profile',
    loadComponent: () =>
      import('./sections/vendor-profile-section').then((m) => m.VendorProfileSection),
  },
  {
    path: 'products',
    loadComponent: () =>
      import('./sections/vendor-product-list-page').then((m) => m.VendorProductListPage),
  },
  /**
   * The product LAYOUT route (AECI-666). `VendorProductsPage` is an outlet with
   * the three product sections as its children. The heading and the product
   * tab row live in the portal shell, which switches to this product while the
   * route is active (§6.11).
   *
   * Its children are section routes, so a product is now a place you can be
   * rather than a parameter on one page, and `…/products/revit/integrations` is
   * linkable, bookmarkable and back-navigable like every other section.
   */
  {
    path: 'products/:productSlug',
    loadComponent: () =>
      import('./sections/vendor-products-page').then((m) => m.VendorProductsPage),
    children: [
      // AECI-1218: a product opens on its overview, the checklist beside its plan.
      { path: '', pathMatch: 'full', redirectTo: 'overview' },
      {
        path: 'overview',
        loadComponent: () =>
          import('./sections/vendor-product-overview-page').then(
            (m) => m.VendorProductOverviewPage,
          ),
      },
      {
        path: 'profile',
        loadComponent: () =>
          import('./sections/vendor-product-profile-page').then((m) => m.VendorProductProfilePage),
      },
      // AECI-994: one tab per taxonomy facet. The old combined tab redirects so a
      // saved link still lands somewhere useful.
      { path: 'taxonomy', pathMatch: 'full', redirectTo: 'categories' },
      ...(['categories', 'trades', 'audiences', 'phases'] as const).map((facet) => ({
        path: facet,
        data: { facet },
        loadComponent: () =>
          import('./sections/vendor-product-facet-page').then((m) => m.VendorProductFacetPage),
      })),
      // AECI-2345 (`STAGE_1_5_SPEC.md` §14.7): the data a module or a platform holds.
      {
        path: 'data',
        loadComponent: () =>
          import('./sections/vendor-product-data-page').then((m) => m.VendorProductDataPage),
      },
      {
        path: 'integrations',
        loadComponent: () =>
          import('./sections/vendor-integrations-page').then((m) => m.VendorIntegrationsPage),
      },
      // AECI-1149 (§6.17.1): one integration's page, BESIDE the list rather than
      // under it, so the list stays a leaf route and its query state is its own.
      // The entry is the one whose id is `:integrationId` and whose context product
      // is this product: an owns-both integration has a page under each product.
      {
        path: 'integrations/:integrationId',
        loadComponent: () =>
          import('./integration-detail/vendor-integration-detail-page').then(
            (m) => m.VendorIntegrationDetailPage,
          ),
      },
      // AECI-1179 (§11c.16): approved reviews of this product, with the vendor's
      // reply to each. Per product because plans live at product level.
      {
        path: 'reviews',
        loadComponent: () =>
          import('./sections/vendor-product-reviews-page').then((m) => m.VendorProductReviewsPage),
      },
      // AECI-1083: the connector catalogue seat's screen. The product row shows the
      // tab on `connector`-role products only; the page covers a typed URL.
      {
        path: 'catalogue',
        loadComponent: () =>
          import('./sections/vendor-product-catalogue-page').then(
            (m) => m.VendorProductCataloguePage,
          ),
      },
    ],
  },
  {
    path: 'messages',
    loadComponent: () =>
      import('./sections/vendor-messages-page').then((m) => m.VendorMessagesPage),
  },
  // AECI-1551 (§15.11): the company's Conversations list, every thread it is on.
  {
    path: 'threads',
    loadComponent: () => import('./sections/vendor-threads-page').then((m) => m.VendorThreadsPage),
  },
  // AECI-1548, AECI-1551 (§15.10, §15.11): one private row thread by its id, its one
  // permanent page. Writable while the server's `can_write` is true. Every thread
  // notification and the Conversations list link here.
  {
    path: 'threads/:threadId',
    loadComponent: () =>
      import('./integration-detail/vendor-thread-page').then((m) => m.VendorThreadPage),
  },
  // AECI-1160 (§6.19): the change history. Every plan, because the API is ungated.
  {
    path: 'history',
    loadComponent: () => import('./history/vendor-history-page').then((m) => m.VendorHistoryPage),
  },
  {
    path: 'seats',
    loadComponent: () => import('./sections/vendor-seats-page').then((m) => m.VendorSeatsPage),
  },
  // AECI-1390 (E5.4): licenses, agreements and the billing email. Owner seats
  // only; the page renders a short note for a member and calls nothing.
  {
    path: 'billing',
    loadComponent: () =>
      import('./sections/vendor-billing-section').then((m) => m.VendorBillingSection),
  },
  // AECI-1417 (E6b.5): products AEC Integrations proposed for the company. Owner
  // seats only; the page renders a short note for a member and calls nothing.
  {
    path: 'proposals',
    loadComponent: () =>
      import('./sections/vendor-proposals-section').then((m) => m.VendorProposalsSection),
  },
];

/**
 * AECI-522 — the Stage 2 vendor portal, mounted lazily at `/vendor` by
 * `app.routes.ts`. The signed-in vendor's dashboard over `/api/vendor/*`
 * (AECI-520). NOTE the singular `/vendor` — the public `/vendors/:slug` detail is
 * a different, cacheable route.
 *
 * ── SHAPE ────────────────────────────────────────────────────────────────────
 * A LAYOUT route (the `/admin` shape): the vendor slug AND the section are both
 * in the URL — `/vendor/acme/products/revit` — so every section is linkable,
 * bookmarkable, and reachable with Back. `VendorPage` holds the gate, the head,
 * the store and the live-sync; the sections are its children.
 *
 * `vendorMeResolver` calls `GET /api/vendor/me` (gated by `requireVendor()`): a
 * 403/404 → a 404 render that never reveals the surface, a 401 →
 * `/auth/login?return=<url>` (AECI-954, §6.6 — an expired token clears the
 * worker's cookie-presence gate and must not dead-end), a 200 → the dashboard,
 * a 5xx rethrows. It ALSO 404s a `:vendorSlug` that is not the
 * session's own vendor, so a URL can never render someone else's dashboard.
 *
 * Bare `/vendor` keeps working — both header menus link to it, and neither has a
 * vendor payload to build a slugged link from. The guard resolves the caller's
 * vendor and redirects to `/vendor/:vendorSlug/overview` (a real 302 under SSR),
 * or marks a 404 in place for anyone `requireVendor()` rejects, which is why its
 * component is the global `NotFound`.
 *
 * ── WHY THIS WHOLE FILE IS LAZY ─────────────────────────────────────────────
 * `app.routes.ts` reaches it through `loadChildren`, so the resolver, the guard
 * and the section table all land in a chunk that only a vendor ever downloads.
 * The portal is a private surface used by a handful of accounts; none of it
 * belongs in the initial bundle every anonymous visitor pays for (which sits
 * close enough to the 1 MB budget that eagerly importing the guard alone broke
 * the build).
 *
 * A logged-out visitor is bounced to `/auth/login` by the worker-level gate
 * before SSR (`server-runtime.ts` `isVendorPath`, which already covers the
 * sub-paths). That gate is a cookie-PRESENCE check, so an expired token reaches
 * SSR instead; the resolver's own 401 branch finishes the bounce (AECI-954).
 * Non-cacheable + `Cache-Tag`-free by the fail-closed classifier —
 * no `server-runtime.ts` change was needed for the deeper paths.
 */
export const VENDOR_ROUTES: Routes = [
  {
    path: '',
    pathMatch: 'full',
    canActivate: [vendorHomeRedirectGuard],
    loadComponent: () => import('../not-found/not-found').then((m) => m.NotFound),
  },
  /**
   * AECI-664 — seat-invite redemption. MUST stay ahead of `:vendorSlug`, or the
   * literal `invite` segment is captured as a vendor slug and the resolver 404s
   * the one page a non-vendor is supposed to reach.
   *
   * Deliberately OUTSIDE the `:vendorSlug` layout route: everything under it is
   * behind `vendorMeResolver`, which 404s anyone `requireVendor()` rejects — i.e.
   * exactly the audience of an invite. It stays under `/vendor/` so the
   * worker-level anon gate still bounces a signed-out visitor to
   * `/auth/login?return=<this path>` with the token intact, which IS the flow.
   */
  {
    path: 'invite/:token',
    loadComponent: () => import('./vendor-invite-page').then((m) => m.VendorInvitePage),
  },
  {
    path: ':vendorSlug',
    loadComponent: () => import('./vendor-page').then((m) => m.VendorPage),
    // AECI-1677: the portal's calls pass the "must accept first" interceptor
    // (`vendor-legal-required.ts`), then the app's own chain (`withRequestsMadeViaParent`).
    // `VendorApi` is provided here so it uses this client.
    providers: [
      provideHttpClient(
        withInterceptors([vendorLegalRequiredInterceptor]),
        withRequestsMadeViaParent(),
      ),
      VendorApi,
    ],
    // AECI-1677: the acceptance screen's state, beside `me`, so SSR knows the gate.
    resolve: { me: vendorMeResolver, legal: vendorLegalResolver },
    children: VENDOR_SECTION_ROUTES,
  },
];
