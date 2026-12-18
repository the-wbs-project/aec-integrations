/**
 * `ClaimOffersPanel` on `/admin/vendors/:id` (AECI-2428, ADR 0062). Pinned here,
 * against a stubbed client:
 *  1. the list shows each offer's state and the counts per label;
 *  2. the make form refuses a bad address, and sends the right body;
 *  3. a vendor with a parent company needs the tick, and the body carries it;
 *  4. the new link is shown once, after the make;
 *  5. a refused make says why;
 *  6. cancel asks first, then calls the API;
 *  7. "Make a claim offer", the erasure and "They replied no" open in the console's form
 *     dialog (AECI-2549): it opens on its title, cannot be dismissed while the write
 *     runs, announces once closed, and a refusal stays in the dialog.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminClaimOffer, AdminClaimOffersResponse } from '@aeci/shared';

import { ClaimOffersApi } from './claim-offers-api';
import { ClaimOffersPanel } from './claim-offers-panel';

const VENDOR_ID = '00000000-0000-4000-8000-000000000002';
const OFFER_ID = '00000000-0000-4000-8000-000000000003';

const settle = () => new Promise<void>((resolve) => setTimeout(resolve));
const squash = (v: string | null | undefined) => (v ?? '').replace(/\s+/g, ' ').trim();

function offer(over: Partial<AdminClaimOffer> = {}): AdminClaimOffer {
  return {
    id: OFFER_ID,
    vendor_id: VENDOR_ID,
    email: 'a@acme.com',
    mode: 'approve',
    label: 'wording-a',
    basis: 'us',
    opt_out_override_note: null,
    state: 'started',
    created_by: 'admin-1',
    created_at: '2026-12-01T00:00:00.000Z',
    expires_at: '2026-12-31T00:00:00.000Z',
    opened_at: '2026-12-02T00:00:00.000Z',
    started_at: '2026-12-02T00:01:00.000Z',
    signed_in_at: null,
    claimed_at: null,
    cancelled_at: null,
    claim_request_id: null,
    claim_status: null,
    ...over,
  };
}

function listOf(over: Partial<AdminClaimOffersResponse> = {}): AdminClaimOffersResponse {
  return {
    offers: [offer()],
    by_label: [{ label: 'wording-a', offers: 1, started: 1, signed_in: 0, claimed: 0 }],
    known_labels: ['listing-request', 'wording-a'],
    parent_company: null,
    has_owner: false,
    ...over,
  };
}

async function setup(list: AdminClaimOffersResponse = listOf()) {
  const api = {
    list: vi.fn().mockResolvedValue(list),
    create: vi.fn().mockResolvedValue({
      offer: offer({ state: 'created' }),
      link: 'https://www.aecintegrations.com/claims/offer?token=abc',
    }),
    cancel: vi.fn().mockResolvedValue({ offer: offer({ state: 'cancelled' }) }),
    recordOptOut: vi.fn().mockResolvedValue({ created: true, offer_cancelled: true }),
    erase: vi.fn().mockResolvedValue({ offers_deleted: 2, opt_out_deleted: true }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: ClaimOffersApi, useValue: api },
    ],
  });
  const fixture = TestBed.createComponent(ClaimOffersPanel);
  fixture.componentRef.setInput('vendorId', VENDOR_ID);
  await render(fixture);
  return { fixture, api };
}

async function render(f: ComponentFixture<unknown>) {
  await f.whenStable();
  await settle();
  f.detectChanges();
  await f.whenStable();
}

const el = (f: ComponentFixture<unknown>) => f.nativeElement as HTMLElement;
const text = (f: ComponentFixture<unknown>) => squash(el(f).textContent);
const buttonByText = (f: ComponentFixture<unknown>, label: string) =>
  [...el(f).querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => squash(b.textContent) === label,
  )!;

/** The open form dialog, rendered into the CDK overlay on `document.body` (AECI-2549). */
const openDialogEl = () =>
  document.querySelector<HTMLElement>('.cdk-overlay-container [data-testid^="claim-offer-"]');
const dialogText = () => squash(openDialogEl()?.textContent);

