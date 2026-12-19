/**
 * AECI-652 — `VendorDetail` logic + structural a11y.
 *
 * Three groups earn their keep beyond the happy path:
 *
 *  - **The seats tri-state.** `null` means the roster is unavailable; `[]` means
 *    the vendor genuinely has none; and `seat_emails_available: false` means every
 *    blank email is the seam's fault, not the account's. Conflating any two of
 *    those is what made "Account status unknown" read as a data fact for a day in
 *    production.
 *  - **The scope boundary.** This screen can revoke a seat and cannot ban a
 *    person. Asserted so a later PR cannot quietly cross it.
 *  - **The diff renderer.** `before_state`/`after_state` are free-form JSON from
 *    ~34 writers across the life of the schema, in a table nothing prunes — so a
 *    scalar, an added key and a removed key all have to render rather than throw.
 */
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import {
  type EnvironmentProviders,
  type Provider,
  provideZonelessChangeDetection,
} from '@angular/core';
import { DeferBlockState, TestBed } from '@angular/core/testing';
import {
  ActivatedRoute,
  convertToParamMap,
  type ParamMap,
  provideRouter,
  Router,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AdminAuditRow,
  AdminVendorAuditResponse,
  AdminVendorBillingResponse,
  AdminVendorDetail,
  AdminVendorProductRow,
  AdminVendorProductsResponse,
  AdminVendorSeatRow,
} from '@aeci/shared';
import { BehaviorSubject, of } from 'rxjs';

import { expectTitleFirstDialog } from '../../core/testing/title-first-dialog.harness';
import type { AdminVendorTab } from './vendor-detail';

import { AdminLicensesApi } from './admin-licenses-api';
import { AdminVendorSuspensionApi } from './admin-vendor-suspension-api';
import { AdminVendorsApi } from './admin-vendors-api';
import { SeatProvisionApi } from './seat-provision-api';
import { VendorDetail } from './vendor-detail';

const VENDOR_ID = '00000000-0000-4000-8000-000000000010';
const SEAT_ID = '00000000-0000-4000-8000-000000000020';
/** A second vendor, for the in-place route move (AECI-2131). */
const OTHER_VENDOR_ID = '00000000-0000-4000-8000-000000000011';

function makeSeat(over: Partial<AdminVendorSeatRow> = {}): AdminVendorSeatRow {
  return {
    user_id: SEAT_ID,
    display_name: 'Ada Lovelace',
    email: 'ada@autodesk.com',
    banned: false,
    owner: true,
    role: 'vendor_admin',
    work_email_verified: true,
    created_at: '2026-02-01T00:00:00.000Z',
    ...over,
  };
}

function makeVendor(over: Partial<AdminVendorDetail> = {}): AdminVendorDetail {
  return {
    id: VENDOR_ID,
    slug: 'autodesk',
    company_name: 'Autodesk, Inc.',
    description: null,
    website: 'https://autodesk.com',
    headquarters: 'San Francisco, CA',
    logo_url: null,
    verified: true,
    promotion_status: 'promoted',
    maintained_by: 'aeci',
    last_reviewed_at: null,
    owned_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-08-20T00:00:00.000Z',
    seats: [makeSeat()],
    seat_emails_available: true,
    pending_invites: [],
    product_count: 4,
    // AECI-738: the §5.2 payer test. Default is a mixed vendor — 3 endpoint
    // products and 1 connector, i.e. the Autodesk shape the flag must NOT catch.
    product_roles: { application: 3, connector: 1, hybrid: 0, total: 4 },
    is_pure_connector_vendor: false,
    owned_integrations: { integrations: 2, connector_evidenced: 0, total: 2 },
    integration_count: 2,
    claim_counts: { open: 1, in_review: 0, resolved: 2, rejected: 1 },
    open_proposal_count: 0,
    listing_hide: null,
    listing_hide_products: [],
    ...over,
  };
}

function makeAuditRow(over: Partial<AdminAuditRow> = {}): AdminAuditRow {
  return {
    id: '00000000-0000-4000-8000-000000000100',
    action: 'vendor_entitlement.set',
    actor: { id: SEAT_ID, display_name: 'Ada Lovelace', email: 'ada@autodesk.com' },
    actor_type: 'admin',
    entity_type: 'vendor_entitlement',
    entity_id: VENDOR_ID,
    created_at: '2026-08-20T00:00:00.000Z',
    before_state: null,
    after_state: null,
    ...over,
  };
}

interface ApiMock {
  getVendor: ReturnType<typeof vi.fn>;
  listAudit: ReturnType<typeof vi.fn>;
  listProducts: ReturnType<typeof vi.fn>;
  revokeSeat: ReturnType<typeof vi.fn>;
  /** AECI-1237: the Field corrections section's read. */
  listFieldOverrides: ReturnType<typeof vi.fn>;
  /** AECI-1238: the Values under review section's read. */
  listFieldHides: ReturnType<typeof vi.fn>;
  /** AECI-1372: the Billing tab's read. */
  getBilling: ReturnType<typeof vi.fn>;
}

function makeBilling(over: Partial<AdminVendorBillingResponse> = {}): AdminVendorBillingResponse {
  return {
    vendor_id: VENDOR_ID,
    legal_name: null,
    billing_account: {
      id: '00000000-0000-4000-8000-000000000040',
      name: 'Autodesk, Inc.',
      billing_email: null,
      stripe_customer_id: null,
      stripe_dashboard_url: null,
      created_at: '2026-10-01T00:00:00.000Z',
      owner_seats: [],
      seat_emails_available: true,
    },
    licenses: [],
    licenses_truncated: false,
    acceptances: [],
    acceptances_truncated: false,
    release_requests: [],
    grants: [],
    grants_truncated: false,
    policy_versions: [],
    ...over,
  };
}

function makeProductRow(over: Partial<AdminVendorProductRow> = {}): AdminVendorProductRow {
  return {
    logo_url: null,
    id: '00000000-0000-4000-8000-000000000030',
    slug: 'revit',
    name: 'Revit',
    product_role: 'application',
    connector_kind: null,
    is_primary: true,
    promotion_status: 'promoted',
    integration_count: 12,
    review_count: 7,
    rating_overall_avg: 4.2,
    updated_at: '2026-08-20T00:00:00.000Z',
    category_slugs: [],
    audience_slugs: [],
    phase_slugs: [],
    trade_slugs: [],
    data_object_slugs: [],
    in_product_family: false,
    listing_hide: null,
    ...over,
  };
}

function makeApiMock(
  vendor: AdminVendorDetail,
  auditRows: AdminAuditRow[] = [],
  productRows: AdminVendorProductRow[] = [],
): ApiMock {
  const audit: AdminVendorAuditResponse = {
    data: auditRows,
    page: 1,
    perPage: 25,
    total: auditRows.length,
    actor_emails_available: true,
  };
  const products: AdminVendorProductsResponse = {
    data: productRows,
    page: 1,
    perPage: 25,
    total: productRows.length,
  };
  return {
    getVendor: vi.fn(async () => structuredClone(vendor)),
    listAudit: vi.fn(async () => structuredClone(audit)),
    listProducts: vi.fn(async () => structuredClone(products)),
    revokeSeat: vi.fn(async () => undefined),
    listFieldOverrides: vi.fn(async () => ({ overrides: [] })),
    listFieldHides: vi.fn(async () => ({ hides: [] })),
    getBilling: vi.fn(async () => makeBilling()),
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

/** `SeatProvisionApi`, stubbed (AECI-740). A second optional argument rather than
 *  a field on {@link ApiMock}, because the provision endpoint has its own client
 *  by design — the ONE writer of `role = 'vendor_admin'` gets exactly one caller,
 *  so the blast radius is greppable. */
type ProvisionMock = { provisionSeat: ReturnType<typeof vi.fn> };

/**
 * Mount the page on one of its three tabs.
 *
 * The tab is `?tab=` state, so the stub `ActivatedRoute` has to carry a
 * `queryParamMap` observable as well as the snapshot — the component reads the
 * live one precisely because switching tabs re-uses the instance.
 */
async function setup(
  api: ApiMock,
  provisionApi: ProvisionMock = { provisionSeat: vi.fn() },
  tab: AdminVendorTab = 'vendor',
  /** AECI-2131: emit on this to move the reused instance to another vendor. */
  paramMap$ = new BehaviorSubject<ParamMap>(convertToParamMap({ id: VENDOR_ID })),
  /** AECI-941: extra providers, e.g. HttpClient for the Insights tab's own reads. */
  extra: (Provider | EnvironmentProviders)[] = [],
) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      ...extra,
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminVendorsApi, useValue: api },
      { provide: SeatProvisionApi, useValue: provisionApi },
      {
        provide: AdminVendorSuspensionApi,
        useValue: { getState: vi.fn(async () => ({ open: null, history: [], preview: null })) },
      },
      {
        provide: AdminLicensesApi,
        useValue: {
          grantLicenses: vi.fn(),
          // AECI-1381: echoes the address the way the API stores it.
          updateBillingEmail: vi.fn(async (_vendorId: string, email: string | null) => ({
            billing_account: { id: 'acct-1', billing_email: email?.toLowerCase() ?? null },
          })),
        },
      },
      {
        provide: ActivatedRoute,
        useValue: {
          snapshot: {
            paramMap: paramMap$.value,
            queryParamMap: convertToParamMap(tab === 'vendor' ? {} : { tab }),
          },
          paramMap: paramMap$,
          queryParamMap: of(convertToParamMap(tab === 'vendor' ? {} : { tab })),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(VendorDetail);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, provisionApi, el: fixture.nativeElement as HTMLElement };
}

/** The page on its Audit trail tab. The trail is no longer on the landing tab,
 *  so every spec that asserts on it has to open the one it lives on. */
function setupAudit(api: ApiMock) {
  return setup(api, { provisionSeat: vi.fn() }, 'audit');
}

/** The page on its Products tab. */
function setupProducts(api: ApiMock) {
  return setup(api, { provisionSeat: vi.fn() }, 'products');
}

/** Every table on the surface is captioned and its header cells are scoped. */
function expectNamedTables(root: HTMLElement, atLeast: number): void {
  const tables = [...root.querySelectorAll('table')];
  expect(tables.length).toBeGreaterThanOrEqual(atLeast);
  for (const table of tables) {
    expect(table.querySelector('caption')?.textContent?.trim()).toBeTruthy();
    for (const th of table.querySelectorAll('thead th')) {
      expect(th.getAttribute('scope')).toBe('col');
    }
  }
}

const REVOKE_REASON = 'Left the company.';

/** AECI-2549: Remove seat opens the console's form dialog, rendered into the CDK
 *  overlay on `document.body`, with the shared danger form inside it. */
function seatDialog(): HTMLElement | null {
  return document.querySelector('[data-testid="seat-revoke-dialog"]');
}
function revokeReasonBox(): HTMLTextAreaElement {
  return seatDialog()!.querySelectorAll('textarea')[0] as HTMLTextAreaElement;
}
function revokeNoteBox(): HTMLTextAreaElement {
  return seatDialog()!.querySelectorAll('textarea')[1] as HTMLTextAreaElement;
}
function typeRevokeReason(value = REVOKE_REASON): void {
  const area = revokeReasonBox();
  area.value = value;
  area.dispatchEvent(new Event('input'));
}
/** BrnDialog closes after its 100ms close delay. */
const dialogCloseDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
async function rerenderSeats(fixture: { detectChanges(): void }): Promise<void> {
  fixture.detectChanges();
  await settle();
  fixture.detectChanges();
  await settle();
  fixture.detectChanges();
}
function clearOverlays(): void {
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
}

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as
    | HTMLButtonElement
    | undefined;
}

