import { provideHttpClient, withXhr } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, RouterOutlet, provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it } from 'vitest';

import type { ProductsListResponse } from '@aeci/shared';

import { settle, sortControl } from '../core/testing/index-page.harness';

import { TaxonomyBrowsePage } from './taxonomy-browse';
import { trail } from '../shared/breadcrumb/breadcrumb-trail.harness';

/**
 * AECI-657 — the taxonomy browse page had NO component spec, which is part of
 * how it went four issues without noticing it was missing the toolbar
 * `STAGE_1_SPEC.md` §4.5 asks for. These cases pin the toolbar contract: both
 * views render, `?sort=` and `?view=` are URL-owned, and the featured lead stays
 * gated to the truthful case.
 *
 * The page reads its `kind` and `term` from resolved route `data`, so it must be
 * instantiated BY THE ROUTER through a `<router-outlet>` — a directly-created
 * component gets the root `ActivatedRoute`, whose `data` is empty, and the page
 * silently renders its 404 branch. The route carries static `data` rather than
 * running the real resolver, which `taxonomy-browse.resolver.component.spec.ts`
 * covers separately.
 */
@Component({ imports: [RouterOutlet], template: `<router-outlet />` })
class OutletHost {}
const TERM = {
  id: '00000000-0000-4000-8000-000000030001',
  slug: 'project-management',
  name: 'Project Management',
  description: 'Tools that run the job.',
  product_count: 2,
};

const fixtureResponse: ProductsListResponse = {
  data: [
    {
      id: '00000000-0000-4000-8000-000000020001',
      slug: 'procore',
      name: 'Procore',
      logo_url: null,
      product_role: 'application',
      connector_kind: null,
      vendor: {
        id: '00000000-0000-4000-8000-000000010001',
        name: 'Procore Technologies',
        slug: 'procore',
        logo_url: null,
      },
      integration_count: 12,
      review_count: 3,
      rating_overall_avg: 4.5,
      rating_onboarding_avg: 4.2,
      created_at: '2024-03-01T00:00:00.000Z',
      updated_at: '2024-06-15T00:00:00.000Z',
    },
  ],
  page: 1,
  perPage: 24,
  total: 1,
};

const el = (fixture: ComponentFixture<OutletHost>) => fixture.nativeElement as HTMLElement;

/** The toolbar's own view buttons. Scoped, because the facet sidebar renders
 *  buttons of its own ("Filters" disclosure, "Clear filters") into the page. */
const viewButtons = (fixture: ComponentFixture<OutletHost>) =>
  [
    ...el(fixture).querySelectorAll('aec-listing-toolbar button[aria-pressed]'),
  ] as HTMLButtonElement[];

/** Drain the facet sidebar's scoped-count request so `verify()` stays clean. */
function drainFacets(httpMock: HttpTestingController): void {
  for (const req of httpMock.match((r) => r.url === '/api/products/facets')) {
    req.flush({ categories: [], audiences: [], phases: [], trades: [] });
  }
}

