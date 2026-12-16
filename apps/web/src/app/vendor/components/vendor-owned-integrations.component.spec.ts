/**
 * AECI-1089 — the owner's rows outside the attestable list, with a Claim action
 * (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5 and §6.15).
 *
 * What these pin:
 *   1. Only the rows that touch this product, plus rows that touch none of the
 *      vendor's products, are listed. Nothing renders when there are none.
 *   2. Each row offers exactly what its state allows: Claim, Edit, or a status line
 *      with no action. A connector-delivered row takes the same on any plan
 *      (ruling 14, AECI-1663).
 *   3. A claim announces, revalidates `integrations` and moves focus to the row's
 *      status line. A refusal renders its own sentence in a `role="alert"`.
 *   4. AECI-1090: a claimed row offers Edit details. The form starts at the values on
 *      record, leaves out the frozen type on a connector-delivered row, sends only
 *      what changed framed against product_a, and returns focus to its trigger.
 */
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import {
  EnvironmentInjector,
  Injector,
  createComponent,
  provideZonelessChangeDetection,
} from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OwnedIntegration } from '@aeci/shared';

import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorApi } from '../vendor-api';
import {
  VENDOR_ME_FIXTURE,
  VENDOR_ME_UNVERIFIED_FIXTURE,
  VENDOR_OWNED_INTEGRATIONS_FIXTURE,
  VENDOR_ME_SYNC_SERVICE_FIXTURE,
  VENDOR_SYNC_OWNED_FIXTURE,
  SYNC_SERVICE_PRODUCT,
} from '../vendor-fixtures';
import { VendorPortalStore } from '../vendor-portal-store';

import { VendorOwnedIntegrations, ownedRowsForProduct } from './vendor-owned-integrations';
import { expectVendorDocsLink } from './vendor-docs-link.testing';
import { VENDOR_RETIRE_CONFIRM_START_OPEN } from './vendor-owned-retire';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

const PRIMARY = VENDOR_ME_FIXTURE.products[0]!.id;
const UNCLAIMED = VENDOR_OWNED_INTEGRATIONS_FIXTURE[0]!;
const CLAIMED = VENDOR_OWNED_INTEGRATIONS_FIXTURE[1]!;

/** A pair on products the vendor does not list at all: a third party's row. */
const ELSEWHERE: OwnedIntegration = {
  ...UNCLAIMED,
  id: '00000000-0000-4000-8000-0000000059f1',
  name: 'Elsewhere',
  product_a: { id: 'p-x', slug: 'x', name: 'X', logo_url: null },
  product_b: { id: 'p-y', slug: 'y', name: 'Y', logo_url: null },
  connector: { id: 'p-z', slug: 'z', name: 'Z', logo_url: null },
};

let api: {
  claimIntegration: ReturnType<typeof vi.fn>;
  updateIntegration: ReturnType<typeof vi.fn>;
  getIntegrations: ReturnType<typeof vi.fn>;
  getContests: ReturnType<typeof vi.fn>;
};

function apiError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
}

beforeEach(() => {
  TestBed.resetTestingModule();
  api = {
    claimIntegration: vi.fn(),
    updateIntegration: vi.fn(),
    getIntegrations: vi.fn().mockResolvedValue({
      integrations: [],
      owned: [...VENDOR_OWNED_INTEGRATIONS_FIXTURE],
    }),
    getContests: vi.fn().mockResolvedValue({ submitted: [], received: [] }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      provideRouter([]),
      { provide: VendorApi, useValue: api as unknown as VendorApi },
      VendorPortalStore,
    ],
  });
  TestBed.inject(VendorPortalStore).seed(VENDOR_ME_FIXTURE);
});
afterEach(() => vi.restoreAllMocks());

async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await flush();
  }
  fixture.detectChanges();
}

async function create(
  owned: readonly OwnedIntegration[] = VENDOR_OWNED_INTEGRATIONS_FIXTURE,
  productId = PRIMARY,
): Promise<ComponentFixture<VendorOwnedIntegrations>> {
  api.getIntegrations.mockResolvedValue({ integrations: [], owned: [...owned] });
  await TestBed.inject(VendorPortalStore).revalidate(['integrations']);
  const fixture = TestBed.createComponent(VendorOwnedIntegrations);
  fixture.componentRef.setInput('contextProductId', productId);
  await settle(fixture);
  return fixture;
}

