/**
 * AECI-1238 — "Listing visibility" on the Vendor tab (§11d.6) and the shared
 * two-step `ListingHideForm` it opens.
 *
 * The load-bearing assertions: nothing is sent from step 1, a complaint without a
 * source never reaches step 2, the confirm step names exactly the products that
 * move (and counts the ones that stay hidden on their own), and a 409 that means
 * the listing moved hands the host a reload.
 *
 * AECI-2483: the form opens in the console's form dialog, never under the card. The
 * overlay renders into the CDK container on `document.body`. It opens on its title,
 * cannot be dismissed while the write is in flight, and announces only once closed.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminListingHide, AdminListingHideProduct, AdminVendorDetail } from '@aeci/shared';

import { AdminVendorsApi } from './admin-vendors-api';
import { VendorListingVisibility } from './vendor-listing-visibility';

const VENDOR_ID = '00000000-0000-4000-8000-000000000010';
const HIDE_ID = '00000000-0000-4000-8000-000000000070';

function product(over: Partial<AdminListingHideProduct>): AdminListingHideProduct {
  return {
    id: '00000000-0000-4000-8000-000000000031',
    slug: 'revit',
    name: 'Revit',
    hidden_at: null,
    hidden_with_vendor: false,
    ...over,
  };
}

const PRODUCTS: AdminListingHideProduct[] = [
  product({ id: '00000000-0000-4000-8000-000000000031', slug: 'acc', name: 'ACC' }),
  product({ id: '00000000-0000-4000-8000-000000000032', slug: 'revit', name: 'Revit' }),
  product({
    id: '00000000-0000-4000-8000-000000000033',
    slug: 'old',
    name: 'Old Tool',
    hidden_at: '2026-10-01T00:00:00.000Z',
  }),
];

function makeHide(over: Partial<AdminListingHide> = {}): AdminListingHide {
  return {
    id: HIDE_ID,
    entity_type: 'vendor',
    entity_id: VENDOR_ID,
    parent_id: null,
    kind: 'complaint_under_review',
    reason: 'A complaint names this listing.',
    internal_note: 'Ticket 42.',
    received_at: '2026-11-08',
    source_url: 'https://example.com/complaint',
    set_by: null,
    set_at: '2026-11-09T12:00:00.000Z',
    restored_by: null,
    restored_at: null,
    restore_reason: null,
    ...over,
  };
}

function makeVendor(over: Partial<AdminVendorDetail> = {}): AdminVendorDetail {
  return {
    id: VENDOR_ID,
    company_name: 'Autodesk, Inc.',
    listing_hide: null,
    listing_hide_products: PRODUCTS,
    ...over,
  } as AdminVendorDetail;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));

let api: {
  hideVendor: ReturnType<typeof vi.fn>;
  restoreVendor: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  TestBed.resetTestingModule();
  api = {
    hideVendor: vi.fn(async () => ({
      entity_type: 'vendor',
      entity_id: VENDOR_ID,
      hidden_at: '2026-11-09T12:00:00.000Z',
      hide: makeHide(),
      product_ids: [],
    })),
    restoreVendor: vi.fn(async () => ({
      entity_type: 'vendor',
      entity_id: VENDOR_ID,
      hidden_at: null,
      hide: null,
      product_ids: [],
    })),
  };
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), { provide: AdminVendorsApi, useValue: api }],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

async function setup(vendor: AdminVendorDetail) {
  const fixture = TestBed.createComponent(VendorListingVisibility);
  fixture.componentRef.setInput('vendor', vendor);
  fixture.componentRef.setInput('idPrefix', 'detail');
  const changed = vi.fn();
  const announce = vi.fn();
  fixture.componentInstance.changed.subscribe(changed);
  fixture.componentInstance.announce.subscribe(announce);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement, changed, announce };
}

async function render(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await flush();
  }
}

/** The dialog renders into the CDK overlay on `document.body`. */
function dialog(): HTMLElement | null {
  return document.querySelector('[data-testid="listing-visibility-dialog"]');
}

/** Click the card's opener and wait for the dialog. */
async function open(fixture: ComponentFixture<unknown>, el: HTMLElement, label: string) {
  const opener = button(el, label);
  opener.focus();
  opener.click();
  await render(fixture);
  return dialog()!;
}

async function closed(fixture: ComponentFixture<unknown>): Promise<void> {
  await closeDelay();
  await render(fixture);
}

function button(el: Element, text: string): HTMLButtonElement {
  const found = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.replace(/\s+/g, ' ').trim() === text,
  );
  if (!found) throw new Error(`No button "${text}"`);
  return found as HTMLButtonElement;
}

