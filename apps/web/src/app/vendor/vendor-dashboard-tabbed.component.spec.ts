/**
 * The vendor dashboard shell and its routed sections.
 *
 * AECI-606 pinned the Integrations section's three edit points (the section
 * table, the nav, and the switch that rendered one at a time) plus the property
 * that makes the whole surface work: the shell stays presentational and passes
 * the verified flag down rather than gating anything itself.
 *
 * AECI-631 added the two properties that make it LIVE
 * (`docs/STAGE_2_REALTIME_SPEC.md` §6): a refetched `me` re-derives the whole
 * surface without a reload (§6.1), and the portal has exactly one polite live
 * region, here in the shell (§6.3).
 *
 * ── WHAT CHANGED WHEN THE PORTAL GAINED URLS ────────────────────────────────
 * The sections were an in-page `@switch` over a `Tab` signal; they are child
 * routes now, so this spec drives them with `RouterTestingHarness` instead of
 * clicking nav buttons. The properties under test are unchanged — which is the
 * point of re-pinning them here rather than rewriting them: a section still only
 * mounts when it is asked for, the shell still survives every section change, and
 * the capability gate still re-derives from a refetched payload.
 *
 * ── WHAT CHANGED WHEN THE HEADER FOLLOWED THE CONTEXT (§6.11) ───────────────
 * All five vendor items are `routerLink` anchors again: Products links to the
 * product list rather than opening a dropdown. Opening a product swaps the
 * breadcrumb, the `h1`, the public link and the tab row to that product, so the
 * nav helpers below scope to `aec-vendor-portal-nav` (the breadcrumb is a
 * `<nav>` too) and never assume the vendor row is present.
 *
 * `me` reaches the sections through `VendorPortalStore` rather than through a
 * chain of inputs, so "the operator granted the entitlement while the vendor sat
 * on this section" is modelled by a `seed()`, which is exactly what the AECI-629
 * poll does on the real surface.
 */
import { provideHttpClient } from '@angular/common/http';
import { Component, computed, inject, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VendorMeResponse, VendorNeedsResponse } from '@aeci/shared';

import { VendorPortalAnnouncer } from './vendor-announcer';
import { VendorApi } from './vendor-api';
import { VENDOR_REVIEWS_FIXTURE } from './vendor-review-fixtures';
import {
  VENDOR_ME_CONNECTOR_SEAT_FIXTURE,
  VENDOR_ME_DOWNGRADED_FIXTURE,
  VENDOR_ME_FIXTURE,
  VENDOR_ME_FREE_FIXTURE,
  VENDOR_ME_PILOT_ENDED_FIXTURE,
  VENDOR_ME_PRODUCT_ENDED_FIXTURE,
  VENDOR_ME_UNVERIFIED_FIXTURE,
  NOTHING_CHECKED,
  productChecklistFixture,
  vendorChecklistFixture,
  withProductPlans,
} from './vendor-fixtures';
import { trail } from '../shared/breadcrumb/breadcrumb-trail.harness';
import { VendorDashboardTabbed } from './vendor-dashboard-tabbed';
import { VendorPortalStore } from './vendor-portal-store';
import { VENDOR_SECTION_ROUTES } from './vendor.routes';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

const SLUG = VENDOR_ME_FIXTURE.vendor.slug;
const NAV_LABELS = [
  'Vendor Overview',
  'Profile',
  'Products',
  'Messages',
  // AECI-1551: every private row thread the company is on.
  'Discussions',
  'Changes',
  'Seats',
  'Billing',
  // AECI-1417: owner seats only, like Billing.
  'Proposed products',
];

/**
 * Stands in for `VendorPage`: the surface owner that binds the shell's `me` to
 * the store. The real page also owns the gate, the head and the live sync, none
 * of which this spec is about.
 */
@Component({
  selector: 'aec-test-vendor-host',
  imports: [VendorDashboardTabbed],
  template: `<aec-vendor-dashboard-tabbed [me]="me()" />`,
})
class TestVendorHost {
  private readonly store = inject(VendorPortalStore);
  // Non-null by construction: every case seeds the store before navigating.
  protected readonly me = computed(() => this.store.me() as VendorMeResponse);
}

beforeEach(() => {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      provideRouter([
        { path: 'vendor/:vendorSlug', component: TestVendorHost, children: VENDOR_SECTION_ROUTES },
      ]),
      {
        provide: VendorApi,
        useValue: {
          getSeats: vi
            .fn()
            .mockResolvedValue({ seats: [], pending_invites: [], can_manage_seats: false }),
          getTaxonomy: vi.fn().mockResolvedValue({
            categories: [],
            audiences: [],
            phases: [],
            trades: [],
          }),
          getIntegrations: vi.fn().mockResolvedValue({ integrations: [] }),
          getDataObjects: vi.fn().mockResolvedValue({ data_objects: [] }),
          listProductVersions: vi.fn().mockResolvedValue({ versions: [] }),
          listProductConnectors: vi.fn().mockResolvedValue({ product_id: '', connectors: [] }),
          // AECI-1083: the Catalogue tab's read. An empty vendor-managed catalogue.
          getConnectorCatalog: vi.fn().mockResolvedValue({
            data: [],
            page: 1,
            perPage: 25,
            total: 0,
            product_id: '00000000-0000-4000-8000-000000005231',
            catalog: {
              id: 'rec-cat',
              managed_by: 'vendor',
              last_ingested_at: null,
              listings: 0,
              unmatched: 0,
              publishable: 0,
            },
          }),
          getNotifications: vi.fn().mockResolvedValue({ notifications: [] }),
          // AECI-1218: the checklist reads, scored by the fixture rules.
          getChecklist: vi
            .fn()
            .mockResolvedValue(vendorChecklistFixture(VENDOR_ME_FIXTURE, NOTHING_CHECKED)),
          getProductChecklist: vi
            .fn()
            .mockImplementation((id: string) =>
              Promise.resolve(
                productChecklistFixture(
                  VENDOR_ME_FIXTURE.products.find((p) => p.id === id) ??
                    VENDOR_ME_FIXTURE.products[0]!,
                  NOTHING_CHECKED,
                ),
              ),
            ),
          // AECI-1179: the Reviews tab's read and the overview's unanswered counts.
          // Empty by default, so the all-clear cases stay clear; the Reviews cases
          // swap in the fixture.
          listReviews: vi.fn().mockResolvedValue({ data: [], page: 1, perPage: 10, total: 0 }),
        } as Partial<VendorApi>,
      },
      // Root-provided here where the real surface scopes it to `VendorPage`; the
      // shell and every section must see ONE instance either way.
      VendorPortalStore,
    ],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => n.remove());
});

/** Seed the store, then land on `section` (or Overview). */
async function open(
  section = 'overview',
  me: VendorMeResponse = VENDOR_ME_FIXTURE,
): Promise<RouterTestingHarness> {
  const harness = await RouterTestingHarness.create();
  TestBed.inject(VendorPortalStore).seed(me);
  await harness.navigateByUrl(`/vendor/${me.vendor.slug}/${section}`);
  harness.detectChanges();
  await flush();
  harness.detectChanges();
  return harness;
}

