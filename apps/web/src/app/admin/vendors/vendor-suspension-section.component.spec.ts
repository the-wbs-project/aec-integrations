/**
 * `VendorSuspensionSection`: suspend, then terminate, on `/admin/vendors/:id` (AECI-1623).
 *
 * Pinned here, against the real children and a stubbed client:
 *  1. each state the section can be in says what is true: no suspension, an unconfirmed
 *     notice with no clock, a running window, stage 2;
 *  2. the forms refuse an empty required field and call the API with the right body;
 *  3. Terminate shows why it is disabled, what Stripe being down means, and a preview that
 *     moves as invoice amounts are typed, with the cost never above the refund;
 *  4. a 409 on the refund re-reads the state and says to check the numbers;
 *  5. history shows the statement and each refund's status, and offers Retry only when a
 *     refund is unsettled;
 *  6. "Add a cost entry" and an entry's Void open in the console's form dialog
 *     (AECI-2549), which renders into the CDK overlay on `document.body`.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  AbuseCostEntry,
  VendorSuspension,
  VendorSuspensionStateResponse,
  VendorTerminationPreview,
} from '@aeci/shared';

import { AdminVendorSuspensionApi } from './admin-vendor-suspension-api';
import { REFUND_SETTLE_DELAY_MS, VendorSuspensionSection } from './vendor-suspension-section';
import {
  formatCents,
  manualGrossCents,
  parseDollarsToCents,
  terminateBlockedReason,
} from './vendor-suspension-model';

const VENDOR_ID = '00000000-0000-4000-8000-000000000002';
const LICENSE_ID = '00000000-0000-4000-8000-000000000009';

function suspension(overrides: Partial<VendorSuspension> = {}): VendorSuspension {
  return {
    id: 's1',
    kind: 'breach',
    rule: 'Rule 4: no false listings',
    evidence: 'Screenshots of the page',
    reason: 'Internal note on the case',
    suspended_at: '2026-11-01T00:00:00.000Z',
    notice_sent_at: '2026-11-01T00:05:00.000Z',
    window_ends_at: '2026-11-10T00:05:00.000Z',
    stage_2_finding: null,
    stage_2_notice_sent_at: null,
    stage_2_ends_at: null,
    can_start_stage_2: false,
    can_terminate: false,
    cost_log: [],
    resolution: null,
    resolved_at: null,
    resolution_reason: null,
    statement: null,
    refunds: [],
    ...overrides,
  };
}

function preview(overrides: Partial<VendorTerminationPreview> = {}): VendorTerminationPreview {
  return {
    available: true,
    currency: 'usd',
    gross_cents: 50_000,
    cost_total_cents: 10_000,
    payments: [],
    manual_payments: [],
    pending_replies: 0,
    ...overrides,
  };
}

function stateOf(open: VendorSuspension | null, p = preview()): VendorSuspensionStateResponse {
  return { open, history: open ? [open] : [], preview: open ? p : null };
}

const NONE: VendorSuspensionStateResponse = { open: null, history: [], preview: null };

const ENTRY: AbuseCostEntry = {
  id: 'e1',
  kind: 'staff',
  work_date: '2026-11-02',
  description: 'Reviewed the false listing',
  minutes: 60,
  amount_cents: null,
  cents: 15_000,
  logged_at: '2026-11-02T10:00:00.000Z',
  voided_at: null,
  void_reason: null,
};

function apiError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: 'x' } } });
}

@Component({
  selector: 'aec-test-host',
  imports: [VendorSuspensionSection],
  template: `
    <p role="status" aria-live="polite">{{ announced() }}</p>
    <aec-vendor-suspension-section
      [vendorId]="vendorId"
      idPrefix="host"
      (changed)="changed = changed + 1"
      (terminated)="terminated = terminated + 1"
      (announce)="announced.set($event)"
    />
  `,
})
class TestHost {
  readonly vendorId = VENDOR_ID;
  readonly announced = signal('');
  changed = 0;
  terminated = 0;
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
const squash = (node: Element | null) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** The void dialog renders into the CDK overlay on `document.body` (AECI-2549). */
const voidDialog = () => document.querySelector<HTMLElement>('[data-testid="cost-void-dialog"]');
const addDialog = () => document.querySelector<HTMLElement>('[data-testid="cost-add-dialog"]');
const addButton = (text: string) =>
  [...addDialog()!.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === text,
  ) as HTMLButtonElement;
const dialogButton = (text: string) =>
  [...voidDialog()!.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === text,
  ) as HTMLButtonElement;
