/**
 * The product request section of `/admin/requests` (AECI-1377,
 * `docs/ADMIN_PANEL_SPEC.md` §5.16, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.6): what the
 * vendor typed, the three outcome forms, the badge decrement, the `422` for an
 * unpromoted product and the `422` for a request another admin decided. Since AECI-2483
 * each decision opens the section's dialog, which renders into the CDK overlay.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AdminProductRequest } from '@aeci/shared';

import { PRODUCT_COMBOBOX_DEBOUNCE_MS } from '../../shared/product-combobox/product-combobox';
import { expectLoadFailurePanel } from '../console/load-failure.harness';
import { AdminSummaryStore } from '../admin-summary.store';
import { AdminRequestsApi } from './admin-requests-api';
import { ProductRequestQueue } from './product-request-queue';

const PROCORE = {
  id: '00000000-0000-4000-8000-000000005301',
  slug: 'procore',
  name: 'Procore',
  logo_url: null,
  vendor: { id: '00000000-0000-4000-8000-000000005601', slug: 'p', name: 'Procore Inc' },
};

function row(over: Partial<AdminProductRequest> = {}): AdminProductRequest {
  return {
    id: '00000000-0000-4000-8000-0000000071a1',
    status: 'open',
    vendor_id: '00000000-0000-4000-8000-000000005200',
    vendor: { id: '00000000-0000-4000-8000-000000005200', slug: 'summit', name: 'Summit BIM' },
    requested_by: '00000000-0000-4000-8000-000000000001',
    context_product_id: '00000000-0000-4000-8000-000000005201',
    context_product: {
      id: '00000000-0000-4000-8000-000000005201',
      slug: 'summit-model-coordination',
      name: 'Summit Model Coordination',
    },
    name: 'Procore Cloud',
    maker: 'Procore Technologies',
    website: 'https://procore.example.com',
    body: 'We sync RFIs.',
    created_at: '2026-10-14T08:00:00.000Z',
    resolved_at: null,
    resolved_by: null,
    decline_reason: null,
    resolved_product: null,
    ...over,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

function apiError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
}

async function setup(
  rows: AdminProductRequest[],
  decide = vi.fn(async () => row()),
  failLoad = false,
) {
  TestBed.resetTestingModule();
  const api = {
    listProductRequests: vi.fn(async (_query?: { status?: string }) => ({
      data: rows,
      page: 1,
      perPage: 100,
      total: rows.length,
    })),
    decideProductRequest: decide,
    searchProducts: vi.fn(async () => ({ data: [PROCORE], total: 1, page: 1, perPage: 8 })),
  };
  if (failLoad) api.listProductRequests.mockRejectedValueOnce(new Error('offline'));
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminRequestsApi, useValue: api },
    ],
  });
  const store = TestBed.inject(AdminSummaryStore);
  const decrement = vi.spyOn(store, 'decrement');
  const fixture = TestBed.createComponent(ProductRequestQueue);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, decrement, el: fixture.nativeElement as HTMLElement };
}

async function render(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await settle();
  }
}

/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
async function afterClose(fixture: ComponentFixture<unknown>): Promise<void> {
  await closeDelay();
  await render(fixture);
}
/** AECI-2483: the decision dialog renders into the CDK overlay on `document.body`. */
const dialog = () => document.querySelector<HTMLElement>('[data-testid="request-decision-dialog"]');

