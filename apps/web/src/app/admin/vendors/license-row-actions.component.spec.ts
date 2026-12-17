/**
 * `LicenseRowActions`: the per-license Extend, Change reference and Revoke actions on
 * the admin Billing tab (AECI-1371, E4.2).
 *
 * Pinned here:
 *  1. which actions a license offers: none when ended, Revoke only on Stripe,
 *     Change reference only on invoice, "Set end date" on an open-ended license;
 *  2. each form sends the PATCH body the API expects, emits `changed` and announces;
 *  3. a revoke needs a reason, and its confirm copy says what happens to the product;
 *  4. errors read as sentences, and the form stays open;
 *  5. no heading and no live region of its own on the page;
 *  6. AECI-2549: each form opens in the shared `AdminFormDialog`, never in the cell. The
 *     dialog opens on its title, cannot close while the request runs, and hands the write
 *     to the host only once it has closed.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminBillingLicense, UpdateLicenseBody, UpdateLicenseResponse } from '@aeci/shared';

import { AdminLicensesApi } from './admin-licenses-api';
import { toBillingLicenseRow, type BillingLicenseRow } from './billing-licenses-table';
import { LicenseRowActions, licenseRowActions } from './license-row-actions';

const LICENSE_ID = '00000000-0000-4000-8000-000000000001';

function makeLicense(over: Partial<AdminBillingLicense> = {}): AdminBillingLicense {
  return {
    id: LICENSE_ID,
    source: 'invoice',
    starts_at: '2026-10-01T00:00:00.000Z',
    ends_at: '2027-09-30T00:00:00.000Z',
    ended_at: null,
    end_reason: null,
    live: true,
    reference: 'PO-77',
    assigned_product: { id: 'p1', slug: 'revit', name: 'Revit' },
    assigned_at: '2026-10-02T00:00:00.000Z',
    release_at_renewal: false,
    cancel_at_term_end: false,
    cancel_reason: null,
    stripe_subscription_id: null,
    terms_version: null,
    granted_by: 'admin-1',
    created_at: '2026-10-01T00:00:00.000Z',
    ...over,
  };
}

function responseFor(input: UpdateLicenseBody, changed = true): UpdateLicenseResponse {
  const license = makeLicense();
  return {
    vendor_id: 'v1',
    billing_account_id: 'ba1',
    action: input.action,
    changed,
    license: {
      id: license.id,
      source: 'invoice',
      starts_at: license.starts_at,
      ends_at: input.action === 'extend' ? `${input.ends_at}T00:00:00.000Z` : license.ends_at,
      reference: input.action === 'reference' ? input.reference : license.reference,
      assigned_product_id: 'p1',
      ended_at: input.action === 'revoke' ? '2026-10-15T00:00:00.000Z' : null,
      end_reason: input.action === 'revoke' ? 'revoked' : null,
    },
  };
}

@Component({
  selector: 'aec-test-host',
  imports: [LicenseRowActions],
  template: `
    <p role="status" aria-live="polite">{{ announced() }}</p>
    <aec-license-row-actions
      [row]="row()"
      idPrefix="host-1"
      (changed)="changes.push($event)"
      (announce)="announced.set($event)"
    />
    <button type="button" data-testid="elsewhere">Elsewhere</button>
  `,
})
class TestHost {
  readonly row = signal<BillingLicenseRow>(toBillingLicenseRow(makeLicense(), 'en-US'));
  readonly announced = signal('');
  readonly changes: UpdateLicenseResponse[] = [];
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
const dialog = () => document.querySelector<HTMLElement>('[data-testid="license-action-dialog"]');

async function setup(license: AdminBillingLicense, updateLicense = vi.fn()) {
  updateLicense.mockImplementation(
    updateLicense.getMockImplementation() ??
      (async (_id: string, input: UpdateLicenseBody) => responseFor(input)),
  );
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: AdminLicensesApi, useValue: { updateLicense } },
    ],
  });
  const fixture = TestBed.createComponent(TestHost);
  fixture.componentInstance.row.set(toBillingLicenseRow(license, 'en-US'));
  fixture.detectChanges();
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const refresh = async () => {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await fixture.whenStable();
      await settle();
    }
  };
  const afterClose = async () => {
    await closeDelay();
    await refresh();
  };
  return { fixture, host: fixture.componentInstance, el, refresh, afterClose, updateLicense };
}

const buttons = (el: HTMLElement) =>
  [...el.querySelectorAll('aec-license-row-actions button')].map((b) => b.textContent?.trim());
const button = (el: HTMLElement, text: string) => {
  const found = [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`No button "${text}"`);
  return found as HTMLButtonElement;
};
function type(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

describe('licenseRowActions', () => {
  it('offers everything on a live invoice license', () => {
    expect(licenseRowActions(makeLicense())).toEqual({
      extend: true,
      reference: true,
      revoke: true,
    });
  });

  it('offers no reference on complimentary, only Revoke on Stripe, nothing when ended', () => {
    expect(licenseRowActions(makeLicense({ source: 'complimentary' }))).toEqual({
      extend: true,
      reference: false,
      revoke: true,
    });
    expect(licenseRowActions(makeLicense({ source: 'stripe' }))).toEqual({
      extend: false,
      reference: false,
      revoke: true,
    });
    expect(licenseRowActions(makeLicense({ live: false, ended_at: '2026-10-01' }))).toEqual({
      extend: false,
      reference: false,
      revoke: false,
    });
  });
});

afterEach(() => {
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

/** Click an opener (focused first, as a pointer does) and return the dialog. */
async function openDialog(el: HTMLElement, refresh: () => Promise<void>, label: string) {
  const opener = button(el, label);
  opener.focus();
  opener.click();
  await refresh();
  const d = dialog();
  if (!d) throw new Error('No dialog');
  return d;
}