const el = (fixture: ComponentFixture<unknown>) => fixture.nativeElement as HTMLElement;
const rowEl = (fixture: ComponentFixture<unknown>, id: string) =>
  el(fixture).querySelector(`[data-owned-row="${id}"]`) as HTMLElement | null;

describe('ownedRowsForProduct', () => {
  const vendorProducts = new Set([PRIMARY]);

  it('keeps rows touching the product as an endpoint or the connector', () => {
    const asConnector = { ...ELSEWHERE, connector: { ...ELSEWHERE.connector!, id: PRIMARY } };
    expect(ownedRowsForProduct([UNCLAIMED, asConnector], PRIMARY, vendorProducts)).toEqual([
      UNCLAIMED,
      asConnector,
    ]);
  });

  it('keeps a row touching none of the vendor’s products on every tab', () => {
    expect(ownedRowsForProduct([ELSEWHERE], 'another-tab', vendorProducts)).toEqual([ELSEWHERE]);
  });

  it('drops a row that belongs on another of the vendor’s tabs', () => {
    expect(ownedRowsForProduct([UNCLAIMED], 'another-tab', vendorProducts)).toEqual([]);
  });
});

describe('VendorOwnedIntegrations — what it shows', () => {
  it('renders nothing when the vendor owns no rows here', async () => {
    const fixture = await create([]);
    expect(el(fixture).querySelector('section')).toBeNull();
  });

  it('lists the rows under one labelled section', async () => {
    const fixture = await create();
    const section = el(fixture).querySelector('section')!;
    expect(section.getAttribute('aria-labelledby')).toBe('vendor-owned-heading');
    expect(el(fixture).querySelector('#vendor-owned-heading')!.textContent).toContain(
      'Integrations your company offers',
    );
    expect(rowEl(fixture, UNCLAIMED.id)).not.toBeNull();
    expect(rowEl(fixture, CLAIMED.id)).not.toBeNull();
  });

  it('starts each row collapsed, its title, route and status shown, and opens it on a press', async () => {
    const fixture = await create();
    const row = rowEl(fixture, CLAIMED.id)!;
    const toggle = row.querySelector<HTMLButtonElement>('[data-testid="owned-row-toggle"]')!;
    const panel = row.querySelector<HTMLElement>(`[id="${toggle.getAttribute('aria-controls')}"]`)!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(panel.hidden).toBe(true);
    expect(
      row.querySelector<HTMLElement>('[data-testid="owned-status"]')!.closest('[hidden]'),
    ).toBeNull();
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector('[data-testid="owned-detail-link"]')).not.toBeNull();
  });

  it('puts the status line inside the clickable header, and holds the header fill while open', async () => {
    const fixture = await create();
    const row = rowEl(fixture, CLAIMED.id)!;
    const header = row.querySelector<HTMLElement>('[data-testid="owned-row-header"]')!;
    expect(header.querySelector('[data-testid="owned-status"]')).not.toBeNull();
    expect(header.querySelector('[data-testid="owned-row-toggle"]')).not.toBeNull();
    expect(header.className).toContain('hover:bg-(--surface-sunken)');
    expect(header.className).not.toContain(' bg-(--surface-sunken-hover)');
    row.querySelector<HTMLButtonElement>('[data-testid="owned-row-toggle"]')!.click();
    fixture.detectChanges();
    // Open is a step darker than the hover fill, so it reads as the panel's header.
    expect(header.className).toContain(' bg-(--surface-sunken-hover)');
    expect(header.className).toContain('border-b');
    expect(row.querySelector('[data-testid="owned-row-toggle"] .rotate-180')).not.toBeNull();
  });

  it("opens the row the preview's ?retire= names, so its confirmation is visible", async () => {
    api.getIntegrations.mockResolvedValue({
      integrations: [],
      owned: [...VENDOR_OWNED_INTEGRATIONS_FIXTURE],
    });
    await TestBed.inject(VendorPortalStore).revalidate(['integrations']);
    // The token is the preview's, read once at construction: give this instance its own.
    const ref = createComponent(VendorOwnedIntegrations, {
      environmentInjector: TestBed.inject(EnvironmentInjector),
      elementInjector: Injector.create({
        providers: [{ provide: VENDOR_RETIRE_CONFIRM_START_OPEN, useValue: CLAIMED.id }],
      }),
    });
    ref.setInput('contextProductId', PRIMARY);
    for (let i = 0; i < 3; i++) {
      ref.changeDetectorRef.detectChanges();
      await flush();
    }
    ref.changeDetectorRef.detectChanges();
    const host = ref.location.nativeElement as HTMLElement;
    const toggle = (id: string) =>
      host.querySelector(`[data-owned-row="${id}"] [data-testid="owned-row-toggle"]`)!;
    expect(toggle(CLAIMED.id).getAttribute('aria-expanded')).toBe('true');
    expect(toggle(UNCLAIMED.id).getAttribute('aria-expanded')).toBe('false');
    ref.destroy();
  });

  it('names the route, and falls back to the two product names for an untitled row', async () => {
    const fixture = await create();
    expect(rowEl(fixture, UNCLAIMED.id)!.textContent).toContain('through Agave ERP Sync');
    expect(rowEl(fixture, CLAIMED.id)!.querySelector('h3')!.textContent).toContain(
      'Summit Model Coordination and Autodesk Build',
    );
  });

  it('says only the other side is told when the vendor makes one of the products', async () => {
    const fixture = await create();
    // UNCLAIMED joins the vendor's primary product, so only the other vendor is told.
    expect(
      rowEl(fixture, UNCLAIMED.id)!.querySelector('[data-testid="claim-hint"]')!.textContent,
    ).toContain("The other product's vendor is told");
  });

  it('says both sides are told when the vendor makes neither product', async () => {
    const fixture = await create([ELSEWHERE]);
    expect(
      rowEl(fixture, ELSEWHERE.id)!.querySelector('[data-testid="claim-hint"]')!.textContent,
    ).toContain('The vendors of both products are told');
  });

  it('does not claim every row is connector-delivered', async () => {
    const fixture = await create();
    const intro = el(fixture).querySelector('section p')!.textContent!;
    expect(intro).not.toContain('Each one is delivered through a connector');
    expect(intro).toContain('connect products your company does not make');
  });

  it('offers Claim on an unclaimed row with an active plan, and Edit on a claimed one', async () => {
    const fixture = await create();
    expect(
      rowEl(fixture, UNCLAIMED.id)!.querySelector('[data-testid="claim-owned-integration"]'),
    ).not.toBeNull();
    const claimed = rowEl(fixture, CLAIMED.id)!;
    expect(claimed.querySelector('[data-testid="claim-owned-integration"]')).toBeNull();
    expect(claimed.querySelector('[data-testid="edit-owned-integration"]')).not.toBeNull();
    expect(claimed.textContent).toContain('Your company owns this integration');
  });

  // AECI-1663 (ruling 14): the seat is the whole gate on a connector-delivered row.
  it('offers a Free-plan owner Claim on a connector-delivered row', async () => {
    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_UNVERIFIED_FIXTURE);
    const fixture = await create();
    expect(UNCLAIMED.connector_powered).toBe(true);
    const row = rowEl(fixture, UNCLAIMED.id)!;
    expect(row.querySelector('[data-testid="claim-owned-integration"]')).not.toBeNull();
    expect(row.textContent).not.toContain('active plan');
  });

  it('offers Claim without a plan on an owned row that is not connector-delivered', async () => {
    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_UNVERIFIED_FIXTURE);
    const plain = { ...UNCLAIMED, anchor: 'integration' as const, connector_powered: false };
    const fixture = await create([plain]);
    expect(
      rowEl(fixture, plain.id)!.querySelector('[data-testid="claim-owned-integration"]'),
    ).not.toBeNull();
  });

  it('says who retired a retired row, and offers nothing', async () => {
    const retired = {
      ...CLAIMED,
      retired_at: '2026-09-22T00:00:00.000Z',
      retired_by: 'aeci' as const,
    };
    const fixture = await create([retired]);
    const row = rowEl(fixture, retired.id)!;
    expect(row.textContent).toContain('AEC Integrations retired this integration');
    expect(row.querySelector('button:not([data-testid="owned-row-toggle"])')).toBeNull();
  });
});

