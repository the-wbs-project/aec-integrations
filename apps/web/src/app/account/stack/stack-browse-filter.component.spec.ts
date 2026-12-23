/**
 * AECI-2219: "Works with my stack" and the match count on a browse page
 * (`docs/MY_STACK_SPEC.md` §13), mounted on the real `/products` page with the
 * real `MyStackStore`, `StackBrowseFilter`, controller and sidebar. Only the HTTP
 * layer, the session check and analytics are stand-ins.
 *
 * The four states the issue names: hidden (signed out, or the switch off), an empty
 * stack, the whole stack, and one group. AECI-2564 adds several groups ("any" or
 * "all"), the "Most matches with my stack" sort and a ticked group deleted elsewhere.
 * Every state also pins what analytics get: on/off, whole stack, one group or several,
 * and counts. Never an id, a label, "any" or "all", or the sort (§4.4, §5).
 */
import { provideHttpClient, withXhr } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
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
import { ListingToolbar } from '../../shared/listing-toolbar/listing-toolbar';
import { STACK_MATCHES_SORT, StackBrowseFilter } from './stack-browse-filter';
import { MY_STACK_ON } from './my-stack-flag';
import { MyStackStore } from './my-stack-store';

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
  opts: { signedIn?: boolean; stack?: MyStackResponse | 'off'; url?: string } = {},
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
  await TestBed.inject(Router).navigateByUrl(opts.url ?? '/products');
  const fixture = TestBed.createComponent(ProductsIndex);
  document.body.appendChild(fixture.nativeElement as HTMLElement);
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

const prompts = (root: HTMLElement) => ({
  panel: root.querySelector('[data-testid="stack-browse-prompt"]'),
  lead: root.querySelector('[data-testid="stack-empty-prompt"]'),
});

const byTestId = (root: HTMLElement, id: string) =>
  root.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** The "Match against" group checkboxes, in the reader's group order. */
const groupBoxes = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLInputElement>('[data-testid="stack-filter-group"]'),
];

beforeEach(() => {
  TestBed.resetTestingModule();
  document.body.innerHTML = '';
});

