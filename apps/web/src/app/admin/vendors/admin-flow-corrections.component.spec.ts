/**
 * AECI-2139 — "Data flows" in Field corrections on `/admin/vendors/:id`: the live
 * corrections and the "Correct a data flow" form (`STAGE_2_ATTESTATIONS_SPEC.md` §14.10).
 *
 * What these pin:
 *   1. The form offers only claimed connector-powered rows, and only public, uncorrected
 *      flows. A row the API would refuse says why before anything is sent.
 *   2. A correction needs an https source and an owner reason. A redirect needs a
 *      direction, and never offers the flow's own.
 *   3. The request names the flow, the action, the direction, the source, the reason and
 *      the note, and the new correction joins the list with an announcement.
 *   4. Lift needs a reason, and drops the correction from the list.
 *   5. A refusal from the API is said in words.
 *   6. AECI-2483: both forms open in the shared dialog, never under the row. A save
 *      closes it and announces once closed; a refusal keeps it open.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminFlowCorrection, AdminFlowsResponse } from '@aeci/shared';

import { AdminFlowCorrections, flowCorrectionErrorMessage } from './admin-flow-corrections';
import { AdminVendorsApi } from './admin-vendors-api';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
const VENDOR_ID = '00000000-0000-4000-8000-000000000003';
const PAIR = '00000000-0000-4000-8000-000000000030';
const CLAIM_RFIS = '00000000-0000-4000-8000-000000000060';
const CLAIM_INVOICES = '00000000-0000-4000-8000-000000000061';
const SOURCE = 'https://rivets.example/docs';
const REASON = 'The Sync Service page lists no RFI sync.';

const endpoint = (id: string, name: string) => ({ id, name, slug: name.toLowerCase() });
const ROW = {
  id: PAIR,
  anchor: 'evidenced_pair' as const,
  name: 'Procore and Acumatica',
  source: endpoint('00000000-0000-4000-8000-000000000010', 'Procore'),
  target: endpoint('00000000-0000-4000-8000-000000000011', 'Acumatica'),
  connector: endpoint('00000000-0000-4000-8000-000000000013', 'Rivets Sync'),
  connector_powered: true,
  origin: 'aeci' as const,
  claimed_at: '2026-09-01T00:00:00.000Z',
  retired_at: null,
  retired_by: null,
  pair_path: null,
  updated_at: '2026-09-01T00:00:00.000Z',
};
const UNCLAIMED_ROW = { ...ROW, id: '00000000-0000-4000-8000-000000000031', claimed_at: null };

function makeCorrection(over: Partial<AdminFlowCorrection> = {}): AdminFlowCorrection {
  return {
    id: '00000000-0000-4000-8000-000000000500',
    claim_id: CLAIM_RFIS,
    replacement_claim_id: null,
    anchor_id: PAIR,
    anchor: 'evidenced_pair',
    integration_name: 'Procore and Acumatica',
    data_object_slug: 'rfis',
    data_object_name: 'RFIs',
    direction: 'a_to_b',
    replacement_direction: null,
    source_url: SOURCE,
    reason: REASON,
    internal_note: null,
    created_by: '00000000-0000-4000-8000-000000000090',
    created_at: '2026-11-26T00:00:00.000Z',
    retracted_at: null,
    retracted_by: null,
    retracted_reason: null,
    ...over,
  };
}

const FLOWS: AdminFlowsResponse = {
  anchor_id: PAIR,
  anchor: 'evidenced_pair',
  name: 'Procore and Acumatica',
  product_a: { id: ROW.source.id, name: 'Procore' },
  product_b: { id: ROW.target.id, name: 'Acumatica' },
  blocked: null,
  flows: [
    {
      claim_id: CLAIM_RFIS,
      data_object_slug: 'rfis',
      data_object_name: 'RFIs',
      direction: 'a_to_b',
      origin: 'aeci',
      public: true,
      agreement: 'unverified',
      owner_answer: null,
      correction: null,
    },
    {
      claim_id: CLAIM_INVOICES,
      data_object_slug: 'invoices',
      data_object_name: 'Invoices',
      direction: 'both',
      origin: 'aeci',
      public: false,
      agreement: 'unverified',
      owner_answer: 'no',
      correction: null,
    },
  ],
};

let api: Record<string, ReturnType<typeof vi.fn>>;

function apiError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
}

beforeEach(() => {
  TestBed.resetTestingModule();
  api = {
    listFlowCorrections: vi.fn().mockResolvedValue({ corrections: [] }),
    listIntegrations: vi
      .fn()
      .mockResolvedValue({ data: [ROW, UNCLAIMED_ROW], page: 1, perPage: 100, total: 2 }),
    listFlows: vi.fn().mockResolvedValue(FLOWS),
    correctFlow: vi.fn().mockResolvedValue({ correction: makeCorrection() }),
    liftFlowCorrection: vi.fn().mockResolvedValue({ correction: makeCorrection() }),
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
  window.history.replaceState(null, '', window.location.pathname);
});

async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    fixture.detectChanges();
    await flush();
  }
}

async function create(corrections: AdminFlowCorrection[] = []) {
  api['listFlowCorrections']!.mockResolvedValue({ corrections });
  const fixture = TestBed.createComponent(AdminFlowCorrections);
  fixture.componentRef.setInput('vendorId', VENDOR_ID);
  const announced: string[] = [];
  fixture.componentInstance.announce.subscribe((m) => announced.push(m));
  document.body.appendChild(fixture.nativeElement as HTMLElement);
  await settle(fixture);
  return { fixture, el: fixture.nativeElement as HTMLElement, announced };
}

/** The overlay renders into the CDK container on `document.body`. */
const dialog = () =>
  document.querySelector<HTMLElement>('[data-testid="admin-flow-corrections-dialog"]');
