/**
 * AECI-2045 — the delivered pairs of one connector product on the Products tab of
 * `/admin/vendors/:id`, and the owner write over `PUT /api/admin/integrations/:id/owner`.
 * Since AECI-2549 Change owner opens a second `AdminFormDialog`, stacked on the
 * Products tab's, rendered into the CDK overlay on `document.body`.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { Component, provideZonelessChangeDetection, signal, viewChild } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminDeliveredPair, AdminDeliveredPairsResponse } from '@aeci/shared';

import { AdminDialogBody, AdminFormDialog } from '../console/admin-form-dialog';
import { AdminVendorsApi } from './admin-vendors-api';
import { DeliveredPairsPanel } from './delivered-pairs-panel';

const PRODUCT_ID = '00000000-0000-4000-8000-000000000031';
const RIVETS = { id: '00000000-0000-4000-8000-0000000000a1', name: 'Rivets' };
const PROCORE_CO = { id: '00000000-0000-4000-8000-0000000000a2', name: 'Procore Technologies' };
const ACUMATICA_CO = { id: '00000000-0000-4000-8000-0000000000a3', name: 'Acumatica Inc' };

const link = (id: string, name: string) => ({ id, slug: name.toLowerCase(), name, logo_url: null });

const CLAIMED: AdminDeliveredPair = {
  id: '00000000-0000-4000-8000-0000000000b1',
  anchor: 'evidenced_pair',
  name: null,
  product_a: link('00000000-0000-4000-8000-0000000000c1', 'Procore'),
  product_b: link('00000000-0000-4000-8000-0000000000c2', 'Acumatica'),
  owner: RIVETS,
  claimed_at: '2026-11-20T00:00:00.000Z',
  retired_at: null,
  retired_by: null,
  endpoint_vendors: [PROCORE_CO, ACUMATICA_CO],
};
const RETIRED: AdminDeliveredPair = {
  ...CLAIMED,
  id: '00000000-0000-4000-8000-0000000000b2',
  name: 'Procore and QuickBooks',
  owner: null,
  claimed_at: null,
  retired_at: '2026-11-21T00:00:00.000Z',
  retired_by: 'aeci',
};

const RESPONSE: AdminDeliveredPairsResponse = {
  connector: {
    id: PRODUCT_ID,
    name: 'Rivets Sync',
    slug: 'rivets-sync',
    connector_kind: 'sync_service',
  },
  connector_vendors: [RIVETS],
  pairs: [CLAIMED, RETIRED],
};

let api: {
  getDeliveredPairs: ReturnType<typeof vi.fn>;
  setIntegrationOwner: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  TestBed.resetTestingModule();
  api = {
    getDeliveredPairs: vi.fn(async () => structuredClone(RESPONSE)),
    setIntegrationOwner: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), { provide: AdminVendorsApi, useValue: api }],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

async function settle(f: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 3; i++) {
    f.detectChanges();
    await flush();
  }
  f.detectChanges();
}

/** BrnDialog closes after its 100ms close delay. */
async function afterClose(f: ComponentFixture<unknown>): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 150));
  await settle(f);
}

const ownerDialog = () =>
  document.querySelector<HTMLElement>('[data-testid="delivered-pair-owner-dialog"]');

async function setup() {
  const fixture = TestBed.createComponent(DeliveredPairsPanel);
  fixture.componentRef.setInput('productId', PRODUCT_ID);
  const announce = vi.fn();
  fixture.componentInstance.announce.subscribe(announce);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  const row = (id: string) => el.querySelector(`[data-delivered-pair="${id}"]`) as HTMLElement;
  return { fixture, el, row, announce };
}

function changeButton(row: HTMLElement): HTMLButtonElement {
  return [...row.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Change owner',
  ) as HTMLButtonElement;
}

/** Press the row's Change owner (focused first, as a pointer does); return the dialog. */
async function openForm(
  fixture: ComponentFixture<unknown>,
  row: HTMLElement,
): Promise<HTMLElement> {
  const button = changeButton(row);
  button.focus();
  button.click();
  await settle(fixture);
  return ownerDialog()!;
}

function fill(dialog: HTMLElement, owner: string | null, reason: string): void {
  if (owner !== null) {
    const select = dialog.querySelector('select')!;
    select.value = owner;
    select.dispatchEvent(new Event('change'));
  }
  const area = dialog.querySelector('textarea')!;
  area.value = reason;
  area.dispatchEvent(new Event('input'));
}