const typeIn = (root: Element, id: string, value: string) => {
  const field = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[id="${id}"]`)!;
  field.value = value;
  field.dispatchEvent(new Event('input'));
};
const escapeKey = (target: Element) =>
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );

type ApiStub = Record<keyof AdminVendorSuspensionApi, ReturnType<typeof vi.fn>>;

async function setup(state: VendorSuspensionStateResponse, overrides: Partial<ApiStub> = {}) {
  const written = { suspension: state.open ?? suspension() };
  const api = {
    getState: vi.fn(async () => state),
    suspend: vi.fn(async () => ({ suspension: suspension(), notice_sent: true })),
    resendNotice: vi.fn(async () => ({ ...written, notice_sent: true })),
    startStage2: vi.fn(async () => ({ ...written, notice_sent: true })),
    addCostEntry: vi.fn(async () => written),
    voidCostEntry: vi.fn(async () => written),
    lift: vi.fn(async () => ({
      suspension: suspension({ resolution: 'lifted', resolved_at: '2026-11-03T00:00:00.000Z' }),
    })),
    terminate: vi.fn(async () => ({
      suspension: suspension({ resolution: 'terminated', resolved_at: '2026-11-20T00:00:00.000Z' }),
    })),
    retryRefunds: vi.fn(async () => written),
    ...overrides,
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: AdminVendorSuspensionApi, useValue: api },
    ],
  });
  const fixture = TestBed.createComponent(TestHost);
  const el = fixture.nativeElement as HTMLElement;
  const refresh = async () => {
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();
    fixture.detectChanges();
  };
  await refresh();
  const button = (text: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as
      | HTMLButtonElement
      | undefined;
  const type = (id: string, value: string) => {
    const field = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[id="${id}"]`)!;
    field.value = value;
    field.dispatchEvent(new Event('input'));
  };
  const text = (selector: string) =>
    (el.querySelector(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return { fixture, el, api, refresh, button, type, text, host: fixture.componentInstance };
}

describe('VendorSuspensionSection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  });

  describe('no open suspension', () => {
    it('offers Suspend, and the form says what it does and who reads what', async () => {
      const { el, button, refresh } = await setup(NONE);
      button('Suspend')!.click();
      await refresh();

      expect(el.querySelector('[role="note"]')?.textContent).toContain(
        'locks every seat out at once and sends the notice',
      );
      expect(el.querySelector('label[for="host-suspend-rule"]')?.textContent).toContain(
        'vendor-facing',
      );
      expect(el.querySelector('label[for="host-suspend-evidence"]')?.textContent).toContain(
        'vendor-facing',
      );
      expect(el.querySelector('label[for="host-suspend-reason"]')?.textContent).toContain(
        'internal',
      );
    });

    it('refuses an empty field and calls nothing', async () => {
      const { el, api, button, refresh } = await setup(NONE);
      button('Suspend')!.click();
      await refresh();
      button('Suspend and send the notice')!.click();
      await refresh();

      expect(api.suspend).not.toHaveBeenCalled();
      expect(el.querySelector('[role="alert"]')?.textContent).toContain(
        'Fill in the rule, the evidence and the reason.',
      );
      expect(el.querySelector('#host-suspend-rule')?.getAttribute('aria-invalid')).toBe('true');
    });

    it('suspends with the chosen kind, then re-reads the state', async () => {
      const getState = vi.fn().mockResolvedValueOnce(NONE).mockResolvedValue(stateOf(suspension()));
      const { el, api, host, button, type, refresh } = await setup(NONE, { getState });
      button('Suspend')!.click();
      await refresh();
      el.querySelector<HTMLInputElement>('#host-suspend-kind-false-claim')!.click();
      type('host-suspend-rule', ' Rule 4 ');
      type('host-suspend-evidence', 'The page');
      type('host-suspend-reason', 'Why');
      await refresh();
      button('Suspend and send the notice')!.click();
      await refresh();

      expect(api.suspend).toHaveBeenCalledWith(VENDOR_ID, {
        kind: 'false_claim',
        rule: 'Rule 4',
        evidence: 'The page',
        reason: 'Why',
      });
      expect(api.getState).toHaveBeenCalledTimes(2);
      expect(host.changed).toBe(1);
      expect(el.querySelector('[role="status"]')?.textContent).toContain('window has started');
      expect(el.querySelector('[data-testid="suspension-banner"]')).not.toBeNull();
    });

    it('shows an already-suspended refusal and re-reads', async () => {
      const suspend = vi.fn(async () => {
        throw apiError(409, 'VENDOR_SUSPENSION_STATE');
      });
      const { el, api, button, type, refresh } = await setup(NONE, { suspend });
      button('Suspend')!.click();
      await refresh();
      type('host-suspend-rule', 'r');
      type('host-suspend-evidence', 'e');
      type('host-suspend-reason', 'w');
      button('Suspend and send the notice')!.click();
      await refresh();

      expect(el.querySelector('[role="alert"]')?.textContent).toContain('nothing was saved');
      expect(api.getState).toHaveBeenCalledTimes(2);
    });
  });

  describe('the banner', () => {
    it('states the window while the notice is confirmed, with no re-send', async () => {
      const { text, button } = await setup(stateOf(suspension()));
      const banner = text('[data-testid="suspension-banner"]');
      expect(banner).toContain('Stage 1 notice confirmed sent');
      expect(banner).toContain('ends Nov 10, 2026');
      expect(banner).toContain('Every seat is locked out');
      expect(button('Re-send notice')).toBeUndefined();
    });

    it('says there is no clock and offers a re-send while unconfirmed', async () => {
      const open = suspension({ notice_sent_at: null, window_ends_at: null });
      const { api, text, button, refresh } = await setup(stateOf(open), {
        resendNotice: vi.fn(async () => ({ suspension: open, notice_sent: false })),
      });
      expect(text('[data-testid="suspension-banner"]')).toContain('There is no clock yet.');

      button('Re-send notice')!.click();
      await refresh();
      expect(api.resendNotice).toHaveBeenCalledWith(VENDOR_ID);
      expect(text('[data-testid="suspension-banner"]')).toContain(
        'The last send reached no address.',
      );
    });

    it('states stage 2, and offers a re-send on its unconfirmed notice', async () => {
      const running = suspension({
        kind: 'false_claim',
        stage_2_finding: 'They do not work there',
        stage_2_notice_sent_at: '2026-11-11T00:00:00.000Z',
        stage_2_ends_at: '2026-11-20T00:00:00.000Z',
      });
      const first = await setup(stateOf(running));
      const banner = first.text('[data-testid="suspension-banner"]');
      expect(banner).toContain('Stage 2 notice confirmed sent');
      expect(banner).toContain('ends Nov 20, 2026');
      expect(first.button('Re-send notice')).toBeUndefined();

      const second = await setup(
        stateOf({ ...running, stage_2_notice_sent_at: null, stage_2_ends_at: null }),
      );
      expect(second.text('[data-testid="suspension-banner"]')).toContain(
        'The stage 2 notice has not been confirmed sent.',
      );
      expect(second.button('Re-send notice')).toBeDefined();
    });
  });

  describe('stage 2', () => {
    it('offers the form only when the API allows it, and sends the finding', async () => {
      const closed = await setup(stateOf(suspension()));
      expect(closed.el.querySelector('[data-testid="suspension-stage-2"]')).toBeNull();

      const { el, api, button, type, refresh } = await setup(
        stateOf(suspension({ can_start_stage_2: true })),
      );
      button('Start stage 2')!.click();
      await refresh();
      button('Start stage 2 and send the notice')!.click();
      await refresh();
      expect(api.startStage2).not.toHaveBeenCalled();
      expect(el.textContent).toContain('Write the finding before starting stage 2.');

      type('host-stage2-finding', 'Not their product');
      button('Start stage 2 and send the notice')!.click();
      await refresh();
      expect(api.startStage2).toHaveBeenCalledWith(VENDOR_ID, { finding: 'Not their product' });
    });
  });

  describe('lift', () => {
    it('requires a reason, then lifts and shows the history row', async () => {
      const lifted = suspension({
        resolution: 'lifted',
        resolved_at: '2026-11-03T00:00:00.000Z',
        resolution_reason: 'Cured',
      });
      const getState = vi
        .fn()
        .mockResolvedValueOnce(stateOf(suspension()))
        .mockResolvedValue({ open: null, history: [lifted], preview: null });
      const { el, api, button, type, refresh } = await setup(stateOf(suspension()), { getState });

      button('Lift the suspension')!.click();
      await refresh();
      button('Lift and restore every seat')!.click();
      await refresh();
      expect(api.lift).not.toHaveBeenCalled();
      expect(el.textContent).toContain('Write a reason before lifting the suspension.');

      type('host-lift-reason', 'Cured');
      button('Lift and restore every seat')!.click();
      await refresh();
      expect(api.lift).toHaveBeenCalledWith(VENDOR_ID, 'Cured');
      expect(el.querySelector('[data-history-row="lifted"]')?.textContent).toContain('Cured');
      expect(button('Suspend')).toBeDefined();
    });
  });

  describe('the cost log', () => {
    const withEntries = (cost_log: AbuseCostEntry[]) => stateOf(suspension({ cost_log }));

    it('lists each entry with its minutes, value and voided state, and says the rule', async () => {
      const { el, text } = await setup(
        withEntries([
          ENTRY,
          {
            ...ENTRY,
            id: 'e2',
            kind: 'recovery',
            minutes: null,
            amount_cents: 5_000,
            cents: -5_000,
            voided_at: '2026-11-03T00:00:00.000Z',
            void_reason: 'Logged twice',
          },
        ]),
      );
      const log = text('[data-testid="suspension-cost-log"]');
      expect(log).toContain('Write each entry at the time, by task');
      expect(log).toContain('only for costs the breach caused');
      expect(log).toContain('$150 an hour');

      const first = el.querySelector('[data-entry="e1"]')!.textContent!;
      expect(first).toContain('2026-11-02');
      expect(first).toContain('60 min');
      expect(first).toContain('$150.00');
      expect(first).toContain('Nov 2, 2026');

      const second = el.querySelector('[data-entry="e2"]')!.textContent!;
      expect(second).toContain('$50.00');
      expect(second).toContain('-$50.00');
      expect(second).toContain('Voided');
      expect(second).toContain('Logged twice');
    });

    it('adds staff time as minutes and a third-party cost as cents, in a dialog (AECI-2549)', async () => {
      const { el, api, host, button, refresh } = await setup(withEntries([]));
      const opener = button('Add a cost entry')!;
      expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
      opener.focus();
      opener.click();
      await refresh();
      const d = addDialog()!;
      expect(squash(d.querySelector('h2'))).toBe('Add a cost entry');
      expect(document.activeElement).toBe(d.querySelector('h2'));
      expect(el.querySelector('[id="host-cost-description"]')).toBeNull();
      typeIn(d, 'host-cost-date', '2026-11-02');
      typeIn(d, 'host-cost-description', 'Reviewed the page');
      typeIn(d, 'host-cost-quantity', '30');
      await refresh();
      expect(d.textContent).toContain('Counts for $75.00.');
      addButton('Log this cost').click();
      await refresh();
      expect(api.addCostEntry).toHaveBeenCalledWith(VENDOR_ID, {
        kind: 'staff',
        work_date: '2026-11-02',
        description: 'Reviewed the page',
        minutes: 30,
      });
      expect(host.announced()).toBe('');
      await closeDelay();
      await refresh();
      expect(addDialog()).toBeNull();
      expect(host.announced()).toBe('Cost entry logged.');
      expect(document.activeElement).toBe(button('Add a cost entry'));

      button('Add a cost entry')!.click();
      await refresh();
      addDialog()!.querySelector<HTMLInputElement>('#host-cost-kind-third_party')!.click();
      await refresh();
      typeIn(addDialog()!, 'host-cost-date', '2026-11-02');
      typeIn(addDialog()!, 'host-cost-description', 'Counsel');
      typeIn(addDialog()!, 'host-cost-quantity', '1,200.50');
      addButton('Log this cost').click();
      await refresh();
      expect(api.addCostEntry).toHaveBeenLastCalledWith(VENDOR_ID, {
        kind: 'third_party',
        work_date: '2026-11-02',
        description: 'Counsel',
        amount_cents: 120_050,
      });
    });

    it('refuses a future date and a bad amount before it calls the API', async () => {
      const { api, button, refresh } = await setup(withEntries([]));
      button('Add a cost entry')!.click();
      await refresh();
      const d = addDialog()!;
      typeIn(d, 'host-cost-date', '2999-01-01');
      typeIn(d, 'host-cost-description', 'x');
      typeIn(d, 'host-cost-quantity', '1.5');
      await refresh();
      addButton('Log this cost').click();
      await refresh();
      expect(api.addCostEntry).not.toHaveBeenCalled();
      expect(d.textContent).toContain('Enter a date no later than today (UTC).');
      expect(d.textContent).toContain('Enter a whole number of minutes');
      // The first bad field takes focus, inside the dialog.
      expect(document.activeElement).toBe(d.querySelector('[id="host-cost-date"]'));
    });

    it('voids with a required reason, in a dialog that announces once closed (AECI-2549)', async () => {
      const { el, api, host, button, refresh } = await setup(withEntries([ENTRY]));
      const opener = button('Void')!;
      expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
      opener.focus();
      opener.click();
      await refresh();
      const d = voidDialog()!;
      expect(squash(d.querySelector('h2'))).toBe('Void this entry');
      expect(document.activeElement).toBe(d.querySelector('h2'));
      expect(d.textContent).toContain('Reviewed the false listing');
      // No form under the row.
      expect(el.querySelector('[id="host-void-reason-e1"]')).toBeNull();

      dialogButton('Void this entry').click();
      await refresh();
      expect(api.voidCostEntry).not.toHaveBeenCalled();
      expect(d.textContent).toContain('Write a reason before voiding the entry.');

      typeIn(d, 'host-void-reason-e1', 'Logged twice');
      dialogButton('Void this entry').click();
      await refresh();
      expect(api.voidCostEntry).toHaveBeenCalledWith(VENDOR_ID, 'e1', 'Logged twice');
      expect(host.announced()).toBe('');
      await closeDelay();
      await refresh();
      expect(voidDialog()).toBeNull();
      expect(host.announced()).toBe('Cost entry voided. It no longer counts.');
    });

    it('a void cannot be dismissed while it runs, and a refusal stays in the dialog', async () => {
      let reject!: (e: unknown) => void;
      const { api, button, refresh } = await setup(withEntries([ENTRY]), {
        voidCostEntry: vi.fn(() => new Promise((_, r) => (reject = r))),
      });
      button('Void')!.click();
      await refresh();
      const d = voidDialog()!;
      typeIn(d, 'host-void-reason-e1', 'Logged twice');
      dialogButton('Void this entry').click();
      await refresh();
      expect(api.voidCostEntry).toHaveBeenCalled();
      expect(d.getAttribute('aria-busy')).toBe('true');
      escapeKey(d.querySelector('textarea')!);
      await closeDelay();
      await refresh();
      expect(voidDialog()).not.toBeNull();
      reject(new HttpErrorResponse({ status: 500 }));
      await refresh();
      await closeDelay();
      expect(voidDialog()).not.toBeNull();
      expect(document.activeElement?.getAttribute('role')).toBe('alert');
    });
  });

  describe('terminate', () => {
    const ready = () => suspension({ can_terminate: true });
    const manual = {
      license_id: LICENSE_ID,
      reference: 'INV-7',
      starts_at: '2026-01-01T00:00:00.000Z',
      ends_at: '2027-01-01T00:00:00.000Z',
    };

    it('is disabled with the reason while the window runs', async () => {
      const { el, button, api } = await setup(stateOf(suspension()));
      const terminate = button('Terminate')!;
      expect(terminate.disabled).toBe(true);
      expect(el.querySelector('#host-terminate-blocked')?.textContent).toContain(
        'The window of 7 business days is still open.',
      );
      expect(terminate.getAttribute('aria-describedby')).toBe('host-terminate-blocked');
      expect(api.terminate).not.toHaveBeenCalled();
    });

    it('says how many pending review replies Terminate declines, and nothing when none', async () => {
      const some = await setup(stateOf(ready(), preview({ pending_replies: 3 })));
      expect(some.text('[data-testid="suspension-pending-replies"]')).toContain(
        '3 pending review replies will be declined.',
      );
      const none = await setup(stateOf(ready(), preview({ pending_replies: 0 })));
      expect(none.el.querySelector('[data-testid="suspension-pending-replies"]')).toBeNull();
    });

    it('says Stripe cannot be read, and that Terminate would refuse, with no numbers', async () => {
      const { el, text, button } = await setup(
        stateOf(ready(), preview({ available: false, gross_cents: 0 })),
      );
      expect(text('[data-testid="suspension-stripe-down"]')).toContain(
        'Stripe cannot be read right now',
      );
      expect(text('[data-testid="suspension-stripe-down"]')).toContain('Terminate would refuse');
      expect(el.querySelector('[data-testid="suspension-statement-preview"]')).toBeNull();
      expect(button('Terminate')!.disabled).toBe(true);
    });

    it('previews the statement and never applies more cost than the refund', async () => {
      const first = await setup(stateOf(ready()));
      expect(first.text('[data-testid="preview-gross"]')).toBe('$500.00');
      expect(first.text('[data-testid="preview-cost"]')).toBe('$100.00');
      expect(first.text('[data-testid="preview-applied"]')).toBe('$100.00');
      expect(first.text('[data-testid="preview-refund"]')).toBe('$400.00');

      const capped = await setup(stateOf(ready(), preview({ cost_total_cents: 80_000 })));
      expect(capped.text('[data-testid="preview-cost"]')).toBe('$800.00');
      expect(capped.text('[data-testid="preview-applied"]')).toBe('$500.00');
      expect(capped.text('[data-testid="preview-refund"]')).toBe('$0.00');
    });

    it('sends the amounts and the numbers it showed, and the preview moves as they are typed', async () => {
      const { api, host, text, button, type, refresh, el } = await setup(
        stateOf(ready(), preview({ manual_payments: [manual] })),
      );
      // An empty invoice amount stops it, and points at the field.
      button('Terminate')!.click();
      await refresh();
      expect(
        el.querySelector(`[id="host-manual-${LICENSE_ID}"]`)?.getAttribute('aria-invalid'),
      ).toBe('true');
      expect(button('Terminate')).toBeDefined();

      // 1 Jan to 1 Jan is 365 days and 304 were used by 1 Nov, so 61 are unused.
      type(`host-manual-${LICENSE_ID}`, '3650');
      await refresh();
      expect(text('[data-testid="preview-gross"]')).toBe('$1,110.00');
      expect(text('[data-testid="preview-refund"]')).toBe('$1,010.00');

      button('Terminate')!.click();
      await refresh();
      expect(el.querySelector('[role="note"]')?.textContent).toContain('cannot be undone');
      expect(api.terminate).not.toHaveBeenCalled();
      button('Terminate and refund $1,010.00')!.click();
      await refresh();

      expect(api.terminate).toHaveBeenCalledWith(VENDOR_ID, {
        manual_payments: [{ license_id: LICENSE_ID, paid_cents: 365_000 }],
        expected_gross_cents: 50_000,
        expected_cost_cents: 10_000,
      });
      expect(host.terminated).toBe(1);
    });

    it('re-reads on a changed refund and says to check the numbers', async () => {
      const getState = vi
        .fn()
        .mockResolvedValueOnce(stateOf(ready()))
        .mockResolvedValue(stateOf(ready(), preview({ gross_cents: 40_000 })));
      const terminate = vi.fn(async () => {
        throw apiError(409, 'VENDOR_TERMINATION_REFUND_CHANGED');
      });
      const { el, text, button, refresh } = await setup(stateOf(ready()), { getState, terminate });

      button('Terminate')!.click();
      await refresh();
      button('Terminate and refund $400.00')!.click();
      await refresh();

      expect(el.querySelector('[role="alert"]')?.textContent).toContain('Check the new numbers.');
      expect(getState).toHaveBeenCalledTimes(2);
      expect(text('[data-testid="preview-gross"]')).toBe('$400.00');
    });

    it('re-reads the state again after a short delay, because refunds settle later', async () => {
      const { api, button, refresh } = await setup(stateOf(ready()));
      const timers = vi.spyOn(globalThis, 'setTimeout');
      button('Terminate')!.click();
      await refresh();
      button('Terminate and refund $400.00')!.click();
      await refresh();

      const call = timers.mock.calls.find(([, delay]) => delay === REFUND_SETTLE_DELAY_MS);
      expect(call).toBeDefined();
      const reads = api.getState.mock.calls.length;
      (call![0] as () => void)();
      await refresh();
      expect(api.getState.mock.calls.length).toBe(reads + 1);
    });
  });

  describe('history', () => {
    const statement = {
      currency: 'usd',
      period_used_ends: '2026-11-01T00:00:00.000Z',
      payments: [
        {
          key: 'in_1',
          source: 'stripe' as const,
          period_start: '2026-01-01T00:00:00.000Z',
          period_end: '2027-01-01T00:00:00.000Z',
          paid_cents: 120_000,
          gross_cents: 20_000,
          cost_applied_cents: 5_000,
          refund_cents: 15_000,
        },
      ],
      costs: [],
      gross_cents: 20_000,
      cost_total_cents: 5_000,
      cost_applied_cents: 5_000,
      refund_cents: 15_000,
    };
    const row = (refunds: VendorSuspension['refunds']) =>
      suspension({
        resolution: 'terminated',
        resolved_at: '2026-11-20T00:00:00.000Z',
        statement,
        refunds,
      });
    const of = (s: VendorSuspension): VendorSuspensionStateResponse => ({
      open: null,
      history: [s],
      preview: null,
    });
    const refund = (status: VendorSuspension['refunds'][number]['status']) => ({
      id: `r-${status}`,
      status,
      refund_cents: 15_000,
      currency: 'usd',
      stripe_refund_id: null,
    });

    it('shows the statement, each status, and what a manual row means', async () => {
      const { text, button } = await setup(of(row([refund('succeeded'), refund('manual')])));
      const history = text('[data-history-row="terminated"]');
      expect(history).toContain('Terminated Nov 20, 2026');
      expect(history).toContain('Refund before cost');
      expect(history).toContain('$200.00');
      expect(history).toContain('Refunded');
      expect(history).toContain('the operator pays this by hand');
      expect(button('Retry refunds')).toBeUndefined();
    });

    it('offers Retry on a failed or pending refund, and Suspend stays available', async () => {
      const { api, button, refresh } = await setup(of(row([refund('failed')])));
      expect(button('Suspend')).toBeDefined();
      button('Retry refunds')!.click();
      await refresh();
      expect(api.retryRefunds).toHaveBeenCalledWith(VENDOR_ID);

      const pending = await setup(of(row([refund('pending')])));
      expect(pending.button('Retry refunds')).toBeDefined();
      expect(pending.button('Refresh')).toBeDefined();
    });

    it('offers Retry only on the newest terminated row, which is the one the API retries', async () => {
      const older = { ...row([refund('failed')]), id: 'old' };
      const newer = { ...row([refund('succeeded')]), id: 'new' };
      const { button } = await setup({ open: null, history: [newer, older], preview: null });
      expect(button('Retry refunds')).toBeUndefined();
    });
  });

  it('offers Try again when the first read fails', async () => {
    const getState = vi
      .fn()
      .mockRejectedValueOnce(new HttpErrorResponse({ status: 500 }))
      .mockResolvedValue(NONE);
    const { el, button, refresh } = await setup(NONE, { getState });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      "We couldn't load the suspension state.",
    );
    button('Try again')!.click();
    await refresh();
    expect(button('Suspend')).toBeDefined();
  });

  it('renders no live region of its own', async () => {
    const { el } = await setup(stateOf(suspension()));
    expect(el.querySelectorAll('[role="status"]')).toHaveLength(1);
  });
});

