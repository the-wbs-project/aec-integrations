/**
 * ClaimProvenance render tests (AECI-300; state-aware copy from AECI-605).
 * Named `.component.spec.ts` so it runs under `ng test` (TestBed).
 *
 * The panel is the browser's own popover (AECI-2022). It renders in the host on
 * first paint, closed, so the assertions read it from the host with no click:
 * that is the same HTML a crawler or a no-JS reader gets.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import type { AgreementState, PairClaimAttestation, ProductPairClaim } from '@aeci/shared';

import { ClaimProvenance } from './claim-provenance';

const att = (
  attestor: PairClaimAttestation['attestor'],
  asserted: boolean,
): PairClaimAttestation => ({
  source: attestor === 'aeci' ? 'aeci' : attestor === 'context' ? 'vendor_a' : 'vendor_b',
  attestor,
  asserted,
  note: null,
  introduced_at: null,
  deprecated_at: null,
});

const claim = (
  agreement: AgreementState,
  attestations: PairClaimAttestation[],
): ProductPairClaim => ({
  data_object_slug: 'rfis',
  data_object_name: 'RFIs',
  direction: 'inbound',
  agreement,
  attestations,
});

/** Render, and return the host and the Sources panel's text. No click is needed. */
function open(
  c: ProductPairClaim,
  vendors: { context?: string | null; other?: string | null } = {},
  offer: { syncService?: boolean; offeredBy?: string | null } = {},
): { host: HTMLElement; popoverText: string } {
  TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
  const fixture = TestBed.createComponent(ClaimProvenance);
  fixture.componentRef.setInput('claim', c);
  fixture.componentRef.setInput('contextVendorName', vendors.context ?? null);
  fixture.componentRef.setInput('otherVendorName', vendors.other ?? null);
  fixture.componentRef.setInput('syncService', offer.syncService ?? false);
  fixture.componentRef.setInput('offeredByName', offer.offeredBy ?? null);
  fixture.detectChanges();
  const host = fixture.nativeElement as HTMLElement;
  const panel = host.querySelector<HTMLElement>('[data-testid="claim-provenance-panel"]');
  return { host, popoverText: panel?.textContent ?? '' };
}