/** The expanded diff, which lives in the row the toggle controls. Scoped rather
 *  than `querySelector('table')`: since AECI-694 the seats, the invites and the
 *  audit trail are all tables, and the first one on the page is the seats table. */
function diffTable(el: HTMLElement): HTMLTableElement | null {
  return el.querySelector('[id^="audit-diff-"] table');
}

/** Press "Show changes" and assert it really opened its row (AECI-2128): the diff
 *  table is built only when open, so a broken toggle leaves no text to read. */
function openDiff(el: HTMLElement, fixture: { detectChanges: () => void }): void {
  const toggle = buttonByText(el, 'Show changes')!;
  expect(diffTable(el)).toBeNull();
  toggle.click();
  fixture.detectChanges();
  const row = el.querySelector<HTMLElement>(`#${toggle.getAttribute('aria-controls')}`)!;
  expect(row.hidden).toBe(false);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
}

describe('VendorDetail', () => {
  describe('a move to another vendor re-uses the page (AECI-2131)', () => {
    const otherVendor = makeVendor({
      id: OTHER_VENDOR_ID,
      slug: 'bentley',
      company_name: 'Bentley Systems',
    });

    /** Answers by id, the way the API does. */
    function twoVendorApi(): ApiMock {
      const api = makeApiMock(makeVendor(), [], [makeProductRow()]);
      api.getVendor = vi.fn(async (id: string) =>
        structuredClone(id === OTHER_VENDOR_ID ? otherVendor : makeVendor()),
      );
      api.listProducts = vi.fn(async (id: string) => ({
        data: [
          makeProductRow(id === OTHER_VENDOR_ID ? { name: 'OpenRoads', slug: 'openroads' } : {}),
        ],
        page: 1,
        perPage: 25,
        total: 1,
      }));
      return api;
    }

    async function moveTo(
      fixture: { detectChanges(): void; whenStable(): Promise<unknown> },
      paramMap$: BehaviorSubject<ParamMap>,
      id: string,
    ) {
      paramMap$.next(convertToParamMap({ id }));
      fixture.detectChanges();
      await fixture.whenStable();
      await settle();
      fixture.detectChanges();
    }

    it('loads and names the new vendor, with its own audit trail', async () => {
      const paramMap$ = new BehaviorSubject(convertToParamMap({ id: VENDOR_ID }));
      const { fixture, el, api } = await setup(twoVendorApi(), undefined, 'vendor', paramMap$);
      expect(el.querySelector('#admin-vendor-heading')?.textContent?.trim()).toBe('Autodesk, Inc.');

      await moveTo(fixture, paramMap$, OTHER_VENDOR_ID);
      expect(api.getVendor).toHaveBeenLastCalledWith(OTHER_VENDOR_ID);
      expect(api.listAudit).toHaveBeenLastCalledWith(OTHER_VENDOR_ID, expect.anything());
      expect(el.querySelector('#admin-vendor-heading')?.textContent?.trim()).toBe(
        'Bentley Systems',
      );
    });

    it('reloads the open Products tab for the new vendor', async () => {
      const paramMap$ = new BehaviorSubject(convertToParamMap({ id: VENDOR_ID }));
      const { fixture, el, api } = await setup(twoVendorApi(), undefined, 'products', paramMap$);
      expect(el.textContent).toContain('Revit');

      await moveTo(fixture, paramMap$, OTHER_VENDOR_ID);
      expect(api.listProducts).toHaveBeenLastCalledWith(OTHER_VENDOR_ID, expect.anything());
      expect(el.textContent).toContain('OpenRoads');
      expect(el.textContent).not.toContain('Revit');
    });

    it('reloads the open Billing tab for the new vendor', async () => {
      const paramMap$ = new BehaviorSubject(convertToParamMap({ id: VENDOR_ID }));
      const { fixture, api } = await setup(twoVendorApi(), undefined, 'billing', paramMap$);
      expect(api.getBilling).toHaveBeenCalledWith(VENDOR_ID);

      await moveTo(fixture, paramMap$, OTHER_VENDOR_ID);
      expect(api.getBilling).toHaveBeenLastCalledWith(OTHER_VENDOR_ID);
    });

    it('drops a late reply for the vendor it moved away from', async () => {
      const paramMap$ = new BehaviorSubject(convertToParamMap({ id: VENDOR_ID }));
      const api = twoVendorApi();
      let resolveFirst: (v: AdminVendorDetail) => void = () => {};
      api.getVendor = vi.fn((id: string) =>
        id === VENDOR_ID
          ? new Promise<AdminVendorDetail>((resolve) => (resolveFirst = resolve))
          : Promise.resolve(structuredClone(otherVendor)),
      );
      const { fixture, el } = await setup(api, undefined, 'vendor', paramMap$);

      await moveTo(fixture, paramMap$, OTHER_VENDOR_ID);
      resolveFirst(makeVendor());
      await settle();
      fixture.detectChanges();
      expect(el.querySelector('#admin-vendor-heading')?.textContent?.trim()).toBe(
        'Bentley Systems',
      );
    });
  });

  describe('the heading names the entity (AECI-777)', () => {
    it('shows the vendor name once loaded, not the word "Vendor"', async () => {
      const { el } = await setup(makeApiMock(makeVendor()));
      const h2 = el.querySelector('#admin-vendor-heading');
      // The breadcrumb is now the way back to the list, so the heading is free to
      // say WHICH vendor — the name used to be buried in the Basics card.
      expect(h2?.textContent?.trim()).toBe('Autodesk, Inc.');
    });

    it('falls back to the section word while the fetch is in flight', async () => {
      const api = makeApiMock(makeVendor());
      api.getVendor = vi.fn(() => new Promise<never>(() => {}));
      const { el } = await setup(api);
      // The same word the breadcrumb's last crumb shows, from one definition.
      expect(el.querySelector('#admin-vendor-heading')?.textContent?.trim()).toBe('Vendor');
    });

    it('no longer renders a bespoke back link', async () => {
      const { el } = await setup(makeApiMock(makeVendor()));
      const hrefs = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href'));
      expect(hrefs).not.toContain('/admin/vendors');
    });
  });

  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  it('renders the Vendor tab: basics, field corrections, seats and record ownership', async () => {
    const { el } = await setup(makeApiMock(makeVendor()));
    const headings = [...el.querySelectorAll('h3')].map((h) => h.textContent?.trim());
    // AECI-1375: the Entitlement and Plan price sections are retired. Licenses
    // are the plan and live on the Billing tab (AECI-1372).
    expect(headings).toEqual([
      'Basics',
      'Suspension',
      'Listing visibility',
      'Field corrections',
      // AECI-2139.
      'Data flow corrections',
      'Values under review',
      'Seats',
      'Record ownership',
      'Claim offers',
    ]);
    // AECI-1415: the return control sits under the roster.
    expect(el.querySelector('aec-return-records-control')).not.toBeNull();
    expect(el.querySelector('aec-grant-licenses-control')).toBeNull();
    expect(el.querySelector('aec-entitlement-control')).toBeNull();
    expect(el.querySelector('aec-plan-pricing-control')).toBeNull();
  });

  it('lands a #admin-vendor-field-corrections link once the vendor renders (AECI-1948)', async () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute('aria-labelledby') ?? this.id);
    };
    window.history.replaceState(null, '', '#admin-vendor-field-corrections');
    try {
      const { fixture } = await setup(makeApiMock(makeVendor()));
      await settle();
      fixture.detectChanges();
      expect(scrolled).toEqual(['admin-vendor-field-corrections']);
      // Once per page: a later render does not pull the reader back.
      fixture.detectChanges();
      await settle();
      expect(scrolled).toHaveLength(1);
    } finally {
      window.history.replaceState(null, '', window.location.pathname);
      Element.prototype.scrollIntoView = original;
    }
  });

  it('points at the Billing tab for licenses and grants (AECI-1375)', async () => {
    const { el } = await setup(makeApiMock(makeVendor()));
    const link = [...el.querySelectorAll('a')].find((a) => a.textContent?.trim() === 'Billing tab');
    expect(link).toBeTruthy();
    expect(link!.getAttribute('href')).toBe('/?tab=billing');
    expect(link!.parentElement?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Subscriptions and grants are on the Billing tab.',
    );
  });

  describe('vendor logo', () => {
    /** The open logo dialog, mounted in the CDK overlay container on `document.body`. */
    function logoDialog(): HTMLElement | null {
      const open = [...document.body.querySelectorAll<HTMLElement>('[role="alertdialog"]')].filter(
        (d) => d.querySelector('h2')?.textContent?.trim() === 'Vendor logo',
      );
      return open.at(-1) ?? null;
    }

    it('shows the logo in Basics with a pencil, not an open editor', async () => {
      const { el } = await setup(makeApiMock(makeVendor({ logo_url: null })));
      const basics = el.querySelector('section[aria-labelledby="admin-vendor-basics"]')!;
      expect(basics.querySelector('aec-logo-or-initial')).not.toBeNull();
      const pencil = basics.querySelector('button[aria-label="Edit vendor logo"]');
      expect(pencil?.getAttribute('aria-haspopup')).toBe('dialog');
      // The editor is behind the pencil, so the page itself carries no logo form.
      expect(el.querySelector('aec-admin-logo-editor')).toBeNull();
    });

    it('opens the logo editor in a dialog from the pencil', async () => {
      const { el, fixture } = await setup(makeApiMock(makeVendor()));
      const pencil = el.querySelector<HTMLButtonElement>('button[aria-label="Edit vendor logo"]')!;
      pencil.click();
      fixture.detectChanges();
      await fixture.whenStable();
      const dialog = logoDialog();
      expect(dialog).not.toBeNull();
      expect(dialog!.querySelector('aec-admin-logo-editor')).not.toBeNull();
    });

    it('opens the logo editor on its title, as an alert dialog (AECI-1861)', async () => {
      const { el, fixture } = await setup(makeApiMock(makeVendor()));
      el.querySelector<HTMLButtonElement>('button[aria-label="Edit vendor logo"]')!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
      expectTitleFirstDialog('Vendor logo', { described: false });
    });

    it('announces upload status inside the dialog and the save on the page after close', async () => {
      const { el, fixture } = await setup(makeApiMock(makeVendor()));
      el.querySelector<HTMLButtonElement>('button[aria-label="Edit vendor logo"]')!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      const pageStatus = el.querySelector('p[role="status"]')!;

      // The CDK hides the app root behind the modal, so status must be read from inside it.
      fixture.componentInstance['logoDialogMessage'].set('Uploading image.');
      fixture.detectChanges();
      expect(logoDialog()!.querySelector('[role="status"]')?.textContent?.trim()).toBe(
        'Uploading image.',
      );
      expect(pageStatus.textContent?.trim()).toBe('');

      // The editor emits logoSaved, then its confirmation, in that order.
      fixture.componentInstance['onVendorLogoSaved']('https://example.com/logo.png');
      fixture.componentInstance['logoDialogMessage'].set('Logo saved.');
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(pageStatus.textContent?.trim()).toBe('Logo saved.');
      });
      expect(logoDialog()).toBeNull();
    });
  });

  describe('tabs', () => {
    // AECI-2112: each tab reserves its weight-600 width with an aria-hidden bold copy of
    // its label (mock-up 14), so a tab's name is its visible span, not its textContent.
    const tabName = (a: Element) => a.querySelector('span:not([aria-hidden])')?.textContent?.trim();

    it('offers the six sections as links, with the open one marked current', async () => {
      // Links, not buttons: the tab is `?tab=` state, so it has to be
      // bookmarkable and reachable with Back.
      const { el } = await setup(makeApiMock(makeVendor()));
      const links = [...el.querySelectorAll('nav[aria-label="Vendor sections"] a')];
      expect(links.map(tabName)).toEqual([
        'Vendor',
        'Billing',
        'Products',
        'Integrations',
        'Insights',
        'Audit trail',
      ]);
      const current = links.filter((a) => a.getAttribute('aria-current') === 'page');
      expect(current).toHaveLength(1);
      expect(tabName(current[0])).toBe('Vendor');
    });

    it('does not fetch the products until the Products tab is opened', async () => {
      // The lazy load is the reason Products is a separate endpoint at all: a
      // reader who never opens the tab must never pay for it.
      const { api } = await setup(makeApiMock(makeVendor()));
      expect(api.listProducts).not.toHaveBeenCalled();
    });

    it('keeps the bare URL as the Vendor tab and links Billing at ?tab=billing', async () => {
      const { el, api } = await setup(makeApiMock(makeVendor()));
      const links = [...el.querySelectorAll('nav[aria-label="Vendor sections"] a')];
      expect(links[0].getAttribute('href')).toBe('/');
      expect(links[1].getAttribute('href')).toBe('/?tab=billing');
      expect(links[1].getAttribute('aria-current')).toBeNull();
      // Lazy, like Products: nobody opened Billing, so nothing was fetched.
      expect(api.getBilling).not.toHaveBeenCalled();
    });

    it('marks Billing current and loads it when ?tab=billing', async () => {
      const { el, api } = await setup(
        makeApiMock(makeVendor()),
        { provisionSeat: vi.fn() },
        'billing',
      );
      const current = [...el.querySelectorAll('nav[aria-label="Vendor sections"] a')].filter(
        (a) => a.getAttribute('aria-current') === 'page',
      );
      expect(current.map(tabName)).toEqual(['Billing']);
      expect(api.getBilling).toHaveBeenCalledWith(VENDOR_ID);
      expect(el.textContent).not.toContain('Basics');
    });

    it('mounts the Performance page only when ?tab=insights (AECI-941)', async () => {
      const closed = await setup(makeApiMock(makeVendor()));
      expect(closed.el.querySelector('aec-admin-vendor-insights')).toBeNull();
      expect(closed.el.querySelector('aec-performance-page')).toBeNull();

      const { el, fixture } = await setup(
        makeApiMock(makeVendor()),
        { provisionSeat: vi.fn() },
        'insights',
        undefined,
        // The Insights tab reads its report over HttpClient. Nothing answers here.
        [provideHttpClient(), provideHttpClientTesting()],
      );
      // The tab is a `@defer` block: its code loads on first open.
      for (const block of await fixture.getDeferBlocks()) {
        await block.render(DeferBlockState.Complete);
      }
      fixture.detectChanges();
      const current = [...el.querySelectorAll('nav[aria-label="Vendor sections"] a')].filter(
        (a) => a.getAttribute('aria-current') === 'page',
      );
      expect(current.map(tabName)).toEqual(['Insights']);
      expect(el.querySelector('aec-admin-vendor-insights')).not.toBeNull();
      expect(el.querySelector('[data-performance-page][data-mode="operator"]')).not.toBeNull();
      // The vendor page keeps its one live region: the report does not add another.
      expect(el.querySelectorAll('[role="status"]')).toHaveLength(1);
    });

    it('falls back to the Vendor tab on an unrecognised ?tab=', async () => {
      // A hand-edited or stale URL must still show the vendor, never an empty
      // panel.
      const { el } = await setup(
        makeApiMock(makeVendor()),
        { provisionSeat: vi.fn() },
        'nonsense' as AdminVendorTab,
      );
      expect(el.textContent).toContain('Basics');
    });
  });

  describe('billing tab (AECI-1372)', () => {
    it('hosts the grant control in its Licenses section', async () => {
      const { el } = await setup(makeApiMock(makeVendor()), { provisionSeat: vi.fn() }, 'billing');
      const section = el.querySelector('section[aria-labelledby="admin-vendor-billing-licenses"]');
      expect(section?.querySelector('aec-grant-licenses-control')).not.toBeNull();
    });

    it('refetches the billing view and the audit trail after a grant', async () => {
      const { fixture, api } = await setup(
        makeApiMock(makeVendor()),
        { provisionSeat: vi.fn() },
        'billing',
      );
      api.getBilling.mockClear();
      api.listAudit.mockClear();
      fixture.componentInstance['onLicensesGranted']();
      await settle();
      expect(api.getBilling).toHaveBeenCalledTimes(1);
      expect(api.listAudit).toHaveBeenCalledTimes(1);
    });

    it('mounts the license row actions in each license row (AECI-1371)', async () => {
      const api = makeApiMock(makeVendor());
      api.getBilling.mockResolvedValue(
        makeBilling({
          licenses: [
            {
              id: '00000000-0000-4000-8000-0000000000l1',
              source: 'invoice',
              starts_at: '2026-10-01T00:00:00.000Z',
              ends_at: '2027-09-30T00:00:00.000Z',
              ended_at: null,
              end_reason: null,
              live: true,
              reference: 'PO-77',
              assigned_product: null,
              assigned_at: null,
              release_at_renewal: false,
              cancel_at_term_end: false,
              cancel_reason: null,
              stripe_subscription_id: null,
              terms_version: null,
              granted_by: null,
              created_at: '2026-10-01T00:00:00.000Z',
            },
          ],
        }),
      );
      const { el } = await setup(api, { provisionSeat: vi.fn() }, 'billing');
      const rows = el.querySelectorAll('[data-testid="billing-license-row"]');
      expect(rows.length).toBe(1);
      for (const row of rows) expect(row.querySelector('aec-license-row-actions')).not.toBeNull();
    });

    it('offers the ban-term grant only while an unbanned vendor_admin seat exists (AECI-1589)', async () => {
      const bannedLicense = {
        id: '00000000-0000-4000-8000-0000000000b1',
        source: 'stripe',
        starts_at: '2026-10-01T00:00:00.000Z',
        ends_at: null,
        ended_at: '2026-11-01T00:00:00.000Z',
        end_reason: 'banned',
        live: false,
        reference: null,
        assigned_product: { id: 'p-1', slug: 'revit', name: 'Revit' },
        assigned_at: '2026-10-01T00:00:00.000Z',
        release_at_renewal: false,
        cancel_at_term_end: false,
        cancel_reason: null,
        stripe_subscription_id: 'sub_1',
        terms_version: null,
        granted_by: null,
        created_at: '2026-10-01T00:00:00.000Z',
      };
      const testId = '[data-testid="ban-term-licenses"]';

      const unbanned = makeApiMock(makeVendor());
      unbanned.getBilling.mockResolvedValue(makeBilling({ licenses: [bannedLicense] }));
      const shown = await setup(unbanned, { provisionSeat: vi.fn() }, 'billing');
      expect(shown.el.querySelector(testId)).not.toBeNull();

      const stillBanned = makeApiMock(makeVendor({ seats: [makeSeat({ banned: true })] }));
      stillBanned.getBilling.mockResolvedValue(makeBilling({ licenses: [bannedLicense] }));
      const hidden = await setup(stillBanned, { provisionSeat: vi.fn() }, 'billing');
      expect(hidden.el.querySelector('aec-ban-term-licenses-control')).not.toBeNull();
      expect(hidden.el.querySelector(testId)).toBeNull();
    });

    it('refetches the billing view and the audit trail after a license edit (AECI-1371)', async () => {
      const { fixture, api } = await setup(
        makeApiMock(makeVendor()),
        { provisionSeat: vi.fn() },
        'billing',
      );
      api.getBilling.mockClear();
      api.listAudit.mockClear();
      fixture.componentInstance['onLicenseChanged']('admin-vendor-billing-licenses');
      await settle();
      expect(api.getBilling).toHaveBeenCalledTimes(1);
      expect(api.listAudit).toHaveBeenCalledTimes(1);
    });

    it('edits the billing email in place, then reloads only the audit trail (AECI-1381)', async () => {
      const { fixture, api, el } = await setup(
        makeApiMock(makeVendor()),
        { provisionSeat: vi.fn() },
        'billing',
      );
      const control = el.querySelector('aec-billing-email-control') as HTMLElement;
      // Projected into the account's "Billing email" row, not left as the static text.
      expect(control.closest('dd')).not.toBeNull();
      expect(control.textContent).toContain('Not set');

      api.getBilling.mockClear();
      api.listAudit.mockClear();
      control
        .querySelector<HTMLButtonElement>('button[aria-label="Change billing email"]')!
        .click();
      fixture.detectChanges();
      await settle();
      fixture.detectChanges();
      // AECI-2549: the form opens in the shared dialog, in the CDK overlay.
      const dialog = document.querySelector<HTMLElement>('[data-testid="billing-email-dialog"]')!;
      const input = dialog.querySelector('input') as HTMLInputElement;
      input.value = 'AP@Acme.example';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      dialog.querySelector('form')!.dispatchEvent(new Event('submit'));
      await settle();
      fixture.detectChanges();
      // The dialog closes after its 100ms delay, then the page patches and announces.
      await new Promise((resolve) => setTimeout(resolve, 150));
      fixture.detectChanges();
      await fixture.whenStable();

      const licensesApi = TestBed.inject(AdminLicensesApi) as unknown as {
        updateBillingEmail: ReturnType<typeof vi.fn>;
      };
      expect(licensesApi.updateBillingEmail).toHaveBeenCalledWith(VENDOR_ID, 'AP@Acme.example');
      expect(
        control.querySelector('[data-testid="billing-email-value"]')?.textContent?.trim(),
      ).toBe('ap@acme.example');
      expect(el.querySelector('[role="status"]')?.textContent).toContain('Billing email saved.');
      // Patched from the response: no billing refetch, one audit reload.
      expect(api.getBilling).not.toHaveBeenCalled();
      expect(api.listAudit).toHaveBeenCalledTimes(1);
    });

    it('offers no grant control when the vendor has no billing account', async () => {
      const api = makeApiMock(makeVendor());
      api.getBilling.mockResolvedValue(makeBilling({ billing_account: null }));
      const { el } = await setup(api, { provisionSeat: vi.fn() }, 'billing');
      expect(el.textContent).toContain('This vendor has no billing account yet.');
      expect(
        el.querySelector('section[aria-labelledby="admin-vendor-billing-licenses"]'),
      ).toBeNull();
    });

    it('shows a retry when the billing read fails', async () => {
      const api = makeApiMock(makeVendor());
      api.getBilling.mockRejectedValue(new HttpErrorResponse({ status: 500 }));
      const { el } = await setup(api, { provisionSeat: vi.fn() }, 'billing');
      expect(el.querySelector('[role="alert"]')?.textContent).toContain(
        "We couldn't load this vendor's billing.",
      );
    });
  });

  describe('products tab', () => {
    it('renders the roster with role, promotion status and counts', async () => {
      const { el, api } = await setupProducts(makeApiMock(makeVendor(), [], [makeProductRow()]));
      expect(api.listProducts).toHaveBeenCalled();
      expect(el.textContent).toContain('Revit');
      expect(el.textContent).toContain('revit');
      expect(el.textContent).toContain('Application');
      expect(el.textContent).toContain('promoted');
    });

    it('marks a co-owned product rather than implying this vendor leads it', async () => {
      // Ownership is every `product_vendors` row (§8.8(1)), so a co-owned product
      // belongs on this list — but it is a different fact from one this vendor
      // is primary on.
      const { el } = await setupProducts(
        makeApiMock(makeVendor(), [], [makeProductRow({ is_primary: false })]),
      );
      expect(el.textContent).toContain('Co-owned');
    });

    it('withholds an absent average rather than printing a zero', async () => {
      const { el } = await setupProducts(
        makeApiMock(
          makeVendor(),
          [],
          [makeProductRow({ rating_overall_avg: null, review_count: 2 })],
        ),
      );
      expect(el.textContent).not.toContain('0.0');
    });

    it('says where products come from when there are none', async () => {
      // Zero products is UNKNOWN, not exempt — the empty state has to say so.
      const { el } = await setupProducts(makeApiMock(makeVendor(), [], []));
      expect(el.textContent).toContain('No products on record');
      expect(el.textContent).toContain('promote');
    });

    it('renders a failed fetch as retryable, and retries on demand', async () => {
      const api = makeApiMock(makeVendor(), [], [makeProductRow()]);
      api.listProducts.mockRejectedValueOnce({ status: 500 });
      const { el, fixture } = await setupProducts(api);
      expect(el.textContent).toContain("We couldn't load this vendor's products");

      buttonByText(el, 'Try again')!.click();
      await settle();
      fixture.detectChanges();
      expect(el.textContent).toContain('Revit');
    });

    it('opens the public product page in a new tab from the row menu, and says so', async () => {
      const { el, fixture } = await setupProducts(
        makeApiMock(makeVendor(), [], [makeProductRow()]),
      );
      (el.querySelector('[data-testid="product-action-trigger"]') as HTMLButtonElement).click();
      await settle();
      fixture.detectChanges();
      const link = document.querySelector(
        '[data-testid="product-action-view"]',
      ) as HTMLAnchorElement | null;
      expect(link?.getAttribute('href')).toBe('/products/revit');
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.getAttribute('rel')).toBe('noopener');
      expect(link?.textContent).toContain('opens in a new tab');
    });
  });

  it('renders the basics and all four claim-count buckets', async () => {
    const { el } = await setup(makeApiMock(makeVendor()));
    expect(el.textContent).toContain('Autodesk, Inc.');
    expect(el.textContent).toContain('San Francisco, CA');
    // Three buckets would give an operator numbers that quietly fail to sum.
    expect(el.textContent).toContain('Claims open');
    expect(el.textContent).toContain('In review');
    expect(el.textContent).toContain('Approved');
    expect(el.textContent).toContain('Rejected');
  });

  it('renders a 404 as "no vendor with that id", not as a retryable failure', async () => {
    const api = makeApiMock(makeVendor());
    api.getVendor.mockRejectedValueOnce({ status: 404 });
    const { el } = await setup(api);
    expect(el.textContent).toContain('No vendor with that id');
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('renders any other failure as retryable', async () => {
    const api = makeApiMock(makeVendor());
    api.getVendor.mockRejectedValueOnce({ status: 500 });
    const { el } = await setup(api);
    expect(el.querySelector('[role="alert"]')).toBeTruthy();
    expect(buttonByText(el, 'Try again')).toBeTruthy();
  });

  it("routes a child control's announcement into the page's live region", async () => {
    const { fixture, el } = await setup(makeApiMock(makeVendor()));
    fixture.componentInstance['onAnnounce']('Correction saved.');
    fixture.detectChanges();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Correction saved.');
  });

  describe('the public-page link (AECI-694)', () => {
    it('opens the public page in a new tab, and says so', async () => {
      // An operator opens it to CHECK something against the admin record, so
      // navigating away from the record is the wrong outcome. That is also why
      // it is an href rather than a `routerLink`: an in-app navigation cannot
      // meaningfully open a second tab.
      const { el } = await setup(makeApiMock(makeVendor()));
      const link = [...el.querySelectorAll('a')].find((a) => a.textContent?.includes('View page'));
      expect(link?.getAttribute('href')).toBe('/vendors/autodesk');
      expect(link?.getAttribute('target')).toBe('_blank');
      // Without `noopener` the new browsing context gets a handle on this one.
      expect(link?.getAttribute('rel')).toContain('noopener');
      // AECI-980 moved the disclosure INSIDE the anchor and drew it as well. A
      // sibling span is not read in a rotor or an NVDA+F7 links list, and the
      // sighted half of the disclosure did not exist at all before that change.
      expect(link?.textContent).toContain('opens in a new tab');
      expect(link?.querySelector('svg')).not.toBeNull();
    });
  });

  describe('seats', () => {
    afterEach(clearOverlays);
    it('lists each seat with role, ban state and work-email verification', async () => {
      const { el } = await setup(
        makeApiMock(
          makeVendor({
            seats: [
              makeSeat(),
              makeSeat({
                user_id: '00000000-0000-4000-8000-000000000021',
                display_name: 'Ben',
                banned: true,
                owner: false,
              }),
            ],
          }),
        ),
      );
      expect(el.textContent).toContain('Ada Lovelace');
      expect(el.textContent).toContain('vendor_admin');
      expect(el.textContent).toContain('Work email verified');
      // A banned seat stays on the roster: a ban is a per-seat lock, not a
      // removal, and hiding it leaves nobody able to see why a colleague is out.
      expect(el.textContent).toContain('Ben');
      expect(el.textContent).toContain('Banned');
    });

    it('labels the timestamp "Account created", not "granted"', async () => {
      // `profiles.created_at` is account creation; the seat grant is a
      // `vendor_claim.granted` audit row. Mislabelling it would put a confidently
      // wrong date in front of an operator.
      const { el } = await setup(makeApiMock(makeVendor()));
      expect(el.textContent).toContain('Account created');
      expect(el.textContent).not.toContain('Seat granted');
    });

    it('renders "unavailable" for a null roster, never an empty list', async () => {
      const { el } = await setup(makeApiMock(makeVendor({ seats: null })));
      expect(el.textContent).toContain('The seat roster is unavailable');
      expect(el.textContent).not.toContain('No one has portal access');
    });

    it('renders the genuine empty state for []', async () => {
      const { el } = await setup(makeApiMock(makeVendor({ seats: [] })));
      expect(el.textContent).toContain('No one has portal access');
    });

    it('says the EMAILS are unavailable when the GoTrue seam is down — and still lists the seats', async () => {
      const { el } = await setup(
        makeApiMock(
          makeVendor({ seats: [makeSeat({ email: null })], seat_emails_available: false }),
        ),
      );
      expect(el.textContent).toContain('Email addresses are unavailable');
      expect(el.textContent).toContain('Email unavailable');
      expect(el.textContent).toContain('Ada Lovelace');
    });

    it('labels a nameless seat by its email, once, never "Unnamed seat" (AECI-1277)', async () => {
      const { el } = await setup(
        makeApiMock(
          makeVendor({ seats: [makeSeat({ display_name: null, email: 'holder@gmail.com' })] }),
        ),
      );
      const header = el.querySelector('tbody th[scope="row"]');
      expect(header?.textContent?.trim()).toBe('holder@gmail.com');
      expect(el.textContent).not.toContain('Unnamed seat');
    });

    it('keeps the email on the second line when the seat has a name (AECI-1277)', async () => {
      const { el } = await setup(makeApiMock(makeVendor()));
      const header = el.querySelector('tbody th[scope="row"]');
      expect(header?.textContent).toContain('Ada Lovelace');
      expect(header?.querySelectorAll('span')[1]?.textContent?.trim()).toBe('ada@autodesk.com');
    });

    it('says "no email on file" when the seam worked and the account has none', async () => {
      // The distinction the 2026-08-24 incident lacked: a blank means different
      // things depending on whether the lookup succeeded.
      const { el } = await setup(
        makeApiMock(
          makeVendor({ seats: [makeSeat({ email: null })], seat_emails_available: true }),
        ),
      );
      expect(el.textContent).toContain('No email on file');
      expect(el.textContent).not.toContain('Email unavailable');
    });

    it('offers Remove seat and NO ban control — ban lives on the user page', async () => {
      // The scope boundary, asserted so a later PR cannot quietly cross it. A
      // revoke un-grants one vendor's access; a ban locks the human out of AECi
      // entirely. Peer buttons would invite the wrong one.
      //
      // AECI-692 moved only the DESTINATION. The old link pointed at
      // `/admin/reviewers`, which listed only already-banned people and whose one
      // control was Unban — so "Ban this person" for an unbanned seat landed on a
      // page that neither contained them nor could ban anyone. It now points at
      // the person. The "no ban control HERE" half is unchanged and is the part
      // that matters.
      const { el } = await setup(makeApiMock(makeVendor()));
      expect(buttonByText(el, 'Remove seat')).toBeTruthy();
      expect(buttonByText(el, 'Ban')).toBeUndefined();
      expect(buttonByText(el, 'Open user page')).toBeUndefined();
      const userLink = [...el.querySelectorAll('a')].find(
        (a) => a.textContent?.trim() === 'Open user page',
      );
      expect(userLink?.getAttribute('href')).toBe(`/admin/users/${SEAT_ID}`);
    });

    it('confirms in a dialog before revoking, and says the removal has no undo here (AECI-2549)', async () => {
      const { el, fixture, api } = await setup(makeApiMock(makeVendor()));
      const opener = buttonByText(el, 'Remove seat')!;
      expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
      expect(opener.hasAttribute('aria-expanded')).toBe(false);
      opener.focus();
      opener.click();
      await rerenderSeats(fixture);
      const d = seatDialog()!;
      expect(d.querySelector('h2')!.textContent!.trim()).toBe('Remove this seat');
      expect(document.activeElement).toBe(d.querySelector('h2'));
      expect(d.textContent).toContain('Ada Lovelace');
      expect(d.textContent).toContain('There is no undo on this screen');
      // Nothing opens under the row.
      expect(el.querySelector('textarea')).toBeNull();
      expect(api.revokeSeat).not.toHaveBeenCalled();

      typeRevokeReason();
      await rerenderSeats(fixture);
      buttonByText(d, 'Confirm removal')!.click();
      await rerenderSeats(fixture);

      expect(api.revokeSeat).toHaveBeenCalledWith(VENDOR_ID, SEAT_ID, REVOKE_REASON, '');
      expect(el.textContent).toContain('No one has portal access');
      await dialogCloseDelay();
      await rerenderSeats(fixture);
      expect(seatDialog()).toBeNull();
    });

    it('offers an optional internal note, labelled as never shown, and sends it (AECI-1159)', async () => {
      const { el, fixture, api } = await setup(makeApiMock(makeVendor()));
      buttonByText(el, 'Remove seat')!.click();
      await rerenderSeats(fixture);

      const note = revokeNoteBox();
      const label = seatDialog()!.querySelector(`label[for="${note.id}"]`) as HTMLLabelElement;
      expect(label.textContent).toContain('Internal note (optional, never shown to the vendor)');
      expect(note.required).toBe(false);

      typeRevokeReason();
      note.value = 'HR ticket 5.';
      note.dispatchEvent(new Event('input'));
      await rerenderSeats(fixture);
      buttonByText(seatDialog()!, 'Confirm removal')!.click();
      await rerenderSeats(fixture);
      expect(api.revokeSeat).toHaveBeenCalledWith(
        VENDOR_ID,
        SEAT_ID,
        REVOKE_REASON,
        'HR ticket 5.',
      );
    });

    it('labels the required reason and refuses an empty one without a request (AECI-1191)', async () => {
      const { el, fixture, api } = await setup(makeApiMock(makeVendor()));
      buttonByText(el, 'Remove seat')!.click();
      await rerenderSeats(fixture);

      const area = revokeReasonBox();
      const label = seatDialog()!.querySelector(`label[for="${area.id}"]`) as HTMLLabelElement;
      expect(label.textContent).toContain('Reason shown to the vendor (required)');
      expect(area.required).toBe(true);

      typeRevokeReason('   ');
      await rerenderSeats(fixture);
      buttonByText(seatDialog()!, 'Confirm removal')!.click();
      await rerenderSeats(fixture);

      expect(api.revokeSeat).not.toHaveBeenCalled();
      expect(area.getAttribute('aria-invalid')).toBe('true');
      expect(seatDialog()!.textContent).toContain('Enter a reason');
      expect(el.textContent).toContain('Ada Lovelace');
    });

    it("announces, once the dialog has closed, that the revoke left the vendor's licenses alone", async () => {
      const { el, fixture } = await setup(makeApiMock(makeVendor()));
      buttonByText(el, 'Remove seat')!.click();
      await rerenderSeats(fixture);
      typeRevokeReason();
      await rerenderSeats(fixture);
      buttonByText(seatDialog()!, 'Confirm removal')!.click();
      await rerenderSeats(fixture);
      const region = () => el.querySelector('[role="status"]')?.textContent ?? '';
      expect(region()).not.toContain('Ada Lovelace');
      await dialogCloseDelay();
      await rerenderSeats(fixture);

      expect(region()).toContain('Ada Lovelace');
      expect(region()).toContain("The vendor's subscriptions are unchanged.");
    });

    it('keeps the seat and explains a 404 in the open dialog rather than dropping the row', async () => {
      const api = makeApiMock(makeVendor());
      api.revokeSeat.mockRejectedValueOnce({ status: 404 });
      const { el, fixture } = await setup(api);

      buttonByText(el, 'Remove seat')!.click();
      await rerenderSeats(fixture);
      typeRevokeReason();
      await rerenderSeats(fixture);
      buttonByText(seatDialog()!, 'Confirm removal')!.click();
      await rerenderSeats(fixture);
      await dialogCloseDelay();

      expect(seatDialog()).not.toBeNull();
      expect(seatDialog()!.textContent).toContain('already gone');
      expect(el.textContent).toContain('Ada Lovelace');
    });

    it('lists pending invites when there are any', async () => {
      const { el } = await setup(
        makeApiMock(
          makeVendor({
            pending_invites: [
              {
                id: '00000000-0000-4000-8000-000000000070',
                email: 'new@autodesk.com',
                invited_by: 'Ada Lovelace',
                expires_at: '2026-09-10T00:00:00.000Z',
                created_at: '2026-08-27T00:00:00.000Z',
              },
            ],
          }),
        ),
      );
      expect(el.textContent).toContain('Pending invites');
      expect(el.textContent).toContain('new@autodesk.com');
    });
  });

  describe('audit trail', () => {
    it('links into the global log, and says it is only the vendor record (AECI-653)', async () => {
      const { el } = await setupAudit(makeApiMock(makeVendor(), [makeAuditRow()]));
      const link = [...el.querySelectorAll('a')].find((a) =>
        a.getAttribute('href')?.startsWith('/admin/audit'),
      );
      expect(link?.getAttribute('href')).toBe(
        `/admin/audit?entity_type=vendor&entity_id=${VENDOR_ID}`,
      );
      // The tab ORs four scopes and the global filter is one of them, so the copy
      // must not promise the same history.
      expect(link?.textContent?.trim()).toBe(
        'Rows filed against this vendor record, in the audit log',
      );
    });

    it('renders the action, actor and entity', async () => {
      const { el } = await setupAudit(makeApiMock(makeVendor(), [makeAuditRow()]));
      expect(el.textContent).toContain('vendor_entitlement.set');
      expect(el.textContent).toContain('Ada Lovelace');
      expect(el.textContent).toContain('vendor_entitlement');
    });

    it('names a system row "System", never "unknown"', async () => {
      // A null actor is not a failed lookup — it is a cron or the promote
      // Workflow. Saying "unknown" would suggest something went wrong.
      const { el } = await setupAudit(
        makeApiMock(makeVendor(), [
          makeAuditRow({ actor: null, actor_type: 'system', action: 'promote.blocked' }),
        ]),
      );
      expect(el.textContent).toContain('System');
      expect(el.textContent).not.toContain('unknown');
    });

    it('refetches with the chosen scope and resets to page 1', async () => {
      const { el, fixture, api } = await setupAudit(makeApiMock(makeVendor(), [makeAuditRow()]));
      fixture.componentInstance['goToAuditPage'](3);
      await settle();
      fixture.detectChanges();

      buttonByText(el, 'Done by its people')!.click();
      await settle();
      fixture.detectChanges();

      const last = api.listAudit.mock.calls.at(-1)![1] as Record<string, unknown>;
      expect(last['scope']).toBe('actor');
      // A narrower scope on page 4 would land on an empty page that reads as
      // "nothing happened".
      expect(last['page']).toBe(1);
    });

    it("renders an object diff over the union of both sides' keys", async () => {
      const { el, fixture } = await setupAudit(
        makeApiMock(makeVendor(), [
          makeAuditRow({
            before_state: { status: 'active', payer: 'Acme' },
            after_state: { status: 'revoked', invoice_ref: 'PO-9' },
          }),
        ]),
      );
      openDiff(el, fixture);

      const text = diffTable(el)?.textContent ?? '';
      expect(text).toContain('status');
      expect(text).toContain('changed');
      // A key present only on one side must still appear — dropping it would hide
      // exactly the field that moved.
      expect(text).toContain('payer');
      expect(text).toContain('removed');
      expect(text).toContain('invoice_ref');
      expect(text).toContain('added');
    });

    it('states the change in words, not by colour alone', async () => {
      const { el, fixture } = await setupAudit(
        makeApiMock(makeVendor(), [
          makeAuditRow({ before_state: { a: 1 }, after_state: { a: 2 } }),
        ]),
      );
      openDiff(el, fixture);
      expect(diffTable(el)?.textContent).toContain('changed');
    });

    it('renders a SCALAR snapshot as a single value row instead of throwing', async () => {
      // These rows outlive the code that wrote them and nothing prunes the table,
      // so a shape this renderer has never seen has to degrade, not crash.
      const { el, fixture } = await setupAudit(
        makeApiMock(makeVendor(), [
          makeAuditRow({ before_state: 'a bare string', after_state: 42 }),
        ]),
      );
      openDiff(el, fixture);
      const text = diffTable(el)?.textContent ?? '';
      expect(text).toContain('value');
      expect(text).toContain('a bare string');
      expect(text).toContain('42');
    });

    it('offers no diff toggle for a row with no snapshots', async () => {
      const { el } = await setupAudit(makeApiMock(makeVendor(), [makeAuditRow()]));
      expect(buttonByText(el, 'Show changes')).toBeUndefined();
    });

    it('renders the empty state for a scope with no rows', async () => {
      const { el } = await setupAudit(makeApiMock(makeVendor(), []));
      expect(el.textContent).toContain('Nothing recorded for this scope');
    });

    it('says that reading the ledger records nothing', async () => {
      const { el } = await setupAudit(makeApiMock(makeVendor(), [makeAuditRow()]));
      expect(el.textContent).toContain('opening it records nothing');
    });

    it('says what happened in English, and still shows the raw token (AECI-694)', async () => {
      // The description is what makes the ledger readable by someone who has not
      // memorised the vocabulary; the token is what makes a row greppable against
      // a log line. Both, not either.
      const { el } = await setupAudit(makeApiMock(makeVendor(), [makeAuditRow()]));
      expect(el.textContent).toContain('Entitlement set');
      expect(el.textContent).toContain('vendor_entitlement.set');
    });
  });

  describe('accessibility (structural)', () => {
    it('renders seats, invites and the audit trail as named, scoped tables (AECI-694)', async () => {
      const { el } = await setup(
        makeApiMock(
          makeVendor({
            pending_invites: [
              {
                id: '00000000-0000-4000-8000-0000000009f1',
                email: 'new@autodesk.com',
                invited_by: 'Ada Lovelace',
                expires_at: '2026-09-10T00:00:00.000Z',
                created_at: '2026-08-20T00:00:00.000Z',
              },
            ],
          }),
          [makeAuditRow()],
        ),
      );
      expectNamedTables(el, 2); // seats + pending invites

      const audit = await setupAudit(makeApiMock(makeVendor(), [makeAuditRow()]));
      expectNamedTables(audit.el, 1);

      const products = await setupProducts(makeApiMock(makeVendor(), [], [makeProductRow()]));
      expectNamedTables(products.el, 1);
    });

    it('nests headings without skipping levels (shell owns h1; h2 → h3 sections)', async () => {
      // One h2 per tab, never zero and never two: the tab row switches the
      // sections under the page's single heading, it does not restart the
      // document outline.
      for (const tab of ['vendor', 'products', 'audit'] as const) {
        const { el } = await setup(
          makeApiMock(makeVendor(), [makeAuditRow()], [makeProductRow()]),
          { provisionSeat: vi.fn() },
          tab,
        );
        expect(el.querySelectorAll('h1')).toHaveLength(0);
        expect(el.querySelectorAll('h2')).toHaveLength(1);
        expect(el.querySelectorAll('h3').length).toBeGreaterThanOrEqual(1);
        expect(el.querySelector('h4, h5, h6')).toBeNull();
      }
    });

    it('exposes EXACTLY ONE polite live region for the whole page', async () => {
      // The child controls and the seat revoke all feed it. A control that
      // rendered its own would give this page two.
      const { el } = await setup(makeApiMock(makeVendor(), [makeAuditRow()]));
      const regions = el.querySelectorAll('[role="status"]');
      expect(regions).toHaveLength(1);
      expect(regions[0].getAttribute('aria-live')).toBe('polite');
    });

    it('gives the audit scope switch an accessible group name', async () => {
      const { el } = await setupAudit(makeApiMock(makeVendor(), [makeAuditRow()]));
      const group = el.querySelector('[role="group"]');
      const labelId = group?.getAttribute('aria-labelledby');
      expect(labelId).toBeTruthy();
      expect(el.querySelector(`#${labelId}`)?.textContent?.trim()).toBeTruthy();
    });

    it('wires the diff toggle to what it controls', async () => {
      const { el } = await setupAudit(
        makeApiMock(makeVendor(), [makeAuditRow({ after_state: { a: 1 } })]),
      );
      const toggle = buttonByText(el, 'Show changes')!;
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.getAttribute('aria-controls')).toBeTruthy();
    });
  });
});