/** Navigate an already-open harness. `RouterTestingHarness` allows exactly one
 *  harness per test, so a case that visits two URLs moves this one. */
async function go(harness: RouterTestingHarness, section: string): Promise<void> {
  await harness.navigateByUrl(`/vendor/${SLUG}/${section}`);
  harness.detectChanges();
  await flush();
  harness.detectChanges();
}

const root = (harness: RouterTestingHarness) => harness.fixture.nativeElement as HTMLElement;

/** The product the form is currently editing, read off its read-only identity
 *  block — the only place the product name is rendered now that the card header
 *  is gone. */
const editing = (harness: RouterTestingHarness): string | undefined =>
  root(harness).querySelector('aec-vendor-product-form div.font-display')?.textContent?.trim();

/** A tab by its visible label, in whichever row the shell is showing. */
function navLink(harness: RouterTestingHarness, label: string): HTMLElement {
  const item = [...navItems(harness)].find((el) => tabLabel(el) === label);
  if (!item) throw new Error(`no nav item "${label}"`);
  return item as HTMLElement;
}

const navItems = (harness: RouterTestingHarness) =>
  root(harness).querySelectorAll('aec-vendor-portal-nav a');

/** The shared breadcrumb's trail, as labels (AECI-1809: `aec-breadcrumb`). */
const crumbs = (harness: RouterTestingHarness) => trail(root(harness)).map((item) => item.label);

/** A tab's visible label. The link also holds an aria-hidden weight-600 copy. */
const tabLabel = (el: Element) => el.querySelector('[data-tab-label]')?.textContent?.trim();

const navLabels = (harness: RouterTestingHarness) => [...navItems(harness)].map(tabLabel);

describe('VendorDashboardTabbed — the routed section nav', () => {
  it('lists the nine sections, with Messages, Discussions and Changes between Products and Seats', async () => {
    // AECI-666: Integrations left this row for the product row; Messages took
    // its slot.
    expect(navLabels(await open())).toEqual(NAV_LABELS);
  });

  it('links every link section under the vendor slug, so the URL names the page', async () => {
    const harness = await open();

    expect([...navItems(harness)].map((a) => a.getAttribute('href'))).toEqual(
      [
        'overview',
        'profile',
        'products',
        'messages',
        'threads',
        'history',
        'seats',
        'billing',
        'proposals',
      ].map((p) => `/vendor/${SLUG}/${p}`),
    );
  });

  it('offers Billing and Proposed products to owner seats only (AECI-1390, AECI-1417)', async () => {
    const harness = await open('overview', { ...VENDOR_ME_FIXTURE, seat_owner: false });

    expect(navLabels(harness)).toEqual(
      NAV_LABELS.filter((label) => label !== 'Billing' && label !== 'Proposed products'),
    );
  });

  it('drops Discussions while the threads release switch is off (AECI-1553)', async () => {
    const harness = await open('overview', { ...VENDOR_ME_FIXTURE, threads_enabled: false });

    expect(navLabels(harness)).toEqual(NAV_LABELS.filter((label) => label !== 'Discussions'));
  });

  it('does not render the Integrations section until its route is active', async () => {
    // A section is a lazy route, so the heavier read only happens when a vendor
    // asks for it — the property the `@switch` used to provide. It now lives two
    // levels down, under a product (AECI-666).
    expect(root(await open()).querySelector('aec-vendor-integrations-section')).toBeNull();
  });

  it('renders the section and moves aria-current on navigation', async () => {
    const harness = await open('messages');
    const el = root(harness);

    expect(el.querySelector('aec-vendor-messages-page')).not.toBeNull();
    expect(navLink(harness, 'Messages').getAttribute('aria-current')).toBe('page');
    expect(navLink(harness, 'Vendor Overview').getAttribute('aria-current')).toBeNull();
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('Messages');
  });

  it('reaches the Integrations section under a product, not off the portal row', async () => {
    const harness = await open('products/summit-field-issues/integrations');
    const el = root(harness);

    expect(el.querySelector('aec-vendor-integrations-section')).not.toBeNull();
    // The product row replaced the vendor row (§6.11).
    expect(navLabels(harness)).toEqual([
      'Product Overview',
      'Profile',
      'Categories',
      'Trades',
      'Audiences',
      'Phases',
      'Data',
      'Integrations',
      'Reviews',
    ]);
    expect(navLink(harness, 'Integrations').getAttribute('aria-current')).toBe('page');
  });

  it('marks Products current on the product list', async () => {
    const harness = await open('products');
    expect(navLink(harness, 'Products').getAttribute('aria-current')).toBe('page');

    await go(harness, 'profile');
    expect(navLink(harness, 'Products').getAttribute('aria-current')).toBeNull();
  });

  it('passes the verified flag down rather than gating in the shell', async () => {
    // The stock unverified fixture carries an EMPTY catalog, and Integrations
    // now lives under a product (AECI-666) — so it is given one here. The claim
    // under test is about the read-only copy a vendor without active access sees, not about
    // having no products.
    // Each product carries the vendor's plan, as the server serves it (§13.7).
    const unverifiedWithProduct = withProductPlans({
      ...VENDOR_ME_UNVERIFIED_FIXTURE,
      products: VENDOR_ME_FIXTURE.products,
    });
    const el = root(await open('products/summit-field-issues/integrations', unverifiedWithProduct));

    // The shell stays presentational: the section renders either way and
    // decides for itself what to withhold.
    expect(el.querySelector('aec-vendor-integrations-section')).not.toBeNull();
    // AECI-2038: a Free product can answer, so no read-only note shows.
    expect(el.textContent).not.toContain('Answering is not available');
  });
});

/**
 * AECI-614 / `STAGE_2_PAID_TIERS_SPEC.md` §8 + §4.3 — the surface's half of the
 * invariant. The API half (`GET /api/vendor/me` answers 200 with the downgraded
 * block for a `revoked`/`expired` vendor) is pinned by
 * `apps/api/src/routes/vendor.entitlement.spec.ts`. This is the other end of the
 * same wire: given that payload, the DASHBOARD renders — the whole surface, every
 * section, with a renewal path — rather than degrading into a not-found. A vendor
 * who cannot reach the dashboard can never see the notice this epic exists to
 * show.
 */
