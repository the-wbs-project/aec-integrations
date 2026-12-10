/**
 * AECI-2449 — "Integrations you asked us to move" on Messages
 * (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8).
 *
 * What these pin:
 *   1. Nothing renders when the vendor has sent no request.
 *   2. Each of the five statuses reads in plain words, and a decline carries AECi's reason.
 *   3. A row names the integration and the two products, or the products when it has no name.
 *   4. The list re-reads when the store's notification feed moves, once loaded.
 *   5. A failed first read offers a retry.
 */
import type { VendorIntegrationMoveRequest } from '@aeci/shared';
import { provideHttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VendorApi } from '../vendor-api';
import { VENDOR_ME_FIXTURE } from '../vendor-fixtures';
import { VendorPortalStore } from '../vendor-portal-store';

import { VendorMoveRequestsList } from './vendor-move-requests-list';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

const product = (slug: string, name: string) => ({ id: `id-${slug}`, slug, name });
const base: VendorIntegrationMoveRequest = {
  id: '00000000-0000-4000-8000-000000000001',
  integration_id: 'i-1',
  anchor: 'integration',
  integration_name: 'Procore PF for Sage',
  from_product: product('procore-pf', 'Procore Project Financials'),
  to_product: product('procore', 'Procore'),
  unchanged_product: product('sage-300', 'Sage 300'),
  reason_code: 'not_owner',
  note: null,
  status: 'open',
  decision_reason: null,
  decided_at: null,
  pair_path: '/products/procore-pf/integrations/sage-300',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const FIXTURE: VendorIntegrationMoveRequest[] = [
  base,
  { ...base, id: id(2), status: 'moved' },
  {
    ...base,
    id: id(3),
    status: 'declined',
    decision_reason: 'The module is the right product.',
  },
  { ...base, id: id(4), status: 'withdrawn' },
  { ...base, id: id(5), status: 'closed', integration_name: null },
];

let listMoveRequests: ReturnType<typeof vi.fn>;
let getNotifications: ReturnType<typeof vi.fn>;

beforeEach(() => {
  TestBed.resetTestingModule();
  listMoveRequests = vi.fn().mockResolvedValue({ requests: FIXTURE });
  getNotifications = vi.fn().mockResolvedValue({ notifications: [] });
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      {
        provide: VendorApi,
        useValue: { listMoveRequests, getNotifications } as Partial<VendorApi>,
      },
      VendorPortalStore,
    ],
  });
  TestBed.inject(VendorPortalStore).seed(VENDOR_ME_FIXTURE);
});
afterEach(() => vi.restoreAllMocks());

async function create(): Promise<ComponentFixture<VendorMoveRequestsList>> {
  const fixture = TestBed.createComponent(VendorMoveRequestsList);
  fixture.detectChanges();
  await flush();
  fixture.detectChanges();
  return fixture;
}

const el = (fixture: ComponentFixture<unknown>) => fixture.nativeElement as HTMLElement;
const rows = (fixture: ComponentFixture<unknown>) => [
  ...el(fixture).querySelectorAll<HTMLElement>('[data-request-id]'),
];

describe('VendorMoveRequestsList', () => {
  it('renders nothing when the vendor has sent no request', async () => {
    listMoveRequests.mockResolvedValue({ requests: [] });
    const fixture = await create();
    expect(el(fixture).textContent?.trim()).toBe('');
  });

  it('reads each status in plain words, with the decline reason', async () => {
    const fixture = await create();
    expect(el(fixture).querySelector('h3')?.textContent?.trim()).toBe(
      'Integrations you asked us to move',
    );
    const statuses = rows(fixture).map((row) =>
      row.querySelector('[data-testid="request-status"]')?.textContent?.trim(),
    );
    expect(statuses).toEqual([
      'Waiting for AEC Integrations',
      'Moved',
      'Declined: The module is the right product.',
      'Withdrawn',
      'Closed because the integration was retired',
    ]);
  });

  it('names the integration and the two products, or the products when it has no name', async () => {
    const fixture = await create();
    const first = rows(fixture)[0]!.textContent ?? '';
    expect(first).toContain('Procore PF for Sage');
    expect(first).toContain('From Procore Project Financials to Procore');
    expect(rows(fixture)[4]!.textContent).toContain('Procore Project Financials and Sage 300');
  });

  it('AECI-2456: shows the note, the decided date, and the new page of a moved request', async () => {
    listMoveRequests.mockResolvedValue({
      requests: [
        { ...base, note: 'It is on the module.' },
        {
          ...base,
          id: id(2),
          status: 'moved',
          decided_at: '2026-12-03T00:00:00.000Z',
          pair_path: '/products/procore/integrations/sage-300',
        },
      ],
    });
    const fixture = await create();
    const [open, moved] = rows(fixture);
    expect(open!.querySelector('[data-testid="request-note"]')?.textContent).toContain(
      'Your note: It is on the module.',
    );
    expect(open!.querySelector('[data-testid="request-public-page"]')).toBeNull();
    expect(moved!.textContent).toContain('Decided Dec 3, 2026');
    expect(moved!.querySelector('[data-testid="request-public-page"]')?.getAttribute('href')).toBe(
      '/products/procore/integrations/sage-300',
    );
    expect(moved!.querySelector('[data-testid="request-note"]')).toBeNull();
  });

  it('re-reads when the notification feed moves, and not before it has loaded', async () => {
    const fixture = await create();
    expect(listMoveRequests).toHaveBeenCalledTimes(1);
    await TestBed.inject(VendorPortalStore).revalidate(['notifications']);
    fixture.detectChanges();
    await flush();
    expect(listMoveRequests).toHaveBeenCalledTimes(2);
  });

  it('offers a retry when the first read fails', async () => {
    listMoveRequests.mockRejectedValue(new Error('down'));
    const fixture = await create();
    expect(el(fixture).querySelector('[data-testid="move-requests-failed"]')).not.toBeNull();
  });
});