describe('Works with my stack: hidden', () => {
  it('shows no filter and no match count to a signed-out reader', async () => {
    const s = await mount({ signedIn: false });
    expect(control(s.root)).toBeNull();
    expect(matchLists(s.root)).toEqual([]);
    // AECI-2509: no empty-stack prompt, no mark and no count either.
    expect(prompts(s.root)).toEqual({ panel: null, lead: null });
    expect(byTestId(s.root, 'stack-saved-mark')).toBeNull();
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe('');
    s.http.expectNone('/api/account/stack/matches');
    verify(s);
  });

  it('hides everything when the switch is off (a 404)', async () => {
    const s = await mount({ stack: 'off' });
    expect(control(s.root)).toBeNull();
    expect(matchLists(s.root)).toEqual([]);
    expect(prompts(s.root)).toEqual({ panel: null, lead: null });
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
    expect(prompts(s.root).panel).not.toBeNull();
    verify(s);
  });

  it('shows the one-line prompt in the panel and above the list, linking to the stack page', async () => {
    const s = await mount({ stack: stack([]) });
    const { panel, lead } = prompts(s.root);
    const line = 'Save the software you use to see what works with it.';
    // AECI-2509, ruling 9: the panel's copy is for a wide screen (its host hides
    // below md), the lead's for a phone (it hides from md up), outside the drawer.
    expect(textOf(panel?.querySelector('a') ?? null)).toBe(line);
    expect(panel?.querySelector('a')?.getAttribute('href')).toBe('/account/stack');
    expect(panel?.closest('aec-stack-browse-filter')?.className).toContain('hidden md:block');
    expect(textOf(lead)).toBe(line);
    expect(lead?.getAttribute('href')).toBe('/account/stack');
    expect(lead?.closest('aec-stack-browse-lead')?.className).toContain('md:hidden');
    expect(lead?.closest('#aec-facet-panel')).toBeNull();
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

    // AECI-2509: closed, the names only. The labels show once expanded.
    const lists = matchLists(s.root);
    expect(lists[0]).toBe('Works with 2 products in your stack Stack One and Stack Two Details');
    expect(lists[1]).toBe('Works with 1 product in your stack Stack Two Details');

    s.root.querySelector<HTMLButtonElement>('[data-testid="stack-match-toggle"]')!.click();
    await refresh(s);
    const open = matchLists(s.root)[0];
    expect(open).toContain('Confirmed by both companies');
    // No flow to agree on reads as AECi's own listing.
    expect(open).toContain('Listed by AEC Integrations');
    expect(open).toContain('Show fewer');
    // Expanding sends nothing anywhere.
    expect(s.analytics.stackFilterChanged).not.toHaveBeenCalled();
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
    expect(list.request.params.has('group_ids')).toBe(false);
    expect(list.request.params.has('stack_sort')).toBe(false);
    list.flush({ ...LIST, data: [LIST.data[0]!], total: 1 });
    const counts = s.http.expectOne((r) => r.url === '/api/account/stack/products/facets');
    expect(counts.request.params.has('group_ids')).toBe(false);
    counts.flush(FACETS);
    s.http.expectNone((r) => r.url === '/api/products');
    await refresh(s);

    expect(toggle(s.root)?.checked).toBe(true);
    expect(matchLists(s.root)).toHaveLength(1);
    // AECI-2509: the count line, from the filtered endpoint's total, and the chip.
    const count = byTestId(s.root, 'stack-result-count');
    expect(textOf(count)).toBe('1 product works with your stack');
    expect(count?.getAttribute('role')).toBe('status');
    expect(textOf(byTestId(s.root, 'stack-filter-chip'))).toBe('Works with my stack');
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

    // AECI-2564: a checkbox per group, none ticked, and a hint that none is the whole
    // stack. No "My whole stack" control, and no any/all choice yet.
    const boxes = groupBoxes(s.root);
    expect(boxes.map((r) => r.closest('label')?.textContent?.trim())).toEqual([LABEL_1, LABEL_2]);
    expect(boxes.every((box) => !box.checked)).toBe(true);
    expect(textOf(byTestId(s.root, 'stack-filter-scope-hint'))).toBe(
      'Leave all unticked to match your whole stack.',
    );
    expect(byTestId(s.root, 'stack-filter-match')).toBeNull();
    boxes[0]!.click();
    await refresh(s);

    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(list.request.params.get('group_ids')).toBe(G1);
    expect(list.request.params.has('group_match')).toBe(false);
    expect(list.request.urlWithParams).not.toContain(encodeURIComponent(LABEL_1));
    list.flush({ ...LIST, data: [LIST.data[0]!], total: 1 });
    const counts = s.http.expectOne((r) => r.url === '/api/account/stack/products/facets');
    expect(counts.request.params.get('group_ids')).toBe(G1);
    counts.flush(FACETS);
    await refresh(s);

    // Alpha matches S1 (in G1) and S2 (not). Scoped to G1, it counts S1 only.
    const lists = matchLists(s.root);
    expect(lists).toHaveLength(1);
    expect(lists[0]).toContain('Works with 1 product in this group');
    expect(lists[0]).toContain('Stack One');
    expect(lists[0]).not.toContain('Stack Two');
    // AECI-2509: the count line names the group, on its owner's own screen.
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe(`1 product works with ${LABEL_1}`);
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

  // AECI-2681, D1: a ticked group with the main box off did nothing at all.
  it('ticking a group with the filter off turns the filter on', async () => {
    const s = await mount();
    flushMatches(s);
    await refresh(s);
    groupBoxes(s.root)[1]!.click(); // G2, which holds S2
    await refresh(s);

    expect(toggle(s.root)?.checked).toBe(true);
    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(list.request.params.get('group_ids')).toBe(G2);
    list.flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    // One act, one event.
    expect(s.analytics.stackFilterChanged.mock.calls).toEqual([
      [{ enabled: true, scope: 'group', item_count: 2, group_count: 2 }],
    ]);

    // Unticking the last group keeps the filter on, for the whole stack.
    groupBoxes(s.root)[1]!.click();
    await refresh(s);
    expect(toggle(s.root)?.checked).toBe(true);
    const whole = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(whole.request.params.has('group_ids')).toBe(false);
    whole.flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    verify(s);
  });
});

/** AECI-2681: turning the filter off leaves nothing chosen that has no effect. */
describe('AECI-2681: off, from any control, resets the groups, "all" and the sort', () => {
  async function chooseAll(s: Setup): Promise<void> {
    flushMatches(s);
    groupBoxes(s.root)[0]!.click();
    groupBoxes(s.root)[1]!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);
    byTestId(s.root, 'stack-filter-match-all')!.click();
    TestBed.inject(StackBrowseFilter).setSortByMatches(true);
    await refresh(s);
    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(list.request.params.get('group_match')).toBe('all');
    expect(list.request.params.get('stack_sort')).toBe('matches');
    list.flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);
  }

  const offControls: [string, (s: Setup) => HTMLElement][] = [
    ['the main checkbox', (s) => toggle(s.root)!],
    [
      '"Clear filters"',
      (s) =>
        [...s.root.querySelectorAll<HTMLElement>('aec-facet-sidebar button')].find(
          (b) => textOf(b) === 'Clear filters',
        )!,
    ],
    ['the phone chip', (s) => byTestId(s.root, 'stack-filter-chip-close')!],
  ];
  for (const [name, control] of offControls) {
    it(name, async () => {
      const s = await mount();
      await chooseAll(s);
      control(s).click();
      await refresh(s);
      s.http.expectOne((r) => r.url === '/api/products').flush(LIST);
      drain(s.http, '/api/products/facets', FACETS);
      await refresh(s);

      expect(toggle(s.root)?.checked).toBe(false);
      expect(groupBoxes(s.root).map((b) => b.checked)).toEqual([false, false]);
      expect(byTestId(s.root, 'stack-filter-match')).toBeNull();
      const filter = TestBed.inject(StackBrowseFilter);
      expect(filter.match()).toBe('any');

      // On again: the whole stack, in the URL's order.
      toggle(s.root)!.click();
      await refresh(s);
      const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
      expect(list.request.params.has('group_ids')).toBe(false);
      expect(list.request.params.has('stack_sort')).toBe(false);
      list.flush(LIST);
      drain(s.http, '/api/account/stack/products/facets', FACETS);
      verify(s);
    });
  }
});