describe('VendorDashboardTabbed — the downgraded entitlement (§4.3 / §8)', () => {
  it('renders the FULL dashboard for a revoked vendor, never a dead end', async () => {
    const harness = await open('overview', VENDOR_ME_DOWNGRADED_FIXTURE);
    const el = root(harness);

    // Same shell, same nav, same company name. Nothing is withheld structurally.
    expect(navLabels(harness)).toEqual(NAV_LABELS);
    expect(el.querySelector('h1')?.textContent?.trim()).toBe(
      VENDOR_ME_DOWNGRADED_FIXTURE.vendor.company_name,
    );
    // §5.2 and decision 8: seats and sign-in survive, and the banner says so.
    expect(el.textContent).toContain('Seats and sign-in for you and your colleagues');
  });

  it('heads the page with the plan-ended banner and a path back to Managed (§13.11)', async () => {
    const el = root(await open('overview', VENDOR_ME_DOWNGRADED_FIXTURE));
    const banner = el.querySelector('[data-testid="plan-ended-banner"]');

    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Ending a plan removes nothing you entered');
    // AECI-1408: the fixture is an owner seat, so the path is Billing.
    const cta = banner?.querySelector<HTMLAnchorElement>('[data-testid="plan-ended-get-licenses"]');
    expect(cta?.textContent?.trim()).toBe('Go to Billing');
    expect(cta?.getAttribute('href')).toBe(`/vendor/${SLUG}/billing`);
    expect(banner?.querySelector('a[href="/contact"]')).toBeNull();
    // Not dismissible: it states the current state.
    expect(banner?.querySelector('button')).toBeNull();
    expect(el.querySelector('aec-vendor-checklist')).not.toBeNull();
  });

  it('gives a member seat the contact path, because a member cannot open Billing (AECI-1408)', async () => {
    const el = root(await open('overview', { ...VENDOR_ME_DOWNGRADED_FIXTURE, seat_owner: false }));
    const banner = el.querySelector('[data-testid="plan-ended-banner"]');

    expect(banner?.querySelector('[data-testid="plan-ended-get-licenses"]')).toBeNull();
    expect(banner?.querySelector('a[href="/contact"]')?.textContent?.trim()).toBe(
      'Talk to us about Managed',
    );
  });

  it('keeps company details editable for a revoked vendor, off CAPABILITIES (AECI-1214)', async () => {
    // A lapsed row resolves to the Free plan, and company details are editable
    // on every plan (§13.1 decision 3). `vendor.verified` is false here, so this
    // also proves the gate reads the capability list and not the mirror.
    const el = root(await open('profile', VENDOR_ME_DOWNGRADED_FIXTURE));

    expect(el.textContent).not.toContain('Editing is paused');
    expect(el.querySelector('form button[type="submit"]')).not.toBeNull();
  });

  it('opens the Free product fields and locks the Managed ones for a revoked vendor', async () => {
    const el = root(
      await open('products/summit-model-coordination/profile', VENDOR_ME_DOWNGRADED_FIXTURE),
    );
    const id = VENDOR_ME_FIXTURE.products[0]!.id;
    const field = (key: string) =>
      el.querySelector<HTMLInputElement>(`#vendor-product-${id}-${key}`)!;

    expect(field('description').readOnly).toBe(false);
    expect(field('website').readOnly).toBe(false);
    expect(field('tool-integrations-url').readOnly).toBe(true);
    expect(field('api-docs-url').readOnly).toBe(true);
    expect(el.querySelector('aec-vendor-product-form button[type="submit"]')).not.toBeNull();
  });

  it('leaves the paid vendor forms editable — the launch behaviour is unchanged', async () => {
    const el = root(await open('profile'));

    expect(el.textContent).not.toContain('Editing is paused');
    expect(el.querySelector('form button[type="submit"]')).not.toBeNull();
  });
});

/**
 * AECI-983 — the overview as a landing page (`STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §6.10). The rules themselves are pinned in `vendor-overview-model.spec.ts`;
 * these cases pin what only the routed surface can show: the compact strip, the
 * rows' relative links under `/vendor/:slug`, the live flip, and that the
 * overview adds no live region of its own.
 */
describe('VendorDashboardTabbed — the overview landing page (AECI-983)', () => {
  const rowHrefs = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLAnchorElement>('a[data-item]')].map((a) => [
      a.dataset['item'],
      a.getAttribute('href'),
    ]);

  // AECI-1218 (§6.18, decision 2): no plan card at vendor level. The overview
  // shows the vendor checklist; the full plan panel is on each product's overview.
  it('shows the vendor checklist and no plan card', async () => {
    const harness = await open('overview');
    await flush();
    harness.detectChanges();
    const el = root(harness);

    expect(el.querySelector('[data-testid="plan-summary-line"]')).toBeNull();
    expect(el.querySelector('aec-vendor-plan-panel')).toBeNull();
    expect(el.querySelector('aec-vendor-checklist')?.textContent).toContain(
      'Check your company details',
    );
  });

  it('shows no plan-ended banner to a vendor that never had a plan (status null)', async () => {
    const el = root(await open('overview', VENDOR_ME_FREE_FIXTURE));
    expect(el.querySelector('[data-testid="plan-ended-banner"]')).toBeNull();
  });

  it('shows no plan-ended banner to an active Managed vendor', async () => {
    const el = root(await open('overview'));
    expect(el.querySelector('[data-testid="plan-ended-banner"]')).toBeNull();
  });

  it('shows the plan-ended banner on every section, not only the overview', async () => {
    const el = root(await open('profile', VENDOR_ME_PILOT_ENDED_FIXTURE));
    expect(el.querySelector('[data-testid="plan-ended-banner"]')).not.toBeNull();
  });

  it('links each row to the portal route where the work is done', async () => {
    const el = root(await open('overview'));
    const hrefs = Object.fromEntries(rowHrefs(el));
    const [primary, secondary] = VENDOR_ME_FIXTURE.products;

    // Two open corrections, both to Messages.
    expect(
      Object.entries(hrefs)
        .filter(([k]) => k?.startsWith('correction:'))
        .map(([, h]) => h),
    ).toEqual([`/vendor/${SLUG}/messages`, `/vendor/${SLUG}/messages`]);
    // The second product is missing a website and logo, so it goes to its profile.
    expect(hrefs[`product:${secondary!.id}`]).toBe(
      `/vendor/${SLUG}/products/${secondary!.slug}/profile`,
    );
    expect(hrefs[`product:${primary!.id}`]).toBe(
      `/vendor/${SLUG}/products/${primary!.slug}/profile`,
    );
    // The company profile has no logo.
    expect(hrefs['profile']).toBe(`/vendor/${SLUG}/profile`);
  });

  it('keeps the Free gap rows for a lapsed vendor, beside its open corrections (AECI-1214)', async () => {
    // A lapsed plan lands on Free, which still edits company details and the four
    // listing fields, so nothing is "paused" and the gap rows stay worth doing.
    const el = root(await open('overview', VENDOR_ME_DOWNGRADED_FIXTURE));

    expect(el.textContent).not.toContain('Editing is paused');
    const keys = rowHrefs(el).map(([k]) => k);
    expect(keys.some((k) => k?.startsWith('correction:'))).toBe(true);
    expect(keys.some((k) => k?.startsWith('product:'))).toBe(true);
    expect(keys).toContain('profile');
  });

  it('gives the connector catalogue seat the Free edits, with no paused row (ruling 2026-10-02)', async () => {
    const el = root(await open('overview', VENDOR_ME_CONNECTOR_SEAT_FIXTURE));

    expect(el.textContent).not.toContain('Editing is paused');
    expect(el.textContent).not.toMatch(/stays? with (the AECi team|AEC Integrations|us)\b/);
    expect(el.textContent).not.toContain('back on');
  });

  it('shows no paused row for a never-arranged vendor either', async () => {
    const el = root(await open('overview', VENDOR_ME_UNVERIFIED_FIXTURE));

    expect(el.textContent).not.toContain('Editing is paused');
  });

  it('re-derives the list when the entitlement flips, without a reload (AECI-631)', async () => {
    // A plan this build cannot read holds no capability, so the overview pauses.
    const unknown: VendorMeResponse = {
      ...VENDOR_ME_FIXTURE,
      entitlement: {
        ...VENDOR_ME_FIXTURE.entitlement,
        tier: 'some-future-tier' as VendorMeResponse['entitlement']['tier'],
        capabilities: [],
      },
    };
    const harness = await open('overview', unknown);
    const el = root(harness);
    expect(el.textContent).toContain('Editing is paused');

    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_FIXTURE);
    harness.detectChanges();

    expect(el.textContent).not.toContain('Editing is paused');
    expect(rowHrefs(el).some(([k]) => k === 'profile')).toBe(true);
  });

  it('renders the all-clear state when nothing is outstanding', async () => {
    const complete = {
      ...VENDOR_ME_FIXTURE,
      vendor: { ...VENDOR_ME_FIXTURE.vendor, logo_url: 'https://example.com/logo.png' },
      products: VENDOR_ME_FIXTURE.products.map((p) => ({
        ...p,
        website: 'https://example.com',
        logo_url: 'https://example.com/logo.png',
      })),
      requests: [],
    };
    const el = root(await open('overview', complete));

    expect(el.textContent).toContain('Nothing needs you right now.');
    expect(el.textContent).toContain('Nothing is outstanding.');
    expect(el.querySelectorAll('a[data-item]')).toHaveLength(0);
  });

  it('never claims the all-clear while the data flows read is loading or has failed', async () => {
    const complete = {
      ...VENDOR_ME_FIXTURE,
      vendor: { ...VENDOR_ME_FIXTURE.vendor, logo_url: 'https://example.com/logo.png' },
      products: VENDOR_ME_FIXTURE.products.map((p) => ({
        ...p,
        website: 'https://example.com',
        logo_url: 'https://example.com/logo.png',
      })),
      requests: [],
    };
    const api = TestBed.inject(VendorApi) as unknown as {
      getIntegrations: ReturnType<typeof vi.fn>;
    };
    let reject!: (e: Error) => void;
    api.getIntegrations.mockReturnValueOnce(
      new Promise((_, r) => {
        reject = r;
      }),
    );
    const harness = await open('overview', complete);
    const el = root(harness);

    expect(el.textContent).not.toContain('Nothing needs you right now.');
    expect(el.textContent).toContain('Checking your data flows.');

    reject(new Error('offline'));
    await flush();
    harness.detectChanges();

    expect(el.textContent).not.toContain('Nothing needs you right now.');
    expect(el.textContent).not.toContain('Nothing is outstanding.');
    expect(el.textContent).toContain('this list may be incomplete');
  });

  it('adds no live region of its own, and announces a retry through the shell', async () => {
    const api = TestBed.inject(VendorApi) as unknown as {
      getIntegrations: ReturnType<typeof vi.fn>;
    };
    api.getIntegrations.mockRejectedValueOnce(new Error('offline'));
    const harness = await open('overview');
    const el = root(harness);
    expect(el.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(1);

    expect(el.textContent).toContain('Could not load your data flows.');
    const retry = [...el.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Try again',
    );
    retry!.click();
    await flush();
    harness.detectChanges();

    // trim(): the announcer alternates a no-break-space suffix so repeats re-announce.
    expect(TestBed.inject(VendorPortalAnnouncer).message().trim()).toBe(
      'Your data flows are up to date.',
    );
  });
});

