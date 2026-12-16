/**
 * `AdminLitigationHolds` on `/admin/legal` (AECI-1638, `ADMIN_PANEL_SPEC.md` §5.22b).
 *
 * What these tests hold in place:
 *
 *  1. **Open holds are listed with their scope, reason and matter**, and an empty list
 *     says the prune runs as the Privacy Policy describes.
 *  2. **Place needs a reason, and a vendor hold needs a vendor** chosen in the type-ahead
 *     (AECI-1951), never a pasted id. A missing field is
 *     marked invalid and nothing is sent. A valid form sends the body the API parses.
 *  3. **A global hold cannot be placed twice**: the radio is disabled while one is open.
 *  4. **Release needs a reason** and sends it. A refused write shows its reason as an alert.
 *  5. **AECI-2483: both forms open in a dialog** that takes focus on its title, never a
 *     form on the page. It cannot be dismissed while it sends. A write closes it and the
 *     result is announced once it has closed. Escape and Cancel return focus to the opener.
 *     The vendor type-ahead's list works inside it, and its Escape keeps the dialog open.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  CreateLitigationHoldRequest,
  LitigationHold,
  LitigationHoldsResponse,
} from '@aeci/shared';

import { AdminLegalApi } from './admin-legal-api';
import { AdminLitigationHolds, holdErrorMessage } from './litigation-holds';
import { RECORD_PICKER_DEBOUNCE_MS } from '../console/record-picker';
import { AdminVendorsApi } from '../vendors/admin-vendors-api';

const hold = (over: Partial<LitigationHold> = {}): LitigationHold => ({
  id: 'h-1',
  scope: 'vendor',
  vendor_id: 'v-1',
  vendor_name: 'Acme',
  reason: 'Demand letter received',
  matter_reference: 'AECI-9999',
  placed_by: 'admin-1',
  placed_at: '2026-11-17T10:00:00.000Z',
  released_at: null,
  released_by: null,
  release_reason: null,
  ...over,
});

const settle = () => new Promise((r) => setTimeout(r));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise((r) => setTimeout(r, 150));
/** The dialog renders into the CDK overlay container on `document.body`. */
const dialog = () => document.querySelector<HTMLElement>('[data-testid="admin-hold-dialog"]');

