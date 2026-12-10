/**
 * AECI-2219: "Works with my stack" and the match count on a browse page
 * (`docs/MY_STACK_SPEC.md` §13), mounted on the real `/products` page with the
 * real `MyStackStore`, `StackBrowseFilter`, controller and sidebar. Only the HTTP
 * layer, the session check and analytics are stand-ins.
 *
 * The four states the issue names: hidden (signed out, or the switch off), an empty
 * stack, the whole stack, and one group. Every state also pins what analytics get:
 * on/off, whole stack or one group, and counts. Never an id or a label (§4.4, §5).
 */
import { provideHttpClient, withXhr } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  MyStackResponse,
  ProductListItem,
  ProductsListResponse,
  StackMatchesResponse,
} from '@aeci/shared';

import { Analytics } from '../../analytics/analytics';
import { AuthService } from '../../auth/auth.service';
import { settle } from '../../core/testing/index-page.harness';
import { ProductsIndex } from '../../products/products-index';
import { StackBrowseFilter } from './stack-browse-filter';
import { MY_STACK_ON } from './my-stack-flag';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const S1 = u(1); // in group G1
const S2 = u(2); // in group G2
const P_A = u(11);
const P_B = u(12);
const G1 = u(31);
const G2 = u(32);
const LABEL_1 = 'Preconstruction';
const LABEL_2 = 'Field tools';

function row(id: string, slug: string, name: string): ProductListItem {
  return {
    id,
    slug,
    name,
    logo_url: null,
    product_role: 'application',
    connector_kind: null,
    vendor: null,
    integration_count: 3,
    review_count: 0,
    rating_overall_avg: null,
    rating_onboarding_avg: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

const LIST: ProductsListResponse = {
  data: [row(P_A, 'alpha', 'Alpha'), row(P_B, 'bravo', 'Bravo')],
  page: 1,
  perPage: 24,
  total: 2,
};

const FACETS = { categories: [], audiences: [], phases: [], trades: [], connector_kinds: [] };

function stack(items: MyStackResponse['items'] = STACK_ITEMS): MyStackResponse {
  return {
    items,
    groups: [
      { id: G1, label: LABEL_1, position: 0 },
      { id: G2, label: LABEL_2, position: 1 },
    ],
    settings: { excluded_from_totals: false, notice_seen_at: '2026-12-01T00:00:00.000Z' },
    limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
  };
}

const STACK_ITEMS: MyStackResponse['items'] = [
  {
    id: 'i1',
    group_id: G1,
    added_at: '2026-12-01T00:00:00.000Z',
    product: { id: S1, name: 'Stack One', slug: 'stack-one', logo_url: null, listed: true },
  },
  {
    id: 'i2',
    group_id: G2,
    added_at: '2026-12-01T00:00:00.000Z',
    product: { id: S2, name: 'Stack Two', slug: 'stack-two', logo_url: null, listed: true },
  },
];

// Alpha integrates with both stack products. Bravo with S2 only.
const MATCHES: StackMatchesResponse = {
  data: [
    {
      product_id: P_A,
      matches: [
        { product: { id: S1, name: 'Stack One', slug: 'stack-one' }, agreement: 'confirmed' },
        { product: { id: S2, name: 'Stack Two', slug: 'stack-two' }, agreement: null },
      ],
    },
    {
      product_id: P_B,
      matches: [
        { product: { id: S2, name: 'Stack Two', slug: 'stack-two' }, agreement: 'single_source' },
      ],
    },
  ],
};

interface Setup {
  fixture: ComponentFixture<ProductsIndex>;
  http: HttpTestingController;
  analytics: { stackFilterChanged: ReturnType<typeof vi.fn> };
  root: HTMLElement;
}

async function mount(
  opts: { signedIn?: boolean; stack?: MyStackResponse | 'off' } = {},
): Promise<Setup> {
  const analytics = { stackFilterChanged: vi.fn(), stackItemAdded: vi.fn() };
  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(withXhr()),
      provideHttpClientTesting(),
      // AECI-2474: the tier switch on, as on local dev and staging.
      { provide: MY_STACK_ON, useValue: true },
      provideRouter([{ path: 'products', component: ProductsIndex }]),
      {
        provide: AuthService,
        useValue: {
          isConfigured: () => true,
          isSignedIn: () => Promise.resolve(opts.signedIn ?? true),
          // Read by the header's `SessionStatus`, which the page does not mount here.
          hasSessionCookie: () => opts.signedIn ?? true,
          sessionSnapshot: () => Promise.reject(new Error('not used')),
        },
      },
      { provide: Analytics, useValue: analytics },
    ],
  });
  const http = TestBed.inject(HttpTestingController);
  await TestBed.inject(Router).navigateByUrl('/products');
  const fixture = TestBed.createComponent(ProductsIndex);
  fixture.detectChanges();

  // The server-rendered list: the public endpoint, whoever is reading.
  http.expectOne((r) => r.url === '/api/products').flush(LIST);
  drain(http, '/api/products/facets', FACETS);

  // After hydration: find the reader, then read their list.
  const reconciled = TestBed.inject(StackBrowseFilter).reconcile();
  await settle();
  if (opts.signedIn ?? true) {
    const read = http.expectOne('/api/account/stack');
    if (opts.stack === 'off') {
      read.flush(
        { error: { code: 'NOT_FOUND', message: 'Not found' } },
        { status: 404, statusText: 'Not Found' },
      );
    } else {
      read.flush(opts.stack ?? stack());
    }
  } else {
    http.expectNone('/api/account/stack');
  }
  await reconciled;
  await settle();
  fixture.detectChanges();
  await settle();
  fixture.detectChanges();
  return { fixture, http, analytics, root: fixture.nativeElement as HTMLElement };
}