/**
 * AECI-631 / §6.1 — the concierge flip lands without a reload.
 *
 * On the real surface the AECI-629 poll refetches `GET /api/vendor/me` and seeds
 * the store; every `computed` derived from it re-derives and nothing is
 * re-created. `seed()` is exactly that event — anything that latched the
 * entitlement at construction would pass a fresh-render test and fail these.
 */
describe('VendorDashboardTabbed — the listing-hidden banner (AECI-1238)', () => {
  const HIDDEN = {
    at: '2026-11-09T12:00:00.000Z',
    kind: 'lawful_order' as const,
    reason: 'A court order names this listing.',
  };
  const banners = (el: HTMLElement) => el.querySelectorAll('[data-testid="listing-hidden-banner"]');

  it('shows nothing while the company and its products are on the public site', async () => {
    expect(banners(root(await open('overview'))).length).toBe(0);
  });

  it('heads the overview when AECi hid the company', async () => {
    const me = { ...VENDOR_ME_FIXTURE, vendor: { ...VENDOR_ME_FIXTURE.vendor, hidden: HIDDEN } };
    const el = root(await open('overview', me));
    expect(banners(el).length).toBe(1);
    expect(banners(el)[0]!.textContent).toContain('Reason: A court order names this listing.');
  });

  it("heads a hidden product's pages, and not its sibling's", async () => {
    const [primary, secondary] = VENDOR_ME_FIXTURE.products;
    const me = {
      ...VENDOR_ME_FIXTURE,
      products: [{ ...primary!, hidden: HIDDEN }, secondary!],
    };
    const harness = await open(`products/${primary!.slug}/profile`, me);
    expect(banners(root(harness)).length).toBe(1);
    await go(harness, `products/${secondary!.slug}/profile`);
    expect(banners(root(harness)).length).toBe(0);
  });
});

describe('VendorDashboardTabbed — a refetched `me` (§6.1)', () => {
  // The product profile tab, because since AECI-1214 that is where a revoke
  // visibly changes something: company details stay editable on every plan.
  const PRODUCT_PROFILE = 'products/summit-model-coordination/profile';
  const apiDocs = (el: HTMLElement) =>
    el.querySelector<HTMLInputElement>(
      `#vendor-product-${VENDOR_ME_FIXTURE.products[0]!.id}-api-docs-url`,
    )!;

  it('re-derives the product plan gate, so a Managed field unlocks in place', async () => {
    const harness = await open(PRODUCT_PROFILE, VENDOR_ME_DOWNGRADED_FIXTURE);
    const el = root(harness);
    expect(apiDocs(el).readOnly).toBe(true);

    // The operator granted the entitlement while the vendor sat on this section.
    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_FIXTURE);
    harness.detectChanges();

    expect(apiDocs(el).readOnly).toBe(false);
  });

  it('re-derives it in the other direction too, so a revoke locks the Managed fields', async () => {
    const harness = await open(PRODUCT_PROFILE);
    const el = root(harness);
    expect(apiDocs(el).readOnly).toBe(false);

    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_DOWNGRADED_FIXTURE);
    harness.detectChanges();

    expect(apiDocs(el).readOnly).toBe(true);
    // The Free fields stay open, so Save stays.
    expect(el.querySelector('aec-vendor-product-form button[type="submit"]')).not.toBeNull();
  });

  it('drops the plan-ended banner when the plan returns', async () => {
    const harness = await open('overview', VENDOR_ME_DOWNGRADED_FIXTURE);
    const el = root(harness);

    expect(el.querySelector('[data-testid="plan-ended-banner"]')).not.toBeNull();

    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_FIXTURE);
    harness.detectChanges();

    expect(el.querySelector('[data-testid="plan-ended-banner"]')).toBeNull();
  });

  it('opens the Integrations controls, because `verified` is a mirror of the same row', async () => {
    const harness = await open(
      'products/summit-field-issues/integrations',
      VENDOR_ME_DOWNGRADED_FIXTURE,
    );
    const el = root(harness);
    // AECI-2038: Free holds attestation.author, so the downgraded vendor answers too.
    expect(el.textContent).not.toContain('Answering is not available');

    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_FIXTURE);
    harness.detectChanges();

    expect(el.textContent).not.toContain('Answering is not available');
  });

  it('takes the capability list from the payload rather than re-deriving the tier ladder', async () => {
    // A tier this build does not recognise resolves to zero capabilities
    // server-side. A browser that re-implemented the ladder would fail OPEN on
    // exactly that tier; reading the resolved list fails closed with the API.
    const el = root(
      await open('profile', {
        ...VENDOR_ME_FIXTURE,
        entitlement: {
          ...VENDOR_ME_FIXTURE.entitlement,
          tier: 'some-future-tier' as VendorMeResponse['entitlement']['tier'],
          capabilities: [],
        },
      }),
    );

    expect(el.textContent).toContain('This seat cannot edit the company profile');
  });
});