describe('the suspension model', () => {
  it('formats cents as dollars', () => {
    expect(formatCents(12_345)).toBe('$123.45');
    expect(formatCents(-5_000)).toBe('-$50.00');
    expect(formatCents(0)).toBe('$0.00');
  });

  it('parses a typed dollar amount without floating-point error', () => {
    expect(parseDollarsToCents('19.99')).toBe(1_999);
    expect(parseDollarsToCents('$1,200.5')).toBe(120_050);
    expect(parseDollarsToCents('0')).toBe(0);
    expect(parseDollarsToCents('')).toBeNull();
    expect(parseDollarsToCents('1.999')).toBeNull();
    expect(parseDollarsToCents('-1')).toBeNull();
    expect(parseDollarsToCents('abc')).toBeNull();
    expect(parseDollarsToCents('1000001')).toBeNull();
  });

  it('prorates an invoice payment by whole UTC days, as the API does', () => {
    const start = '2026-01-01T00:00:00.000Z';
    const end = '2027-01-01T00:00:00.000Z';
    expect(manualGrossCents(365_000, start, end, '2026-11-01T12:00:00.000Z')).toBe(61_000);
    // Suspended before the term began: fully unused, so it all comes back.
    expect(manualGrossCents(365_000, start, end, '2025-06-01T00:00:00.000Z')).toBe(365_000);
    // Suspended after the term ended: nothing unused.
    expect(manualGrossCents(365_000, start, end, '2027-06-01T00:00:00.000Z')).toBe(0);
    expect(manualGrossCents(0, start, end, '2026-11-01T00:00:00.000Z')).toBe(0);
  });

  it("reads Terminate's refusal back from the state, in the API's order", () => {
    expect(terminateBlockedReason(suspension({ can_terminate: true }))).toBeNull();
    expect(
      terminateBlockedReason(suspension({ notice_sent_at: null, window_ends_at: null })),
    ).toContain('has not been confirmed sent');
    expect(terminateBlockedReason(suspension())).toContain('still open');
    expect(
      terminateBlockedReason(suspension({ kind: 'false_claim', can_start_stage_2: true })),
    ).toContain('needs stage 2 first');
    expect(
      terminateBlockedReason(suspension({ kind: 'false_claim', stage_2_finding: 'x' })),
    ).toContain('stage 2 notice has not been confirmed sent');
    expect(
      terminateBlockedReason(
        suspension({
          kind: 'false_claim',
          stage_2_finding: 'x',
          stage_2_notice_sent_at: '2026-11-11T00:00:00.000Z',
        }),
      ),
    ).toContain('stage 2 window');
  });
});

