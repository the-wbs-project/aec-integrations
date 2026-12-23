/**
 * AECI-2453 — the "Change product" wizard (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.10),
 * mounted directly over a fake API: the title-first dialog, the four counted steps,
 * a lane 1 move to the receipt, a lane 2 confirm in danger, a lane 5 stop, and a
 * refused save that re-renders step 3 from the error body.
 */
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  IntegrationMoveCheckResponse,
  IntegrationMoveStatus,
  VendorIntegrationMoveRequest,
} from '@aeci/shared';

import { expectTitleFirstDialog } from '../../core/testing/title-first-dialog.harness';
import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorApi } from '../vendor-api';
import { VENDOR_ME_FIXTURE } from '../vendor-fixtures';
import { VendorPortalStore } from '../vendor-portal-store';

import { IntegrationMoveDialog } from './integration-move-dialog';
import { IntegrationMoveRequestsState } from './integration-move-requests-state';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

const A = { id: 'prod-a', name: 'Procore', slug: 'procore' };
const B = { id: 'prod-b', name: 'Acumatica', slug: 'acumatica' };
const TO = { id: 'prod-to', name: 'Sage Intacct', slug: 'sage-intacct' };
const ROW = '00000000-0000-4000-8000-000000005263';

function read(
  lane: IntegrationMoveCheckResponse['lane'],
  reason: IntegrationMoveCheckResponse['reason'] = null,
  status: Partial<IntegrationMoveStatus> = {},
): IntegrationMoveCheckResponse {
  return {
    lane,
    reason,
    outcome:
      lane === null
        ? null
        : {
            kept: [{ item: 'record', count: null }],
            cleared: lane === 2 ? [{ item: 'other_confirmations', count: 2 }] : [],
            rekeyed: [{ item: 'pair_address', count: null }],
          },
    status: {
      anchor: 'integration',
      delivery: 'sync_service',
      caller_role: 'owner',
      products: { a: A, b: B },
      connector: { id: 'prod-sync', name: 'Summit Sync', slug: 'summit-sync' },
      owner: { id: 'v-1', name: 'Summit Software' },
      claimed: true,
      claim_and_move: false,
      retired: false,
      vetoed: false,
      data_flows: 2,
      other_confirmations: 0,
      open_contests: 0,
      open_reports: 0,
      open_threads: 0,
      promote_writable: false,
      from_product_id: lane === null ? null : B.id,
      to_product_id: lane === null ? null : TO.id,
      to_product: lane === null ? null : TO,
      same_company: lane === null ? null : false,
      in_family: lane === null ? null : false,
      changed_side_links: lane === null ? null : 0,
      duplicates: lane === null ? null : [],
      destination_vetoed: lane === null ? null : false,
      frame_reversed: lane === null ? null : false,
      module_through: null,
      name: null,
      name_locked: false,
      ...status,
    },
  };
}

let api: {
  moveCheck: ReturnType<typeof vi.fn>;
  moveIntegration: ReturnType<typeof vi.fn>;
  createMoveRequest: ReturnType<typeof vi.fn>;
  listMoveRequests: ReturnType<typeof vi.fn>;
};
let revalidate: ReturnType<typeof vi.fn>;

/** A request as the server returns it (AECI-2456). */
function moveRequest(
  over: Partial<VendorIntegrationMoveRequest> = {},
): VendorIntegrationMoveRequest {
  return {
    id: '00000000-0000-4000-8000-000000009001',
    integration_id: ROW,
    anchor: 'integration',
    integration_name: null,
    from_product: B,
    to_product: TO,
    unchanged_product: A,
    reason_code: 'not_owner',
    note: null,
    status: 'open',
    decision_reason: null,
    decided_at: null,
    pair_path: null,
    created_at: '2026-12-08T12:00:00.000Z',
    updated_at: '2026-12-08T12:00:00.000Z',
    ...over,
  };
}