/**
 * Which product the section shows.
 *
 * A vendor with a hundred products cannot find the one they came to edit in a
 * stack of disclosures, so the section renders ONE product and the choice is a
 * URL segment — which is also what makes it a bookmark and a Back step. The
 * CONTROL that changes the choice moved into the portal nav; what stays here is
 * everything that decides which product a given URL resolves to.
 */
describe('VendorProductsPage — which product the URL resolves to', () => {
  it('renders the product list on the bare products path, primary first', async () => {
    const el = root(await open('products'));
    const rows = [...el.querySelectorAll('aec-vendor-product-list-page li a')];

    expect(rows.map((a) => a.getAttribute('href'))).toEqual([
      `/vendor/${SLUG}/products/summit-model-coordination`,
      `/vendor/${SLUG}/products/summit-field-issues`,
    ]);
    expect(el.querySelector('aec-vendor-product-form')).toBeNull();
  });

  it('renders the product the URL names', async () => {
    expect(editing(await open('products/summit-field-issues/profile'))).toBe('Summit Field Issues');
  });

  it('says so rather than silently substituting when the URL names a product the vendor does not own', async () => {
    const el = root(await open('products/someone-elses-product'));

    expect(el.textContent).toContain(
      `The link asks for “someone-elses-product”, which is not one of ${VENDOR_ME_FIXTURE.vendor.company_name}'s products.`,
    );
    expect(el.querySelector('aec-vendor-product-form')).toBeNull();
    expect(el.querySelector('aec-vendor-products-page a')?.getAttribute('href')).toBe(
      `/vendor/${SLUG}/products`,
    );
  });

  it('renders the empty state for a vendor with no products', async () => {
    const none: VendorMeResponse = { ...VENDOR_ME_FIXTURE, products: [] };
    const harness = await open('products', none);

    expect(root(harness).textContent).toContain(
      `${VENDOR_ME_FIXTURE.vendor.company_name} has no products listed yet.`,
    );
  });
});

/**
 * §6.11 — one header that follows the context. A product page used to stack its
 * own heading and a second nav row under the vendor's; now the shell switches.
 */
describe('VendorDashboardTabbed — the context-aware header (§6.11)', () => {
  const company = VENDOR_ME_FIXTURE.vendor.company_name;

  it('shows Vendor › company in vendor context, with the company as the h1', async () => {
    const harness = await open('seats');
    const el = root(harness);

    expect(crumbs(harness)).toEqual(['Vendor portal', company]);
    expect(
      el.querySelector('nav[aria-label="Breadcrumb"] [aria-current="page"]')?.textContent?.trim(),
    ).toBe(company);
    expect(el.querySelector('h1')?.textContent?.trim()).toBe(company);
    expect(navLabels(harness)).toEqual(NAV_LABELS);
    expect(el.textContent).not.toContain('Back to');
  });

  it('switches the breadcrumb, h1 and tab row to an open product', async () => {
    const harness = await open('products/summit-field-issues/categories');
    const el = root(harness);

    expect(crumbs(harness)).toEqual(['Vendor portal', company, 'Products', 'Summit Field Issues']);
    expect(el.querySelector('h1')?.textContent?.trim()).toBe('Summit Field Issues');
    expect(el.querySelectorAll('aec-vendor-portal-nav')).toHaveLength(1);
    expect(el.querySelector('aec-vendor-portal-nav nav')?.getAttribute('aria-label')).toBe(
      'Summit Field Issues sections',
    );
    expect(navLabels(harness)).toEqual([
      'Product Overview',
      'Profile',
      'Categories',
      'Trades',
      'Audiences',
      'Phases',
      'Data',
      'Integrations',
      'Reviews',
    ]);
    // No second heading inside the product page.
    expect(el.querySelector('aec-vendor-products-page > h2')).toBeNull();
  });

  it('links the crumbs and the back link back into the vendor', async () => {
    const harness = await open('products/summit-field-issues/profile');
    const links = [...root(harness).querySelectorAll('header a')].filter(
      (a) => a.closest('aec-view-public-link') === null,
    );

    expect(links.map((a) => [a.textContent?.trim(), a.getAttribute('href')])).toEqual([
      ['Vendor portal', `/vendor/${SLUG}/overview`],
      [company, `/vendor/${SLUG}/overview`],
      ['Products', `/vendor/${SLUG}/products`],
      [`← Back to ${company}`, `/vendor/${SLUG}/overview`],
    ]);
  });

  it('returns to vendor context when the vendor is navigated back to', async () => {
    const harness = await open('products/summit-field-issues/profile');
    await go(harness, 'overview');

    expect(root(harness).querySelector('h1')?.textContent?.trim()).toBe(company);
    expect(navLabels(harness)).toEqual(NAV_LABELS);
  });

  it('follows a product-to-product navigation that reuses the shell', async () => {
    const harness = await open('products/summit-field-issues/profile');
    await go(harness, 'products/summit-model-coordination/profile');

    expect(root(harness).querySelector('h1')?.textContent?.trim()).toBe(
      'Summit Model Coordination',
    );
  });

  it('stays in vendor context for a product the vendor does not own', async () => {
    const harness = await open('products/someone-elses-product');

    expect(root(harness).querySelector('h1')?.textContent?.trim()).toBe(company);
    expect(navLabels(harness)).toEqual(NAV_LABELS);
  });
});

/**
 * AECI-960 / §6.7 — the portal points at what it edits.
 *
 * The portal reads and writes the catalog; before this it linked to none of it,
 * so a vendor saved a profile and had no way to see the result. Two of the three
 * link sites live here (the third is the integration card, covered in
 * `vendor-integrations-section.component.spec.ts`).
 *
 * Every assertion below is about a property that fails SILENTLY. A dropped
 * `target="_blank"` still renders a working link, and it costs the vendor the
 * unsaved form state in the tab they navigated out of. A link nested into the
 * `h1` still renders, and it corrupts the one string that names the page.
 */