describe('ClaimProvenance', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('labels the trigger with the data object name', () => {
    const { host } = open(claim('unverified', [att('aeci', true)]));
    const btn = host.querySelector('button');
    expect(btn).toBeTruthy();
    expect(btn?.getAttribute('aria-label')).toContain('Sources for RFIs');
  });

  it('draws a 44px trigger with the info icon, not a letter (AECI-1798)', () => {
    const { host } = open(claim('unverified', [att('aeci', true)]));
    const btn = host.querySelector('button')!;
    expect(btn.className.split(/\s+/)).toContain('size-11');
    expect(btn.querySelector('aec-icon')).toBeTruthy();
    expect(btn.textContent?.trim()).toBe('');
  });

  // AECI-2022: the browser's own popover, so the sources are in the server HTML
  // and the "i" opens them with no script.
  it('ships the panel as a closed native popover the "i" targets', () => {
    const { host } = open(claim('unverified', [att('aeci', true)]));
    const btn = host.querySelector('button')!;
    const panel = host.querySelector<HTMLElement>('[data-testid="claim-provenance-panel"]')!;
    expect(panel.hasAttribute('popover')).toBe(true);
    expect(panel.id).toMatch(/^claim-sources-\d+$/);
    expect(btn.getAttribute('popovertarget')).toBe(panel.id);
    expect(panel.getAttribute('role')).toBe('dialog');
    const title = host.querySelector(`#${panel.getAttribute('aria-labelledby')}`);
    // Not a heading: one per row would crowd the page outline.
    expect(title?.tagName).toBe('P');
    expect(title?.textContent?.trim()).toBe('Sources');
    // Both ends name the same anchor, so the panel hangs under its own "i".
    const anchor = btn.style.getPropertyValue('--aec-pop-anchor');
    expect(anchor).toMatch(/^--claim-sources-\d+$/);
    expect(panel.style.getPropertyValue('--aec-pop-anchor')).toBe(anchor);
  });

  it('gives every row its own panel id and anchor', () => {
    const first = open(claim('unverified', [att('aeci', true)])).host;
    TestBed.resetTestingModule();
    const second = open(claim('unverified', [att('aeci', true)])).host;
    const id = (h: HTMLElement) => h.querySelector('[popover]')!.id;
    const anchor = (h: HTMLElement) =>
      h.querySelector('button')!.style.getPropertyValue('--aec-pop-anchor');
    expect(id(first)).not.toBe(id(second));
    expect(anchor(first)).not.toBe(anchor(second));
  });

  it('attributes the AECi seed and closes on the unconfirmed state', () => {
    const { popoverText } = open(claim('unverified', [att('aeci', true)]), {
      context: 'Acme Software',
      other: 'Globex',
    });
    expect(popoverText).toContain('Sources');
    expect(popoverText).toContain('Listed by AEC Integrations');
    expect(popoverText).toContain('Neither company has confirmed this yet.');
    // AECI-1142: no data-model jargon in the popover's own copy.
    expect(popoverText).not.toMatch(/Provenance|asserts|disputes|this flow/);
    // AECI-781: the vendor portal shipped 2026-09-03, so the closing line must
    // never again describe vendor confirmation as a forthcoming feature.
    expect(popoverText).not.toContain('vendor portal');
  });

  it('names each vendor by its context-relative attestor', () => {
    const { popoverText } = open(claim('conflict', [att('context', true), att('other', false)]), {
      context: 'Acme Software',
      other: 'Globex',
    });
    expect(popoverText).toContain('Acme Software confirms this');
    expect(popoverText).toContain('Globex says this is not accurate');
  });

  // §4.3: a conflict reports a difference between two vendors — it must not
  // read as a defect in either product, and AECi does not pick a side.
  it('closes a conflict by naming both companies and taking no side', () => {
    const { popoverText } = open(claim('conflict', [att('context', true), att('other', false)]), {
      context: 'Acme Software',
      other: 'Globex',
    });
    expect(popoverText).toContain(
      'Acme Software and Globex disagree about this. We show both answers and do not take sides.',
    );
  });

  it('falls back to "the two companies" when both sides share one vendor name', () => {
    const { popoverText } = open(claim('conflict', [att('context', true), att('other', false)]), {
      context: 'Acme Software',
      other: 'Acme Software',
    });
    expect(popoverText).toContain('The two companies disagree about this.');
    expect(popoverText).not.toContain('Acme Software and Acme Software');
  });

  it('names the silent counterparty for single_source', () => {
    const { popoverText } = open(
      claim('single_source', [att('aeci', true), att('context', true)]),
      {
        context: 'Acme Software',
        other: 'Globex',
      },
    );
    expect(popoverText).toContain('Globex has not answered yet.');
    expect(popoverText).toContain('Only one company has confirmed this.');
  });

  it('falls back to a generic phrasing when the silent side has no vendor record', () => {
    const { popoverText } = open(claim('single_source', [att('context', true)]), {
      context: 'Acme Software',
      other: null,
    });
    expect(popoverText).toContain('The other company has not answered yet.');
    expect(popoverText).not.toContain('null');
  });

  it('states plainly when both vendors confirmed', () => {
    const { popoverText } = open(claim('confirmed', [att('context', true), att('other', true)]), {
      context: 'Acme Software',
      other: 'Globex',
    });
    expect(popoverText).toContain('Both companies confirm this.');
  });

  // AECI-1139 (ruling 2026-09-28: "No notes at all"). The popover renders
  // stances only. The API sends `note: null` and the wire type is `z.null()`, but
  // the template must not render one even if a string arrives: an API Worker
  // deployed before the fix can still answer an SSR Worker deployed after it.
  it('renders no note on a disputed row, even if the payload carries one', () => {
    const withNote = (a: PairClaimAttestation, note: string): PairClaimAttestation =>
      ({ ...a, note }) as unknown as PairClaimAttestation;
    const { popoverText } = open(
      claim('conflict', [
        withNote(att('context', true), 'RFI responses come back through the sync.'),
        withNote(att('other', false), 'We receive RFIs, but nothing is sent back.'),
      ]),
      { context: 'Acme Software', other: 'Globex' },
    );
    expect(popoverText).toContain('Acme Software');
    expect(popoverText).toContain('Globex');
    expect(popoverText).toContain('says this is not accurate');
    expect(popoverText).not.toContain('come back through the sync');
    expect(popoverText).not.toContain('nothing is sent back');
  });

  // The pair page dropped the History section: the popover is provenance only,
  // and opening it must not fetch the pair's attestation log.
  it('renders no history section', () => {
    const { popoverText } = open(claim('unverified', [att('aeci', true)]));
    expect(popoverText).not.toContain('History');
  });

  // AECI-2039: on a Sync Service pair the company that offers it answers.
  it('names the offering company as the confirmer of an owner_confirmed flow', () => {
    const { popoverText } = open(
      claim('owner_confirmed', [att('aeci', true)]),
      { context: 'Procore', other: 'Acumatica' },
      { syncService: true, offeredBy: 'Rivets' },
    );
    expect(popoverText).toContain('Rivets');
    expect(popoverText).toContain('confirms this');
    expect(popoverText).toContain(
      'Rivets offers and runs this integration, so it confirms what moves.',
    );
    // Legal read 2026-11-25: a Sync Service built and runs the integration. It does
    // not run the two endpoint products, so the line never says "both sides".
    expect(popoverText).not.toContain('both sides');
    expect(popoverText).not.toContain('Both companies');
  });

  it('says who has not answered on a Sync Service pair, never "Neither company"', () => {
    const { popoverText } = open(
      claim('unverified', [att('aeci', true)]),
      {},
      { syncService: true, offeredBy: null },
    );
    expect(popoverText).toContain(
      'The company that offers this integration has not confirmed this yet.',
    );
    expect(popoverText).not.toContain('Neither company');
  });
});