beforeEach(() => {
  TestBed.resetTestingModule();
  api = {
    moveCheck: vi.fn(),
    moveIntegration: vi.fn(),
    createMoveRequest: vi.fn(),
    listMoveRequests: vi.fn().mockResolvedValue({ requests: [] }),
  };
  revalidate = vi.fn().mockResolvedValue(undefined);
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      provideRouter([]),
      IntegrationMoveRequestsState,
      { provide: VendorApi, useValue: api as unknown as VendorApi },
      { provide: VendorPortalAnnouncer, useValue: { announce: vi.fn() } },
      {
        provide: VendorPortalStore,
        useValue: {
          me: signal(VENDOR_ME_FIXTURE),
          integrations: signal([]),
          ownedIntegrations: signal([]),
          notifications: signal([]),
          revalidate,
        },
      },
    ],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => n.remove());
});

async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    fixture.detectChanges();
    await flush();
  }
  fixture.detectChanges();
}

const dialog = () => document.querySelector<HTMLElement>('.cdk-overlay-container .aec-dialog')!;
const byTestId = (id: string) => dialog().querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => dialog().textContent?.replace(/\s+/g, ' ') ?? '';

/** Open on the row with the side and new product already chosen, as "Move another" does. */
async function openPrefilled(
  proposal: IntegrationMoveCheckResponse,
  mode: 'move' | 'report' = 'move',
): Promise<ComponentFixture<IntegrationMoveDialog>> {
  api.moveCheck.mockImplementation(async (_id: string, p?: unknown) => (p ? proposal : read(null)));
  const fixture = TestBed.createComponent(IntegrationMoveDialog);
  fixture.componentRef.setInput('routedProduct', { id: A.id, slug: A.slug });
  await settle(fixture);
  fixture.componentInstance.open(
    { id: ROW, title: 'Procore and Acumatica' },
    { fromProductId: B.id, toProduct: TO },
    mode,
  );
  await settle(fixture);
  return fixture;
}

async function next(fixture: ComponentFixture<unknown>, id = 'move-continue'): Promise<void> {
  byTestId(id)!.click();
  await settle(fixture);
}

/** Walk a proposal to step 4, the confirm. */
async function toConfirm(proposal: IntegrationMoveCheckResponse) {
  const fixture = await openPrefilled(proposal);
  api.moveIntegration.mockResolvedValue({
    integration: {
      id: ROW,
      anchor: 'integration',
      lane: 1,
      from_product_id: B.id,
      to_product_id: TO.id,
      products: { a: A, b: TO },
      frame_reversed: false,
      claimed_now: false,
      claimed_at: '2026-12-08T12:00:00.000Z',
      maintained_by: 'vendor',
      last_reviewed_at: '2026-12-08T12:00:00.000Z',
      updated_at: '2026-12-08T12:00:00.000Z',
      pair_path: '/products/procore/integrations/sage-intacct',
      previous_pair_path: '/products/procore/integrations/acumatica',
    },
    outcome: proposal.outcome,
  });
  await next(fixture);
  await next(fixture);
  await next(fixture);
  return fixture;
}

const nameInput = () => byTestId('move-name') as HTMLInputElement | null;

async function typeName(fixture: ComponentFixture<unknown>, value: string): Promise<void> {
  const input = nameInput()!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await settle(fixture);
}