function drain(http: HttpTestingController, url: string, body: object): void {
  for (const req of http.match((r) => r.url === url)) req.flush(body);
}

/** No stray request. The mailing-list box reads `/api/account` for a signed-in reader. */
function verify(s: Setup): void {
  s.http.match((r) => r.url === '/api/account');
  s.http.verify();
}

async function refresh(s: Setup): Promise<void> {
  await settle();
  s.fixture.detectChanges();
  await settle();
  s.fixture.detectChanges();
}

function flushMatches(s: Setup): void {
  const req = s.http.expectOne((r) => r.url === '/api/account/stack/matches');
  expect(req.request.params.get('product_ids')).toBe(`${P_A},${P_B}`);
  req.flush(MATCHES);
}

const control = (root: HTMLElement) => root.querySelector('[data-testid="stack-browse-filter"]');
const toggle = (root: HTMLElement) =>
  root.querySelector<HTMLInputElement>('[data-testid="stack-filter-toggle"]');
const matchLists = (root: HTMLElement) =>
  [...root.querySelectorAll('[data-testid="stack-match-list"]')].map((el) =>
    (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
  );

beforeEach(() => {
  TestBed.resetTestingModule();
});

describe('Works with my stack: hidden', () => {
  it('shows no filter and no match count to a signed-out reader', async () => {
    const s = await mount({ signedIn: false });
    expect(control(s.root)).toBeNull();
    expect(matchLists(s.root)).toEqual([]);
    s.http.expectNone('/api/account/stack/matches');
    verify(s);
  });

  it('hides everything when the switch is off (a 404)', async () => {
    const s = await mount({ stack: 'off' });
    expect(control(s.root)).toBeNull();
    expect(matchLists(s.root)).toEqual([]);
    s.http.expectNone((r) => r.url.startsWith('/api/account/stack/'));
    verify(s);
  });
});

describe('Works with my stack: empty stack', () => {
  it('shows no filter and no match count for a stack with no products', async () => {
    const s = await mount({ stack: stack([]) });
    expect(control(s.root)).toBeNull();
    expect(matchLists(s.root)).toEqual([]);
    s.http.expectNone('/api/account/stack/matches');
    verify(s);
  });

  it('treats a stack of only unlisted products as empty', async () => {
    const unlisted = STACK_ITEMS.map((item) => ({
      ...item,
      product: { ...item.product, slug: null, listed: false },
    }));
    const s = await mount({ stack: stack(unlisted) });
    expect(control(s.root)).toBeNull();
    verify(s);
  });
});

describe('Works with my stack: the whole stack', () => {
  it('shows the match count with the filter off, naming each product with its badge', async () => {
    const s = await mount();
    expect(control(s.root)).not.toBeNull();
    expect(toggle(s.root)?.checked).toBe(false);
    flushMatches(s);
    await refresh(s);

    const lists = matchLists(s.root);
    expect(lists[0]).toContain('Works with 2 products in your stack');
    expect(lists[0]).toContain('Stack One');
    expect(lists[0]).toContain('Confirmed by both companies');
    // No flow to agree on reads as AECi's own listing.
    expect(lists[0]).toContain('Listed by AEC Integrations');
    expect(lists[1]).toContain('Works with 1 product in your stack');
    verify(s);
  });

  it('reads the list and the counts from the stack endpoints once turned on', async () => {
    const s = await mount();
    flushMatches(s);
    toggle(s.root)!.click();
    await refresh(s);

    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(list.request.params.get('page')).toBe('1');
    expect(list.request.params.get('sort')).toBe('created');
    expect(list.request.params.has('group_id')).toBe(false);
    list.flush({ ...LIST, data: [LIST.data[0]!], total: 1 });
    const counts = s.http.expectOne((r) => r.url === '/api/account/stack/products/facets');
    expect(counts.request.params.has('group_id')).toBe(false);
    counts.flush(FACETS);
    s.http.expectNone((r) => r.url === '/api/products');
    await refresh(s);

    expect(toggle(s.root)?.checked).toBe(true);
    expect(matchLists(s.root)).toHaveLength(1);
    // The filter state never reaches the URL (§15 ruling 7).
    expect(TestBed.inject(Router).url).toBe('/products');
    expect(s.analytics.stackFilterChanged).toHaveBeenCalledWith({
      enabled: true,
      scope: 'stack',
      item_count: 2,
      group_count: 2,
    });
    verify(s);
  });

  it('goes back to the public list when turned off', async () => {
    const s = await mount();
    flushMatches(s);
    toggle(s.root)!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);

    toggle(s.root)!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/products').flush(LIST);
    drain(s.http, '/api/products/facets', FACETS);
    expect(s.analytics.stackFilterChanged).toHaveBeenLastCalledWith({
      enabled: false,
      scope: 'stack',
      item_count: 2,
      group_count: 2,
    });
    verify(s);
  });
});