describe('VendorOwnedIntegrations — the claim', () => {
  it('claims, announces, revalidates and moves focus to the Edit trigger that replaced it', async () => {
    const fixture = await create();
    api.claimIntegration.mockResolvedValue({});
    api.getIntegrations.mockResolvedValue({
      integrations: [],
      owned: [{ ...UNCLAIMED, claimed_at: '2026-09-23T00:00:00.000Z' }, CLAIMED],
    });
    const announce = vi.spyOn(TestBed.inject(VendorPortalAnnouncer), 'announce');

    rowEl(fixture, UNCLAIMED.id)!
      .querySelector<HTMLButtonElement>('[data-testid="claim-owned-integration"]')!
      .click();
    await settle(fixture);

    expect(api.claimIntegration).toHaveBeenCalledWith(UNCLAIMED.id);
    expect(announce).toHaveBeenCalledWith(expect.stringContaining('You claimed this integration'));
    const row = rowEl(fixture, UNCLAIMED.id)!;
    expect(row.querySelector('[data-testid="claim-owned-integration"]')).toBeNull();
    // AECI-1090: a claimed row offers Edit, so focus lands on it.
    expect(document.activeElement).toBe(
      row.querySelector('[data-testid="edit-owned-integration"]'),
    );
  });

  it('moves focus to the status line when the refetched row offers no Edit', async () => {
    const fixture = await create();
    api.claimIntegration.mockResolvedValue({});
    // AECi retired the row between the claim and the refetch: no Edit on the row.
    api.getIntegrations.mockResolvedValue({
      integrations: [],
      owned: [
        {
          ...UNCLAIMED,
          claimed_at: '2026-09-23T00:00:00.000Z',
          retired_at: '2026-09-23T00:00:01.000Z',
          retired_by: 'aeci',
        },
        CLAIMED,
      ],
    });
    rowEl(fixture, UNCLAIMED.id)!
      .querySelector<HTMLButtonElement>('[data-testid="claim-owned-integration"]')!
      .click();
    await settle(fixture);
    const row = rowEl(fixture, UNCLAIMED.id)!;
    expect(row.querySelector('button:not([data-testid="owned-row-toggle"])')).toBeNull();
    expect(document.activeElement).toBe(row.querySelector('[data-testid="owned-status"]'));
  });

  it.each([
    ['INTEGRATION_ALREADY_CLAIMED', 409, 'already claimed'],
    ['INTEGRATION_CHANGED_WHILE_SAVING', 409, 'changed while you were claiming'],
    ['INTEGRATION_NOT_OWNER', 403, 'Another company'],
    ['RATE_LIMITED', 429, 'Too many requests'],
  ])('renders %s in an alert on that row', async (code, status, text) => {
    const fixture = await create();
    api.claimIntegration.mockRejectedValue(apiError(status, code));
    rowEl(fixture, UNCLAIMED.id)!
      .querySelector<HTMLButtonElement>('[data-testid="claim-owned-integration"]')!
      .click();
    await settle(fixture);
    const alert = rowEl(fixture, UNCLAIMED.id)!.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(text);
  });
});

