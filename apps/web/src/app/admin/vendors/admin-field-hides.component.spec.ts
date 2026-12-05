/**
 * AECI-1238 (§11d.7): "Values under review" on `/admin/vendors/:id`.
 *
 * The load-bearing assertions: nothing is sent before the confirm step, the field list is
 * the hide allow-list (no facets), the body carries every required field, the list shows
 * the three dates and the overdue marker only when decide-by passed with no status reply,
 * and Restore and "Record status reply" each send their own body.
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
  await render(fixture);
  return { fixture, el: fixture.nativeElement as HTMLElement, announce };
}

function button(el: HTMLElement, text: string): HTMLButtonElement {
  const found = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.replace(/\s+/g, ' ').trim() === text,
  );
  if (!found) throw new Error(`No button "${text}"`);
  return found as HTMLButtonElement;
}

function select(el: HTMLElement, id: string, value: string): void {
  const field = el.querySelector(`#${id}`) as unknown as HTMLSelectElement;
  field.value = value;
  field.dispatchEvent(new Event('change'));
}

function type(el: HTMLElement, id: string, value: string): void {
  const field = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!;
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

function squash(el: Element | null): string {
  return el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

const P = `admin-field-hides-${VENDOR_ID}`;

describe('AdminFieldHides (AECI-1238)', () => {
  it('lists nothing when no value is under review', async () => {
    const { el } = await setup();
    expect(squash(el)).toContain("No value is under review on this vendor's records.");
  });

  it('offers the hide allow-list only: a product has no taxonomy facets', async () => {
    const { fixture, el } = await setup();
    button(el, 'Hide a value').click();
    await render(fixture);
    select(el, `${P}-record`, `product:${PRODUCT_ID}`);
    await render(fixture);
    const options = [...el.querySelectorAll<HTMLOptionElement>(`#${P}-field option`)].map(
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

  it('sends nothing from step 1, then hides on confirm with every field', async () => {
    const { fixture, el, announce } = await setup();
    button(el, 'Hide a value').click();
    await render(fixture);
    // The received date defaults to today.
    expect((el.querySelector(`#${P}-received`) as HTMLInputElement).value).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
    select(el, `${P}-record`, `vendor:${VENDOR_ID}`);
    await render(fixture);
    select(el, `${P}-field`, 'headquarters');
    type(el, `${P}-source`, 'http://example.com/not-https');
    type(el, `${P}-reason`, 'A reader sent a page that shows another headquarters.');
    await render(fixture);
    button(el, 'Review').click();
    await render(fixture);
    expect(squash(el)).toContain('Enter the source as a full https:// link.');
    expect(el.querySelector('[data-testid="field-hide-confirm"]')).toBeNull();

    type(el, `${P}-source`, 'https://example.com/registry');
    type(el, `${P}-received`, '2026-11-02');
    type(el, `${P}-note`, 'Ticket 77.');
    await render(fixture);
    button(el, 'Review').click();
    await render(fixture);
    expect(api.setFieldHide).not.toHaveBeenCalled();
    const confirm = squash(el.querySelector('[data-testid="field-hide-confirm"]'));
    expect(confirm).toContain('Hide Headquarters on Summit BIM (company).');
    expect(confirm).toContain('Under review. AEC Integrations is checking this detail.');

    button(el, 'Hide the value').click();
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
    expect(announce).toHaveBeenCalledOnce();
    expect(el.querySelectorAll('[data-testid="field-hide-row"]')).toHaveLength(1);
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
    button(el, 'Hide a value').click();
    await render(fixture);
    const received = el.querySelector(`#${P}-received`) as HTMLInputElement;
    expect(received.value).toBe(local);
    expect(received.getAttribute('max')).toBe(local);

    // A later date than today is refused before the confirm step.
    select(el, `${P}-record`, `vendor:${VENDOR_ID}`);
    await render(fixture);
    select(el, `${P}-field`, 'headquarters');
    type(el, `${P}-source`, 'https://example.com/registry');
    type(el, `${P}-reason`, 'Checking a request.');
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    type(
      el,
      `${P}-received`,
      `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`,
    );
    await render(fixture);
    button(el, 'Review').click();
    await render(fixture);
    expect(squash(el)).toContain('It cannot be in the future.');
    expect(el.querySelector('[data-testid="field-hide-confirm"]')).toBeNull();
    expect(api.setFieldHide).not.toHaveBeenCalled();
  });

  it('says why a hide was refused', async () => {
    api.setFieldHide.mockRejectedValue(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'FIELD_HIDE_ACTIVE', message: 'x' } },
      }),
    );
    const { fixture, el } = await setup();
    button(el, 'Hide a value').click();
    await render(fixture);
    select(el, `${P}-record`, `vendor:${VENDOR_ID}`);
    await render(fixture);
    select(el, `${P}-field`, 'website');
    type(el, `${P}-source`, 'https://example.com/registry');
    type(el, `${P}-reason`, 'Checking a request.');
    await render(fixture);
    button(el, 'Review').click();
    await render(fixture);
    button(el, 'Hide the value').click();
    await render(fixture);
    expect(squash(el)).toContain('This value is already hidden. It is in the list below.');
  });

  it('asks for every integration touching the company, held or not (AECI-2315)', async () => {
    const { fixture, el } = await setup();
    button(el, 'Hide a value').click();
    await render(fixture);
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
    const { fixture, el } = await setup();
    expect(squash(el.querySelector('[data-testid="field-hide-ended"]'))).toContain(
      'Ended: the value changed',
    );
    // A new value is not a recorded decision, so the row still shows overdue.
    expect(el.querySelector('[data-testid="field-hide-overdue"]')).not.toBeNull();
    expect(() => button(el, 'Restore')).toThrow();
    button(el, 'Record the decision').click();
    await render(fixture);
    expect(squash(el)).toContain('What we decided (required)');
    type(el, `admin-field-hide-${HIDE_ID}-text`, 'Corrected upstream. Request closed.');
    await render(fixture);
    // Two buttons carry the label: the row's opener and the form's submit.
    (
      el.querySelector(
        `#admin-field-hide-${HIDE_ID}-form button[type="submit"]`,
      ) as HTMLButtonElement
    ).click();
    await render(fixture);
    await flush();
    expect(api.restoreFieldHide).toHaveBeenCalledWith(
      HIDE_ID,
      'Corrected upstream. Request closed.',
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

  it('records a status reply with its note', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el, announce } = await setup();
    button(el, 'Record status reply').click();
    await render(fixture);
    type(el, `admin-field-hide-${HIDE_ID}-text`, 'Told them we are checking.');
    await render(fixture);
    button(el, 'Record the reply').click();
    await render(fixture);
    expect(api.recordFieldHideStatusReply).toHaveBeenCalledWith(
      HIDE_ID,
      'Told them we are checking.',
    );
    expect(announce).toHaveBeenCalledOnce();
    expect(squash(el.querySelector('[data-testid="field-hide-last-reply"]'))).toContain(
      'Told them we are checking.',
    );
  });

  it('restores with a reason and drops the row', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    button(el, 'Restore').click();
    await render(fixture);
    button(el, 'Restore the value').click();
    await render(fixture);
    expect(api.restoreFieldHide).not.toHaveBeenCalled();
    expect(squash(el)).toContain('Enter a reason for the vendor.');
    type(el, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(el, 'Restore the value').click();
    await render(fixture);
    expect(api.restoreFieldHide).toHaveBeenCalledWith(HIDE_ID, 'The value checks out.');
    expect(el.querySelector('[data-testid="field-hide-row"]')).toBeNull();
  });
});

describe('AdminFieldHides focus (AECI-2112)', () => {
  const OTHER_ID = '00000000-0000-4000-8000-000000000081';
  const escape = (target: EventTarget) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  it('Escape closes the hide form and returns focus to "Hide a value"', async () => {
    const { fixture, el } = await setup();
    button(el, 'Hide a value').click();
    await render(fixture);
    escape(el.querySelector(`#${P}-record`)!);
    await render(fixture);
    expect(el.querySelector(`#${P}-form`)).toBeNull();
    expect(document.activeElement?.id).toBe(`${P}-open`);
  });

  it('Escape closes a restore form and returns focus to its Restore button', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    button(el, 'Restore').click();
    await render(fixture);
    escape(el.querySelector(`#admin-field-hide-${HIDE_ID}-text`)!);
    await render(fixture);
    expect(el.querySelector(`#admin-field-hide-${HIDE_ID}-form`)).toBeNull();
    expect(document.activeElement?.id).toBe(`admin-field-hide-restore-${HIDE_ID}`);
  });

  it('Escape does nothing while a restore is in flight', async () => {
    let resolve!: (v: unknown) => void;
    api.restoreFieldHide.mockReturnValue(new Promise((r) => (resolve = r)));
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    button(el, 'Restore').click();
    await render(fixture);
    type(el, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(el, 'Restore the value').click();
    await render(fixture);
    escape(el.querySelector(`#admin-field-hide-${HIDE_ID}-text`)!);
    await render(fixture);
    expect(el.querySelector(`#admin-field-hide-${HIDE_ID}-form`)).not.toBeNull();
    resolve({ hide: makeHide() });
    await render(fixture);
  });

  it('after a restore, focus goes to the next row; after a reply, back to its opener', async () => {
    api.listFieldHides.mockResolvedValue({
      hides: [makeHide(), makeHide({ id: OTHER_ID })],
    });
    const { fixture, el } = await setup();
    (el.querySelector(`#admin-field-hide-restore-${HIDE_ID}`) as HTMLButtonElement).click();
    await render(fixture);
    type(el, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(el, 'Restore the value').click();
    await render(fixture);
    expect(document.activeElement?.id).toBe(`admin-field-hide-reply-${OTHER_ID}`);

    api.recordFieldHideStatusReply.mockResolvedValue({ hide: makeHide({ id: OTHER_ID }) });
    (el.querySelector(`#admin-field-hide-reply-${OTHER_ID}`) as HTMLButtonElement).click();
    await render(fixture);
    type(el, `admin-field-hide-${OTHER_ID}-text`, 'Told them we are checking.');
    await render(fixture);
    button(el, 'Record the reply').click();
    await render(fixture);
    expect(document.activeElement?.id).toBe(`admin-field-hide-reply-${OTHER_ID}`);
  });

  it('after the last restore, focus goes to the section intro', async () => {
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    button(el, 'Restore').click();
    await render(fixture);
    type(el, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(el, 'Restore the value').click();
    await render(fixture);
    expect(document.activeElement?.id).toBe(`${P}-heading`);
  });

  it('a refused restore moves focus to its message', async () => {
    api.restoreFieldHide.mockRejectedValue(new HttpErrorResponse({ status: 500 }));
    api.listFieldHides.mockResolvedValue({ hides: [makeHide()] });
    const { fixture, el } = await setup();
    button(el, 'Restore').click();
    await render(fixture);
    type(el, `admin-field-hide-${HIDE_ID}-text`, 'The value checks out.');
    await render(fixture);
    button(el, 'Restore the value').click();
    await render(fixture);
    expect(document.activeElement?.id).toBe(`admin-field-hide-${HIDE_ID}-error`);
  });

  it('a refused hide moves focus to its message', async () => {
    api.setFieldHide.mockRejectedValue(new HttpErrorResponse({ status: 500 }));
    const { fixture, el } = await setup();
    button(el, 'Hide a value').click();
    await render(fixture);
    select(el, `${P}-record`, `vendor:${VENDOR_ID}`);
    await render(fixture);
    select(el, `${P}-field`, 'website');
    type(el, `${P}-source`, 'https://example.com/registry');
    type(el, `${P}-reason`, 'Checking a request.');
    await render(fixture);
    button(el, 'Review').click();
    await render(fixture);
    button(el, 'Hide the value').click();
    await render(fixture);
    expect(document.activeElement?.id).toBe(`${P}-form-error`);
  });
});