describe('TaxonomyBrowsePage — listing toolbar (AECI-657)', () => {
  let httpMock: HttpTestingController;
  let router: Router;

  beforeEach(() => {
    // The toggle now REMEMBERS the choice in `aeci_listing_view` (AECI-988), and
    // jsdom's `document.cookie` survives every case in this file — so without
    // this reset the toolbar-click case below would silently set the default for
    // the cases after it.
    document.cookie = 'aeci_listing_view=; path=/; max-age=0';
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withXhr()),
        provideHttpClientTesting(),
        provideRouter([
          {
            path: 'categories/:slug',
            component: TaxonomyBrowsePage,
            data: { kind: 'category', term: TERM },
          },
        ]),
      ],
    });
    httpMock = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  /** Navigate, render through the outlet, and flush the products request. */
  async function render(url: string): Promise<ComponentFixture<OutletHost>> {
    const fixture = TestBed.createComponent(OutletHost);
    await router.navigateByUrl(url);
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    for (const req of httpMock.match((r) => r.url === '/api/products')) {
      req.flush(fixtureResponse);
    }
    await settle();
    fixture.detectChanges();
    return fixture;
  }

  it('renders the sort control the page previously lacked entirely', async () => {
    const fixture = await render('/categories/project-management');
    expect(
      el(fixture).querySelector('aec-listing-sort-select button[role="combobox"]'),
    ).not.toBeNull();
    expect(sortControl(fixture).value()).toBe('created');
    drainFacets(httpMock);
  });

  it('defaults to the card grid, matching /products', async () => {
    const fixture = await render('/categories/project-management');
    expect(el(fixture).querySelector('aec-product-card-grid')).not.toBeNull();
    expect(el(fixture).querySelector('table')).toBeNull();
    drainFacets(httpMock);
  });

  it('renders the table — unchanged — under ?view=table', async () => {
    const fixture = await render('/categories/project-management?view=table');
    expect(el(fixture).querySelector('table')).not.toBeNull();
    expect(el(fixture).querySelector('aec-product-card-grid')).toBeNull();
    // The row component is still ProductCard, so the table view is byte-for-byte
    // the pre-AECI-657 rendering.
    expect(el(fixture).querySelector('tr[aec-product-card]')).not.toBeNull();
    drainFacets(httpMock);
  });

  it('sends ?sort= from the URL to the API, including the keys it used to reject', async () => {
    const fixture = TestBed.createComponent(OutletHost);
    await router.navigateByUrl('/categories/project-management?sort=reviews');
    fixture.detectChanges();
    await settle();

    const req = httpMock.expectOne(
      (r) => r.url === '/api/products' && r.params.get('sort') === 'reviews',
    );
    // The page's own dimension rides baseParams, never the URL.
    // AECI-1508 — by slug, so the SSR resolver can prefetch it without the term id.
    expect(req.request.params.get('category_slug')).toBe(TERM.slug);
    expect(req.request.params.has('category_id')).toBe(false);
    expect(req.request.params.has('category')).toBe(false);
    req.flush(fixtureResponse);
    await settle();

    fixture.detectChanges();
    expect(sortControl(fixture).value()).toBe('reviews');
    drainFacets(httpMock);
  });

  // AECI-636 PR-B retired "Most integrations". An old link or crawled URL that
  // still carries it must render the default sort, never an error state.
  it('falls back to the default sort on the retired ?sort=integrations', async () => {
    const fixture = TestBed.createComponent(OutletHost);
    await router.navigateByUrl('/categories/project-management?sort=integrations');
    fixture.detectChanges();
    await settle();

    httpMock
      .expectOne((r) => r.url === '/api/products' && r.params.get('sort') === 'created')
      .flush(fixtureResponse);
    httpMock.expectNone(
      (r) => r.url === '/api/products' && r.params.get('sort') === 'integrations',
    );
    await settle();

    fixture.detectChanges();
    expect(sortControl(fixture).value()).toBe('created');
    expect(el(fixture).querySelector('aec-product-card-grid')).not.toBeNull();
    drainFacets(httpMock);
  });

  it('falls back to the default sort on an unknown key', async () => {
    const fixture = TestBed.createComponent(OutletHost);
    await router.navigateByUrl('/categories/project-management?sort=banana');
    fixture.detectChanges();
    await settle();

    httpMock
      .expectOne((r) => r.url === '/api/products' && r.params.get('sort') === 'created')
      .flush(fixtureResponse);
    await settle();
    drainFacets(httpMock);
  });

  it('writes the chosen view to ?view= so it survives a reload and a share', async () => {
    const fixture = await render('/categories/project-management');
    viewButtons(fixture)[1]!.click();
    await settle();
    expect(router.url).toContain('view=table');
    drainFacets(httpMock);
  });

  it('keeps ?view= and the facet filters on the URL together', async () => {
    const fixture = await render(`/categories/project-management?audience=${TERM.id}`);
    viewButtons(fixture)[1]!.click();
    await settle();
    expect(router.url).toContain('view=table');
    expect(router.url).toContain('audience=');
    drainFacets(httpMock);
  });

  it('suppresses the featured "Recently added" lead when the sort is not newest', async () => {
    const fixture = await render('/categories/project-management?sort=name');
    const grid = el(fixture).querySelector('aec-product-card-grid');
    expect(grid).not.toBeNull();
    // `featuredLead` false ⇒ no warm featured band, so the eyebrow never claims
    // "Recently added" over an alphabetical list.
    expect(el(fixture).textContent).not.toContain('Recently added');
    drainFacets(httpMock);
  });
});