/** AECI-2681, D6: the browse list follows the session rule of every My stack surface. */
describe('AECI-2681: an ended session on a browse page', () => {
  const unauthorized = { status: 401, statusText: 'Unauthorized' };
  const fail = (s: Setup, url: string) =>
    s.http
      .expectOne((r) => r.url === url)
      .flush({ error: { code: 'UNAUTHENTICATED' } }, unauthorized);

  async function turnOnExpired(s: Setup): Promise<void> {
    flushMatches(s);
    toggle(s.root)!.click();
    await refresh(s);
    fail(s, '/api/account/stack/products');
    fail(s, '/api/account/stack/products/facets');
    await refresh(s);
  }

  it('shows "Your session has ended." with a sign-in link back here, not the load error', async () => {
    const s = await mount({ url: '/products?sort=name' });
    await turnOnExpired(s);
    // Until the session check answers, neither message shows.
    expect(textOf(s.root)).not.toContain("Couldn't load products");
    fail(s, '/api/account/stack');
    await refresh(s);

    expect(textOf(byTestId(s.root, 'stack-session-ended'))).toBe(
      'Your session has ended. Sign in again',
    );
    expect(byTestId(s.root, 'stack-session-sign-in')?.getAttribute('href')).toBe(
      '/auth/login?return=%2Fproducts%3Fsort%3Dname',
    );
    expect(textOf(s.root)).not.toContain("Couldn't load products");

    // Turning the filter off goes back to the public list, and the step goes.
    toggle(s.root)!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/products').flush(LIST);
    drain(s.http, '/api/products/facets', FACETS);
    await refresh(s);
    expect(byTestId(s.root, 'stack-session-ended')).toBeNull();
    verify(s);
  });

  it('a session the browser repairs reads the list once more, and never loops', async () => {
    const s = await mount();
    await turnOnExpired(s);
    s.http.expectOne('/api/account/stack').flush(stack());
    await refresh(s);
    drain(s.http, '/api/account/stack/matches', MATCHES);
    // The one retry. It fails the same way, so the plain error shows and nothing repeats.
    fail(s, '/api/account/stack/products');
    fail(s, '/api/account/stack/products/facets');
    await refresh(s);
    s.http.expectOne('/api/account/stack').flush(stack());
    await refresh(s);
    s.http.expectNone((r) => r.url === '/api/account/stack/products');
    expect(textOf(s.root)).toContain("Couldn't load products. Refresh to try again.");
    expect(byTestId(s.root, 'stack-session-ended')).toBeNull();
    drain(s.http, '/api/account/stack/matches', MATCHES);
    verify(s);
  });
});

