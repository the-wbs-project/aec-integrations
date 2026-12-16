/**
 * AECI-1237 — "Field corrections" on `/admin/vendors/:id`: the active-lock list and
 * the "Correct a field" form (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.5).
 *
 * What these pin:
 *   1. The form is a second step: opening it sends nothing.
 *   2. A correction needs a vendor reason; without one nothing is sent.
 *   3. The request names the record, the field, the parsed value, the reason and the
 *      internal note, and the new lock joins the list with an announcement.
 *   4. Lift needs a reason, and drops the lock from the list.
 *   5. A refusal from the API is said in words, not swallowed.
 *   6. AECI-2483: both forms open in the shared dialog, never under the row. A save
 *      closes it and announces once closed; a refusal keeps it open.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminFieldOverride, TaxonomyResponse } from '@aeci/shared';

import { AdminFieldCorrections, fieldCorrectionErrorMessage } from './admin-field-corrections';
import { AdminVendorsApi } from './admin-vendors-api';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
const VENDOR_ID = '00000000-0000-4000-8000-000000000010';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000020';
const SOURCE = 'https://www.example.com/register';
const REASON = 'The number on file reaches a different company.';

const term = (slug: string, name: string, order: number) => ({
  id: `00000000-0000-4000-8000-${String(700 + order).padStart(12, '0')}`,
  slug,
  name,
  description: null,
  display_order: order,
  product_count: 0,
});
const TAXONOMY: TaxonomyResponse = {
  categories: [
    term('bim-authoring', 'BIM Authoring', 1),
    term('estimating', 'Estimating', 2),
    term('project-management', 'Project Management', 3),
  ],
  audiences: [term('architects', 'Architects', 11)],
  phases: [term('design', 'Design', 21)],
  trades: [term('electrical', 'Electrical', 31)],
  total_products: 0,
};

function makeLock(over: Partial<AdminFieldOverride> = {}): AdminFieldOverride {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    entity_type: 'vendor',
    entity_id: VENDOR_ID,
    entity_name: 'Autodesk',
    field: 'phone_number',
    value: '+1 555 0100',
    source_url: SOURCE,
    reason: REASON,
    internal_note: 'Checked the register.',
    vendor_id: VENDOR_ID,
    set_by: '00000000-0000-4000-8000-000000000090',
    set_at: '2026-10-04T00:00:00.000Z',
    lifted_by: null,
    lifted_at: null,
    lift_reason: null,
    ...over,
  };
}

let api: {
  listFieldOverrides: ReturnType<typeof vi.fn>;
  listProducts: ReturnType<typeof vi.fn>;
  listIntegrations: ReturnType<typeof vi.fn>;
  setFieldOverride: ReturnType<typeof vi.fn>;
  liftFieldOverride: ReturnType<typeof vi.fn>;
  getTaxonomy: ReturnType<typeof vi.fn>;
  getDataObjects: ReturnType<typeof vi.fn>;
};

function apiError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
}

beforeEach(() => {
  TestBed.resetTestingModule();
  api = {
    listFieldOverrides: vi.fn(),
    listProducts: vi.fn().mockResolvedValue({
      data: [
        {
          id: PRODUCT_ID,
          name: 'Revit',
          category_slugs: ['bim-authoring', 'estimating'],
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
    setFieldOverride: vi.fn(),
    liftFieldOverride: vi.fn(),
    getTaxonomy: vi.fn().mockResolvedValue(TAXONOMY),
    getDataObjects: vi.fn().mockResolvedValue({
      data_objects: [
        { slug: 'submittals', name: 'Submittals', description: null },
        { slug: 'rfis', name: 'RFIs', description: null },
      ],
    }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: AdminVendorsApi, useValue: api as unknown as AdminVendorsApi },
    ],
  });
});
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

async function create(locks: AdminFieldOverride[] = []) {
  api.listFieldOverrides.mockResolvedValue({ overrides: locks });
  const fixture = TestBed.createComponent(AdminFieldCorrections);
  fixture.componentRef.setInput('vendorId', VENDOR_ID);
  fixture.componentRef.setInput('vendorName', 'Autodesk');
  const announced: string[] = [];
  fixture.componentInstance.announce.subscribe((m) => announced.push(m));
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, el, announced };
}

/** The overlay renders into the CDK container on `document.body`. */
const dialog = () =>
  document.querySelector<HTMLElement>('[data-testid="admin-field-corrections-dialog"]');

