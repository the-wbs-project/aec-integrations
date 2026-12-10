/**
 * AECI-1046 — the Integrations tab on `/admin/vendors/:id`: the vendor-held rows a
 * vendor owns, and the admin retire, restore and (AECI-2452) move.
 *
 * What these pin:
 *   1. Each row offers exactly the action the API will take: Move and Retire on a live
 *      row, Restore on an AECi retire, nothing on an owner retire.
 *   2. AECI-2482: each action opens a titled dialog, never a form under the row.
 *      Opening it sends nothing; an empty reason sends nothing.
 *   3. The dialog cannot be dismissed while it sends. A save closes it, the result is
 *      announced once it has closed, and focus returns to the row's button.
 *   4. A lost race closes the dialog, announces and reloads the list.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminVendorIntegrationRow } from '@aeci/shared';

import { AdminRequestsApi } from '../requests/admin-requests-api';
import { AdminVendorsApi } from './admin-vendors-api';
import { AdminIntegrationMove } from './integration-move-control';
import {
  ADMIN_RETIRE_FORM_START_OPEN,
  VendorIntegrationsPanel,
  adminRetireErrorMessage,
} from './vendor-integrations-panel';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
const VENDOR_ID = '00000000-0000-4000-8000-000000000010';

function makeRow(over: Partial<AdminVendorIntegrationRow> = {}): AdminVendorIntegrationRow {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    anchor: 'integration',
    connector: null,
    connector_powered: false,
    name: 'Revit for MicroStation',
    source: { id: '00000000-0000-4000-8000-000000000201', slug: 'revit', name: 'Revit' },
    target: {
      id: '00000000-0000-4000-8000-000000000202',
      slug: 'microstation',
      name: 'MicroStation',
    },
    origin: 'aeci',
    claimed_at: '2026-09-01T00:00:00.000Z',
    retired_at: null,
    retired_by: null,
    pair_path: '/products/microstation/integrations/revit',
    updated_at: '2026-09-01T00:00:00.000Z',
    ...over,
  };
}

const retiredResponse = (id: string) => ({
  integration: {
    id,
    retired_at: '2026-09-22T00:00:00.000Z',
    retired_by: 'aeci',
    updated_at: '2026-09-22T00:00:00.000Z',
  },
  withdrawn_contest_ids: [],
});

let api: {
  listIntegrations: ReturnType<typeof vi.fn>;
  setIntegrationRetired: ReturnType<typeof vi.fn>;
  checkIntegrationMove: ReturnType<typeof vi.fn>;
  moveIntegration: ReturnType<typeof vi.fn>;
};

function apiError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
}

function configure(startOpen: string | null = null): void {
  TestBed.resetTestingModule();
  api = {
    listIntegrations: vi.fn(),
    setIntegrationRetired: vi.fn(),
    checkIntegrationMove: vi.fn(),
    moveIntegration: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: AdminVendorsApi, useValue: api as unknown as AdminVendorsApi },
      { provide: AdminRequestsApi, useValue: { searchProducts: vi.fn() } },
      ...(startOpen ? [{ provide: ADMIN_RETIRE_FORM_START_OPEN, useValue: startOpen }] : []),
    ],
  });
}

beforeEach(() => configure());
afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await flush();
  }
}

async function create(rows: AdminVendorIntegrationRow[]) {
  api.listIntegrations.mockResolvedValue({ data: rows, page: 1, perPage: 100, total: rows.length });
  const fixture = TestBed.createComponent(VendorIntegrationsPanel);
  fixture.componentRef.setInput('vendorId', VENDOR_ID);
  const announced: string[] = [];
  fixture.componentInstance.announce.subscribe((m) => announced.push(m));
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  return { fixture, el: fixture.nativeElement as HTMLElement, announced };
}

/** The overlay renders into the CDK container on `document.body`. */
function dialog(): HTMLElement | null {
  return document.querySelector('[data-testid="admin-integration-dialog"]');
}

const button = (el: Element, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);

async function open(fixture: ComponentFixture<unknown>, el: HTMLElement, label: string) {
  const opener = button(el, label)!;
  opener.focus();
  opener.click();
  await settle(fixture);
  return dialog()!;
}