afterEach(() => {
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

async function setup(
  data: LitigationHoldsResponse,
  opts: { place?: HttpErrorResponse; release?: HttpErrorResponse } = {},
) {
  const api = {
    litigationHolds: vi.fn(async () => structuredClone(data)),
    placeHold: vi.fn(async (body: CreateLitigationHoldRequest) => {
      if (opts.place) throw opts.place;
      return { hold: hold({ scope: body.scope, vendor_id: body.vendor_id ?? null }) };
    }),
    releaseHold: vi.fn(async (id: string, reason: string) => {
      if (opts.release) throw opts.release;
      return {
        hold: hold({ id, released_at: '2026-11-17T11:00:00.000Z', release_reason: reason }),
      };
    }),
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminLegalApi, useValue: api },
      // AECI-1951: the vendor type-ahead searches the admin vendor list.
      {
        provide: AdminVendorsApi,
        useValue: {
          listVendors: vi.fn(async () => ({
            data: [{ id: 'v-1', company_name: 'Acme', slug: 'acme' }],
            page: 1,
            perPage: 10,
            total: 1,
          })),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(AdminLitigationHolds);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const rerender = async () => {
    await settle();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const click = async (selector: string) => {
    const target = document.querySelector<HTMLElement>(selector);
    if (!target) throw new Error(`no element for ${selector}`);
    target.click();
    await rerender();
  };
  const buttonByText = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === text,
    );
  const type = async (selector: string, value: string) => {
    const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    if (!input) throw new Error(`no input for ${selector}`);
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await rerender();
  };
  const submit = async (selector: string) => {
    document
      .querySelector<HTMLFormElement>(selector)
      ?.dispatchEvent(new Event('submit', { cancelable: true }));
    await rerender();
    await rerender();
  };
  /** AECI-1951: type the company name and choose it, as the operator does. */
  const pickVendor = async () => {
    const input = document.querySelector<HTMLInputElement>('#admin-hold-vendor');
    if (!input) throw new Error('no vendor picker');
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    input.value = 'Acme';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await rerender();
    await new Promise((r) => setTimeout(r, RECORD_PICKER_DEBOUNCE_MS + 30));
    await rerender();
    const row = document.querySelector<HTMLElement>('[data-record-option]');
    if (!row) throw new Error('no vendor option');
    row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await rerender();
  };
  /** Click an opener with focus on it, as a keyboard or pointer user does. */
  const openFrom = async (selector: string) => {
    document.querySelector<HTMLElement>(selector)?.focus();
    await click(selector);
    await rerender();
    return dialog();
  };
  /** Wait out the dialog's close delay. */
  const closed = async () => {
    await closeDelay();
    await rerender();
  };
  return { el, api, click, buttonByText, type, submit, rerender, pickVendor, openFrom, closed };
}

const EMPTY: LitigationHoldsResponse = {
  generated_at: '2026-11-17T12:00:00.000Z',
  open: [],
  released: [],
};

describe('AdminLitigationHolds', () => {
  it('lists an open hold with its scope, reason and matter', async () => {
    const { el } = await setup({ ...EMPTY, open: [hold()] });
    const card = el.querySelector('[data-testid="hold-open"]');
    expect(card?.textContent).toContain('Vendor: Acme');
    expect(card?.textContent).toContain('Demand letter received');
    expect(card?.textContent).toContain('AECI-9999');
    expect(card?.querySelector('a')?.getAttribute('href')).toBe('/admin/vendors/v-1');
  });

  it('says the prune runs as described when no hold is open', async () => {
    const { el } = await setup(EMPTY);
    expect(el.querySelector('[data-testid="holds-empty"]')?.textContent).toContain(
      'No hold is open',
    );
  });

  it('refuses to place a vendor hold with no vendor or reason, and sends nothing', async () => {
    const { api, openFrom, submit } = await setup(EMPTY);
    const d = (await openFrom('#admin-hold-place-open'))!;
    await submit('[data-testid="hold-place-form"]');

    expect(api.placeHold).not.toHaveBeenCalled();
    expect(d.querySelector('#admin-hold-vendor')?.getAttribute('aria-invalid')).toBe('true');
    expect(d.querySelector('#admin-hold-reason')?.getAttribute('aria-invalid')).toBe('true');
    expect(d.querySelector('#admin-hold-reason')?.getAttribute('aria-describedby')).toBe(
      'admin-hold-reason-error',
    );
    // The first invalid field takes focus, and the dialog stays open.
    expect(document.activeElement?.id).toBe('admin-hold-vendor');
    expect(dialog()).not.toBeNull();
  });

  it('places a vendor hold with the body the API parses, then re-reads the list', async () => {
    const { pickVendor, api, openFrom, type, submit } = await setup(EMPTY);
    await openFrom('#admin-hold-place-open');
    await pickVendor();
    await type('#admin-hold-reason', 'Demand letter');
    await type('#admin-hold-matter', 'AECI-9999');
    await submit('[data-testid="hold-place-form"]');

    expect(api.placeHold).toHaveBeenCalledWith({
      scope: 'vendor',
      vendor_id: 'v-1',
      reason: 'Demand letter',
      matter_reference: 'AECI-9999',
    });
    expect(api.litigationHolds).toHaveBeenCalledTimes(2);
  });

  it('places a global hold with no vendor', async () => {
    const { api, openFrom, type, submit, rerender } = await setup(EMPTY);
    const d = (await openFrom('#admin-hold-place-open'))!;
    d.querySelector<HTMLInputElement>('#admin-hold-scope-global')?.dispatchEvent(
      new Event('change'),
    );
    await rerender();
    expect(d.querySelector('#admin-hold-vendor')).toBeNull();
    await type('#admin-hold-reason', 'Subpoena');
    await submit('[data-testid="hold-place-form"]');

    expect(api.placeHold).toHaveBeenCalledWith({
      scope: 'global',
      vendor_id: null,
      reason: 'Subpoena',
      matter_reference: null,
    });
  });

  it('disables the global choice while a global hold is open', async () => {
    const { openFrom } = await setup({
      ...EMPTY,
      open: [hold({ scope: 'global', vendor_id: null, vendor_name: null })],
    });
    const d = (await openFrom('#admin-hold-place-open'))!;
    expect(d.querySelector<HTMLInputElement>('#admin-hold-scope-global')?.disabled).toBe(true);
    expect(d.textContent).toContain('A global hold is already open.');
  });

  it('shows a refused place as an alert', async () => {
    const { pickVendor, openFrom, type, submit } = await setup(EMPTY, {
      place: new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'LITIGATION_HOLD_EXISTS', message: 'exists' } },
      }),
    });
    await openFrom('#admin-hold-place-open');
    await pickVendor();
    await type('#admin-hold-reason', 'Demand');
    await submit('[data-testid="hold-place-form"]');

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
      'An open hold already covers this scope',
    );
  });

  it('releases a hold only with a reason', async () => {
    const { api, openFrom, type, submit } = await setup({ ...EMPTY, open: [hold()] });
    const d = (await openFrom('#admin-hold-release-open-h-1'))!;
    const form = '[data-testid="hold-release-form"]';
    await submit(form);
    expect(api.releaseHold).not.toHaveBeenCalled();
    expect(d.querySelector('#admin-hold-release-h-1')?.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement?.id).toBe('admin-hold-release-h-1');

    await type('#admin-hold-release-h-1', 'Matter settled');
    await submit(form);
    expect(api.releaseHold).toHaveBeenCalledWith('h-1', 'Matter settled');
  });

  it('lists recently released holds', async () => {
    const { el } = await setup({
      ...EMPTY,
      released: [
        hold({ released_at: '2026-11-17T11:00:00.000Z', release_reason: 'Matter settled' }),
      ],
    });
    expect(el.querySelector('[data-testid="holds-released"]')?.textContent).toContain(
      'Matter settled',
    );
  });

  it('maps each refusal to a sentence', () => {
    const err = (status: number, code?: string) =>
      new HttpErrorResponse({ status, error: code ? { error: { code } } : null });
    expect(holdErrorMessage(err(409, 'LITIGATION_HOLD_RELEASED'))).toContain('already released');
    expect(holdErrorMessage(err(404))).toContain('No vendor or hold has that id');
    expect(holdErrorMessage(err(429))).toContain('Too many changes');
    expect(holdErrorMessage(new Error('x'))).toContain('Something went wrong');
  });
});