describe('VendorSuspensionSection on the console recipe (AECI-2124)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  });
  const escape = (target: Element) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const active = () => document.activeElement as HTMLElement | null;

  it('draws no box inside the panel: the stages are parts under a hairline', async () => {
    const { el } = await setup(stateOf(suspension({ can_start_stage_2: true })));
    for (const id of [
      'suspension-stage-2',
      'suspension-cost-log',
      'suspension-terminate',
      'suspension-lift',
    ]) {
      const part = el.querySelector(`[data-testid="${id}"]`)!;
      expect(part.className).toContain('border-t');
      expect(part.className).not.toContain('rounded');
      expect(part.className).not.toContain('p-4');
    }
    // The state is the console's Bone notice.
    expect(el.querySelector('[data-testid="suspension-banner"]')!.className).toContain(
      'bg-(--accent-warm)',
    );
  });

  it('Suspend and stage 2 confirm with danger; Lift with primary; openers are secondary', async () => {
    const none = await setup(stateOf(null));
    expect(none.button('Suspend')!.className).toContain('aec-btn-secondary');
    none.button('Suspend')!.click();
    await none.refresh();
    expect(none.button('Suspend and send the notice')!.className).toContain('bg-(--status-error)');

    const open = await setup(stateOf(suspension({ can_start_stage_2: true })));
    expect(open.button('Start stage 2')!.className).toContain('aec-btn-secondary');
    open.button('Start stage 2')!.click();
    await open.refresh();
    expect(open.button('Start stage 2 and send the notice')!.className).toContain(
      'bg-(--status-error)',
    );
    expect(open.button('Lift the suspension')!.className).toContain('aec-btn-secondary');
  });

  it('Lift confirms with primary', async () => {
    const { refresh, button } = await setup(stateOf(suspension()));
    button('Lift the suspension')!.click();
    await refresh();
    expect(button('Lift and restore every seat')!.className).toContain('bg-(--accent-primary)');
  });

  it('Escape closes each form and returns focus to its opener', async () => {
    const none = await setup(stateOf(null));
    none.button('Suspend')!.click();
    await none.refresh();
    escape(none.el.querySelector('[id="host-suspend-rule"]')!);
    await none.refresh();
    expect(none.el.querySelector('[id="host-suspend-rule"]')).toBeNull();
    expect(active()).toBe(none.button('Suspend'));

    const open = await setup(stateOf(suspension({ can_start_stage_2: true })));
    open.button('Start stage 2')!.click();
    await open.refresh();
    escape(open.el.querySelector('[id="host-stage2-finding"]')!);
    await open.refresh();
    expect(open.el.querySelector('[id="host-stage2-finding"]')).toBeNull();
    expect(active()).toBe(open.button('Start stage 2'));

    open.button('Lift the suspension')!.click();
    await open.refresh();
    open.button('Cancel')!.click();
    await open.refresh();
    expect(open.el.querySelector('[id="host-lift-reason"]')).toBeNull();
    expect(active()).toBe(open.button('Lift the suspension'));
  });

  it('Escape does nothing while the suspend runs', async () => {
    let resolve!: (r: unknown) => void;
    const suspend = vi.fn(() => new Promise((done) => (resolve = done)));
    const { el, refresh, button, type } = await setup(stateOf(null), { suspend });
    button('Suspend')!.click();
    await refresh();
    type('host-suspend-rule', 'Rule 4');
    type('host-suspend-evidence', 'Screenshots');
    type('host-suspend-reason', 'Internal');
    await refresh();
    button('Suspend and send the notice')!.click();
    await refresh();
    expect(suspend).toHaveBeenCalled();
    escape(el.querySelector('[id="host-suspend-rule"]')!);
    await refresh();
    expect(el.querySelector('[id="host-suspend-rule"]')).not.toBeNull();
    expect(el.querySelector('form')?.getAttribute('aria-busy')).toBe('true');
    resolve({ suspension: suspension(), notice_sent: true });
    await refresh();
    expect(el.querySelector('[id="host-suspend-rule"]')).toBeNull();
  });
});

