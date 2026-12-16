/**
 * The move request section of `/admin/requests` (AECI-2452, `docs/ADMIN_PANEL_SPEC.md`
 * §5.17c): the row, "Move it" with its required reason and the internal note, the
 * required decline reason, the badge decrement, the stale notice and the stale refusal,
 * and the "Already decided" reload on a lost race (no decrement). Since AECI-2483 each
 * decision opens the section's dialog, which renders into the CDK overlay.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AdminIntegrationMoveRequest } from '@aeci/shared';

import { expectLoadFailurePanel } from '../console/load-failure.harness';
import { AdminSummaryStore } from '../admin-summary.store';
import { AdminRequestsApi } from './admin-requests-api';
import { MoveRequestQueue } from './move-request-queue';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const REQUEST = uuid(90);

function row(over: Partial<AdminIntegrationMoveRequest> = {}): AdminIntegrationMoveRequest {
  return {
    id: REQUEST,
    integration_id: uuid(20),
    anchor: 'integration',
    integration_name: 'Summit for Beta',
    from_product: { id: uuid(11), slug: 'beta', name: 'Beta' },
    to_product: { id: uuid(12), slug: 'gamma', name: 'Gamma' },
    unchanged_product: { id: uuid(10), slug: 'summit', name: 'Summit' },
    reason_code: 'not_owner',
    note: 'Beta is retired.',
    status: 'open',
    decision_reason: null,
    decided_at: null,
    pair_path: '/products/beta/integrations/summit',
    created_at: '2026-12-01T08:00:00.000Z',
    updated_at: '2026-12-01T08:00:00.000Z',
    vendor: { id: uuid(3), slug: 'stay', name: 'Stay Co' },
    owner: { id: uuid(1), slug: 'summit-co', name: 'Summit Co' },
    connector: null,
    stale_reason: null,
    name_locked: false,
    ...over,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

function apiError(status: number, code: string, details?: unknown): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code, details } } });
}

async function setup(
  rows: AdminIntegrationMoveRequest[],
  decide = vi.fn(async () => row({ status: 'moved', decision_reason: 'Beta is gone.' })),
  failLoad = false,
) {
  TestBed.resetTestingModule();
  const api = {
    listMoveRequests: vi.fn(async () => ({
      data: rows,
      page: 1,
      perPage: 100,
      total: rows.length,
    })),
    decideMoveRequest: decide,
  };
  if (failLoad) api.listMoveRequests.mockRejectedValueOnce(new Error('offline'));
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminRequestsApi, useValue: api },
    ],
  });
  const store = TestBed.inject(AdminSummaryStore);
  const decrement = vi.spyOn(store, 'decrement');
  const fixture = TestBed.createComponent(MoveRequestQueue);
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
const dialog = () =>
  document.querySelector<HTMLElement>('[data-testid="request-decision-dialog"]')!;

afterEach(() => {
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

const text = (el: Element | null | undefined) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const action = (el: HTMLElement, key: string) =>
  el.querySelector<HTMLButtonElement>(`[data-decision="${key}"]`)!;
const live = (el: HTMLElement) => text(el.querySelector('[role="status"]'));

async function type(
  fixture: ComponentFixture<unknown>,
  area: HTMLTextAreaElement | HTMLInputElement,
  value: string,
): Promise<void> {
  area.value = value;
  area.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await render(fixture);
}

/** Click a decision opener (focused first, as a pointer does) and wait for the dialog. */
async function open(fixture: ComponentFixture<unknown>, el: HTMLElement, key: string) {
  const opener = action(el, key);
  opener.focus();
  opener.click();
  await render(fixture);
  return dialog();
}

async function submit(fixture: ComponentFixture<unknown>): Promise<void> {
  dialog().querySelector('form')!.dispatchEvent(new Event('submit'));
  await render(fixture);
}