const submit = (dialog: HTMLElement) =>
  dialog.querySelector('form')!.dispatchEvent(new Event('submit'));

describe('DeliveredPairsPanel', () => {
  it('lists every pair with owner, claim and retired state', async () => {
    const { row } = await setup();
    expect(api.getDeliveredPairs).toHaveBeenCalledWith(PRODUCT_ID);
    const claimed = row(CLAIMED.id).textContent ?? '';
    expect(claimed).toContain('Procore and Acumatica');
    expect(claimed).toContain('Owner: Rivets');
    expect(claimed).toContain('Claimed');
    expect(claimed).toContain('Live');
    const retired = row(RETIRED.id).textContent ?? '';
    expect(retired).toContain('No owner on file');
    expect(retired).toContain('Not claimed');
    expect(retired).toContain('Retired by AEC Integrations');
  });

  it('says so when the product delivers nothing', async () => {
    api.getDeliveredPairs.mockResolvedValue({ ...RESPONSE, pairs: [] });
    const { el } = await setup();
    expect(el.textContent).toContain('No pairs are recorded as delivered through this product.');
  });

  it('opens a dialog on its title, named for the pair, with the vendors A to Z', async () => {
    const { fixture, row } = await setup();
    const dialog = await openForm(fixture, row(CLAIMED.id));
    expect(dialog.querySelector('h2')?.textContent?.trim()).toBe('Change owner');
    expect(document.activeElement).toBe(dialog.querySelector('h2'));
    expect(dialog.textContent).toContain('Procore and Acumatica');
    const options = [...dialog.querySelectorAll('option')].map((o) => o.textContent?.trim());
    expect(options).toEqual(['No owner', 'Acumatica Inc', 'Procore Technologies', 'Rivets']);
    expect(dialog.textContent).toContain('clears its claim');
    // The row keeps only its opener: no form under it.
    expect(row(CLAIMED.id).querySelector('form')).toBeNull();
  });

  it('requires a reason before it sends, and stays open', async () => {
    const { fixture, row } = await setup();
    const dialog = await openForm(fixture, row(CLAIMED.id));
    submit(dialog);
    await settle(fixture);
    expect(api.setIntegrationOwner).not.toHaveBeenCalled();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Add a reason');
    expect(document.activeElement).toBe(dialog.querySelector('textarea'));
    await afterClose(fixture);
    expect(ownerDialog()).not.toBeNull();
  });

  it('saves the picked owner with the reason, closes, splices the row and announces', async () => {
    api.setIntegrationOwner.mockResolvedValue({
      changed: true,
      pair: { ...CLAIMED, owner: PROCORE_CO, claimed_at: null },
    });
    const { fixture, row, announce } = await setup();
    const dialog = await openForm(fixture, row(CLAIMED.id));
    fill(dialog, PROCORE_CO.id, 'Procore sells this sync, per its marketplace page.');
    submit(dialog);
    await settle(fixture);
    expect(api.setIntegrationOwner).toHaveBeenCalledWith(CLAIMED.id, {
      owner_vendor_id: PROCORE_CO.id,
      reason: 'Procore sells this sync, per its marketplace page.',
    });
    await afterClose(fixture);
    expect(ownerDialog()).toBeNull();
    expect(row(CLAIMED.id).textContent).toContain('Owner: Procore Technologies');
    expect(row(CLAIMED.id).textContent).toContain('Not claimed');
    // Said once the dialog has closed, by the host dialog's region.
    expect(announce).toHaveBeenCalledWith(
      'Owner of Procore and Acumatica saved: Procore Technologies.',
    );
    expect(document.activeElement).toBe(changeButton(row(CLAIMED.id)));
  });

  it('sends null for No owner', async () => {
    api.setIntegrationOwner.mockResolvedValue({
      changed: true,
      pair: { ...CLAIMED, owner: null, claimed_at: null },
    });
    const { fixture, row } = await setup();
    const dialog = await openForm(fixture, row(CLAIMED.id));
    fill(dialog, '__none__', 'Nobody offers it.');
    submit(dialog);
    await settle(fixture);
    expect(api.setIntegrationOwner.mock.calls[0]![1].owner_vendor_id).toBeNull();
  });

  it('closes, says so and reloads on a race', async () => {
    api.setIntegrationOwner.mockRejectedValueOnce(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'INTEGRATION_CHANGED_WHILE_SAVING' } },
      }),
    );
    const { fixture, row, announce } = await setup();
    const dialog = await openForm(fixture, row(CLAIMED.id));
    fill(dialog, null, 'Because.');
    submit(dialog);
    await settle(fixture);
    await afterClose(fixture);
    expect(ownerDialog()).toBeNull();
    expect(announce).toHaveBeenCalledWith(
      'The pair changed while you were saving. Nothing was written. The list is reloaded.',
    );
    expect(api.getDeliveredPairs).toHaveBeenCalledTimes(2);
  });

  it('names a refusal inside the dialog and stays open', async () => {
    api.setIntegrationOwner.mockRejectedValueOnce(new HttpErrorResponse({ status: 404 }));
    const { fixture, row, announce } = await setup();
    const dialog = await openForm(fixture, row(CLAIMED.id));
    fill(dialog, null, 'Because.');
    submit(dialog);
    await settle(fixture);
    await afterClose(fixture);
    expect(ownerDialog()).not.toBeNull();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('no longer exists');
    expect(announce).not.toHaveBeenCalled();
  });

  it('offers a retry when the read fails', async () => {
    api.getDeliveredPairs.mockRejectedValueOnce(new Error('down'));
    const { fixture, el } = await setup();
    expect(el.textContent).toContain('Could not load the pairs this product delivers.');
    (el.querySelector('button') as HTMLButtonElement).click();
    await settle(fixture);
    expect(el.querySelector('[data-delivered-pair]')).not.toBeNull();
  });
});