function typeReason(d: HTMLElement, value: string): void {
  const area = d.querySelector('textarea')!;
  area.value = value;
  area.dispatchEvent(new Event('input'));
}

describe('which action each row offers', () => {
  it('offers Move and Retire on a live row, Restore on an AECi retire, and nothing on an owner retire', async () => {
    const { el } = await create([
      makeRow({ id: '00000000-0000-4000-8000-000000000101', name: 'A live one' }),
      makeRow({
        id: '00000000-0000-4000-8000-000000000102',
        name: 'B aeci',
        retired_at: '2026-09-21T00:00:00.000Z',
        retired_by: 'aeci',
      }),
      makeRow({
        id: '00000000-0000-4000-8000-000000000103',
        name: 'C owner',
        retired_at: '2026-09-20T00:00:00.000Z',
        retired_by: 'owner',
      }),
    ]);
    const rows = [...el.querySelectorAll('tbody tr')];
    expect(rows[0]!.textContent).toContain('Live');
    expect(button(rows[0]!, 'Move')).toBeTruthy();
    expect(button(rows[0]!, 'Retire')).toBeTruthy();
    expect(rows[1]!.textContent).toContain('Retired by AEC Integrations');
    expect(button(rows[1]!, 'Restore')).toBeTruthy();
    expect(rows[2]!.textContent).toContain('Retired by the owner');
    expect(rows[2]!.textContent).toContain('Only the owner can restore it');
    expect(rows[2]!.querySelector('button')).toBeNull();
    expect(api.listIntegrations).toHaveBeenCalledWith(VENDOR_ID, { page: 1, perPage: 100 });
  });

  it('says so when the vendor holds none', async () => {
    const { el } = await create([]);
    expect(el.textContent).toContain('This vendor holds no integrations.');
  });
});

