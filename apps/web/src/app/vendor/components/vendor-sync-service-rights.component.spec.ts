/**
 * AECI-2042 — an endpoint vendor's three rights on a Sync Service pair, in the
 * Connectors section (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.6).
 *
 * What these pin:
 *   1. Nothing renders for a pair without `sync_service_rights` (another connector, or
 *      the owner).
 *   2. The removal needs a second step that says what happens, and a reason from the
 *      fixed list (AECI-2192, ruling 66), never free text.
 *   3. Submit sends the veto, announces it, and asks the section to reload.
 *   4. The existence report says the pair stays listed, and sends `kind: existence`.
 *   5. A data flow report sends the claim and the proposed direction.
 *   6. Each form opens in a title-first dialog (AECI-2247, the Detached-Form Rule), which
 *      cannot be dismissed while it sends, closes on success, and announces once closed.
 *      The section reloads only after that, so the reload cannot destroy the dialog.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EvidencedPairContestTarget } from '@aeci/shared';

import { VendorApi } from '../vendor-api';
import { VendorPortalAnnouncer } from '../vendor-announcer';

import { expectTitleFirstDialog } from '../../core/testing/title-first-dialog.harness';

import { VendorSyncServiceRights } from './vendor-sync-service-rights';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
const link = (id: string, name: string) => ({ id, name, slug: name.toLowerCase(), logo_url: null });

const TARGET: EvidencedPairContestTarget = {
  id: '00000000-0000-4000-8000-000000000030',
  name: 'Procore and Acumatica (Rivets Sync)',
  context_product: link('00000000-0000-4000-8000-000000000010', 'Procore'),
  other_product: link('00000000-0000-4000-8000-000000000011', 'Acumatica'),
  connector: link('00000000-0000-4000-8000-000000000020', 'Rivets Sync'),
  contestable_fields: {} as EvidencedPairContestTarget['contestable_fields'],
  endpoint_vendors: [],
  owner: { id: '00000000-0000-4000-8000-000000000001', name: 'Rivets' },
  is_owner: false,
  retired: false,
  sync_service_rights: {
    veto_id: null,
    open_reports: [],
    open_flow_claim_ids: [],
    flows: [
      {
        claim_id: '00000000-0000-4000-8000-000000000050',
        data_object_name: 'RFIs',
        direction: 'a_to_b',
      },
    ],
    flows_decided_by_owner: true,
  },
};

let api: Record<string, ReturnType<typeof vi.fn>>;
let announced: string[];

beforeEach(() => {
  TestBed.resetTestingModule();
  announced = [];
  api = {
    fileVeto: vi.fn().mockResolvedValue({ veto: {}, pair_public: false }),
    submitPairContest: vi.fn().mockResolvedValue({ contest: {} }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: VendorApi, useValue: api as unknown as VendorApi },
      { provide: VendorPortalAnnouncer, useValue: { announce: (t: string) => announced.push(t) } },
    ],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => n.remove());
});

async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    fixture.detectChanges();
    await flush();
  }
  fixture.detectChanges();
}

async function mount(target = TARGET) {
  const fixture = TestBed.createComponent(VendorSyncServiceRights);
  fixture.componentRef.setInput('target', target);
  const changed = vi.fn();
  fixture.componentInstance.changed.subscribe(changed);
  await settle(fixture);
  return { fixture, changed };
}

const el = (f: ComponentFixture<unknown>) => f.nativeElement as HTMLElement;
const buttonIn = (scope: HTMLElement, text: string) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;
const buttonByText = (f: ComponentFixture<unknown>, text: string) => buttonIn(el(f), text);
/** The open dialog, which the CDK renders in its overlay outside the component. */
const dialog = () => document.querySelector<HTMLElement>('.cdk-overlay-container .aec-dialog');
const escape = () =>
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
/** BrnDialog closes after its default 100 ms `closeDelay`. */
async function afterClose(fixture: ComponentFixture<unknown>): Promise<void> {
  await settle(fixture);
  await new Promise((resolve) => setTimeout(resolve, 150));
  await settle(fixture);
}

const OPENERS = [
  'Remove this integration from our product',
  'Report that it is not offered',
  'Report a wrong data flow',
] as const;
const typeInto = (node: HTMLTextAreaElement | HTMLSelectElement, value: string, event: string) => {
  node.value = value;
  node.dispatchEvent(new Event(event));
};