/** The §5.2 payer-test row (AECI-738). */
describe('VendorDetail — products by role', () => {
  it('names every role, including application', async () => {
    const { el } = await setup(makeApiMock(makeVendor()));
    // Autodesk owns a connector-role product and is a major endpoint account.
    // The breakdown must say so rather than leave the operator to infer
    // "endpoint" from an absent chip on a public page.
    expect(el.textContent).toContain('3 application');
    expect(el.textContent).toContain('1 connector');
    expect(el.textContent).not.toContain('pure connector');
  });

  it('marks a vendor whose every product is a connector', async () => {
    const { el } = await setup(
      makeApiMock(
        makeVendor({
          product_count: 2,
          product_roles: { application: 0, connector: 2, hybrid: 0, total: 2 },
          is_pure_connector_vendor: true,
          owned_integrations: { integrations: 0, connector_evidenced: 0, total: 0 },
          integration_count: 0,
        }),
      ),
    );
    expect(el.textContent).toContain('pure connector');
    expect(el.textContent).toContain('no paid vendor access');
  });

  it('reads a pure connector vendor that owns integrations as an owner, not a payer (AECI-1041, AECI-2250)', async () => {
    // The third-party owner. Ruling 14 (AECI-1663): managing owned rows needs no payment.
    const { el } = await setup(
      makeApiMock(
        makeVendor({
          product_count: 1,
          product_roles: { application: 0, connector: 1, hybrid: 0, total: 1 },
          is_pure_connector_vendor: true,
          owned_integrations: { integrations: 0, connector_evidenced: 5, total: 5 },
          integration_count: 5,
        }),
      ),
    );
    expect(el.textContent).toContain('Integrations owned');
    expect(el.textContent).toContain('5 (via a connector)');
    expect(el.textContent).toContain('pure connector that owns integrations');
    expect(el.textContent).not.toContain('pays if it manages them');
    expect(el.textContent).not.toContain('no paid vendor access');
  });

  describe('the link to the Products tab (AECI-769)', () => {
    /** The breakdown's own anchor, found by where it goes rather than by text. */
    function rolesLink(el: HTMLElement): HTMLAnchorElement | null {
      return el.querySelector('dd a[href*="tab=products"]');
    }

    it('links the breakdown to ?tab=products and keeps the count text unchanged', async () => {
      const { el } = await setup(makeApiMock(makeVendor()));
      const link = rolesLink(el);
      expect(link).not.toBeNull();
      expect(link?.getAttribute('href')).toBe('/?tab=products');
      // The only VISIBLE text is the count, exactly as before the link existed.
      const visible = [...(link?.childNodes ?? [])]
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent)
        .join('')
        .trim();
      expect(visible).toBe('3 application · 1 connector');
    });

    it('gives the link an accessible name that says where it goes', async () => {
      const { el } = await setup(makeApiMock(makeVendor()));
      const link = rolesLink(el);
      // Label-in-name: the name starts with the visible count, then names the
      // destination through a visually-hidden span inside the anchor.
      expect(link?.hasAttribute('aria-label')).toBe(false);
      const name = link?.textContent?.replace(/\s+/g, ' ').trim();
      expect(name?.startsWith('3 application · 1 connector')).toBe(true);
      expect(name).toContain('Products tab');
      expect(link?.querySelector('.sr-only')?.textContent?.trim()).toBe(
        ', see each product on the Products tab',
      );
    });

    it('offers no link when there are no products to see', async () => {
      const { el } = await setup(
        makeApiMock(
          makeVendor({
            product_count: 0,
            product_roles: { application: 0, connector: 0, hybrid: 0, total: 0 },
            is_pure_connector_vendor: false,
          }),
        ),
      );
      expect(rolesLink(el)).toBeNull();
    });

    it('activates the Products tab when followed, and loads the roster', async () => {
      // A real router, not the stub ActivatedRoute: the claim under test is that
      // clicking the link moves `?tab=` and the page reacts to it.
      const api = makeApiMock(makeVendor(), [], [makeProductRow({ product_role: 'connector' })]);
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          provideRouter([{ path: 'admin/vendors/:id', component: VendorDetail }]),
          { provide: AdminVendorsApi, useValue: api },
          { provide: SeatProvisionApi, useValue: { provisionSeat: vi.fn() } },
        ],
      });
      const harness = await RouterTestingHarness.create();
      await harness.navigateByUrl(`/admin/vendors/${VENDOR_ID}`);
      await settle();
      harness.detectChanges();
      const el = harness.routeNativeElement as HTMLElement;
      expect(api.listProducts).not.toHaveBeenCalled();

      const link = rolesLink(el);
      expect(link?.getAttribute('href')).toBe(`/admin/vendors/${VENDOR_ID}?tab=products`);
      link?.click();
      await harness.fixture.whenStable();
      await settle();
      harness.detectChanges();

      expect(TestBed.inject(Router).url).toBe(`/admin/vendors/${VENDOR_ID}?tab=products`);
      const current = [...el.querySelectorAll('nav[aria-label="Vendor sections"] a')].filter(
        (a) => a.getAttribute('aria-current') === 'page',
      );
      expect(
        current.map((a) => a.querySelector('span:not([aria-hidden])')?.textContent?.trim()),
      ).toEqual(['Products']);
      expect(api.listProducts).toHaveBeenCalledTimes(1);
      expect(el.textContent).not.toContain('Basics');
    });
  });

  it('shows a vendor with no products as unrecorded, never as a carve-out', async () => {
    const { el } = await setup(
      makeApiMock(
        makeVendor({
          product_count: 0,
          product_roles: { application: 0, connector: 0, hybrid: 0, total: 0 },
          is_pure_connector_vendor: false,
        }),
      ),
    );
    expect(el.textContent).toContain('No products on record');
    expect(el.textContent).not.toContain('pure connector');
  });
});