describe('VendorOwnedIntegrations — the edit (AECI-1090)', () => {
  const trigger = (fixture: ComponentFixture<unknown>) =>
    rowEl(fixture, CLAIMED.id)!.querySelector<HTMLButtonElement>(
      '[data-testid="edit-owned-integration"]',
    )!;
  const field = (fixture: ComponentFixture<unknown>, name: string) =>
    rowEl(fixture, CLAIMED.id)!.querySelector<HTMLInputElement>(`[id$="-${name}"]`);

  async function open(): Promise<ComponentFixture<VendorOwnedIntegrations>> {
    const fixture = await create();
    trigger(fixture).click();
    await settle(fixture);
    return fixture;
  }

  it('opens the form at the values on record, without the frozen type', async () => {
    const fixture = await open();
    expect(trigger(fixture).getAttribute('aria-expanded')).toBe('true');
    expect(field(fixture, 'name')!.value).toBe(CLAIMED.contestable_fields['name']);
    expect(field(fixture, 'maturity')!.value).toBe('GA');
    expect(field(fixture, 'mechanism_kind')).toBeNull();
    expect(
      rowEl(fixture, CLAIMED.id)!.querySelector('[data-testid="edit-frozen-type"]'),
    ).not.toBeNull();
  });

  it('sends only what changed, framed against product_a, then closes and restores focus', async () => {
    api.updateIntegration.mockResolvedValue({});
    const announce = vi.spyOn(TestBed.inject(VendorPortalAnnouncer), 'announce');
    const fixture = await open();
    const input = field(fixture, 'maturity')!;
    input.value = 'Beta';
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
    rowEl(fixture, CLAIMED.id)!.querySelector('form')!.dispatchEvent(new Event('submit'));
    await settle(fixture);
    expect(api.updateIntegration).toHaveBeenCalledWith(CLAIMED.id, {
      maturity: 'Beta',
      context_product_id: CLAIMED.product_a.id,
    });
    expect(announce).toHaveBeenCalledWith(expect.stringContaining('live on the public'));
    expect(rowEl(fixture, CLAIMED.id)!.querySelector('form')).toBeNull();
    expect(document.activeElement).toBe(trigger(fixture));
  });

  it('closes on Escape, as Cancel does, and restores focus to Edit (AECI-2133)', async () => {
    const fixture = await open();
    field(fixture, 'maturity')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle(fixture);
    expect(rowEl(fixture, CLAIMED.id)!.querySelector('form')).toBeNull();
    expect(document.activeElement).toBe(trigger(fixture));
    expect(api.updateIntegration).not.toHaveBeenCalled();
  });

  it('keeps the form open with the refusal in an alert', async () => {
    api.updateIntegration.mockRejectedValue(apiError(403, 'INTEGRATION_NOT_OWNER'));
    const fixture = await open();
    const input = field(fixture, 'maturity')!;
    input.value = 'Beta';
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
    rowEl(fixture, CLAIMED.id)!.querySelector('form')!.dispatchEvent(new Event('submit'));
    await settle(fixture);
    const alert = rowEl(fixture, CLAIMED.id)!.querySelector('form [role="alert"]');
    expect(alert!.textContent).toContain('no longer recorded as the owner');
  });

  it('offers a Free-plan owner Edit and Retire on a claimed connector-delivered row', async () => {
    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_UNVERIFIED_FIXTURE);
    const fixture = await create();
    expect(CLAIMED.connector_powered).toBe(true);
    const row = rowEl(fixture, CLAIMED.id)!;
    expect(row.querySelector('[data-testid="edit-owned-integration"]')).not.toBeNull();
    expect(row.querySelector('[data-testid="owned-retire-trigger"]')).not.toBeNull();
    expect(row.textContent).not.toContain('active plan');
  });

  it('offers Edit with the type on a claimed owned row that is not connector-delivered', async () => {
    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_UNVERIFIED_FIXTURE);
    const ordinary: OwnedIntegration = {
      ...CLAIMED,
      anchor: 'integration',
      mechanism_kind: 'api',
      connector_powered: false,
      contestable_fields: { ...CLAIMED.contestable_fields, mechanism_kind: 'api' },
    };
    const fixture = await create([ordinary]);
    trigger(fixture).click();
    await settle(fixture);
    expect(field(fixture, 'mechanism_kind')).not.toBeNull();
  });
});

describe('VendorOwnedIntegrations: the guide link (AECI-1253)', () => {
  it('links Owning an integration under the intro', async () => {
    expectVendorDocsLink(el(await create()), 'owning-an-integration');
  });
});

describe('VendorOwnedIntegrations — the detail link (AECI-2045)', () => {
  it('links each row to its own page, naming the integration', async () => {
    const fixture = await create();
    const link = rowEl(fixture, CLAIMED.id)!.querySelector(
      '[data-testid="owned-detail-link"]',
    ) as HTMLAnchorElement;
    expect(link.textContent?.trim()).toBe('Open details');
    expect(link.getAttribute('href')).toMatch(new RegExp(`/integrations/${CLAIMED.id}$`));
    expect(link.getAttribute('aria-label')).toBe(
      'Open details: Summit Model Coordination and Autodesk Build',
    );
  });

  it('names the Sync Service in the intro on a Sync Service tab', async () => {
    TestBed.inject(VendorPortalStore).seed(VENDOR_ME_SYNC_SERVICE_FIXTURE);
    const fixture = await create(VENDOR_SYNC_OWNED_FIXTURE, SYNC_SERVICE_PRODUCT.id);
    expect(el(fixture).textContent).toContain('because your Sync Service delivers them');
  });
});