function type(el: Element, id: string, value: string): void {
  const field = el.querySelector(`#${id}`) as HTMLInputElement | HTMLTextAreaElement;
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

function squash(el: Element | null): string {
  return el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

describe('VendorListingVisibility', () => {
  it('says the company is on the public site and offers the hide', async () => {
    const { el } = await setup(makeVendor());
    expect(squash(el)).toContain('On the public site.');
    expect(button(el, 'Hide from the public site').getAttribute('aria-haspopup')).toBe('dialog');
    expect(el.querySelector('[data-testid="listing-hide-form"]')).toBeNull();
    expect(dialog()).toBeNull();
  });

  it('opens the form in a dialog on its title, with nothing under the card (AECI-2483)', async () => {
    const { fixture, el } = await setup(makeVendor());
    const d = await open(fixture, el, 'Hide from the public site');
    expect(squash(d.querySelector('h2'))).toBe('Hide Autodesk, Inc. from the public site');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.querySelector('[data-testid="listing-hide-form"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="listing-hide-form"]')).toBeNull();
    // The opener stays on the card while the dialog is open.
    expect(el.querySelector('#detail-listing-visibility-action')).not.toBeNull();
  });

  it('refuses step 1 without a kind, a reason and, for a complaint, a source link', async () => {
    const { fixture, el } = await setup(makeVendor());
    const d = await open(fixture, el, 'Hide from the public site');
    // The received date defaults to today.
    const received = d.querySelector('#detail-vendor-listing-received') as HTMLInputElement;
    expect(received.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    button(d, 'Continue').click();
    await render(fixture);
    expect(squash(d)).toContain('Choose why the listing is hidden.');
    expect(squash(d)).toContain('Enter a reason for the vendor.');

    (
      d.querySelector('#detail-vendor-listing-kind-complaint_under_review') as HTMLInputElement
    ).click();
    type(d, 'detail-vendor-listing-reason', 'A complaint names this listing.');
    await render(fixture);
    button(d, 'Continue').click();
    await render(fixture);
    expect(squash(d)).toContain('A complaint under review needs the link to the public source.');
    expect(d.querySelector('[data-testid="listing-hide-confirm-heading"]')).toBeNull();

    type(d, 'detail-vendor-listing-source', 'http://example.com/complaint');
    await render(fixture);
    button(d, 'Continue').click();
    await render(fixture);
    expect(squash(d)).toContain('Use an https:// link.');
    expect(api.hideVendor).not.toHaveBeenCalled();
  });

  it('confirms with the products that go down, sends the hide, closes, then announces', async () => {
    const { fixture, el, changed, announce } = await setup(makeVendor());
    const d = await open(fixture, el, 'Hide from the public site');
    (d.querySelector('#detail-vendor-listing-kind-lawful_order') as HTMLInputElement).click();
    type(d, 'detail-vendor-listing-received', '2026-11-08');
    type(d, 'detail-vendor-listing-reason', 'A court order names this listing.');
    type(d, 'detail-vendor-listing-note', 'Order 7.');
    await render(fixture);
    button(d, 'Continue').click();
    await render(fixture);

    expect(squash(d.querySelector('[data-testid="listing-hide-confirm-heading"]'))).toBe(
      'Hide Autodesk, Inc. from the public site?',
    );
    const impact = d.querySelector('[data-testid="listing-visibility-impact"]');
    expect(squash(impact)).toContain('2 products are also hidden:');
    expect([...(impact?.querySelectorAll('li') ?? [])].map((li) => squash(li))).toEqual([
      'ACC',
      'Revit',
    ]);
    expect(squash(impact)).toContain('1 product is already hidden on its own and stays hidden.');
    // Step 2 is the only place a request leaves from.
    expect(api.hideVendor).not.toHaveBeenCalled();

    button(d, 'Hide from the public site').click();
    await render(fixture);
    expect(api.hideVendor).toHaveBeenCalledWith(VENDOR_ID, {
      kind: 'lawful_order',
      reason: 'A court order names this listing.',
      internalNote: 'Order 7.',
      receivedAt: '2026-11-08',
      sourceUrl: null,
    });
    // Not announced while the dialog is still open: the page is hidden behind it.
    expect(announce).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(expect.stringContaining('Listing hidden.'));
    expect(document.activeElement?.id).toBe('detail-listing-visibility-action');
  });

  it('shows the hide, and its restore lists the products that come back', async () => {
    const vendor = makeVendor({
      listing_hide: makeHide(),
      listing_hide_products: [
        product({
          id: '00000000-0000-4000-8000-000000000031',
          name: 'ACC',
          hidden_at: '2026-11-09T12:00:00.000Z',
          hidden_with_vendor: true,
        }),
        product({
          id: '00000000-0000-4000-8000-000000000033',
          name: 'Old Tool',
          hidden_at: '2026-10-01T00:00:00.000Z',
        }),
      ],
    });
    const { fixture, el, changed } = await setup(vendor);
    const state = squash(el.querySelector('[data-testid="listing-visibility-hidden"]'));
    expect(state).toContain('Hidden from the public site since');
    expect(state).toContain('Complaint under review');
    expect(state).toContain('A complaint names this listing.');
    expect(state).toContain('Ticket 42.');
    expect(
      el.querySelector('[data-testid="listing-visibility-source"]')?.getAttribute('href'),
    ).toBe('https://example.com/complaint');

    const d = await open(fixture, el, 'Restore the listing');
    expect(squash(d.querySelector('h2'))).toBe('Restore Autodesk, Inc. to the public site');
    // A restore asks only for the reason pair.
    expect(d.querySelector('#detail-vendor-listing-kind-lawful_order')).toBeNull();
    type(d, 'detail-vendor-listing-reason', 'The complaint was withdrawn.');
    await render(fixture);
    button(d, 'Continue').click();
    await render(fixture);
    const impact = d.querySelector('[data-testid="listing-visibility-impact"]');
    expect(squash(impact)).toContain('1 product comes back with it:');
    expect([...(impact?.querySelectorAll('li') ?? [])].map((li) => squash(li))).toEqual(['ACC']);
    expect(squash(impact)).toContain('1 product is already hidden on its own and stays hidden.');

    button(d, 'Put back on the public site').click();
    await render(fixture);
    expect(api.restoreVendor).toHaveBeenCalledWith(VENDOR_ID, 'The complaint was withdrawn.', '');
    await closed(fixture);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('closes, announces and hands the host a reload when the listing moved under the operator', async () => {
    api.hideVendor.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'LISTING_HIDDEN', message: 'Already hidden.' } },
      }),
    );
    const { fixture, el, changed, announce } = await setup(makeVendor());
    const d = await open(fixture, el, 'Hide from the public site');
    (d.querySelector('#detail-vendor-listing-kind-defunct') as HTMLInputElement).click();
    type(d, 'detail-vendor-listing-reason', 'The company closed.');
    await render(fixture);
    button(d, 'Continue').click();
    await render(fixture);
    button(d, 'Hide from the public site').click();
    await render(fixture);
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(announce).toHaveBeenCalledWith(
      'This listing is already hidden. The page has been reloaded.',
    );
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog open with the error on a refusal that is not a state change', async () => {
    api.hideVendor.mockRejectedValue(
      new HttpErrorResponse({ status: 500, error: { error: { code: 'INTERNAL' } } }),
    );
    const { fixture, el, changed, announce } = await setup(makeVendor());
    const d = await open(fixture, el, 'Hide from the public site');
    (d.querySelector('#detail-vendor-listing-kind-defunct') as HTMLInputElement).click();
    type(d, 'detail-vendor-listing-reason', 'The company closed.');
    await render(fixture);
    button(d, 'Continue').click();
    await render(fixture);
    button(d, 'Hide from the public site').click();
    await render(fixture);
    await closeDelay();
    await render(fixture);
    expect(dialog()).not.toBeNull();
    expect(squash(d.querySelector('[role="alert"]'))).toBe(
      'Could not save the change. Nothing was saved. Try again.',
    );
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(changed).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
  });
});