describe('IntegrationMoveDialog: the name in the move (AECI-2481)', () => {
  it('starts with the old product renamed to the new one, says so, and sends it', async () => {
    const fixture = await toConfirm(read(1, null, { name: 'Procore and Acumatica sync' }));
    expect(nameInput()?.value).toBe('Procore and Sage Intacct sync');
    const label = dialog().querySelector(`label[for="${nameInput()!.id}"]`);
    expect(label?.textContent?.trim()).toBe('Integration name');
    expect(byTestId('move-name-hint')?.textContent).toContain(
      'The name mentioned Acumatica, so we changed it to Sage Intacct.',
    );
    expect(nameInput()!.getAttribute('aria-describedby')).toContain('vendor-move-name-hint');

    await next(fixture, 'move-confirm');
    expect(api.moveIntegration).toHaveBeenCalledWith(ROW, {
      from_product_id: B.id,
      to_product_id: TO.id,
      expected_lane: 1,
      name: 'Procore and Sage Intacct sync',
    });
  });

  it('starts with the current name when it does not mention the old product, and sends none', async () => {
    const fixture = await toConfirm(read(1, null, { name: 'Summit bridge' }));
    expect(nameInput()?.value).toBe('Summit bridge');
    expect(byTestId('move-name-hint')?.textContent).not.toContain('so we changed it');
    await next(fixture, 'move-confirm');
    expect(api.moveIntegration.mock.calls[0]![1]).not.toHaveProperty('name');
  });

  it('sends a name the vendor typed, trimmed', async () => {
    const fixture = await toConfirm(read(1, null, { name: 'Summit bridge' }));
    await typeName(fixture, '  Summit bridge for Sage  ');
    await next(fixture, 'move-confirm');
    expect(api.moveIntegration.mock.calls[0]![1]).toMatchObject({
      name: 'Summit bridge for Sage',
    });
  });

  it('refuses to clear a name on record, and moves nothing', async () => {
    const fixture = await toConfirm(read(1, null, { name: 'Summit bridge' }));
    await typeName(fixture, '   ');
    await next(fixture, 'move-confirm');
    expect(api.moveIntegration).not.toHaveBeenCalled();
    expect(text()).toContain("Enter a name. An integration's name cannot be left empty.");
    expect(nameInput()!.getAttribute('aria-invalid')).toBe('true');
  });

  it('shows a locked name read-only, with who set it, and never sends it', async () => {
    const fixture = await toConfirm(
      read(1, null, { name: 'Procore and Acumatica sync', name_locked: true }),
    );
    expect(nameInput()).toBeNull();
    expect(byTestId('move-name-locked')?.textContent).toContain('Procore and Acumatica sync');
    expect(byTestId('move-name-locked')?.textContent).toContain(
      'AEC Integrations set this name, so the move keeps it.',
    );
    await next(fixture, 'move-confirm');
    expect(api.moveIntegration.mock.calls[0]![1]).not.toHaveProperty('name');
  });

  it('re-reads and shows the name read-only when AECi locked it during the save', async () => {
    const fixture = await toConfirm(read(1, null, { name: 'Procore and Acumatica sync' }));
    api.moveIntegration.mockReset();
    api.moveIntegration.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: {
          error: { code: 'FIELD_LOCKED_BY_AECI', message: 'x', details: { fields: ['name'] } },
        },
      }),
    );
    api.moveCheck.mockResolvedValue(
      read(1, null, { name: 'Procore and Acumatica sync', name_locked: true }),
    );
    await next(fixture, 'move-confirm');
    expect(byTestId('move-name-locked')).not.toBeNull();
    expect(text()).toContain(
      "AEC Integrations set this integration's name while you were moving it",
    );
  });

  it('offers no name field on a request to AEC Integrations', async () => {
    const fixture = await openPrefilled(read(4, 'not_owner', { name: 'Procore and Acumatica' }));
    await next(fixture);
    await next(fixture);
    await next(fixture);
    expect(byTestId('move-confirm')?.textContent?.trim()).toBe('Send request');
    expect(nameInput()).toBeNull();
  });
});