describe('AdminLitigationHolds dialog (AECI-2483)', () => {
  const escape = (target: EventTarget | null | undefined) => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    target?.dispatchEvent(event);
    return event;
  };
  const liveRegion = (el: HTMLElement) =>
    el.querySelector('[role="status"][aria-live="polite"]')?.textContent?.trim() ?? '';

  it('"Place a hold" opens a wide dialog on its title, and no form on the page', async () => {
    const { el, openFrom } = await setup(EMPTY);
    expect(el.querySelector('#admin-hold-place-open')?.getAttribute('aria-haspopup')).toBe(
      'dialog',
    );
    const d = (await openFrom('#admin-hold-place-open'))!;
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Place a litigation hold');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.className).toContain('w-[min(94vw,40rem)]');
    expect(d.querySelector('[data-testid="hold-place-form"]')?.getAttribute('method')).toBe(
      'dialog',
    );
    expect(el.querySelector('form')).toBeNull();
  });

  it('"Release hold" opens a dialog on its title naming the hold', async () => {
    const { el, openFrom } = await setup({ ...EMPTY, open: [hold()] });
    expect(el.querySelector('#admin-hold-release-open-h-1')?.getAttribute('aria-haspopup')).toBe(
      'dialog',
    );
    const d = (await openFrom('#admin-hold-release-open-h-1'))!;
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Release this hold?');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.textContent).toContain('Vendor: Acme');
    expect(d.className).toContain('w-[min(92vw,36rem)]');
    expect(d.querySelector('[data-testid="hold-release-form"]')).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
  });

  it('a place closes the dialog, then announces and focuses "Place a hold"', async () => {
    const { el, pickVendor, openFrom, type, submit, closed } = await setup(EMPTY);
    await openFrom('#admin-hold-place-open');
    await pickVendor();
    await type('#admin-hold-reason', 'Demand');
    await submit('[data-testid="hold-place-form"]');
    // Not announced on the page while the dialog hides it.
    expect(liveRegion(el)).toBe('');
    await closed();
    expect(dialog()).toBeNull();
    expect(liveRegion(el)).toContain('Vendor hold placed.');
    expect(document.activeElement?.id).toBe('admin-hold-place-open');
  });

  it('a release closes the dialog, then announces and focuses "Place a hold"', async () => {
    const { el, api, openFrom, type, submit, closed } = await setup({ ...EMPTY, open: [hold()] });
    api.litigationHolds.mockResolvedValueOnce({ ...EMPTY });
    await openFrom('#admin-hold-release-open-h-1');
    await type('#admin-hold-release-h-1', 'Matter settled');
    await submit('[data-testid="hold-release-form"]');
    expect(liveRegion(el)).toBe('');
    await closed();
    expect(dialog()).toBeNull();
    // The card, and its button, are gone with the re-read.
    expect(el.querySelector('#admin-hold-release-open-h-1')).toBeNull();
    expect(liveRegion(el)).toContain('Hold released.');
    expect(document.activeElement?.id).toBe('admin-hold-place-open');
  });

  it('Escape closes the place dialog and returns focus to "Place a hold"', async () => {
    const { openFrom, closed } = await setup(EMPTY);
    const d = (await openFrom('#admin-hold-place-open'))!;
    escape(d.querySelector('#admin-hold-reason'));
    await closed();
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe('admin-hold-place-open');
  });

  it('Cancel closes the release dialog and returns focus to its Release hold button', async () => {
    const { buttonByText, openFrom, closed, api } = await setup({ ...EMPTY, open: [hold()] });
    await openFrom('#admin-hold-release-open-h-1');
    buttonByText('Cancel')!.click();
    await closed();
    expect(dialog()).toBeNull();
    expect(api.releaseHold).not.toHaveBeenCalled();
    expect(document.activeElement?.id).toBe('admin-hold-release-open-h-1');
  });

  it('Escape closes the release dialog and returns focus to its Release hold button', async () => {
    const { openFrom, closed } = await setup({ ...EMPTY, open: [hold()] });
    const d = (await openFrom('#admin-hold-release-open-h-1'))!;
    escape(d.querySelector('#admin-hold-release-h-1'));
    await closed();
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe('admin-hold-release-open-h-1');
  });

  it('cannot be dismissed while a place is in flight', async () => {
    const { pickVendor, api, openFrom, type, submit, rerender, buttonByText, closed } =
      await setup(EMPTY);
    let resolve!: () => void;
    api.placeHold.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = () => r({ hold: hold() });
        }),
    );
    const d = (await openFrom('#admin-hold-place-open'))!;
    await pickVendor();
    await type('#admin-hold-reason', 'Demand');
    await submit('[data-testid="hold-place-form"]');
    expect(escape(d.querySelector('#admin-hold-reason')).defaultPrevented).toBe(true);
    expect(d.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
    expect(buttonByText('Cancel')!.disabled).toBe(true);
    expect(d.getAttribute('aria-busy')).toBe('true');
    await closed();
    expect(dialog()).not.toBeNull();
    resolve();
    await rerender();
    await closed();
    expect(dialog()).toBeNull();
  });

  it('cannot be dismissed while a release is in flight', async () => {
    const { api, openFrom, type, submit, rerender, closed } = await setup({
      ...EMPTY,
      open: [hold()],
    });
    let resolve!: () => void;
    api.releaseHold.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = () => r({ hold: hold({ released_at: '2026-11-17T11:00:00.000Z' }) });
        }),
    );
    const d = (await openFrom('#admin-hold-release-open-h-1'))!;
    await type('#admin-hold-release-h-1', 'Matter settled');
    await submit('[data-testid="hold-release-form"]');
    expect(escape(d.querySelector('#admin-hold-release-h-1')).defaultPrevented).toBe(true);
    await closed();
    expect(dialog()).not.toBeNull();
    resolve();
    await rerender();
    await closed();
    expect(dialog()).toBeNull();
  });

  it('a refused place keeps the dialog open and moves focus to its alert', async () => {
    const { pickVendor, openFrom, type, submit, closed } = await setup(EMPTY, {
      place: new HttpErrorResponse({ status: 429 }),
    });
    await openFrom('#admin-hold-place-open');
    await pickVendor();
    await type('#admin-hold-reason', 'Demand');
    await submit('[data-testid="hold-place-form"]');
    await closed();
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe('admin-hold-place-failed');
    expect(dialog()?.querySelector('#admin-hold-place-failed')?.getAttribute('role')).toBe('alert');
  });

  it('a refused release keeps the dialog open and moves focus to its alert', async () => {
    const { openFrom, type, submit, closed } = await setup(
      { ...EMPTY, open: [hold()] },
      { release: new HttpErrorResponse({ status: 429 }) },
    );
    await openFrom('#admin-hold-release-open-h-1');
    await type('#admin-hold-release-h-1', 'Matter settled');
    await submit('[data-testid="hold-release-form"]');
    await closed();
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe('admin-hold-release-failed-h-1');
  });

  it("the vendor type-ahead's list opens inside the dialog, and its Escape keeps the dialog", async () => {
    const { openFrom, rerender, closed } = await setup(EMPTY);
    const d = (await openFrom('#admin-hold-place-open'))!;
    const input = d.querySelector<HTMLInputElement>('#admin-hold-vendor')!;
    input.focus();
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    input.value = 'Acme';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await rerender();
    await new Promise((r) => setTimeout(r, RECORD_PICKER_DEBOUNCE_MS + 30));
    await rerender();
    // In a browser the popup is an inline popover inside the dialog panel. jsdom has no
    // Popover API, so the CDK falls back to its overlay container: look in the document.
    expect(document.querySelector('[data-record-option]')?.textContent).toContain('Acme');
    // Its count is spoken by the dialog's own region, not the hidden page's.
    expect(d.querySelector('[role="status"]')?.textContent).not.toBe('');

    escape(input);
    await closed();
    expect(dialog()).not.toBeNull();
    expect(document.querySelector('[data-record-option]')).toBeNull();

    // A second Escape, with the list closed, closes the dialog.
    escape(input);
    await closed();
    expect(dialog()).toBeNull();
  });

  it('openers are secondary; place confirms primary, release confirms danger', async () => {
    const { el, buttonByText, openFrom, closed } = await setup({ ...EMPTY, open: [hold()] });
    expect(el.querySelector('#admin-hold-place-open')?.className).toContain('aec-btn-secondary');
    expect(el.querySelector('#admin-hold-release-open-h-1')?.className).toContain(
      'aec-btn-secondary',
    );
    const d = (await openFrom('#admin-hold-place-open'))!;
    expect(buttonByText('Place the hold')?.className).toContain('aec-btn');
    expect(buttonByText('Place the hold')?.className).not.toContain('aec-btn-secondary');
    expect(buttonByText('Place the hold')?.className).toContain('bg-(--accent-primary)');
    escape(d.querySelector('#admin-hold-reason'));
    await closed();
    await openFrom('#admin-hold-release-open-h-1');
    expect(buttonByText('Release the hold')?.className).toContain('status-error');
  });
});