describe('the dialog, not a form under the row (AECI-2482)', () => {
  it('Retire opens a titled dialog that takes focus on its title, and nothing under the row', async () => {
    const { fixture, el } = await create([makeRow()]);
    expect(button(el, 'Retire')!.getAttribute('aria-haspopup')).toBe('dialog');
    const d = await open(fixture, el, 'Retire');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe(
      'Retire this integration as AEC Integrations?',
    );
    expect(document.activeElement).toBe(d.querySelector('h2'));
    // The table has one row and no form: the form lives in the overlay.
    expect(el.querySelector('form')).toBeNull();
    expect(el.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('Move opens a dialog with the setup, and no form under the row', async () => {
    const { fixture, el } = await create([makeRow()]);
    const d = await open(fixture, el, 'Move');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe(
      'Move this integration as AEC Integrations',
    );
    expect(d.querySelector('[data-testid="admin-integration-move"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="admin-integration-move"]')).toBeNull();
  });

  it("the move's Cancel closes the dialog and focus returns to Move", async () => {
    const row = makeRow();
    const { fixture, el } = await create([row]);
    const d = await open(fixture, el, 'Move');
    button(d, 'Cancel')!.click();
    await closeDelay();
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`admin-integration-move-action-${row.id}`);
  });

  it('a committed move closes the dialog, then announces and reloads', async () => {
    const row = makeRow();
    const { fixture, el, announced } = await create([row]);
    await open(fixture, el, 'Move');
    const move = fixture.debugElement.query(By.directive(AdminIntegrationMove))
      .componentInstance as unknown as { moved: { emit(v: unknown): void } };
    move.moved.emit({
      integration: {
        products: { a: row.source, b: { id: 'x', slug: 'openroads', name: 'OpenRoads' } },
      },
    });
    await settle(fixture);
    // Not announced while the dialog is still open: the page is hidden behind it.
    expect(announced).toHaveLength(0);
    await closeDelay();
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(announced[0]).toContain('Integration moved. It is now between Revit and OpenRoads');
    expect(api.listIntegrations).toHaveBeenCalledTimes(2);
    expect(document.activeElement?.id).toBe(`admin-integration-move-action-${row.id}`);
  });

  it('the preview token opens the dialog once the list loads', async () => {
    const row = makeRow({ retired_at: '2026-09-21T00:00:00.000Z', retired_by: 'aeci' });
    configure(row.id);
    const { fixture } = await create([row]);
    await settle(fixture);
    expect(dialog()?.querySelector('h2')?.textContent?.trim()).toBe('Restore this integration?');
  });
});

describe('retire', () => {
  it('holds a required reason and sends nothing until submitted', async () => {
    const { fixture, el } = await create([makeRow()]);
    const d = await open(fixture, el, 'Retire');
    // AECI-1159: the reason is the vendor's to read; the internal note is not.
    expect(d.textContent).toContain('Reason shown to the vendor (required)');
    expect(d.textContent).toContain('Internal note (optional, never shown to the vendor)');
    const labels = [...d.querySelectorAll('label')].map((l) => l.getAttribute('for'));
    for (const id of labels) expect(d.querySelector(`[id="${id}"]`)).toBeTruthy();
    expect(api.setIntegrationRetired).not.toHaveBeenCalled();

    // An empty reason is refused in the dialog.
    button(d, 'Retire integration')!.click();
    await settle(fixture);
    expect(d.querySelector('[role="alert"]')?.textContent).toContain(
      'Enter a reason for the vendor.',
    );
    expect(api.setIntegrationRetired).not.toHaveBeenCalled();
  });

  it('retires, closes, updates the row, announces once closed and refocuses Retire', async () => {
    const row = makeRow();
    api.setIntegrationRetired.mockResolvedValue(retiredResponse(row.id));
    const { fixture, el, announced } = await create([row]);
    const d = await open(fixture, el, 'Retire');
    typeReason(d, '  False listing.  ');
    button(d, 'Retire integration')!.click();
    await settle(fixture);
    expect(api.setIntegrationRetired).toHaveBeenCalledWith(row.id, 'retire', 'False listing.', '');
    expect(announced).toHaveLength(0);
    await closeDelay();
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(el.textContent).toContain('Retired by AEC Integrations');
    expect(button(el, 'Restore')).toBeTruthy();
    expect(announced[0]).toContain('Integration retired.');
    expect(document.activeElement?.id).toBe(`admin-integration-action-${row.id}`);
  });

  it('AECI-1159: sends the internal note beside the vendor reason', async () => {
    const row = makeRow();
    api.setIntegrationRetired.mockResolvedValue(retiredResponse(row.id));
    const { fixture, el } = await create([row]);
    const d = await open(fixture, el, 'Retire');
    typeReason(d, 'False listing.');
    const note = d.querySelectorAll('textarea')[1]!;
    note.value = 'Ticket 12.';
    note.dispatchEvent(new Event('input'));
    button(d, 'Retire integration')!.click();
    await settle(fixture);
    expect(api.setIntegrationRetired).toHaveBeenCalledWith(
      row.id,
      'retire',
      'False listing.',
      'Ticket 12.',
    );
  });

  it('Cancel closes the dialog and returns focus to the trigger', async () => {
    const { fixture, el } = await create([makeRow()]);
    const d = await open(fixture, el, 'Retire');
    button(d, 'Cancel')!.click();
    await closeDelay();
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(button(el, 'Retire'));
  });

  it('closes, announces and reloads the list when the row changed under it', async () => {
    const { fixture, el, announced } = await create([makeRow()]);
    api.setIntegrationRetired.mockRejectedValue(apiError(409, 'INTEGRATION_RETIRED'));
    const d = await open(fixture, el, 'Retire');
    typeReason(d, 'Abuse.');
    button(d, 'Retire integration')!.click();
    await settle(fixture);
    await closeDelay();
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(api.listIntegrations).toHaveBeenCalledTimes(2);
    expect(announced[0]).toContain('already retired');
  });
});

describe('an evidenced pair (AECI-1091)', () => {
  const pairRow = () =>
    makeRow({
      id: '00000000-0000-4000-8000-000000000109',
      anchor: 'evidenced_pair',
      name: 'Agave: Revit to MicroStation',
      connector: { id: '00000000-0000-4000-8000-000000000203', slug: 'agave', name: 'Agave Sync' },
    });

  it('names the connector on the row and in the retire dialog', async () => {
    const { fixture, el } = await create([pairRow()]);
    expect(el.querySelector('[data-testid="admin-integration-via"]')?.textContent).toContain(
      'Delivered through Agave Sync',
    );
    const d = await open(fixture, el, 'Retire');
    const body = d.querySelector('[data-testid="admin-retire-body-connector"]');
    expect(body?.textContent).toContain('stops counting on both products and on');
    expect(body?.textContent).toContain('Agave Sync');
    expect(api.setIntegrationRetired).not.toHaveBeenCalled();
  });

  it('retires a pair through the same route, by its id', async () => {
    const row = pairRow();
    api.setIntegrationRetired.mockResolvedValue(retiredResponse(row.id));
    const { fixture, el } = await create([row]);
    const d = await open(fixture, el, 'Retire');
    typeReason(d, 'False listing.');
    button(d, 'Retire integration')!.click();
    await settle(fixture);
    expect(api.setIntegrationRetired).toHaveBeenCalledWith(row.id, 'retire', 'False listing.', '');
    expect(el.textContent).toContain('Retired by AEC Integrations');
  });
});

describe('restore', () => {
  it('restores an AECi retire with a reason', async () => {
    const row = makeRow({ retired_at: '2026-09-21T00:00:00.000Z', retired_by: 'aeci' });
    api.setIntegrationRetired.mockResolvedValue({
      integration: {
        id: row.id,
        retired_at: null,
        retired_by: null,
        updated_at: '2026-09-22T00:00:00.000Z',
      },
      withdrawn_contest_ids: [],
    });
    const { fixture, el } = await create([row]);
    const d = await open(fixture, el, 'Restore');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Restore this integration?');
    typeReason(d, 'Vendor corrected the listing.');
    button(d, 'Restore integration')!.click();
    await settle(fixture);
    expect(api.setIntegrationRetired).toHaveBeenCalledWith(
      row.id,
      'restore',
      'Vendor corrected the listing.',
      '',
    );
    expect(el.textContent).toContain('Live');
  });

  it('explains an owner retire refusal', () => {
    expect(adminRetireErrorMessage(apiError(409, 'INTEGRATION_RETIRED_BY_OWNER'))).toContain(
      'only the owner can restore it',
    );
  });
});

describe('focus and button severity (AECI-2112)', () => {
  const escape = (target: EventTarget) => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };

  it('Escape closes the dialog and returns focus to Retire', async () => {
    const row = makeRow();
    const { fixture, el } = await create([row]);
    const d = await open(fixture, el, 'Retire');
    escape(d.querySelector('textarea')!);
    await closeDelay();
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`admin-integration-action-${row.id}`);
  });

  it('cannot be dismissed while the retire is in flight', async () => {
    let resolve!: (v: unknown) => void;
    api.setIntegrationRetired.mockReturnValue(new Promise((r) => (resolve = r)));
    const row = makeRow();
    const { fixture, el } = await create([row]);
    const d = await open(fixture, el, 'Retire');
    typeReason(d, 'False listing.');
    button(d, 'Retire integration')!.click();
    await settle(fixture);
    const esc = escape(d.querySelector('textarea')!);
    expect(esc.defaultPrevented).toBe(true);
    expect(d.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
    expect(button(d, 'Cancel')!.disabled).toBe(true);
    expect(d.getAttribute('aria-busy')).toBe('true');
    await closeDelay();
    await settle(fixture);
    expect(dialog()).not.toBeNull();
    resolve(retiredResponse(row.id));
    await settle(fixture);
    await closeDelay();
    await settle(fixture);
    expect(dialog()).toBeNull();
  });

  it('a refused retire keeps the dialog open and moves focus to its message', async () => {
    api.setIntegrationRetired.mockRejectedValue(apiError(500, 'INTERNAL'));
    const row = makeRow();
    const { fixture, el } = await create([row]);
    const d = await open(fixture, el, 'Retire');
    typeReason(d, 'False listing.');
    button(d, 'Retire integration')!.click();
    await settle(fixture);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe(`admin-integration-${row.id}-error`);
  });

  it('confirms a retire with a danger button: Restore reopens none of what it closes (DESIGN.md §5)', async () => {
    const { fixture, el } = await create([makeRow()]);
    const d = await open(fixture, el, 'Retire');
    expect(button(d, 'Retire integration')!.getAttribute('data-variant')).toBe('danger');
  });
});