describe('MoveRequestQueue', () => {
  it('shows a retryable panel when the load fails, then recovers', async () => {
    const { fixture, el, api } = await setup([], undefined, true);
    expectLoadFailurePanel(el, "We couldn't load move requests.").click();
    await render(fixture);
    expect(api.listMoveRequests).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('renders its own section, reads the open tab, and shows the request', async () => {
    const { el, api } = await setup([row()]);
    expect(api.listMoveRequests).toHaveBeenCalledWith({ status: 'open', page: 1, perPage: 100 });
    expect(text(el.querySelector('h2'))).toBe('Move requests');
    const body = text(el.querySelector('tbody'));
    expect(body).toContain('Summit for Beta');
    expect(body).toContain('Stay Co');
    expect(body).toContain('Beta to Gamma');
    expect(body).toContain('They do not maintain this integration');
    expect(body).toContain('Beta is retired.');
  });

  it('"Move it" needs a reason, sends it with the internal note, and decrements the badge', async () => {
    const { fixture, el, api, decrement } = await setup([row()]);
    const d = await open(fixture, el, 'move');
    // Title first, then what the move does, before any field or the confirm.
    expect(text(d.querySelector('h2'))).toBe('Move Summit for Beta');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(text(d)).toContain('moves from Beta to Gamma');
    // Never a form under the row.
    expect(el.querySelector('form')).toBeNull();

    await submit(fixture);
    expect(api.decideMoveRequest).not.toHaveBeenCalled();
    expect(text(dialog().querySelector('[role="alert"]'))).toBe(
      'Enter a reason. This decision always needs one.',
    );

    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[data-testid="move-request-internal-note"]')!,
      'Ticket 4411',
    );
    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[data-testid="request-decision-note"]')!,
      'Beta is gone.',
    );
    await submit(fixture);
    expect(api.decideMoveRequest).toHaveBeenCalledWith(REQUEST, {
      action: 'move',
      reason: 'Beta is gone.',
      internalNote: 'Ticket 4411',
      // AECI-2481: the name mentioned Beta, so it is sent renamed for Gamma.
      name: 'Summit for Gamma',
    });
    expect(decrement).toHaveBeenCalledWith('requests');
    // The dialog closes first, then the row changes and the page speaks (AECI-2126).
    expect(live(el)).toBe('');
    await afterClose(fixture);
    expect(document.querySelector('[data-testid="request-decision-dialog"]')).toBeNull();
    const outcome = el.querySelector('[data-testid="move-request-outcome"]');
    expect(text(outcome)).toBe('Moved. Reason: Beta is gone.');
    expect(document.activeElement).toBe(outcome);
    expect(live(el)).toBe('Summit for Beta moved. The vendors have been told.');
  });

  it('"Move it" prefills the name renamed for the new product and says why', async () => {
    const { fixture, el } = await setup([row()]);
    await open(fixture, el, 'move');
    const input = dialog().querySelector<HTMLInputElement>('[data-testid="move-request-name"]')!;
    expect(input.value).toBe('Summit for Gamma');
    expect(text(dialog().querySelector(`label[for="${input.id}"]`))).toBe('Integration name');
    expect(text(dialog().querySelector('[data-testid="move-request-name-hint"]'))).toBe(
      'The name mentioned Beta, so it now names Gamma. Edit it if you need to.',
    );
  });

  it('"Move it" sends no name when it is left as the current one, and a typed one trimmed', async () => {
    const { fixture, el, api } = await setup([row({ integration_name: 'Summit bridge' })]);
    await open(fixture, el, 'move');
    const input = dialog().querySelector<HTMLInputElement>('[data-testid="move-request-name"]')!;
    expect(input.value).toBe('Summit bridge');
    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[data-testid="request-decision-note"]')!,
      'Beta is gone.',
    );
    await submit(fixture);
    expect(api.decideMoveRequest).toHaveBeenCalledWith(REQUEST, {
      action: 'move',
      reason: 'Beta is gone.',
    });
  });

  it('"Move it" refuses to clear the name', async () => {
    const { fixture, el, api } = await setup([row()]);
    await open(fixture, el, 'move');
    await type(
      fixture,
      dialog().querySelector<HTMLInputElement>('[data-testid="move-request-name"]')!,
      '  ',
    );
    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[data-testid="request-decision-note"]')!,
      'Beta is gone.',
    );
    await submit(fixture);
    expect(api.decideMoveRequest).not.toHaveBeenCalled();
    expect(text(dialog().querySelector('[role="alert"]'))).toBe(
      "Enter a name. An integration's name cannot be left empty.",
    );
  });

  it('"Move it" shows a locked name read-only and never sends it', async () => {
    const { fixture, el, api } = await setup([row({ name_locked: true })]);
    await open(fixture, el, 'move');
    expect(dialog().querySelector('[data-testid="move-request-name"]')).toBeNull();
    const locked = text(dialog().querySelector('[data-testid="move-request-name-locked"]'));
    expect(locked).toContain('Summit for Beta');
    expect(locked).toContain('locked this name with a field correction');
    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[data-testid="request-decision-note"]')!,
      'Beta is gone.',
    );
    await submit(fixture);
    expect(api.decideMoveRequest).toHaveBeenCalledWith(REQUEST, {
      action: 'move',
      reason: 'Beta is gone.',
    });
  });

  it('Cancel closes the dialog and returns focus to its opener, sending nothing', async () => {
    const { fixture, el, api } = await setup([row()]);
    const d = await open(fixture, el, 'move');
    [...d.querySelectorAll('button')].find((b) => text(b) === 'Cancel')!.click();
    await afterClose(fixture);
    expect(document.querySelector('[data-testid="request-decision-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(action(el, 'move'));
    expect(api.decideMoveRequest).not.toHaveBeenCalled();
  });

  it('"Decline" offers no name field', async () => {
    const { fixture, el } = await setup([row()]);
    await open(fixture, el, 'decline');
    expect(dialog().querySelector('[data-testid="move-request-name"]')).toBeNull();
  });

  it('"Decline" needs a reason and leaves out a blank note', async () => {
    const decide = vi.fn(async () => row({ status: 'declined', decision_reason: 'Not yet.' }));
    const { fixture, el, api } = await setup([row()], decide);
    await open(fixture, el, 'decline');
    await submit(fixture);
    expect(api.decideMoveRequest).not.toHaveBeenCalled();
    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[aria-required="true"]')!,
      'Not yet.',
    );
    await submit(fixture);
    expect(api.decideMoveRequest).toHaveBeenCalledWith(REQUEST, {
      action: 'decline',
      reason: 'Not yet.',
    });
  });

  it('disables "Move it" on a stale request and says why', async () => {
    const { el } = await setup([row({ stale_reason: 'endpoint_changed' })]);
    expect(action(el, 'move').disabled).toBe(true);
    expect(action(el, 'decline').disabled).toBe(false);
    expect(text(el.querySelector('[data-testid="move-request-stale"]'))).toContain(
      'no longer has the products this request was filed against',
    );
  });

  it('a stale refusal shows the notice and the alert, and never decrements', async () => {
    const decide = vi.fn(async () => {
      throw apiError(409, 'INTEGRATION_MOVE_REQUEST_STALE', { stale_reason: 'row_gone' });
    });
    const { fixture, el, decrement } = await setup([row()], decide);
    await open(fixture, el, 'move');
    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[data-testid="request-decision-note"]')!,
      'Beta is gone.',
    );
    await submit(fixture);
    expect(decrement).not.toHaveBeenCalled();
    // The dialog stays open with the refusal, and the row behind it says why.
    await afterClose(fixture);
    const alert = dialog().querySelector('[role="alert"]');
    expect(text(alert)).toContain('no longer on record');
    expect(document.activeElement).toBe(alert);
    expect(el.querySelector('[data-testid="move-request-stale"]')).not.toBeNull();
    expect(action(el, 'move').disabled).toBe(true);
  });

  it('names the review app when promote still writes the row', async () => {
    const decide = vi.fn(async () => {
      throw apiError(409, 'INTEGRATION_MOVE_PROMOTE_WRITABLE');
    });
    const { fixture, el } = await setup([row()], decide);
    await open(fixture, el, 'move');
    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[data-testid="request-decision-note"]')!,
      'Beta is gone.',
    );
    await submit(fixture);
    expect(text(dialog().querySelector('[role="alert"]'))).toContain('review app');
  });

  it('reloads on "Already decided" without touching the badge', async () => {
    const decide = vi.fn(async () => {
      throw apiError(409, 'INTEGRATION_MOVE_REQUEST_NOT_OPEN');
    });
    const { fixture, el, api, decrement } = await setup([row()], decide);
    await open(fixture, el, 'decline');
    await type(
      fixture,
      dialog().querySelector<HTMLTextAreaElement>('[aria-required="true"]')!,
      'No.',
    );
    await submit(fixture);
    expect(decrement).not.toHaveBeenCalled();
    await afterClose(fixture);
    expect(document.querySelector('[data-testid="request-decision-dialog"]')).toBeNull();
    expect(api.listMoveRequests).toHaveBeenCalledTimes(2);
    expect(live(el)).toBe('Already decided. The list has been reloaded.');
  });
});