describe('LicenseRowActions', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  it('shows the three actions on a live invoice license, and no heading or live region', async () => {
    const { el } = await setup(makeLicense());
    expect(buttons(el)).toEqual(['Extend', 'Change reference', 'Revoke']);
    const control = el.querySelector('aec-license-row-actions')!;
    expect(control.querySelector('h1, h2, h3, h4, [role="status"]')).toBeNull();
    for (const b of control.querySelectorAll('button')) {
      expect(b.getAttribute('aria-haspopup')).toBe('dialog');
    }
  });

  it('shows only Revoke on a Stripe license', async () => {
    const { el } = await setup(makeLicense({ source: 'stripe', reference: null }));
    expect(buttons(el)).toEqual(['Revoke']);
  });

  it('shows no action on an ended license, and says so to a screen reader', async () => {
    const { el } = await setup(
      makeLicense({ live: false, ended_at: '2026-10-01T00:00:00.000Z', end_reason: 'lapsed' }),
    );
    expect(buttons(el)).toEqual([]);
    expect(el.textContent).toContain('No actions on an ended subscription');
  });

  it('reads "Set end date" on an open-ended license', async () => {
    const { el, refresh } = await setup(makeLicense({ source: 'complimentary', ends_at: null }));
    expect(buttons(el)).toEqual(['Set end date', 'Revoke']);
    const d = await openDialog(el, refresh, 'Set end date');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Set an end date on this subscription');
  });

  it('opens each form in the dialog, on its title, naming the product (AECI-2549)', async () => {
    const { el, refresh } = await setup(makeLicense());
    const d = await openDialog(el, refresh, 'Extend');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Extend this subscription');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.textContent).toContain('Revit');
    expect(d.textContent).toContain('PO-77');
    // Never a form in the cell.
    expect(el.querySelector('form')).toBeNull();
    expect(d.querySelector('#host-1-license-end')).not.toBeNull();
  });

  it('extends: refuses an earlier date, sends the new one, then announces once closed', async () => {
    const { el, host, refresh, afterClose, updateLicense } = await setup(makeLicense());
    const d = await openDialog(el, refresh, 'Extend');
    const input = d.querySelector<HTMLInputElement>('#host-1-license-end')!;
    expect(input.getAttribute('min')).toBe('2027-10-01');

    type(input, '2027-09-01');
    await refresh();
    expect(d.textContent).toContain('Pick a date after the current end date.');
    expect(button(d, 'Save end date').disabled).toBe(true);

    type(input, '2028-09-30');
    await refresh();
    button(d, 'Save end date').click();
    await refresh();
    expect(updateLicense).toHaveBeenCalledWith(LICENSE_ID, {
      action: 'extend',
      ends_at: '2028-09-30',
    });
    // The page hears nothing, and the host refetches nothing, until the dialog has closed.
    expect(host.changes).toHaveLength(0);
    expect(host.announced()).toBe('');
    await afterClose();
    expect(dialog()).toBeNull();
    expect(host.changes).toHaveLength(1);
    expect(host.announced()).toBe('Subscription now ends on Sep 30, 2028.');
    expect(buttons(el)).toEqual(['Extend', 'Change reference', 'Revoke']);
    // The button survives the save, so focus goes back to it.
    expect(document.activeElement?.textContent?.trim()).toBe('Extend');
  });

  it('changes the reference, trimmed, and disables Save until it differs', async () => {
    const { el, host, refresh, afterClose, updateLicense } = await setup(makeLicense());
    const d = await openDialog(el, refresh, 'Change reference');
    const input = d.querySelector<HTMLInputElement>('#host-1-license-reference')!;
    expect(input.value).toBe('PO-77');
    expect(button(d, 'Save reference').disabled).toBe(true);
    type(input, ' INV-2 ');
    await refresh();
    button(d, 'Save reference').click();
    await refresh();
    expect(updateLicense).toHaveBeenCalledWith(LICENSE_ID, {
      action: 'reference',
      reference: 'INV-2',
    });
    await afterClose();
    expect(host.announced()).toBe('Subscription reference changed to INV-2.');
  });

  it('revoke: names the product in the confirm copy, and needs a reason', async () => {
    const { el, refresh, updateLicense } = await setup(makeLicense());
    const d = await openDialog(el, refresh, 'Revoke');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Revoke this subscription');
    expect(d.textContent).toContain('Revit drops to the Free plan');
    expect(d.textContent).toContain('Nothing is refunded or deleted');
    // Paid Tiers §5.2: a license revoke is not a seat revoke and not a ban.
    expect(d.querySelector('[data-testid="license-revoke-not-seat"]')?.textContent?.trim()).toBe(
      'Seats and logins stay. This is not a seat revoke or a ban.',
    );
    const reason = d.querySelector<HTMLTextAreaElement>('#host-1-license-reason')!;

    button(d, 'Confirm revoke').click();
    await refresh();
    expect(updateLicense).not.toHaveBeenCalled();
    expect(d.textContent).toContain('Enter a reason for the vendor.');
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(reason);
  });

  it('revoke: sends the reason and the internal note, then announces the product on Free', async () => {
    const { el, host, refresh, afterClose, updateLicense } = await setup(makeLicense());
    const d = await openDialog(el, refresh, 'Revoke');
    type(d.querySelector<HTMLTextAreaElement>('#host-1-license-reason')!, ' Not paid. ');
    type(d.querySelector<HTMLTextAreaElement>('#host-1-license-note')!, 'Ticket 42');
    await refresh();
    button(d, 'Confirm revoke').click();
    await refresh();
    expect(updateLicense).toHaveBeenCalledWith(LICENSE_ID, {
      action: 'revoke',
      reason: 'Not paid.',
      internalNote: 'Ticket 42',
    });
    await afterClose();
    expect(dialog()).toBeNull();
    expect(host.changes).toHaveLength(1);
    expect(host.announced()).toBe(
      'Subscription ended by AECi. Revit is on the Free plan now, and the vendor was told why.',
    );
  });

  it('revoke of an unassigned license says no plan changes and sends no note when blank', async () => {
    const { el, host, refresh, afterClose, updateLicense } = await setup(
      makeLicense({ assigned_product: null, assigned_at: null }),
    );
    const d = await openDialog(el, refresh, 'Revoke');
    expect(d.textContent).toContain('Unassigned');
    expect(d.textContent).toContain('It is not on a product, so no product changes plan');
    expect(d.textContent).toContain('Seats and logins stay. This is not a seat revoke or a ban.');
    type(d.querySelector<HTMLTextAreaElement>('#host-1-license-reason')!, 'Mistake.');
    await refresh();
    button(d, 'Confirm revoke').click();
    await refresh();
    expect(updateLicense).toHaveBeenCalledWith(LICENSE_ID, {
      action: 'revoke',
      reason: 'Mistake.',
    });
    await afterClose();
    expect(host.announced()).toContain('It was not on a product, so no plan changed.');
  });

  it('keeps the dialog open with a sentence on a 409 from Stripe', async () => {
    const updateLicense = vi.fn(async () => {
      throw new HttpErrorResponse({ status: 409 });
    });
    const { el, host, refresh, afterClose } = await setup(makeLicense(), updateLicense);
    const d = await openDialog(el, refresh, 'Extend');
    type(d.querySelector<HTMLInputElement>('#host-1-license-end')!, '2028-01-01');
    await refresh();
    button(d, 'Save end date').click();
    await refresh();
    await afterClose();
    expect(dialog()).not.toBeNull();
    expect(d.textContent).toContain('Stripe manages this subscription.');
    expect(d.querySelector('#host-1-license-end')).not.toBeNull();
    expect(host.changes).toHaveLength(0);
    expect(host.announced()).toBe('');
    // AECI-1994: the disabled Save dropped focus, so the refusal takes it.
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(document.activeElement?.textContent).toContain('Stripe manages this subscription.');
  });

  it('Cancel closes the dialog and returns focus to its button', async () => {
    const { el, host, refresh, afterClose } = await setup(makeLicense());
    const d = await openDialog(el, refresh, 'Revoke');
    button(d, 'Cancel').click();
    await afterClose();
    expect(dialog()).toBeNull();
    expect(host.changes).toHaveLength(0);
    expect(host.announced()).toBe('');
    expect(document.activeElement?.textContent?.trim()).toBe('Revoke');
  });
});