describe('IntegrationMoveDialog', () => {
  it('opens title first on step 1 of 4', async () => {
    await openPrefilled(read(1));
    expectTitleFirstDialog('Change product');
    expect(byTestId('move-progress')?.textContent).toContain('Step 1 of 4');
    expect(text()).toContain('Which product should change?');
  });

  it('walks a lane 1 move to the receipt and refreshes the list', async () => {
    const proposal = read(1);
    const fixture = await openPrefilled(proposal);
    api.moveIntegration.mockResolvedValue({
      integration: {
        id: ROW,
        anchor: 'integration',
        lane: 1,
        from_product_id: B.id,
        to_product_id: TO.id,
        products: { a: A, b: TO },
        frame_reversed: false,
        claimed_now: false,
        claimed_at: '2026-12-08T12:00:00.000Z',
        maintained_by: 'vendor',
        last_reviewed_at: '2026-12-08T12:00:00.000Z',
        updated_at: '2026-12-08T12:00:00.000Z',
        pair_path: '/products/procore/integrations/sage-intacct',
        previous_pair_path: '/products/procore/integrations/acumatica',
      },
      outcome: proposal.outcome,
    });

    await next(fixture);
    expect(byTestId('move-progress')?.textContent).toContain('Step 2 of 4');
    expect(byTestId('move-status')).not.toBeNull();

    await next(fixture);
    expect(byTestId('move-progress')?.textContent).toContain('Step 3 of 4');
    expect(byTestId('move-stays')?.textContent).toContain('Stays');
    expect(byTestId('move-cleared')?.textContent).toContain('Is cleared');
    expect(byTestId('move-moves')?.textContent).toContain('Moves to the new product');

    await next(fixture);
    const confirm = byTestId('move-confirm')!;
    expect(confirm.textContent?.trim()).toBe('Move it');
    expect(confirm.getAttribute('data-variant')).toBe('primary');

    await next(fixture, 'move-confirm');
    expect(api.moveIntegration).toHaveBeenCalledWith(ROW, {
      from_product_id: B.id,
      to_product_id: TO.id,
      expected_lane: 1,
    });
    expect(revalidate).toHaveBeenCalledWith(['integrations']);
    expect(byTestId('move-open-integration')).not.toBeNull();
    expect(byTestId('move-public-page')?.getAttribute('href')).toBe(
      '/products/procore/integrations/sage-intacct',
    );
  });

  it('lane 2 confirms in danger, and a claim-and-move says so', async () => {
    const fixture = await openPrefilled(
      read(2, 'items_cleared', { claim_and_move: true, claimed: false }),
    );
    await next(fixture);
    await next(fixture);
    expect(byTestId('move-cleared')?.textContent).toContain('2 answers other companies confirmed');
    await next(fixture);
    const confirm = byTestId('move-confirm')!;
    expect(confirm.textContent?.trim()).toBe('Claim and move');
    expect(confirm.getAttribute('data-variant')).toBe('danger');
  });

  it('lane 5 ends in the reason, with no move button', async () => {
    const fixture = await openPrefilled(read(5, 'vetoed', { vetoed: true }));
    await next(fixture);
    await next(fixture);
    expect(byTestId('move-stop')?.textContent).toContain('removed this integration');
    expect(byTestId('move-confirm')).toBeNull();
    expect(byTestId('move-close')).not.toBeNull();
  });

  it('a refused save re-renders step 3 from the error body', async () => {
    const fixture = await openPrefilled(read(1));
    api.moveIntegration.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: {
          error: {
            code: 'INTEGRATION_MOVE_DUPLICATE',
            details: read(5, 'duplicate', {
              duplicates: [
                { id: 'x', anchor: 'integration', claimed: true, retired: false, retired_by: null },
              ],
            }),
          },
        },
      }),
    );
    await next(fixture);
    await next(fixture);
    await next(fixture);
    await next(fixture, 'move-confirm');
    expect(byTestId('move-progress')?.textContent).toContain('Step 3 of 4');
    expect(byTestId('move-refusal')?.textContent).toContain('Something changed');
    expect(byTestId('move-existing')?.getAttribute('href')).toBe(
      '/products/procore/integrations/sage-intacct',
    );
    expect(byTestId('move-confirm')).toBeNull();
  });

  it('never shows the banned words on any step', async () => {
    const fixture = await openPrefilled(read(1));
    const seen: string[] = [text()];
    await next(fixture);
    seen.push(text());
    await next(fixture);
    seen.push(text());
    expect(seen.join(' ')).not.toMatch(/attestation|\blane\b|pair key|endpoint/i);
  });
});