describe('Works with my stack: one group', () => {
  it('sends the group by id, narrows the count to it, and never sends a label', async () => {
    const s = await mount();
    flushMatches(s);
    toggle(s.root)!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);

    const radios = [
      ...s.root.querySelectorAll<HTMLInputElement>(
        '[data-testid="stack-filter-scope"] input[type="radio"]',
      ),
    ];
    expect(radios.map((r) => r.closest('label')?.textContent?.trim())).toEqual([
      'My whole stack',
      LABEL_1,
      LABEL_2,
    ]);
    radios[1]!.click();
    await refresh(s);

    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(list.request.params.get('group_id')).toBe(G1);
    expect(list.request.urlWithParams).not.toContain(encodeURIComponent(LABEL_1));
    list.flush({ ...LIST, data: [LIST.data[0]!], total: 1 });
    const counts = s.http.expectOne((r) => r.url === '/api/account/stack/products/facets');
    expect(counts.request.params.get('group_id')).toBe(G1);
    counts.flush(FACETS);
    await refresh(s);

    // Alpha matches S1 (in G1) and S2 (not). Scoped to G1, it counts S1 only.
    const lists = matchLists(s.root);
    expect(lists).toHaveLength(1);
    expect(lists[0]).toContain('Works with 1 product in this group');
    expect(lists[0]).toContain('Stack One');
    expect(lists[0]).not.toContain('Stack Two');
    // The URL holds neither the group nor the filter.
    expect(TestBed.inject(Router).url).toBe('/products');

    expect(s.analytics.stackFilterChanged).toHaveBeenLastCalledWith({
      enabled: true,
      scope: 'group',
      item_count: 2,
      group_count: 2,
    });
    const sent = JSON.stringify(s.analytics.stackFilterChanged.mock.calls);
    for (const secret of [G1, G2, LABEL_1, LABEL_2, S1, S2, P_A, P_B]) {
      expect(sent).not.toContain(secret);
    }
    verify(s);
  });

  it('scopes the match count with the filter off too', async () => {
    const s = await mount();
    flushMatches(s);
    await refresh(s);
    const radios = s.root.querySelectorAll<HTMLInputElement>(
      '[data-testid="stack-filter-scope"] input[type="radio"]',
    );
    radios[2]!.click(); // G2, which holds S2
    await refresh(s);

    // The list stays the public one: the filter is off.
    s.http.expectNone((r) => r.url === '/api/account/stack/products');
    const lists = matchLists(s.root);
    expect(lists).toHaveLength(2);
    expect(lists[0]).toContain('Works with 1 product in this group');
    expect(lists[0]).toContain('Stack Two');
    expect(lists[1]).toContain('Stack Two');
    verify(s);
  });
});