/** Ids are unique on the page, and the form lives in the overlay: search the document. */
const byId = (_el: HTMLElement, part: string) =>
  document.querySelector<HTMLInputElement & HTMLSelectElement & HTMLTextAreaElement>(
    `#admin-flow-corrections-${VENDOR_ID}-${part}`,
  )!;
const button = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
const choose = (node: HTMLSelectElement, value: string) => {
  node.value = value;
  node.dispatchEvent(new Event('change'));
};
const type = (node: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  node.value = value;
  node.dispatchEvent(new Event('input'));
};

const closed = async (fixture: ComponentFixture<unknown>) => {
  await closeDelay();
  await settle(fixture);
};

async function openOnRow(fixture: ComponentFixture<unknown>, el: HTMLElement): Promise<void> {
  const opener = button(el, 'Correct a data flow');
  opener.focus();
  opener.click();
  await settle(fixture);
  choose(byId(el, 'record'), `evidenced_pair:${PAIR}`);
  await settle(fixture);
}

describe('AdminFlowCorrections', () => {
  it('lists nothing to send until the form is used, and offers only claimed delivered rows', async () => {
    const { fixture, el } = await create();
    expect(el.textContent).toContain('No data flow is corrected on this vendor');
    button(el, 'Correct a data flow').click();
    await settle(fixture);
    const options = [...byId(el, 'record').querySelectorAll('option')].map((o) => o.value);
    expect(options).toEqual(['', `evidenced_pair:${PAIR}`]);
    expect(api['correctFlow']).not.toHaveBeenCalled();
  });

  it('offers only the public flows of the row, and no direction equal to the flow’s own', async () => {
    const { fixture, el } = await create();
    await openOnRow(fixture, el);
    expect(api['listFlows']).toHaveBeenCalledWith('evidenced_pair', PAIR);
    const flows = [...byId(el, 'flow').querySelectorAll('option')].map((o) =>
      o.textContent?.trim(),
    );
    expect(flows).toEqual(['Choose a data flow', 'RFIs, Procore to Acumatica']);
    choose(byId(el, 'flow'), CLAIM_RFIS);
    await settle(fixture);
    dialog()!.querySelector<HTMLInputElement>('input[value="redirect"]')!.click();
    await settle(fixture);
    const directions = [...byId(el, 'direction').querySelectorAll('option')].map((o) => o.value);
    expect(directions).toEqual(['', 'b_to_a', 'both']);
  });

  it('says why a row cannot be corrected here', async () => {
    api['listFlows']!.mockResolvedValue({ ...FLOWS, blocked: 'not_sync_service', flows: [] });
    const { fixture, el } = await create();
    await openOnRow(fixture, el);
    expect(
      dialog()!.querySelector('[data-testid="flow-correction-blocked"]')?.textContent,
    ).toContain('No Sync Service delivers this integration');
  });

  it('needs a source and a reason, then sends the correction and lists it', async () => {
    const { fixture, el, announced } = await create();
    await openOnRow(fixture, el);
    choose(byId(el, 'flow'), CLAIM_RFIS);
    await settle(fixture);
    button(dialog()!, 'Correct the data flow').click();
    await settle(fixture);
    expect(dialog()!.textContent).toContain('Enter the source as a full https:// link.');
    type(byId(el, 'source'), 'http://rivets.example/docs');
    button(dialog()!, 'Correct the data flow').click();
    await settle(fixture);
    expect(api['correctFlow']).not.toHaveBeenCalled();
    type(byId(el, 'source'), SOURCE);
    button(dialog()!, 'Correct the data flow').click();
    await settle(fixture);
    expect(dialog()!.textContent).toContain('Enter a reason for the owner.');
    type(byId(el, 'reason'), REASON);
    type(byId(el, 'note'), 'Checked today.');
    button(dialog()!, 'Correct the data flow').click();
    await settle(fixture);
    expect(api['correctFlow']).toHaveBeenCalledWith(CLAIM_RFIS, {
      action: 'remove',
      sourceUrl: SOURCE,
      reason: REASON,
      internalNote: 'Checked today.',
    });
    // Announced once the dialog has closed, not while it is still open.
    expect(announced).toEqual([]);
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(byId(el, 'open'));
    expect(announced).toEqual([
      'Data flow removed. The rest of the integration stays listed, and the owner was told, with your reason.',
    ]);
    expect(el.querySelector('[data-testid="flow-correction-source"]')?.getAttribute('href')).toBe(
      SOURCE,
    );
  });

  it('a redirect needs a direction and sends it', async () => {
    const { fixture, el } = await create();
    await openOnRow(fixture, el);
    choose(byId(el, 'flow'), CLAIM_RFIS);
    await settle(fixture);
    dialog()!.querySelector<HTMLInputElement>('input[value="redirect"]')!.click();
    await settle(fixture);
    type(byId(el, 'source'), SOURCE);
    type(byId(el, 'reason'), REASON);
    button(dialog()!, 'Correct the data flow').click();
    await settle(fixture);
    expect(dialog()!.textContent).toContain('Choose the direction the data really moves.');
    expect(api['correctFlow']).not.toHaveBeenCalled();
    choose(byId(el, 'direction'), 'b_to_a');
    button(dialog()!, 'Correct the data flow').click();
    await settle(fixture);
    expect(api['correctFlow']).toHaveBeenCalledWith(
      CLAIM_RFIS,
      expect.objectContaining({ action: 'redirect', direction: 'b_to_a' }),
    );
  });

  it('says a refusal in words', async () => {
    api['correctFlow']!.mockRejectedValue(apiError(409, 'FLOW_DIRECTION_REMOVED_BY_OWNER'));
    const { fixture, el } = await create();
    await openOnRow(fixture, el);
    choose(byId(el, 'flow'), CLAIM_RFIS);
    type(byId(el, 'source'), SOURCE);
    type(byId(el, 'reason'), REASON);
    await settle(fixture);
    button(dialog()!, 'Correct the data flow').click();
    await settle(fixture);
    expect(byId(el, 'form-error').textContent).toContain(
      'The owner removed the flow in that direction.',
    );
    await closed(fixture);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe(`admin-flow-corrections-${VENDOR_ID}-form-error`);
    expect(flowCorrectionErrorMessage(apiError(409, 'FLOW_ALREADY_CORRECTED'))).toContain(
      'already corrected',
    );
  });

  it('lifts a correction with a reason and drops it from the list', async () => {
    const correction = makeCorrection({ replacement_direction: 'b_to_a' });
    const { fixture, el, announced } = await create([correction]);
    expect(el.textContent).toContain('RFIs, A to B');
    expect(el.textContent).toContain('Moved to B to A');
    const opener = button(el, 'Lift');
    opener.focus();
    opener.click();
    await settle(fixture);
    button(dialog()!, 'Lift the correction').click();
    await settle(fixture);
    expect(api['liftFlowCorrection']).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toContain('Enter a reason for the owner.');
    type(
      document.querySelector<HTMLTextAreaElement>(
        `#admin-flow-correction-${correction.id}-reason`,
      )!,
      'Wrong page.',
    );
    button(dialog()!, 'Lift the correction').click();
    await settle(fixture);
    expect(api['liftFlowCorrection']).toHaveBeenCalledWith(correction.id, 'Wrong page.');
    expect(announced).toEqual([]);
    await closed(fixture);
    expect(dialog()).toBeNull();
    // The row is gone and none is left: focus goes to the section intro.
    expect(document.activeElement?.id).toBe(`admin-flow-corrections-${VENDOR_ID}-heading`);
    expect(announced).toEqual([
      'Correction lifted. The owner maintains the data flow again and was told why.',
    ]);
    expect(el.textContent).toContain('No data flow is corrected on this vendor');
  });
});

