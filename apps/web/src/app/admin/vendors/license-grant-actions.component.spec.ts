/**
 * AECI-1615: the Withdraw action on a pending grant row of the admin Billing tab,
 * mounted through `BillingLicensesTable`'s `grantActions` seam as `VendorDetail` mounts
 * it. Pinned here: only a pending grant offers it, the confirm opens in the shared
 * `AdminFormDialog` (AECI-2549), a reason is required, and a withdraw tells the host to
 * refetch once the dialog has closed.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { Component, TemplateRef, provideZonelessChangeDetection, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AdminLicenseGrant, AdminVendorBillingResponse } from '@aeci/shared';

import { AdminLicensesApi } from './admin-licenses-api';
import { BillingLicensesTable, type BillingGrantRowContext } from './billing-licenses-table';
import { LicenseGrantActions } from './license-grant-actions';

function makeGrant(over: Partial<AdminLicenseGrant> = {}): AdminLicenseGrant {
  return {
    id: '00000000-0000-4000-8000-0000000000a1',
    kind: 'grant',
    status: 'pending_acceptance',
    source: 'complimentary',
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
    ...over,
  };
}

function makeBilling(grants: AdminLicenseGrant[]): AdminVendorBillingResponse {
  return {
    vendor_id: 'v1',
    legal_name: null,
    billing_account: {
      id: 'ba1',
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
    grants,
    grants_truncated: false,
    policy_versions: [],
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
const dialog = () => document.querySelector<HTMLElement>('[data-testid="grant-withdraw-dialog"]');

afterEach(() => {
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

async function mount(grants: AdminLicenseGrant[], withdraw = vi.fn()) {
  @Component({
    imports: [BillingLicensesTable, LicenseGrantActions],
    template: `
      <ng-template #grantActions let-row>
        <aec-license-grant-actions
          [grant]="row.grant"
          [idPrefix]="'grant-' + row.grant.id"
          (changed)="changed = changed + 1"
          (announce)="announced = $event"
        />
      </ng-template>
      <aec-billing-licenses-table
        [billing]="billing"
        [loading]="false"
        [failed]="false"
        [grantActions]="grantActions"
      />
    `,
  })
  class Host {
    billing = makeBilling(grants);
    changed = 0;
    announced = '';
    readonly grantActions = viewChild<TemplateRef<BillingGrantRowContext>>('grantActions');
  }
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: AdminLicensesApi, useValue: { withdrawLicenseGrant: withdraw } },
    ],
  });
  const fixture = TestBed.createComponent(Host);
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
  return { fixture, el, host: fixture.componentInstance, refresh, afterClose, withdraw };
}

const q = <T extends Element>(el: HTMLElement, id: string) =>
  el.querySelector<T>(`[data-testid="${id}"]`);

describe('LicenseGrantActions (AECI-1615)', () => {
  it('renders each grant with its columns, and offers Withdraw on a pending one only', async () => {
    const { el } = await mount([
      makeGrant(),
      makeGrant({
        id: 'g-accepted',
        status: 'accepted',
        acceptance_method: 'signed_deal',
        decided_at: '2026-11-11T00:00:00.000Z',
      }),
    ]);
    const table = q<HTMLTableElement>(el, 'billing-grants')!;
    const headers = [...table.querySelectorAll('thead th')].map((th) => th.textContent?.trim());
    expect(headers).toEqual([
      'Status',
      'Kind',
      'Quantity',
      'Source',
      'Created',
      'Ends',
      'Pinned version',
      'Acceptance method',
      'Decided',
      'Actions',
    ]);
    const rows = el.querySelectorAll('[data-testid="billing-grant-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('Waiting for acceptance');
    expect(rows[0]!.querySelector('[data-testid="grant-withdraw-open"]')).not.toBeNull();
    expect(rows[1]!.textContent).toContain('Accepted');
    expect(rows[1]!.textContent).toContain('Signed deal');
    expect(rows[1]!.querySelector('[data-testid="grant-withdraw-open"]')).toBeNull();
  });

  it('opens the confirm in a dialog, on its title, naming the grant (AECI-2549)', async () => {
    const { el, refresh } = await mount([makeGrant({ reference: 'PO-9' })]);
    const open = q<HTMLButtonElement>(el, 'grant-withdraw-open')!;
    expect(open.getAttribute('aria-haspopup')).toBe('dialog');
    open.focus();
    open.click();
    await refresh();
    const d = dialog()!;
    expect(d).not.toBeNull();
    const title = d.querySelector('h2')!;
    expect(title.textContent?.trim()).toBe('Withdraw this grant');
    expect(document.activeElement).toBe(title);
    expect(d.textContent).toContain('2 subscriptions, ending Jun 30, 2027');
    expect(d.textContent).toContain('PO-9');
    // Never a form in the cell.
    expect(q(el, 'grant-withdraw-form')).toBeNull();
    expect(q(d, 'grant-withdraw-form')).not.toBeNull();
  });

  it('confirms in the dialog and needs a reason before it withdraws', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const withdraw = vi.fn().mockResolvedValue({ vendor_id: 'v1', grant: makeGrant() });
    const { el, host, refresh, afterClose } = await mount([makeGrant()], withdraw);

    q<HTMLButtonElement>(el, 'grant-withdraw-open')!.click();
    await refresh();
    const d = dialog()!;
    const reason = q<HTMLTextAreaElement>(d, 'grant-withdraw-reason')!;
    expect(reason).not.toBeNull();
    expect(reason.required).toBe(true);

    // No reason: refused on the form, nothing sent.
    q<HTMLButtonElement>(d, 'grant-withdraw-confirm')!.click();
    await refresh();
    expect(withdraw).not.toHaveBeenCalled();
    expect(q(d, 'grant-withdraw-reason-error')?.textContent).toContain('Enter a reason');
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(reason.getAttribute('aria-describedby')).toContain('grant-reason-error');
    expect(document.activeElement).toBe(reason);

    // Whitespace only is still no reason.
    reason.value = '   ';
    reason.dispatchEvent(new Event('input'));
    q<HTMLButtonElement>(d, 'grant-withdraw-confirm')!.click();
    await refresh();
    expect(withdraw).not.toHaveBeenCalled();

    reason.value = '  Deal fell through  ';
    reason.dispatchEvent(new Event('input'));
    await refresh();
    expect(q(d, 'grant-withdraw-reason-error')).toBeNull();
    q<HTMLButtonElement>(d, 'grant-withdraw-confirm')!.click();
    await refresh();
    expect(withdraw).toHaveBeenCalledWith(makeGrant().id, 'Deal fell through');
    // The host hears of it only once the dialog has closed (AECI-2126).
    expect(host.changed).toBe(0);
    await afterClose();
    expect(dialog()).toBeNull();
    expect(host.changed).toBe(1);
    expect(host.announced).toBe('Grant withdrawn. The owner can no longer accept it.');
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('says to reload when the grant is no longer pending (422), and stays open', async () => {
    const withdraw = vi.fn().mockRejectedValue(new HttpErrorResponse({ status: 422 }));
    const { el, host, refresh, afterClose } = await mount([makeGrant()], withdraw);
    q<HTMLButtonElement>(el, 'grant-withdraw-open')!.click();
    await refresh();
    const d = dialog()!;
    const reason = q<HTMLTextAreaElement>(d, 'grant-withdraw-reason')!;
    reason.value = 'Duplicate';
    reason.dispatchEvent(new Event('input'));
    q<HTMLButtonElement>(d, 'grant-withdraw-confirm')!.click();
    await refresh();
    await afterClose();
    expect(dialog()).not.toBeNull();
    expect(d.textContent).toContain('This grant is no longer waiting.');
    expect(d.textContent).toContain('Reload the page.');
    expect(host.changed).toBe(0);
    // AECI-1994: the disabled confirm dropped focus, so the refusal takes it.
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(document.activeElement?.textContent).toContain('This grant is no longer waiting.');
  });
});

describe('LicenseGrantActions on the console recipe (AECI-2124)', () => {
  const escape = (target: Element) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  it('Withdraw is a secondary opener; the confirm is danger', async () => {
    const { el, refresh } = await mount([makeGrant()]);
    const open = q<HTMLButtonElement>(el, 'grant-withdraw-open')!;
    expect(open.className).toContain('aec-btn-secondary');
    open.click();
    await refresh();
    expect(q(dialog()!, 'grant-withdraw-confirm')!.className).toContain('bg-(--status-error)');
  });

  it('Escape closes the dialog and returns focus to Withdraw, but not while it runs', async () => {
    let resolve!: (r: unknown) => void;
    const withdraw = vi.fn(() => new Promise((done) => (resolve = done)));
    const { el, host, refresh, afterClose } = await mount([makeGrant()], withdraw);
    const open = q<HTMLButtonElement>(el, 'grant-withdraw-open')!;
    open.focus();
    open.click();
    await refresh();
    escape(q(dialog()!, 'grant-withdraw-reason')!);
    await afterClose();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(q(el, 'grant-withdraw-open'));

    q<HTMLButtonElement>(el, 'grant-withdraw-open')!.click();
    await refresh();
    const d = dialog()!;
    const reason = q<HTMLTextAreaElement>(d, 'grant-withdraw-reason')!;
    reason.value = 'Wrong date';
    reason.dispatchEvent(new Event('input'));
    await refresh();
    q<HTMLButtonElement>(d, 'grant-withdraw-confirm')!.click();
    await refresh();
    expect(withdraw).toHaveBeenCalled();
    expect(d.getAttribute('aria-busy')).toBe('true');
    escape(reason);
    await afterClose();
    expect(dialog()).not.toBeNull();
    resolve({ vendor_id: 'v', grant: makeGrant({ status: 'withdrawn' }) });
    await refresh();
    await afterClose();
    expect(dialog()).toBeNull();
    expect(host.changed).toBe(1);
  });

  it('shows the grant status as a dense chip on the shared tone', async () => {
    const { el } = await mount([makeGrant()]);
    const chip = el.querySelector('[data-testid="billing-grant-row"] aec-chip')!;
    expect(chip.textContent?.trim()).toBe('Waiting for acceptance');
  });
});