describe('VendorDashboardTabbed — links out to the public listing (§6.7)', () => {
  /** The header's one link, beside the h1. Since §6.11 it names the vendor in
   *  vendor context and the product in product context. Scoped to the header,
   *  because integration cards render their own further down. */
  const headerLink = (harness: RouterTestingHarness) =>
    root(harness).querySelector('header aec-view-public-link a') as HTMLAnchorElement | null;
  const vendorLink = headerLink;
  const productLink = headerLink;

  it('links the company name to its public vendor page, in a new tab', async () => {
    const harness = await open('overview');
    const link = vendorLink(harness);

    expect(link?.getAttribute('href')).toBe(`/vendors/${SLUG}`);
    // New tab because the portal holds unsaved form state and has no
    // CanDeactivate guard; noopener because the new context otherwise gets a
    // handle on this one.
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener');
  });

  it('keeps the link OUT of the h1, so the page heading stays the title', async () => {
    const el = root(await open('overview'));

    expect(el.querySelector('h1')?.textContent?.trim()).toBe(VENDOR_ME_FIXTURE.vendor.company_name);
    expect(el.querySelector('h1 a')).toBeNull();
  });

  it('announces the new tab', async () => {
    const el = root(await open('overview'));

    expect(el.querySelector('aec-view-public-link')?.textContent).toContain('(opens in a new tab)');
  });

  it('leaves the once-per-page link unnamed by aria-label, so the visible text is the name', async () => {
    // The uniform name is only safe where the link appears once. The
    // integrations tab is the repeated case and carries a destination-specific
    // name instead; this asserts the two rules did not get swapped.
    expect(vendorLink(await open('overview'))?.hasAttribute('aria-label')).toBe(false);
  });

  it('links the selected product to its public product page', async () => {
    const harness = await open('products/summit-field-issues');
    const link = productLink(harness);

    expect(link?.getAttribute('href')).toBe('/products/summit-field-issues');
    expect(link?.getAttribute('target')).toBe('_blank');
  });

  it('follows the picker, so the link always names the product on screen', async () => {
    const harness = await open('products/summit-field-issues');
    await go(harness, 'products/summit-model-coordination');

    // A stale href here would send the vendor to the page they were NOT editing,
    // which reads as the save having failed.
    expect(productLink(harness)?.getAttribute('href')).toBe('/products/summit-model-coordination');
  });

  it('points the header link at the vendor when the URL names a product the vendor does not own', async () => {
    // The page renders its "Product not found" notice. A product link
    // here would assert a listing the vendor does not have.
    const harness = await open('products/someone-elses-product');

    expect(headerLink(harness)?.getAttribute('href')).toBe(`/vendors/${SLUG}`);
    expect(root(harness).querySelectorAll('header aec-view-public-link')).toHaveLength(1);
  });
});

/**
 * AECI-631 / §6.3 — the a11y contract. ONE polite live region, in the shell.
 *
 * Two regions on one page make announcements race and duplicate: the screen
 * reader gets two competing queued utterances for one event and the vendor hears
 * the wrong one, or both. The count assertions are the guard against a future
 * section quietly adding its own.
 */
describe('VendorDashboardTabbed — the one live region (§6.3)', () => {
  const liveRegions = (harness: RouterTestingHarness) =>
    root(harness).querySelectorAll('[role="status"], [role="alert"], [aria-live]');

  it('renders exactly one, and it is polite, sr-only and initially silent', async () => {
    const regions = liveRegions(await open());

    expect(regions).toHaveLength(1);
    expect(regions[0].getAttribute('role')).toBe('status');
    // `role="status"` is implicitly polite. An explicit `assertive` anywhere on
    // this surface would make a background revalidation an interruption.
    expect(regions[0].getAttribute('aria-live')).not.toBe('assertive');
    expect(regions[0].classList.contains('sr-only')).toBe(true);
    expect(regions[0].textContent?.trim()).toBe('');
  });

  it('stays at exactly one with the Integrations section open', async () => {
    // The section's loading/failure paragraphs and the card's pivot notice are
    // deliberately not live regions.
    expect(liveRegions(await open('products/summit-field-issues/integrations'))).toHaveLength(1);
  });

  it('survives a section change — the region is in the shell, not in a section', async () => {
    const harness = await open('overview');
    const before = liveRegions(harness)[0];

    await harness.navigateByUrl(`/vendor/${SLUG}/seats`);
    harness.detectChanges();
    await flush();
    harness.detectChanges();

    const after = liveRegions(harness);
    expect(after).toHaveLength(1);
    // The SAME node: a region that was destroyed and re-created mid-announcement
    // would have nothing to say.
    expect(after[0]).toBe(before);
  });

  it('carries whatever the portal announces', async () => {
    const harness = await open();
    TestBed.inject(VendorPortalAnnouncer).announce('RFIs · position saved.');
    harness.detectChanges();

    expect(liveRegions(harness)[0].textContent).toContain('position saved');
  });

  it('re-announces an identical message, so a repeated action is never silent', async () => {
    const harness = await open();
    const announcer = TestBed.inject(VendorPortalAnnouncer);

    announcer.announce('Position withdrawn.');
    harness.detectChanges();
    const first = liveRegions(harness)[0].textContent ?? '';

    announcer.announce('Position withdrawn.');
    harness.detectChanges();
    const second = liveRegions(harness)[0].textContent ?? '';

    // Same sentence, different text node: a live region announces on change.
    expect(second.trim()).toContain('Position withdrawn.');
    expect(second).not.toBe(first);
  });

  it('never steals focus when something is announced', async () => {
    const harness = await open();
    const link = navLink(harness, 'Products');
    link.focus();

    TestBed.inject(VendorPortalAnnouncer).announce('Notifications updated.');
    harness.detectChanges();

    // A poll landing mid-interaction must not move the caret off the control the
    // vendor is operating.
    expect(document.activeElement).toBe(link);
  });
});

