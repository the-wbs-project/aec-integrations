import { Component, afterNextRender, computed, inject, input } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  ActivatedRoute,
  type ActivatedRouteSnapshot,
  NavigationEnd,
  Router,
  RouterLink,
  RouterOutlet,
} from '@angular/router';
import { filter, map } from 'rxjs';

import type { VendorMeResponse } from '@aeci/shared';

import { RequestDrawer } from '../requests/request-drawer';
import { AecBreadcrumb, type BreadcrumbItem } from '../shared/breadcrumb/breadcrumb';
import { LogoOrInitial } from '../shared/logo-or-initial/logo-or-initial';
import { ViewPublicLink } from '../shared/view-public-link/view-public-link';

import { VendorPortalAnnouncer } from './vendor-announcer';
import { VENDOR_NAV_ITEMS, productNavItemsFor, type VendorNavItem } from './vendor-nav';
import { VendorLegalAcceptance, VendorLegalAccepted } from './components/vendor-legal-acceptance';
import { VendorLegalAcceptanceState } from './vendor-legal-acceptance-state';
import { VendorPortalNav } from './vendor-portal-nav';
import { VendorPortalStore } from './vendor-portal-store';
import { buildNeedsNow, needsTabCounts } from './overview/vendor-overview-model';
import { needsNowInputFrom } from './overview/vendor-needs-now';
import { VendorPlanBadge } from './components/vendor-plan-badge';
import { VendorPlanEndedBanner } from './components/vendor-plan-ended-banner';
import { VendorProductEndedBanner } from './components/vendor-product-ended-banner';
import { VendorListingHiddenBanner } from './components/vendor-listing-hidden-banner';
import { planHasEnded } from './vendor-plan';
import { PORTAL_HEADER_CLASS, PORTAL_WRAP_CLASS } from './shared/portal-layout';

/**
 * Concept A — the vendor portal shell (AECI-522): a breadcrumb, a title, one
 * section nav, and one content panel.
 *
 * ── ONE HEADER THAT FOLLOWS THE CONTEXT (§6.11) ─────────────────────────────
 * The header describes whichever thing the page is about, and there is only ever
 * one of it:
 *
 *   - vendor context: `Vendor › Acme`, the company as the `h1`, the vendor's
 *     public page, and the vendor tabs (Overview / Profile / Products / Messages
 *     / Seats);
 *   - product context (`…/products/:productSlug/*`, for a product this vendor
 *     owns): `Vendor › Acme › Products › Revit`, the product as the `h1`, the
 *     product's public page, a "Back to Acme" link, and the product tabs
 *     (Profile / Categories / Trades / Audiences / Phases / Integrations / Reviews, and Catalogue on a
 *     `connector`-role product, AECI-1083) in place of the vendor tabs.
 *
 * It used to render the vendor header and tab row always, and the product page
 * stacked its own `h2`, public link and a segmented second row under them. Two
 * headings and two nav rows of different sizes made it unclear which one was in
 * charge. The product page is now only an outlet plus its not-found notice.
 *
 * A URL naming a product the vendor does NOT own stays in vendor context: the
 * page says so, and a header asserting that product would contradict it.
 *
 * The context is read from the router rather than passed up by the product
 * page, because the shell sits ABOVE the outlet and a child cannot hand its
 * parent a value without a service — and a second injectable is what the
 * preview's DI shadow would then have to provide (`vendor-product-context.ts`
 * records the same trade-off).
 *
 * ── THE SECTIONS ARE CHILD ROUTES NOW ───────────────────────────────────────
 * They started as an in-page `@switch` over a `Tab` signal, explicitly "no child
 * routes", so that the same component could render both in the dev-only preview
 * and on the real gated page. The cost of that was the whole of the browser's
 * navigation model: every section was the same URL, so nothing was linkable,
 * bookmarkable or shareable, Back left the portal entirely rather than returning
 * to the previous section, and a reload always landed on Overview. The portal
 * now mounts `VENDOR_SECTION_ROUTES` (`vendor.routes.ts`) under
 * `/vendor/:vendorSlug`, and this shell renders the nav + `<router-outlet/>`.
 *
 * The preview keeps working because the nav links are **relative**: `routerLink`
 * resolves against the `ActivatedRoute` of whichever route created the ancestor
 * that renders this shell — `/vendor/:vendorSlug` on the real surface,
 * `/preview/vendor-dashboard` in the preview — so one template serves both, with
 * no "am I previewing" branch anywhere.
 *
 * The vendor slug is in the URL (`/vendor/acme/products/revit`) rather than
 * implied by the session. Today one seat maps to exactly one `vendor_id`, so the
 * slug is derivable and the bare `/vendor` redirects to it; naming it anyway is
 * what makes the address describe the page, and it is the seam a future
 * multi-vendor seat needs. `vendorMeResolver` 404s a slug that is not the
 * session's, so the URL can never render someone else's dashboard.
 *
 * The shell stays presentational: it renders the company name, the nav, and the
 * live region. The §8 capability gate moved down to the routed sections with the
 * forms it gates (`vendor-capabilities.ts`), where it is read from
 * `VendorPortalStore` and re-derives on every refetched `me` — see
 * `docs/STAGE_2_REALTIME_SPEC.md` §6.1. Nothing here may latch `me` at
 * construction.
 *
 * ── THE ONE LIVE REGION (AECI-631 / §6.3) ───────────────────────────────────
 * The portal's single polite live region lives HERE, at the bottom of the shell,
 * and is fed by {@link VendorPortalAnnouncer}. It used to live inside
 * `vendor-integrations-section.ts`, with a second `role="status"` in
 * `vendor-integration-card.ts`; two regions on one page make announcements race
 * and duplicate. The shell is the right home because it outlives every section
 * change — the router destroys and re-creates the outlet's component exactly as
 * the `@switch` destroyed its branch, and the shell survives both — so the region
 * is persistent-and-mutated (which announces far more reliably than one that is
 * inserted) and is present from first paint rather than appearing only after a
 * section's fetch lands.
 *
 * Light theme only (Stage 1 / AECI-226).
 */