describe('AECI-2509: the rebuilt browse parts', () => {
  /** Turn the filter on and answer the stack list with `list`. */
  async function turnOn(s: Setup, list: ProductsListResponse): Promise<void> {
    toggle(s.root)!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(list);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);
  }

  const EMPTY: ProductsListResponse = { data: [], page: 1, perPage: 24, total: 0 };

  it('marks a saved product "In your stack", with the filter off', async () => {
    const saved = stack([
      ...STACK_ITEMS,
      {
        id: 'i3',
        group_id: null,
        added_at: '2026-12-01T00:00:00.000Z',
        product: { id: P_B, name: 'Bravo', slug: 'bravo', logo_url: null, listed: true },
      },
    ]);
    const s = await mount({ stack: saved });
    flushMatches(s);
    await refresh(s);
    const marks = [...s.root.querySelectorAll('[data-testid="stack-saved-mark"]')];
    expect(marks).toHaveLength(1);
    expect(textOf(marks[0]!)).toBe('In your stack');
    expect(textOf(marks[0]!.closest('li'))).toContain('Bravo');
    verify(s);
  });

  it('with only the stack filter on, says so and "Show all products" turns it off', async () => {
    const s = await mount();
    flushMatches(s);
    await turnOn(s, EMPTY);

    expect(textOf(byTestId(s.root, 'stack-zero'))).toBe(
      'No listed product has a recorded integration with your stack yet. Show all products',
    );
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe('');

    byTestId(s.root, 'stack-zero-show-all')!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/products').flush(LIST);
    drain(s.http, '/api/products/facets', FACETS);
    await refresh(s);
    expect(toggle(s.root)?.checked).toBe(false);
    expect(byTestId(s.root, 'stack-zero')).toBeNull();
    verify(s);
  });

  // AECI-2476 D1: with a group chosen, the zero message names it, as the count line does.
  it('with a group chosen and nothing matching, names the group', async () => {
    const s = await mount();
    flushMatches(s);
    await turnOn(s, LIST);
    groupBoxes(s.root)[0]!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(EMPTY);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);

    expect(textOf(byTestId(s.root, 'stack-zero'))).toBe(
      `No listed product has a recorded integration with ${LABEL_1} yet. Show all products`,
    );
    verify(s);
  });

  it('with a group chosen and other filters on, names the group', async () => {
    const s = await mount({ url: '/products?category=cat-1' });
    flushMatches(s);
    await turnOn(s, LIST);
    groupBoxes(s.root)[1]!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(EMPTY);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);

    expect(textOf(byTestId(s.root, 'stack-zero'))).toBe(
      `Nothing that works with ${LABEL_2} matches these filters. Clear the other filters`,
    );
    verify(s);
  });

  it('with other filters on too, "Clear the other filters" clears them and keeps the stack filter', async () => {
    const s = await mount({ url: '/products?category=cat-1&sort=name' });
    flushMatches(s);
    await turnOn(s, EMPTY);

    expect(textOf(byTestId(s.root, 'stack-zero'))).toBe(
      'Nothing that works with your stack matches these filters. Clear the other filters',
    );
    byTestId(s.root, 'stack-zero-clear-others')!.click();
    await refresh(s);

    // The category is gone from the URL, the sort is kept, the filter is still on.
    expect(TestBed.inject(Router).url).toBe('/products?sort=name');
    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(list.request.params.has('category')).toBe(false);
    list.flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);
    expect(toggle(s.root)?.checked).toBe(true);
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe('2 products work with your stack');
    verify(s);
  });

  it('the chip close button turns the filter off', async () => {
    const s = await mount();
    flushMatches(s);
    await turnOn(s, LIST);

    byTestId(s.root, 'stack-filter-chip-close')!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/products').flush(LIST);
    drain(s.http, '/api/products/facets', FACETS);
    await refresh(s);
    expect(toggle(s.root)?.checked).toBe(false);
    expect(byTestId(s.root, 'stack-filter-chip')).toBeNull();
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe('');
    expect(s.analytics.stackFilterChanged).toHaveBeenLastCalledWith({
      enabled: false,
      scope: 'stack',
      item_count: 2,
      group_count: 2,
    });
    verify(s);
  });

  // AECI-2476 blocker: the stack changed on another surface (the product page's
  // toggle) while the filter was on. The marks and match lines followed the store,
  // but the list, its total and the sidebar counts were the old stack's.
  it('reads the list, the total and the counts again when the stack changes', async () => {
    const s = await mount();
    flushMatches(s);
    await turnOn(s, LIST);
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe('2 products work with your stack');

    // The reader removes Stack One elsewhere. The store holds the API's answer.
    TestBed.inject(MyStackStore).stack.set(stack([STACK_ITEMS[1]!]));
    await refresh(s);
    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(list.request.params.get('page')).toBe('1');
    list.flush({ ...LIST, data: [LIST.data[1]!], total: 1 });
    s.http.expectOne((r) => r.url === '/api/account/stack/products/facets').flush(FACETS);
    s.http.expectOne((r) => r.url === '/api/account/stack/matches').flush(MATCHES);
    await refresh(s);

    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe('1 product works with your stack');
    const names = [...s.root.querySelectorAll('aec-product-card h3, aec-product-card a')].map(
      (el) => textOf(el),
    );
    expect(names.join(' ')).not.toContain('Alpha');
    expect(matchLists(s.root)).toEqual(['Works with 1 product in your stack Stack Two Details']);
    verify(s);
  });

  it('reads nothing again when a move leaves the products in scope the same', async () => {
    const s = await mount();
    flushMatches(s);
    await turnOn(s, LIST);
    // Stack One moves to Ungrouped: the whole stack holds the same products.
    TestBed.inject(MyStackStore).stack.set(
      stack([{ ...STACK_ITEMS[0]!, group_id: null }, STACK_ITEMS[1]!]),
    );
    await refresh(s);
    s.http.expectNone((r) => r.url === '/api/account/stack/products');
    s.http.expectNone((r) => r.url === '/api/account/stack/products/facets');
    // The match cache starts over with a new list, as before.
    drain(s.http, '/api/account/stack/matches', MATCHES);
    verify(s);
  });

  it('keeps the count line empty until the filtered list answers', async () => {
    const s = await mount();
    flushMatches(s);
    toggle(s.root)!.click();
    await refresh(s);
    // The public total (2) is still on hand. It must not read as the stack's.
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe('');
    s.http
      .expectOne((r) => r.url === '/api/account/stack/products')
      .flush({ ...LIST, data: [LIST.data[0]!], total: 1 });
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe('1 product works with your stack');
    verify(s);
  });
});