/**
 * AECI-2549: the owner dialog stacks on the Products tab's dialog. This host stands
 * in for `vendor-products-table`: an outer `AdminFormDialog` that waits on the
 * panel's `busyChange`, as the real one does.
 */
@Component({
  imports: [AdminDialogBody, AdminFormDialog, DeliveredPairsPanel],
  template: `
    <aec-admin-form-dialog
      dialogTitle="Integrations through Rivets Sync"
      [busy]="busy()"
      testId="outer"
    >
      <ng-template aecAdminDialogBody>
        <aec-delivered-pairs-panel productId="${PRODUCT_ID}" (busyChange)="busy.set($event)" />
      </ng-template>
    </aec-admin-form-dialog>
  `,
})
class StackHost {
  readonly busy = signal(false);
  readonly outer = viewChild.required(AdminFormDialog);
}

describe('DeliveredPairsPanel stacked on the Products tab dialog (AECI-2549)', () => {
  const outer = () => document.querySelector<HTMLElement>('[data-testid="outer"]');
  const escape = (target: HTMLElement) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  async function openBoth() {
    const fixture = TestBed.createComponent(StackHost);
    await settle(fixture);
    fixture.componentInstance.outer().open();
    await settle(fixture);
    const row = outer()!.querySelector<HTMLElement>(`[data-delivered-pair="${CLAIMED.id}"]`)!;
    const inner = await openForm(fixture, row);
    return { fixture, row, inner };
  }

  it('Escape closes only the owner dialog and focus returns to the row button', async () => {
    const { fixture, row, inner } = await openBoth();
    expect(inner).not.toBeNull();
    escape(inner);
    await afterClose(fixture);
    expect(ownerDialog()).toBeNull();
    expect(outer()).not.toBeNull();
    expect(document.activeElement).toBe(changeButton(row));
  });

  it('while the save runs, Escape closes neither dialog', async () => {
    let resolve!: (value: unknown) => void;
    api.setIntegrationOwner.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const { fixture, inner } = await openBoth();
    fill(inner, null, 'Because.');
    submit(inner);
    await settle(fixture);
    expect(inner.getAttribute('aria-busy')).toBe('true');
    expect(outer()!.getAttribute('aria-busy')).toBe('true');
    escape(inner);
    await afterClose(fixture);
    expect(ownerDialog()).not.toBeNull();
    expect(outer()).not.toBeNull();

    resolve({ changed: false, pair: CLAIMED });
    await settle(fixture);
    await afterClose(fixture);
    expect(ownerDialog()).toBeNull();
    expect(outer()).not.toBeNull();
    expect(outer()!.getAttribute('aria-busy')).toBeNull();
  });
});