@Component({
  selector: 'aec-vendor-dashboard-tabbed',
  imports: [
    RouterLink,
    RouterOutlet,
    AecBreadcrumb,
    LogoOrInitial,
    VendorPortalNav,
    ViewPublicLink,
    RequestDrawer,
    VendorPlanBadge,
    VendorPlanEndedBanner,
    VendorProductEndedBanner,
    VendorListingHiddenBanner,
    VendorLegalAcceptance,
    VendorLegalAccepted,
  ],
  template: `
    @let m = me();
    @let legalItem = legal?.current() ?? null;
    @let legalState = legal?.state() ?? null;
    <div [class]="wrapClass">
      <!--
        The portal header (AECI-1809, mock-up 13): plain white, on the page wrap. The
        shared breadcrumb, then the title row: a 48px initial tile (or the logo), the
        h1 at its global size, the open product's plan badge and "View public page".
      -->
      <header [class]="headerClass">
        <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <aec-breadcrumb [items]="crumbs()" />
          @if (product()) {
            <a routerLink="overview" [class]="backLinkClass">{{ backLabel() }}</a>
          }
        </div>
        <!--
          The link sits BESIDE the h1, never inside it (AECI-960, section 6.7).
          Inside, its text would join the page heading, which is the one string a
          screen reader uses to say what this page is, and it would break the
          spec assertion that the h1 reads exactly the title. One per page, so
          the uniform "View public page" accessible name is unambiguous here and
          needs no destination-naming aria-label. The integrations tab is the
          case that does.
        -->
        <div class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <!-- Decorative: the h1 beside it names the company or product. -->
          <aec-logo-or-initial
            size="md"
            [src]="product()?.logo_url ?? m.vendor.logo_url"
            [name]="product()?.name ?? m.vendor.company_name"
            [claimStatus]="'stored'"
          />
          <!-- tabindex="-1": a script may move the focus here (AECI-1677, closing the
               acceptance confirmation), never the Tab key. -->
          <h1 tabindex="-1" class="min-w-0 [overflow-wrap:anywhere] focus-visible:outline-none">
            {{ product()?.name ?? m.vendor.company_name }}
          </h1>
          <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
            <!-- AECI-1218: the open product's plan, read off the product (section 13.7). -->
            @if (product(); as p) {
              <aec-vendor-plan-badge [plan]="p.plan" />
            }
            <aec-view-public-link [href]="publicHref()" />
          </div>
        </div>
      </header>

      <!--
        AECI-1677 (section 6.24): the confirmation after an accept, above everything.
      -->
      @if (legal?.confirmation()) {
        <aec-vendor-legal-accepted [companyName]="m.vendor.company_name" />
      }

      @if (legalItem && legalItem.mode === 'required') {
        <!--
          Ruling 24: the Vendor Terms are in force and the company has not accepted a
          version in force. The portal opens only this screen: no banners, no tabs, no
          outlet. The API refuses the company's other writes too (lib/authz.ts).
        -->
        <aec-vendor-legal-acceptance
          [item]="legalItem"
          [companyName]="m.vendor.company_name"
          [canAccept]="legalState?.can_accept ?? false"
          [ownerNames]="legalState?.owner_names ?? []"
          [prefillTitle]="legalState?.signer?.title ?? null"
          [prefillLegalName]="legalState?.signer?.legal_name ?? null"
          [askName]="!!legalState?.signer && !legalState?.signer?.name"
          [stripeBilling]="legalState?.stripe_billing ?? false"
        />
      } @else {
        <!--
        AECI-1218 (STAGE_2_PAID_TIERS_SPEC.md section 13.11): renders only when the
        vendor's plan ended. Above the tabs, so it heads every portal page, and
        not dismissible, because it states the current state.
      -->
        <aec-vendor-plan-ended-banner
          [entitlement]="m.entitlement"
          [billingLink]="m.seat_owner ? 'billing' : null"
        />

        <!--
        AECI-1408 (VENDOR_SIGNUP_PROCESS.md section 3 step 10): the open product's
        Managed plan ended. Under the product header, so it heads every product
        tab. The vendor-wide banner above wins: a vendor never sees two.
      -->
        @if (product(); as p) {
          @if (!vendorPlanEnded()) {
            <aec-vendor-product-ended-banner
              [plan]="p.plan"
              [billingLink]="m.seat_owner ? 'billing' : null"
            />
          }
          <!-- AECI-1238 (section 11d.6): AECi hid this product, on its own or with the company.
             Under the product header, so it heads every product tab. -->
          @if (p.hidden; as hidden) {
            <aec-vendor-listing-hidden-banner
              [hidden]="hidden"
              headingId="vendor-product-listing-hidden-h"
            />
          }
        }

        <!-- AECI-1677: an optional prompt (ruling 25, counsel Q3). An owner may dismiss it. -->
        @if (legalItem) {
          <aec-vendor-legal-acceptance
            [item]="legalItem"
            [companyName]="m.vendor.company_name"
            [canAccept]="legalState?.can_accept ?? false"
            [prefillTitle]="legalState?.signer?.title ?? null"
            [prefillLegalName]="legalState?.signer?.legal_name ?? null"
            [askName]="!!legalState?.signer && !legalState?.signer?.name"
          />
        }

        <aec-vendor-portal-nav
          [items]="navItems()"
          [ariaLabel]="navLabel()"
          [counts]="tabCounts()"
        />

        <div class="min-w-0">
          <router-outlet />
        </div>
      }

      <!--
        THE portal's live region. One, polite, sr-only, and always in the DOM so
        a message is a mutation rather than an insertion. It sits in the shell
        because the shell survives every section change: a region that lived in a
        section would be destroyed mid-announcement when the outlet swapped, and
        a second region anywhere on the page would make two utterances compete
        for one event. Nothing writes to it directly; everything goes through
        VendorPortalAnnouncer. Failures are the opposite case and stay lane-local
        and role="alert", beside the control that failed.

        sr-only is also what satisfies the no-layout-shift rule: an announcement
        occupies no space, so it can never move a control out from under a
        pointer already travelling toward it.
      -->
      <p class="sr-only" role="status">{{ liveMessage() }}</p>

      <!--
        The portal's correction drawer (AECI-967, section 6.9). Mounted once in
        the shell, like the live region and for the same reason: the shell
        survives every section change, and the sections that raise a correction
        (the product form's rename hint, the conflict lane) are two router hops
        apart. It renders nothing until an aecRequestTrigger opens it, and it
        never opens during SSR.

        This is the portal's answer to "I need to leave and file something":
        an overlay, not a navigation. The portal holds unsaved form state and
        apps/web has no CanDeactivate guard, so a same-tab trip to
        /products/:slug/correction would silently discard an edit. The
        anchors keep that URL as their no-JS fallback, with the new-tab
        treatment, because THAT path does navigate.
      -->
      <aec-request-drawer />
    </div>
  `,
  styles: [':host { display: block; }'],
})
export class VendorDashboardTabbed {
  readonly me = input.required<VendorMeResponse>();

