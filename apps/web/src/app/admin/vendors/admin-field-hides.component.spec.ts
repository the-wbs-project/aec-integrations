/**
 * AECI-1238 (§11d.7): "Values under review" on `/admin/vendors/:id`.
 *
 * The load-bearing assertions: nothing is sent before the confirm step, the field list is
 * the hide allow-list (no facets), the body carries every required field, the list shows
 * the three dates and the overdue marker only when decide-by passed with no status reply,
 * and Restore and "Record status reply" each send their own body.
 *
 * AECI-2483: every form opens in the console's form dialog, never under a row. The
 * overlay renders into the CDK container on `document.body`. It opens on its title,
 * cannot be dismissed while a write is in flight, and announces only once closed.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { LOCALE_ID, provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminFieldHide } from '@aeci/shared';

import { AdminFieldHides } from './admin-field-hides';
import { AdminVendorsApi } from './admin-vendors-api';

const VENDOR_ID = '00000000-0000-4000-8000-000000000010';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000031';
const HIDE_ID = '00000000-0000-4000-8000-000000000080';

function makeHide(over: Partial<AdminFieldHide> = {}): AdminFieldHide {
  return {
    id: HIDE_ID,
    entity_type: 'vendor',
    entity_id: VENDOR_ID,
    entity_name: 'Summit BIM',
    field: 'headquarters',
    reason: 'A reader sent a page that shows another headquarters.',
    internal_note: 'Ticket 77.',
    source_url: 'https://example.com/registry',
    received_at: '2026-11-02',
    vendor_id: VENDOR_ID,
    set_by: null,
    set_at: '2026-11-03T12:00:00.000Z',
    cleared_by: null,
    cleared_at: null,
    clear_kind: null,
    clear_reason: null,
    // Monday 2026-11-02: two business days end Wednesday, five end Monday 2026-11-09.
    hide_due: '2026-11-05T05:00:00.000Z',
    decide_due: '2026-11-10T05:00:00.000Z',
    last_status_reply: null,
    ended_by_new_value: false,
    ...over,
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));

let api: {
  listFieldHides: ReturnType<typeof vi.fn>;
  setFieldHide: ReturnType<typeof vi.fn>;
  restoreFieldHide: ReturnType<typeof vi.fn>;
  recordFieldHideStatusReply: ReturnType<typeof vi.fn>;
  listProducts: ReturnType<typeof vi.fn>;
  listIntegrations: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  TestBed.resetTestingModule();
  api = {
    listFieldHides: vi.fn().mockResolvedValue({ hides: [] }),
    setFieldHide: vi.fn(async () => ({ hide: makeHide() })),
    restoreFieldHide: vi.fn(async () => ({ hide: makeHide() })),
    recordFieldHideStatusReply: vi.fn(async () => ({
      hide: makeHide({
        last_status_reply: {
          note: 'Told them we are checking.',
          at: '2026-11-09T10:00:00Z',
          by: null,
        },
      }),
    })),
    listProducts: vi.fn().mockResolvedValue({
      data: [
        {
          id: PRODUCT_ID,
          name: 'Revit',
          category_slugs: [],
          audience_slugs: [],
          phase_slugs: [],
          trade_slugs: [],
          data_object_slugs: [],
          in_product_family: false,
        },
      ],
      page: 1,
      perPage: 100,
      total: 1,
    }),
    listIntegrations: vi.fn().mockResolvedValue({ data: [], page: 1, perPage: 100, total: 0 }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: LOCALE_ID, useValue: 'en-US' },
      { provide: AdminVendorsApi, useValue: api },
    ],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

async function render(fixture: ComponentFixture<unknown>): Promise<void> {
  fixture.detectChanges();
  await flush();
  fixture.detectChanges();
  await flush();
  fixture.detectChanges();
}

async function setup() {
  const fixture = TestBed.createComponent(AdminFieldHides);
  fixture.componentRef.setInput('vendorId', VENDOR_ID);
  fixture.componentRef.setInput('vendorName', 'Summit BIM');
  const announce = vi.fn();
  fixture.componentInstance.announce.subscribe(announce);
  document.body.appendChild(fixture.nativeElement);
  await render(fixture);
  return { fixture, el: fixture.nativeElement as HTMLElement, announce };
}

function button(el: Element, text: string): HTMLButtonElement {
  const found = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.replace(/\s+/g, ' ').trim() === text,
  );
  if (!found) throw new Error(`No button "${text}"`);
  return found as HTMLButtonElement;
}

function select(el: Element, id: string, value: string): void {
  const field = el.querySelector(`#${id}`) as unknown as HTMLSelectElement;
  field.value = value;
  field.dispatchEvent(new Event('change'));
}

function type(el: Element, id: string, value: string): void {
  const field = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!;
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

function squash(el: Element | null): string {
  return el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

const P = `admin-field-hides-${VENDOR_ID}`;

/** The dialog renders into the CDK overlay on `document.body`. */
function dialog(): HTMLElement | null {
  return document.querySelector('[data-testid="field-hide-dialog"]');
}