function type(_f: ComponentFixture<unknown>, selector: string, value: string) {
  const input = openDialogEl()!.querySelector<HTMLInputElement>(selector)!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

async function submitForm(f: ComponentFixture<unknown>) {
  openDialogEl()!
    .querySelector('form')!
    .dispatchEvent(new SubmitEvent('submit', { cancelable: true, bubbles: true }));
  await render(f);
}

/** Press a section opener and wait for its dialog. */
async function openDialog(f: ComponentFixture<unknown>, label: string): Promise<HTMLElement> {
  document.body.appendChild(el(f));
  const opener = buttonByText(f, label);
  expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
  opener.focus();
  opener.click();
  await render(f);
  return openDialogEl()!;
}

/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));

/** The dialog renders into the CDK overlay on `document.body`. */
const optOutDialog = () =>
  document.querySelector<HTMLElement>('[data-testid="claim-offer-optout-dialog"]');

const dialogButton = (label: string) =>
  [...optOutDialog()!.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => squash(b.textContent) === label,
  )!;

function typeNote(value: string): void {
  const note = optOutDialog()!.querySelector<HTMLTextAreaElement>(
    `#detail-offer-optout-note-${OFFER_ID}`,
  )!;
  note.value = value;
  note.dispatchEvent(new Event('input'));
}

async function openOptOut(f: ComponentFixture<unknown>): Promise<HTMLElement> {
  document.body.appendChild(el(f));
  const opener = buttonByText(f, 'They replied no');
  expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
  opener.focus();
  opener.click();
  await render(f);
  return optOutDialog()!;
}

async function closed(f: ComponentFixture<unknown>): Promise<void> {
  await closeDelay();
  await render(f);
  await render(f);
}

const escape = (target: EventTarget) =>
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );

describe('ClaimOffersPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => {
    document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  });

  it('lists each offer with its state and the counts per label', async () => {
    const { fixture, api } = await setup();
    expect(api.list).toHaveBeenCalledWith(VENDOR_ID);
    expect(text(fixture)).toContain('a@acme.com');
    expect(text(fixture)).toContain('Button pressed');
    expect(text(fixture)).toContain('Claim offers by label');
    expect(text(fixture)).toContain('Cancel offer');
  });

  it('refuses a bad address, then sends the body and shows the link once', async () => {
    const { fixture, api } = await setup();
    const announced: string[] = [];
    fixture.componentInstance.announce.subscribe((m) => announced.push(m));
    const d = await openDialog(fixture, 'Make a claim offer');
    // AECI-2549: a dialog on its title, with no form on the page.
    expect(d.getAttribute('data-testid')).toBe('claim-offer-make-dialog');
    expect(squash(d.querySelector('h2')!.textContent)).toBe('Make a claim offer');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(el(fixture).querySelector('form')).toBeNull();
    type(fixture, '#detail-offer-email', 'not-an-address');
    await submitForm(fixture);
    expect(api.create).not.toHaveBeenCalled();
    expect(dialogText()).toContain('Enter an email address');

    type(fixture, '#detail-offer-email', ' b@acme.com ');
    // Labels already in use are suggested; a new one is still typed (AECI-2581).
    const labelBox = openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-label')!;
    const list = openDialogEl()!.querySelector(`#${labelBox.getAttribute('list')}`);
    expect(list?.tagName).toBe('DATALIST');
    expect([...list!.querySelectorAll('option')].map((o) => o.value)).toEqual([
      'listing-request',
      'wording-a',
    ]);
    type(fixture, '#detail-offer-label', 'wording-b');
    openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-mode-queue')!.click();
    await submitForm(fixture);
    // No basis, no link.
    expect(api.create).not.toHaveBeenCalled();
    expect(dialogText()).toContain('Choose why we may email this address.');
    openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-basis-group_b')!.click();
    await submitForm(fixture);
    expect(api.create).toHaveBeenCalledWith(VENDOR_ID, {
      email: 'b@acme.com',
      mode: 'queue',
      label: 'wording-b',
      basis: 'group_b',
    });
    // The dialog closes, then the page announces, reloads and focuses the new link.
    expect(announced).toEqual([]);
    await closed(fixture);
    expect(openDialogEl()).toBeNull();
    expect(announced).toEqual(['Offer made. Copy its link now: it is shown once.']);
    expect(api.list).toHaveBeenCalledTimes(2);
    const link = el(fixture).querySelector<HTMLInputElement>('#detail-offer-link');
    expect(link?.value).toBe('https://www.aecintegrations.com/claims/offer?token=abc');
    expect(text(fixture)).toContain('It is shown once.');
    expect(document.activeElement).toBe(link);
  });

  it('a refused make stays open and focuses its message', async () => {
    const { fixture, api } = await setup();
    api.create.mockRejectedValueOnce(new HttpErrorResponse({ status: 500 }));
    await openDialog(fixture, 'Make a claim offer');
    type(fixture, '#detail-offer-email', 'b@acme.com');
    openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-basis-us')!.click();
    await submitForm(fixture);
    await render(fixture);
    await closeDelay();
    expect(openDialogEl()).not.toBeNull();
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
  });

  it('Escape closes the make dialog and returns focus to its opener', async () => {
    const { fixture } = await setup();
    const d = await openDialog(fixture, 'Make a claim offer');
    escape(d.querySelector('input')!);
    await closed(fixture);
    expect(openDialogEl()).toBeNull();
    expect(document.activeElement?.id).toBe('detail-offer-open');
  });

  it('needs the parent tick when the company has a parent', async () => {
    const { fixture, api } = await setup(listOf({ parent_company: 'Big Group' }));
    await openDialog(fixture, 'Make a claim offer');
    expect(dialogText()).toContain("This company's parent is Big Group.");
    type(fixture, '#detail-offer-email', 'b@acme.com');
    openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-basis-us')!.click();
    await submitForm(fixture);
    expect(api.create).not.toHaveBeenCalled();
    expect(dialogText()).toContain('Tick the box to make the offer.');

    openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-parent-ack')!.click();
    await submitForm(fixture);
    expect(api.create).toHaveBeenCalledWith(
      VENDOR_ID,
      expect.objectContaining({ email: 'b@acme.com', parent_ack: true }),
    );
  });

  it('says why a make was refused', async () => {
    const { fixture, api } = await setup();
    api.create.mockRejectedValueOnce(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'CLAIM_OFFER_EXISTS', message: 'x' } },
      }),
    );
    await openDialog(fixture, 'Make a claim offer');
    type(fixture, '#detail-offer-email', 'a@acme.com');
    openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-basis-us')!.click();
    await submitForm(fixture);
    expect(dialogText()).toContain('already has a live offer');
  });

  it('notes that an owner decides when the company has one', async () => {
    const { fixture } = await setup(listOf({ has_owner: true }));
    await openDialog(fixture, 'Make a claim offer');
    expect(dialogText()).toContain('This company already has an owner.');
  });

  it('asks before it cancels, then calls the API', async () => {
    const { fixture, api } = await setup();
    buttonByText(fixture, 'Cancel offer').click();
    await render(fixture);
    expect(api.cancel).not.toHaveBeenCalled();
    expect(text(fixture)).toContain('Cancel the offer for a@acme.com?');
    buttonByText(fixture, 'Cancel this offer').click();
    await render(fixture);
    expect(api.cancel).toHaveBeenCalledWith(OFFER_ID);
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('shows no cancel for an offer that is not live', async () => {
    const { fixture } = await setup(listOf({ offers: [offer({ state: 'claimed' })] }));
    expect(text(fixture)).toContain('Claimed');
    expect(text(fixture)).not.toContain('Cancel offer');
  });

  it('an opted-out address needs "They contacted us first" and a note', async () => {
    const { fixture, api } = await setup();
    api.create.mockRejectedValueOnce(
      new HttpErrorResponse({
        status: 409,
        error: {
          error: {
            code: 'CLAIM_OFFER_OPTED_OUT',
            message: 'x',
            details: { sources: ['mailing_list'] },
          },
        },
      }),
    );
    await openDialog(fixture, 'Make a claim offer');
    type(fixture, '#detail-offer-email', 'b@acme.com');
    openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-basis-us')!.click();
    await submitForm(fixture);
    expect(dialogText()).toContain('they unsubscribed from the mailing list');

    await submitForm(fixture);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(dialogText()).toContain('Choose "They contacted us first"');

    openDialogEl()!.querySelector<HTMLInputElement>('#detail-offer-basis-contacted')!.click();
    const note = openDialogEl()!.querySelector<HTMLTextAreaElement>('#detail-offer-override-note')!;
    note.value = 'Wrote on 7 December asking to claim';
    note.dispatchEvent(new Event('input'));
    await submitForm(fixture);
    expect(api.create).toHaveBeenLastCalledWith(
      VENDOR_ID,
      expect.objectContaining({
        basis: 'contacted',
        opt_out_override_note: 'Wrote on 7 December asking to claim',
      }),
    );
  });

  it('records "They replied no" with a note', async () => {
    const { fixture, api } = await setup();
    const announced: string[] = [];
    fixture.componentInstance.announce.subscribe((m) => announced.push(m));
    const d = await openOptOut(fixture);
    expect(squash(d.querySelector('h2')!.textContent)).toBe('Record the opt-out');
    expect(d.textContent).toContain('a@acme.com');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    // No form under the row.
    expect(el(fixture).querySelector(`#detail-offer-optout-note-${OFFER_ID}`)).toBeNull();
    dialogButton('Record the opt-out').click();
    await render(fixture);
    expect(api.recordOptOut).not.toHaveBeenCalled();
    expect(d.textContent).toContain('Say what they asked');
    typeNote('Replied no');
    dialogButton('Record the opt-out').click();
    await render(fixture);
    expect(api.recordOptOut).toHaveBeenCalledWith({
      email: 'a@acme.com',
      note: 'Replied no',
      claim_offer_id: OFFER_ID,
    });
    // The page's region speaks once the dialog has closed, then the list reloads.
    expect(announced).toEqual([]);
    await closed(fixture);
    expect(optOutDialog()).toBeNull();
    expect(announced).toEqual([
      'Opt-out recorded. We will not make another offer to this address.',
    ]);
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(document.activeElement?.id).toBe(`detail-offer-optout-${OFFER_ID}`);
  });

  it('"They replied no" cannot be dismissed while it records', async () => {
    const { fixture, api } = await setup();
    let resolve!: (v: unknown) => void;
    api.recordOptOut.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const d = await openOptOut(fixture);
    typeNote('Replied no');
    dialogButton('Record the opt-out').click();
    await render(fixture);
    expect(d.getAttribute('aria-busy')).toBe('true');
    escape(d.querySelector('textarea')!);
    await closed(fixture);
    expect(optOutDialog()).not.toBeNull();
    resolve({ created: true, offer_cancelled: true });
    await render(fixture);
    await closed(fixture);
    expect(optOutDialog()).toBeNull();
  });

  it('a refused "They replied no" stays open and focuses its message', async () => {
    const { fixture, api } = await setup();
    api.recordOptOut.mockRejectedValueOnce(new HttpErrorResponse({ status: 500 }));
    await openOptOut(fixture);
    typeNote('Replied no');
    dialogButton('Record the opt-out').click();
    await render(fixture);
    await render(fixture);
    await closeDelay();
    expect(optOutDialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe('detail-offer-optout-failed');
    expect(squash(document.activeElement?.textContent)).toContain('Something went wrong');
  });

  it('Escape closes "They replied no" and returns focus to its button', async () => {
    const { fixture } = await setup();
    const d = await openOptOut(fixture);
    escape(d.querySelector('textarea')!);
    await closed(fixture);
    expect(optOutDialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`detail-offer-optout-${OFFER_ID}`);
  });

  it('erases an address on request', async () => {
    const { fixture, api } = await setup();
    const announced: string[] = [];
    fixture.componentInstance.announce.subscribe((m) => announced.push(m));
    const d = await openDialog(fixture, "Delete an address's invitation data");
    expect(d.getAttribute('data-testid')).toBe('claim-offer-erase-dialog');
    expect(squash(d.querySelector('h2')!.textContent)).toBe("Delete an address's invitation data");
    type(fixture, '#detail-erase-email', 'gone@acme.com');
    [...d.querySelectorAll('button')]
      .find((b) => squash(b.textContent) === 'Delete it all')!
      .click();
    await render(fixture);
    expect(api.erase).toHaveBeenCalledWith('gone@acme.com');
    await closed(fixture);
    expect(openDialogEl()).toBeNull();
    expect(announced).toEqual(['Deleted 2 claim offers and the opt-out.']);
    expect(document.activeElement?.id).toBe('detail-erase-open');
  });
});