describe('TaxonomyBrowsePage breadcrumb (AECI-1777)', () => {
  beforeEach(() => {
    document.cookie = 'aeci_listing_view=; path=/; max-age=0';
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withXhr()),
        provideHttpClientTesting(),
        provideRouter([
          {
            path: 'categories/:slug',
            component: TaxonomyBrowsePage,
            data: { kind: 'category', term: TERM },
          },
        ]),
      ],
    });
  });

  it('reads Home, the facet index as a link, then the term as the current page', async () => {
    const router = TestBed.inject(Router);
    const fixture = TestBed.createComponent(OutletHost);
    await router.navigateByUrl('/categories/project-management');
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    expect(trail(el(fixture))).toEqual([
      { label: 'Home', href: '/', current: false },
      { label: 'Categories', href: '/categories', current: false },
      { label: 'Project Management', href: null, current: true },
    ]);
  });
});

describe('TaxonomyBrowsePage — page header and empty term (AECI-1794)', () => {
  function setup(term: typeof TERM): void {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withXhr()),
        provideHttpClientTesting(),
        provideRouter([
          {
            path: 'categories/:slug',
            component: TaxonomyBrowsePage,
            data: { kind: 'category', term },
          },
        ]),
      ],
    });
  }

  async function open(): Promise<ComponentFixture<OutletHost>> {
    const fixture = TestBed.createComponent(OutletHost);
    await TestBed.inject(Router).navigateByUrl('/categories/project-management');
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    return fixture;
  }

  it('sets the h1, the description as the lede and the count line in the header roles', async () => {
    setup(TERM);
    const fixture = await open();
    const header = el(fixture).querySelector('[slot="header"]')!;
    const h1 = header.querySelector('h1')!;
    expect(h1.textContent?.trim()).toBe('Project Management');
    expect([...h1.classList].filter((c) => /^(md:)?text-/.test(c))).toEqual([]);
    const [lede, count] = [...header.querySelectorAll(':scope > p')];
    expect(lede?.textContent?.trim()).toBe('Tools that run the job.');
    expect(lede?.classList.contains('text-t-20')).toBe(true);
    expect(count?.textContent?.trim()).toBe('2 products');
    TestBed.inject(HttpTestingController).match(() => true);
  });

  it('shows an empty term with the same words, the link to /products, and no filter rail', async () => {
    setup({ ...TERM, name: 'Robotics', product_count: 0 });
    const fixture = await open();
    const root = el(fixture);
    const empty = root.querySelector('aec-empty-state')!;
    const [head, body] = [...empty.querySelectorAll('p')];
    expect(head?.textContent?.trim()).toBe('No products are tagged Robotics yet.');
    expect(head?.classList.contains('font-semibold')).toBe(true);
    expect(body?.textContent?.trim()).toBe('As the catalog grows, this page fills in on its own.');
    const link = empty.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/products');
    expect(link.textContent?.trim()).toBe('Browse all products');
    // The standalone link role: a 44px target.
    expect(link.classList.contains('min-h-11')).toBe(true);
    expect(root.querySelector('aec-facet-sidebar')).toBeNull();
    // The grid controller still asks for page 1. Drain it.
    TestBed.inject(HttpTestingController).match(() => true);
  });
});