/** Click an opener and wait for the dialog. */
async function open(fixture: ComponentFixture<unknown>, opener: HTMLButtonElement) {
  opener.focus();
  opener.click();
  await render(fixture);
  return dialog()!;
}

async function closed(fixture: ComponentFixture<unknown>): Promise<void> {
  await closeDelay();
  await render(fixture);
}

const escape = (target: EventTarget) => {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

describe('AdminFieldHides (AECI-1238)', () => {
  it('lists nothing when no value is under review', async () => {
    const { el } = await setup();
    expect(squash(el)).toContain("No value is under review on this vendor's records.");
  });

  it('"Hide a value" opens a dialog on its title, with no form on the page (AECI-2483)', async () => {
    const { fixture, el } = await setup();
    const opener = button(el, 'Hide a value');
    expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
    const d = await open(fixture, opener);
    expect(squash(d.querySelector('h2'))).toBe('Hide a value while you check it');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.querySelector(`#${P}-form`)).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
    // The opener stays on the page while the dialog is open.
    expect(el.querySelector(`#${P}-open`)).not.toBeNull();
  });

  it('offers the hide allow-list only: a product has no taxonomy facets', async () => {
    const { fixture, el } = await setup();
    const d = await open(fixture, button(el, 'Hide a value'));
    select(d, `${P}-record`, `product:${PRODUCT_ID}`);
    await render(fixture);
    const options = [...d.querySelectorAll<HTMLOptionElement>(`#${P}-field option`)].map(
      (o) => o.value,
    );
    expect(options).toEqual([
      '',
      'website',
      'tool_integrations_url',
      'api_docs_url',
      'description',
      'summary',
    ]);
  });

  it('sends nothing from step 1, then hides on confirm with every field, closes and announces', async () => {
    const { fixture, el, announce } = await setup();
    // Announced only once the dialog has gone: the page is hidden behind it until then.
    const openWhenAnnounced: boolean[] = [];
    announce.mockImplementation(() => openWhenAnnounced.push(dialog() !== null));
    const d = await open(fixture, button(el, 'Hide a value'));
    // The received date defaults to today.
    expect((d.querySelector(`#${P}-received`) as HTMLInputElement).value).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
    select(d, `${P}-record`, `vendor:${VENDOR_ID}`);
    await render(fixture);
    select(d, `${P}-field`, 'headquarters');
    type(d, `${P}-source`, 'http://example.com/not-https');
    type(d, `${P}-reason`, 'A reader sent a page that shows another headquarters.');
    await render(fixture);
    button(d, 'Review').click();
    await render(fixture);
    expect(squash(d)).toContain('Enter the source as a full https:// link.');
    expect(d.querySelector('[data-testid="field-hide-confirm"]')).toBeNull();

    type(d, `${P}-source`, 'https://example.com/registry');
    type(d, `${P}-received`, '2026-11-02');
    type(d, `${P}-note`, 'Ticket 77.');
    await render(fixture);
    button(d, 'Review').click();
    await render(fixture);
    expect(api.setFieldHide).not.toHaveBeenCalled();
    const confirm = squash(d.querySelector('[data-testid="field-hide-confirm"]'));
    expect(confirm).toContain('Hide Headquarters on Summit BIM (company).');
    expect(confirm).toContain('Under review. AEC Integrations is checking this detail.');

    button(d, 'Hide the value').click();
    await render(fixture);
    expect(api.setFieldHide).toHaveBeenCalledWith({
      entityType: 'vendor',
      entityId: VENDOR_ID,
      field: 'headquarters',
      sourceUrl: 'https://example.com/registry',
      receivedAt: '2026-11-02',
      reason: 'A reader sent a page that shows another headquarters.',
      internalNote: 'Ticket 77.',
    });
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(announce).toHaveBeenCalledOnce();
    expect(announce).toHaveBeenCalledWith(expect.stringContaining('Value hidden.'));
    expect(openWhenAnnounced).toEqual([false]);
    expect(el.querySelectorAll('[data-testid="field-hide-row"]')).toHaveLength(1);
    expect(document.activeElement?.id).toBe(`${P}-open`);
  });

  it("defaults the received date to the operator's local today, and offers no later date", async () => {
    // On a US evening the UTC date is already tomorrow. The default and the picker's max
    // must be the LOCAL date, or the hide's clocks start a day late. The clock is set
    // half an hour off UTC midnight, on the side where this machine's local date and
    // the UTC date differ, so the assertion bites in any zone but UTC itself.
    const midnight = Date.UTC(2026, 10, 9);
    const offset = new Date(midnight).getTimezoneOffset();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(midnight + (offset >= 0 ? 30 : -30) * 60_000));
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const local = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    if (offset !== 0) expect(local).not.toBe(now.toISOString().slice(0, 10));
    const { fixture, el } = await setup();
    const d = await open(fixture, button(el, 'Hide a value'));
    const received = d.querySelector(`#${P}-received`) as HTMLInputElement;
    expect(received.value).toBe(local);
    expect(received.getAttribute('max')).toBe(local);

    // A later date than today is refused before the confirm step.
    select(d, `${P}-record`, `vendor:${VENDOR_ID}`);
    await render(fixture);
    select(d, `${P}-field`, 'headquarters');
    type(d, `${P}-source`, 'https://example.com/registry');
    type(d, `${P}-reason`, 'Checking a request.');
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    type(
      d,
      `${P}-received`,
      `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`,
    );
    await render(fixture);
    button(d, 'Review').click();
    await render(fixture);
    expect(squash(d)).toContain('It cannot be in the future.');
    expect(d.querySelector('[data-testid="field-hide-confirm"]')).toBeNull();
    expect(api.setFieldHide).not.toHaveBeenCalled();
  });

  it('says why a hide was refused, and keeps the dialog open', async () => {
    api.setFieldHide.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'FIELD_HIDE_ACTIVE', message: 'x' } },
      }),
    );
    const { fixture, el, announce } = await setup();
    const d = await toHideConfirm(fixture, el);
    button(d, 'Hide the value').click();
    await render(fixture);
    await closeDelay();
    await render(fixture);
    expect(dialog()).not.toBeNull();
    expect(squash(d)).toContain('This value is already hidden. It is in the list below.');
    expect(announce).not.toHaveBeenCalled();
  });

  it('asks for every integration touching the company, held or not (AECI-2315)', async () => {
    const { fixture, el } = await setup();
    await open(fixture, button(el, 'Hide a value'));
    expect(api.listIntegrations).toHaveBeenCalledWith(
      VENDOR_ID,
      expect.objectContaining({ scope: 'hideable' }),
    );
  });

  it('shows a hide its new value ended as ended, still overdue, with "Record the decision" (AECI-2315)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T12:00:00.000Z'));
    api.listFieldHides.mockResolvedValue({
      hides: [makeHide({ ended_by_new_value: true, vendor_id: null })],
    });
    api.restoreFieldHide.mockResolvedValue({ hide: makeHide({ clear_kind: 'corrected' }) });
    const { fixture, el, announce } = await setup();
    expect(squash(el.querySelector('[data-testid="field-hide-ended"]'))).toContain(
      'Ended: the value changed',
    );
    // A new value is not a recorded decision, so the row still shows overdue.
    expect(el.querySelector('[data-testid="field-hide-overdue"]')).not.toBeNull();
    expect(() => button(el, 'Restore')).toThrow();
    const d = await open(fixture, button(el, 'Record the decision'));
    expect(squash(d.querySelector('h2'))).toBe('Record the decision');
    expect(squash(d)).toContain('What we decided (required)');
    type(d, `admin-field-hide-${HIDE_ID}-text`, 'Corrected upstream. Request closed.');
    await render(fixture);
    button(d, 'Record the decision').click();
    await render(fixture);
    expect(api.restoreFieldHide).toHaveBeenCalledWith(
      HIDE_ID,
      'Corrected upstream. Request closed.',
    );
    await closed(fixture);
    expect(announce).toHaveBeenCalledWith(
      'Decision recorded. The page already shows the new value.',
    );
  });

  it('shows received, hide-by and decide-by, and no overdue marker before decide-by', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-06T12:00:00.000Z'));
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { el } = await setup();
    const row = squash(el.querySelector('[data-testid="field-hide-row"]'));
    expect(row).toContain('Received Nov 2, 2026');
    expect(row).toContain('Hide by Nov 4, 2026');
    expect(row).toContain('Decide by Nov 9, 2026');
    expect(el.querySelector('[data-testid="field-hide-overdue"]')).toBeNull();
  });

  it('marks a hide overdue past decide-by with no status reply, and not once one is recorded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T12:00:00.000Z'));
    api.listFieldHides.mockResolvedValue({
      hides: [
        makeHide(),
        makeHide({
          id: '00000000-0000-4000-8000-000000000081',
          field: 'website',
          last_status_reply: { note: 'Told them.', at: '2026-11-09T10:00:00Z', by: null },
        }),
      ],
    });
    const { el } = await setup();
    expect(el.querySelectorAll('[data-testid="field-hide-overdue"]')).toHaveLength(1);
    expect(squash(el.querySelector('[data-testid="field-hide-last-reply"]'))).toContain(
      'Told them.',
    );
  });

  it('records a status reply with its note in a dialog naming the row', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el, announce } = await setup();
    const opener = button(el, 'Record status reply');
    expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
    const d = await open(fixture, opener);
    expect(squash(d.querySelector('h2'))).toBe('Record a status reply');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(squash(d)).toContain('Summit BIM');
    expect(squash(d)).toContain('Company · Headquarters');
    // Nothing opens under the row.
    expect(el.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(el.querySelector('form')).toBeNull();
    type(d, `admin-field-hide-${HIDE_ID}-text`, 'Told them we are checking.');
    await render(fixture);
    button(d, 'Record the reply').click();
    await render(fixture);
    expect(api.recordFieldHideStatusReply).toHaveBeenCalledWith(
      HIDE_ID,
      'Told them we are checking.',
    );
    expect(announce).not.toHaveBeenCalled();
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(announce).toHaveBeenCalledOnce();
    expect(squash(el.querySelector('[data-testid="field-hide-last-reply"]'))).toContain(
      'Told them we are checking.',
    );
  });

  it('restores with a reason and drops the row', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el, announce } = await setup();
    const d = await open(fixture, button(el, 'Restore'));
    expect(squash(d.querySelector('h2'))).toBe('Restore this value');
    button(d, 'Restore the value').click();
    await render(fixture);
    expect(api.restoreFieldHide).not.toHaveBeenCalled();
    expect(squash(d)).toContain('Enter a reason for the vendor.');
    type(d, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(d, 'Restore the value').click();
    await render(fixture);
    expect(api.restoreFieldHide).toHaveBeenCalledWith(HIDE_ID, 'The value checks out.');
    await closed(fixture);
    expect(el.querySelector('[data-testid="field-hide-row"]')).toBeNull();
    expect(announce).toHaveBeenCalledWith(
      'Value restored. It is back on the public page, and the vendor was told why.',
    );
  });

  it('closes, announces and reloads the list when the hide ended under the operator', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    api.restoreFieldHide.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'FIELD_HIDE_CLEARED', message: 'x' } },
      }),
    );
    const { fixture, el, announce } = await setup();
    const d = await open(fixture, button(el, 'Restore'));
    type(d, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    api.listFieldHides.mockResolvedValue({ hides: [] });
    button(d, 'Restore the value').click();
    await render(fixture);
    expect(announce).not.toHaveBeenCalled();
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(announce).toHaveBeenCalledWith(
      'This hide has already ended. The list has been reloaded.',
    );
    expect(api.listFieldHides).toHaveBeenCalledTimes(2);
    await render(fixture);
    expect(document.activeElement?.id).toBe(`${P}-heading`);
  });
});