// ─── AECI-740: provisioning a seat ───────────────────────────────────────────

/**
 * The provision control's two load-bearing properties.
 *
 * **It warns and never gates.** `product_role` is curated upstream in the review
 * app, so a mis-roled record must not hard-block a legitimate operator — the
 * AECI-738 rule verbatim (`STAGE_2_VENDOR_PORTAL_SPEC.md` §5.2 step 1). A test
 * rather than a comment because "add a `[disabled]`" is the obvious-looking
 * hardening somebody will reach for, and it would break the endpoint's whole
 * purpose on exactly the vendors most likely to be mis-roled.
 *
 * **The announcement names what did NOT happen.** A screen-reader user must not
 * have to go and read the Basics table to find out whether provisioning verified
 * the vendor.
 */
describe('VendorDetail — provisioning a seat (AECI-740)', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  const openForm = async (el: HTMLElement, fixture: { detectChanges(): void }) => {
    buttonByText(el, 'Add a seat')!.click();
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
  };

  /** Type an address. The submit button is legitimately disabled while the field
   *  is empty — that is field validation, NOT the payer-test gate — so every
   *  "stays enabled" assertion has to fill it first or it proves nothing. */
  const typeEmail = (
    el: HTMLElement,
    fixture: { detectChanges(): void },
    value = 'ops@mindcloud.example',
  ) => {
    const input = el.querySelector<HTMLInputElement>('input[type="email"]')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };

  it('renders the control, and says what the seat is NOT', async () => {
    const { el } = await setup(makeApiMock(makeVendor()));

    expect(el.querySelector('aec-provision-seat-control')).toBeTruthy();
    const text = el.textContent ?? '';
    // The distinction from Grant, stated on the page rather than assumed.
    expect(text).toContain('opens no entitlement');
    expect(text).toContain('carries no attestation rights');
    // AECI-1264: there is no public account label to promise about.
    expect(text).not.toContain('public account label');
  });

  it('warns on a vendor that owns endpoint products, WITHOUT disabling the action', async () => {
    // The default fixture is the Autodesk shape — 3 application + 1 connector —
    // i.e. an ordinary paying vendor that the carve-out must not catch.
    const { el, fixture } = await setup(makeApiMock(makeVendor()));
    await openForm(el, fixture);
    typeEmail(el, fixture);

    expect(el.textContent).toContain('This vendor owns endpoint products');
    const submit = buttonByText(el, 'Add the seat');
    expect(submit).toBeTruthy();
    // THE assertion. The banner warns; it does not gate.
    expect(submit!.disabled).toBe(false);
  });

  it('shows no warning for a pure connector vendor — the case it is built for', async () => {
    const vendor = makeVendor({
      product_roles: { application: 0, connector: 2, hybrid: 0, total: 2 },
      is_pure_connector_vendor: true,
      owned_integrations: { integrations: 0, connector_evidenced: 0, total: 0 },
      integration_count: 0,
    });
    const { el, fixture } = await setup(makeApiMock(vendor));
    await openForm(el, fixture);

    expect(el.textContent).not.toContain('This vendor owns endpoint products');
    expect(el.textContent).not.toContain('role is unknown');
    expect(el.textContent).not.toContain('This vendor owns integrations');
  });

  it('warns on a pure connector vendor that OWNS integrations, WITHOUT disabling the action', async () => {
    // AECI-1041: the owner note. AECI-2250: it says what a seat can do on Free, and
    // never that the vendor must pay to manage its integrations (ruling 14, AECI-1663).
    const vendor = makeVendor({
      product_roles: { application: 0, connector: 1, hybrid: 0, total: 1 },
      is_pure_connector_vendor: true,
      owned_integrations: { integrations: 1, connector_evidenced: 2, total: 3 },
      integration_count: 3,
    });
    const { el, fixture } = await setup(makeApiMock(vendor));
    await openForm(el, fixture);
    typeEmail(el, fixture);

    expect(el.textContent).toContain('This vendor owns integrations');
    expect(el.textContent).toContain('3 (1 direct, 2 via a connector)');
    expect(el.textContent).toContain('A seat can claim, edit and retire them on the Free plan');
    expect(el.textContent).toContain('Managing them needs no payment');
    expect(el.textContent).toContain("maintains this vendor's connector catalogue");
    expect(el.textContent).not.toContain('a paying owner');
    expect(el.textContent).not.toContain('cannot yet claim');
    expect(buttonByText(el, 'Add the seat')!.disabled).toBe(false);
  });

  it('gives an ENDPOINT vendor that owns integrations no connector-catalogue advice', async () => {
    // Default fixture: 3 application + 1 connector, owns 2 integrations.
    const { el, fixture } = await setup(makeApiMock(makeVendor()));
    await openForm(el, fixture);

    expect(el.textContent).toContain('This vendor owns integrations');
    expect(el.textContent).toContain('A seat can claim, edit and retire them on the Free plan');
    expect(el.textContent).not.toContain("maintains this vendor's connector catalogue");
  });

  it('treats a vendor with NO products as unknown, not exempt', async () => {
    // AECI-738's rule: zero products never reads as the carve-out.
    const vendor = makeVendor({
      product_count: 0,
      product_roles: { application: 0, connector: 0, hybrid: 0, total: 0 },
      is_pure_connector_vendor: false,
    });
    const { el, fixture } = await setup(makeApiMock(vendor));
    await openForm(el, fixture);
    typeEmail(el, fixture);

    expect(el.textContent).toContain('role is unknown');
    expect(buttonByText(el, 'Add the seat')!.disabled).toBe(false);
  });

  it('refreshes the roster and the audit trail, and announces what did not happen', async () => {
    const api = makeApiMock(makeVendor());
    const provision = {
      provisionSeat: vi.fn(async () => ({
        user_id: SEAT_ID,
        vendor_id: VENDOR_ID,
        email: 'ops@mindcloud.example',
        identity_outcome: 'invited' as const,
        seat_created: true,
        seat_owner: true,
        banned: false,
        noop: false,
        entitlement_granted: false as const,
        verified: false,
        is_pure_connector_vendor: true,
        product_roles: { application: 0, connector: 1, hybrid: 0, total: 1 },
      })),
    };
    const { el, fixture } = await setup(api, provision);
    await openForm(el, fixture);

    typeEmail(el, fixture);

    buttonByText(el, 'Add the seat')!.click();
    await settle();
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();

    expect(provision.provisionSeat).toHaveBeenCalledWith(VENDOR_ID, {
      email: 'ops@mindcloud.example',
    });
    // A provision writes a seat row AND an audit row, so both reload.
    expect(api.getVendor).toHaveBeenCalledTimes(2);
    expect(api.listAudit).toHaveBeenCalledTimes(2);

    const status = el.querySelector('[role="status"]');
    expect(status?.textContent).toContain('Seat added');
    // Load-bearing: the operator must not have to read the Basics table to learn
    // that provisioning did not open an entitlement.
    expect(status?.textContent).toContain('No subscription was granted.');
  });

  it('disables submit on an empty address — field validation, not the gate', async () => {
    // The complement to the two tests above: without this, a control that was
    // disabled for the WRONG reason could still make them pass by being enabled
    // once an address is typed.
    const { el, fixture } = await setup(makeApiMock(makeVendor()));
    await openForm(el, fixture);

    expect(buttonByText(el, 'Add the seat')!.disabled).toBe(true);
    typeEmail(el, fixture);
    expect(buttonByText(el, 'Add the seat')!.disabled).toBe(false);
  });

  it('renders the 503 as a configuration fact, not a failure', async () => {
    // `SUPABASE_SERVICE_ROLE_KEY` is legitimately absent on local dev, so 503 is
    // the DEFAULT outcome there — the same seam and the
    // same copy discipline the claim queue already carries.
    const provision = {
      provisionSeat: vi.fn(async () => {
        throw new HttpErrorResponse({ status: 503 });
      }),
    };
    const { el, fixture } = await setup(makeApiMock(makeVendor()), provision);
    await openForm(el, fixture);

    typeEmail(el, fixture);

    buttonByText(el, 'Add the seat')!.click();
    await settle();
    fixture.detectChanges();

    expect(el.textContent).toContain("account service isn't configured");
    expect(el.textContent).toContain('Nothing was changed');
  });

  it('wires every control to a label and a description, under one live region', async () => {
    // Structural a11y, asserted here because `/admin` needs a real admin session
    // and cannot be reached by the axe e2e lane without one. Four properties:
    // both fields are labelled, both carry their hint via aria-describedby, the
    // failure message is an alert, and the PAGE still owns exactly one live
    // region. Child controls feed the page's region through `announce`.
    const { el, fixture } = await setup(makeApiMock(makeVendor()));
    await openForm(el, fixture);

    for (const field of ['detail-provision-email', 'detail-provision-reason']) {
      const input = el.querySelector<HTMLElement>(`#${field}`)!;
      expect(el.querySelector(`label[for="${field}"]`)?.textContent?.trim()).toBeTruthy();
      expect(input.getAttribute('aria-describedby')).toBe(`${field}-hint`);
      expect(el.querySelector(`#${field}-hint`)).toBeTruthy();
    }

    // The control is labelled by the section heading it sits under, so it is not
    // an unnamed region to a screen reader.
    const control = el.querySelector('aec-provision-seat-control > div')!;
    expect(control.getAttribute('aria-labelledby')).toBe('admin-vendor-seats');

    // Still exactly one. The control must not render its own.
    expect(el.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(control.querySelector('[role="status"]')).toBeNull();
  });

  it('still cannot ban, and still cannot manage an entitlement from the control', async () => {
    // The scope boundary, re-asserted now that this section has TWO write
    // actions rather than one. Adding a seat is not verifying a vendor.
    const { el, fixture } = await setup(makeApiMock(makeVendor()));
    await openForm(el, fixture);

    const control = el.querySelector('aec-provision-seat-control')!;
    expect(buttonByText(control as HTMLElement, 'Ban')).toBeUndefined();
    expect(buttonByText(control as HTMLElement, 'Set entitlement')).toBeUndefined();
  });
});