// AECI-2564: several groups, "any" or "all", and "Most matches with my stack".
describe('Works with my stack: several groups', () => {
  async function turnOn(s: Setup): Promise<void> {
    toggle(s.root)!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);
  }

  /** Answer the next stack list read with `body`, and return the request's params. */
  async function answer(s: Setup, body: ProductsListResponse) {
    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    list.flush(body);
    const counts = s.http.expectOne((r) => r.url === '/api/account/stack/products/facets');
    counts.flush(FACETS);
    await refresh(s);
    return { list: list.request.params, counts: counts.request.params };
  }

  const matchRadio = (root: HTMLElement, which: 'any' | 'all') =>
    byTestId(root, `stack-filter-match-${which}`) as HTMLInputElement | null;

  it('two ticked: "any" by default, then "all", each read and worded as it should', async () => {
    const s = await mount();
    flushMatches(s);
    await turnOn(s);
    s.analytics.stackFilterChanged.mockClear();

    const [g1, g2] = groupBoxes(s.root);
    g1!.click();
    await refresh(s);
    await answer(s, LIST);
    g2!.click();
    await refresh(s);
    const any = await answer(s, LIST);
    expect(any.list.get('group_ids')).toBe(`${G1},${G2}`);
    expect(any.list.has('group_match')).toBe(false);
    expect(any.counts.get('group_ids')).toBe(`${G1},${G2}`);

    // The choice shows, on "any".
    expect(matchRadio(s.root, 'any')?.checked).toBe(true);
    expect(matchRadio(s.root, 'all')?.checked).toBe(false);
    expect(textOf(matchRadio(s.root, 'any')!.closest('label'))).toBe('Works with any of these');
    expect(textOf(matchRadio(s.root, 'all')!.closest('label'))).toBe('Works with all of these');
    expect(textOf(byTestId(s.root, 'stack-filter-match')?.querySelector('legend') ?? null)).toBe(
      'How to match the ticked groups',
    );
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe(
      `2 products work with ${LABEL_1} or ${LABEL_2}`,
    );
    // The row line counts the union of the ticked groups.
    expect(matchLists(s.root)[0]).toBe(
      'Works with 2 products in these groups Stack One and Stack Two Details',
    );
    expect(matchLists(s.root)[1]).toBe('Works with 1 product in these groups Stack Two Details');

    matchRadio(s.root, 'all')!.click();
    await refresh(s);
    const all = await answer(s, { ...LIST, data: [LIST.data[0]!], total: 1 });
    expect(all.list.get('group_match')).toBe('all');
    expect(all.counts.get('group_match')).toBe('all');
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe(
      `1 product works with both ${LABEL_1} and ${LABEL_2}`,
    );
    // "All" still names every matched product in the ticked groups.
    expect(matchLists(s.root)).toEqual([
      'Works with 2 products in these groups Stack One and Stack Two Details',
    ]);

    // Below two the choice goes, and "all" with it. A second tick shows "any" again.
    groupBoxes(s.root)[1]!.click();
    await refresh(s);
    const one = await answer(s, LIST);
    expect(one.list.get('group_ids')).toBe(G1);
    expect(one.list.has('group_match')).toBe(false);
    expect(byTestId(s.root, 'stack-filter-match')).toBeNull();
    groupBoxes(s.root)[1]!.click();
    await refresh(s);
    expect((await answer(s, LIST)).list.has('group_match')).toBe(false);
    expect(matchRadio(s.root, 'any')?.checked).toBe(true);

    // Analytics: "groups" and counts only. The mode sends nothing.
    expect(s.analytics.stackFilterChanged.mock.calls.map((c) => c[0].scope)).toEqual([
      'group',
      'groups',
      'group',
      'groups',
    ]);
    const sent = JSON.stringify(s.analytics.stackFilterChanged.mock.calls);
    for (const secret of [G1, G2, LABEL_1, LABEL_2, S1, S2, P_A, P_B, 'all', 'any']) {
      expect(sent).not.toContain(secret);
    }
    expect(TestBed.inject(Router).url).toBe('/products');
    verify(s);
  });

  it('nothing under "all" says so, and "Match any of these groups" switches back', async () => {
    const s = await mount();
    flushMatches(s);
    await turnOn(s);
    groupBoxes(s.root)[0]!.click();
    await refresh(s);
    await answer(s, LIST);
    groupBoxes(s.root)[1]!.click();
    await refresh(s);
    await answer(s, LIST);
    matchRadio(s.root, 'all')!.click();
    await refresh(s);
    await answer(s, { data: [], page: 1, perPage: 24, total: 0 });

    expect(textOf(byTestId(s.root, 'stack-zero'))).toBe(
      `No listed product has a recorded integration with both ${LABEL_1} and ${LABEL_2} yet. Match any of these groups Show all products`,
    );
    byTestId(s.root, 'stack-zero-match-any')!.click();
    await refresh(s);
    const back = await answer(s, LIST);
    expect(back.list.get('group_ids')).toBe(`${G1},${G2}`);
    expect(back.list.has('group_match')).toBe(false);
    expect(matchRadio(s.root, 'any')?.checked).toBe(true);
    // Focus lands on the "any" radio: pinned in the browser (`my-stack-browse.spec.ts`),
    // since jsdom lays nothing out.
    verify(s);
  });

  it('names three groups, then says how many more', () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withXhr()),
        provideHttpClientTesting(),
        { provide: MY_STACK_ON, useValue: true },
        { provide: Analytics, useValue: { stackFilterChanged: vi.fn() } },
      ],
    });
    const labels = ['One', 'Two', 'Three', 'Four', 'Five'];
    const groups = labels.map((label, i) => ({ id: u(40 + i), label, position: i }));
    TestBed.inject(MyStackStore).stack.set({
      ...stack(),
      groups,
      items: groups.map((g, i) => ({
        id: `i${i}`,
        group_id: g.id,
        added_at: '2026-12-01T00:00:00.000Z',
        product: { id: u(60 + i), name: `P${i}`, slug: `p${i}`, logo_url: null, listed: true },
      })),
    });
    TestBed.inject(MyStackStore).availability.set('ready');
    const filter = TestBed.inject(StackBrowseFilter);
    filter.setEnabled(true);
    const phrase = () => filter.scopePhrase();

    expect(phrase()).toBeNull();
    filter.setGroupTicked(groups[0]!.id, true);
    expect(phrase()).toBe('One');
    filter.setGroupTicked(groups[1]!.id, true);
    expect(phrase()).toBe('One or Two');
    filter.setMatch('all');
    expect(phrase()).toBe('both One and Two');
    filter.setGroupTicked(groups[2]!.id, true);
    expect(filter.match()).toBe('all');
    expect(phrase()).toBe('all of One, Two, and Three');
    filter.setGroupTicked(groups[3]!.id, true);
    expect(phrase()).toBe('all of One, Two, Three, and 1 more group');
    filter.setGroupTicked(groups[4]!.id, true);
    filter.setMatch('any');
    expect(phrase()).toBe('One, Two, Three, or 2 more groups');
    // The groups go to the API in the reader's order, whatever order they were ticked.
    filter.setGroupTicked(groups[0]!.id, false);
    filter.setGroupTicked(groups[0]!.id, true);
    expect(filter.request()?.params['group_ids']).toBe(groups.map((g) => g.id).join(','));
  });

  it('a ticked group deleted in another tab drops out, and the list reads again', async () => {
    const s = await mount();
    flushMatches(s);
    await turnOn(s);
    groupBoxes(s.root)[0]!.click();
    groupBoxes(s.root)[1]!.click();
    await refresh(s);
    // G1 was deleted elsewhere: the list and the counts answer 404.
    s.http
      .expectOne((r) => r.url === '/api/account/stack/products')
      .flush(
        { error: { code: 'NOT_FOUND', message: 'Stack group not found', field: 'group_ids' } },
        { status: 404, statusText: 'Not Found' },
      );
    s.http
      .expectOne((r) => r.url === '/api/account/stack/products/facets')
      .flush({ error: { code: 'NOT_FOUND' } }, { status: 404, statusText: 'Not Found' });
    await refresh(s);

    // The filter re-reads the reader's list, once, and G1 is gone from it.
    s.http.expectOne('/api/account/stack').flush({
      ...stack([STACK_ITEMS[1]!]),
      groups: [{ id: G2, label: LABEL_2, position: 0 }],
    });
    await refresh(s);
    drain(s.http, '/api/account/stack/matches', MATCHES);
    const again = await answer(s, { ...LIST, data: [LIST.data[1]!], total: 1 });
    expect(again.list.get('group_ids')).toBe(G2);
    expect(groupBoxes(s.root).map((b) => b.closest('label')?.textContent?.trim())).toEqual([
      LABEL_2,
    ]);
    expect(groupBoxes(s.root)[0]!.checked).toBe(true);
    expect(byTestId(s.root, 'stack-filter-match')).toBeNull();
    expect(textOf(byTestId(s.root, 'stack-result-count'))).toBe(`1 product works with ${LABEL_2}`);
    drain(s.http, '/api/account/stack/matches', MATCHES);
    verify(s);
  });
});