describe('the suspension parts on the console recipe (AECI-2124 review)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  });
  const escape = (target: Element) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const active = () => document.activeElement as HTMLElement | null;
  const ready = () => suspension({ can_terminate: true });

  it('Terminate: no box, a hairline statement, a secondary opener and a danger confirm', async () => {
    const { el, button, refresh } = await setup(stateOf(ready()));
    const statement = el.querySelector('[data-testid="suspension-statement-preview"]')!;
    expect(statement.className).toContain('border-y');
    expect(statement.className).not.toContain('rounded');
    expect(statement.className).not.toContain('p-3');
    expect(button('Terminate')!.className).toContain('aec-btn-secondary');
    button('Terminate')!.click();
    await refresh();
    expect(button('Terminate and refund $400.00')!.className).toContain('bg-(--status-error)');
    expect(el.querySelector('[data-terminate-warning]')!.className).toContain('bg-(--accent-warm)');
  });

  it('Terminate: Cancel and Escape close the step and return focus to Terminate', async () => {
    const { el, button, refresh, api } = await setup(stateOf(ready()));
    button('Terminate')!.click();
    await refresh();
    expect(active()).toBe(el.querySelector('[data-terminate-warning]'));
    escape(el.querySelector('[data-terminate-warning]')!);
    await refresh();
    expect(button('Terminate and refund $400.00')).toBeUndefined();
    expect(active()).toBe(button('Terminate'));

    button('Terminate')!.click();
    await refresh();
    button('Cancel')!.click();
    await refresh();
    expect(active()).toBe(button('Terminate'));
    expect(api.terminate).not.toHaveBeenCalled();
  });

  it('Terminate: Escape does nothing while it runs, and a refusal takes focus', async () => {
    let reject!: (e: unknown) => void;
    const terminate = vi.fn(() => new Promise((_, no) => (reject = no)));
    const { el, button, refresh } = await setup(stateOf(ready()), { terminate });
    button('Terminate')!.click();
    await refresh();
    button('Terminate and refund $400.00')!.click();
    await refresh();
    escape(el.querySelector('[data-terminate-warning]')!);
    await refresh();
    expect(el.querySelector('[data-terminate-warning]')).not.toBeNull();
    reject(apiError(503, 'VENDOR_TERMINATION_STRIPE_UNAVAILABLE'));
    await refresh();
    expect(active()?.getAttribute('role')).toBe('alert');
  });

  it('Cost log: the console table, a secondary opener, Escape closes and returns focus', async () => {
    const { el, button, refresh } = await setup(stateOf(suspension({ cost_log: [ENTRY] })));
    const region = el.querySelector('[data-testid="suspension-cost-log"] [role="region"]')!;
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(el.querySelector(`[id="${region.getAttribute('aria-labelledby')}"]`)?.tagName).toBe(
      'CAPTION',
    );
    expect(button('Add a cost entry')!.className).toContain('aec-btn-secondary');
    button('Add a cost entry')!.focus();
    button('Add a cost entry')!.click();
    await refresh();
    expect(active()).toBe(addDialog()!.querySelector('h2'));
    expect(addButton('Log this cost').className).toContain('bg-(--accent-primary)');
    escape(addDialog()!.querySelector('[id="host-cost-description"]')!);
    await closeDelay();
    await refresh();
    expect(addDialog()).toBeNull();
    expect(active()).toBe(button('Add a cost entry'));

    button('Void')!.focus();
    button('Void')!.click();
    await refresh();
    const d = voidDialog()!;
    expect(active()).toBe(d.querySelector('h2'));
    escape(d.querySelector('[id="host-void-reason-e1"]')!);
    await closeDelay();
    await refresh();
    expect(voidDialog()).toBeNull();
    expect(active()).toBe(button('Void'));
  });

  it('after a void, its button is gone, so focus falls back to "Add a cost entry" (AECI-2549)', async () => {
    let voided = false;
    const state = (): VendorSuspensionStateResponse =>
      stateOf(
        suspension({
          cost_log: [
            voided
              ? { ...ENTRY, voided_at: '2026-11-03T00:00:00.000Z', void_reason: 'Logged twice' }
              : ENTRY,
          ],
        }),
      );
    const { button, refresh } = await setup(state(), {
      getState: vi.fn(async () => state()),
      voidCostEntry: vi.fn(async () => {
        voided = true;
        return { suspension: suspension() };
      }),
    });
    button('Void')!.focus();
    button('Void')!.click();
    await refresh();
    typeIn(voidDialog()!, 'host-void-reason-e1', 'Logged twice');
    dialogButton('Void this entry').click();
    await refresh();
    await closeDelay();
    await refresh();
    await refresh();
    expect(voidDialog()).toBeNull();
    expect(button('Void')).toBeUndefined();
    expect(active()).toBe(button('Add a cost entry'));
  });
});