describe('VendorDetail seat revoke focus (AECI-2112, AECI-2549)', () => {
  const OTHER_SEAT = '00000000-0000-4000-8000-000000000021';
  afterEach(clearOverlays);
  const escape = (target: EventTarget) =>
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  async function closed(fixture: { detectChanges(): void }) {
    await dialogCloseDelay();
    await rerenderSeats(fixture);
    await rerenderSeats(fixture);
  }
  async function openFor(fixture: { detectChanges(): void }, el: HTMLElement, seatId: string) {
    const opener = el.querySelector<HTMLButtonElement>(`#seat-revoke-open-${seatId}`)!;
    opener.focus();
    opener.click();
    await rerenderSeats(fixture);
  }

  it('Escape closes the dialog and returns focus to Remove seat', async () => {
    const { el, fixture } = await setup(makeApiMock(makeVendor()));
    await openFor(fixture, el, SEAT_ID);
    escape(revokeReasonBox());
    await closed(fixture);
    expect(seatDialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`seat-revoke-open-${SEAT_ID}`);
  });

  it('cannot be dismissed while the revoke is in flight', async () => {
    let resolve!: () => void;
    const api = makeApiMock(makeVendor());
    api.revokeSeat.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const { el, fixture } = await setup(api);
    await openFor(fixture, el, SEAT_ID);
    typeRevokeReason();
    await rerenderSeats(fixture);
    buttonByText(seatDialog()!, 'Confirm removal')!.click();
    await rerenderSeats(fixture);
    expect(seatDialog()!.getAttribute('aria-busy')).toBe('true');
    escape(revokeReasonBox());
    await closed(fixture);
    expect(seatDialog()).not.toBeNull();
    resolve();
    await rerenderSeats(fixture);
    await closed(fixture);
    expect(seatDialog()).toBeNull();
  });

  it('after a removal, focus goes to the next seat, then to the Seats heading', async () => {
    const { el, fixture } = await setup(
      makeApiMock(
        makeVendor({
          seats: [makeSeat(), makeSeat({ user_id: OTHER_SEAT, display_name: 'Grace Hopper' })],
        }),
      ),
    );
    await openFor(fixture, el, SEAT_ID);
    typeRevokeReason();
    await rerenderSeats(fixture);
    buttonByText(seatDialog()!, 'Confirm removal')!.click();
    await rerenderSeats(fixture);
    await closed(fixture);
    expect(document.activeElement?.id).toBe(`seat-revoke-open-${OTHER_SEAT}`);

    await openFor(fixture, el, OTHER_SEAT);
    typeRevokeReason();
    await rerenderSeats(fixture);
    buttonByText(seatDialog()!, 'Confirm removal')!.click();
    await rerenderSeats(fixture);
    await closed(fixture);
    expect(document.activeElement?.id).toBe('admin-vendor-seats');
  });

  it('a refused revoke stays open and moves focus to its message', async () => {
    const api = makeApiMock(makeVendor());
    api.revokeSeat.mockRejectedValueOnce({ status: 500 });
    const { el, fixture } = await setup(api);
    await openFor(fixture, el, SEAT_ID);
    typeRevokeReason();
    await rerenderSeats(fixture);
    buttonByText(seatDialog()!, 'Confirm removal')!.click();
    await rerenderSeats(fixture);
    await rerenderSeats(fixture);
    expect(seatDialog()).not.toBeNull();
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(document.activeElement?.textContent).toContain('Something went wrong');
  });
});

