/**
 * `BillingEmailControl`: the billing email on the admin Billing tab (AECI-1381).
 *
 * Pinned here:
 *  1. it shows the address, or Not set, with a Change button;
 *  2. AECI-2549: Change opens the shared `AdminFormDialog` on its title, never a form
 *     in the row;
 *  3. a save sends the trimmed address for this vendor, closes the dialog, then emits the
 *     STORED value, and focus returns to Change;
 *  4. an empty field sends `null`;
 *  5. a bad address is refused client-side with the form's own alert, before any
 *     request;
 *  6. a refused write keeps the dialog open with copy that says what to do;
 *  7. Escape and Cancel close it, except while the save runs.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminLicensesApi } from './admin-licenses-api';
import { BillingEmailControl } from './billing-email-control';

const VENDOR_ID = '00000000-0000-4000-8000-000000000002';

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
const dialog = () => document.querySelector<HTMLElement>('[data-testid="billing-email-dialog"]');

describe('BillingEmailControl', () => {
  let updateBillingEmail: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    updateBillingEmail = vi.fn(async (_vendorId: string, email: string | null) => ({
      billing_account: { id: 'acct-1', billing_email: email?.toLowerCase() ?? null },
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AdminLicensesApi,
          useValue: { updateBillingEmail } as Partial<AdminLicensesApi>,
        },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  });

  function render(current: string | null): {
    fixture: ComponentFixture<BillingEmailControl>;
    emitted: (string | null)[];
  } {
    const fixture = TestBed.createComponent(BillingEmailControl);
    fixture.componentRef.setInput('vendorId', VENDOR_ID);
    fixture.componentRef.setInput('current', current);
    const emitted: (string | null)[] = [];
    fixture.componentInstance.changed.subscribe((value) => emitted.push(value));
    fixture.detectChanges();
    return { fixture, emitted };
  }

  const el = (fixture: ComponentFixture<BillingEmailControl>) =>
    fixture.nativeElement as HTMLElement;
  const change = (fixture: ComponentFixture<BillingEmailControl>) =>
    el(fixture).querySelector('button') as HTMLButtonElement;
  const buttonIn = (root: HTMLElement, label: string) =>
    Array.from(root.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === label,
    ) as HTMLButtonElement;

  async function settle(fixture: ComponentFixture<BillingEmailControl>): Promise<void> {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await flush();
    }
  }

  async function afterClose(fixture: ComponentFixture<BillingEmailControl>): Promise<void> {
    await closeDelay();
    await settle(fixture);
  }

  /** Press Change (focused first, as a pointer does) and return the dialog's field. */
  async function openForm(
    fixture: ComponentFixture<BillingEmailControl>,
  ): Promise<HTMLInputElement> {
    change(fixture).focus();
    change(fixture).click();
    await settle(fixture);
    return dialog()!.querySelector('input') as HTMLInputElement;
  }

  async function submit(fixture: ComponentFixture<BillingEmailControl>, value: string) {
    const input = await openForm(fixture);
    input.value = value;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    dialog()!.querySelector('form')!.dispatchEvent(new Event('submit'));
    await settle(fixture);
  }

  it('shows the address, or Not set, with a Change button', () => {
    const set = el(render('ap@acme.example').fixture);
    expect(set.querySelector('[data-testid="billing-email-value"]')?.textContent?.trim()).toBe(
      'ap@acme.example',
    );
    expect(set.querySelector('button')?.getAttribute('aria-label')).toBe('Change billing email');
    expect(set.querySelector('button')?.getAttribute('aria-haspopup')).toBe('dialog');

    const unset = el(render(null).fixture);
    expect(unset.querySelector('[data-testid="billing-email-value"]')?.textContent?.trim()).toBe(
      'Not set',
    );
    expect(unset.querySelector('form')).toBeNull();
  });

  it('opens a dialog on its title with a novalidate form prefilled, labelled, with the hint', async () => {
    const { fixture } = render('ap@acme.example');
    const input = await openForm(fixture);
    const d = dialog()!;
    const title = d.querySelector('h2')!;
    expect(title.textContent?.trim()).toBe('Change billing email');
    expect(document.activeElement).toBe(title);
    expect(input.value).toBe('ap@acme.example');
    expect(d.querySelector('form')!.hasAttribute('novalidate')).toBe(true);
    expect(d.querySelector(`label[for="${input.id}"]`)?.textContent?.trim()).toBe(
      'Billing email address',
    );
    expect(d.textContent).toContain(
      'Subscription grant, renewal notice and plan-end emails go to this address and to every',
    );
    // Never a form in the row.
    expect(el(fixture).querySelector('form')).toBeNull();
  });

  it('saves for this vendor, closes, then emits the stored address, and focus returns to Change', async () => {
    const { fixture, emitted } = render(null);

    await submit(fixture, '  AP@Acme.example ');

    expect(updateBillingEmail).toHaveBeenCalledWith(VENDOR_ID, 'AP@Acme.example');
    // The host hears of it only once the dialog has closed (AECI-2126).
    expect(emitted).toEqual([]);
    expect(dialog()?.textContent).toContain('Billing email saved.');
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(emitted).toEqual(['ap@acme.example']);
    expect(document.activeElement).toBe(change(fixture));
  });

  it('clears the address when the field is left empty', async () => {
    const { fixture, emitted } = render('ap@acme.example');

    await submit(fixture, '   ');

    expect(updateBillingEmail).toHaveBeenCalledWith(VENDOR_ID, null);
    expect(dialog()?.textContent).toContain('Billing email removed.');
    await afterClose(fixture);
    expect(emitted).toEqual([null]);
  });

  it('refuses a bad address with its own alert, before any request', async () => {
    const { fixture, emitted } = render(null);

    await submit(fixture, 'not-an-address');

    const d = dialog()!;
    expect(d.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Enter a valid email address.',
    );
    const input = d.querySelector('input') as HTMLInputElement;
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toContain('admin-billing-email-error');
    expect(document.activeElement).toBe(input);
    expect(updateBillingEmail).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });

  it.each([
    [400, 'Enter a valid email address.'],
    [404, 'This vendor has no billing account any more. Reload the page.'],
    [429, 'Too many changes in a short time. Try again in a minute.'],
    [500, 'Could not save the billing email. Try again.'],
  ])('maps a %i to its copy and keeps the dialog open', async (status, copy) => {
    updateBillingEmail.mockRejectedValueOnce(new HttpErrorResponse({ status }));
    const { fixture, emitted } = render(null);

    await submit(fixture, 'ap@acme.example');
    await afterClose(fixture);

    const d = dialog()!;
    expect(d).not.toBeNull();
    expect(d.querySelector('[role="alert"]')?.textContent?.trim()).toBe(copy);
    expect(d.querySelector('form')).not.toBeNull();
    expect(emitted).toEqual([]);
  });

  it('Cancel closes the dialog without a request', async () => {
    const { fixture, emitted } = render('ap@acme.example');
    await openForm(fixture);
    buttonIn(dialog()!, 'Cancel').click();
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(updateBillingEmail).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
    expect(document.activeElement).toBe(change(fixture));
  });

  // ── AECI-2124: the console look; AECI-2549: the dialog's keyboard rules ─────────

  it('Change is a compact secondary button, Save a compact primary', async () => {
    const { fixture } = render('ap@acme.example');
    expect(change(fixture).className).toContain('aec-btn-secondary');
    await openForm(fixture);
    expect(buttonIn(dialog()!, 'Save').className).toContain('bg-(--accent-primary)');
  });

  it('Escape closes the dialog and returns focus to Change', async () => {
    const { fixture } = render('ap@acme.example');
    const input = await openForm(fixture);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(change(fixture));
    expect(updateBillingEmail).not.toHaveBeenCalled();
  });

  it('Escape and Cancel do nothing while the save runs', async () => {
    let resolve!: (r: { billing_account: { billing_email: string } }) => void;
    updateBillingEmail.mockImplementationOnce(
      () => new Promise<{ billing_account: { billing_email: string } }>((done) => (resolve = done)),
    );
    const { fixture, emitted } = render(null);
    await submit(fixture, 'ap@acme.example');
    const d = dialog()!;
    expect(d.getAttribute('aria-busy')).toBe('true');
    d.querySelector('input')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    buttonIn(d, 'Cancel').click();
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
    resolve({ billing_account: { billing_email: 'ap@acme.example' } });
    await settle(fixture);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(emitted).toEqual(['ap@acme.example']);
  });

  it('a refused save moves focus to its message', async () => {
    updateBillingEmail.mockRejectedValueOnce(new HttpErrorResponse({ status: 500 }));
    const { fixture } = render(null);
    await submit(fixture, 'ap@acme.example');
    await flush();
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(dialog()?.contains(document.activeElement)).toBe(true);
  });
});