  /** AECI-1677: the acceptance screen's state. Optional, so a spec that mounts the shell
   *  alone sees no gate; the surface owner (`VendorPage`, the preview) provides it. */
  protected readonly legal = inject(VendorLegalAcceptanceState, { optional: true });

  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  /** Optional, so a spec that mounts the shell alone needs no store. The surface owners
   *  (`VendorPage`, the preview) provide it. */
  private readonly store = inject(VendorPortalStore, { optional: true });

  /**
   * AECI-1952 (§6.26): each vendor-row tab's count of "Needs you now" items, from the
   * Overview's own builder over the same store input, so the tab and the list cannot
   * disagree. Empty on a product row: the counts are the vendor row's.
   */
  protected readonly tabCounts = computed<Readonly<Record<string, number>>>(() => {
    const store = this.store;
    if (!store || this.product()) return {};
    return needsTabCounts(buildNeedsNow(needsNowInputFrom(store, this.me())));
  });

  /** The `:productSlug` somewhere below this shell's route, or null. Re-read on
   *  every completed navigation, because moving between products reuses the
   *  shell. */
  private readonly productSlug = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => productSlugBelow(this.route.snapshot)),
    ),
    { initialValue: productSlugBelow(this.route.snapshot) },
  );

  constructor() {
    // AECI-1952: the reads the tab counts need, on every portal page, after first
    // render (browser only, never in the cached SSR shell). Each is a no-op once loaded,
    // and each stays live on its own scope (`integrations`, `contests`) or, for the
    // counts read, on any scope move and on visibility regain.
    afterNextRender(() => {
      const store = this.store;
      if (!store) return;
      void store.ensure('integrations');
      void store.ensure('contests');
      void store.ensureNeeds();
    });
  }

  /** The product the header is about: only an OWNED product switches context. */
  protected readonly product = computed(() => {
    const slug = this.productSlug();
    if (slug === null) return null;
    return this.me().products.find((p) => p.slug === slug) ?? null;
  });

  /** The vendor-wide plan-ended banner shows (AECI-1218). It then wins over the
   *  product-ended banner (AECI-1408). */
  protected readonly vendorPlanEnded = computed(() => planHasEnded(this.me().entitlement));

  protected readonly publicHref = computed(() => {
    const p = this.product();
    return p ? `/products/${p.slug}` : `/vendors/${this.me().vendor.slug}`;
  });

  /** One row: the vendor sections, or the open product's. Product paths are
   *  prefixed here because the row renders from the portal's route. */
  protected readonly navItems = computed<readonly VendorNavItem[]>(() => {
    const p = this.product();
    if (!p) {
      // AECI-1390: Billing is an owner's tab (decision 10), so a member seat's row
      // does not offer it.
      const owner = this.me().seat_owner;
      // AECI-1553: Discussions only while the threads release switch is on.
      const threads = this.me().threads_enabled;
      return VENDOR_NAV_ITEMS.filter(
        (item) => (owner || !item.ownerOnly) && (threads || !item.threadsOnly),
      );
    }
    return productNavItemsFor(p).map((item) => ({
      ...item,
      path: `products/${p.slug}/${item.path}`,
    }));
  });

  /** `$localize` at the call site: an interpolated `i18n-aria-label` emits no
   *  attribute in this toolchain. */
  protected readonly navLabel = computed(() => {
    const p = this.product();
    return p
      ? $localize`:@@vendor.productNav.aria:${p.name}:product: sections`
      : $localize`:@@vendor.nav.aria:Portal sections`;
  });

  protected readonly backLabel = computed(
    () => $localize`:@@vendor.breadcrumb.back:← Back to ${this.me().vendor.company_name}:vendor:`,
  );

  /** The shared breadcrumb's trail (AECI-1809): `Vendor portal › Company`, or
   *  `Vendor portal › Company › Products › Product` once a product is open. The links
   *  are relative, so they resolve under the portal's route and the preview's alike. */
  protected readonly crumbs = computed<readonly BreadcrumbItem[]>(() => {
    const portal: BreadcrumbItem = {
      label: $localize`:@@vendor.breadcrumb.vendor:Vendor portal`,
      link: 'overview',
    };
    const company = this.me().vendor.company_name;
    const p = this.product();
    if (!p) return [portal, { label: company }];
    return [
      portal,
      { label: company, link: 'overview' },
      { label: $localize`:@@vendor.breadcrumb.products:Products`, link: 'products' },
      { label: p.name },
    ];
  });

  protected readonly wrapClass = PORTAL_WRAP_CLASS;
  protected readonly headerClass = PORTAL_HEADER_CLASS;

  /** "← Back to Company": the standalone link role (`DESIGN.md` §5), on the
   *  breadcrumb's line. */
  protected readonly backLinkClass =
    'inline-flex min-h-11 items-center rounded-mark text-t-14 font-semibold text-(--text-secondary) ' +
    'underline decoration-(--border-strong) underline-offset-4 transition-colors duration-base ' +
    'ease-standard hover:text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3 ' +
    'focus-visible:outline-(--accent-primary)';

  /** The single live region's text (§6.3). Read-only here: the shell renders the
   *  channel, it does not decide what goes into it. */
  protected readonly liveMessage = inject(VendorPortalAnnouncer).message;
}

/** Walks the primary child chain for the first `:productSlug`. Exactly one route
 *  in the chain declares it, so "first" and "the one" are the same thing. */
function productSlugBelow(snapshot: ActivatedRouteSnapshot | undefined): string | null {
  for (let r: ActivatedRouteSnapshot | null | undefined = snapshot; r; r = r.firstChild) {
    // `params`, not `paramMap`: a stubbed route in a spec may carry a bare snapshot.
    const slug = r.params?.['productSlug'] as string | undefined;
    if (slug) return slug;
  }
  return null;
}