/** Ids are unique on the page, and the form lives in the overlay: search the document. */
const byId = (suffix: string) =>
  document.querySelector(`#admin-field-corrections-${VENDOR_ID}-${suffix}`) as
    | HTMLInputElement
    | HTMLSelectElement
    | HTMLTextAreaElement
    | HTMLButtonElement;

function choose(suffix: string, value: string): void {
  const select = byId(suffix) as HTMLSelectElement;
  select.value = value;
  select.dispatchEvent(new Event('change'));
}

function type(suffix: string, value: string): void {
  const input = byId(suffix) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

const liftSubmitButton = (id: string) =>
  document.querySelector<HTMLButtonElement>(`#admin-field-lock-${id}-form button[type="submit"]`)!;

const submitForm = () =>
  dialog()!.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click();

async function openForm(fixture: ComponentFixture<AdminFieldCorrections>, _el?: HTMLElement) {
  const opener = byId('open') as HTMLButtonElement;
  opener.focus();
  opener.click();
  await settle(fixture);
}

async function fillPhone(fixture: ComponentFixture<AdminFieldCorrections>, _el?: HTMLElement) {
  choose('record', `vendor:${VENDOR_ID}`);
  await settle(fixture);
  choose('field', 'phone_number');
  await settle(fixture);
  type('value', '+1 555 0100');
  type('source', SOURCE);
  await settle(fixture);
}

describe('AdminFieldCorrections (AECI-1237)', () => {
  it('lists the active locks with the vendor reason and a Lift action', async () => {
    const { el } = await create([makeLock()]);
    const text = el.textContent ?? '';
    expect(text).toContain('Autodesk');
    expect(text).toContain('Phone number');
    expect(text).toContain('+1 555 0100');
    expect(text).toContain(REASON);
    expect(el.querySelector(`#admin-field-lock-lift-${makeLock().id}`)).not.toBeNull();
  });

  it('says so when nothing is locked', async () => {
    const { el } = await create();
    expect(el.textContent).toContain("No field is locked on this vendor's records.");
  });

  it('opens the form as a second step and offers the company and its products', async () => {
    const { fixture, el } = await create();
    expect(api.setFieldOverride).not.toHaveBeenCalled();
    await openForm(fixture, el);
    const options = Array.from((byId('record') as HTMLSelectElement).options).map((o) =>
      o.textContent?.trim(),
    );
    expect(options).toEqual(['Choose a record', 'Autodesk (company)', 'Revit (product)']);
    expect(api.setFieldOverride).not.toHaveBeenCalled();
  });

  it('offers every product past the first page of 100', async () => {
    const all = Array.from({ length: 230 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`,
      name: `Product ${i}`,
    }));
    api.listProducts.mockImplementation(
      async (_id: string, query: { page: number; perPage: number }) => ({
        data: all.slice((query.page - 1) * query.perPage, query.page * query.perPage),
        page: query.page,
        perPage: query.perPage,
        total: all.length,
      }),
    );
    const { fixture, el } = await create();
    await openForm(fixture, el);
    await settle(fixture);
    const options = Array.from((byId('record') as HTMLSelectElement).options).map((o) => o.value);
    expect(api.listProducts.mock.calls.map((c) => (c[1] as { page: number }).page)).toEqual([
      1, 2, 3,
    ]);
    expect(options.filter((v) => v.startsWith('product:'))).toHaveLength(230);
    expect(options).toContain(`product:${all[229]!.id}`);
  });

  it('leaves mechanism_kind out on a connector-powered integration, as the server does', async () => {
    const endpoint = (n: number, name: string) => ({
      id: `00000000-0000-4000-8000-00000000003${n}`,
      slug: name.toLowerCase(),
      name,
    });
    const row = (id: string, name: string, connectorPowered: boolean) => ({
      id,
      anchor: 'integration',
      name,
      source: endpoint(1, 'Revit'),
      target: endpoint(2, 'Procore'),
      connector: null,
      connector_powered: connectorPowered,
      origin: 'aeci',
      claimed_at: '2026-09-01T00:00:00.000Z',
      retired_at: null,
      retired_by: null,
      pair_path: null,
      updated_at: '2026-09-01T00:00:00.000Z',
    });
    const POWERED = '00000000-0000-4000-8000-000000000041';
    const NATIVE = '00000000-0000-4000-8000-000000000042';
    api.listIntegrations.mockResolvedValue({
      data: [row(POWERED, 'Via Zapier', true), row(NATIVE, 'Native link', false)],
      page: 1,
      perPage: 100,
      total: 2,
    });
    const { fixture, el } = await create();
    await openForm(fixture, el);
    const fieldValues = async (key: string) => {
      choose('record', key);
      await settle(fixture);
      return Array.from((byId('field') as HTMLSelectElement).options).map((o) => o.value);
    };
    const powered = await fieldValues(`integration:${POWERED}`);
    expect(powered).toContain('name');
    expect(powered).not.toContain('mechanism_kind');
    expect(await fieldValues(`integration:${NATIVE}`)).toContain('mechanism_kind');
  });

  it('sends nothing without a reason for the vendor', async () => {
    const { fixture, el } = await create();
    await openForm(fixture, el);
    await fillPhone(fixture, el);
    submitForm();
    await settle(fixture);
    expect(api.setFieldOverride).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toContain('Enter a reason for the vendor.');
    expect(byId('reason').getAttribute('aria-invalid')).toBe('true');
  });

  // AECI-1614: the source is public, so a correction cannot be saved without one.
  it.each(['', 'http://www.example.com/a', 'www.example.com'])(
    'sends nothing and says why with a source of "%s"',
    async (source) => {
      const { fixture, el } = await create();
      await openForm(fixture, el);
      await fillPhone(fixture, el);
      type('source', source);
      type('reason', REASON);
      await settle(fixture);
      submitForm();
      await settle(fixture);
      expect(api.setFieldOverride).not.toHaveBeenCalled();
      expect(dialog()!.textContent).toContain('Enter the source as a full https:// link.');
      const input = byId('source') as HTMLInputElement;
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(input.getAttribute('aria-describedby')).toContain('source-error');
      type('source', SOURCE);
      await settle(fixture);
      expect(input.getAttribute('aria-invalid')).toBeNull();
      expect(dialog()!.textContent).not.toContain('Enter the source as a full https:// link.');
    },
  );

  it('links the source in the lock list, and says so when an older lock has none', async () => {
    const { el } = await create([
      makeLock(),
      makeLock({ id: '00000000-0000-4000-8000-000000000102', source_url: null }),
    ]);
    const links = el.querySelectorAll<HTMLAnchorElement>('[data-testid="lock-source"]');
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe(SOURCE);
    expect(links[0]!.getAttribute('target')).toBe('_blank');
    expect(el.textContent).toContain('No source recorded');
  });

  it('corrects the field, adds the lock to the list and announces it', async () => {
    api.setFieldOverride.mockResolvedValue({ override: makeLock() });
    const { fixture, el, announced } = await create();
    await openForm(fixture, el);
    await fillPhone(fixture, el);
    type('reason', REASON);
    type('note', 'Checked the register.');
    submitForm();
    await settle(fixture);

    expect(api.setFieldOverride).toHaveBeenCalledWith({
      entityType: 'vendor',
      entityId: VENDOR_ID,
      field: 'phone_number',
      value: '+1 555 0100',
      sourceUrl: SOURCE,
      reason: REASON,
      internalNote: 'Checked the register.',
    });
    expect(el.textContent).toContain(REASON);
    // Announced once the dialog has closed, not while it is still open.
    expect(announced).toEqual([]);
    await closeDelay();
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(byId('form')).toBeNull();
    expect(announced[0]).toContain('Field corrected and locked');
    expect(document.activeElement).toBe(byId('open'));
  });

  it('says why when the field is already locked', async () => {
    api.setFieldOverride.mockRejectedValue(apiError(409, 'FIELD_OVERRIDE_ACTIVE'));
    const { fixture, el } = await create();
    await openForm(fixture, el);
    await fillPhone(fixture, el);
    type('reason', REASON);
    submitForm();
    await settle(fixture);
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain('already locked');
  });

  it('lifts a lock with a reason and drops it from the list', async () => {
    api.liftFieldOverride.mockResolvedValue({ override: makeLock({ lifted_at: 'now' }) });
    const lock = makeLock();
    const { fixture, el, announced } = await create([lock]);
    (el.querySelector(`#admin-field-lock-lift-${lock.id}`) as HTMLButtonElement).click();
    await settle(fixture);

    // No reason: nothing sent.
    liftSubmitButton(lock.id).click();
    await settle(fixture);
    expect(api.liftFieldOverride).not.toHaveBeenCalled();

    const reason = document.querySelector(
      `#admin-field-lock-${lock.id}-reason`,
    ) as HTMLTextAreaElement;
    reason.value = 'The vendor sent the registry extract.';
    reason.dispatchEvent(new Event('input'));
    liftSubmitButton(lock.id).click();
    await settle(fixture);

    expect(api.liftFieldOverride).toHaveBeenCalledWith(
      lock.id,
      'The vendor sent the registry extract.',
      '',
    );
    expect(el.textContent).toContain("No field is locked on this vendor's records.");
    await closeDelay();
    await settle(fixture);
    expect(announced[0]).toContain('Lock lifted');
  });
});

describe('AdminFieldCorrections facet locks (AECI-1382)', () => {
  const termBoxes = (_el?: HTMLElement) =>
    Array.from(
      document.querySelectorAll(
        `#admin-field-corrections-${VENDOR_ID}-terms input[type="checkbox"]`,
      ),
    ) as HTMLInputElement[];

  async function chooseCategories(
    fixture: ComponentFixture<AdminFieldCorrections>,
    el: HTMLElement,
  ) {
    await openForm(fixture, el);
    choose('record', `product:${PRODUCT_ID}`);
    await settle(fixture);
    choose('field', 'category_slugs');
    await settle(fixture);
  }

  it('offers the four facets on a product, after the links', async () => {
    const { fixture, el } = await create();
    await openForm(fixture, el);
    choose('record', `product:${PRODUCT_ID}`);
    await settle(fixture);
    const labels = Array.from((byId('field') as HTMLSelectElement).options).map((o) =>
      o.textContent?.trim(),
    );
    expect(labels.slice(-4)).toEqual(['Categories', 'Audiences', 'Phases', 'Trades']);
    // AECI-2353: a product in no family, with no stored list, carries no data list.
    expect(labels).not.toContain('Data it holds');
  });

  it('shows the facet as a terms checklist, pre-ticked from the product', async () => {
    const { fixture, el } = await create();
    await chooseCategories(fixture, el);

    const fieldset = dialog()!.querySelector('form fieldset') as HTMLFieldSetElement;
    expect(fieldset.querySelector('legend')?.textContent?.trim()).toBe('Correct terms');
    // No text input for a facet.
    expect(byId('value')).toBeNull();
    const boxes = termBoxes(el);
    expect(boxes.map((b) => b.closest('label')?.textContent?.trim())).toEqual([
      'BIM Authoring',
      'Estimating',
      'Project Management',
    ]);
    expect(boxes.map((b) => b.checked)).toEqual([true, true, false]);
    expect(dialog()!.textContent).toContain('2 of 10 selected');
    expect(api.getTaxonomy).toHaveBeenCalledTimes(1);
  });

  it('sends the ticked set as an array, sorted', async () => {
    api.setFieldOverride.mockResolvedValue({
      override: makeLock({
        entity_type: 'product',
        entity_id: PRODUCT_ID,
        entity_name: 'Revit',
        field: 'category_slugs',
        value: ['bim-authoring', 'project-management'],
      }),
    });
    const { fixture, el } = await create();
    await chooseCategories(fixture, el);
    const [, estimating, pm] = termBoxes(el);
    estimating!.click();
    pm!.click();
    await settle(fixture);
    expect(dialog()!.textContent).toContain('2 of 10 selected');
    type('source', SOURCE);
    type('reason', REASON);
    submitForm();
    await settle(fixture);

    expect(api.setFieldOverride).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'product',
        entityId: PRODUCT_ID,
        field: 'category_slugs',
        value: ['bim-authoring', 'project-management'],
      }),
    );
    // The new lock names its terms.
    expect(el.textContent).toContain('BIM Authoring, Project Management');
  });

  it('pre-ticks the corrected set when the form opens again on the same page', async () => {
    api.setFieldOverride.mockResolvedValue({
      override: makeLock({
        entity_type: 'product',
        entity_id: PRODUCT_ID,
        entity_name: 'Revit',
        field: 'category_slugs',
        value: ['project-management'],
      }),
    });
    const { fixture, el } = await create();
    await chooseCategories(fixture, el);
    const [bim, estimating, pm] = termBoxes(el);
    bim!.click();
    estimating!.click();
    pm!.click();
    await settle(fixture);
    type('source', SOURCE);
    type('reason', REASON);
    submitForm();
    await settle(fixture);

    // Reopen without a page load (as after a lift): the set is AECi's, not the one
    // the products list returned before the correction.
    await closeDelay();
    await settle(fixture);
    await chooseCategories(fixture, el);
    expect(termBoxes(el).map((b) => b.checked)).toEqual([false, false, true]);
    expect(api.listProducts).toHaveBeenCalledTimes(1);
  });

  it('sends an empty array when every term is unticked', async () => {
    api.setFieldOverride.mockResolvedValue({ override: makeLock() });
    const { fixture, el } = await create();
    await chooseCategories(fixture, el);
    for (const box of termBoxes(el).filter((b) => b.checked)) box.click();
    await settle(fixture);
    type('source', SOURCE);
    type('reason', REASON);
    submitForm();
    await settle(fixture);
    expect(api.setFieldOverride).toHaveBeenCalledWith(expect.objectContaining({ value: [] }));
  });

  it('stops offering new ticks at the 10-term cap', async () => {
    const many = Array.from({ length: 11 }, (_, i) => term(`c-${i}`, `Category ${i}`, 100 + i));
    api.getTaxonomy.mockResolvedValue({ ...TAXONOMY, categories: many });
    api.listProducts.mockResolvedValue({
      data: [
        {
          id: PRODUCT_ID,
          name: 'Revit',
          category_slugs: many.slice(0, 10).map((t) => t.slug),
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
    });
    const { fixture, el } = await create();
    await chooseCategories(fixture, el);
    const boxes = termBoxes(el);
    expect(dialog()!.textContent).toContain('10 of 10 selected');
    expect(boxes[10]!.disabled).toBe(true);
    expect(boxes[0]!.disabled).toBe(false);
  });

  it('names a locked set in the list, and says "No terms" for an empty one', async () => {
    const { el } = await create([
      makeLock({
        id: '00000000-0000-4000-8000-000000000201',
        entity_type: 'product',
        entity_name: 'Revit',
        field: 'category_slugs',
        value: ['estimating', 'bim-authoring'],
      }),
      makeLock({
        id: '00000000-0000-4000-8000-000000000202',
        entity_type: 'product',
        entity_name: 'Revit',
        field: 'trade_slugs',
        value: [],
      }),
    ]);
    const text = el.textContent ?? '';
    expect(text).toContain('Categories');
    expect(text).toContain('Estimating, BIM Authoring');
    expect(text).toContain('Trades');
    expect(text).toContain('No terms');
    expect(api.getTaxonomy).toHaveBeenCalledTimes(1);
  });
});

describe('fieldCorrectionErrorMessage', () => {
  it('names each refusal', () => {
    expect(fieldCorrectionErrorMessage(apiError(409, 'FIELD_OVERRIDE_NOT_VENDOR_HELD'))).toContain(
      'review app',
    );
    expect(fieldCorrectionErrorMessage(apiError(409, 'FIELD_OVERRIDE_LIFTED'))).toContain(
      'already lifted',
    );
    expect(fieldCorrectionErrorMessage(new Error('boom'))).toContain('Try again');
    expect(
      fieldCorrectionErrorMessage(
        new HttpErrorResponse({
          status: 400,
          error: { error: { code: 'VALIDATION_FAILED', message: 'x', field: 'field' } },
        }),
      ),
    ).toContain('cannot be corrected on this record');
    expect(fieldCorrectionErrorMessage(apiError(400, 'VALIDATION_FAILED'))).toContain(
      'Check the field, the value, the source and the reason',
    );
  });
});

describe('AdminFieldCorrections dialog and focus (AECI-2112, AECI-2483)', () => {
  const escape = (target: EventTarget) =>
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  const liftReason = (id: string, value: string) => {
    const reason = document.querySelector(`#admin-field-lock-${id}-reason`) as HTMLTextAreaElement;
    reason.value = value;
    reason.dispatchEvent(new Event('input'));
  };
  async function openLift(fixture: ComponentFixture<unknown>, el: HTMLElement, id: string) {
    const opener = el.querySelector(`#admin-field-lock-lift-${id}`) as HTMLButtonElement;
    opener.focus();
    opener.click();
    await settle(fixture);
  }
  async function closed(fixture: ComponentFixture<unknown>) {
    await closeDelay();
    await settle(fixture);
  }

  it('"Correct a field" opens a wide dialog on its title, with nothing inline', async () => {
    const { fixture, el } = await create([makeLock()]);
    expect(byId('open').getAttribute('aria-haspopup')).toBe('dialog');
    await openForm(fixture, el);
    const d = dialog()!;
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Correct a field');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.className).toContain('40rem');
    expect(d.querySelector(`#admin-field-corrections-${VENDOR_ID}-record`)).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
  });

  it('Lift opens a dialog on its title naming the lock, and nothing under the row', async () => {
    const lock = makeLock();
    const { fixture, el } = await create([lock]);
    const opener = el.querySelector(`#admin-field-lock-lift-${lock.id}`)!;
    expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
    await openLift(fixture, el, lock.id);
    const d = dialog()!;
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Lift this lock?');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.textContent).toContain('Autodesk');
    expect(d.textContent).toContain('Phone number: +1 555 0100');
    expect(el.querySelector('form')).toBeNull();
    expect(el.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('Escape closes the correction dialog and returns focus to "Correct a field"', async () => {
    const { fixture, el, announced } = await create();
    await openForm(fixture, el);
    escape(byId('record'));
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(byId('open'));
    expect(announced).toEqual([]);
  });

  it('Cancel closes a lift dialog and returns focus to its Lift button', async () => {
    const lock = makeLock();
    const { fixture, el } = await create([lock]);
    await openLift(fixture, el, lock.id);
    [...dialog()!.querySelectorAll('button')]
      .find((b) => b.textContent?.trim() === 'Cancel')!
      .click();
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`admin-field-lock-lift-${lock.id}`);
  });

  it('cannot be dismissed while a lift is in flight', async () => {
    let resolve!: (v: unknown) => void;
    api.liftFieldOverride.mockReturnValue(new Promise((r) => (resolve = r)));
    const lock = makeLock();
    const { fixture, el } = await create([lock]);
    await openLift(fixture, el, lock.id);
    liftReason(lock.id, 'The vendor sent the registry extract.');
    liftSubmitButton(lock.id).click();
    await settle(fixture);
    escape(document.querySelector(`#admin-field-lock-${lock.id}-reason`)!);
    const cancel = [...dialog()!.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Cancel',
    )!;
    expect(cancel.disabled).toBe(true);
    await closed(fixture);
    expect(dialog()).not.toBeNull();
    resolve({ override: makeLock({ lifted_at: 'now' }) });
    await settle(fixture);
    await closed(fixture);
  });

  it('after a lift, focus goes to the Lift button of the row that took its place', async () => {
    api.liftFieldOverride.mockResolvedValue({ override: makeLock({ lifted_at: 'now' }) });
    const first = makeLock();
    const second = makeLock({ id: '00000000-0000-4000-8000-000000000102', field: 'website' });
    const { fixture, el } = await create([first, second]);
    await openLift(fixture, el, first.id);
    liftReason(first.id, 'The vendor sent the registry extract.');
    liftSubmitButton(first.id).click();
    await settle(fixture);
    await closed(fixture);
    expect(document.activeElement?.id).toBe(`admin-field-lock-lift-${second.id}`);
  });

  it('after the last lift, focus goes to the section intro', async () => {
    api.liftFieldOverride.mockResolvedValue({ override: makeLock({ lifted_at: 'now' }) });
    const lock = makeLock();
    const { fixture, el } = await create([lock]);
    await openLift(fixture, el, lock.id);
    liftReason(lock.id, 'The vendor sent the registry extract.');
    liftSubmitButton(lock.id).click();
    await settle(fixture);
    await closed(fixture);
    expect(document.activeElement?.id).toBe(`admin-field-corrections-${VENDOR_ID}-heading`);
  });

  it('a refused lift keeps the dialog open and moves focus to its message', async () => {
    api.liftFieldOverride.mockRejectedValue(apiError(500, 'INTERNAL'));
    const lock = makeLock();
    const { fixture, el, announced } = await create([lock]);
    await openLift(fixture, el, lock.id);
    liftReason(lock.id, 'The vendor sent the registry extract.');
    liftSubmitButton(lock.id).click();
    await settle(fixture);
    await closed(fixture);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe(`admin-field-lock-${lock.id}-error`);
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(announced).toEqual([]);
  });

  it('a lift that lost the race closes, says so and reloads the list', async () => {
    api.liftFieldOverride.mockRejectedValue(apiError(409, 'FIELD_OVERRIDE_LIFTED'));
    const lock = makeLock();
    const { fixture, el, announced } = await create([lock]);
    api.listFieldOverrides.mockResolvedValue({ overrides: [] });
    await openLift(fixture, el, lock.id);
    liftReason(lock.id, 'The vendor sent the registry extract.');
    liftSubmitButton(lock.id).click();
    await settle(fixture);
    await closed(fixture);
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(announced).toEqual(['This lock was already lifted. The list has been reloaded.']);
    expect(api.listFieldOverrides).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain("No field is locked on this vendor's records.");
    expect(document.activeElement?.id).toBe(`admin-field-corrections-${VENDOR_ID}-heading`);
  });

  it('a refused correction keeps the dialog open and moves focus to its message', async () => {
    api.setFieldOverride.mockRejectedValue(apiError(409, 'FIELD_OVERRIDE_ACTIVE'));
    const { fixture, el } = await create();
    await openForm(fixture, el);
    await fillPhone(fixture, el);
    type('reason', REASON);
    submitForm();
    await settle(fixture);
    await closed(fixture);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe(`admin-field-corrections-${VENDOR_ID}-form-error`);
  });
});

describe('AdminFieldCorrections data list locks (AECI-2353)', () => {
  const termBoxes = (_el?: HTMLElement) =>
    Array.from(
      document.querySelectorAll(
        `#admin-field-corrections-${VENDOR_ID}-terms input[type="checkbox"]`,
      ),
    ) as HTMLInputElement[];

  beforeEach(() => {
    api.listProducts.mockResolvedValue({
      data: [
        {
          id: PRODUCT_ID,
          name: 'Revit',
          category_slugs: [],
          audience_slugs: [],
          phase_slugs: [],
          trade_slugs: [],
          data_object_slugs: ['rfis'],
          in_product_family: true,
        },
      ],
      page: 1,
      perPage: 100,
      total: 1,
    });
  });

  async function chooseDataList(fixture: ComponentFixture<AdminFieldCorrections>, el: HTMLElement) {
    await openForm(fixture, el);
    choose('record', `product:${PRODUCT_ID}`);
    await settle(fixture);
    choose('field', 'data_object_slugs');
    await settle(fixture);
  }

  it('offers "Data it holds" on a module or a platform, last', async () => {
    const { fixture, el } = await create();
    await openForm(fixture, el);
    choose('record', `product:${PRODUCT_ID}`);
    await settle(fixture);
    const labels = Array.from((byId('field') as HTMLSelectElement).options).map((o) =>
      o.textContent?.trim(),
    );
    expect(labels.at(-1)).toBe('Data it holds');
  });

  it('lists the data vocabulary A to Z, pre-ticked from the stored list, with its own cap', async () => {
    const { fixture, el } = await create();
    await chooseDataList(fixture, el);
    const boxes = termBoxes(el);
    expect(boxes.map((b) => b.closest('label')?.textContent?.trim())).toEqual([
      'RFIs',
      'Submittals',
    ]);
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    expect(dialog()!.textContent).toContain('1 of 33 selected');
    expect(api.getDataObjects).toHaveBeenCalledTimes(1);
  });

  it('sends the ticked list', async () => {
    api.setFieldOverride.mockResolvedValue({
      override: makeLock({
        entity_type: 'product',
        entity_id: PRODUCT_ID,
        entity_name: 'Revit',
        field: 'data_object_slugs',
        value: ['rfis', 'submittals'],
      }),
    });
    const { fixture, el } = await create();
    await chooseDataList(fixture, el);
    termBoxes(el)[1]!.click();
    await settle(fixture);
    type('source', SOURCE);
    type('reason', REASON);
    submitForm();
    await settle(fixture);
    expect(api.setFieldOverride).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'data_object_slugs', value: ['rfis', 'submittals'] }),
    );
    // The new lock names its data.
    expect(el.textContent).toContain('RFIs, Submittals');
  });
});
