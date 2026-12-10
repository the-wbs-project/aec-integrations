/**
 * The early-unassign section of `/admin/requests` (AECI-1373,
 * `docs/ADMIN_PANEL_SPEC.md` §5.17): the row, the approve confirmation, the required
 * decline reason, the badge decrement, the "Already decided" reload on a lost race
 * (no decrement), the license-moved refusal, decided rows, and the filter.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';

import type { AdminLicenseReleaseRequest } from '@aeci/shared';

import { expectLoadFailurePanel } from '../console/load-failure.harness';
import { AdminSummaryStore } from '../admin-summary.store';
import { AdminRequestsApi } from './admin-requests-api';
import { LicenseReleaseQueue } from './license-release-queue';

const VENDOR_ID = '00000000-0000-4000-8000-000000005200';
const PRODUCT_ID = '00000000-0000-4000-8000-000000005201';

function row(over: Partial<AdminLicenseReleaseRequest> = {}): AdminLicenseReleaseRequest {
  return {
    id: '00000000-0000-4000-8000-0000000081a1',
    status: 'open',
    license_id: 'lic-1',
    vendor_id: VENDOR_ID,
    vendor: { id: VENDOR_ID, slug: 'summit', name: 'Summit BIM' },
    billing_account_id: 'ba-1',
    product_id: PRODUCT_ID,
    product: { id: PRODUCT_ID, slug: 'summit-coord', name: 'Summit Coordination' },
    requested_by: '00000000-0000-4000-8000-000000000001',
    reason: 'We retired this product.',
    created_at: '2026-10-14T08:00:00.000Z',
    decided_by: null,
    decided_at: null,
    decision_note: null,
    license: {
      source: 'invoice',
      starts_at: '2026-01-01T00:00:00.000Z',
      ends_at: '2027-06-30T00:00:00.000Z',
      ended_at: null,
      assigned_product_id: PRODUCT_ID,
    },
    ...over,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

function apiError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
}

async function setup(
  rows: AdminLicenseReleaseRequest[],
  decide = vi.fn(async () => row()),
  failLoad = false,
) {
  TestBed.resetTestingModule();
  const api = {
    listLicenseReleaseRequests: vi.fn(async () => ({
      data: rows,
      page: 1,
      perPage: 100,
      total: rows.length,
    })),
    decideLicenseReleaseRequest: decide,
  };
  if (failLoad) api.listLicenseReleaseRequests.mockRejectedValueOnce(new Error('offline'));
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminRequestsApi, useValue: api },
    ],
  });
  const store = TestBed.inject(AdminSummaryStore);
  const decrement = vi.spyOn(store, 'decrement');
  const fixture = TestBed.createComponent(LicenseReleaseQueue);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, decrement, el: fixture.nativeElement as HTMLElement };
}

async function render(fixture: ComponentFixture<unknown>): Promise<void> {
  fixture.detectChanges();
  await settle();
  fixture.detectChanges();
}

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
const action = (el: HTMLElement, key: string) =>
  el.querySelector<HTMLButtonElement>(`[data-decision="${key}"]`)!;
const live = (el: HTMLElement) => text(el.querySelector('[role="status"]'));

async function confirm(fixture: ComponentFixture<unknown>, el: HTMLElement): Promise<void> {
  el.querySelector('form')!.dispatchEvent(new Event('submit'));
  await render(fixture);
}

async function typeReason(fixture: ComponentFixture<unknown>, el: HTMLElement, value: string) {
  const area = el.querySelector<HTMLTextAreaElement>('textarea')!;
  area.value = value;
  area.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await render(fixture);
}

describe('LicenseReleaseQueue', () => {
  it('shows a retryable panel when the load fails, then recovers', async () => {
    const { fixture, el, api } = await setup([], undefined, true);
    expectLoadFailurePanel(el, "We couldn't load early-unassign requests.").click();
    await render(fixture);
    expect(api.listLicenseReleaseRequests).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('names the product on every decision button (AECI-2111)', async () => {
    const { fixture, el } = await setup([row()]);
    for (const key of ['approve', 'decline']) {
      const opener = el.querySelector<HTMLElement>(`[data-decision="${key}"]`)!;
      expect(describedBy(el, opener)).toBe('Summit Coordination');
    }
    el.querySelector<HTMLButtonElement>('[data-decision="decline"]')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const confirm = el.querySelector<HTMLElement>('[data-testid="request-decision-confirm"]')!;
    expect(describedBy(el, confirm)).toBe('Summit Coordination');
  });

  it('renders the section with its own h2, filter and an open row', async () => {
    const { el, api } = await setup([row()]);
    expect(api.listLicenseReleaseRequests).toHaveBeenCalledWith({
      status: 'open',
      page: 1,
      perPage: 100,
    });
    expect(text(el.querySelector('h2'))).toBe('Early-unassign requests');
    const group = el.querySelector('[role="group"]')!;
    expect(group.getAttribute('aria-labelledby')).toBe('admin-license-releases-status-label');
    const card = el.querySelector<HTMLElement>('tbody[data-license-release]')!;
    expect(text(card.querySelector('th[scope="row"]'))).toBe('Summit Coordination');
    expect(text(card)).toContain('Summit BIM');
    expect(text(card)).toContain('Term ends Jun 30, 2027');
    expect(text(card)).toContain('We retired this product.');
    expect(card.querySelector('a')?.getAttribute('href')).toBe(
      `/admin/vendors/${VENDOR_ID}?tab=billing`,
    );
  });

  it('approves after a confirmation that says what happens, and decrements the badge', async () => {
    const decide = vi.fn(async () => row({ status: 'approved' }));
    const { fixture, el, decrement } = await setup([row()], decide);
    action(el, 'approve').click();
    await render(fixture);
    expect(text(el.querySelector('[data-testid="request-decision-summary"]'))).toContain(
      'stays live and its term dates do not change',
    );
    expect(decide).not.toHaveBeenCalled();
    await confirm(fixture, el);
    expect(decide).toHaveBeenCalledWith(row().id, { action: 'approve' });
    expect(decrement).toHaveBeenCalledWith('requests');
    // AECI-1950: the decided row stays, with its exact outcome as a chip and a line.
    const card = el.querySelector<HTMLElement>('tbody[data-license-release]')!;
    expect(text(card.querySelector('aec-chip'))).toBe('Approved');
    const outcome = card.querySelector<HTMLElement>('[data-testid="license-release-outcome"]')!;
    expect(text(outcome)).toContain('Approved. The subscription went back');
    expect(document.activeElement).toBe(outcome);
    expect(el.querySelector('[data-decision]')).toBeNull();
    expect(live(el)).toContain('Subscription freed from Summit Coordination');
  });

  it('acts on no click until the panel is confirmed (AECI-1950)', async () => {
    const decide = vi.fn(async () => row({ status: 'approved' }));
    const { fixture, el } = await setup([row()], decide);
    action(el, 'approve').click();
    await render(fixture);
    expect(decide).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="request-decision-panel"]')).not.toBeNull();
  });

  it('requires a decline reason, then sends it trimmed', async () => {
    const decide = vi.fn(async () => row({ status: 'declined' }));
    const { fixture, el, decrement } = await setup([row()], decide);
    action(el, 'decline').click();
    await render(fixture);
    await confirm(fixture, el);
    expect(decide).not.toHaveBeenCalled();
    expect(text(el.querySelector('[role="alert"]'))).toBe(
      'Enter a reason. A decline always needs one.',
    );

    await typeReason(fixture, el, '  Not before renewal.  ');
    await confirm(fixture, el);
    expect(decide).toHaveBeenCalledWith(row().id, {
      action: 'decline',
      reason: 'Not before renewal.',
    });
    expect(decrement).toHaveBeenCalledWith('requests');
    expect(text(el.querySelector('tbody[data-license-release] aec-chip'))).toBe('Declined');
  });

  it('announces "Already decided" and reloads without decrementing on RELEASE_REQUEST_NOT_OPEN', async () => {
    const decide = vi.fn(async () => {
      throw apiError(409, 'RELEASE_REQUEST_NOT_OPEN');
    });
    const { fixture, el, api, decrement } = await setup([row()], decide);
    action(el, 'approve').click();
    await render(fixture);
    await confirm(fixture, el);
    expect(decrement).not.toHaveBeenCalled();
    expect(live(el)).toContain('Already decided');
    expect(api.listLicenseReleaseRequests).toHaveBeenCalledTimes(2);
  });

  it('keeps the form open and says to decline when the license moved', async () => {
    const decide = vi.fn(async () => {
      throw apiError(409, 'LICENSE_NOT_ASSIGNED');
    });
    const { fixture, el, decrement } = await setup([row()], decide);
    action(el, 'approve').click();
    await render(fixture);
    await confirm(fixture, el);
    expect(decrement).not.toHaveBeenCalled();
    expect(text(el.querySelector('[role="alert"]'))).toContain('Decline the request instead');
    expect(el.querySelector('form')).not.toBeNull();
  });

  it('disables Approve on a row whose license is no longer on the product', async () => {
    const { el } = await setup([
      row({
        license: {
          source: 'invoice',
          starts_at: '2026-01-01T00:00:00.000Z',
          ends_at: null,
          ended_at: null,
          assigned_product_id: null,
        },
      }),
    ]);
    expect(action(el, 'approve').disabled).toBe(true);
    expect(action(el, 'decline').disabled).toBe(false);
    expect(el.querySelector('[data-testid="license-release-moved"]')).not.toBeNull();
    expect(text(el.querySelector('tbody[data-license-release]'))).toContain('No end date');
    expect(text(el.querySelector('tbody[data-license-release]'))).not.toContain('Monthly');
  });

  it('reads a Stripe license with no end as monthly, and any other source as no end date', async () => {
    const term = (source: string) => ({
      source,
      starts_at: '2026-01-01T00:00:00.000Z',
      ends_at: null,
      ended_at: null,
      assigned_product_id: PRODUCT_ID,
    });
    const { el } = await setup([
      row({ id: 'r-stripe', license: term('stripe') }),
      row({ id: 'r-comp', license: term('complimentary') }),
    ]);
    const cards = [...el.querySelectorAll('tbody[data-license-release]')].map((a) => text(a));
    expect(cards[0]).toContain('Monthly, renews until cancelled');
    expect(cards[1]).toContain('No end date');
    expect(cards[1]).not.toContain('Monthly');
  });

  it('shows a decided row with its outcome and no actions, and refetches on a filter change', async () => {
    const { fixture, el, api } = await setup([
      row({ status: 'declined', decision_note: 'Not yet.', product: null }),
    ]);
    const card = el.querySelector<HTMLElement>('tbody[data-license-release]')!;
    expect(text(card.querySelector('th[scope="row"]'))).toBe('A product no longer on record');
    expect(text(card.querySelector('[data-testid="license-release-outcome"]'))).toBe(
      'Declined. Reason: Not yet.',
    );
    expect(el.querySelector('[data-decision]')).toBeNull();

    // AECI-1950: the page's one tab set. Accepted reads the `approved` status.
    const tabs = [...el.querySelectorAll('[role="group"] button')].map((b) => text(b));
    expect(tabs).toEqual(['Open', 'Accepted', 'Declined']);
    const accepted = el.querySelector<HTMLButtonElement>('[data-tab="accepted"]')!;
    accepted.click();
    await render(fixture);
    expect(api.listLicenseReleaseRequests).toHaveBeenLastCalledWith({
      status: 'approved',
      page: 1,
      perPage: 100,
    });
    expect(accepted.getAttribute('aria-pressed')).toBe('true');
    el.querySelector<HTMLButtonElement>('[data-tab="declined"]')!.click();
    await render(fixture);
    expect(api.listLicenseReleaseRequests).toHaveBeenLastCalledWith({
      status: 'declined',
      page: 1,
      perPage: 100,
    });
  });

  it('says so when nothing matches the filter', async () => {
    const { el } = await setup([]);
    expect(text(el)).toContain('No early-unassign requests match this filter.');
  });
});