describe('VendorSyncServiceRights', () => {
  it('renders nothing without sync_service_rights', async () => {
    const { fixture } = await mount({ ...TARGET, sync_service_rights: null });
    expect(el(fixture).querySelector('[data-sync-service-rights]')).toBeNull();
  });

  it('opens each form in a title-first dialog, not inline (AECI-2247)', async () => {
    const { fixture } = await mount();
    for (const opener of OPENERS) {
      buttonByText(fixture, opener).click();
      await settle(fixture);
      expect(el(fixture).querySelector('form'), opener).toBeNull();
      const panel = expectTitleFirstDialog(opener);
      expect(panel.textContent).toContain('Procore and Acumatica, through Rivets Sync');
      buttonIn(dialog()!, 'Cancel').click();
      await afterClose(fixture);
      expect(dialog(), opener).toBeNull();
    }
    expect(api['fileVeto']).not.toHaveBeenCalled();
    expect(api['submitPairContest']).not.toHaveBeenCalled();
  });

  it('the removal says what happens and needs a reason from the fixed list (ruling 66)', async () => {
    const { fixture, changed } = await mount();
    buttonByText(fixture, 'Remove this integration from our product').click();
    await settle(fixture);
    const d = dialog()!;
    const text = d.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(text).toContain('off the public site at once');
    expect(text).toContain('The public page shows nothing about the removal');
    expect(text).toContain('Rivets is told at once, with the reason you pick and the time');
    expect(text).toContain('Rivets cannot bring it back or add it again');
    expect(text).toContain('can object to AEC Integrations on three grounds only');
    expect(text).toContain('You can withdraw the removal later');
    // No free text: the reason is a radio group of the three fixed reasons.
    expect(d.querySelector('form textarea')).toBeNull();
    const radios = [...d.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((r) => r.value)).toEqual([
      'not_supported',
      'not_authorised',
      'no_longer_work_with',
    ]);
    expect(d.querySelector('fieldset')?.textContent).toContain(
      'We no longer work with this company',
    );
    expect(d.querySelector('fieldset legend')?.textContent).toContain('Your reason');
    expect(api['fileVeto']).not.toHaveBeenCalled();

    buttonIn(d, 'Remove it from our product').click();
    await settle(fixture);
    expect(api['fileVeto']).not.toHaveBeenCalled();
    expect(d.querySelector('[role="alert"]')?.textContent).toContain('Choose a reason');

    radios[1]!.click();
    await settle(fixture);
    buttonIn(d, 'Remove it from our product').click();
    await settle(fixture);
    expect(api['fileVeto']).toHaveBeenCalledWith(TARGET.id, 'not_authorised');
    // The section reloads only once the dialog has closed and announced.
    expect(changed).not.toHaveBeenCalled();
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(announced).toEqual(['Removed from your product. It is off the public site now.']);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('Escape closes each dialog without sending or announcing', async () => {
    const { fixture, changed } = await mount();
    for (const opener of OPENERS) {
      buttonByText(fixture, opener).click();
      await settle(fixture);
      expect(dialog(), opener).not.toBeNull();
      escape();
      await afterClose(fixture);
      expect(dialog(), opener).toBeNull();
    }
    expect(api['fileVeto']).not.toHaveBeenCalled();
    expect(api['submitPairContest']).not.toHaveBeenCalled();
    expect(announced).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });

  it('cannot be dismissed while the removal sends', async () => {
    api['fileVeto']!.mockReturnValue(new Promise(() => undefined));
    const { fixture } = await mount();
    buttonByText(fixture, 'Remove this integration from our product').click();
    await settle(fixture);
    const d = dialog()!;
    d.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
    await settle(fixture);
    buttonIn(d, 'Remove it from our product').click();
    await settle(fixture);
    expect(api['fileVeto']).toHaveBeenCalled();
    expect(buttonIn(d, 'Cancel').disabled).toBe(true);
    escape();
    document.querySelector<HTMLElement>('.cdk-overlay-backdrop')?.click();
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
  });

  it('keeps the dialog open with the reason when a send is refused', async () => {
    api['fileVeto']!.mockRejectedValue({ error: { error: { code: 'VETO_DUPLICATE' } } });
    const { fixture, changed } = await mount();
    buttonByText(fixture, 'Remove this integration from our product').click();
    await settle(fixture);
    const d = dialog()!;
    d.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
    await settle(fixture);
    buttonIn(d, 'Remove it from our product').click();
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain(
      'Your company already removed this integration.',
    );
    expect(announced).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });

  it('the existence report says the pair stays listed', async () => {
    const { fixture, changed } = await mount();
    buttonByText(fixture, 'Report that it is not offered').click();
    await settle(fixture);
    const d = dialog()!;
    expect(d.textContent).toContain('stays listed while we check');
    buttonIn(d, 'Send').click();
    await settle(fixture);
    expect(api['submitPairContest']).not.toHaveBeenCalled();
    expect(d.querySelector('[role="alert"]')?.textContent).toContain('Add a reason first.');
    typeInto(d.querySelector('textarea')!, 'Discontinued.', 'input');
    buttonIn(d, 'Send').click();
    await settle(fixture);
    expect(api['submitPairContest']).toHaveBeenCalledWith(TARGET.id, {
      kind: 'existence',
      reason: 'Discontinued.',
    });
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(announced[0]).toContain('stays listed while we check');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('a data flow report names the flow and the proposed direction', async () => {
    const { fixture } = await mount();
    buttonByText(fixture, 'Report a wrong data flow').click();
    await settle(fixture);
    const d = dialog()!;
    expect(d.textContent).toContain('Rivets keeps the data flows');
    const selects = d.querySelectorAll('select');
    typeInto(selects[1]!, 'both', 'change');
    typeInto(d.querySelector('textarea')!, 'It is two-way.', 'input');
    buttonIn(d, 'Send').click();
    await settle(fixture);
    expect(api['submitPairContest']).toHaveBeenCalledWith(TARGET.id, {
      kind: 'data_flow',
      claim_id: '00000000-0000-4000-8000-000000000050',
      reason: 'It is two-way.',
      proposed_direction: 'both',
    });
    await afterClose(fixture);
    expect(announced).toEqual(['Data flow report sent.']);
  });
});
