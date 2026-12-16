/**
 * AECI-2192 (ruling 66) — the Sync Service's view of a removal, and its objection, in
 * Messages (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.6, §11e.2b).
 *
 * What these pin:
 *   1. A removed pair shows who removed it, the fixed reason's label and when, as the
 *      vendor's statement ("{vendor} gave this reason"). An older removal shows its own
 *      words "in its own words". A stored code outside the list reads as a generic line.
 *   2. "Object to this removal" opens a title-first dialog (AECI-2247, the Detached-Form
 *      Rule) with exactly the three grounds.
 *   3. The form refuses no ground, no explanation, and "plainly false" with no https link.
 *   4. A valid objection sends one call with the ground, the explanation and the link.
 *   5. An open objection hides the action and shows its state. A decided one shows the note.
 *   6. The dialog closes on success, announces once closed, then re-reads the lists. It
 *      cannot be dismissed while it sends. A refusal that means the row moved closes it
 *      and says why. Any other refusal keeps the draft.
 *   7. Cancel and Escape close it without sending.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SyncServicePairVeto, VetoObjection } from '@aeci/shared';

import { VendorApi } from '../vendor-api';
import { VendorPortalAnnouncer } from '../vendor-announcer';

import { expectTitleFirstDialog } from '../../core/testing/title-first-dialog.harness';

import { VendorPairRightsList } from './vendor-pair-rights-list';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
const product = (id: string, name: string) => ({ id, name, slug: name.toLowerCase() });

const VETO: SyncServicePairVeto = {
  id: '00000000-0000-4000-8000-000000000101',
  pair: {
    integration_id: '00000000-0000-4000-8000-000000000030',
    anchor: 'evidenced_pair',
    name: 'Procore and Acumatica (Rivets Sync)',
    connector: product('00000000-0000-4000-8000-000000000020', 'Rivets Sync'),
    product_a: product('00000000-0000-4000-8000-000000000010', 'Procore'),
    product_b: product('00000000-0000-4000-8000-000000000011', 'Acumatica'),
  },
  vendor_id: '00000000-0000-4000-8000-000000000002',
  vendor_name: 'Procore Inc',
  reason_code: 'not_supported',
  reason: 'We do not support this integration',
  filed_at: '2026-11-21T09:30:00.000Z',
  in_force: true,
  ended_at: null,
  ended_how: null,
  end_reason: null,
  end_note: null,
  objection: null,
  other_vetoes_in_force: 0,
  updated_at: '2026-11-21T09:30:00.000Z',
};

const OBJECTION: VetoObjection = {
  id: '00000000-0000-4000-8000-000000000201',
  ground: 'wrong_product',
  explanation: 'Our sync connects Procore to Sage.',
  source_url: null,
  vendor_name: 'Rivets',
  status: 'open',
  decision_note: null,
  decided_at: null,
  created_at: '2026-11-22T09:30:00.000Z',
};

let api: Record<string, ReturnType<typeof vi.fn>>;
let announced: string[];

function provide(received: SyncServicePairVeto[]): void {
  api = {
    listVetoes: vi.fn().mockResolvedValue({ filed: [], received }),
    listPairContests: vi.fn().mockResolvedValue({ submitted: [], received: [] }),
    fileVetoObjection: vi.fn().mockResolvedValue({ objection: OBJECTION }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: VendorApi, useValue: api as unknown as VendorApi },
      { provide: VendorPortalAnnouncer, useValue: { announce: (t: string) => announced.push(t) } },
    ],
  });
}

beforeEach(() => {
  TestBed.resetTestingModule();
  announced = [];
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

async function mount(received: SyncServicePairVeto[] = [VETO]) {
  provide(received);
  const fixture = TestBed.createComponent(VendorPairRightsList);
  await settle(fixture);
  return fixture;
}

const el = (f: ComponentFixture<unknown>) => f.nativeElement as HTMLElement;
const text = (f: ComponentFixture<unknown>) => el(f).textContent?.replace(/\s+/g, ' ') ?? '';
const buttonByText = (f: ComponentFixture<unknown>, label: string) =>
  [...el(f).querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
const type = (node: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  node.value = value;
  node.dispatchEvent(new Event('input'));
};
/** The open dialog, which the CDK renders in its overlay outside the component. */
const dialog = () => document.querySelector<HTMLElement>('.cdk-overlay-container .aec-dialog');
const inDialog = (label: string) =>
  [...dialog()!.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
const alertText = () => dialog()?.querySelector('form [role="alert"]')?.textContent ?? '';
const escape = () =>
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
/** BrnDialog closes after its default 100 ms `closeDelay`. */
async function afterClose(fixture: ComponentFixture<unknown>): Promise<void> {
  await settle(fixture);
  await new Promise((resolve) => setTimeout(resolve, 150));
  await settle(fixture);
}
async function openObjection(fixture: ComponentFixture<unknown>): Promise<HTMLElement> {
  buttonByText(fixture, 'Object to this removal')!.click();
  await settle(fixture);
  return dialog()!;
}

describe('VendorPairRightsList — a removal and its objection (AECI-2192)', () => {
  it('shows who removed it, the fixed reason and when, and nothing like a public label', async () => {
    const fixture = await mount();
    const t = text(fixture);
    expect(t).toContain('Removed by Procore Inc on');
    expect(t).toContain('Procore Inc gave this reason: We do not support this integration');
    expect(t).not.toContain('Their reason');
    expect(t).toContain('The public page shows nothing about the removal');
    expect(buttonByText(fixture, 'Object to this removal')).toBeDefined();
  });

  it('shows an older removal’s own words as recorded', async () => {
    const fixture = await mount([
      { ...VETO, reason_code: null, reason: 'Our own words from before the list.' },
    ]);
    expect(text(fixture)).toContain(
      'Procore Inc gave this reason, in its own words: Our own words from before the list.',
    );
  });

  it('reads a stored reason outside the list as a generic line, never the stored text', async () => {
    const fixture = await mount([
      { ...VETO, reason_code: 'unrecognised', reason: 'It is not offered for our product' },
    ]);
    const t = text(fixture);
    expect(t).toContain('Procore Inc gave this reason: The vendor gave another reason');
    expect(t).not.toContain('It is not offered for our product');
  });

  it('opens the objection in a title-first dialog, not inline (AECI-2247)', async () => {
    const fixture = await mount();
    const d = await openObjection(fixture);
    expect(el(fixture).querySelector('form')).toBeNull();
    expectTitleFirstDialog('Object to this removal');
    expect(d.textContent).toContain('Procore and Acumatica (Rivets Sync)');
    expect(d.textContent).toContain('on three grounds only');
  });

  it('offers exactly the three grounds and refuses an incomplete objection', async () => {
    const fixture = await mount();
    const d = await openObjection(fixture);
    const radios = [...d.querySelectorAll<HTMLInputElement>('form input[type="radio"]')];
    expect(radios.map((r) => r.value)).toEqual([
      'unauthorised_account',
      'wrong_product',
      'reason_plainly_false',
    ]);

    inDialog('Send the objection').click();
    await settle(fixture);
    expect(alertText()).toContain('Choose one of the three grounds');

    radios[2]!.click();
    await settle(fixture);
    inDialog('Send the objection').click();
    await settle(fixture);
    expect(alertText()).toContain('Say what shows it');

    type(d.querySelector('form textarea')!, 'Procore lists it on its marketplace.');
    await settle(fixture);
    inDialog('Send the objection').click();
    await settle(fixture);
    expect(alertText()).toContain('https link');
    expect(api['fileVetoObjection']).not.toHaveBeenCalled();

    type(d.querySelector('form input[type="url"]')!, 'https://procore.example/apps/rivets');
    await settle(fixture);
    inDialog('Send the objection').click();
    await settle(fixture);
    expect(api['fileVetoObjection']).toHaveBeenCalledWith(VETO.id, {
      ground: 'reason_plainly_false',
      explanation: 'Procore lists it on its marketplace.',
      source_url: 'https://procore.example/apps/rivets',
    });
  });

  it('closes on success, announces once closed, then re-reads the lists', async () => {
    const fixture = await mount();
    const d = await openObjection(fixture);
    d.querySelectorAll<HTMLInputElement>('form input[type="radio"]')[1]!.click();
    await settle(fixture);
    expect(d.querySelector('form input[type="url"]')).toBeNull();
    type(d.querySelector('form textarea')!, 'Wrong product.');
    await settle(fixture);
    expect(api['listVetoes']).toHaveBeenCalledTimes(1);
    inDialog('Send the objection').click();
    await settle(fixture);
    // No link on the other grounds.
    expect(api['fileVetoObjection']).toHaveBeenCalledWith(VETO.id, {
      ground: 'wrong_product',
      explanation: 'Wrong product.',
    });
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(announced).toHaveLength(1);
    expect(announced[0]).toContain('Objection sent to AEC Integrations');
    expect(api['listVetoes']).toHaveBeenCalledTimes(2);
  });

  it('cannot be dismissed while the objection sends', async () => {
    const fixture = await mount();
    api['fileVetoObjection']!.mockReturnValue(new Promise(() => undefined));
    const d = await openObjection(fixture);
    d.querySelectorAll<HTMLInputElement>('form input[type="radio"]')[0]!.click();
    type(d.querySelector('form textarea')!, 'Not our account.');
    await settle(fixture);
    inDialog('Send the objection').click();
    await settle(fixture);
    expect(inDialog('Cancel').disabled).toBe(true);
    escape();
    document.querySelector<HTMLElement>('.cdk-overlay-backdrop')?.click();
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
  });

  it('closes, says why and re-reads when the removal has ended', async () => {
    const fixture = await mount();
    api['fileVetoObjection']!.mockRejectedValue({
      error: { error: { code: 'VETO_NOT_IN_FORCE' } },
    });
    const d = await openObjection(fixture);
    d.querySelectorAll<HTMLInputElement>('form input[type="radio"]')[0]!.click();
    type(d.querySelector('form textarea')!, 'Not our account.');
    await settle(fixture);
    inDialog('Send the objection').click();
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(announced).toEqual(['This removal has ended. The list is reloaded.']);
    expect(api['listVetoes']).toHaveBeenCalledTimes(2);
  });

  it('keeps the draft and says why on any other refusal', async () => {
    const fixture = await mount();
    api['fileVetoObjection']!.mockRejectedValue(new Error('offline'));
    const d = await openObjection(fixture);
    d.querySelectorAll<HTMLInputElement>('form input[type="radio"]')[0]!.click();
    type(d.querySelector('form textarea')!, 'Not our account.');
    await settle(fixture);
    inDialog('Send the objection').click();
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
    expect(alertText()).toContain('That did not go through');
    expect(d.querySelector<HTMLTextAreaElement>('form textarea')!.value).toBe('Not our account.');
    expect(announced).toEqual([]);
  });

  it('an open objection hides the action and says where it is', async () => {
    const fixture = await mount([{ ...VETO, objection: OBJECTION }]);
    expect(buttonByText(fixture, 'Object to this removal')).toBeUndefined();
    expect(text(fixture)).toContain(
      'Your objection is with AEC Integrations. Ground: It named the wrong product.',
    );
  });

  it('a declined objection shows the outcome and the note, and a new one may follow', async () => {
    const fixture = await mount([
      {
        ...VETO,
        objection: { ...OBJECTION, status: 'declined', decision_note: 'The product is right.' },
      },
    ]);
    expect(text(fixture)).toContain('did not agree with your objection. The removal stands.');
    expect(text(fixture)).toContain('The product is right.');
    expect(buttonByText(fixture, 'Object to this removal')).toBeDefined();
  });

  it('Cancel and Escape close the dialog without sending', async () => {
    const fixture = await mount();
    await openObjection(fixture);
    inDialog('Cancel').click();
    await afterClose(fixture);
    expect(dialog()).toBeNull();

    await openObjection(fixture);
    escape();
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(api['fileVetoObjection']).not.toHaveBeenCalled();
    expect(announced).toEqual([]);
  });
});