describe('Works with my stack: "Most matches with my stack"', () => {
  const toolbar = (s: Setup) =>
    s.fixture.debugElement.query(By.directive(ListingToolbar)).componentInstance as ListingToolbar;
  const sortValues = (s: Setup) =>
    toolbar(s)
      .sortOptions()
      .map((o) => o.value);

  async function turnOn(s: Setup): Promise<void> {
    toggle(s.root)!.click();
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);
  }

  it('is offered only with the filter on, sorts in memory, and never touches the URL', async () => {
    const s = await mount({ url: '/products?sort=name' });
    flushMatches(s);
    expect(sortValues(s)).not.toContain(STACK_MATCHES_SORT);
    await turnOn(s);
    expect(sortValues(s).at(-1)).toBe(STACK_MATCHES_SORT);
    const option = toolbar(s).sortOptions().at(-1)!;
    expect(option.label).toBe('Most matches with my stack');
    expect(option.noCapture).toBe(true);

    toolbar(s).sortChange.emit(STACK_MATCHES_SORT);
    await refresh(s);
    const list = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(list.request.params.get('stack_sort')).toBe('matches');
    expect(list.request.params.get('page')).toBe('1');
    list.flush(LIST);
    // An order changes no count: the sidebar does not read again.
    s.http.expectNone((r) => r.url === '/api/account/stack/products/facets');
    await refresh(s);
    expect(toolbar(s).sort()).toBe(STACK_MATCHES_SORT);
    expect(TestBed.inject(Router).url).toBe('/products?sort=name');
    // The trigger showing it is kept out of capture.
    expect(s.root.querySelector('button[ngCombobox]')?.classList.contains('ph-no-capture')).toBe(
      true,
    );

    // Another sort ends it and goes to the URL as before.
    toolbar(s).sortChange.emit('updated');
    await refresh(s);
    expect(TestBed.inject(Router).url).toBe('/products?sort=updated');
    const next = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(next.request.params.get('sort')).toBe('updated');
    expect(next.request.params.has('stack_sort')).toBe(false);
    next.flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    await refresh(s);
    expect(toolbar(s).sort()).toBe('updated');
    expect(s.analytics.stackFilterChanged).toHaveBeenCalledTimes(1);
    verify(s);
  });

  it('turning the filter off brings back the URL sort, and on again does not', async () => {
    const s = await mount({ url: '/products?sort=name' });
    flushMatches(s);
    await turnOn(s);
    toolbar(s).sortChange.emit(STACK_MATCHES_SORT);
    await refresh(s);
    s.http.expectOne((r) => r.url === '/api/account/stack/products').flush(LIST);
    await refresh(s);

    toggle(s.root)!.click();
    await refresh(s);
    const pub = s.http.expectOne((r) => r.url === '/api/products');
    expect(pub.request.params.get('sort')).toBe('name');
    expect(pub.request.params.has('stack_sort')).toBe(false);
    pub.flush(LIST);
    drain(s.http, '/api/products/facets', FACETS);
    await refresh(s);
    expect(toolbar(s).sort()).toBe('name');
    expect(sortValues(s)).not.toContain(STACK_MATCHES_SORT);

    toggle(s.root)!.click();
    await refresh(s);
    const on = s.http.expectOne((r) => r.url === '/api/account/stack/products');
    expect(on.request.params.has('stack_sort')).toBe(false);
    on.flush(LIST);
    drain(s.http, '/api/account/stack/products/facets', FACETS);
    verify(s);
  });

  it('a URL carrying its key is not a sort: the page reads its default', async () => {
    const s = await mount({ url: `/products?sort=${STACK_MATCHES_SORT}` });
    flushMatches(s);
    expect(toolbar(s).sort()).toBe('created');
    await turnOn(s);
    expect(toolbar(s).sort()).toBe('created');
    verify(s);
  });
});