describe('VendorListingVisibility focus (AECI-2112, AECI-2483)', () => {
  const escape = (target: EventTarget) =>
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );

  async function toConfirm(fixture: ComponentFixture<unknown>, el: HTMLElement) {
    const d = await open(fixture, el, 'Hide from the public site');
    (d.querySelector('#detail-vendor-listing-kind-defunct') as HTMLInputElement).click();
    type(d, 'detail-vendor-listing-reason', 'The company closed.');
    await render(fixture);
    button(d, 'Continue').click();
    await render(fixture);
    return d;
  }

  it('Escape closes the dialog and returns focus to its opener', async () => {
    const { fixture, el, announce } = await setup(makeVendor());
    const d = await open(fixture, el, 'Hide from the public site');
    escape(d.querySelector('#detail-vendor-listing-reason')!);
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe('detail-listing-visibility-action');
    expect(announce).not.toHaveBeenCalled();
  });

  it('Cancel closes the dialog and returns focus to its opener', async () => {
    const { fixture, el, changed } = await setup(makeVendor());
    const d = await open(fixture, el, 'Hide from the public site');
    button(d, 'Cancel').click();
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe('detail-listing-visibility-action');
    expect(changed).not.toHaveBeenCalled();
  });

  it('cannot be dismissed while the hide is in flight', async () => {
    let resolve!: (v: unknown) => void;
    api.hideVendor.mockReturnValue(new Promise((r) => (resolve = r)));
    const { fixture, el } = await setup(makeVendor());
    const d = await toConfirm(fixture, el);
    button(d, 'Hide from the public site').click();
    await render(fixture);
    expect(d.getAttribute('aria-busy')).toBe('true');
    expect(d.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
    escape(d.querySelector('[data-testid="listing-hide-confirm-heading"]')!);
    await closeDelay();
    await render(fixture);
    expect(dialog()).not.toBeNull();
    resolve({ entity_type: 'vendor', entity_id: VENDOR_ID, hide: makeHide(), product_ids: [] });
    await render(fixture);
    await closed(fixture);
    expect(dialog()).toBeNull();
  });

  it('the hide confirm is primary, not danger: Restore undoes it (DESIGN.md §5)', async () => {
    const { fixture, el } = await setup(makeVendor());
    const d = await toConfirm(fixture, el);
    expect(button(d, 'Hide from the public site').getAttribute('data-variant')).toBe('primary');
  });
});