describe('VendorDetail success focus (AECI-2001)', () => {
  const LICENSE_ID = '00000000-0000-4000-8000-0000000000c1';
  const GRANT_ID = '00000000-0000-4000-8000-0000000000a1';

  async function rerender(fixture: { detectChanges(): void }) {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await settle();
    }
    fixture.detectChanges();
  }
  function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    field.value = value;
    field.dispatchEvent(new Event('input'));
  }
  /** AECI-2549: BrnDialog closes after its 100ms delay, then the page reacts. */
  async function closeDialog(fixture: { detectChanges(): void }) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await rerender(fixture);
  }
  function makeLicense(live = true) {
    return {
      id: LICENSE_ID,
      source: 'invoice' as const,
      starts_at: '2026-10-01T00:00:00.000Z',
      ends_at: '2027-09-30T00:00:00.000Z',
      ended_at: live ? null : '2026-12-01T00:00:00.000Z',
      end_reason: live ? null : ('revoked' as const),
      live,
      reference: 'PO-77',
      assigned_product: null,
      assigned_at: null,
      release_at_renewal: false,
      cancel_at_term_end: false,
      cancel_reason: null,
      stripe_subscription_id: null,
      terms_version: null,
      granted_by: null,
      created_at: '2026-10-01T00:00:00.000Z',
    };
  }
  function makeGrant(status: 'pending_acceptance' | 'withdrawn') {
    return {
      id: GRANT_ID,
      kind: 'grant' as const,
      status,
      source: 'complimentary' as const,
      quantity: 2,
      starts_at: null,
      ends_at: '2027-06-30T00:00:00.000Z',
      reference: null,
      notes: null,
      terms_version: '1.1',
      items: [],
      granted_by: 'admin-1',
      acceptance_id: null,
      acceptance_method: null,
      decided_at: null,
      decided_by: null,
      withdraw_reason: null,
      created_at: '2026-11-10T00:00:00.000Z',
      updated_at: '2026-11-10T00:00:00.000Z',
    };
  }
  /** The Billing tab's write client, as `setup` provided it. Methods added here are
   *  seen by the controls, because `useValue` hands them this same object. */
  function licensesApi(): Record<string, ReturnType<typeof vi.fn>> {
    return TestBed.inject(AdminLicensesApi) as unknown as Record<string, ReturnType<typeof vi.fn>>;
  }

  it('a provision keeps the page on screen and focus on "Add a seat"', async () => {
    const api = makeApiMock(makeVendor());
    const provision = {
      provisionSeat: vi.fn(async () => ({
        user_id: SEAT_ID,
        vendor_id: VENDOR_ID,
        email: 'ops@mindcloud.example',
        identity_outcome: 'invited' as const,
        seat_created: true,
        seat_owner: true,
        banned: false,
        noop: false,
        entitlement_granted: false as const,
        verified: false,
        is_pure_connector_vendor: false,
        product_roles: { application: 3, connector: 1, hybrid: 0, total: 4 },
      })),
    };
    const { el, fixture } = await setup(api, provision);
    const control = el.querySelector('aec-provision-seat-control')!;
    // Hold the refetch, as a real network does, so a "Loading" swap would render.
    let resolveVendor!: (v: AdminVendorDetail) => void;
    api.getVendor.mockReturnValue(new Promise((r) => (resolveVendor = r)));
    buttonByText(el, 'Add a seat')!.click();
    await rerender(fixture);
    type(el.querySelector<HTMLInputElement>('input[type="email"]')!, 'ops@mindcloud.example');
    fixture.detectChanges();
    buttonByText(el, 'Add the seat')!.click();
    await rerender(fixture);

    // Mid-refetch: the same control instance, so the page never blanked to "Loading".
    expect(el.querySelector('aec-provision-seat-control')).toBe(control);
    expect(document.activeElement?.textContent?.trim()).toBe('Add a seat');

    resolveVendor(makeVendor());
    await rerender(fixture);
    expect(api.getVendor).toHaveBeenCalledTimes(2);
    expect(el.querySelector('aec-provision-seat-control')).toBe(control);
    expect(document.activeElement?.textContent?.trim()).toBe('Add a seat');
  });

  it('a failed refetch after a provision says the roster may be stale, and retries', async () => {
    const api = makeApiMock(makeVendor());
    const provision = {
      provisionSeat: vi.fn(async () => ({
        user_id: SEAT_ID,
        vendor_id: VENDOR_ID,
        email: 'ops@mindcloud.example',
        identity_outcome: 'invited' as const,
        seat_created: true,
        seat_owner: true,
        banned: false,
        noop: false,
        entitlement_granted: false as const,
        verified: false,
        is_pure_connector_vendor: false,
        product_roles: { application: 3, connector: 1, hybrid: 0, total: 4 },
      })),
    };
    const { el, fixture } = await setup(api, provision);
    api.getVendor.mockRejectedValueOnce(new HttpErrorResponse({ status: 500 }));
    buttonByText(el, 'Add a seat')!.click();
    await rerender(fixture);
    type(el.querySelector<HTMLInputElement>('input[type="email"]')!, 'ops@mindcloud.example');
    fixture.detectChanges();
    buttonByText(el, 'Add the seat')!.click();
    await rerender(fixture);

    const notice = el.querySelector('[data-testid="seats-refresh-failed"]');
    expect(notice?.getAttribute('role')).toBe('alert');
    expect(notice?.textContent).toContain('It may be out of date.');
    expect(document.activeElement?.textContent?.trim()).toBe('Add a seat');

    buttonByText(el, 'Reload the seat list')!.click();
    await rerender(fixture);
    expect(api.getVendor).toHaveBeenCalledTimes(3);
    expect(el.querySelector('[data-testid="seats-refresh-failed"]')).toBeNull();
  });

  it('a return applies the committed ownership even when the refetch fails', async () => {
    const api = makeApiMock(makeVendor({ owned_at: '2026-10-01T00:00:00.000Z', seats: [] }));
    (api as unknown as Record<string, unknown>)['returnRecords'] = vi.fn(async () => ({
      vendor_id: VENDOR_ID,
      owned_at: null,
      product_ids: [],
      integration_ids: [],
      evidenced_pair_ids: [],
      contests_rerouted: 0,
      discarded_proposal_ids: [],
    }));
    const { el, fixture } = await setup(api);
    api.getVendor.mockRejectedValue(new HttpErrorResponse({ status: 500 }));

    buttonByText(el, 'Return records to AECi')!.click();
    await rerender(fixture);
    type(el.querySelector('aec-return-records-control form textarea')!, 'Approved by mistake');
    fixture.detectChanges();
    buttonByText(el, 'Return the records')!.click();
    await rerender(fixture);

    expect(buttonByText(el, 'Return records to AECi')).toBeUndefined();
    expect(el.textContent).toContain("AECi owns this vendor's records");
    expect(document.activeElement?.id).toBe('admin-vendor-ownership');
  });

  it('a return moves focus to the Record ownership heading', async () => {
    const api = makeApiMock(makeVendor({ owned_at: '2026-10-01T00:00:00.000Z', seats: [] }));
    const returnRecords = vi.fn(async () => ({
      vendor_id: VENDOR_ID,
      owned_at: null,
      product_ids: [],
      integration_ids: [],
      evidenced_pair_ids: [],
      contests_rerouted: 0,
      discarded_proposal_ids: [],
    }));
    (api as unknown as Record<string, unknown>)['returnRecords'] = returnRecords;
    const { el, fixture } = await setup(api);
    api.getVendor.mockResolvedValue(makeVendor({ owned_at: null, seats: [] }));

    buttonByText(el, 'Return records to AECi')!.click();
    await rerender(fixture);
    const form = el.querySelector('aec-return-records-control form')!;
    type(form.querySelector('textarea')!, 'Approved by mistake');
    fixture.detectChanges();
    buttonByText(el, 'Return the records')!.click();
    await rerender(fixture);

    expect(returnRecords).toHaveBeenCalled();
    expect(buttonByText(el, 'Return records to AECi')).toBeUndefined();
    expect(document.activeElement?.id).toBe('admin-vendor-ownership');
  });

  it('a row revoke that leaves the row no action moves focus to the Subscriptions heading', async () => {
    const api = makeApiMock(makeVendor());
    api.getBilling.mockResolvedValue(makeBilling({ licenses: [makeLicense()] }));
    const { el, fixture } = await setup(api, { provisionSeat: vi.fn() }, 'billing');
    licensesApi()['updateLicense'] = vi.fn(async () => ({ license: makeLicense(false) }));
    api.getBilling.mockResolvedValue(makeBilling({ licenses: [makeLicense(false)] }));

    const row = el.querySelector<HTMLElement>('aec-license-row-actions')!;
    buttonByText(row, 'Revoke')!.focus();
    buttonByText(row, 'Revoke')!.click();
    await rerender(fixture);
    // AECI-2549: the revoke form opens in the shared dialog, in the CDK overlay.
    const dialog = document.querySelector<HTMLElement>('[data-testid="license-action-dialog"]')!;
    type(
      dialog.querySelector<HTMLTextAreaElement>(`#license-${LICENSE_ID}-license-reason`)!,
      'Unpaid',
    );
    fixture.detectChanges();
    buttonByText(dialog, 'Confirm revoke')!.click();
    await rerender(fixture);
    await closeDialog(fixture);

    expect(buttonByText(el, 'Revoke')).toBeUndefined();
    expect(document.activeElement?.id).toBe('admin-vendor-billing-licenses');
  });

  it('a clean bulk run moves focus to the Subscriptions heading', async () => {
    const api = makeApiMock(makeVendor());
    api.getBilling.mockResolvedValue(makeBilling({ licenses: [makeLicense()] }));
    const { el, fixture } = await setup(api, { provisionSeat: vi.fn() }, 'billing');
    licensesApi()['updateLicense'] = vi.fn(async () => ({ license: makeLicense(false) }));
    api.getBilling.mockResolvedValue(makeBilling({ licenses: [makeLicense(false)] }));

    el.querySelector<HTMLInputElement>('[data-testid="billing-select-row"]')!.click();
    await rerender(fixture);
    const bar = el.querySelector<HTMLElement>('[data-testid="billing-bulk-bar"]')!;
    buttonByText(bar, 'Revoke')!.click();
    await rerender(fixture);
    type(el.querySelector<HTMLTextAreaElement>(`#vendor-${VENDOR_ID}-bulk-reason`)!, 'Ended');
    fixture.detectChanges();
    buttonByText(el, 'Revoke 1 subscription')!.click();
    await rerender(fixture);

    expect(el.querySelector('[data-testid="billing-bulk-bar"]')).toBeNull();
    expect(document.activeElement?.id).toBe('admin-vendor-billing-licenses');
  });

  it('a withdraw moves focus to the Grants heading', async () => {
    const api = makeApiMock(makeVendor());
    api.getBilling.mockResolvedValue(makeBilling({ grants: [makeGrant('pending_acceptance')] }));
    const { el, fixture } = await setup(api, { provisionSeat: vi.fn() }, 'billing');
    licensesApi()['withdrawLicenseGrant'] = vi.fn(async () => ({
      grant: makeGrant('withdrawn'),
    }));
    api.getBilling.mockResolvedValue(makeBilling({ grants: [makeGrant('withdrawn')] }));

    buttonByText(el, 'Withdraw')!.focus();
    buttonByText(el, 'Withdraw')!.click();
    await rerender(fixture);
    // AECI-2549: the withdraw form opens in the shared dialog, in the CDK overlay.
    const dialog = document.querySelector<HTMLElement>('[data-testid="grant-withdraw-dialog"]')!;
    type(
      dialog.querySelector<HTMLTextAreaElement>('[data-testid="grant-withdraw-reason"]')!,
      'Typo',
    );
    fixture.detectChanges();
    buttonByText(dialog, 'Confirm withdraw')!.click();
    await rerender(fixture);
    await closeDialog(fixture);

    expect(buttonByText(el, 'Withdraw')).toBeUndefined();
    expect(document.activeElement?.id).toBe('admin-vendor-billing-grants');
  });

  it('never pulls focus back from where the operator moved it', async () => {
    const api = makeApiMock(makeVendor());
    api.getBilling.mockResolvedValue(makeBilling({ licenses: [makeLicense()] }));
    const { el, fixture } = await setup(api, { provisionSeat: vi.fn() }, 'billing');
    let resolveBilling!: (b: AdminVendorBillingResponse) => void;
    api.getBilling.mockReturnValue(new Promise((r) => (resolveBilling = r)));

    void fixture.componentInstance['onLicenseChanged']('admin-vendor-billing-licenses');
    const elsewhere = el.querySelector<HTMLButtonElement>('aec-license-row-actions button')!;
    elsewhere.focus();
    resolveBilling(makeBilling({ licenses: [makeLicense()] }));
    await rerender(fixture);

    expect(document.activeElement).toBe(elsewhere);
  });
});