describe('LicenseRowActions on the console recipe (AECI-2124)', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());
  const escape = (target: Element) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  it('openers are secondary; Extend saves with primary, Revoke confirms with danger', async () => {
    const { el, refresh, afterClose } = await setup(makeLicense());
    for (const label of ['Extend', 'Change reference', 'Revoke']) {
      expect(button(el, label).className).toContain('aec-btn-secondary');
    }
    let d = await openDialog(el, refresh, 'Extend');
    expect(button(d, 'Save end date').className).toContain('bg-(--accent-primary)');
    button(d, 'Cancel').click();
    await afterClose();
    d = await openDialog(el, refresh, 'Revoke');
    expect(button(d, 'Confirm revoke').className).toContain('bg-(--status-error)');
  });

  it('Escape closes the dialog and returns focus to the button that opened it', async () => {
    const { el, refresh, afterClose } = await setup(makeLicense());
    const d = await openDialog(el, refresh, 'Change reference');
    const field = d.querySelector<HTMLInputElement>('[id="host-1-license-reference"]')!;
    field.focus();
    escape(field);
    await afterClose();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(button(el, 'Change reference'));
  });

  it('Escape and Cancel do nothing while the revoke runs', async () => {
    let resolve!: (r: unknown) => void;
    const updateLicense = vi.fn(() => new Promise((done) => (resolve = done)));
    const { el, host, refresh, afterClose } = await setup(makeLicense(), updateLicense);
    const d = await openDialog(el, refresh, 'Revoke');
    const reason = d.querySelector<HTMLTextAreaElement>('[id="host-1-license-reason"]')!;
    type(reason, 'Unpaid invoice');
    await refresh();
    button(d, 'Confirm revoke').click();
    await refresh();
    expect(updateLicense).toHaveBeenCalled();
    expect(d.getAttribute('aria-busy')).toBe('true');
    escape(reason);
    button(d, 'Cancel').click();
    await afterClose();
    expect(dialog()).not.toBeNull();
    resolve(responseFor({ action: 'revoke', reason: 'Unpaid invoice' }));
    await refresh();
    await afterClose();
    expect(dialog()).toBeNull();
    expect(host.changes).toHaveLength(1);
  });
});