describe('IntegrationMoveDialog: the request to AECi (AECI-2456)', () => {
  const notOwner = () => read(4, 'not_owner', { caller_role: 'endpoint', owner: null });

  it('"Report wrong product" opens title first, and lane 4 ends in "Send request"', async () => {
    const fixture = await openPrefilled(notOwner(), 'report');
    expectTitleFirstDialog('Report wrong product');
    expect(text()).toContain('Tell AEC Integrations which product');
    api.createMoveRequest.mockResolvedValue({ request: moveRequest({ note: 'On Sage.' }) });

    await next(fixture);
    await next(fixture);
    expect(byTestId('move-progress')?.textContent).toContain('Step 3 of 4');
    expect(text()).toContain('Why AEC Integrations makes this move');
    expect(byTestId('move-stop')?.textContent).toContain('that is not your company');
    const note = byTestId('move-request-note') as HTMLTextAreaElement;
    expect(note.getAttribute('maxlength')).toBe('2000');
    note.value = '  On Sage.  ';
    note.dispatchEvent(new Event('input'));
    await settle(fixture);

    await next(fixture);
    expect(byTestId('move-progress')?.textContent).toContain('Step 4 of 4');
    expect(text()).toContain('Send this request?');
    expect(byTestId('move-request-note-review')?.textContent).toContain('On Sage.');
    const send = byTestId('move-confirm')!;
    expect(send.textContent?.trim()).toBe('Send request');
    expect(send.getAttribute('data-variant')).toBe('primary');

    await next(fixture, 'move-confirm');
    expect(api.createMoveRequest).toHaveBeenCalledWith(ROW, {
      from_product_id: B.id,
      to_product_id: TO.id,
      note: 'On Sage.',
    });
    expect(text()).toContain('Request sent');
    expect(text()).toContain('AEC Integrations will move it or tell you why not.');
    expect(api.moveIntegration).not.toHaveBeenCalled();
    expect(TestBed.inject(IntegrationMoveRequestsState).openFor(ROW)?.id).toBe(moveRequest().id);
  });

  it('lane 3 is a request from the owner too, and a blank note is no note', async () => {
    const fixture = await openPrefilled(
      read(3, 'company_change', { delivery: 'direct', connector: null, other_confirmations: 1 }),
    );
    api.createMoveRequest.mockResolvedValue({
      request: moveRequest({ reason_code: 'company_change' }),
    });
    await next(fixture);
    await next(fixture);
    expect(byTestId('move-stop')?.textContent).toContain('made by a different company');
    await next(fixture);
    await next(fixture, 'move-confirm');
    expect(api.createMoveRequest).toHaveBeenCalledWith(ROW, {
      from_product_id: B.id,
      to_product_id: TO.id,
    });
  });

  it('a second request shows the one already open, with its date, and no send', async () => {
    const existing = moveRequest({ id: '00000000-0000-4000-8000-000000009002' });
    api.listMoveRequests.mockResolvedValue({ requests: [existing] });
    const fixture = await openPrefilled(notOwner(), 'report');
    api.createMoveRequest.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: {
          error: {
            code: 'INTEGRATION_MOVE_REQUEST_EXISTS',
            message: 'Already',
            details: { request_id: existing.id },
          },
        },
      }),
    );
    await next(fixture);
    await next(fixture);
    await next(fixture);
    await next(fixture, 'move-confirm');
    expect(byTestId('move-progress')?.textContent).toContain('Step 3 of 4');
    const shown = byTestId('move-request-existing')!;
    expect(shown.textContent).toContain('already asked AEC Integrations');
    expect(shown.textContent).toContain('From Acumatica to Sage Intacct');
    expect(shown.textContent).toContain('Dec 8, 2026');
    expect(byTestId('move-confirm')).toBeNull();
    expect(byTestId('move-continue')).toBeNull();
    expect(byTestId('move-close')).not.toBeNull();
  });

  it('a refused request re-renders step 3 from the error body: the owner can now move it', async () => {
    const fixture = await openPrefilled(read(4, 'connector_delivered'));
    api.createMoveRequest.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: {
          error: { code: 'INTEGRATION_MOVE_NOT_NEEDED', message: 'No', details: read(1) },
        },
      }),
    );
    await next(fixture);
    await next(fixture);
    await next(fixture);
    await next(fixture, 'move-confirm');
    expect(byTestId('move-progress')?.textContent).toContain('Step 3 of 4');
    expect(byTestId('move-refusal')?.textContent).toContain('can now move it itself');
    expect(byTestId('move-stays')).not.toBeNull();
    await next(fixture);
    expect(byTestId('move-confirm')?.textContent?.trim()).toBe('Move it');
  });

  it('a lost race re-reads the check, never a generic error', async () => {
    const fixture = await openPrefilled(notOwner(), 'report');
    api.createMoveRequest.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'INTEGRATION_CHANGED_WHILE_SAVING', message: 'Changed' } },
      }),
    );
    await next(fixture);
    await next(fixture);
    await next(fixture);
    await next(fixture, 'move-confirm');
    expect(byTestId('move-refusal')?.textContent).toContain('nothing was sent');
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
  });
});