async function toHideConfirm(fixture: ComponentFixture<unknown>, el: HTMLElement) {
  const d = await open(fixture, button(el, 'Hide a value'));
  select(d, `${P}-record`, `vendor:${VENDOR_ID}`);
  await render(fixture);
  select(d, `${P}-field`, 'website');
  type(d, `${P}-source`, 'https://example.com/registry');
  type(d, `${P}-reason`, 'Checking a request.');
  await render(fixture);
  button(d, 'Review').click();
  await render(fixture);
  return d;
}

describe('AdminFieldHides focus (AECI-2112, AECI-2483)', () => {
  const OTHER_ID = '00000000-0000-4000-8000-000000000081';

  it('Escape closes the hide dialog and returns focus to "Hide a value"', async () => {
    const { fixture, el, announce } = await setup();
    const d = await open(fixture, button(el, 'Hide a value'));
    escape(d.querySelector(`#${P}-record`)!);
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`${P}-open`);
    expect(announce).not.toHaveBeenCalled();
  });

  it('Cancel closes the hide dialog and returns focus to "Hide a value"', async () => {
    const { fixture, el } = await setup();
    const d = await open(fixture, button(el, 'Hide a value'));
    button(d, 'Cancel').click();
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`${P}-open`);
  });

  it('Escape closes a restore dialog and returns focus to its Restore button', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    const d = await open(fixture, button(el, 'Restore'));
    escape(d.querySelector(`#admin-field-hide-${HIDE_ID}-text`)!);
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`admin-field-hide-restore-${HIDE_ID}`);
  });

  it('cannot be dismissed while a restore is in flight', async () => {
    let resolve!: (v: unknown) => void;
    api.restoreFieldHide.mockReturnValue(new Promise((r) => (resolve = r)));
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    const d = await open(fixture, button(el, 'Restore'));
    type(d, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(d, 'Restore the value').click();
    await render(fixture);
    expect(d.getAttribute('aria-busy')).toBe('true');
    expect(d.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
    expect(button(d, 'Cancel').disabled).toBe(true);
    expect(escape(d.querySelector(`#admin-field-hide-${HIDE_ID}-text`)!).defaultPrevented).toBe(
      true,
    );
    await closeDelay();
    await render(fixture);
    expect(dialog()).not.toBeNull();
    resolve({ hide: makeHide() });
    await render(fixture);
    await closed(fixture);
    expect(dialog()).toBeNull();
  });

  it('after a restore, focus goes to the next row; after a reply, back to its opener', async () => {
    api.listFieldHides.mockResolvedValue({
      hides: [makeHide(), makeHide({ id: OTHER_ID })],
    });
    const { fixture, el } = await setup();
    let d = await open(
      fixture,
      el.querySelector(`#admin-field-hide-restore-${HIDE_ID}`) as HTMLButtonElement,
    );
    type(d, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(d, 'Restore the value').click();
    await render(fixture);
    await closed(fixture);
    expect(document.activeElement?.id).toBe(`admin-field-hide-reply-${OTHER_ID}`);

    api.recordFieldHideStatusReply.mockResolvedValue({ hide: makeHide({ id: OTHER_ID }) });
    d = await open(
      fixture,
      el.querySelector(`#admin-field-hide-reply-${OTHER_ID}`) as HTMLButtonElement,
    );
    type(d, `admin-field-hide-${OTHER_ID}-text`, 'Told them we are checking.');
    await render(fixture);
    button(d, 'Record the reply').click();
    await render(fixture);
    await closed(fixture);
    expect(document.activeElement?.id).toBe(`admin-field-hide-reply-${OTHER_ID}`);
  });

  it('after the last restore, focus goes to the section intro', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    const d = await open(fixture, button(el, 'Restore'));
    type(d, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(d, 'Restore the value').click();
    await render(fixture);
    await closed(fixture);
    expect(document.activeElement?.id).toBe(`${P}-heading`);
  });

  it('a refused restore keeps the dialog open and moves focus to its message', async () => {
    api.restoreFieldHide.mockRejectedValue(new HttpErrorResponse({ status: 500 }));
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    const d = await open(fixture, button(el, 'Restore'));
    type(d, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(d, 'Restore the value').click();
    await render(fixture);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe(`admin-field-hide-${HIDE_ID}-error`);
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
  });

  it('a refused hide keeps the dialog open and moves focus to its message', async () => {
    api.setFieldHide.mockRejectedValue(new HttpErrorResponse({ status: 500 }));
    const { fixture, el } = await setup();
    const d = await toHideConfirm(fixture, el);
    button(d, 'Hide the value').click();
    await render(fixture);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe(`${P}-form-error`);
  });
});