describe('VendorDashboardTabbed — the connector catalogue seat (AECI-1083)', () => {
  const SEAT = VENDOR_ME_CONNECTOR_SEAT_FIXTURE;
  const seatSlug = SEAT.vendor.slug;

  it('adds a Catalog tab to a connector product’s row, last', async () => {
    const harness = await RouterTestingHarness.create();
    TestBed.inject(VendorPortalStore).seed(SEAT);
    await harness.navigateByUrl(`/vendor/${seatSlug}/products/agave/profile`);
    harness.detectChanges();
    await flush();
    harness.detectChanges();

    expect(navLabels(harness)).toEqual([
      'Product Overview',
      'Profile',
      'Categories',
      'Trades',
      'Audiences',
      'Phases',
      'Integrations',
      'Reviews',
      'Catalog',
    ]);
    expect(navLink(harness, 'Catalog').getAttribute('href')).toBe(
      `/vendor/${seatSlug}/products/agave/catalogue`,
    );
  });

  it('never shows the Catalog tab on an application product', async () => {
    const harness = await open('products/summit-field-issues/profile');
    expect(navLabels(harness)).not.toContain('Catalog');
  });

  it('renders the catalogue on the tab', async () => {
    const harness = await RouterTestingHarness.create();
    TestBed.inject(VendorPortalStore).seed(SEAT);
    await harness.navigateByUrl(`/vendor/${seatSlug}/products/agave/catalogue`);
    harness.detectChanges();
    await flush();
    harness.detectChanges();
    await flush();
    harness.detectChanges();

    expect(navLink(harness, 'Catalog').getAttribute('aria-current')).toBe('page');
    expect(root(harness).querySelector('aec-vendor-connector-catalogue')).not.toBeNull();
  });

  it('says a typed catalogue URL on an application product has no catalogue', async () => {
    const harness = await open('products/summit-field-issues/catalogue');
    expect(root(harness).querySelector('[data-catalogue-not-connector]')?.textContent).toContain(
      'Only connector products have a catalog.',
    );
    expect(root(harness).querySelector('aec-vendor-connector-catalogue')).toBeNull();
  });

  /** The seat's one product with its kind and catalogue maintainer replaced (AECI-2206). */
  async function openAs(
    path: string,
    kind: 'integration_platform' | 'sync_service' | null,
    managedBy: 'review' | 'vendor' | null,
  ): Promise<RouterTestingHarness> {
    const harness = await RouterTestingHarness.create();
    TestBed.inject(VendorPortalStore).seed({
      ...SEAT,
      products: SEAT.products.map((p) => ({
        ...p,
        connector_kind: kind,
        has_connector_catalog: managedBy !== null,
        connector_catalog_managed_by: managedBy,
      })),
    });
    await harness.navigateByUrl(`/vendor/${seatSlug}/${path}`);
    harness.detectChanges();
    await flush();
    harness.detectChanges();
    return harness;
  }

  const KINDS = ['integration_platform', 'sync_service', null] as const;

  // AECI-2206 (ruling, Chris, 2026-11-26): the tab waits for the handover.
  it.each(KINDS)('shows the Catalog tab on a %s connector the vendor maintains', async (kind) => {
    const harness = await openAs('products/agave/profile', kind, 'vendor');
    expect(navLabels(harness)).toContain('Catalog');
  });

  it.each(KINDS)(
    'hides the Catalog tab on a %s connector whose catalogue AECi maintains, and a typed URL shows the notice',
    async (kind) => {
      const harness = await openAs('products/agave/catalogue', kind, 'review');
      expect(navLabels(harness)).not.toContain('Catalog');
      const notice = root(harness).querySelector('[data-catalogue-hidden="aeci-managed"]');
      expect(notice?.textContent).toContain('We maintain the catalog for Agave for now');
      expect(notice?.querySelector('a')?.getAttribute('href')).toBe(
        `/vendor/${seatSlug}/products/agave/integrations`,
      );
      // Never the read-only catalogue, and never a 404.
      expect(root(harness).querySelector('aec-vendor-connector-catalogue')).toBeNull();
      expect(TestBed.inject(VendorApi).getConnectorCatalog).not.toHaveBeenCalled();
    },
  );

  it('hides the Catalog tab on a Sync Service with no catalogue, and explains a typed URL (AECI-2045)', async () => {
    const harness = await openAs('products/agave/catalogue', 'sync_service', null);
    expect(navLabels(harness)).not.toContain('Catalog');
    const notice = root(harness).querySelector('[data-catalogue-sync-service]');
    expect(notice?.textContent).toContain('Agave is a Sync Service, so it has no catalog.');
    expect(notice?.querySelector('a')?.getAttribute('href')).toBe(
      `/vendor/${seatSlug}/products/agave/integrations`,
    );
    expect(root(harness).querySelector('aec-vendor-connector-catalogue')).toBeNull();
  });

  it.each(['integration_platform', null] as const)(
    'hides the Catalog tab on a %s connector with no catalogue, and explains a typed URL',
    async (kind) => {
      const harness = await openAs('products/agave/catalogue', kind, null);
      expect(navLabels(harness)).not.toContain('Catalog');
      const notice = root(harness).querySelector('[data-catalogue-hidden="none"]');
      expect(notice?.textContent).toContain('We do not hold a catalog for Agave.');
      expect(notice?.querySelector('a')?.getAttribute('href')).toBe(
        `/vendor/${seatSlug}/products/agave/integrations`,
      );
      expect(root(harness).querySelector('aec-vendor-connector-catalogue')).toBeNull();
    },
  );

  it('shows no overview catalog link while AECi maintains the catalogue', async () => {
    const harness = await openAs('overview', 'integration_platform', 'review');
    expect(root(harness).querySelector('[data-catalogue-link]')).toBeNull();
  });

  it('links the overview’s catalogue panel to the tab, as a plain link and not a call to action', async () => {
    const harness = await RouterTestingHarness.create();
    TestBed.inject(VendorPortalStore).seed(SEAT);
    await harness.navigateByUrl(`/vendor/${seatSlug}/overview`);
    harness.detectChanges();
    await flush();
    harness.detectChanges();

    const link = root(harness).querySelector('[data-catalogue-link]');
    expect(link?.textContent?.trim()).toBe('Open the Agave catalog');
    expect(link?.getAttribute('href')).toBe(`/vendor/${seatSlug}/products/agave/catalogue`);
  });
});

describe('VendorDashboardTabbed — the Reviews tab (AECI-1179)', () => {
  beforeEach(() => {
    const api = TestBed.inject(VendorApi) as unknown as { listReviews: ReturnType<typeof vi.fn> };
    api.listReviews.mockImplementation((f: { productId?: string; replyStatus?: string | null }) => {
      const data = VENDOR_REVIEWS_FIXTURE.filter(
        (i) =>
          (!f.productId || i.product.id === f.productId) &&
          (!f.replyStatus || (i.response?.status ?? 'none') === f.replyStatus),
      );
      return Promise.resolve({ data, page: 1, perPage: 10, total: data.length });
    });
  });

  it('routes a product Reviews tab to the reviews list for that product', async () => {
    const harness = await open('products/summit-model-coordination/reviews');
    await flush();
    harness.detectChanges();
    await flush();
    harness.detectChanges();
    const el = root(harness);
    expect(el.querySelector('aec-vendor-reviews-list')).not.toBeNull();
    expect(navLink(harness, 'Reviews').getAttribute('aria-current')).toBe('page');
    expect(el.querySelectorAll('[data-review]').length).toBeGreaterThan(0);
  });

  it('lists unanswered reviews per product on the overview', async () => {
    const harness = await open();
    await flush();
    harness.detectChanges();
    await flush();
    harness.detectChanges();
    const text = root(harness).textContent ?? '';
    expect(text).toContain('2 reviews of Summit Field Issues have no reply from you');
    expect(text).toContain('A review of Summit Model Coordination has no reply from you');
  });

  // AECI-1590: every claimed plan can reply, so a Free vendor's overview reads the
  // unanswered count for every product it owns, not only the Managed ones.
  it('reads the unanswered count for every product of a Free vendor', async () => {
    const api = TestBed.inject(VendorApi) as unknown as { listReviews: ReturnType<typeof vi.fn> };
    const harness = await open('overview', VENDOR_ME_FREE_FIXTURE);
    await flush();
    harness.detectChanges();
    const read = api.listReviews.mock.calls.map(
      ([f]) => (f as { productId?: string; replyStatus?: string }).productId,
    );
    expect(VENDOR_ME_FREE_FIXTURE.products.length).toBeGreaterThan(0);
    for (const product of VENDOR_ME_FREE_FIXTURE.products) {
      expect(read).toContain(product.id);
    }
  });
});