describe('AdminFlowCorrections dialog (AECI-2483)', () => {
  const escape = (target: EventTarget) =>
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  const liftReason = (id: string) =>
    document.querySelector<HTMLTextAreaElement>(`#admin-flow-correction-${id}-reason`)!;
  async function openLift(fixture: ComponentFixture<unknown>, el: HTMLElement) {
    const opener = button(el, 'Lift');
    opener.focus();
    opener.click();
    await settle(fixture);
  }

  it('"Correct a data flow" opens a wide dialog on its title, with nothing inline', async () => {
    const { fixture, el } = await create([makeCorrection()]);
    expect(button(el, 'Correct a data flow').getAttribute('aria-haspopup')).toBe('dialog');
    await openOnRow(fixture, el);
    const d = dialog()!;
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Correct a data flow');
    expect(d.className).toContain('40rem');
    expect(d.querySelector(`#admin-flow-corrections-${VENDOR_ID}-flow`)).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
  });

  it('opens on its title', async () => {
    const { fixture, el } = await create();
    button(el, 'Correct a data flow').click();
    await settle(fixture);
    expect(document.activeElement).toBe(dialog()!.querySelector('h2'));
  });

  it('Lift opens a dialog on its title naming the correction, and nothing under the row', async () => {
    const correction = makeCorrection();
    const { fixture, el } = await create([correction]);
    expect(button(el, 'Lift').getAttribute('aria-haspopup')).toBe('dialog');
    await openLift(fixture, el);
    const d = dialog()!;
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Lift this correction?');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.textContent).toContain('Procore and Acumatica');
    expect(d.textContent).toContain('RFIs, A to B. Removed');
    expect(el.querySelector('form')).toBeNull();
    expect(el.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('Escape closes the correction dialog and returns focus to its opener', async () => {
    const { fixture, el, announced } = await create();
    await openOnRow(fixture, el);
    escape(byId(el, 'record'));
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(byId(el, 'open'));
    expect(announced).toEqual([]);
  });

  it('Cancel closes a lift dialog and returns focus to its Lift button', async () => {
    const correction = makeCorrection();
    const { fixture, el } = await create([correction]);
    await openLift(fixture, el);
    button(dialog()!, 'Cancel').click();
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`admin-flow-correction-lift-${correction.id}`);
  });

  it('cannot be dismissed while a lift is in flight', async () => {
    let resolve!: (v: unknown) => void;
    api['liftFlowCorrection']!.mockReturnValue(new Promise((r) => (resolve = r)));
    const correction = makeCorrection();
    const { fixture, el } = await create([correction]);
    await openLift(fixture, el);
    type(liftReason(correction.id), 'Wrong page.');
    button(dialog()!, 'Lift the correction').click();
    await settle(fixture);
    escape(liftReason(correction.id));
    expect(button(dialog()!, 'Cancel').disabled).toBe(true);
    await closed(fixture);
    expect(dialog()).not.toBeNull();
    resolve({ correction });
    await settle(fixture);
    await closed(fixture);
  });

  it('after a lift, focus goes to the Lift button of the row that took its place', async () => {
    const first = makeCorrection();
    const second = makeCorrection({ id: '00000000-0000-4000-8000-000000000501' });
    const { fixture, el } = await create([first, second]);
    await openLift(fixture, el);
    type(liftReason(first.id), 'Wrong page.');
    button(dialog()!, 'Lift the correction').click();
    await settle(fixture);
    await closed(fixture);
    expect(document.activeElement?.id).toBe(`admin-flow-correction-lift-${second.id}`);
  });

  it('a refused lift keeps the dialog open and moves focus to its message', async () => {
    api['liftFlowCorrection']!.mockRejectedValue(apiError(500, 'INTERNAL'));
    const correction = makeCorrection();
    const { fixture, el, announced } = await create([correction]);
    await openLift(fixture, el);
    type(liftReason(correction.id), 'Wrong page.');
    button(dialog()!, 'Lift the correction').click();
    await settle(fixture);
    await closed(fixture);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe(`admin-flow-correction-${correction.id}-error`);
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(announced).toEqual([]);
  });

  it('a lift that lost the race closes, says so and reloads the list', async () => {
    api['liftFlowCorrection']!.mockRejectedValue(apiError(409, 'FLOW_CORRECTION_LIFTED'));
    const correction = makeCorrection();
    const { fixture, el, announced } = await create([correction]);
    api['listFlowCorrections']!.mockResolvedValue({ corrections: [] });
    await openLift(fixture, el);
    type(liftReason(correction.id), 'Wrong page.');
    button(dialog()!, 'Lift the correction').click();
    await settle(fixture);
    await closed(fixture);
    await settle(fixture);
    expect(dialog()).toBeNull();
    expect(announced).toEqual(['This correction was already lifted. The list has been reloaded.']);
    expect(api['listFlowCorrections']).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('No data flow is corrected on this vendor');
    expect(document.activeElement?.id).toBe(`admin-flow-corrections-${VENDOR_ID}-heading`);
  });

  it('the /admin/contests deep link opens the dialog on the reported row and flow', async () => {
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}?flowRow=${PAIR}&flowAnchor=evidenced_pair&flowClaim=${CLAIM_RFIS}`,
    );
    const { fixture } = await create();
    await settle(fixture);
    const d = dialog()!;
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Correct a data flow');
    expect(d.contains(byId(d, 'record'))).toBe(true);
    expect(byId(d, 'record').value).toBe(`evidenced_pair:${PAIR}`);
    expect(byId(d, 'flow').value).toBe(CLAIM_RFIS);
  });
});
