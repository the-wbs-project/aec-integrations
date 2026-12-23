/**
 * AECI-2452 — the AECi move from an integration's admin row (`ADMIN_PANEL_SPEC.md`
 * §5.17c): the setup and its check, a check that stops the move, and the two-step
 * danger form that sends the reason and the internal note. Since AECI-2482 this is
 * the body of a dialog the Integrations tab owns: the danger form has no opener of
 * its own, one Cancel shows at a time, and both ask the host to close.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminVendorIntegrationRow, IntegrationMoveCheckResponse } from '@aeci/shared';

import { AdminRequestsApi } from '../requests/admin-requests-api';
import { AdminVendorsApi } from './admin-vendors-api';
import { AdminIntegrationMove } from './integration-move-control';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

const ROW: AdminVendorIntegrationRow = {
  id: uuid(101),
  anchor: 'integration',
  connector: null,
  connector_powered: false,
  name: 'Revit for MicroStation',
  source: { id: uuid(201), slug: 'revit', name: 'Revit' },
  target: { id: uuid(202), slug: 'microstation', name: 'MicroStation' },
  origin: 'aeci',
  claimed_at: '2026-09-01T00:00:00.000Z',
  retired_at: null,
  retired_by: null,
  pair_path: '/products/microstation/integrations/revit',
  updated_at: '2026-09-01T00:00:00.000Z',
};
const NEW_PRODUCT = { id: uuid(203), slug: 'openroads', name: 'OpenRoads' };

function check(over: Partial<IntegrationMoveCheckResponse> = {}): IntegrationMoveCheckResponse {
  return {
    lane: 2,
    reason: 'items_cleared',
    status: { promote_writable: false } as IntegrationMoveCheckResponse['status'],
    outcome: {
      kept: [{ item: 'record', count: null }],
      cleared: [{ item: 'other_confirmations', count: 2 }],
      rekeyed: [],
    },
    ...over,
  };
}

let api: {
  checkIntegrationMove: ReturnType<typeof vi.fn>;
  moveIntegration: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  TestBed.resetTestingModule();
  api = { checkIntegrationMove: vi.fn(), moveIntegration: vi.fn() };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: AdminVendorsApi, useValue: api as unknown as AdminVendorsApi },
      { provide: AdminRequestsApi, useValue: { searchProducts: vi.fn() } },
    ],
  });
});
afterEach(() => vi.restoreAllMocks());

async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await flush();
  }
}

const text = (el: Element | null | undefined) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const button = (el: Element, label: string) =>
  [...el.querySelectorAll('button')].find((b) => text(b) === label);

async function ready(result: IntegrationMoveCheckResponse) {
  api.checkIntegrationMove.mockResolvedValue(result);
  const fixture = TestBed.createComponent(AdminIntegrationMove);
  fixture.componentRef.setInput('row', ROW);
  const moved: unknown[] = [];
  fixture.componentInstance.moved.subscribe((m) => moved.push(m));
  const closed: unknown[] = [];
  fixture.componentInstance.closed.subscribe(() => closed.push(true));
  const busy: boolean[] = [];
  fixture.componentInstance.busyChange.subscribe((b) => busy.push(b));
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  el.querySelector<HTMLInputElement>('[data-move-side="target"]')!.click();
  // The combobox is pinned in its own spec. Pick through the component's handler.
  (fixture.componentInstance as unknown as { pickProduct(p: unknown): void }).pickProduct(
    NEW_PRODUCT,
  );
  await settle(fixture);
  return { fixture, el, moved, closed, busy };
}

describe('AdminIntegrationMove', () => {
  it('checks nothing until a side and a product are chosen', async () => {
    const fixture = TestBed.createComponent(AdminIntegrationMove);
    fixture.componentRef.setInput('row', ROW);
    await settle(fixture);
    const el = fixture.nativeElement as HTMLElement;
    const checkButton = el.querySelector<HTMLButtonElement>(
      '[data-testid="admin-integration-move-check"]',
    )!;
    expect(checkButton.disabled).toBe(true);
    expect(text(el)).toContain('Revit');
    expect(text(el)).toContain('MicroStation');
  });

  it('a check that stops the move says why and offers no confirm', async () => {
    const { fixture, el } = await ready(
      check({ status: { promote_writable: true } as IntegrationMoveCheckResponse['status'] }),
    );
    el.querySelector<HTMLButtonElement>('[data-testid="admin-integration-move-check"]')!.click();
    await settle(fixture);
    expect(api.checkIntegrationMove).toHaveBeenCalledWith(ROW.id, ROW.target.id, NEW_PRODUCT.id);
    expect(text(el.querySelector('[data-testid="admin-integration-move-stop"]'))).toContain(
      'review app',
    );
    expect(el.querySelector('aec-admin-danger-action')).toBeNull();
  });

  it('shows the outcome, then moves on the second step with the reason and the note', async () => {
    api.moveIntegration.mockResolvedValue({
      integration: { products: { a: ROW.source, b: NEW_PRODUCT } },
      outcome: check().outcome,
    });
    const { fixture, el, moved, busy } = await ready(check());
    el.querySelector<HTMLButtonElement>('[data-testid="admin-integration-move-check"]')!.click();
    await settle(fixture);

    const facts = text(el.querySelector('[data-testid="admin-integration-move-facts"]'));
    expect(facts).toContain('Stays with the integration');
    expect(facts).toContain('2 confirmations by other companies');

    const [reason, note] = [...el.querySelectorAll<HTMLTextAreaElement>('textarea')];
    reason!.value = 'MicroStation was renamed OpenRoads.';
    reason!.dispatchEvent(new Event('input', { bubbles: true }));
    note!.value = 'Ticket 9';
    note!.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(fixture);
    button(el, 'Continue to the move')!.click();
    await settle(fixture);
    expect(api.moveIntegration).not.toHaveBeenCalled();
    button(el, 'Move integration now')!.click();
    await settle(fixture);

    expect(api.moveIntegration).toHaveBeenCalledWith(ROW.id, {
      from_product_id: ROW.target.id,
      to_product_id: NEW_PRODUCT.id,
      reason: 'MicroStation was renamed OpenRoads.',
      internalNote: 'Ticket 9',
    });
    expect(moved).toHaveLength(1);
    // The host's dialog refuses every close while the move sends.
    expect(busy).toEqual([true, false]);
  });

  it('AECI-2482: the danger form has no opener, and one Cancel shows at a time', async () => {
    const { fixture, el, closed } = await ready(check());
    expect(button(el, 'Move integration')).toBeUndefined();
    const cancels = () => [...el.querySelectorAll('button')].filter((b) => text(b) === 'Cancel');
    expect(cancels()).toHaveLength(1);
    el.querySelector<HTMLButtonElement>('[data-testid="admin-integration-move-check"]')!.click();
    await settle(fixture);
    // The danger form is open, without its opener. Its Cancel replaces the setup's.
    expect(button(el, 'Move integration')).toBeUndefined();
    expect(button(el, 'Continue to the move')).toBeTruthy();
    expect(cancels()).toHaveLength(1);
    cancels()[0]!.click();
    await settle(fixture);
    expect(closed).toHaveLength(1);
  });

  it("AECI-2482: the setup's Cancel asks the host to close", async () => {
    const { fixture, el, closed } = await ready(check());
    button(el, 'Cancel')!.click();
    await settle(fixture);
    expect(closed).toHaveLength(1);
  });

  it('a refusal at commit shows in the form', async () => {
    api.moveIntegration.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'INTEGRATION_MOVE_DUPLICATE', message: 'x' } },
      }),
    );
    const { fixture, el, moved } = await ready(check());
    el.querySelector<HTMLButtonElement>('[data-testid="admin-integration-move-check"]')!.click();
    await settle(fixture);
    const reason = el.querySelector<HTMLTextAreaElement>('textarea')!;
    reason.value = 'Renamed.';
    reason.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(fixture);
    button(el, 'Continue to the move')!.click();
    await settle(fixture);
    button(el, 'Move integration now')!.click();
    await settle(fixture);
    expect(moved).toHaveLength(0);
    expect(text(el.querySelector('[role="alert"]'))).toContain('changed since you checked');
  });

  describe('the integration name (AECI-2481)', () => {
    const named = (over: Partial<IntegrationMoveCheckResponse['status']> = {}) =>
      check({
        status: {
          promote_writable: false,
          name: 'Revit for MicroStation',
          name_locked: false,
          ...over,
        } as IntegrationMoveCheckResponse['status'],
      });
    const moved = {
      integration: { products: { a: ROW.source, b: NEW_PRODUCT } },
      outcome: check().outcome,
    };

    async function checked(result: IntegrationMoveCheckResponse) {
      const ctx = await ready(result);
      ctx.el
        .querySelector<HTMLButtonElement>('[data-testid="admin-integration-move-check"]')!
        .click();
      await settle(ctx.fixture);
      return ctx;
    }

    async function confirm(fixture: ComponentFixture<unknown>, el: HTMLElement) {
      const reason = el.querySelector<HTMLTextAreaElement>('textarea')!;
      reason.value = 'Renamed.';
      reason.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(fixture);
      button(el, 'Continue to the move')!.click();
      await settle(fixture);
      button(el, 'Move integration now')!.click();
      await settle(fixture);
    }

    const nameInput = (el: HTMLElement) =>
      el.querySelector<HTMLInputElement>('[data-testid="admin-integration-move-name"]');

    it('starts renamed for the new product, says so, and sends the new name', async () => {
      api.moveIntegration.mockResolvedValue(moved);
      const { fixture, el } = await checked(named());
      const input = nameInput(el)!;
      expect(input.value).toBe('Revit for OpenRoads');
      const label = el.querySelector(`label[for="${input.id}"]`);
      expect(text(label)).toBe('Integration name');
      expect(text(el.querySelector('[data-testid="admin-integration-move-name-hint"]'))).toBe(
        'The name mentioned MicroStation, so it now names OpenRoads. Edit it if you need to.',
      );
      // The field sits in the danger form, before the reason.
      const form = el.querySelector('aec-admin-danger-action form')!;
      expect(form.contains(input)).toBe(true);
      expect(input.compareDocumentPosition(form.querySelector('textarea')!)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      await confirm(fixture, el);
      expect(api.moveIntegration).toHaveBeenCalledWith(
        ROW.id,
        expect.objectContaining({ name: 'Revit for OpenRoads' }),
      );
    });

    it('locks the name on step two, like the reason, and unlocks it on edit', async () => {
      const { fixture, el } = await checked(named());
      const reason = el.querySelector<HTMLTextAreaElement>('textarea')!;
      reason.value = 'Renamed.';
      reason.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(fixture);
      expect(nameInput(el)!.readOnly).toBe(false);
      button(el, 'Continue to the move')!.click();
      await settle(fixture);
      expect(nameInput(el)!.readOnly).toBe(true);
      button(el, 'Edit the reason')!.click();
      await settle(fixture);
      expect(nameInput(el)!.readOnly).toBe(false);
    });

    it('keeps the plain hint and sends no name when it is unchanged', async () => {
      api.moveIntegration.mockResolvedValue(moved);
      const { fixture, el } = await checked(named({ name: 'Revit bridge' }));
      expect(nameInput(el)!.value).toBe('Revit bridge');
      expect(text(el.querySelector('[data-testid="admin-integration-move-name-hint"]'))).toBe(
        "Shown on the integration's public page. Edit it if it names the old product.",
      );
      await confirm(fixture, el);
      expect(api.moveIntegration.mock.calls[0]![1]).not.toHaveProperty('name');
    });

    it('catches an emptied name on Continue, on step one, with focus on the field', async () => {
      const { fixture, el } = await checked(named());
      const input = nameInput(el)!;
      input.value = '   ';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const reason = el.querySelector<HTMLTextAreaElement>('textarea')!;
      reason.value = 'Renamed.';
      reason.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(fixture);
      expect(el.querySelector('[role="alert"]')).toBeNull();

      button(el, 'Continue to the move')!.click();
      await settle(fixture);
      expect(button(el, 'Move integration now')).toBeUndefined();
      expect(text(el.querySelector('[role="alert"]'))).toBe(
        "Enter a name. An integration's name cannot be left empty.",
      );
      expect(nameInput(el)!.readOnly).toBe(false);
      expect(document.activeElement).toBe(nameInput(el));

      // Fixed: the message goes, and Continue moves on.
      nameInput(el)!.value = 'Revit for OpenRoads';
      nameInput(el)!.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(fixture);
      expect(el.querySelector('[role="alert"]')).toBeNull();
      button(el, 'Continue to the move')!.click();
      await settle(fixture);
      expect(button(el, 'Move integration now')).toBeTruthy();
      expect(api.moveIntegration).not.toHaveBeenCalled();
    });

    it('lets a row with no name stay without one', async () => {
      api.moveIntegration.mockResolvedValue(moved);
      const { fixture, el } = await checked(named({ name: null }));
      expect(nameInput(el)!.value).toBe('');
      await confirm(fixture, el);
      expect(api.moveIntegration.mock.calls[0]![1]).not.toHaveProperty('name');
    });

    it('shows a locked name as text and sends none', async () => {
      api.moveIntegration.mockResolvedValue(moved);
      const { fixture, el } = await checked(named({ name_locked: true }));
      expect(nameInput(el)).toBeNull();
      const locked = el.querySelector('[data-testid="admin-integration-move-name-locked"]');
      expect(text(locked)).toContain('Revit for MicroStation');
      expect(text(locked)).toContain('AEC Integrations locked this name with a field correction');
      await confirm(fixture, el);
      expect(api.moveIntegration.mock.calls[0]![1]).not.toHaveProperty('name');
    });

    it('a lock that landed since the check shows the name read-only and says why', async () => {
      api.moveIntegration.mockRejectedValue(
        new HttpErrorResponse({
          status: 409,
          error: { error: { code: 'FIELD_LOCKED_BY_AECI', message: 'x' } },
        }),
      );
      const { fixture, el } = await checked(named());
      await confirm(fixture, el);
      expect(text(el.querySelector('[role="alert"]'))).toContain(
        "locked this integration's name with a field correction",
      );
      expect(nameInput(el)).toBeNull();
      expect(el.querySelector('[data-testid="admin-integration-move-name-locked"]')).not.toBeNull();
    });

    it('explains a name the server cannot save', async () => {
      api.moveIntegration.mockRejectedValue(
        new HttpErrorResponse({
          status: 422,
          error: { error: { code: 'INTEGRATION_INVALID_VALUE', message: 'x' } },
        }),
      );
      const { fixture, el } = await checked(named());
      await confirm(fixture, el);
      expect(text(el.querySelector('[role="alert"]'))).toContain('This name cannot be saved.');
    });
  });
});