/**
 * AECI-1408 (`VENDOR_SIGNUP_PROCESS.md` §3 step 10, `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §6.18): one product's license ended while the vendor keeps Managed elsewhere.
 * The product-ended banner heads every tab of THAT product, "Go to Billing" goes
 * to Billing for an owner only, and the vendor-wide banner wins when it shows.
 */
describe('VendorDashboardTabbed — the product-ended banner (AECI-1408)', () => {
  const ENDED = VENDOR_ME_PRODUCT_ENDED_FIXTURE.products[1]!;
  const LIVE = VENDOR_ME_PRODUCT_ENDED_FIXTURE.products[0]!;
  const banner = (harness: RouterTestingHarness) =>
    root(harness).querySelector('[data-testid="product-ended-banner"]');

  it('heads every tab of the ended product, with "Go to Billing" to Billing for an owner', async () => {
    const harness = await open(`products/${ENDED.slug}/overview`, VENDOR_ME_PRODUCT_ENDED_FIXTURE);
    expect(banner(harness)?.textContent).toContain('Managed ended for this product');
    const cta = banner(harness)?.querySelector<HTMLAnchorElement>(
      '[data-testid="product-ended-get-licenses"]',
    );
    expect(cta?.getAttribute('href')).toBe(`/vendor/${SLUG}/billing`);

    await go(harness, `products/${ENDED.slug}/profile`);
    expect(banner(harness)).not.toBeNull();
  });

  it('the plan panel sends an owner to the same Billing tab', async () => {
    const harness = await open(`products/${ENDED.slug}/overview`, VENDOR_ME_PRODUCT_ENDED_FIXTURE);
    const cta = root(harness).querySelector<HTMLAnchorElement>('[data-testid="plan-get-licenses"]');
    expect(cta?.getAttribute('href')).toBe(`/vendor/${SLUG}/billing`);
  });

  it('shows a member the banner with no button, and the panel keeps the contact path', async () => {
    const harness = await open(`products/${ENDED.slug}/overview`, {
      ...VENDOR_ME_PRODUCT_ENDED_FIXTURE,
      seat_owner: false,
    });
    expect(banner(harness)).not.toBeNull();
    expect(banner(harness)?.querySelector('a')).toBeNull();
    expect(root(harness).querySelector('[data-testid="plan-get-licenses"]')).toBeNull();
    expect(
      root(harness).querySelector('aec-vendor-plan-panel a[href="/contact"]')?.textContent?.trim(),
    ).toBe('Ask about Managed for this product');
  });

  it('stays off a product whose license is still live, and off vendor pages', async () => {
    const harness = await open(`products/${LIVE.slug}/overview`, VENDOR_ME_PRODUCT_ENDED_FIXTURE);
    expect(banner(harness)).toBeNull();
    await go(harness, 'overview');
    expect(banner(harness)).toBeNull();
  });

  it('gives way to the vendor-wide banner: a vendor never sees two', async () => {
    const harness = await open(
      `products/${VENDOR_ME_PILOT_ENDED_FIXTURE.products[0]!.slug}/overview`,
      VENDOR_ME_PILOT_ENDED_FIXTURE,
    );
    expect(root(harness).querySelector('[data-testid="plan-ended-banner"]')).not.toBeNull();
    expect(banner(harness)).toBeNull();
  });
});

describe('VendorDashboardTabbed — tab counts (AECI-1952)', () => {
  const NEEDS: VendorNeedsResponse = {
    unread_threads: 3,
    reports_to_answer: 1,
    removals_to_object: 2,
    seat_claims: 1,
    license_grants: 1,
    proposals: 2,
    replies_not_published: [],
  };

  /** The count drawn on each tab of the vendor row, by its plain label. */
  const tabCounts = (harness: RouterTestingHarness) =>
    Object.fromEntries(
      [...navItems(harness)].map((el) => [
        el.querySelector('[data-tab-label]')?.firstChild?.textContent?.trim(),
        el.querySelector('[data-tab-label] [data-tab-count]')?.textContent?.trim() ?? null,
      ]),
    );

  /** The "Needs you now" rows, as the tab each one links to. */
  const nowTabs = (harness: RouterTestingHarness) =>
    [
      ...root(harness).querySelectorAll('[data-testid="needs-card"] > div:first-child [data-item]'),
    ].map((a) => new URL(a.getAttribute('href')!, 'https://x.test').pathname.split('/')[3]);

  beforeEach(() => {
    (TestBed.inject(VendorApi) as unknown as Record<string, unknown>)['getNeeds'] = vi
      .fn()
      .mockResolvedValue(NEEDS);
    (TestBed.inject(VendorApi) as unknown as Record<string, unknown>)['getContests'] = vi
      .fn()
      .mockResolvedValue({ submitted: [], received: [] });
  });

  it('counts each tab from the "Needs you now" list, on every page', async () => {
    const harness = await open('overview');

    expect(tabCounts(harness)).toEqual({
      'Vendor Overview': null,
      Profile: null,
      Products: null,
      // Reports only: removals are "Worth doing" and add no count.
      Messages: '1',
      Discussions: '3',
      Changes: null,
      Seats: '1',
      Billing: '1',
      'Proposed products': '2',
    });
    // The list behind the counts links to the same tabs.
    expect(nowTabs(harness).sort()).toEqual(
      ['billing', 'messages', 'proposals', 'seats', 'threads'].sort(),
    );

    // The counts stay on a page that is not the Overview.
    await go(harness, 'profile');
    expect(tabCounts(harness)['Discussions']).toBe('3');
  });

  it('never counts owner-only work on a member seat', async () => {
    const harness = await open('overview', { ...VENDOR_ME_FIXTURE, seat_owner: false });
    const counts = tabCounts(harness);

    expect(counts['Messages']).toBe('1');
    expect(counts['Discussions']).toBe('3');
    expect(counts['Seats'] ?? null).toBeNull();
    expect(counts['Billing'] ?? null).toBeNull();
    expect(counts['Proposed products'] ?? null).toBeNull();
  });

  it('drops the Discussions count while the threads release switch is off', async () => {
    const harness = await open('overview', { ...VENDOR_ME_FIXTURE, threads_enabled: false });

    expect(tabCounts(harness)['Discussions']).toBeUndefined();
    expect(nowTabs(harness)).not.toContain('threads');
  });
});