const text = (el: Element | null | undefined) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** AECI-2111: each decision button is described by its row's identifying cell. */
function describedBy(root: HTMLElement, button: HTMLElement): string {
  const ids = (button.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
  return ids
    .map((id) => root.querySelector(`[id="${id}"]`)?.textContent ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/** A row's decision button. The filter has buttons with the same labels. */
const action = (el: HTMLElement, key: string) =>
  el.querySelector<HTMLButtonElement>(`[data-decision="${key}"]`)!;
const button = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll('button')].find((b) => text(b) === label)!;

/** Click a decision opener (focused first, as a pointer does) and return the dialog. */
async function open(fixture: ComponentFixture<unknown>, el: HTMLElement, key: string) {
  const opener = action(el, key);
  opener.focus();
  opener.click();
  await render(fixture);
  return dialog()!;
}

async function pickProcore(fixture: ComponentFixture<unknown>): Promise<void> {
  const input = dialog()!.querySelector<HTMLInputElement>('[data-product-combobox-input]')!;
  input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  input.value = 'pro';
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await render(fixture);
  await new Promise((resolve) => setTimeout(resolve, PRODUCT_COMBOBOX_DEBOUNCE_MS + 30));
  await render(fixture);
  const option = document.querySelector<HTMLElement>('[data-product-option]')!;
  option.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  option.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await render(fixture);
}

async function confirm(fixture: ComponentFixture<unknown>): Promise<void> {
  dialog()!.querySelector('form')!.dispatchEvent(new Event('submit'));
  await render(fixture);
}

afterEach(() => {
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  vi.restoreAllMocks();
});

describe('ProductRequestQueue', () => {
  it('shows a retryable panel when the load fails, then recovers', async () => {
    const { fixture, el, api } = await setup([], undefined, true);
    expectLoadFailurePanel(el, "We couldn't load product requests.").click();
    await render(fixture);
    expect(api.listProductRequests).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('names the product on every decision button (AECI-2111)', async () => {
    const { fixture, el } = await setup([row()]);
    for (const key of ['added', 'already_listed', 'declined']) {
      expect(describedBy(el, action(el, key))).toContain('Procore Cloud');
    }
    // AECI-2483: the dialog's title names the request.
    const d = await open(fixture, el, 'declined');
    expect(text(d.querySelector('h2'))).toBe('Decline Procore Cloud');
  });

  it('opens on its title, keeps focus on a refused submit, and returns it on Escape (AECI-2483)', async () => {
    const { fixture, el } = await setup([row()]);
    document.body.appendChild(el);
    const d = await open(fixture, el, 'declined');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    const reason = d.querySelector<HTMLTextAreaElement>('textarea')!;

    // Refused before any request: no reason. Focus goes back to the field to fix
    // (AECI-1950), which the refusal now describes.
    const confirmButton = d.querySelector<HTMLButtonElement>(
      '[data-testid="request-decision-confirm"]',
    )!;
    confirmButton.focus();
    await confirm(fixture);
    expect(text(d.querySelector('[role="alert"]'))).toContain('Enter a reason');
    expect(document.activeElement).toBe(reason);
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(describedBy(d, reason)).toContain('Enter a reason');

    reason.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(action(el, 'declined'));
    el.remove();
  });

  it('leaves Escape on the open product list to the list, and keeps the dialog', async () => {
    const { fixture, el } = await setup([row()]);
    const d = await open(fixture, el, 'added');
    const input = d.querySelector<HTMLInputElement>('[data-product-combobox-input]')!;
    input.setAttribute('aria-expanded', 'true');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
  });

  it('lists open requests with the vendor, their product, the typed fields and the note', async () => {
    const { el, api } = await setup([row()]);
    expect(api.listProductRequests).toHaveBeenCalledWith({
      status: 'open',
      page: 1,
      perPage: 100,
    });
    expect(text(el.querySelector('h2'))).toBe('Product requests from vendors');
    const card = el.querySelector<HTMLElement>('tbody[data-product-request]')!;
    expect(text(card.querySelector('th[scope="row"]'))).toContain('Procore Cloud');
    expect(text(card)).toMatch(/Maker\s*Procore Technologies/);
    // AECI-2111: vendor and their product are table columns now, under their headers.
    const headers = [...el.querySelectorAll('thead th')].map((th) => text(th));
    const cells = [...card.querySelectorAll('tr:first-child > *')].map((c) => text(c));
    expect(cells[headers.indexOf('Vendor')]).toBe('Summit BIM');
    expect(cells[headers.indexOf('Their product')]).toBe('Summit Model Coordination');
    expect(cells[headers.indexOf('Status')]).toBe('Open');
    expect(text(card)).toContain('https://procore.example.com');
    expect(text(card)).toMatch(/Note\s*We sync RFIs\./);
    const site = card.querySelector<HTMLAnchorElement>('a[target="_blank"]')!;
    expect(site.getAttribute('rel')).toBe('noopener nofollow');
    expect(site.getAttribute('href')).toBe('https://procore.example.com');
  });

  it('marks a request Added with the product chosen in the picker, and decrements the badge', async () => {
    const decide = vi.fn(async () =>
      row({
        status: 'added',
        resolved_product: {
          id: PROCORE.id,
          slug: PROCORE.slug,
          name: PROCORE.name,
          logo_url: null,
        },
      }),
    );
    const { fixture, el, api, decrement } = await setup([row()], decide);
    document.body.appendChild(el);
    const d = await open(fixture, el, 'added');
    // AECI-1950: the dialog says what Added does, first, and nothing is sent yet.
    expect(text(d.querySelector('h2'))).toBe('Mark Procore Cloud as added');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(text(d)).toContain('marked Added');
    await pickProcore(fixture);
    expect(text(d.querySelector('[data-testid="product-request-chosen"]'))).toContain('Procore');
    expect(api.decideProductRequest).not.toHaveBeenCalled();
    await confirm(fixture);
    expect(api.decideProductRequest).toHaveBeenCalledWith(row().id, {
      outcome: 'added',
      product_id: PROCORE.id,
    });
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    // The decided row stays, with its exact outcome as a chip and a line.
    const card = el.querySelector<HTMLElement>('tbody[data-product-request]')!;
    expect(text(card.querySelector('aec-chip'))).toBe('Added');
    const outcome = card.querySelector<HTMLElement>('[data-testid="product-request-outcome"]')!;
    expect(text(outcome)).toBe('Added as Procore.');
    expect(document.activeElement).toBe(outcome);
    expect(decrement).toHaveBeenCalledWith('requests');
    expect(text(el.querySelector('[role="status"]'))).toContain('marked as added');
    el.remove();
  });

  it('marks a request Already listed with the chosen product', async () => {
    const { fixture, el, api } = await setup([row()]);
    await open(fixture, el, 'already_listed');
    await pickProcore(fixture);
    await confirm(fixture);
    expect(api.decideProductRequest).toHaveBeenCalledWith(row().id, {
      outcome: 'already_listed',
      product_id: PROCORE.id,
    });
  });

  it('Change brings the picker back and keeps focus in the dialog', async () => {
    const { fixture, el } = await setup([row()]);
    const d = await open(fixture, el, 'added');
    await pickProcore(fixture);
    button(d, 'Change').click();
    await render(fixture);
    expect(d.querySelector('[data-testid="product-request-chosen"]')).toBeNull();
    expect(document.activeElement).toBe(d.querySelector('[data-product-combobox-input]'));
  });

  it('sends nothing for Added until a product is chosen', async () => {
    const { fixture, el, api } = await setup([row()]);
    const d = await open(fixture, el, 'added');
    await confirm(fixture);
    expect(api.decideProductRequest).not.toHaveBeenCalled();
    expect(text(d.querySelector('[role="alert"]'))).toContain('Choose the product');
    expect(document.activeElement).toBe(d.querySelector('[data-product-combobox-input]'));
  });

  it('declines with a required reason the vendor is told it will see', async () => {
    const { fixture, el, api } = await setup([row()]);
    const d = await open(fixture, el, 'declined');
    expect(text(d.querySelector('form'))).toContain('The vendor sees this reason.');
    // A decline offers no product picker.
    expect(d.querySelector('[data-product-combobox-input]')).toBeNull();
    await confirm(fixture);
    expect(api.decideProductRequest).not.toHaveBeenCalled();
    expect(text(d.querySelector('[role="alert"]'))).toContain('Enter a reason');

    const reason = d.querySelector<HTMLTextAreaElement>('textarea')!;
    reason.value = '  Not AEC software.  ';
    reason.dispatchEvent(new Event('input'));
    await render(fixture);
    await confirm(fixture);
    expect(api.decideProductRequest).toHaveBeenCalledWith(row().id, {
      outcome: 'declined',
      reason: 'Not AEC software.',
    });
  });

  it('keeps the dialog open and says so when the product is not promoted', async () => {
    const decide = vi.fn(async () => {
      throw apiError(422, 'PRODUCT_NOT_PROMOTED');
    });
    const { fixture, el, decrement } = await setup([row()], decide);
    const d = await open(fixture, el, 'added');
    await pickProcore(fixture);
    await confirm(fixture);
    await afterClose(fixture);
    expect(el.querySelector('tbody[data-product-request]')).not.toBeNull();
    const alert = d.querySelector('[role="alert"]');
    expect(dialog()).not.toBeNull();
    expect(text(alert)).toContain('not promoted yet');
    expect(document.activeElement).toBe(alert);
    expect(decrement).not.toHaveBeenCalled();
  });

  it('reloads a request another admin already decided, without touching the badge', async () => {
    const decide = vi.fn(async () => {
      throw apiError(422, 'INVALID_STATE_TRANSITION');
    });
    const { fixture, el, api, decrement } = await setup([row()], decide);
    const d = await open(fixture, el, 'declined');
    const reason = d.querySelector<HTMLTextAreaElement>('textarea')!;
    reason.value = 'Out of scope.';
    reason.dispatchEvent(new Event('input'));
    await render(fixture);
    await confirm(fixture);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(api.listProductRequests).toHaveBeenCalledTimes(2);
    expect(text(el.querySelector('[role="status"]'))).toBe(
      'Already decided. The list has been reloaded.',
    );
    expect(decrement).not.toHaveBeenCalled();
  });

  it('shows the outcome on a decided row, with no actions', async () => {
    const { el } = await setup([row({ status: 'declined', decline_reason: 'Not AEC software.' })]);
    expect(text(el.querySelector('[data-testid="product-request-outcome"]'))).toBe(
      'Declined. Reason: Not AEC software.',
    );
    expect(el.querySelector('[data-decision]')).toBeNull();
  });

  it('re-reads by status from the filter', async () => {
    const { fixture, el, api } = await setup([]);
    expect(text(el)).toContain('No product requests match this filter.');
    button(el, 'Declined').click();
    await render(fixture);
    expect(api.listProductRequests).toHaveBeenLastCalledWith({
      status: 'declined',
      page: 1,
      perPage: 100,
    });
  });

  it('reads Added and Already listed under Accepted, newest first, each with its own chip (AECI-1950)', async () => {
    const { fixture, el, api } = await setup([]);
    const tabs = [...el.querySelectorAll('[role="group"] button')].map((b) => text(b));
    expect(tabs).toEqual(['Open', 'Accepted', 'Declined']);
    const added = row({ id: 'a-1', status: 'added', created_at: '2026-10-10T08:00:00.000Z' });
    const listed = row({
      id: 'l-1',
      status: 'already_listed',
      created_at: '2026-10-12T08:00:00.000Z',
    });
    api.listProductRequests.mockImplementation(async (query?: { status?: string }) => {
      const data = query?.status === 'added' ? [added] : [listed];
      return { data, page: 1, perPage: 100, total: 1 };
    });
    el.querySelector<HTMLButtonElement>('[data-tab="accepted"]')!.click();
    await render(fixture);
    expect(api.listProductRequests).toHaveBeenCalledWith({
      status: 'added',
      page: 1,
      perPage: 100,
    });
    expect(api.listProductRequests).toHaveBeenCalledWith({
      status: 'already_listed',
      page: 1,
      perPage: 100,
    });
    const chips = [...el.querySelectorAll('tbody[data-product-request] aec-chip')].map((c) =>
      text(c),
    );
    expect(chips).toEqual(['Already listed', 'Added']);
  });
});
